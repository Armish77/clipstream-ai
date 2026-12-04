// Targeted security corrections (Codex P0-1 / P0-2) against real PostgreSQL.
//
// The stub-pool suite (tests/auth-account-store.test.mjs) proves the account
// logic; the wallet real-PG suite proves concurrent registration, restart
// survival and settlement exactly-once for the flows it covers. This file
// pins the failure modes those suites cannot reach:
//
//   - the database dying AFTER startup: registration and session issuance
//     (login) must fail closed, create nothing, and leave no forked state
//     when the database returns;
//   - the authoritative users row being CORRUPT in PostgreSQL: every path
//     fails closed and the damaged row is never overwritten;
//   - the local mirror write failing AFTER the PostgreSQL commit: the
//     account is durable, so registration must still succeed and the
//     in-process view must match the committed row;
//   - an immediate restart onto a completely fresh local disk: the account
//     and its starter grant survive exactly once;
//   - the purchases switch on the transactional path: credentials present,
//     switch unset — no gateway call is attempted — while a payment that
//     was accepted while sales were on still settles exactly once under
//     concurrent verify + webhook replays after the switch goes off.
//
// Skipped unless REAL_PG_DATABASE_URL points at a disposable server (see
// scripts/real-pg-rehearsal.mjs). Never point it at production.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { createHmac } from 'node:crypto';
import { createAuthManager } from '../server/auth.js';
import { createBillingManager, CREDIT_PACKS } from '../server/billing.js';
import { createPersister, postgresOptions } from '../server/persist.js';

const PG_URL = String(process.env.REAL_PG_DATABASE_URL || '').trim();
const SKIP = PG_URL ? false : 'REAL_PG_DATABASE_URL is not set (see scripts/real-pg-rehearsal.mjs)';
const STARTER = 3;

function tempDir(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `acct-pg-${label}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function withEnv(overrides, fn) {
  const saved = {};
  for (const [key, value] of Object.entries(overrides)) {
    saved[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try { return await fn(); } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const launchEnv = () => ({
  DATABASE_URL: PG_URL,
  CLIPVORO_TRANSACTIONAL_WALLETS: '1',
  CREDIT_ENFORCEMENT: '1',
  CLIPVORO_WALLET_READ_ONLY: undefined,
  AUTH_SECRET: 'account-security-real-pg-secret',
});

async function adminClient(t) {
  const client = new pg.Client(postgresOptions(PG_URL));
  await client.connect();
  t.after(() => client.end().catch(() => {}));
  return client;
}

async function resetDatabase(t) {
  const client = await adminClient(t);
  await client.query('DROP TABLE IF EXISTS viracut_state');
  return client;
}

async function stack(dataDir) {
  const persister = createPersister(dataDir);
  const ready = await persister.init(['users.json', 'wallets.json', 'auth-secret.key', 'billing-secret.key']);
  assert.equal(ready, true, 'persister must initialise against the real database');
  return {
    persister,
    auth: createAuthManager(dataDir, persister),
    billing: createBillingManager(dataDir, persister),
  };
}

test('database dying after startup fails registration and login closed, then recovers without forking', { skip: SKIP }, async t => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  const admin = await resetDatabase(t);
  const dir = tempDir(t, 'outage');
  await withEnv(launchEnv(), async () => {
    const { persister, auth } = await stack(dir);
    const first = await auth.registerUser('first@outage.test', 'password-1', 'First');
    assert.ok(first.id);

    // Kill every pooled backend and refuse new connections: the database is
    // unavailable mid-flight, not merely misconfigured at boot. The control
    // connection sits on template1 — a database cannot disallow connections
    // to itself.
    const control = new pg.Client(postgresOptions(PG_URL.replace('/postgres?', '/template1?')));
    await control.connect();
    t.after(() => control.end().catch(() => {}));
    const adminPid = (await admin.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    await control.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
        WHERE datname = 'postgres' AND pid <> pg_backend_pid() AND pid <> $1`, [adminPid]);
    await control.query('ALTER DATABASE postgres WITH ALLOW_CONNECTIONS false');
    try {
      await assert.rejects(() => auth.registerUser('second@outage.test', 'password-1'),
        { code: 'ACCOUNT_STORE_UNAVAILABLE', status: 503 }, 'registration fails closed during the outage');
      await assert.rejects(() => auth.loginUser('first@outage.test', 'password-1'),
        { code: 'ACCOUNT_STORE_UNAVAILABLE', status: 503 }, 'session issuance fails closed during the outage');
    } finally {
      await control.query('ALTER DATABASE postgres WITH ALLOW_CONNECTIONS true');
    }

    // Recovery: the pre-outage account is intact and singular, the refused
    // registration left nothing behind, and it can now register cleanly.
    const again = await auth.loginUser('first@outage.test', 'password-1');
    assert.equal(again.id, first.id, 'the original account survives the outage');
    const second = await auth.registerUser('second@outage.test', 'password-1', 'Second');
    assert.ok(second.id, 'the refused registration can be retried after recovery');
    const row = await admin.query("SELECT v FROM viracut_state WHERE k = 'users.json'");
    const emails = Object.keys(row.rows[0].v).sort();
    assert.deepEqual(emails, ['first@outage.test', 'second@outage.test'], 'exactly the two durable accounts exist');
    await persister.close();
  });
});

