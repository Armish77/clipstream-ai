// Real PostgreSQL wallet durability (opt-in).
//
// The in-memory suites prove the logic; only a real server proves the SQL:
// row locking, ON CONFLICT seeds, lock_timeout, jsonb round-tripping and
// hydration. This file runs against a real PostgreSQL 17 instance and is
// skipped unless REAL_PG_DATABASE_URL points at one. It uses no production
// database: scripts/real-pg-rehearsal.mjs starts a throwaway embedded server
// in a temp directory and sets the variable.
//
//   node scripts/real-pg-rehearsal.mjs
//
// to run a test against an existing disposable server:
//   REAL_PG_DATABASE_URL="postgres://postgres@127.0.0.1:55432/postgres?sslmode=disable" \
//     node --test --test-concurrency=1 tests/wallet-real-postgres.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { createHash, createHmac } from 'node:crypto';
import { createBillingManager } from '../server/billing.js';
import { createPersister, postgresOptions } from '../server/persist.js';
import { createAuthManager } from '../server/auth.js';

const PG_URL = String(process.env.REAL_PG_DATABASE_URL || '').trim();
const SKIP = PG_URL ? false : 'REAL_PG_DATABASE_URL is not set (see scripts/real-pg-rehearsal.mjs)';
const STARTER = 3;

