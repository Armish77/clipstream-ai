#!/usr/bin/env node
// Operator CLI for the wallets.pending-sync marker.
//
//   node scripts/wallet-recovery.mjs                     # inspect only (default)
//   node scripts/wallet-recovery.mjs --push-local --confirm <token>
//   node scripts/wallet-recovery.mjs --pull-db    --confirm <token>
//
// Nothing is written and the marker is never removed without --confirm matching
// the token printed by the inspection. Every attempt writes an audit file under
// data/. No secret values are printed.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { inspectWalletRecovery, runWalletRecovery } from '../server/wallet-recovery.js';
import { postgresOptions } from '../server/persist.js';
import { resolveWalletMode } from '../server/wallet-mode.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = process.env.VIRACUT_DATA_DIR ? path.resolve(process.env.VIRACUT_DATA_DIR) : path.join(ROOT, 'data');

function argValue(name) {
  const index = process.argv.indexOf(name);
  return index === -1 ? null : (process.argv[index + 1] ?? '');
}

const decision = process.argv.includes('--push-local') ? 'push-local'
  : process.argv.includes('--pull-db') ? 'pull-db'
    : null;
const confirm = argValue('--confirm');

const databaseUrl = String(process.env.DATABASE_URL || '').trim();
if (!databaseUrl) {
  console.error('DATABASE_URL is not set. Recovery needs the authoritative database; nothing was changed.');
  process.exit(2);
}

const pool = new pg.Pool({ ...postgresOptions(databaseUrl), max: 1, connectionTimeoutMillis: 8000 });
// The wallet mode decides which direction is even legal: in transactional mode
// the database is authoritative and push-local is refused by the tool itself.
const { mode: walletMode } = resolveWalletMode(process.env);

try {
  if (!decision) {
    const report = await inspectWalletRecovery({ pool, dataDir: DATA_DIR });
    console.log(JSON.stringify({ mode: 'inspect', ...report }, null, 2));
    process.exitCode = report.markerPresent ? 0 : 0;
  } else {
    const record = await runWalletRecovery({ pool, dataDir: DATA_DIR, decision, confirm, walletMode });
    console.log(JSON.stringify({ mode: decision, ...record }, null, 2));
    process.exitCode = record.result === 'applied' ? 0 : 2;
  }
} catch (error) {
  console.error(`Recovery failed: ${error.message}`);
  process.exitCode = 2;
} finally {
  await pool.end().catch(() => {});
}
