import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createAdRewards } from '../server/ad-rewards.js';
import { createAuthManager } from '../server/auth.js';
import { createBillingManager } from '../server/billing.js';
import { createPersister, postgresOptions } from '../server/persist.js';
import pg from 'pg';

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipvoro-release-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('empty or public-default auth keys cannot issue or verify media grants', t => {
  const dir = temp(t);
  const file = path.join(dir, 'auth-secret.key');
  for (const value of ['', 'viracut-auth-secret']) {
    fs.writeFileSync(file, value);
    const auth = createAuthManager(dir);
    assert.throws(() => auth.signMediaAccess('/exports/sample.mp4'), /signing is temporarily unavailable/);
    assert.equal(auth.verifyMediaAccess('/exports/sample.mp4', Date.now() + 1000, 'invalid'), false);
    assert.equal(fs.readFileSync(file, 'utf8'), value);
  }
});

test('valid persisted auth keys keep signed media grants working across instances', t => {
  const dir = temp(t);
  fs.writeFileSync(path.join(dir, 'auth-secret.key'), 'fixture-key-existing-stable');
  const grant = createAuthManager(dir).signMediaAccess('/exports/sample.mp4');
  assert.equal(createAuthManager(dir).verifyMediaAccess('/exports/sample.mp4', grant.exp, grant.sig), true);
});

test('read-only release containment preserves existing balances and refuses mutations', async t => {
  const dir = temp(t);
  const b = createBillingManager(dir);
  const wallet = b.getOrCreateWallet('guest-test');
  const before = fs.readFileSync(path.join(dir, 'wallets.json'), 'utf8');
  const saved = process.env.CLIPVORO_WALLET_READ_ONLY;
  process.env.CLIPVORO_WALLET_READ_ONLY = '1';
  t.after(() => {
    if (saved === undefined) delete process.env.CLIPVORO_WALLET_READ_ONLY;
    else process.env.CLIPVORO_WALLET_READ_ONLY = saved;
  });
  assert.equal(b.getOrCreateWallet('guest-test').credits, wallet.credits);
  assert.throws(() => b.grantCredits('guest-test', 1), { code: 'BILLING_STORE_UNAVAILABLE' });
  assert.throws(() => b.getOrCreateWallet('new-guest'), { code: 'BILLING_STORE_UNAVAILABLE' });
  await assert.rejects(b.createOrder('starter', 'guest-test'), { code: 'BILLING_STORE_UNAVAILABLE' });
  assert.equal(fs.readFileSync(path.join(dir, 'wallets.json'), 'utf8'), before);
});

test('ad capabilities must be issued, mature, and consumed once', () => {
  let now = 0;
  const rewards = createAdRewards({ now: () => now });
  const id = rewards.start();
  assert.equal(rewards.valid(id), false);
  assert.equal(rewards.valid('unknown'), false);
  assert.throws(() => rewards.unlock(id), /finish watching/);
  now += 15_000;
  const token = rewards.unlock(id);
  assert.throws(() => rewards.unlock(id), /expired/);
  assert.equal(createAdRewards().valid(token), false);
  assert.equal(rewards.consume(token), true);
  assert.equal(rewards.consume(token), false);
});

test('ad rewards fail closed when entropy fails or capabilities expire', () => {
  assert.throws(() => createAdRewards({ random: () => { throw new Error('entropy unavailable'); } }).start(), /entropy/);
  let now = 0;
  const rewards = createAdRewards({ now: () => now });
  const id = rewards.start();
  now = 600_000;
  assert.throws(() => rewards.unlock(id), /expired/);
});

test('corrupt or disappeared wallets storage cannot reset balances or mint rewards', t => {
  const dir = temp(t);
  const file = path.join(dir, 'wallets.json');
  const billing = createBillingManager(dir);
  const w = billing.getOrCreateWallet('guest-test');
  const original = fs.readFileSync(file, 'utf8');
  for (const data of ['{broken', '{}', '{"wallets":{"guest-test":{"credits":null}}}']) {
    fs.writeFileSync(file, data);
    assert.throws(() => billing.getOrCreateWallet('guest-test'), { code: 'BILLING_STORE_UNAVAILABLE' });
    assert.throws(() => billing.grantAdCredit('guest-test'), { code: 'BILLING_STORE_UNAVAILABLE' });
    assert.equal(fs.readFileSync(file, 'utf8'), data);
  }
  fs.rmSync(file);
  assert.throws(() => billing.getOrCreateWallet('guest-test'), { code: 'BILLING_STORE_UNAVAILABLE' });
  fs.writeFileSync(file, original);
  assert.equal(billing.getOrCreateWallet('guest-test').credits, w.credits);
});

test('a configured database failing hydration blocks parallel wallet creation', async t => {
  const dir = temp(t);
  const p = createPersister(dir, { pool: { async query() { throw Error('offline'); }, async end() {} } });
  const b = createBillingManager(dir, p);
  assert.equal(await p.init(['wallets.json']), false);
  const results = await Promise.allSettled(['one', 'two', 'one'].map(id => Promise.resolve().then(() => b.getOrCreateWallet(id))));
  assert.ok(results.every(r => r.status === 'rejected' && r.reason.code === 'BILLING_STORE_UNAVAILABLE'));
  assert.equal(fs.existsSync(path.join(dir, 'wallets.json')), false);
});

