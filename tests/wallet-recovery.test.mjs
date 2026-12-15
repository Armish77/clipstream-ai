// wallets.pending-sync recovery: interrupted writes, ambiguous commits,
// restarts and retries. All database interaction is a controlled in-memory
// stand-in for PostgreSQL (BEGIN / FOR UPDATE / conditional UPDATE / COMMIT);
// no real server is contacted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspectWalletRecovery, runWalletRecovery, MARKER_NAME, CONFIRM_TTL_MS } from '../server/wallet-recovery.js';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wallet-recovery-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeWallets(dir, snapshot, mtimeMs) {
  const file = path.join(dir, 'wallets.json');
  fs.writeFileSync(file, JSON.stringify(snapshot, null, 2));
  if (mtimeMs) fs.utimesSync(file, mtimeMs / 1000, mtimeMs / 1000);
}

function makePool(row) {
  const db = {
    row: row ? { v: structuredClone(row.v), updated_at: row.updated_at } : null,
    writes: 0,
    conflicts: 0,
    failCommit: false,
  };
  const pool = {
    db,
    async query(sql, args) {
      if (sql.startsWith('SELECT v, updated_at')) {
        return { rows: db.row ? [{ v: structuredClone(db.row.v), updated_at: db.row.updated_at }] : [] };
      }
      throw new Error(`unexpected pool.query: ${sql.slice(0, 40)}`);
    },
    async connect() {
      let staged = null;
      return {
        async query(sql, args) {
          if (sql === 'BEGIN' || sql.startsWith('SET LOCAL')) return { rowCount: 0, rows: [] };
          if (sql.startsWith('SELECT v FROM')) {
            return { rows: db.row ? [{ v: structuredClone(db.row.v) }] : [] };
          }
          if (sql.startsWith('UPDATE')) {
            // $3 is now an exact content guard (jsonb equality), not a timestamp.
            const expectedContent = args[2];
            if (db.conflicts) { db.conflicts--; return { rowCount: 0, rows: [] }; }
            if (db.row && expectedContent && JSON.stringify(db.row.v) !== JSON.stringify(JSON.parse(expectedContent))) return { rowCount: 0, rows: [] };
            if (!db.row) return { rowCount: 0, rows: [] };
            db.row = { v: JSON.parse(args[1]), updated_at: new Date().toISOString() };
            db.writes++;
            return { rowCount: 1, rows: [] };
          }
          if (sql.startsWith('INSERT INTO viracut_state')) {
            if (db.conflicts) { db.conflicts--; return { rowCount: 0, rows: [] }; }
            if (db.row) return { rowCount: 0, rows: [] };
            db.row = { v: JSON.parse(args[1]), updated_at: new Date().toISOString() };
            db.writes++;
            return { rowCount: 1, rows: [] };
          }
          if (sql === 'COMMIT') {
            if (db.failCommit) throw new Error('commit failed');
            return { rowCount: 0, rows: [] };
          }
          if (sql === 'ROLLBACK') return { rowCount: 0, rows: [] };
          throw new Error(`unexpected client.query: ${sql.slice(0, 40)}`);
        },
        release() {},
      };
    },
  };
  return pool;
}

const OLD = new Date(Date.now() - 60_000).toISOString();
const NEWER = new Date(Date.now() + 600_000).toISOString();
const WINDOW_START = Date.UTC(2026, 0, 1);

test('no marker: inspection reports nothing to reconcile and recovery refuses', async t => {
  const dir = tempDir(t);
  writeWallets(dir, { wallets: { w1: { credits: 3 } } });
  const pool = makePool({ v: { wallets: { w1: { credits: 3 } } }, updated_at: OLD });
  const report = await inspectWalletRecovery({ pool, dataDir: dir });
  assert.equal(report.markerPresent, false);
  const record = await runWalletRecovery({ pool, dataDir: dir, decision: 'push-local', confirm: report.decisions['push-local'] });
  assert.equal(record.result, 'refused');
  assert.match(record.reason, /no pending-sync marker/);
  assert.equal(pool.db.writes, 0);
});

