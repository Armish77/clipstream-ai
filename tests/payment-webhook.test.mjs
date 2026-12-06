// Razorpay webhook tests (P2/MM-1002) — sandbox only, gateway mocked, no
// real keys and no network. Covers: a browser-interrupted payment credits
// via webhook exactly once; duplicate deliveries (same event id, and same
// payment via a second event) never double-credit; a bad signature is
// rejected and credits nothing; unknown payments/orders are handled safely
// (no credit, no throw); non-captured events are ignored.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

process.env.CREDIT_ENFORCEMENT = '1';
process.env.CLIPVORO_PURCHASES_ENABLED = '1';
process.env.RAZORPAY_KEY_ID = 'rzp_test_sandbox_only';
process.env.RAZORPAY_KEY_SECRET = 'sandbox_secret_for_tests';
process.env.RAZORPAY_WEBHOOK_SECRET = 'sandbox_webhook_secret';
const { createBillingManager } = await import('../server/billing.js');

const WH_SECRET = process.env.RAZORPAY_WEBHOOK_SECRET;
const whSign = (raw) => createHmac('sha256', WH_SECRET).update(raw).digest('hex');

let billing;
let orders;
const realFetch = globalThis.fetch;

function mockGateway() {
  orders = new Map();
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.endsWith('/v1/orders') && opts.method === 'POST') {
      const body = JSON.parse(opts.body);
      const id = `order_${orders.size + 1}`;
      const order = { id, amount: body.amount, currency: body.currency, notes: body.notes, status: 'created' };
      orders.set(id, order);
      return { ok: true, json: async () => order };
    }
    const m = u.match(/\/v1\/orders\/(.+)$/);
    if (m && orders.has(m[1])) return { ok: true, json: async () => orders.get(m[1]) };
    return { ok: false, json: async () => ({ error: { description: 'not found' } }) };
  };
}

function capturedEvent(orderId, paymentId) {
  return JSON.stringify({
    event: 'payment.captured',
    payload: { payment: { entity: { id: paymentId, order_id: orderId, status: 'captured', amount: 29900, currency: 'INR' } } },
  });
}

beforeEach(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipvoro-wh-'));
  billing = createBillingManager(dir);
  mockGateway();
});
afterEach(() => { globalThis.fetch = realFetch; });

test('valid webhook credits a browser-interrupted payment exactly once', async () => {
  const o = await billing.createOrder('creator', 'vc_wh1');
  const raw = capturedEvent(o.orderId, 'pay_WH1');
  const r = await billing.handleWebhook({ rawBody: raw, signature: whSign(raw), eventId: 'evt_1' });
  assert.equal(r.credited, true);
  const w = billing.getOrCreateWallet('vc_wh1');
  assert.equal(w.credits, 3 + 100);
  assert.equal(w.isPaid, true);
  assert.equal(w.planName, 'Creator Pack');
  assert.equal(w.history[0].via, 'webhook');
});

test('duplicate webhook deliveries never double-credit (event id and payment id)', async () => {
  const o = await billing.createOrder('creator', 'vc_wh2');
  const raw = capturedEvent(o.orderId, 'pay_WH2');
  await billing.handleWebhook({ rawBody: raw, signature: whSign(raw), eventId: 'evt_2' });
  const dupEvent = await billing.handleWebhook({ rawBody: raw, signature: whSign(raw), eventId: 'evt_2' });
  assert.equal(dupEvent.duplicate, true);
  assert.equal(dupEvent.credited, false);
  // Same payment redelivered under a NEW event id still cannot re-credit.
  const dupPayment = await billing.handleWebhook({ rawBody: raw, signature: whSign(raw), eventId: 'evt_2b' });
  assert.equal(dupPayment.credited, false);
  assert.equal(dupPayment.duplicate, true);
  const w = billing.getOrCreateWallet('vc_wh2');
  assert.equal(w.credits, 103);
  assert.equal(w.history.filter(h => h.type === 'purchase').length, 1);
});

test('webhook after a successful browser verify is a no-op', async () => {
  const o = await billing.createOrder('starter', 'vc_wh3');
  const sig = createHmac('sha256', process.env.RAZORPAY_KEY_SECRET).update(`${o.orderId}|pay_WH3`).digest('hex');
  await billing.verifyAndCredit({ walletId: 'vc_wh3', razorpay_order_id: o.orderId, razorpay_payment_id: 'pay_WH3', razorpay_signature: sig });
  const raw = capturedEvent(o.orderId, 'pay_WH3');
  const r = await billing.handleWebhook({ rawBody: raw, signature: whSign(raw), eventId: 'evt_3' });
  assert.equal(r.credited, false);
  assert.equal(billing.getOrCreateWallet('vc_wh3').credits, 3 + 25);
});

test('bad signature is rejected and credits nothing', async () => {
  const o = await billing.createOrder('creator', 'vc_wh4');
  const raw = capturedEvent(o.orderId, 'pay_WH4');
  await assert.rejects(
    () => billing.handleWebhook({ rawBody: raw, signature: 'deadbeef'.repeat(8), eventId: 'evt_4' }),
    /Webhook signature verification failed/,
  );
  // Tampered body with the original signature also fails.
  const tampered = raw.replace('pay_WH4', 'pay_WH9');
  await assert.rejects(
    () => billing.handleWebhook({ rawBody: tampered, signature: whSign(raw), eventId: 'evt_4b' }),
    /Webhook signature verification failed/,
  );
  assert.equal(billing.getOrCreateWallet('vc_wh4').credits, 3);
  assert.equal(billing.getOrCreateWallet('vc_wh4').isPaid, false);
});

test('unknown payment / unknown order is handled safely: no credit, no throw', async () => {
  const raw = capturedEvent('order_does_not_exist', 'pay_UNKNOWN');
  const r = await billing.handleWebhook({ rawBody: raw, signature: whSign(raw), eventId: 'evt_5' });
  assert.equal(r.ok, true);
  assert.equal(r.unresolved, true);
  assert.equal(r.credited, false);
});

test('non-captured events are ignored; malformed JSON is rejected', async () => {
  const raw = JSON.stringify({ event: 'payment.failed', payload: { payment: { entity: { id: 'pay_F', order_id: 'order_1', status: 'failed' } } } });
  const r = await billing.handleWebhook({ rawBody: raw, signature: whSign(raw), eventId: 'evt_6' });
  assert.equal(r.ignored, true);
  assert.equal(r.credited, false);
  const bad = 'not json';
  await assert.rejects(
    () => billing.handleWebhook({ rawBody: bad, signature: whSign(bad), eventId: 'evt_7' }),
    /not valid JSON/,
  );
});
