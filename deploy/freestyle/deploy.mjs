#!/usr/bin/env node
/**
 * Deploy the ViraCut acquisition microservice to a Freestyle Free VM.
 *
 * Creates (or reuses) one VM, copies the two source files, runs bootstrap.sh,
 * and routes a free <name>.style.dev HTTPS domain to it.
 *
 * The worker is deliberately ON DEMAND: the VM is created with a 60-second idle
 * timeout, so Freestyle pauses it (compute meter stops) whenever no traffic is
 * arriving, and the next request to the domain wakes it with its process intact.
 * See docs/CLOUD_ARCHITECTURE.md §2a for the measured quota arithmetic.
 *
 * The image is `freestyle/ubuntu-sm` (2 vCPU / 4 GiB) rather than the 4 vCPU
 * platform default: acquisition is I/O-bound (161 MB in 8.8 s measured), so the
 * smaller machine does the same work for half the vCPU-hours and half the
 * GiB-hours. That doubles the awake budget from ~50 h to ~100 h a month.
 *
 * Prereqs
 *   FREESTYLE_API_KEY   from dash.freestyle.sh (Free plan, no card required)
 *   npm i --prefix deploy/freestyle freestyle@latest      (installs the SDK only here)
 *
 * Usage
 *   node deploy/freestyle/deploy.mjs
 *   node deploy/freestyle/deploy.mjs --domain viracut-acq.style.dev --port 8080
 *
 * It prints the three environment variables to paste into Render. It never
 * writes the token into the repo and never logs it a second time.
 */

import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const SLUG = arg('slug', 'viracut-acquisition');
const PORT = Number(arg('port', 8080));
const DOMAIN = arg('domain', 'viracut-acq.style.dev');
const IDLE_SECONDS = Number(arg('idle', 60));
// 2 vCPU / 4 GiB / 16 GB. freestyle/ubuntu (the platform default) is 4 vCPU /
// 8 GiB and costs twice the free allowance for no gain on a downloader.
const SNAPSHOT = arg('snapshot', 'freestyle/ubuntu-sm');

if (!process.env.FREESTYLE_API_KEY) {
  console.error('FREESTYLE_API_KEY is not set. Create one at https://dash.freestyle.sh (Free plan).');
  process.exit(1);
}
if (!Number.isFinite(IDLE_SECONDS) || IDLE_SECONDS <= 0) {
  // -1 / 0 would leave the VM running around the clock: the one setting that
  // burns the free vCPU allowance while nothing is happening.
  console.error('--idle must be a positive number of seconds (60 is right for an on-demand worker).');
  process.exit(1);
}

let Freestyle;
try {
  ({ Freestyle } = await import('freestyle'));
} catch {
  console.error('The Freestyle SDK is not installed. Run:\n  npm i --prefix deploy/freestyle freestyle@latest');
  process.exit(1);
}

const freestyle = new Freestyle();

// The bearer token is the worker's only gate. It is generated here, or taken
// from the environment, and NEVER printed: stdout ends up in shell history, CI
// logs and chat transcripts. It goes to this 0600 git-ignored file instead, and
// to /etc/viracut-acquisition.env (also 0600) inside the VM.
const tokenFile = path.join(here, '.token');
const tokenFromEnv = Boolean(process.env.ACQUISITION_SERVICE_TOKEN);
const token = process.env.ACQUISITION_SERVICE_TOKEN || randomBytes(32).toString('base64url');
if (!tokenFromEnv) await writeFile(tokenFile, `${token}\n`, { mode: 0o600 });

const envFile = [
  `PORT=${PORT}`,
  `ACQUISITION_SERVICE_TOKEN=${token}`,
  `ACQUISITION_TMP_DIR=/var/tmp/viracut-acq`,
  'YTDLP_PATH=/usr/local/bin/yt-dlp',
  'ACQUISITION_TIMEOUT_MS=280000',
  'ACQUISITION_MAX_FILE_BYTES=524288000',
].join('\n') + '\n';

const step = (msg) => console.log(`\n== ${msg}`);
const iso = (s) => (s == null ? 'never' : s === 0 ? 'ephemeral' : `${s}s`);