function tempDir(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `real-pg-${label}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function withEnv(t, overrides, fn) {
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

const transactionalEnv = { DATABASE_URL: PG_URL, CLIPVORO_TRANSACTIONAL_WALLETS: '1', CLIPVORO_WALLET_READ_ONLY: undefined, CREDIT_ENFORCEMENT: '1', FREE_STARTER_CREDITS: String(STARTER) };
const localEnv = { DATABASE_URL: PG_URL, CLIPVORO_TRANSACTIONAL_WALLETS: undefined, CLIPVORO_WALLET_READ_ONLY: undefined, CREDIT_ENFORCEMENT: '1', FREE_STARTER_CREDITS: String(STARTER) };

async function resetDatabase(t) {
  const client = new pg.Client(postgresOptions(PG_URL));
  await client.connect();
  t.after(() => client.end().catch(() => {}));
  await client.query('DROP TABLE IF EXISTS viracut_state');
  return client;
}

async function manager(dataDir, { transactional = true } = {}) {
  const persister = createPersister(dataDir);
  const ready = await persister.init(['wallets.json']);
  assert.equal(ready, true, 'persister must initialise against the real database');
  return { persister, manager: createBillingManager(dataDir, persister) };
}

test('a brand-new database bootstraps instead of failing closed (V-5)', { skip: SKIP }, async t => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  await resetDatabase(t);
  const dir = tempDir(t, 'bootstrap');
  await withEnv(t, transactionalEnv, async () => {
    const { persister, manager: billing } = await manager(dir);
    const wallet = await billing.getOrCreateWallet('w-boot');
    assert.equal(wallet.credits, STARTER, 'starter credits granted on a fresh database');
    const row = await persister.isEnabled();
    assert.equal(row, true);
    await persister.close();
  });
});

test('starter credits are granted once across restarts', { skip: SKIP }, async t => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  await resetDatabase(t);
  const dir = tempDir(t, 'restart');
  await withEnv(t, transactionalEnv, async () => {
    const first = await manager(dir);
    assert.equal((await first.manager.getOrCreateWallet('w-restart')).credits, STARTER);
    await first.persister.close();

    const second = await manager(dir);
    const wallet = await second.manager.getOrCreateWallet('w-restart');
    assert.equal(wallet.credits, STARTER, 'no duplicate starter grant after restart');
    assert.equal(wallet.history.filter(h => h.type === 'bonus').length, 1);
    await second.persister.close();
  });
});

test('concurrent grants with one idempotency id apply exactly once', { skip: SKIP }, async t => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  await resetDatabase(t);
  const dir = tempDir(t, 'idempotent');
  await withEnv(t, transactionalEnv, async () => {
    const a = await manager(dir);
    const b = await manager(dir);
    await a.manager.getOrCreateWallet('w-tx');
    const grant = { walletId: 'w-tx', delta: 5, txId: 'grant-0001', adminEmail: 'release@test' };
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => (i % 2 ? a : b).manager.applyAdminCredits(grant)));
    assert.equal(results.filter(r => r.duplicate === false).length, 1, 'exactly one application');
    assert.equal((await b.manager.getOrCreateWallet('w-tx')).credits, STARTER + 5);
    await a.persister.close();
    await b.persister.close();
  });
});

test('concurrent settlements never overdraw the balance', { skip: SKIP }, async t => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  await resetDatabase(t);
  const dir = tempDir(t, 'overdraft');
  await withEnv(t, transactionalEnv, async () => {
    const a = await manager(dir);
    const b = await manager(dir);
    await a.manager.getOrCreateWallet('w-spend');
    await a.manager.applyAdminCredits({ walletId: 'w-spend', delta: STARTER, txId: 'top-up-01' });
    assert.equal((await a.manager.getOrCreateWallet('w-spend')).credits, STARTER * 2);

    const attempts = await Promise.all(Array.from({ length: 12 }, async (_, i) => {
      const billing = i % 2 ? a.manager : b.manager;
      const hold = await billing.reserveExport('w-spend', 'concurrency');
      if (!hold) return 'refused';
      try { await hold.commit(); return 'settled'; } catch { return 'threw'; }
    }));
    const settled = attempts.filter(x => x === 'settled').length;
    assert.equal(settled, STARTER * 2, 'exactly the funded number of settlements succeed');
    assert.equal((await b.manager.getOrCreateWallet('w-spend')).credits, 0, 'balance never goes negative');
    await a.persister.close();
    await b.persister.close();
  });
});

test('a competing row lock times out and the wallet fails closed', { skip: SKIP }, async t => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  const client = await resetDatabase(t);
  const dir = tempDir(t, 'lock');
  await withEnv(t, transactionalEnv, async () => {
    const { persister, manager: billing } = await manager(dir);
    await billing.getOrCreateWallet('w-lock');
    await client.query('BEGIN');
    await client.query('SELECT v FROM viracut_state WHERE k = $1 FOR UPDATE', ['wallets.json']);
    const started = Date.now();
    await assert.rejects(
      () => billing.applyAdminCredits({ walletId: 'w-lock', delta: 99, txId: 'blocked-01' }),
      error => error.code === 'BILLING_STORE_UNAVAILABLE',
    );
    assert.ok(Date.now() - started >= 4000, 'the 5s lock_timeout was actually reached');
    await client.query('ROLLBACK');
    assert.equal((await billing.getOrCreateWallet('w-lock')).credits, STARTER, 'no partial write');
    await persister.close();
  });
});

test('legacy wallets.json migrates whole and rollback hydrates it back', { skip: SKIP }, async t => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  const client = await resetDatabase(t);
  const dir = tempDir(t, 'migrate');
  const legacy = {
    wallets: {
      'w-legacy': {
        walletId: 'w-legacy', credits: 7, email: 'legacy@test', history: [{ type: 'bonus', credits: 3, note: 'Free starter credits', at: new Date().toISOString() }],
      },
    },
    usedPayments: { pay_legacy: { walletId: 'w-legacy', packId: 'starter', credits: 25, at: new Date().toISOString() } },
    adminTx: { 'legacy-grant': { txId: 'legacy-grant', walletId: 'w-legacy', delta: 4 } },
    reservations: { 'w-legacy': 1 },
  };
  fs.writeFileSync(path.join(dir, 'wallets.json'), JSON.stringify(legacy, null, 2));

  // Step 1 — rehearsal: local mode imports the file into the database once.
  await withEnv(t, localEnv, async () => {
    const persister = createPersister(dir);
    assert.equal(await persister.init(['wallets.json']), true);
    const row = await client.query('SELECT v FROM viracut_state WHERE k = $1', ['wallets.json']);
    assert.equal(row.rows[0].v.wallets['w-legacy'].credits, 7);
    assert.ok(row.rows[0].v.usedPayments.pay_legacy, 'payment idempotency record migrated');
    assert.ok(row.rows[0].v.adminTx['legacy-grant'], 'admin idempotency record migrated');
    assert.equal(row.rows[0].v.reservations['w-legacy'], 1, 'pending reservations migrated');
    await persister.close();
  });

  // Step 2 — transactional mode reads the migrated balances.
  await withEnv(t, transactionalEnv, async () => {
    const { persister, manager: billing } = await manager(dir);
    const wallet = await billing.getOrCreateWallet('w-legacy');
    assert.equal(wallet.credits, 7, 'existing balance preserved');
    assert.equal(wallet.history.filter(h => h.type === 'bonus').length, 1, 'no duplicated starter credits');
    await billing.applyAdminCredits({ walletId: 'w-legacy', delta: 2, txId: 'post-migration-01' });
    const after = await client.query('SELECT v FROM viracut_state WHERE k = $1', ['wallets.json']);
    assert.equal(after.rows[0].v.wallets['w-legacy'].credits, 9);
    assert.ok(after.rows[0].v.adminTx['post-migration-01'], 'idempotency record committed with the balance');
    await persister.close();
  });

  // Step 3 — rollback: local mode hydrates wallets.json from the database.
  fs.rmSync(path.join(dir, 'wallets.json'));
  await withEnv(t, localEnv, async () => {
    const persister = createPersister(dir);
    assert.equal(await persister.init(['wallets.json']), true);
    const hydrated = JSON.parse(fs.readFileSync(path.join(dir, 'wallets.json'), 'utf8'));
    assert.equal(hydrated.wallets['w-legacy'].credits, 9, 'rollback sees the committed balance');
    assert.ok(hydrated.usedPayments.pay_legacy);
    await persister.close();
  });
});

// ── Payment settlement ──────────────────────────────────────────────────────
// These exercise the real SQL path with a stubbed gateway, which is the only
// way to test settlement without calling Razorpay. Every case below is either
// a duplicate/concurrent/replay attack that could have granted credits twice,
// or an availability failure that could have 503'd a paid checkout.
const GATEWAY_ENV = {
  ...transactionalEnv,
  RAZORPAY_KEY_ID: 'rzp_test_release',
  RAZORPAY_KEY_SECRET: 'rzp_test_secret_for_release_audit',
  RAZORPAY_WEBHOOK_SECRET: 'whsec_release_audit_secret',
  CLIPVORO_PURCHASES_ENABLED: '1',
};
const CREATOR = { id: 'creator', credits: 100, amountPaise: 29900 };

function stubFetch(t, handler) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  t.after(() => { globalThis.fetch = original; });
}

const gatewayOrder = (notes, overrides = {}) => ({
  id: 'order_release', amount: CREATOR.amountPaise, currency: 'INR', status: 'created', notes,
  ...overrides,
});

function orderFetch(order, delayMs = 0) {
  return async () => {
    if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs));
    return new Response(JSON.stringify(order), { status: 200, headers: { 'content-type': 'application/json' } });
  };
}

const webhookBody = (paymentId, orderId = 'order_release') => JSON.stringify({
  event: 'payment.captured',
  payload: { payment: { entity: { id: paymentId, order_id: orderId, status: 'captured', amount: CREATOR.amountPaise } } },
});

const webhookSig = body => createHmac('sha256', GATEWAY_ENV.RAZORPAY_WEBHOOK_SECRET).update(body).digest('hex');
const verifySig = (orderId, paymentId) => createHmac('sha256', GATEWAY_ENV.RAZORPAY_KEY_SECRET)
  .update(`${orderId}|${paymentId}`).digest('hex');

test('duplicate webhook deliveries credit exactly once (distinct event ids)', { skip: SKIP }, async t => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  await resetDatabase(t);
  const dir = tempDir(t, 'webhook-dupe');
  await withEnv(t, GATEWAY_ENV, async () => {
    const { persister, manager: billing } = await manager(dir);
    await billing.getOrCreateWallet('w-pay');
    stubFetch(t, orderFetch(gatewayOrder({ walletId: 'w-pay', packId: 'creator', credits: '100' })));
    const body = webhookBody('pay_dupe_1');
    const first = await billing.handleWebhook({ rawBody: body, signature: webhookSig(body), eventId: 'evt_1' });
    const second = await billing.handleWebhook({ rawBody: body, signature: webhookSig(body), eventId: 'evt_2' });
    assert.equal(first.credited, true, 'first delivery credits');
    assert.equal(second.credited, false, 'second delivery is a no-op');
    assert.equal(second.duplicate, true);
    assert.equal((await billing.getOrCreateWallet('w-pay')).credits, STARTER + CREATOR.credits, 'credited once');
    await persister.close();
  });
});

test('concurrent verify and webhook settlement of one payment credits once', { skip: SKIP }, async t => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  await resetDatabase(t);
  const dir = tempDir(t, 'webhook-race');
  await withEnv(t, GATEWAY_ENV, async () => {
    const a = await manager(dir);
    const b = await manager(dir);
    await a.manager.getOrCreateWallet('w-race');
    stubFetch(t, orderFetch(gatewayOrder({ walletId: 'w-race', packId: 'creator', credits: '100' })));
    const body = webhookBody('pay_race_1');
    const signature = webhookSig(body);
    const calls = Array.from({ length: 10 }, (_, i) => (i % 2 ? a : b).manager.handleWebhook({
      rawBody: body, signature, eventId: `evt_race_${i}`,
    }));
    const verifies = Array.from({ length: 10 }, (_, i) => (i % 2 ? a : b).manager.verifyAndCredit({
      walletId: 'w-race', packId: 'creator', razorpay_order_id: 'order_release',
      razorpay_payment_id: 'pay_race_1', razorpay_signature: verifySig('order_release', 'pay_race_1'),
    }));
    const results = await Promise.all([...calls, ...verifies]);
    const granted = results.filter(r => r.credited === true || r.duplicate === false).length;
    assert.equal(granted, 1, 'exactly one settlement granted credits across 20 concurrent deliveries');
    assert.equal((await b.manager.getOrCreateWallet('w-race')).credits, STARTER + CREATOR.credits);
    await a.persister.close();
    await b.persister.close();
  });
});

test('a credited payment id replayed against a cheaper order cannot re-credit', { skip: SKIP }, async t => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  await resetDatabase(t);
  const dir = tempDir(t, 'webhook-replay');
  await withEnv(t, GATEWAY_ENV, async () => {
    const { persister, manager: billing } = await manager(dir);
    await billing.getOrCreateWallet('w-replay');
    stubFetch(t, orderFetch(gatewayOrder({ walletId: 'w-replay', packId: 'creator', credits: '100' })));
    const body = webhookBody('pay_replay_1');
    assert.equal((await billing.handleWebhook({ rawBody: body, signature: webhookSig(body), eventId: 'evt_r1' })).credited, true);
    // Same payment id, different (cheaper) order: the idempotency record wins.
    stubFetch(t, orderFetch(gatewayOrder({ walletId: 'w-replay', packId: 'starter', credits: '25' }, { id: 'order_cheap', amount: 9900 })));
    const replay = await billing.handleWebhook({ rawBody: body, signature: webhookSig(body), eventId: 'evt_r2' });
    assert.equal(replay.credited, false, 'replay grants nothing');
    assert.equal(replay.duplicate, true, 'recognised as an already-settled payment');
    assert.equal((await billing.getOrCreateWallet('w-replay')).credits, STARTER + CREATOR.credits, 'balance untouched by the replay');
    await persister.close();
  });
});

test('an order whose amount disagrees with its pack is never credited', { skip: SKIP }, async t => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  await resetDatabase(t);
  const dir = tempDir(t, 'webhook-amount');
  await withEnv(t, GATEWAY_ENV, async () => {
    const { persister, manager: billing } = await manager(dir);
    await billing.getOrCreateWallet('w-amount');
    // Notes claim the 100-credit pack but the order was only paid at ₹99.
    stubFetch(t, orderFetch(gatewayOrder({ walletId: 'w-amount', packId: 'creator', credits: '100' }, { amount: 9900 })));
    const body = webhookBody('pay_amount_1');
    const result = await billing.handleWebhook({ rawBody: body, signature: webhookSig(body), eventId: 'evt_a1' });
    assert.equal(result.credited, false);
    assert.equal(result.unresolved, true);
    assert.match(result.error, /amount does not match/i);
    assert.equal((await billing.getOrCreateWallet('w-amount')).credits, STARTER, 'no credits moved');
    await persister.close();
  });
});

test('a gateway call never holds the wallet row lock', { skip: SKIP }, async t => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  await resetDatabase(t);
  const dir = tempDir(t, 'gateway-lock');
  await withEnv(t, GATEWAY_ENV, async () => {
    const a = await manager(dir);
    const b = await manager(dir);
    await a.manager.getOrCreateWallet('w-gw');
    await a.manager.getOrCreateWallet('w-other');
    // Longer than the 5s lock_timeout: the old code held the row lock here, so
    // this unrelated wallet write failed with a 503 after five seconds.
    stubFetch(t, orderFetch({ id: 'order_slow', amount: CREATOR.amountPaise, currency: 'INR' }, 6000));
    const order = a.manager.createOrder('creator', 'w-gw');
    await new Promise(resolve => setTimeout(resolve, 250));
    const started = Date.now();
    const grant = await b.manager.applyAdminCredits({ walletId: 'w-other', delta: 4, txId: 'during-gateway-01' });
    const elapsed = Date.now() - started;
    assert.equal(grant.credits, STARTER + 4, 'the unrelated wallet write succeeded');
    assert.ok(elapsed < 2000, `wallet writes are not serialised behind the gateway call (took ${elapsed}ms)`);
    const placed = await order;
    assert.equal(placed.orderId, 'order_slow');
    await a.persister.close();
    await b.persister.close();
  });
});

test('a lost database connection fails wallet writes closed', { skip: SKIP }, async t => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  await resetDatabase(t);
  const dir = tempDir(t, 'outage');
  await withEnv(t, transactionalEnv, async () => {
    const { persister, manager: billing } = await manager(dir);
    await billing.getOrCreateWallet('w-outage');
    await persister.close();
    await assert.rejects(
      () => billing.applyAdminCredits({ walletId: 'w-outage', delta: 10, txId: 'outage-01' }),
      error => error.code === 'BILLING_STORE_UNAVAILABLE',
    );
  });
});

test('read-only containment refuses wallet writes and persists nothing', { skip: SKIP }, async t => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  const client = await resetDatabase(t);
  const dir = tempDir(t, 'read-only');
  await withEnv(t, { ...transactionalEnv, CLIPVORO_WALLET_READ_ONLY: '1' }, async () => {
    const a = await manager(dir);
    // The read-only gate must hold even though the database is healthy.
    // `walletMode` resolves read-only to a non-transactional, fail-closed
    // persister, so this throws synchronously rather than rejecting.
    let refusal = null;
    try { await a.manager.getOrCreateWallet('w-ro'); } catch (error) { refusal = error; }
    assert.equal(refusal?.code, 'BILLING_STORE_UNAVAILABLE', 'a read-only deployment refuses the write');
    assert.equal(refusal?.status, 503);
    // Read-only mode is not transactional, so the row may not exist at all:
    // either shape proves no wallet was written.
    const row = await client.query('SELECT v FROM viracut_state WHERE k = $1', ['wallets.json']);
    assert.equal(row.rows[0]?.v?.wallets?.['w-ro'], undefined, 'no wallet was written');
    await a.persister.close();
  });
});

// ── Launch configuration (free tier, payments off) ──────────────────────────
// render.yaml ships CLIPVORO_TRANSACTIONAL_WALLETS=1 with no gateway keys.
// These pin the wallet invariants that posture depends on, against the real
// database: one starter grant per account, free credits spendable on an
// export, a failed export releasing its reservation, and payments refused.
const LAUNCH_ENV = { ...transactionalEnv };
delete LAUNCH_ENV.RAZORPAY_KEY_ID;
delete LAUNCH_ENV.RAZORPAY_KEY_SECRET;
delete LAUNCH_ENV.RAZORPAY_WEBHOOK_SECRET;

// Same derivation as server/auth.js publicUser(): the wallet id is a pure
// function of the email, which is what makes provisioning idempotent.
const accountWalletId = email => `u_${createHash('sha256').update(String(email).trim().toLowerCase()).digest('hex').slice(0, 16)}`;

test('launch: a new account receives starter credits exactly once', { skip: SKIP }, async t => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  await resetDatabase(t);
  const dir = tempDir(t, 'launch-register');
  await withEnv(t, LAUNCH_ENV, async () => {
    const a = await manager(dir);
    const b = await manager(dir);
    const walletId = accountWalletId('Newcomer@Clipvoro.test');
    // Ten concurrent registration/sign-in requests for one address (double
    // submit, retries, two instances): the grant must happen once.
    const grants = await Promise.all(Array.from({ length: 10 }, (_, i) => (i % 2 ? a : b).manager.getOrCreateWallet(walletId)));
    assert.ok(grants.every(w => w.credits === STARTER), 'every response reports the same balance');
    const wallet = await b.manager.getOrCreateWallet(walletId);
    assert.equal(wallet.credits, STARTER);
    assert.equal(wallet.history.filter(h => h.type === 'bonus').length, 1, 'exactly one starter grant, not ten');
    assert.equal(wallet.isPaid, false, 'free starter credits do not unlock paid tiers');
    await a.persister.close();
    await b.persister.close();
  });
});

test('launch: free credits pay for exports and a failed export releases its reservation', { skip: SKIP }, async t => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  await resetDatabase(t);
  const dir = tempDir(t, 'launch-export');
  await withEnv(t, LAUNCH_ENV, async () => {
    const { persister, manager: billing } = await manager(dir);
    const walletId = accountWalletId('exporter@clipvoro.test');
    await billing.getOrCreateWallet(walletId);

    // A successful export settles the hold: one credit spent.
    const paid = await billing.reserveExport(walletId, 'VOD clip export');
    assert.ok(paid, 'a funded wallet gets a reservation');
    assert.equal((await paid.commit()).credits, STARTER - 1);
    assert.equal((await billing.getOrCreateWallet(walletId)).credits, STARTER - 1);

    // A failed export releases the hold instead of settling it.
    const failed = await billing.reserveExport(walletId, 'VOD clip export');
    assert.ok(failed);
    failed.release();
    const afterFailure = await billing.getOrCreateWallet(walletId);
    assert.equal(afterFailure.credits, STARTER - 1, 'a failed job refunds its reservation');
    assert.equal(afterFailure.history.filter(h => h.type === 'spend').length, 1, 'no spend was recorded for the failure');

    // Remaining free credits are still spendable, then honestly refused.
    for (let i = 0; i < STARTER - 1; i++) {
      const hold = await billing.reserveExport(walletId, 'VOD clip export');
      assert.ok(hold, `free credit ${i + 2} is spendable`);
      await hold.commit();
    }
    assert.equal((await billing.getOrCreateWallet(walletId)).credits, 0);
    assert.equal(await billing.reserveExport(walletId, 'VOD clip export'), null, 'an empty wallet is refused, never overdrawn');
    await persister.close();
  });
});

test('launch: paid purchases are refused while no gateway is configured', { skip: SKIP }, async t => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  await resetDatabase(t);
  const dir = tempDir(t, 'launch-payments');
  await withEnv(t, LAUNCH_ENV, async () => {
    const { persister, manager: billing } = await manager(dir);
    const walletId = accountWalletId('buyer@clipvoro.test');
    await billing.getOrCreateWallet(walletId);
    assert.equal(billing.isGatewayConfigured(), false, 'no Razorpay keys in the launch posture');
    await assert.rejects(() => billing.createOrder('starter', walletId), /Payments are not available/i);
    await assert.rejects(() => billing.verifyAndCredit({
      packId: 'starter', razorpay_order_id: 'order_launch', razorpay_payment_id: 'pay_launch', razorpay_signature: 'sig_launch',
    }), /Payments are not available/i);
    assert.equal((await billing.getOrCreateWallet(walletId)).credits, STARTER, 'a refused purchase moves no credits');
    assert.equal((await billing.getOrCreateWallet(walletId)).isPaid, false);
    await persister.close();
  });
});

// ── Durable account identity (Codex P0-1) ───────────────────────────────────
// Only real SQL proves the account row lock serialises writers; an in-memory
// stub cannot. These run against the same throwaway PostgreSQL.
process.env.AUTH_SECRET = process.env.AUTH_SECRET || 'real-pg-account-store-secret';
const ACCOUNT_ENV = {
  DATABASE_URL: PG_URL,
  CLIPVORO_TRANSACTIONAL_WALLETS: '1',
  CLIPVORO_WALLET_READ_ONLY: undefined,
  CREDIT_ENFORCEMENT: '1',
  FREE_STARTER_CREDITS: String(STARTER),
  AUTH_SECRET: process.env.AUTH_SECRET,
};

async function accountStateRow() {
  const client = new pg.Client(postgresOptions(PG_URL));
  await client.connect();
  try {
    const res = await client.query("SELECT v FROM viracut_state WHERE k = 'users.json'");
    return res.rows[0]?.v ?? null;
  } finally { await client.end().catch(() => {}); }
}

test('accounts: concurrent registration of one email creates exactly one account', { skip: SKIP }, async t => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  await resetDatabase(t);
  const dir = tempDir(t, 'accounts-race');
  await withEnv(t, ACCOUNT_ENV, async () => {
    const persister = createPersister(dir);
    assert.equal(await persister.init(['users.json']), true);
    const auth = createAuthManager(dir, persister);
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () => auth.registerUser('race@clipvoro.test', 'password-1', 'Race')),
    );
    const created = results.filter(r => r.status === 'fulfilled');
    const rejected = results.filter(r => r.status === 'rejected');
    assert.equal(created.length, 1, 'exactly one registration wins the row lock');
    assert.equal(rejected.length, 9);
    assert.ok(rejected.every(r => /already exists/.test(r.reason.message)), 'the rest are honest duplicates');
    const row = await accountStateRow();
    assert.deepEqual(Object.keys(row), ['race@clipvoro.test'], 'the database holds one account');
    assert.equal(Object.keys(row)[0], row['race@clipvoro.test'].email);
    await persister.close();
  });
});

test('accounts: the account and its wallet binding survive a restart, even with a damaged local file', { skip: SKIP }, async t => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  await resetDatabase(t);
  const first = tempDir(t, 'accounts-first');
  let id;
  let walletId;
  await withEnv(t, ACCOUNT_ENV, async () => {
    const persister = createPersister(first);
    assert.equal(await persister.init(['users.json']), true);
    const billing = createBillingManager(first, persister);
    const auth = createAuthManager(first, persister);
    const user = await auth.registerUser('restart@clipvoro.test', 'password-1', 'Restart');
    id = user.id;
    walletId = user.walletId;
    assert.equal(walletId, `u_${id}`);
    assert.equal((await billing.getOrCreateWallet(walletId)).credits, STARTER);
    await persister.close();
  });
  // A second instance with an empty data directory, then a corrupt one: in both
  // cases the database is authoritative for the account.
  for (const damaged of [false, true]) {
    const dir = tempDir(t, damaged ? 'accounts-corrupt' : 'accounts-second');
    if (damaged) fs.writeFileSync(path.join(dir, 'users.json'), '{"restart@clipvoro.test": {"id":');
    await withEnv(t, ACCOUNT_ENV, async () => {
      const persister = createPersister(dir);
      assert.equal(await persister.init(['users.json']), true);
      const auth = createAuthManager(dir, persister);
      const user = await auth.loginUser('restart@clipvoro.test', 'password-1');
      assert.equal(user.id, id, 'the same identity is recovered');
      assert.equal(user.walletId, walletId, 'the wallet binding is preserved');
      const billing = createBillingManager(dir, persister);
      assert.equal((await billing.getOrCreateWallet(user.walletId)).credits, STARTER, 'credits are untouched');
      await persister.close();
    });
  }
});

test('paid export and receipt commit together, private backup survives total volume loss', {skip:SKIP}, async t=>{
  const sql=await resetDatabase(t);
  await withEnv(t,{...transactionalEnv, CLIPVORO_PG_EXPORT_CACHE:'1'},async()=>{
    const first=tempDir(t,'before');
    const {persister:p,manager:b}=await manager(first);
    const vault=p.exportArchive;
    const owner='owner-A', wallet='w-archive';
    const bytes=Buffer.alloc(1024*1024+19,0xa3);
    const name='clipvoro-1832032020110-'+createHash('sha256').update(first).digest('hex').slice(0,8)+'.mp4';
    const file=path.join(first,name);
    fs.writeFileSync(file,bytes);
    const ticket=await vault.prepare(file,owner);
    assert.equal(ticket.sha256,createHash('sha256').update(bytes).digest('hex'));
    assert.equal((await vault.history(owner)).length,0);
    const bad=await b.reserveExport(wallet,'cancelled');
    await assert.rejects(bad.commit({...ticket,owner:'other'}));
    assert.equal((await b.getOrCreateWallet(wallet)).credits,3);
    const hold=await b.reserveExport(wallet,'good');
    const [a,c]=await Promise.all([hold.commit(ticket),hold.commit(ticket)]);
    assert.equal(a.credits,2);
    assert.equal(c.receipt.finishedAt,a.receipt.finishedAt);
    assert.ok(a.receipt.restoreUntil > Date.now());
    await p.close();
    fs.unlinkSync(file);
    const fresh=tempDir(t,'after');
    const {persister:next,manager:again}=await manager(fresh);
    t.after(()=>next.close());
    const archive=next.exportArchive;
    assert.equal((await archive.history(owner))[0].name,name);
    assert.equal((await archive.history('other')).length,0);
    assert.equal(await archive.restore(name,'other',fresh),null);
    assert.equal(await archive.restore('../'+name,owner,fresh),null);
    const target=path.join(fresh,name);
    assert.equal(fs.existsSync(target),false);
    await archive.restore(name,owner,fresh);
    assert.ok(fs.readFileSync(target).equals(bytes));
    const balance=await again.getOrCreateWallet(wallet);
    assert.equal(balance.credits,2);
    await assert.rejects(archive.restore(name,owner,fresh));
    fs.unlinkSync(target);
    await sql.query('UPDATE clipvoro_export_parts SET bytes=$2 WHERE name=$1 AND seq=0',[name,Buffer.from('bad')]);
    await assert.rejects(archive.restore(name,owner,fresh));
    assert.equal(fs.existsSync(target),false);
    await sql.query("UPDATE clipvoro_export_history SET restore_until=now()-interval '1 hour' WHERE name=$1",[name]);
    await archive.cleanup();
    assert.equal((await sql.query('SELECT name FROM clipvoro_export_parts WHERE name=$1',[name])).rowCount,0);
    assert.equal(await archive.restore(name,owner,fresh),null);
    assert.equal((await archive.history(owner))[0].name,name);
    assert.equal((await again.getOrCreateWallet(wallet)).credits,2);
  });
});

test('backup limits are shared under contention and history remains available', {skip:SKIP},async t=>{
  const client=await resetDatabase(t);
  const {createExportArchive}=await import('../server/export-archive.js');
  const pool=new pg.Pool(postgresOptions(PG_URL));
  t.after(()=>pool.end());
  const vault=createExportArchive(pool,{enabled:true,limits:{user:10,total:15,reads:5}});
  const dir=tempDir(t,'caps');
  const owner='limits-'+path.basename(dir);
  const files=[0,1].map(i=>path.join(dir,'clipvoro-'+Date.now()+'-defabcd'+i+'.mp4'));
  for(const f of files) fs.writeFileSync(f,'12345678');
  const tickets=await Promise.all(files.map(f=>vault.prepare(f,owner)));
  assert.equal(tickets.filter(r=>r.sha256).length,1);
  for(const ticket of tickets) await vault.settle(ticket);
  const archived=tickets.find(r=>r.sha256);
  await assert.rejects(vault.restore(archived.name,owner,dir),/quota/);
  assert.equal((await vault.history(owner)).length,2);
  assert.equal((await client.query('SELECT count(*)::int AS n FROM clipvoro_export_parts WHERE name=$1',[archived.name])).rows[0].n,1);
  await client.query('DELETE FROM clipvoro_export_history WHERE owner_id=$1',[owner]);
});

test('private object archive with PG ledger restores only verified owner files and retries expiry cleanup', {skip:SKIP}, async t=>{
  const client=await resetDatabase(t);
  const {createExportArchive}=await import('../server/export-archive.js');
  const pool=new pg.Pool(postgresOptions(PG_URL));
  t.after(()=>pool.end());
  const blobs=new Map();
  let gets=0, offline=false;
  const objects={
    async upload(key,file){
      const bytes=fs.readFileSync(file);
      blobs.set(key,bytes);
      return createHash('sha256').update(bytes).digest('hex');
    },
    async download(key){gets++;return [blobs.get(key)];},
    async remove(key){if(offline)throw Error('offline');blobs.delete(key);}
  };
  const first=createExportArchive(pool,{objects});
  const before=tempDir(t,'first'), after=tempDir(t,'replacement');
  const owner='export-owner', name='clipvoro-'+Date.now()+'-fedbabcd.mp4';
  const input=path.join(before,name);
  fs.writeFileSync(input,'private test');
  const ticket=await first.prepare(input,owner);
  assert.equal(blobs.size,1);
  assert.equal(await first.restore(name,owner,after),null);
  await first.settle(ticket);
  const next=createExportArchive(pool,{objects});
  assert.equal(await next.restore(name,'other',after),null);
  assert.equal(gets,0);
  const saved=blobs.get(ticket.key);
  blobs.set(ticket.key,Buffer.alloc(saved.length));
  await assert.rejects(next.restore(name,owner,after),/integrity/);
  assert.deepEqual(fs.readdirSync(after),[]);
  blobs.set(ticket.key,saved);
  await next.restore(name,owner,after);
  assert.deepEqual(fs.readFileSync(path.join(after,name)),saved);
  await client.query("UPDATE clipvoro_export_history SET restore_until=now()-interval '1 minute' WHERE name=$1",[name]);
  offline=true;
  await assert.rejects(next.cleanup(),/offline/);
  assert.equal(await next.restore(name,owner,after),null);
  offline=false;
  await next.cleanup();
  assert.equal(blobs.size,0);
  assert.equal((await next.history(owner))[0].restoreUntil,null);
  await assert.rejects(first.prepare(input,owner), {code:'23505'});
  const second=path.join(before,name.replace('fedbabcd','fedb1234'));
  fs.copyFileSync(input,second);
  await next.cancel(await next.prepare(second,owner));
  assert.equal(blobs.size,0);
  assert.equal((await next.history(owner)).length,1);
});
