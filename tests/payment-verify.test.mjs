// Razorpay lifecycle audit tests (MM-1002) — sandbox only, gateway mocked.
// No real keys, no real network: global fetch is stubbed to emulate the
// Razorpay orders API. Covers: order creation binding (order ↔ wallet,
// amount/currency from the server pack table), HMAC signature
// verification, amount + currency verification against the pack recorded
// in the order notes (never a client-chosen pack), usedPayments replay
// protection, exactly-once crediting under concurrent verify calls, and
// failed-payment paths crediting nothing.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

process.env.CREDIT_ENFORCEMENT = '1';
process.env.CLIPVORO_PURCHASES_ENABLED = '1';
process.env.RAZORPAY_KEY_ID = 'rzp_test_sandbox_only';
process.env.RAZORPAY_KEY_SECRET = 'sandbox-secret-not-real';
const { createBillingManager, CREDIT_PACKS } = await import('../server/billing.js');

const SECRET = process.env.RAZORPAY_KEY_SECRET;
const sign = (orderId, paymentId) =>
  createHmac('sha256', SECRET).update(`${orderId}|${paymentId}`).digest('hex');

let billing;
let orders; // orderId -> order object the mock API returns
let lastCreateBody;
const realFetch = globalThis.fetch;

function mockGateway() {
  orders = new Map();
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.endsWith('/v1/orders') && opts.method === 'POST') {
      lastCreateBody = JSON.parse(opts.body);
      const id = `order_${orders.size + 1}`;
      const order = { id, amount: lastCreateBody.amount, currency: lastCreateBody.currency, notes: lastCreateBody.notes, status: 'created' };
      orders.set(id, order);
      return { ok: true, json: async () => order };
    }
    const m = u.match(/\/v1\/orders\/(.+)$/);
    if (m && orders.has(m[1])) return { ok: true, json: async () => orders.get(m[1]) };
    return { ok: false, json: async () => ({ error: { description: 'not found' } }) };
  };
}

beforeEach(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipvoro-pay-'));
  billing = createBillingManager(dir);
  mockGateway();
});
afterEach(() => { globalThis.fetch = realFetch; });

test('pack table is exactly the advertised ₹99/25, ₹299/100, ₹699/300', () => {
  assert.deepEqual(
    CREDIT_PACKS.map(p => [p.id, p.priceInr, p.credits, p.amountPaise]),
    [['starter', 99, 25, 9900], ['creator', 299, 100, 29900], ['pro', 699, 300, 69900]],
  );
});

test('createOrder binds the order to the wallet and the server-side pack amount', async () => {
  const o = await billing.createOrder('creator', 'vc_buyer1');
  assert.equal(o.amount, 29900);
  assert.equal(o.currency, 'INR');
  assert.equal(lastCreateBody.amount, 29900);
  assert.equal(lastCreateBody.currency, 'INR');
  assert.equal(lastCreateBody.notes.walletId, 'vc_buyer1');
  assert.equal(lastCreateBody.notes.packId, 'creator');
  await assert.rejects(() => billing.createOrder('nope', 'vc_buyer1'), /Invalid credit pack/);
});

test('verify credits the pack from the ORDER notes, to the ORDER wallet — client pack/wallet are ignored', async () => {
  const o = await billing.createOrder('starter', 'vc_buyer2');
  const paymentId = 'pay_AAA';
  // Client claims the pro pack and a different wallet: both must be refused/ignored.
  await assert.rejects(
    () => billing.verifyAndCredit({ walletId: 'vc_attacker', packId: 'pro', razorpay_order_id: o.orderId, razorpay_payment_id: paymentId, razorpay_signature: sign(o.orderId, paymentId) }),
    /does not match the paid order/,
  );
  const r = await billing.verifyAndCredit({ walletId: 'vc_attacker', packId: 'starter', razorpay_order_id: o.orderId, razorpay_payment_id: paymentId, razorpay_signature: sign(o.orderId, paymentId) });
  assert.equal(r.walletId, 'vc_buyer2');
  assert.equal(r.credits, 3 + 25);
  assert.equal(r.isPaid, true);
  assert.equal(r.planName, 'Starter Pack');
  assert.equal(billing.getOrCreateWallet('vc_attacker').credits, 3); // untouched
});

