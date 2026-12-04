// Refund records (P2/MM-1002): founder-gated record-keeping with an
// append-only audit trail. Creating a record never moves credits and never
// calls Razorpay — these tests run the billing manager directly (gateway
// mocked for the purchase setup) plus static route-gating checks.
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
const { createBillingManager } = await import('../server/billing.js');
const SECRET = process.env.RAZORPAY_KEY_SECRET;
const indexHtml = fs.readFileSync(new URL('../server/index.js', import.meta.url), 'utf8');

let billing;
let orders;
const realFetch = globalThis.fetch;

beforeEach(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipvoro-ref-'));
  billing = createBillingManager(dir);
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
  // Seed one real (mocked) purchase: pay_REF1, Creator Pack, vc_ref1.
  const o = await billing.createOrder('creator', 'vc_ref1');
  const sig = createHmac('sha256', SECRET).update(`${o.orderId}|pay_REF1`).digest('hex');
  await billing.verifyAndCredit({ walletId: 'vc_ref1', razorpay_order_id: o.orderId, razorpay_payment_id: 'pay_REF1', razorpay_signature: sig });
});
afterEach(() => { globalThis.fetch = realFetch; });

test('refund record is created against a credited payment, with audit history', () => {
  const r = billing.recordRefund({ txId: 'refund-tx-0001', paymentId: 'pay_REF1', amountInr: 299, reason: 'Unused pack, within 7 days', adminEmail: 'founder@example.com' });
  assert.equal(r.duplicate, false);
  assert.equal(r.status, 'recorded');
  assert.equal(r.walletId, 'vc_ref1');
  assert.equal(r.packId, 'creator');
  assert.equal(r.amountInr, 299);
  assert.equal(r.history.length, 1);
  assert.equal(r.history[0].status, 'recorded');
  const { total, entries } = billing.listRefunds({});
  assert.equal(total, 1);
  assert.equal(entries[0].txId, 'refund-tx-0001');
});

test('refund records are idempotent; a reused tx id with different terms is an error', () => {
  const args = { txId: 'refund-tx-0002', paymentId: 'pay_REF1', amountInr: 299, adminEmail: 'founder@example.com' };
  billing.recordRefund(args);
  const dup = billing.recordRefund(args);
  assert.equal(dup.duplicate, true);
  assert.equal(billing.listRefunds({}).total, 1);
  assert.throws(
    () => billing.recordRefund({ txId: 'refund-tx-0002', paymentId: 'pay_REF1', amountInr: 100 }),
    /already used for a different refund/,
  );
});

test('refunds against unknown payments or above the pack price are rejected', () => {
  assert.throws(
    () => billing.recordRefund({ txId: 'refund-tx-0003', paymentId: 'pay_NOPE', amountInr: 50 }),
    /Unknown payment id/,
  );
  assert.throws(
    () => billing.recordRefund({ txId: 'refund-tx-0004', paymentId: 'pay_REF1', amountInr: 300 }),
    /between ₹1 and the pack price/,
  );
  assert.equal(billing.listRefunds({}).total, 0);
});

test('recording a refund never moves credits (initiation stays manual)', () => {
  const before = billing.getOrCreateWallet('vc_ref1').credits;
  billing.recordRefund({ txId: 'refund-tx-0005', paymentId: 'pay_REF1', amountInr: 299, adminEmail: 'founder@example.com' });
  assert.equal(billing.getOrCreateWallet('vc_ref1').credits, before);
});

test('status transitions append to the audit trail and validate input', () => {
  billing.recordRefund({ txId: 'refund-tx-0006', paymentId: 'pay_REF1', amountInr: 299, adminEmail: 'founder@example.com' });
  const done = billing.updateRefundStatus({ txId: 'refund-tx-0006', status: 'processed', adminEmail: 'founder@example.com' });
  assert.equal(done.status, 'processed');
  assert.equal(done.history.length, 2);
  assert.equal(done.history[1].status, 'processed');
  assert.throws(() => billing.updateRefundStatus({ txId: 'refund-tx-0006', status: 'vanished' }), /status must be one of/);
  assert.throws(() => billing.updateRefundStatus({ txId: 'refund-tx-9999', status: 'processed' }), /not found/);
});

test('refund routes are founder-gated and make no Razorpay refund API call', () => {
  const post = indexHtml.indexOf("url.pathname === '/api/admin/refunds' && req.method === 'POST'");
  assert.ok(post > 0, 'POST route exists');
  const block = indexHtml.slice(post, post + 500);
  assert.ok(block.includes("if (!me?.isAdmin)"), 'POST route checks isAdmin');
  assert.ok(block.includes('403'), 'POST route returns 403 for non-founders');
  const get = indexHtml.indexOf("url.pathname === '/api/admin/refunds' && req.method === 'GET'");
  assert.ok(get > 0 && indexHtml.slice(get, get + 300).includes("if (!me?.isAdmin)"), 'GET route checks isAdmin');
  assert.ok(!indexHtml.includes('api.razorpay.com/v1/payments') || !/refund/i.test(indexHtml.slice(indexHtml.indexOf('/api/admin/refunds'), indexHtml.indexOf('/api/admin/refunds') + 2000)), 'no live refund API wiring near the routes');
});
