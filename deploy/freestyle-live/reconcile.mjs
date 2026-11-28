#!/usr/bin/env node
/**
 * Provider quota reconciliation for the bounded live worker.
 *
 * The worker refuses to start unless data/live-usage.json already exists with
 * the current provider billing period (createLiveBudget, requireExisting).
 * This tool is how that file is legitimately produced and checked:
 *
 *   1. Reads the staging VM's meters from the Freestyle API.
 *   2. Reads the local ledger copy.
 *   3. Verifies: ledger period == the period the operator asserts is current,
 *      ledger totals are within the configured budgets, and the file exists
 *      before the worker is pointed at it.
 *
 * Honest limits of the provider API (measured 2026-11-28, see
 * deploy/freestyle/README.md): there is NO usage endpoint and NO transfer
 * counter — cpuTimeSeconds may even read null. So the provider can confirm
 * awake time (totalRunSeconds) and VM state, but it cannot confirm bytes.
 * The ledger remains the only byte record; that is why reservations are
 * never refunded and why this reconciliation is a gate, not a sync.
 *
 *   FREESTYLE_API_KEY=... node deploy/freestyle-live/reconcile.mjs \
 *     --vm viracut-live --ledger ./live-usage.json \
 *     --period 2026-11 --budget-seconds 3600 --budget-bytes 1000000000
 *
 *   --write-seed   with the checks above passing (or the ledger missing /
 *                  on an old period), write a FRESH {period, 0, 0} ledger.
 *                  Refuses to overwrite a ledger for the SAME period —
 *                  that would erase recorded usage.
 *
 * Exit codes: 0 reconciled (or seeded), 2 needs the operator, 1 API/usage error.
 */

import fs from 'node:fs';
import path from 'node:path';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const VM = arg('vm', 'viracut-live');
const LEDGER = arg('ledger', '');
const PERIOD = arg('period', '');
const BUDGET_SECONDS = Number(arg('budget-seconds', NaN));
const BUDGET_BYTES = Number(arg('budget-bytes', NaN));
const WRITE_SEED = process.argv.includes('--write-seed');

if (!process.env.FREESTYLE_API_KEY) {
  console.error('FREESTYLE_API_KEY is not set (token value from `freestyle tokens create`).');
  process.exit(1);
}
if (!LEDGER || !PERIOD || !Number.isSafeInteger(BUDGET_SECONDS) || BUDGET_SECONDS <= 0 ||
    !Number.isSafeInteger(BUDGET_BYTES) || BUDGET_BYTES <= 0) {
  console.error('Required: --ledger <path> --period <provider billing period> --budget-seconds <n> --budget-bytes <n>');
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

let vm = null;
try {
  vm = await freestyle.vms.get(VM);
} catch (err) {
  console.error(`Could not read VM ${VM}: ${String(err.message).split('\n')[0]}`);
  console.error('If this is a 401, the key id was used instead of the token value.');
  process.exit(1);
}
console.log(`provider: VM ${VM} state=${vm.state} totalRunSeconds=${vm.totalRunSeconds ?? 'n/a'} cpuTimeSeconds=${vm.cpuTimeSeconds ?? 'n/a (provider does not expose it reliably)'}`);
console.log('provider: no transfer counter exists — bytes can only be reconciled against the ledger itself.');

let ledger = null;
try {
  ledger = JSON.parse(fs.readFileSync(LEDGER, 'utf8'));
} catch (err) {
  if (err.code !== 'ENOENT') {
    console.error(`ledger: ${LEDGER} exists but is not valid JSON — treat as corrupt, do not start the worker.`);
    process.exit(2);
  }
}

const problems = [];
if (!ledger) {
  problems.push(`ledger ${LEDGER} is missing (the worker will refuse to start)`);
} else {
  if (ledger.period !== PERIOD) problems.push(`ledger period "${ledger.period}" != current provider period "${PERIOD}"`);
  if (!Number.isSafeInteger(ledger.seconds) || ledger.seconds < 0) problems.push('ledger seconds is not a non-negative integer');
  if (!Number.isSafeInteger(ledger.bytes) || ledger.bytes < 0) problems.push('ledger bytes is not a non-negative integer');
  if (ledger.seconds > BUDGET_SECONDS) problems.push(`ledger seconds ${ledger.seconds} exceed budget ${BUDGET_SECONDS}`);
  if (ledger.bytes > BUDGET_BYTES) problems.push(`ledger bytes ${ledger.bytes} exceed budget ${BUDGET_BYTES}`);
}

if (!problems.length) {
  console.log(`ledger: period=${ledger.period} seconds=${ledger.seconds}/${BUDGET_SECONDS} bytes=${ledger.bytes}/${BUDGET_BYTES} — RECONCILED`);
  process.exit(0);
}

console.log('ledger: NOT reconciled:');
for (const p of problems) console.log(`  - ${p}`);

const seedable = !ledger || ledger.period !== PERIOD;
if (WRITE_SEED && seedable) {
  const fresh = { period: PERIOD, seconds: 0, bytes: 0 };
  fs.mkdirSync(path.dirname(path.resolve(LEDGER)), { recursive: true });
  const tmp = LEDGER + '.pending';
  fs.writeFileSync(tmp, JSON.stringify(fresh), { mode: 0o600 });
  fs.renameSync(tmp, LEDGER);
  console.log(`seeded a fresh ledger for period ${PERIOD} at ${LEDGER} (previous usage, if any, belonged to an old period).`);
  console.log('Copy it to the worker VM at <app>/data/live-usage.json before starting the worker.');
  process.exit(0);
}
if (WRITE_SEED && !seedable) {
  console.error('--write-seed refused: a ledger for the SAME period exists; seeding would erase recorded usage. Fix the budget or wait for the period to roll.');
}
process.exit(2);