test('a corrupt authoritative account row fails closed and is never overwritten', { skip: SKIP }, async t => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  const admin = await resetDatabase(t);
  const dir = tempDir(t, 'corrupt');
  await withEnv(launchEnv(), async () => {
    const first = await stack(dir);
    await first.auth.registerUser('owner@corrupt.test', 'password-1', 'Owner');
    await first.persister.close();

    for (const corrupt of [{ 'owner@corrupt.test': { nope: true } }, 'just-a-string', 42]) {
      await admin.query('UPDATE viracut_state SET v = $2::jsonb WHERE k = $1', ['users.json', JSON.stringify(corrupt)]);
      const fresh = await stack(dir);
      await assert.rejects(() => fresh.auth.registerUser('new@corrupt.test', 'password-1'),
        { code: 'ACCOUNT_STORE_UNAVAILABLE' }, 'registration refuses a corrupt account store');
      await assert.rejects(() => fresh.auth.loginUser('owner@corrupt.test', 'password-1'),
        { code: 'ACCOUNT_STORE_UNAVAILABLE' }, 'login refuses a corrupt account store');
      assert.equal(fresh.auth.getSessionUser({ headers: { cookie: '' } }), null, 'no session is issued');
      const row = await admin.query("SELECT v FROM viracut_state WHERE k = 'users.json'");
      assert.deepEqual(row.rows[0].v, corrupt, 'the corrupt row is preserved for recovery, never overwritten');
      await fresh.persister.close();
    }
  });
});

test('a failed local mirror write after the commit does not deny a durable registration', { skip: SKIP }, async t => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  const admin = await resetDatabase(t);
  const dir = tempDir(t, 'mirror');
  await withEnv(launchEnv(), async () => {
    const { persister, auth } = await stack(dir);
    // Sabotage the local mirror target: users.json becomes a directory, so
    // the atomic rename after the PostgreSQL commit cannot succeed.
    fs.rmSync(path.join(dir, 'users.json'), { force: true });
    fs.mkdirSync(path.join(dir, 'users.json'));

    const user = await auth.registerUser('durable@mirror.test', 'password-1', 'Durable');
    assert.ok(user.id, 'registration succeeds on the strength of the committed row');

    const row = await admin.query("SELECT v FROM viracut_state WHERE k = 'users.json'");
    assert.ok(row.rows[0].v['durable@mirror.test'], 'the account is in PostgreSQL');

    // The in-process view matches the committed row: a session minted for
    // the new account validates immediately, not only after a restart.
    const payload = Buffer.from(JSON.stringify({ email: 'durable@mirror.test', iat: Date.now(), exp: Date.now() + 60000 })).toString('base64url');
    const sig = createHmac('sha256', process.env.AUTH_SECRET).update(payload).digest('base64url').slice(0, 32);
    const session = auth.getSessionUser({ headers: { cookie: `vc_session=${encodeURIComponent(`${payload}.${sig}`)}` } });
    assert.equal(session?.id, user.id, 'the issued session validates against the committed account');
    await persister.close();
  });
});