/**
 * Run a command as root.
 *
 * `exec` defaults to the image's uid-1000 user, which cannot apt-get install or
 * write /etc. Try root first, fall back to the default user so the failure is a
 * readable log line rather than a stack trace, and say which one ran.
 */
async function execRoot(vm, command, timeoutMs = 120000) {
  try {
    return await vm.exec({ command, linuxUser: 'root', timeoutMs });
  } catch (err) {
    console.log(`   (root exec refused: ${String(err.message).split('\n')[0]}; retrying as the default user)`);
    return vm.exec({ command, timeoutMs });
  }
}

// ---------------------------------------------------------------- allowance audit
step('account state before this deploy');
try {
  const list = await freestyle.vms.list({ limit: 50 });
  console.log(`VMs: ${list.totalCount} total, ${list.runningCount} running, ${list.pausedCount} paused, ${list.stoppedCount} stopped`);
  for (const v of list.vms) {
    console.log(`  - ${v.slug || v.id} ${v.state} ${v.resources.cpu}vCPU/${Math.round(v.resources.memory / 1024)}GiB`
      + ` idle=${iso(v.idleTimeoutSeconds)} runTotal=${v.totalRunSeconds ?? 0}s cpu=${v.cpuTimeSeconds ?? 0}s`
      + ` autoDelete=${iso(v.autoDeleteSeconds)}${v.autoDeleteFromPlan ? ' (plan cap)' : ''}`);
  }
  const existing = list.vms.find((v) => v.slug === SLUG);
  if (existing) {
    console.log(`\nA VM with slug ${SLUG} already exists (${existing.state}). Delete it first:\n`
      + `  npx --prefix deploy/freestyle freestyle vm delete ${SLUG}\n`
      + 'Reusing it would leave the old sources and token in place.');
    process.exit(1);
  }
} catch (err) {
  // A 401 here means the key is wrong — report it plainly instead of trying to
  // create anything.
  console.error(`Could not list VMs: ${String(err.message).split('\n')[0]}`);
  process.exit(1);
}

// ---------------------------------------------------------------- create
step(`create VM (${SNAPSHOT}, idle ${IDLE_SECONDS}s, slug ${SLUG})`);
const created = await freestyle.vms.create({
  snapshotId: SNAPSHOT,
  slug: SLUG,
  // Required by the API: a VM reaches nothing it has not been allowed to.
  firewall: { rules: [{ action: 'allow', source: {}, destination: { public: true } }] },
  idleTimeoutSeconds: IDLE_SECONDS,
});
const vm = created.vm;
const vmId = created.vmId || vm?.id;
console.log(`vm ${vmId} (${created.data?.state ?? 'created'}) ` +
  `${created.data?.resources?.cpu}vCPU/${Math.round((created.data?.resources?.memory || 0) / 1024)}GiB`);

step('confirm the settings actually applied');
const applied = await vm.data();
console.log(`  state              ${applied.state}`);
console.log(`  idle timeout       ${iso(applied.idleTimeoutSeconds)}  ${applied.idleTimeoutSeconds === IDLE_SECONDS ? '(as requested: pauses when idle)' : '(MISMATCH)'}`);
console.log(`  auto-delete        ${iso(applied.autoDeleteSeconds)}${applied.autoDeleteFromPlan ? '  <- set by the Free plan, not by this script' : ''}`);
console.log(`  egress IPv4        ${applied.egressIpv4 || '?'}`);
console.log(`  run total / cpu    ${applied.totalRunSeconds ?? 0}s / ${applied.cpuTimeSeconds ?? 0}s`);
if (applied.idleTimeoutSeconds !== IDLE_SECONDS) {
  console.error('\nThe idle timeout did not apply. An always-on VM would burn the free allowance; stopping here.');
  process.exit(1);
}