test('interrupted write with no database row: push-local writes the snapshot whole', async t => {
  // The only push-local case that is safe: the database has no wallet row at
  // all, so there are no committed balances to overwrite.
  const dir = tempDir(t);
  const local = { wallets: { w1: { credits: 5 } }, usedPayments: { pay_1: { walletId: 'w1' } }, adminTx: { tx_1: { delta: 2 } } };
  writeWallets(dir, local, Date.now());
  fs.writeFileSync(path.join(dir, MARKER_NAME), 'v-abc');
  const pool = makePool(null);

  const report = await inspectWalletRecovery({ pool, dataDir: dir });
  assert.equal(report.markerPresent, true);
  assert.equal(report.database.present, false);

  const record = await runWalletRecovery({ pool, dataDir: dir, decision: 'push-local', confirm: report.decisions['push-local'] });
  assert.equal(record.result, 'applied', record.reason);
  assert.equal(pool.db.row.v.wallets.w1.credits, 5);
  assert.ok(pool.db.row.v.usedPayments.pay_1, 'payment idempotency record carried across');
  assert.ok(pool.db.row.v.adminTx.tx_1, 'admin transaction idempotency record carried across');
  assert.equal(fs.existsSync(path.join(dir, MARKER_NAME)), false, 'marker removed only after verification');
  assert.ok(fs.existsSync(record.auditFile), 'audit record written');
  const audit = JSON.parse(fs.readFileSync(record.auditFile, 'utf8'));
  assert.equal(audit.result, 'applied');
  assert.equal(audit.decision, 'push-local');
});

test('a diverged database snapshot is never overwritten by push-local', async t => {
  // Even when the local file is newer, a valid committed balance wins: a
  // confirmation token must not license replacing customer funds.
  const dir = tempDir(t);
  writeWallets(dir, { wallets: { w1: { credits: 5 } } }, Date.now());
  fs.writeFileSync(path.join(dir, MARKER_NAME), 'v-abc');
  const pool = makePool({ v: { wallets: { w1: { credits: 99 } } }, updated_at: OLD });

  const report = await inspectWalletRecovery({ pool, dataDir: dir });
  assert.equal(report.diverged, true);
  const record = await runWalletRecovery({ pool, dataDir: dir, decision: 'push-local', confirm: report.decisions['push-local'] });
  assert.equal(record.result, 'refused');
  assert.match(record.reason, /different valid wallet snapshot/);
  assert.equal(pool.db.row.v.wallets.w1.credits, 99, 'database balance untouched');
  assert.equal(pool.db.writes, 0);
  assert.equal(fs.existsSync(path.join(dir, MARKER_NAME)), true, 'marker preserved');
});

test('transactional mode is database-authoritative: push-local is refused outright', async t => {
  const dir = tempDir(t);
  writeWallets(dir, { wallets: { w1: { credits: 5 } } }, Date.now());
  fs.writeFileSync(path.join(dir, MARKER_NAME), 'v-abc');
  const pool = makePool(null);

  const report = await inspectWalletRecovery({ pool, dataDir: dir });
  const record = await runWalletRecovery({
    pool, dataDir: dir, decision: 'push-local', confirm: report.decisions['push-local'], walletMode: 'transactional',
  });
  assert.equal(record.result, 'refused');
  assert.match(record.reason, /database is authoritative in transactional wallet mode/);
  assert.equal(pool.db.writes, 0);
  assert.equal(fs.existsSync(path.join(dir, MARKER_NAME)), true);
});

test('identical snapshots: the stale marker is dropped without any write', async t => {
  const dir = tempDir(t);
  writeWallets(dir, { wallets: { w1: { credits: 7 } } }, Date.now());
  fs.writeFileSync(path.join(dir, MARKER_NAME), 'v-abc');
  const pool = makePool({ v: { wallets: { w1: { credits: 7 } } }, updated_at: OLD });

  const report = await inspectWalletRecovery({ pool, dataDir: dir });
  const record = await runWalletRecovery({ pool, dataDir: dir, decision: 'push-local', confirm: report.decisions['push-local'] });
  assert.equal(record.result, 'applied', record.reason);
  assert.match(record.marker, /already identical/);
  assert.equal(pool.db.writes, 0);
  assert.equal(fs.existsSync(path.join(dir, MARKER_NAME)), false);
});

