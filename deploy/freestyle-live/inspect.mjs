#!/usr/bin/env node
/**
 * Read-only Freestyle account audit — the orphan inspection.
 *
 * Lists every VM on the account with its state and meters, classifies each
 * one, and prints TLS rules. It never creates, starts, stops or deletes
 * anything: unknown resources are reported as orphan candidates for a human
 * decision, because a VM this tool does not recognise may still be wanted.
 *
 * Classification:
 *   viracut-acquisition   production acquisition worker — PRESERVE, never touch
 *   viracut-live*         bounded-live staging (expected)
 *   anything else         ORPHAN CANDIDATE — report only
 *
 *   FREESTYLE_API_KEY=...   the real token from `freestyle tokens create`
 *                           (the key *id* from the dashboard list returns 401)
 *
 * Usage:  npm i --prefix deploy/freestyle-live
 *         FREESTYLE_API_KEY=... node deploy/freestyle-live/inspect.mjs
 */

if (!process.env.FREESTYLE_API_KEY) {
  console.error('FREESTYLE_API_KEY is not set. Use the token value from `freestyle tokens create`, not the key id.');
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
const iso = (s) => (s == null ? 'never' : s === 0 ? 'ephemeral' : `${s}s`);

let list;
try {
  list = await freestyle.vms.list({ limit: 50 });
} catch (err) {
  console.error(`Could not list VMs: ${String(err.message).split('\n')[0]}`);
  console.error('A 401 here almost always means the key id was used instead of the token value.');
  process.exit(1);
}

console.log(`VMs: ${list.totalCount} total, ${list.runningCount} running, ${list.pausedCount} paused, ${list.stoppedCount} stopped`);
let totalRun = 0;
const orphans = [];
for (const v of list.vms) {
  const slug = v.slug || v.id;
  totalRun += v.totalRunSeconds || 0;
  let kind = 'ORPHAN CANDIDATE';
  if (slug === 'viracut-acquisition') kind = 'PRODUCTION acquisition worker — preserve';
  else if (slug.startsWith('viracut-live')) kind = 'bounded-live staging';
  if (kind === 'ORPHAN CANDIDATE') orphans.push(slug);
  const burnRisk = v.idleTimeoutSeconds == null || v.idleTimeoutSeconds <= 0;
  console.log(`  - ${slug} [${kind}] state=${v.state} ${v.resources?.cpu}vCPU/${Math.round((v.resources?.memory || 0) / 1024)}GiB`
    + ` idle=${iso(v.idleTimeoutSeconds)}${burnRisk && v.state === 'running' ? ' (RUNNING WITH NO IDLE PAUSE — burns allowance)' : ''}`
    + ` runTotal=${v.totalRunSeconds ?? 0}s cpu=${v.cpuTimeSeconds ?? 'n/a'}s autoDelete=${iso(v.autoDeleteSeconds)}`);
  try {
    const rules = await freestyle.tls.rules.list({ vmId: v.id });
    for (const r of rules.rules || []) console.log(`      tls: https://${r.domain} -> :${r.destination?.port ?? '?'}`);
  } catch { /* a VM with no rules is normal */ }
}
console.log(`\nAccount totalRunSeconds across listed VMs: ${totalRun}s (${(totalRun / 3600).toFixed(2)} h)`);
if (orphans.length) {
  console.log(`\nOrphan candidates (reported only — nothing was deleted): ${orphans.join(', ')}`);
  console.log('Delete one only after confirming nothing uses it:\n  npx --prefix deploy/freestyle-live freestyle vm delete <slug>');
} else {
  console.log('\nNo orphan candidates: every VM is accounted for.');
}