// ---------------------------------------------------------------- copy
step('copy sources, token and bootstrap');
const whoami = await execRoot(vm, 'id');
console.log(`   exec identity: ${String(whoami.stdout || '').trim() || String(whoami.stderr || '').trim()}`);
await vm.fs.mkdir('/root/bundle').catch(() => {});
await vm.fs.writeTextFile('/root/bundle/acquisition-service.mjs', await readFile(path.join(repoRoot, 'scripts/acquisition-service.mjs'), 'utf8'));
await vm.fs.writeTextFile('/root/bundle/acquisition.js', await readFile(path.join(repoRoot, 'server/acquisition.js'), 'utf8'));
await vm.fs.writeTextFile('/root/bootstrap.sh', await readFile(path.join(here, 'bootstrap.sh'), 'utf8'));
// Written directly, never echoed: the token must not appear in a shell command
// where it would land in the VM's process list or this script's stdout.
await vm.fs.writeTextFile('/etc/viracut-acquisition.env', envFile, { mode: 0o600 });
await execRoot(vm, 'chmod 0600 /etc/viracut-acquisition.env && chmod +x /root/bootstrap.sh && rm -f /root/bootstrap.done');

step('run bootstrap (detached: apt + downloads exceed the 5-minute exec cap)');
await execRoot(vm, `ACQ_PORT=${PORT} nohup bash /root/bootstrap.sh > /var/log/viracut-bootstrap.log 2>&1 &`, 30000);

let ready = false;
for (let i = 0; i < 40; i += 1) {
  await new Promise((r) => setTimeout(r, 15000));
  const probe = await execRoot(vm, 'test -f /root/bootstrap.done && echo DONE || tail -n 3 /var/log/viracut-bootstrap.log');
  process.stdout.write(String(probe.stdout || ''));
  if (String(probe.stdout || '').includes('DONE')) { ready = true; break; }
}
if (!ready) {
  const logs = await execRoot(vm, 'tail -n 60 /var/log/viracut-bootstrap.log');
  console.error('\nbootstrap did not finish. Log tail:\n' + String(logs.stdout || ''));
  process.exit(1);
}

// ---------------------------------------------------------------- public HTTPS
step(`route https://${DOMAIN} -> vm ${vmId}:${PORT}`);
const existing = await freestyle.tls.rules.list({ vmId }).catch(() => ({ rules: [] }));
for (const rule of existing.rules || []) {
  if (rule.domain === DOMAIN) await freestyle.tls.rules.delete(rule.id);
}
const rule = await freestyle.tls.rules.create({
  action: 'allow',
  domain: DOMAIN,
  source: { public: true },
  destination: { vmId, port: PORT },
});
console.log(`   rule ${rule.id} (${rule.protocol}) ${rule.domain}`);

step('verify through the public edge');
let health = null;
for (let i = 0; i < 18; i += 1) {
  health = await fetch(`https://${DOMAIN}/healthz`, { signal: AbortSignal.timeout(20000) })
    .then((r) => r.json())
    .catch((e) => ({ error: String(e.message) }));
  if (health?.ok) break;
  await new Promise((r) => setTimeout(r, 10000));
}
console.log(JSON.stringify(health, null, 2));
if (!health?.ok) {
  console.error('\nThe public endpoint did not answer /healthz. The TLS rule can take a minute to '
    + 'propagate; re-run this check with:\n  curl https://' + DOMAIN + '/healthz');
}

const after = await vm.data().catch(() => null);
if (after) {
  console.log(`\nVM meter after bootstrap: run ${after.totalRunSeconds ?? 0}s, cpu ${after.cpuTimeSeconds ?? 0}s, state ${after.state}`);
}

const tokenWhere = tokenFromEnv
  ? 'the value you passed in ACQUISITION_SERVICE_TOKEN'
  : `deploy/freestyle/.token (mode 0600, git-ignored; print it with: cat deploy/freestyle/.token)`;
console.log(`\nSet these on Render, then redeploy:\n\nACQUISITION_REMOTE_URL=https://${DOMAIN}\nACQUISITION_REMOTE_TOKEN=<${tokenWhere}>\nACQUISITION_PROVIDER=remote\n`);
console.log('The token is NOT printed here on purpose: it stays out of shell history, this log and any chat transcript. '
  + 'It is also in /etc/viracut-acquisition.env (0600) on the VM.');