test('bad signature, missing fields and unknown orders credit nothing', async () => {
  const o = await billing.createOrder('starter', 'vc_buyer3');
  await assert.rejects(
    () => billing.verifyAndCredit({ walletId: 'vc_buyer3', razorpay_order_id: o.orderId, razorpay_payment_id: 'pay_B1', razorpay_signature: 'deadbeef' }),
    /signature verification failed/,
  );
  await assert.rejects(
    () => billing.verifyAndCredit({ walletId: 'vc_buyer3', razorpay_order_id: o.orderId }),
    /Missing Razorpay payment confirmation/,
  );
  await assert.rejects(
    () => billing.verifyAndCredit({ walletId: 'vc_buyer3', razorpay_order_id: 'order_nope', razorpay_payment_id: 'pay_B2', razorpay_signature: sign('order_nope', 'pay_B2') }),
    /Could not verify this order/,
  );
  assert.equal(billing.getOrCreateWallet('vc_buyer3').credits, 3);
  assert.equal(billing.getOrCreateWallet('vc_buyer3').isPaid, false);
});

test('amount or currency tampering on the order is rejected', async () => {
  const o = await billing.createOrder('creator', 'vc_buyer4');
  orders.get(o.orderId).amount = 9900; // paid less than the pack price
  await assert.rejects(
    () => billing.verifyAndCredit({ walletId: 'vc_buyer4', razorpay_order_id: o.orderId, razorpay_payment_id: 'pay_C1', razorpay_signature: sign(o.orderId, 'pay_C1') }),
    /amount does not match/,
  );
  orders.get(o.orderId).amount = 29900;
  orders.get(o.orderId).currency = 'USD'; // same numeric amount, wrong currency
  await assert.rejects(
    () => billing.verifyAndCredit({ walletId: 'vc_buyer4', razorpay_order_id: o.orderId, razorpay_payment_id: 'pay_C1', razorpay_signature: sign(o.orderId, 'pay_C1') }),
    /currency does not match/,
  );
  assert.equal(billing.getOrCreateWallet('vc_buyer4').credits, 3);
});

test('replay: the same payment id never credits twice (sequential)', async () => {
  const o = await billing.createOrder('pro', 'vc_buyer5');
  const args = { walletId: 'vc_buyer5', razorpay_order_id: o.orderId, razorpay_payment_id: 'pay_D1', razorpay_signature: sign(o.orderId, 'pay_D1') };
  const first = await billing.verifyAndCredit(args);
  const replay = await billing.verifyAndCredit(args);
  assert.equal(first.credits, 303);
  assert.equal(replay.credits, 303);
  assert.equal(billing.getOrCreateWallet('vc_buyer5').history.filter(h => h.type === 'purchase').length, 1);
});

test('race: concurrent verify calls with the same payment credit exactly once', async () => {
  const o = await billing.createOrder('creator', 'vc_buyer6');
  const args = { walletId: 'vc_buyer6', razorpay_order_id: o.orderId, razorpay_payment_id: 'pay_E1', razorpay_signature: sign(o.orderId, 'pay_E1') };
  const results = await Promise.all([
    billing.verifyAndCredit(args), billing.verifyAndCredit(args),
    billing.verifyAndCredit(args), billing.verifyAndCredit(args),
  ]);
  for (const r of results) assert.equal(r.credits, 103);
  const w = billing.getOrCreateWallet('vc_buyer6');
  assert.equal(w.credits, 103);
  assert.equal(w.history.filter(h => h.type === 'purchase').length, 1);
});

test('two different payments for two orders credit independently', async () => {
  const o1 = await billing.createOrder('starter', 'vc_buyer7');
  const o2 = await billing.createOrder('starter', 'vc_buyer7');
  await billing.verifyAndCredit({ walletId: 'vc_buyer7', razorpay_order_id: o1.orderId, razorpay_payment_id: 'pay_F1', razorpay_signature: sign(o1.orderId, 'pay_F1') });
  const r = await billing.verifyAndCredit({ walletId: 'vc_buyer7', razorpay_order_id: o2.orderId, razorpay_payment_id: 'pay_F2', razorpay_signature: sign(o2.orderId, 'pay_F2') });
  assert.equal(r.credits, 3 + 25 + 25);
});