test('a confirmation token expires and cannot be reused later', async t => {
  const dir = tempDir(t);
  writeWallets(dir, { wallets: { w1: { credits: 5 } } }, Date.now());
  fs.writeFileSync(path.join(dir, MARKER_NAME), 'v-abc');
  const pool = makePool(null);

  // Confirmations expire at a fixed window boundary, even when issued just before it.
  const expiresAt = WINDOW_START + CONFIRM_TTL_MS;
  for (const [issuedAt, attemptAt, reason] of [
    [WINDOW_START, expiresAt + 1000, /expired/],
    [expiresAt - 1, expiresAt, /expired/],
    // Only the immediately preceding window is recognized as expired.
    [expiresAt - 1, expiresAt + CONFIRM_TTL_MS + 1000, /confirmation token mismatch/],
  ]) {
    const report = await inspectWalletRecovery({ pool, dataDir: dir, now: () => new Date(issuedAt) });
    assert.equal(report.confirmationExpiresAt, new Date(expiresAt).toISOString());
    const record = await runWalletRecovery({
      pool, dataDir: dir, decision: 'push-local', confirm: report.decisions['push-local'], now: () => new Date(attemptAt),
    });
    assert.equal(record.result, 'refused');
    assert.match(record.reason, reason);
    assert.equal(pool.db.writes, 0);
    assert.equal(fs.existsSync(path.join(dir, MARKER_NAME)), true);
  }
});

test('a token cannot be replayed against a different incident', async t => {
  const dir = tempDir(t);
  writeWallets(dir, { wallets: { w1: { credits: 5 } } }, Date.now());
  fs.writeFileSync(path.join(dir, MARKER_NAME), 'v-abc');
  const pool = makePool(null);
  // Both incidents occur in the same window so expiration cannot explain a refusal.
  const now = () => new Date(WINDOW_START);
  const first = await inspectWalletRecovery({ pool, dataDir: dir, now });
  const request = { pool, dataDir: dir, decision: 'push-local', confirm: first.decisions['push-local'] };
  assert.equal((await runWalletRecovery({ ...request, now })).result, 'applied');

  // A new incident reappears with different state; the old token must not apply.
  writeWallets(dir, { wallets: { w1: { credits: 8 } } }, Date.now());
  fs.writeFileSync(path.join(dir, MARKER_NAME), 'v-def');
  const replay = await runWalletRecovery({ ...request, now: () => new Date(WINDOW_START + 1) });
  assert.equal(replay.result, 'refused');
  assert.match(replay.reason, /confirmation token mismatch/);
  assert.equal(pool.db.writes, 1);
  assert.equal(fs.readFileSync(path.join(dir, MARKER_NAME), 'utf8'), 'v-def');
});

test('ambiguous commit / concurrent writer: the guarded write loses the race and aborts', async t => {
  const dir = tempDir(t);
  writeWallets(dir, { wallets: { w1: { credits: 5 } } }, Date.now());
  fs.writeFileSync(path.join(dir, MARKER_NAME), 'v-abc');
  // Another writer inserted the wallet row between inspection and the write, so
  // the guarded INSERT affects no row and recovery must abort.
  const pool = makePool(null);
  pool.db.conflicts = 1;

  const report = await inspectWalletRecovery({ pool, dataDir: dir });
  const record = await runWalletRecovery({ pool, dataDir: dir, decision: 'push-local', confirm: report.decisions['push-local'] });
  assert.equal(record.result, 'refused');
  assert.match(record.reason, /changed during recovery/);
  assert.equal(pool.db.row, null, 'no partial snapshot was written');
  assert.equal(fs.existsSync(path.join(dir, MARKER_NAME)), true);
});

test('commit failure leaves the marker in place', async t => {
  const dir = tempDir(t);
  writeWallets(dir, { wallets: { w1: { credits: 5 } } }, Date.now());
  fs.writeFileSync(path.join(dir, MARKER_NAME), 'v-abc');
  const pool = makePool({ v: { wallets: { w1: { credits: 3 } } }, updated_at: OLD });
  pool.db.failCommit = true;
  const report = await inspectWalletRecovery({ pool, dataDir: dir });
  const record = await runWalletRecovery({ pool, dataDir: dir, decision: 'push-local', confirm: report.decisions['push-local'] });
  assert.equal(record.result, 'refused');
  assert.equal(fs.existsSync(path.join(dir, MARKER_NAME)), true);
});

