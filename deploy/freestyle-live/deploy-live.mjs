#!/usr/bin/env node
/**
 * Provision the bounded live worker on a Freestyle Free VM for STAGING
 * validation. This is not a production deploy: production stays on Render,
 * main is untouched, and the acquisition worker (viracut-acquisition) is a
 * different VM that this script never modifies.
 *
 * Gates, in order — the script stops rather than weakening any of them:
 *   1. FREESTYLE_API_KEY present (token value, not the key id).
 *   2. --period, --budget-seconds and --budget-bytes given: the worker's
 *      quota ledger must be reconciled against the provider period first
 *      (reconcile.mjs --write-seed), and the seeded ledger file must exist.
 *   3. No VM with the target slug exists (redeploy = delete first, so an old
 *      token/sources can never linger silently).
 *   4. Network isolation: isolate.sh apply + check must PASS on the VM
 *      before the worker is started with VIRACUT_LIVE_NETWORK_ISOLATED=1.
 *      If the kernel refuses the rules, the worker is not started.
 *   5. The rate cap (rate-limit.sh) is attempted and its result printed;
 *      the app-level counter cap + deadline remain the byte enforcement.
 *
 * The live token is generated (or taken from VIRACUT_LIVE_TOKEN), written to
 * deploy/freestyle-live/.token-live (0600, git-ignored) and to
 * /etc/viracut-live.env (0600) in the VM. It is never printed.
 *
 * Usage:
 *   npm i --prefix deploy/freestyle-live
 *   FREESTYLE_API_KEY=... node deploy/freestyle-live/deploy-live.mjs \
 *     --period 2026-11 --budget-seconds 3600 --budget-bytes 1000000000 \
 *     --ledger deploy/freestyle-live/live-usage.json --buffer-min 1
 */

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { readFile, writeFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const SLUG = arg('slug', 'viracut-live');
const DOMAIN = arg('domain', 'viracut-live.style.dev');
const PORT = 8080;
const IDLE_SECONDS = Number(arg('idle', 60));
const PERIOD = arg('period', '');
const BUDGET_SECONDS = Number(arg('budget-seconds', NaN));
const BUDGET_BYTES = Number(arg('budget-bytes', NaN));
const LEDGER = arg('ledger', path.join(here, 'live-usage.json'));
const SECONDS = Number(arg('seconds', 1800));
const KBPS = Number(arg('kbps', 1500));
const DISK_BYTES = Number(arg('disk-bytes', 320000000));
const BUFFER_MIN = Number(arg('buffer-min', 1)); // staging default: rollover is provable in ~2 minutes

const groqKey = (process.env.GROQ_API_KEY || '').trim();
const allowedSources = (process.env.VIRACUT_LIVE_ALLOWED_SOURCES || '').trim();
if (/[\r\n\\]/.test(allowedSources)) throw Error('Invalid live source allowlist.');
if (!/^gsk_[A-Za-z0-9]+$/.test(groqKey)) {
  console.error('Set GROQ_API_KEY securely before provisioning the live worker.');
  process.exit(1);
}

if (!process.env.FREESTYLE_API_KEY) {
  console.error('FREESTYLE_API_KEY is not set. Use the token value from `freestyle tokens create`, not the key id.');
  process.exit(1);
}
if (!PERIOD || !Number.isSafeInteger(BUDGET_SECONDS) || BUDGET_SECONDS <= 0 ||
    !Number.isSafeInteger(BUDGET_BYTES) || BUDGET_BYTES <= 0) {
  console.error('Required: --period <provider billing period> --budget-seconds <n> --budget-bytes <n>.');
  console.error('Seed the ledger first: node deploy/freestyle-live/reconcile.mjs --write-seed ...');
  process.exit(1);
}
let ledger;
try {
  ledger = JSON.parse(fs.readFileSync(LEDGER, 'utf8'));
} catch {
  console.error(`Ledger ${LEDGER} is missing or invalid. Seed it with reconcile.mjs --write-seed first.`);
  process.exit(1);
}
if (ledger.period !== PERIOD) {
  console.error(`Ledger period "${ledger.period}" != --period "${PERIOD}". Reconcile before provisioning.`);
  process.exit(1);
}
// Mirror createLiveBudget's own validation: a seed with missing or malformed
// seconds/bytes passes a period-only check here but makes every session
// start throw "Live usage ledger needs reconciliation." on the worker.
if (!Number.isSafeInteger(ledger.seconds) || ledger.seconds < 0 ||
    !Number.isSafeInteger(ledger.bytes) || ledger.bytes < 0) {
  console.error('Ledger seconds/bytes must be non-negative integers ({period, seconds, bytes}). Re-seed with reconcile.mjs --write-seed.');
  process.exit(1);
}
if (!Number.isSafeInteger(BUFFER_MIN) || BUFFER_MIN < 1 || BUFFER_MIN > 120) {
  console.error('--buffer-min must be an integer between 1 and 120.');
  process.exit(1);
}

let Freestyle;
try {
  ({ Freestyle } = await import('freestyle'));
} catch {
  console.error('The Freestyle SDK is not installed. Run:\n  npm i --prefix deploy/freestyle-live freestyle@latest');
  process.exit(1);
}
const freestyle = new Freestyle();
const step = (msg) => console.log(`\n== ${msg}`);
const iso = (s) => (s == null ? 'never' : s === 0 ? 'ephemeral' : `${s}s`);

async function execRoot(vm, command, timeoutMs = 120000) {
  try {
    return await vm.exec({ command, linuxUser: 'root', timeoutMs });
  } catch (err) {
    console.log(`   (root exec refused: ${String(err.message).split('\n')[0]}; retrying as the default user)`);
    return vm.exec({ command, timeoutMs });
  }
}

// ---------------------------------------------------------------- audit
step('account state before provisioning (orphan check)');
const list = await freestyle.vms.list({ limit: 50 });
console.log(`VMs: ${list.totalCount} total, ${list.runningCount} running, ${list.pausedCount} paused, ${list.stoppedCount} stopped`);
for (const v of list.vms) {
  const slug = v.slug || v.id;
  const kind = slug === 'viracut-acquisition' ? 'PRODUCTION acquisition — preserved'
    : slug.startsWith('viracut-live') ? 'bounded-live staging' : 'UNKNOWN — orphan candidate, see inspect.mjs';
  console.log(`  - ${slug} [${kind}] ${v.state} runTotal=${v.totalRunSeconds ?? 0}s`);
}
if (list.vms.some(v => (v.slug || v.id) === SLUG)) {
  console.error(`\nA VM with slug ${SLUG} already exists. Delete it first if a fresh staging VM is intended:\n  npx --prefix deploy/freestyle-live freestyle vm delete ${SLUG}`);
  process.exit(1);
}

// ---------------------------------------------------------------- create
step(`create VM (freestyle/ubuntu-sm, idle ${IDLE_SECONDS}s, slug ${SLUG})`);
const created = await freestyle.vms.create({
  snapshotId: 'freestyle/ubuntu-sm',
  slug: SLUG,
  firewall: { rules: [{ action: 'allow', source: {}, destination: { public: true } }] },
  idleTimeoutSeconds: IDLE_SECONDS,
});
const vm = created.vm;
const vmId = created.vmId || vm?.id;
const applied = await vm.data();
console.log(`vm ${vmId} state=${applied.state} egress=${applied.egressIpv4 || '?'} runTotal=${applied.totalRunSeconds ?? 0}s`);
if (applied.idleTimeoutSeconds !== IDLE_SECONDS) {
  console.error('The idle timeout did not apply. An always-on VM would burn the free allowance; stopping here. Delete the VM and investigate.');
  process.exit(1);
}

// ---------------------------------------------------------------- sources
step('detect interface and copy sources');
const route = await execRoot(vm, 'ip -o -4 route show default');
const iface = (/dev\s+(\S+)/.exec(String(route.stdout || '')) || [])[1];
if (!iface) {
  console.error('Could not detect the default network interface on the VM; cannot configure bounded live. Stopping.');
  process.exit(1);
}
console.log(`interface: ${iface}`);
await execRoot(vm, 'mkdir -p /opt/viracut-live/server /opt/viracut-live/data /root/bundle');
const serverFiles = (await readdir(path.join(repoRoot, 'server'))).filter(f => f.endsWith('.js') || f.endsWith('.py'));
for (const f of serverFiles) {
  await vm.fs.writeTextFile(`/opt/viracut-live/server/${f}`, await readFile(path.join(repoRoot, 'server', f), 'utf8'));
}
for (const f of ['package.json', 'package-lock.json']) {
  await vm.fs.writeTextFile(`/opt/viracut-live/${f}`, await readFile(path.join(repoRoot, f), 'utf8'));
}
for (const f of ['isolate.sh', 'rate-limit.sh', 'measure.sh']) {
  await vm.fs.writeTextFile(`/root/bundle/${f}`, await readFile(path.join(here, f), 'utf8'));
}
await vm.fs.writeTextFile('/root/bundle/bootstrap-live.sh', await readFile(path.join(here, 'bootstrap-live.sh'), 'utf8'));
await vm.fs.writeTextFile('/opt/viracut-live/data/live-usage.json', JSON.stringify(ledger), { mode: 0o600 });
console.log(`copied ${serverFiles.length} server files, package manifests, staging scripts and the reconciled ledger`);

// ---------------------------------------------------------------- isolation gate
step('apply network isolation (gate: the worker does not start without it)');
await execRoot(vm, 'chmod +x /root/bundle/*.sh');
const isoApply = await execRoot(vm, 'bash /root/bundle/isolate.sh apply');
process.stdout.write(String(isoApply.stdout || '') + String(isoApply.stderr || ''));
const isoCheck = await execRoot(vm, 'bash /root/bundle/isolate.sh check');
process.stdout.write(String(isoCheck.stdout || '') + String(isoCheck.stderr || ''));
if (!String(isoCheck.stdout || '').includes('ISOLATED: all checks passed')) {
  console.error('\nNetwork isolation did NOT verify on this VM. The worker will not be started and VIRACUT_LIVE_NETWORK_ISOLATED stays unset.');
  console.error('The VM is left running for diagnosis; delete it when done: npx --prefix deploy/freestyle-live freestyle vm delete ' + SLUG);
  process.exit(2);
}
step('apply the rate-and-time fallback cap');
const rate = await execRoot(vm, `IFACE=${iface} KBPS=${KBPS} bash /root/bundle/rate-limit.sh apply`);
process.stdout.write(String(rate.stdout || '') + String(rate.stderr || ''));

// ---------------------------------------------------------------- env + bootstrap
step('write worker env (0600, token never printed) and bootstrap');
const token = process.env.VIRACUT_LIVE_TOKEN || randomBytes(32).toString('base64url');
if (!process.env.VIRACUT_LIVE_TOKEN) {
  await writeFile(path.join(here, '.token-live'), `${token}\n`, { mode: 0o600 });
}
const envFile = [
  `PORT=${PORT}`,
  'VIRACUT_LIVE_MODE=worker',
  `VIRACUT_LIVE_ALLOWED_SOURCES=${allowedSources}`,
  `VIRACUT_LIVE_TOKEN=${token}`,
  'VIRACUT_LIVE_NETWORK_ISOLATED=1',
  `VIRACUT_LIVE_NETWORK_INTERFACE=${iface}`,
  `VIRACUT_LIVE_BILLING_PERIOD=${PERIOD}`,
  `VIRACUT_LIVE_BUDGET_SECONDS=${BUDGET_SECONDS}`,
  `VIRACUT_LIVE_BUDGET_BYTES=${BUDGET_BYTES}`,
  `VIRACUT_LIVE_SECONDS=${SECONDS}`,
  `VIRACUT_LIVE_KBPS=${KBPS}`,
  `VIRACUT_LIVE_DISK_BYTES=${DISK_BYTES}`,
  `VIRACUT_LIVE_BUFFER_MIN=${BUFFER_MIN}`,
  'CLIPSTREAM_PYTHON=python3',
  'CLIPSTREAM_ASR_BACKEND=groq',
  `GROQ_API_KEY=${groqKey}`,
].join('\n') + '\n';
await vm.fs.writeTextFile('/etc/viracut-live.env', envFile, { mode: 0o600 });
await execRoot(vm, 'chmod 0600 /etc/viracut-live.env && rm -f /root/bootstrap-live.done');
await execRoot(vm, 'nohup bash /root/bundle/bootstrap-live.sh > /var/log/viracut-live-bootstrap.outer.log 2>&1 &', 30000);
let ready = false;
for (let i = 0; i < 40; i += 1) {
  await new Promise(r => setTimeout(r, 15000));
  const probe = await execRoot(vm, 'test -f /root/bootstrap-live.done && echo DONE || tail -n 3 /var/log/viracut-live-bootstrap.log');
  if (String(probe.stdout || '').includes('DONE')) { ready = true; break; }
}
if (!ready) {
  const logs = await execRoot(vm, 'tail -n 60 /var/log/viracut-live-bootstrap.log');
  console.error('\nbootstrap did not finish. Log tail:\n' + String(logs.stdout || ''));
  process.exit(1);
}

// ---------------------------------------------------------------- start + route
step('start the worker and route the staging domain');
await execRoot(vm, 'systemctl start viracut-live.service && sleep 3 && systemctl is-active viracut-live.service');
const existing = await freestyle.tls.rules.list({ vmId }).catch(() => ({ rules: [] }));
for (const rule of existing.rules || []) {
  if (rule.domain === DOMAIN) await freestyle.tls.rules.delete(rule.id);
}
const rule = await freestyle.tls.rules.create({
  action: 'allow', domain: DOMAIN, source: { public: true }, destination: { vmId, port: PORT },
});
console.log(`tls rule ${rule.id}: https://${DOMAIN} -> vm:${PORT}`);
let health = null;
for (let i = 0; i < 18; i += 1) {
  health = await fetch(`https://${DOMAIN}/healthz`, { signal: AbortSignal.timeout(20000) })
    .then(async r => ({ status: r.status, body: await r.json().catch(() => null) }))
    .catch(e => ({ error: String(e.message) }));
  if (health?.body?.ok) break;
  await new Promise(r => setTimeout(r, 10000));
}
console.log('healthz:', JSON.stringify(health));
const after = await vm.data().catch(() => null);
if (after) console.log(`VM meter: run ${after.totalRunSeconds ?? 0}s, state ${after.state}`);
if (!health?.body?.ok) {
  console.error('\nThe worker did not answer /healthz. Diagnose with:\n  npx --prefix deploy/freestyle-live freestyle vm ssh ' + SLUG + '\n  journalctl -u viracut-live -n 100');
  process.exit(2);
}
console.log(`\nStaging worker is live at https://${DOMAIN} (buffer ${BUFFER_MIN} min, session cap ${SECONDS}s @ ${KBPS} kbps).`);
console.log('Validate with a permitted controlled stream only — see deploy/freestyle-live/README.md.');
console.log('Token: ' + (process.env.VIRACUT_LIVE_TOKEN ? 'the VIRACUT_LIVE_TOKEN you supplied' : 'deploy/freestyle-live/.token-live (0600, git-ignored)'));