test('failed mirror writes freeze mutations and retain the local wallet snapshot', async t => {
  const dir = temp(t);
  const p = createPersister(dir, { pool: {
    async query(sql) {
      if (!sql.startsWith('INSERT')) return { rows: [] };
      throw Error('database offline');
    },
    async end() {},
  } });
  assert.equal(await p.init(['wallets.json']), true);
  const b = createBillingManager(dir, p);
  const w = b.getOrCreateWallet('guest-test');
  await p.close();
  assert.throws(() => b.grantAdCredit('guest-test'), { code: 'BILLING_STORE_UNAVAILABLE' });
  const file = path.join(dir, 'wallets.json');
  const localSnapshot = fs.readFileSync(file, 'utf8');
  assert.equal(JSON.parse(localSnapshot).wallets['guest-test'].credits, w.credits);
  const restarted = createPersister(dir, { pool: {
    async query(sql) {
      return { rows: sql.startsWith('SELECT') ? [{ k: 'wallets.json', v: { wallets: {} } }] : [] };
    },
    async end() {},
  } });
  assert.equal(await restarted.init(['wallets.json']), true);
  assert.throws(() => createBillingManager(dir, restarted).getOrCreateWallet('guest-test'), { code: 'BILLING_STORE_UNAVAILABLE' });
  assert.equal(fs.readFileSync(file, 'utf8'), localSnapshot);
  await restarted.close();
});

test('pending wallet marker clears only after the most recent write is mirrored', async t => {
  const dir = temp(t);
  const calls = [];
  const p = createPersister(dir, { pool: {
    async query(sql, args) {
      if (sql.startsWith('INSERT')) calls.push(JSON.parse(args[1]).wallets['guest-test'].credits);
      return { rows: [] };
    },
    async end() {},
  } });
  assert.equal(await p.init(['wallets.json']), true);
  const b = createBillingManager(dir, p);
  await Promise.all([1, 1, 1].map(amount => Promise.resolve().then(() => b.grantCredits('guest-test', amount))));
  assert.ok(fs.existsSync(path.join(dir, 'wallets.pending-sync')));
  await p.close();
  assert.deepEqual(calls, [3, 4, 5, 6]);
  assert.equal(fs.existsSync(path.join(dir, 'wallets.pending-sync')), false);
});

test('invalid mirror snapshots never overwrite an existing local wallet ledger', async t => {
  const dir = temp(t);
  const file = path.join(dir, 'wallets.json');
  createBillingManager(dir).getOrCreateWallet('guest-test');
  const original = fs.readFileSync(file, 'utf8');
  const p = createPersister(dir, { pool: {
    async query(sql) {
      return { rows: sql.startsWith('SELECT') ? [{ k: 'wallets.json', v: { wallets: [] } }] : [] };
    },
    async end() {},
  } });
  assert.equal(await p.init(['wallets.json']), true);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.throws(() => createBillingManager(dir, p).grantCredits('guest-test', 10), { code: 'BILLING_STORE_UNAVAILABLE' });
  await p.close();
});

test('node-postgres preserves authenticated TLS for a Neon-style connection string', () => {
  const url = 'postgresql://fixture@ep-fixture.neon.tech/fixture?sslmode=require&channel_binding=require';
  const client = new pg.Client(postgresOptions(url));
  assert.deepEqual(client.ssl, { rejectUnauthorized: true });
  assert.equal(client.enableChannelBinding, true);
  assert.equal(postgresOptions('postgres://fixture@db.example/localhost?sslmode=disable').ssl.rejectUnauthorized, true);
  assert.equal(postgresOptions('postgres://fixture@localhost/fixture?sslmode=disable').ssl, false);
});

test('a Render internal database URL stays encrypted but does not demand a verifiable identity', () => {
  // Render's internal Postgres URL is a bare service name such as dpg-abc123-a
  // with a self-signed certificate, so verification cannot succeed; a dotted
  // host must keep it.
  const internal = postgresOptions('postgres://user:pass@dpg-abc123-a:5432/viracut');
  assert.deepEqual(internal.ssl, { rejectUnauthorized: false });
  assert.equal(internal.enableChannelBinding, true);
  const external = postgresOptions('postgres://user:pass@dpg-abc123-a.oregon-postgres.render.com:5432/viracut');
  assert.deepEqual(external.ssl, { rejectUnauthorized: true });
  assert.equal(postgresOptions('postgres://user:pass@dpg-abc123-a/viracut?sslmode=disable').ssl.rejectUnauthorized, false);
});

test('a fresh deploy with a configured database generates and mirrors the session signing key', t => {
  const dir = temp(t);
  const synced = [];
  const persister = { sync: (file, value) => synced.push([file, value]) };
  const saved = process.env.DATABASE_URL;
  process.env.DATABASE_URL = 'postgres://user:pass@dpg-abc123-a/viracut';
  t.after(() => {
    if (saved === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = saved;
  });
  // No AUTH_SECRET, no key file: registration must still be able to sign a session.
  const auth = createAuthManager(dir, persister);
  const grant = auth.signMediaAccess('/exports/sample.mp4');
  assert.equal(auth.verifyMediaAccess('/exports/sample.mp4', grant.exp, grant.sig), true);
  assert.equal(synced.length, 1);
  assert.equal(synced[0][0], 'auth-secret.key');
  assert.equal(synced[0][1], fs.readFileSync(path.join(dir, 'auth-secret.key'), 'utf8').trim());
  // A restart over the same directory reuses the persisted key rather than rotating it,
  // so existing sessions stay valid.
  const restarted = createAuthManager(dir, persister);
  assert.equal(restarted.verifyMediaAccess('/exports/sample.mp4', grant.exp, grant.sig), true);
  assert.equal(synced.length, 1);
});
