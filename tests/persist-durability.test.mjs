// Persist durability (MM-1201/1202): the Neon mirror must never regress
// a file to an older snapshot, and a clean shutdown must not drop
// in-flight mirror writes. Uses an injected fake pool — no real database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

const { createPersister } = await import('../server/persist.js');

function fakePool({ delays = [] } = {}) {
  const calls = [];
  let ended = false;
  return {
    calls,
    get ended() { return ended; },
    async query(sql, params) {
      if (/CREATE TABLE|SELECT k, v/.test(sql)) return { rows: [] };
      const delay = delays[calls.length] || 0;
      const rec = { file: params?.[0], value: params?.[1], startedAt: Date.now() };
      calls.push(rec);
      if (delay) await new Promise(r => setTimeout(r, delay));
      rec.finishedAt = Date.now();
      return { rows: [] };
    },
    async end() { ended = true; },
    on() {},
  };
}

test('syncs of the same file are serialized: an older snapshot can never land after a newer one', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipvoro-persist-'));
  const pool = fakePool({ delays: [60, 0, 0] }); // first write is SLOW
  const p = createPersister(dir, { pool });
  assert.equal(await p.init(['wallets.json']), true);
  p.sync('wallets.json', { v: 1 });
  p.sync('wallets.json', { v: 2 });
  p.sync('wallets.json', { v: 3 });
  await p.close();
  const writes = pool.calls.filter(c => c.file === 'wallets.json');
  assert.deepEqual(writes.map(c => JSON.parse(c.value).v), [1, 2, 3]);
  // Serialization proof: each write starts only after the previous finished.
  for (let i = 1; i < writes.length; i++) {
    assert.ok(writes[i].startedAt >= writes[i - 1].finishedAt, `write ${i} overlapped write ${i - 1}`);
  }
  assert.equal(pool.ended, true);
});

test('close() drains in-flight syncs before ending the pool', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipvoro-persist-'));
  const pool = fakePool({ delays: [50] });
  const p = createPersister(dir, { pool });
  await p.init(['wallets.json']);
  p.sync('wallets.json', { v: 99 });
  await p.close(); // must wait for the 50ms write
  const writes = pool.calls.filter(c => c.file === 'wallets.json');
  assert.equal(writes.length, 1);
  assert.ok(writes[0].finishedAt, 'write finished before pool ended');
  assert.equal(pool.ended, true);
});

test('different files still sync in parallel (no global lock)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipvoro-persist-'));
  const pool = fakePool({ delays: [40, 0] });
  const p = createPersister(dir, { pool });
  await p.init(['a.json', 'b.json']);
  p.sync('a.json', { v: 1 });
  p.sync('b.json', { v: 2 });
  await p.close();
  const a = pool.calls.find(c => c.file === 'a.json');
  const b = pool.calls.find(c => c.file === 'b.json');
  assert.ok(b.startedAt < a.finishedAt, 'b should not wait for a');
});

test('hydration writes are complete valid JSON with no temp files left behind', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipvoro-persist-'));
  const pool = {
    async query(sql) {
      if (/SELECT k, v/.test(sql)) return { rows: [{ k: 'wallets.json', v: { wallets: { w1: { credits: 7 } } } }] };
      return { rows: [] };
    },
    async end() {},
    on() {},
  };
  const p = createPersister(dir, { pool });
  assert.equal(await p.init(['wallets.json']), true);
  const parsed = JSON.parse(fs.readFileSync(path.join(dir, 'wallets.json'), 'utf8'));
  assert.equal(parsed.wallets.w1.credits, 7);
  assert.deepEqual(fs.readdirSync(dir).filter(f => f.endsWith('.tmp')), []);
});

test('no DATABASE_URL and no injected pool: persister is inert and close is safe', async () => {
  const saved = process.env.DATABASE_URL;
  delete process.env.DATABASE_URL;
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipvoro-persist-'));
    const p = createPersister(dir);
    assert.equal(p.isEnabled(), false);
    assert.equal(await p.init(['wallets.json']), false);
    p.sync('wallets.json', { v: 1 }); // must not throw
    await p.close();
  } finally {
    if (saved !== undefined) process.env.DATABASE_URL = saved;
  }
});
