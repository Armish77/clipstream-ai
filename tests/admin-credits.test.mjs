// Founder-only custom credit management (V2):
//  - exact custom grants/deductions with a permanent admin ledger
//  - idempotency: a retried confirmation never moves credits twice
//  - deductions can never drive a balance negative
//  - complimentary credits never mark a wallet paid (no live-tier unlock)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

process.env.CREDIT_ENFORCEMENT = '1';
const { createBillingManager } = await import('../server/billing.js');
const { liveTierFor } = await import('../server/live-entitlements.js');

function freshManager() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipvoro-admin-credits-'));
  return { dir, billing: createBillingManager(dir) };
}
const tx = n => `test-tx-${String(n).padStart(4, '0')}-abcdefgh`;

test('grant applies the exact custom amount and records before/after', () => {
  const { billing } = freshManager();
  const r = billing.applyAdminCredits({ walletId: 'u_alice', delta: 40, reason: 'Contest winner', txId: tx(1), adminEmail: 'armishkhochikar@gmail.com' });
  assert.equal(r.balanceBefore, 3); // free starter credits
  assert.equal(r.balanceAfter, 43);
  assert.equal(r.duplicate, false);
  assert.equal(billing.getOrCreateWallet('u_alice').credits, 43);
  const { total, entries } = billing.listAdminCreditLedger({});
  assert.equal(total, 1);
  assert.equal(entries[0].delta, 40);
  assert.equal(entries[0].reason, 'Contest winner');
  assert.equal(entries[0].adminEmail, 'armishkhochikar@gmail.com');
});

test('deduct applies exactly, and over-deduction is rejected without side effects', () => {
  const { billing } = freshManager();
  billing.applyAdminCredits({ walletId: 'u_bob', delta: 10, txId: tx(2) });
  const r = billing.applyAdminCredits({ walletId: 'u_bob', delta: -13, reason: 'Correction', txId: tx(3) });
  assert.equal(r.balanceAfter, 0);
  assert.throws(() => billing.applyAdminCredits({ walletId: 'u_bob', delta: -1, txId: tx(4) }), /Insufficient balance/);
  assert.equal(billing.getOrCreateWallet('u_bob').credits, 0);
  assert.equal(billing.listAdminCreditLedger({}).total, 2); // rejected attempt is not a transaction
});

test('invalid amounts and transaction ids are rejected', () => {
  const { billing } = freshManager();
  for (const delta of [0, 1.5, NaN, 'abc', 1000001, -1000001, Infinity]) {
    assert.throws(() => billing.applyAdminCredits({ walletId: 'u_cid', delta, txId: tx(5) }), /whole number|transaction id/);
  }
  assert.throws(() => billing.applyAdminCredits({ walletId: 'u_cid', delta: 5 }), /transaction id/);
  assert.throws(() => billing.applyAdminCredits({ walletId: 'u_cid', delta: 5, txId: 'short' }), /transaction id/);
  assert.equal(billing.getOrCreateWallet('u_cid').credits, 3);
  assert.equal(billing.listAdminCreditLedger({}).total, 0);
});

test('idempotency: the same transaction id never moves credits twice', () => {
  const { billing } = freshManager();
  const first = billing.applyAdminCredits({ walletId: 'u_dana', delta: 25, txId: tx(6) });
  const retry = billing.applyAdminCredits({ walletId: 'u_dana', delta: 25, txId: tx(6) });
  assert.equal(first.duplicate, false);
  assert.equal(retry.duplicate, true);
  assert.equal(retry.balanceAfter, first.balanceAfter);
  assert.equal(billing.getOrCreateWallet('u_dana').credits, 28);
  assert.equal(billing.listAdminCreditLedger({}).total, 1);
});

test('concurrency: parallel grants and duplicate retries settle exactly', async () => {
  const { billing } = freshManager();
  const ops = [];
  for (let i = 0; i < 40; i++) {
    ops.push(Promise.resolve().then(() => billing.applyAdminCredits({ walletId: 'u_eve', delta: 2, txId: tx(100 + i) })));
    // every op is also retried once with the same id (double-click / network retry)
    ops.push(Promise.resolve().then(() => billing.applyAdminCredits({ walletId: 'u_eve', delta: 2, txId: tx(100 + i) })));
  }
  await Promise.all(ops);
  assert.equal(billing.getOrCreateWallet('u_eve').credits, 3 + 40 * 2);
  assert.equal(billing.listAdminCreditLedger({}).total, 40);
});

test('complimentary credits never unlock paid status or live tiers', () => {
  const { billing } = freshManager();
  billing.applyAdminCredits({ walletId: 'u_fred', delta: 500, reason: 'Founder gift', txId: tx(7) });
  const w = billing.getOrCreateWallet('u_fred');
  assert.equal(w.credits, 503);
  assert.equal(w.isPaid, false);
  assert.equal(w.planName, null);
  assert.equal(liveTierFor({ isPaid: w.isPaid, planName: w.planName }), null);
  assert.equal(billing.isPaidWallet('u_fred'), false);
  assert.ok(!(w.history || []).some(h => h.type === 'purchase'));
});

test('the admin ledger is permanent (not capped like wallet history) and persists', () => {
  const { dir, billing } = freshManager();
  for (let i = 0; i < 30; i++) billing.applyAdminCredits({ walletId: 'u_gina', delta: 1, txId: tx(200 + i) });
  assert.equal(billing.listAdminCreditLedger({ limit: 200 }).total, 30);
  const page = billing.listAdminCreditLedger({ limit: 10, offset: 25 });
  assert.equal(page.entries.length, 5);
  const reopened = createBillingManager(dir);
  assert.equal(reopened.listAdminCreditLedger({}).total, 30);
  assert.equal(reopened.getOrCreateWallet('u_gina').credits, 33);
});

test('V2 admin UI wires the custom flow and ships no preset grant button', () => {
  const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.ok(html.includes('id="fc-panel"'), 'founder credit panel exists');
  assert.ok(html.includes('/api/admin/credits/grant'), 'grant endpoint wired');
  assert.ok(html.includes('/api/admin/credits/deduct'), 'deduct endpoint wired');
  assert.ok(html.includes('/api/admin/users/search'), 'user search wired');
  assert.ok(html.includes('/api/admin/credits/history'), 'history endpoint wired');
  assert.ok(!html.includes('+25 Credits'), 'fixed preset grant button removed');
  assert.ok(!html.includes('adminGrantCredits('), 'legacy one-click grant removed from the UI');
});
