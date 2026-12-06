// V-5 regression: a brand-new database has no viracut_state row for wallets.
// The transactional path used to reject the missing snapshot, so the very first
// wallet operation on a fresh database returned 503 forever. Found against a
// real PostgreSQL 17 instance; the original mock always pre-seeded a row.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPersister } from '../server/persist.js';
import { createBillingManager } from '../server/billing.js';

function emptyRowPool() {
  const db = { row: null, inserts: 0, updates: 0 };
  const pool = {
    db,
    async query(sql) {
      if (sql.startsWith('SELECT')) return { rows: db.row ? [{ k: 'wallets.json', v: structuredClone(db.row) }] : [] };
      if (/CREATE TABLE/.test(sql)) return { rows: [] };
      throw new Error(`unexpected pool.query: ${sql.slice(0, 30)}`);
    },
    async end() {},
    async connect() {
      let staged = db.row ? structuredClone(db.row) : null;
      return {
        async query(sql, args) {
          if (sql === 'BEGIN' || sql.startsWith('SET LOCAL')) return { rowCount: 0, rows: [] };
          if (sql.startsWith('INSERT INTO')) {
            db.inserts++;
            if (db.row === null) { db.row = JSON.parse(args[1]); staged = structuredClone(db.row); }
            return { rowCount: db.row ? 1 : 0, rows: [] };
          }
          if (sql.startsWith('SELECT')) {
            if (db.row === null) return { rows: [] };
            return { rows: [{ v: structuredClone(db.row) }] };
          }
          if (sql.startsWith('UPDATE')) { db.updates++; staged = JSON.parse(args[1]); return { rowCount: 1, rows: [] }; }
          if (sql === 'COMMIT') { db.row = staged; return { rowCount: 0, rows: [] }; }
          if (sql === 'ROLLBACK') return { rowCount: 0, rows: [] };
          throw new Error(`unexpected client.query: ${sql.slice(0, 30)}`);
        },
        release() {},
      };
    },
  };
  return pool;
}

test('an empty database seeds the wallet row instead of failing closed', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wallet-boot-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const previous = {
    t: process.env.CLIPVORO_TRANSACTIONAL_WALLETS,
    r: process.env.CLIPVORO_WALLET_READ_ONLY,
    d: process.env.DATABASE_URL,
    e: process.env.CREDIT_ENFORCEMENT,
  };
  process.env.CLIPVORO_TRANSACTIONAL_WALLETS = '1';
  process.env.CREDIT_ENFORCEMENT = '1';
  process.env.DATABASE_URL = 'postgres://user@example.test/db';
  delete process.env.CLIPVORO_WALLET_READ_ONLY;
  t.after(() => {
    for (const [key, value] of [['CLIPVORO_TRANSACTIONAL_WALLETS', previous.t], ['CLIPVORO_WALLET_READ_ONLY', previous.r], ['DATABASE_URL', previous.d], ['CREDIT_ENFORCEMENT', previous.e]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });

  const pool = emptyRowPool();
  const persister = createPersister(dir, { pool });
  assert.equal(await persister.init(['wallets.json']), true);
  const billing = createBillingManager(dir, persister);

  const wallet = await billing.getOrCreateWallet('fresh-wallet');
  assert.ok(wallet.credits > 0, 'starter credits are issued on a fresh database');
  assert.ok(pool.db.row && pool.db.row.wallets['fresh-wallet'], 'row was created with the wallet');

  const granted = await billing.applyAdminCredits({ walletId: 'fresh-wallet', delta: 5, txId: 'bootstrap-tx-1' });
  assert.equal(granted.duplicate, false);
  assert.equal(pool.db.row.wallets['fresh-wallet'].credits, wallet.credits + 5);
  // The seed runs inside every transaction but must never overwrite: DO NOTHING
  // keeps the existing row, which is why the balance above is exact.
  assert.ok(pool.db.inserts >= 1, 'seed insert ran');
  assert.equal(pool.db.row.wallets['fresh-wallet'].credits, wallet.credits + 5, 'seed did not reset the wallet');
});
