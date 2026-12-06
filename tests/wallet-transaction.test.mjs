import { createHmac } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createBillingManager } from '../server/billing.js';
import { createPersister } from '../server/persist.js';

test('transactional wallets serialize writers, acknowledge only commits and fail closed', async t => {
  t.mock.method(console, 'log', () => {});
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'transactional-wallet-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const previous = process.env.CLIPVORO_TRANSACTIONAL_WALLETS;
  const previousEnforcement = process.env.CREDIT_ENFORCEMENT;
  const previousDatabaseUrl = process.env.DATABASE_URL;
  process.env.CLIPVORO_TRANSACTIONAL_WALLETS = '1';
  process.env.CREDIT_ENFORCEMENT = '1';
  // Transactional mode now requires DATABASE_URL (server/wallet-mode.js):
  // without it the configuration is invalid and the transactional path is not
  // constructed at all. The pool seam below is still the only connection used.
  process.env.DATABASE_URL = 'postgres://wallet-test@127.0.0.1:5432/wallet-test';
  t.after(() => {
    if (previous === undefined) delete process.env.CLIPVORO_TRANSACTIONAL_WALLETS;
    else process.env.CLIPVORO_TRANSACTIONAL_WALLETS = previous;
    if (previousEnforcement === undefined) delete process.env.CREDIT_ENFORCEMENT;
    else process.env.CREDIT_ENFORCEMENT = previousEnforcement;
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
  });

  let stored = { wallets: {} };
  let lock = Promise.resolve();
  let failCommit = false;
  let outage = false;
  let blockCommit;
  const pool = {
    async query(sql) {
      if (sql.startsWith('SELECT')) return { rows: [{ k: 'wallets.json', v: stored }] };
      assert.match(sql, /CREATE TABLE/);
    },
    async connect() {
      if (outage) throw new Error('simulated connection failure');
      let pending;
      let unlock;
      return {
        async query(sql, args) {
          if (sql.startsWith('SELECT')) {
            assert.match(sql, /FOR UPDATE/);
            const wait = lock;
            lock = new Promise(resolve => { unlock = resolve; });
            await wait;
            return { rows: stored ? [{ v: structuredClone(stored) }] : [] };
          }
          if (sql.startsWith('UPDATE')) pending = JSON.parse(args[1]);
          if (sql === 'COMMIT') {
            if (blockCommit) await blockCommit;
            if (failCommit) throw new Error('simulated commit failure');
            if (pending) stored = pending;
          }
          return { rows: [] };
        },
        release() { unlock?.(); },
      };
    },
  };

  async function manager() {
    const persister = createPersister(root, { pool });
    await persister.init(['wallets.json']);
    return createBillingManager(root, persister);
  }
  const [a, b] = await Promise.all([manager(), manager()]);
  const base = (await a.getOrCreateWallet('wallet-test')).credits;
  const grant = { walletId: 'wallet-test', delta: 2, txId: 'test-transaction-1' };
  const grants = await Promise.all([a.applyAdminCredits(grant), b.applyAdminCredits(grant)]);
  assert.deepEqual(grants.map(value => value.duplicate).sort(), [false, true]);
  assert.equal((await b.getOrCreateWallet('wallet-test')).credits, base + 2);

  const hold = await a.reserveExport('wallet-test');
  let resumeCommit;
  blockCommit = new Promise(resolve => { resumeCommit = resolve; });
  const settlement = hold.commit();
  assert.equal(hold.commit(), settlement);
  const settledEarly = await Promise.race([
    settlement.then(() => true),
    new Promise(resolve => setTimeout(() => resolve(false), 20)),
  ]);
  assert.equal(settledEarly, false);
  assert.equal(stored.wallets['wallet-test'].credits, base + 2);
  resumeCommit();
  await settlement;
  blockCommit = null;
  assert.equal((await (await manager()).getOrCreateWallet('wallet-test')).credits, base + 1);

  const gatewaySecret = 'isolated-test-only-signing-material';
  const oldSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
  process.env.RAZORPAY_WEBHOOK_SECRET = gatewaySecret;
  t.after(() => {
    if (oldSecret === undefined) delete process.env.RAZORPAY_WEBHOOK_SECRET;
    else process.env.RAZORPAY_WEBHOOK_SECRET = oldSecret;
  });
  const rawBody = JSON.stringify({
    event: 'payment.captured',
    payload: { payment: { entity: {
      id: 'pay_wallet_test', order_id: 'order_wallet_test', status: 'captured', amount: 9900, currency: 'INR',
    } } },
  });
  const signature = createHmac('sha256', gatewaySecret).update(rawBody).digest('hex');
  t.mock.method(globalThis, 'fetch', async () => ({
    ok: true,
    json: async () => ({ id: 'order_wallet_test', amount: 9900, currency: 'INR', notes: {
      walletId: 'wallet-test', packId: 'starter',
    } }),
  }));
  const payments = await Promise.all([
    a.handleWebhook({ rawBody, signature, eventId: 'event-test-1' }),
    b.handleWebhook({ rawBody, signature, eventId: 'event-test-2' }),
  ]);
  assert.deepEqual(payments.map(payment => payment.credited).sort(), [false, true]);
  assert.equal((await a.getOrCreateWallet('wallet-test')).credits, base + 26);

  const oldKeyId = process.env.RAZORPAY_KEY_ID;
  const oldKeySecret = process.env.RAZORPAY_KEY_SECRET;
  process.env.RAZORPAY_KEY_ID = 'rzp_test_fixture';
  process.env.RAZORPAY_KEY_SECRET = gatewaySecret;
  t.after(() => {
    if (oldKeyId === undefined) delete process.env.RAZORPAY_KEY_ID;
    else process.env.RAZORPAY_KEY_ID = oldKeyId;
    if (oldKeySecret === undefined) delete process.env.RAZORPAY_KEY_SECRET;
    else process.env.RAZORPAY_KEY_SECRET = oldKeySecret;
  });
  t.mock.method(globalThis, 'fetch', async () => ({
    ok: true,
    json: async () => ({ id: 'order_unbound_fixture', amount: 9900, currency: 'INR', notes: { packId: 'starter' } }),
  }));
  await assert.rejects(a.verifyAndCredit({
    walletId: 'wallet-test',
    razorpay_order_id: 'order_unbound_fixture',
    razorpay_payment_id: 'payment_fixture',
    razorpay_signature: createHmac('sha256', gatewaySecret)
      .update('order_unbound_fixture|payment_fixture').digest('hex'),
  }), /does not record a wallet/);
  assert.equal((await a.getOrCreateWallet('wallet-test')).credits, base + 26);

  failCommit = true;
  await assert.rejects(b.grantCredits('wallet-test', 8), { code: 'BILLING_STORE_UNAVAILABLE' });
  failCommit = false;
  assert.equal((await a.getOrCreateWallet('wallet-test')).credits, base + 26);
  outage = true;
  await assert.rejects(a.getOrCreateWallet('another-wallet'), { code: 'BILLING_STORE_UNAVAILABLE' });
  outage = false;
  stored = null;
  await assert.rejects(b.getOrCreateWallet('another-wallet'), { code: 'BILLING_STORE_UNAVAILABLE' });
  stored = { wallets: { broken: { credits: -1 } } };
  await assert.rejects(b.getOrCreateWallet('another-wallet'), { code: 'BILLING_STORE_UNAVAILABLE' });
  await assert.rejects(fs.access(path.join(root, 'wallets.json')), { code: 'ENOENT' });
});
