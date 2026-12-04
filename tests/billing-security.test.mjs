// Billing security regressions:
//  - C1: a recovery code must never rewrite the balance of an existing
//    wallet (replay-after-spend used to refund credits forever).
//  - H3: referral rewards are capped per referrer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

process.env.CREDIT_ENFORCEMENT = '1';
const { createBillingManager } = await import('../server/billing.js');

function freshManager() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viracut-billing-'));
  return { dir, billing: createBillingManager(dir) };
}

test('recovery code cannot replay spent credits (C1)', () => {
  const { billing } = freshManager();
  const w = billing.grantCredits('victim-wallet', 10, 'test grant');
  assert.equal(w.credits, 13); // 3 starter + 10 granted
  const codeAt13 = w.recoveryCode;

  const hold = billing.reserveExport('victim-wallet', 'export');
  assert.ok(hold, 'export reservation should succeed with 13 credits');
  const spent = hold.commit();
  assert.equal(spent.credits, 12);

  // Presenting the pre-spend code must return the STORED balance (12),
  // never resurrect the code's signed balance (13).
  const restored = billing.restoreWallet(codeAt13);
  assert.equal(restored.credits, 12);
  // P1b nonce hardening supersedes the old idempotent-replay expectation:
  // a stale (pre-rotation) code is accepted exactly ONCE and then burned,
  // so a second presentation is a replay and is refused — and still
  // never touches the stored balance. The holder's recovery path is the
  // fresh code returned by the first restore / current wallet state.
  assert.throws(() => billing.restoreWallet(codeAt13), /already been used/);
  assert.equal(billing.getOrCreateWallet('victim-wallet').credits, 12);
});

test('recovery still restores a genuinely lost wallet (C1)', () => {
  const { dir, billing } = freshManager();
  const w = billing.grantCredits('lost-wallet', 7, 'test grant');
  const code = w.recoveryCode;
  fs.rmSync(path.join(dir, 'wallets.json'), { force: true });
  const restored = billing.restoreWallet(code);
  assert.equal(restored.walletId, 'lost-wallet');
  assert.equal(restored.credits, 10); // 3 starter + 7 granted, from the code
});

test('an invalid existing key disables recovery without blocking credit spending', t => {
  const { dir, billing } = freshManager();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const key = path.join(dir, 'billing-secret.key');
  fs.writeFileSync(key, 'viracut-ephemeral-secret');
  assert.equal(billing.getWalletSummary('existing-wallet').hasRecoveryCode, false);
  assert.throws(() => billing.revealRecoveryCode('existing-wallet'), /temporarily unavailable/);
  assert.throws(() => billing.restoreWallet('VC1.payload.signature'), /temporarily unavailable/);
  assert.equal(billing.reserveExport('existing-wallet', 'test').commit().credits, 2);
  assert.equal(fs.readFileSync(key, 'utf8'), 'viracut-ephemeral-secret');
});

test('local keys persist and are reused across billing manager restarts', t => {
  const { dir, billing } = freshManager();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const first = billing.revealRecoveryCode('restart-wallet');
  assert.match(first.recoveryCode, /^VC1\./);
  const second = createBillingManager(dir).revealRecoveryCode('restart-wallet');
  assert.equal(second.recoveryCode, first.recoveryCode);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.join(dir, 'billing-secret.key')).mode & 0o777, 0o600);
  }
});

test('a key read failure never produces or replaces a signing key', t => {
  const { dir, billing } = freshManager();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const key = path.join(dir, 'billing-secret.key');
  fs.mkdirSync(key);
  assert.equal(billing.getWalletSummary('unreadable-key-wallet').hasRecoveryCode, false);
  assert.throws(() => billing.restoreWallet('VC1.payload.signature'), /temporarily unavailable/);
  assert.ok(fs.statSync(key).isDirectory());
});

test('hosted recovery waits for a stable key and never seeds a replacement', t => {
  const { dir, billing } = freshManager();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const previous = process.env.RENDER;
  process.env.RENDER = 'true';
  t.after(() => { if (previous === undefined) delete process.env.RENDER; else process.env.RENDER = previous; });
  assert.equal(billing.getWalletSummary('cloud-wallet').hasRecoveryCode, false);
  assert.equal(fs.existsSync(path.join(dir, 'billing-secret.key')), false);
  assert.throws(() => billing.revealRecoveryCode('cloud-wallet'), /temporarily unavailable/);
  fs.writeFileSync(path.join(dir, 'billing-secret.key'), 'stable-test-fixture-signing-value');
  const first = billing.revealRecoveryCode('cloud-wallet').recoveryCode;
  assert.equal(createBillingManager(dir).revealRecoveryCode('cloud-wallet').recoveryCode, first);
});

test('referral rewards stop at the per-referrer cap (H3)', () => {
  const { billing } = freshManager();
  billing.getOrCreateWallet('referrer-1');
  let claimed = 0;
  for (let i = 0; i < 12; i++) {
    const r = billing.claimReferral(`new-user-${i}`, 'referrer-1');
    if (r.claimed) claimed++;
  }
  assert.equal(claimed, 10);
  // Referrer: 3 starter + 10 x 5 referral bonus = 53, no more.
  assert.equal(billing.getOrCreateWallet('referrer-1').credits, 53);
});
