// P0-2 (Codex): purchases are an explicit opt-in.
//
// Credentials alone must never re-open checkout — a key paste used to put the
// product back on sale as a side effect. New orders need BOTH
// CLIPVORO_PURCHASES_ENABLED=1 and gateway credentials. Settlement of payments
// already accepted by the gateway (verify, webhook) must keep working with
// credentials alone so a legitimate charge is never stranded, and the free
// starter credits, export deductions and failed-export refunds must be entirely
// unaffected by the switch.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CREDIT_ENFORCEMENT = '1';
process.env.RAZORPAY_KEY_ID = 'rzp_test_purchases_switch';
process.env.RAZORPAY_KEY_SECRET = 'purchases-switch-secret';
delete process.env.CLIPVORO_PURCHASES_ENABLED;

const { createBillingManager, CREDIT_PACKS } = await import('../server/billing.js');

const SECRET = process.env.RAZORPAY_KEY_SECRET;
const sign = (orderId, paymentId) =>
  createHmac('sha256', SECRET).update(`${orderId}|${paymentId}`).digest('hex');
const CREATOR = CREDIT_PACKS.find(p => p.id === 'creator');

let billing;
let orders;
let lastCreateBody;
const realFetch = globalThis.fetch;

beforeEach(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-purchases-switch-'));
  billing = createBillingManager(dir);
  orders = new Map();
  lastCreateBody = null;
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.endsWith('/v1/orders') && opts.method === 'POST') {
      lastCreateBody = JSON.parse(opts.body);
      const id = `order_switch_${orders.size + 1}`;
      const order = { id, amount: lastCreateBody.amount, currency: 'INR', status: 'created', notes: lastCreateBody.notes };
      orders.set(id, order);
      return { ok: true, json: async () => order };
    }
    const match = /\/v1\/orders\/([^/?]+)/.exec(u);
    if (match && orders.has(match[1])) return { ok: true, json: async () => orders.get(match[1]) };
    return { ok: false, json: async () => ({ error: { description: 'not found' } }) };
  };
});

afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.CLIPVORO_PURCHASES_ENABLED;
});

test('credentials alone do not enable purchases', async () => {
  assert.equal(billing.isGatewayConfigured(), true, 'fixture keys are present');
  assert.equal(billing.isPurchasesEnabled(), false);
  await assert.rejects(() => billing.createOrder('starter', 'vc_switch_off'), /not available right now/);
  assert.equal(lastCreateBody, null, 'no gateway order was attempted');
});

test('CLIPVORO_PURCHASES_ENABLED=1 with credentials enables checkout again', async () => {
  process.env.CLIPVORO_PURCHASES_ENABLED = '1';
  assert.equal(billing.isPurchasesEnabled(), true);
  const order = await billing.createOrder('creator', 'vc_switch_on');
  assert.equal(order.amount, CREATOR.amountPaise);
  assert.equal(lastCreateBody.amount, CREATOR.amountPaise);
});

test('a payment accepted while sales were on still settles after they are switched off', async () => {
  process.env.CLIPVORO_PURCHASES_ENABLED = '1';
  const order = await billing.createOrder('creator', 'vc_switch_late');
  const paymentId = 'pay_switch_late';
  const confirmation = {
    walletId: 'vc_switch_late',
    packId: 'creator',
    razorpay_order_id: order.orderId,
    razorpay_payment_id: paymentId,
    razorpay_signature: sign(order.orderId, paymentId),
  };

  // Sales are turned off between the buyer paying and the browser confirming.
  delete process.env.CLIPVORO_PURCHASES_ENABLED;
  assert.equal(billing.isPurchasesEnabled(), false);
  const credited = await billing.verifyAndCredit(confirmation);
  assert.equal(credited.credits, 3 + CREATOR.credits, 'the legitimate charge still credits');

  // Exactly once: a replay of the same payment id credits nothing more.
  const replay = await billing.verifyAndCredit(confirmation);
  assert.equal(replay.duplicate, true);
  assert.equal((await billing.getOrCreateWallet('vc_switch_late')).credits, 3 + CREATOR.credits);

  // And new purchases stay refused.
  await assert.rejects(() => billing.createOrder('creator', 'vc_switch_late'), /not available right now/);
});

test('free credits, export deductions and failed-export refunds ignore the switch', async () => {
  const wallet = await billing.getOrCreateWallet('vc_switch_free');
  assert.equal(wallet.credits, 3, 'starter credits still granted');

  const failed = await billing.reserveExport('vc_switch_free', 'test export');
  assert.ok(failed, 'a free credit can be held');
  failed.release();
  assert.equal((await billing.getOrCreateWallet('vc_switch_free')).credits, 3, 'a failed export refunds');

  const settled = await billing.reserveExport('vc_switch_free', 'test export');
  const result = await settled.commit();
  assert.equal(result.allowed, true);
  assert.equal((await billing.getOrCreateWallet('vc_switch_free')).credits, 2, 'a completed export spends one');
});

test('the switch off does not stop the webhook from settling an accepted payment', async () => {
  process.env.CLIPVORO_PURCHASES_ENABLED = '1';
  process.env.RAZORPAY_WEBHOOK_SECRET = 'whsec_switch_test';
  const order = await billing.createOrder('starter', 'vc_switch_hook');
  delete process.env.CLIPVORO_PURCHASES_ENABLED;

  const paymentId = 'pay_switch_hook';
  const rawBody = JSON.stringify({
    event: 'payment.captured',
    payload: { payment: { entity: { id: paymentId, order_id: order.orderId, amount: 9900, currency: 'INR', status: 'captured' } } },
  });
  const signature = createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET).update(rawBody).digest('hex');
  const result = await billing.handleWebhook({ rawBody, signature, eventId: 'event_switch_hook' });
  assert.equal(result.credited, true);
  assert.equal((await billing.getOrCreateWallet('vc_switch_hook')).credits, 3 + 25);
});