test('immediate restart onto a fresh local disk keeps the account and grants the starter credits once', { skip: SKIP }, async t => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  await resetDatabase(t);
  const dirA = tempDir(t, 'restart-a');
  const dirB = tempDir(t, 'restart-b');
  await withEnv(launchEnv(), async () => {
    const first = await stack(dirA);
    const user = await first.auth.registerUser('restart@fresh.test', 'password-1', 'Restart');
    const wallet = await first.billing.getOrCreateWallet(user.walletId);
    assert.equal(wallet.credits, STARTER);
    await first.persister.close();

    // Immediate restart with total local-disk loss: new data dir, same DB.
    const second = await stack(dirB);
    const loggedIn = await second.auth.loginUser('restart@fresh.test', 'password-1');
    assert.equal(loggedIn.id, user.id, 'the same account identity logs in after restart');
    const restored = await second.billing.getOrCreateWallet(user.walletId);
    assert.equal(restored.credits, STARTER, 'the balance survives');
    assert.equal(restored.history.filter(h => h.type === 'bonus').length, 1, 'the starter grant was applied exactly once');
    await assert.rejects(() => second.auth.registerUser('restart@fresh.test', 'password-2'),
      /already exists/, 'the identity cannot be re-registered after restart');
    await second.persister.close();
  });
});

test('purchases switch: credentials without the switch attempt no gateway call; accepted payments still settle exactly once', { skip: SKIP }, async t => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  await resetDatabase(t);
  const dir = tempDir(t, 'switch');
  const KEY_SECRET = 'purchases-switch-real-pg-secret';
  const orders = new Map();
  let gatewayCalls = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.endsWith('/v1/orders') && opts.method === 'POST') {
      gatewayCalls += 1;
      const body = JSON.parse(opts.body);
      const order = { id: `order_pg_${orders.size + 1}`, amount: body.amount, currency: 'INR', status: 'created', notes: body.notes };
      orders.set(order.id, order);
      return { ok: true, json: async () => order };
    }
    const match = /\/v1\/orders\/([^/?]+)/.exec(u);
    if (match && orders.has(match[1])) return { ok: true, json: async () => orders.get(match[1]) };
    return { ok: false, json: async () => ({ error: { description: 'not found' } }) };
  };
  t.after(() => { globalThis.fetch = realFetch; });

  await withEnv({
    ...launchEnv(),
    RAZORPAY_KEY_ID: 'rzp_test_switch_pg',
    RAZORPAY_KEY_SECRET: KEY_SECRET,
    RAZORPAY_WEBHOOK_SECRET: 'whsec_switch_pg',
    CLIPVORO_PURCHASES_ENABLED: undefined,
  }, async () => {
    const { persister, billing } = await stack(dir);
    assert.equal(billing.isGatewayConfigured(), true, 'credentials are present');
    assert.equal(billing.isPurchasesEnabled(), false, 'the switch is off');
    await assert.rejects(() => billing.createOrder('creator', 'vc_pg_switch'), /not available right now/);
    assert.equal(gatewayCalls, 0, 'a refused purchase never reaches the gateway');

    // A payment accepted while sales were on must still settle — exactly
    // once — after the switch goes off, under concurrent verify + webhook
    // deliveries (including a webhook replay under a fresh event id).
    process.env.CLIPVORO_PURCHASES_ENABLED = '1';
    const order = await billing.createOrder('creator', 'vc_pg_switch');
    delete process.env.CLIPVORO_PURCHASES_ENABLED;
    const pack = CREDIT_PACKS.find(p => p.id === 'creator');
    const paymentId = 'pay_pg_switch';
    const confirmation = {
      packId: 'creator',
      razorpay_order_id: order.orderId,
      razorpay_payment_id: paymentId,
      razorpay_signature: createHmac('sha256', KEY_SECRET).update(`${order.orderId}|${paymentId}`).digest('hex'),
    };
    const hookBody = JSON.stringify({
      event: 'payment.captured',
      payload: { payment: { entity: { id: paymentId, order_id: order.orderId, amount: pack.amountPaise, currency: 'INR', status: 'captured' } } },
    });
    const hookSig = createHmac('sha256', 'whsec_switch_pg').update(hookBody).digest('hex');
    const results = await Promise.allSettled([
      billing.verifyAndCredit(confirmation),
      billing.handleWebhook({ rawBody: hookBody, signature: hookSig, eventId: 'evt_pg_1' }),
      billing.handleWebhook({ rawBody: hookBody, signature: hookSig, eventId: 'evt_pg_2' }),
      billing.verifyAndCredit(confirmation),
    ]);
    const rejected = results.filter(r => r.status === 'rejected');
    assert.equal(rejected.length, 0, `no settlement attempt may fail: ${rejected.map(r => r.reason?.message).join('; ')}`);
    const settled = await billing.getOrCreateWallet('vc_pg_switch');
    assert.equal(settled.credits, STARTER + pack.credits, 'the payment credited exactly once across all four attempts');
    assert.equal(settled.history.filter(h => h.type === 'purchase').length, 1, 'exactly one purchase entry exists');
    await persister.close();
  });
});