test('pull-db adopts the authoritative row and removes the marker', async t => {
  const dir = tempDir(t);
  writeWallets(dir, { wallets: { w1: { credits: 5 } } }, Date.now() - 120_000);
  fs.writeFileSync(path.join(dir, MARKER_NAME), 'v-abc');
  const pool = makePool({ v: { wallets: { w1: { credits: 42 } }, usedPayments: { pay_9: {} } }, updated_at: NEWER });

  const report = await inspectWalletRecovery({ pool, dataDir: dir });
  const record = await runWalletRecovery({ pool, dataDir: dir, decision: 'pull-db', confirm: report.decisions['pull-db'] });
  assert.equal(record.result, 'applied', record.reason);
  const adopted = JSON.parse(fs.readFileSync(path.join(dir, 'wallets.json'), 'utf8'));
  assert.equal(adopted.wallets.w1.credits, 42);
  assert.ok(adopted.usedPayments.pay_9);
  assert.equal(fs.existsSync(path.join(dir, MARKER_NAME)), false);
});

test('a mismatched confirmation token changes nothing (blind deletion impossible)', async t => {
  const dir = tempDir(t);
  writeWallets(dir, { wallets: { w1: { credits: 5 } } }, Date.now());
  fs.writeFileSync(path.join(dir, MARKER_NAME), 'v-abc');
  const pool = makePool({ v: { wallets: { w1: { credits: 3 } } }, updated_at: OLD });
  const record = await runWalletRecovery({ pool, dataDir: dir, decision: 'push-local', confirm: 'deadbeefdeadbeef' });
  assert.equal(record.result, 'refused');
  assert.match(record.reason, /confirmation token mismatch/);
  assert.equal(fs.existsSync(path.join(dir, MARKER_NAME)), true);
  assert.equal(pool.db.writes, 0);
});

test('retry after a completed recovery is an idempotent no-op', async t => {
  const dir = tempDir(t);
  writeWallets(dir, { wallets: { w1: { credits: 5 } } }, Date.now());
  fs.writeFileSync(path.join(dir, MARKER_NAME), 'v-abc');
  const pool = makePool(null);
  const first = await inspectWalletRecovery({ pool, dataDir: dir });
  assert.equal((await runWalletRecovery({ pool, dataDir: dir, decision: 'push-local', confirm: first.decisions['push-local'] })).result, 'applied');
  const second = await inspectWalletRecovery({ pool, dataDir: dir });
  assert.equal(second.markerPresent, false);
  const retry = await runWalletRecovery({ pool, dataDir: dir, decision: 'push-local', confirm: 'whatever' });
  assert.equal(retry.result, 'refused');
  assert.match(retry.reason, /no pending-sync marker/);
});

test('corrupted local snapshot is refused and the marker is preserved', async t => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'wallets.json'), JSON.stringify({ wallets: { broken: { credits: -1 } } }));
  fs.writeFileSync(path.join(dir, MARKER_NAME), 'v-abc');
  const pool = makePool({ v: { wallets: {} }, updated_at: OLD });
  const report = await inspectWalletRecovery({ pool, dataDir: dir });
  assert.equal(report.local.valid, false);
  const record = await runWalletRecovery({ pool, dataDir: dir, decision: 'push-local', confirm: report.decisions['push-local'] });
  assert.equal(record.result, 'refused');
  assert.equal(fs.existsSync(path.join(dir, MARKER_NAME)), true);
  assert.equal(pool.db.writes, 0);
});

test('corrupted database snapshot is refused', async t => {
  const dir = tempDir(t);
  writeWallets(dir, { wallets: { w1: { credits: 5 } } }, Date.now());
  fs.writeFileSync(path.join(dir, MARKER_NAME), 'v-abc');
  const pool = makePool({ v: { wallets: { broken: { credits: -1 } } }, updated_at: OLD });
  const report = await inspectWalletRecovery({ pool, dataDir: dir });
  assert.equal(report.database.valid, false);
  const record = await runWalletRecovery({ pool, dataDir: dir, decision: 'pull-db', confirm: report.decisions['pull-db'] });
  assert.equal(record.result, 'refused');
  assert.equal(fs.existsSync(path.join(dir, MARKER_NAME)), true);
});

test('inspection never writes: report is read-only', async t => {
  const dir = tempDir(t);
  writeWallets(dir, { wallets: { w1: { credits: 5 } } }, Date.now());
  fs.writeFileSync(path.join(dir, MARKER_NAME), 'v-abc');
  const pool = makePool({ v: { wallets: { w1: { credits: 3 } } }, updated_at: OLD });
  const before = fs.readdirSync(dir).sort();
  await inspectWalletRecovery({ pool, dataDir: dir });
  assert.deepEqual(fs.readdirSync(dir).sort(), before);
  assert.equal(pool.db.writes, 0);
});
