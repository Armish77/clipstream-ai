// wallets.pending-sync recovery: interrupted writes, ambiguous commits,
// restarts and retries. All database interaction is a controlled in-memory
// stand-in for PostgreSQL (BEGIN / FOR UPDATE / conditional UPDATE / COMMIT);
// no real server is contacted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspectWalletRecovery, runWalletRecovery, MARKER_NAME } from '../server/wallet-recovery.js';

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

test('interrupted write: local file is ahead of a stale database row (push-local applies)', async t => {
  const dir = tempDir(t);
  const local = { wallets: { w1: { credits: 5 } }, usedPayments: { pay_1: { walletId: 'w1' } }, adminTx: { tx_1: { delta: 2 } } };
  writeWallets(dir, local, Date.now());
  fs.writeFileSync(path.join(dir, MARKER_NAME), 'v-abc');
  const pool = makePool({ v: { wallets: { w1: { credits: 3 } } }, updated_at: OLD });

  const report = await inspectWalletRecovery({ pool, dataDir: dir });
  assert.equal(report.markerPresent, true);
  assert.equal(report.diverged, true);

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

test('never overwrite newer database state', async t => {
  const dir = tempDir(t);
  writeWallets(dir, { wallets: { w1: { credits: 5 } } }, Date.now() - 120_000);
  fs.writeFileSync(path.join(dir, MARKER_NAME), 'v-abc');
  const pool = makePool({ v: { wallets: { w1: { credits: 99 } } }, updated_at: NEWER });

  const report = await inspectWalletRecovery({ pool, dataDir: dir });
  assert.ok(report.blockers.some(b => /newer than the local file/.test(b)));
  const record = await runWalletRecovery({ pool, dataDir: dir, decision: 'push-local', confirm: report.decisions['push-local'] });
  assert.equal(record.result, 'refused');
  assert.match(record.reason, /newer/);
  assert.equal(pool.db.row.v.wallets.w1.credits, 99, 'newer database balance untouched');
  assert.equal(fs.existsSync(path.join(dir, MARKER_NAME)), true, 'marker preserved');
});

test('ambiguous commit / concurrent writer: conditional update loses the race and aborts', async t => {
  const dir = tempDir(t);
  writeWallets(dir, { wallets: { w1: { credits: 5 } } }, Date.now());
  fs.writeFileSync(path.join(dir, MARKER_NAME), 'v-abc');
  const pool = makePool({ v: { wallets: { w1: { credits: 3 } } }, updated_at: OLD });
  pool.db.conflicts = 1;

  const report = await inspectWalletRecovery({ pool, dataDir: dir });
  const record = await runWalletRecovery({ pool, dataDir: dir, decision: 'push-local', confirm: report.decisions['push-local'] });
  assert.equal(record.result, 'refused');
  assert.match(record.reason, /changed during recovery/);
  assert.equal(pool.db.row.v.wallets.w1.credits, 3);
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
  const pool = makePool({ v: { wallets: { w1: { credits: 3 } } }, updated_at: OLD });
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
