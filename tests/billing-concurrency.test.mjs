// Quota accounting under concurrency (release-hardening, Worker B).
//
// Standing rules under test, at the billing layer where server/index.js
// and server/live-transport.js actually charge:
//   - failed jobs never consume credits (hold released, never committed);
//   - no double-charge for a job, retries included (a hold commits
//     exactly once; a second commit on the same hold throws);
//   - parallel completions against one wallet lose no updates;
//   - a founder grant racing user spends loses no update either way.
//
// Harness matches billing-security / admin-credits: direct module import
// of createBillingManager over a scratch data dir, CREDIT_ENFORCEMENT=1.
//
// Why these tests are meaningful despite everything being synchronous:
// every wallet mutation in billing.js is a synchronous
// loadStore()->mutate->saveStore() cycle with no await inside it, and the
// export holds map is process-local, so interleavings can only occur at
// await points BETWEEN reserve and commit (exactly what a render does).
// These tests park many jobs in that window simultaneously.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

process.env.CREDIT_ENFORCEMENT = '1';
const { createBillingManager } = await import('../server/billing.js');

function freshManager() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipvoro-billing-conc-'));
  return { dir, billing: createBillingManager(dir) };
}

const tick = () => new Promise(r => setImmediate(r));
const tx = n => `conc-tx-${String(n).padStart(4, '0')}-abcdefgh`;

function storedWallet(dir, walletId) {
  const store = JSON.parse(fs.readFileSync(path.join(dir, 'wallets.json'), 'utf8'));
  return store.wallets[walletId];
}
function spendCount(dir, walletId) {
  return (storedWallet(dir, walletId).history || []).filter(h => h.type === 'spend').length;
}

// Mirrors the charge pattern of serveLiveExport (server/index.js) and the
// VOD export route: reserve a hold, render (await), commit ONLY on
// success, always release in finally. A failed render never commits.
async function runExportJob(billing, walletId, { fail = false, delayTicks = 1 } = {}) {
  const hold = billing.reserveExport(walletId, 'concurrency test export');
  if (!hold) return { ok: false, reason: 'no-hold' };
  try {
    for (let i = 0; i < delayTicks; i++) await tick(); // "rendering"
    if (fail) throw new Error('render failed');
    const { credits } = hold.commit();
    return { ok: true, credits };
  } catch (err) {
    return { ok: false, reason: err.message };
  } finally {
    hold.release();
  }
}

test('(a) N parallel job completions debit exactly N credits, no lost updates', async () => {
  const { dir, billing } = freshManager();
  billing.grantCredits('conc-a', 12, 'seed'); // 3 starter + 12 = 15
  assert.equal(billing.getOrCreateWallet('conc-a').credits, 15);

  const N = 12;
  // All 12 jobs reserve first and park in the render window together,
  // then complete concurrently.
  const results = await Promise.all(
    Array.from({ length: N }, (_, i) => runExportJob(billing, 'conc-a', { delayTicks: (i % 3) + 1 })),
  );
  assert.ok(results.every(r => r.ok), JSON.stringify(results));
  assert.equal(billing.getOrCreateWallet('conc-a').credits, 15 - N);
  assert.equal(spendCount(dir, 'conc-a'), N);
});

test('(a2) parallel holds cannot over-subscribe a wallet', async () => {
  const { billing } = freshManager();
  // Exactly 3 starter credits: 3 concurrent holds succeed, the 4th is
  // refused (null) rather than letting the balance go negative later.
  const holds = Array.from({ length: 4 }, () => billing.reserveExport('conc-a2', 'export'));
  assert.equal(holds.filter(Boolean).length, 3);
  assert.equal(holds[3], null);
  for (const h of holds) if (h) { h.commit(); h.release(); }
  assert.equal(billing.getOrCreateWallet('conc-a2').credits, 0);
  // And with the wallet drained, a further completion attempt gets no hold.
  assert.equal(billing.reserveExport('conc-a2', 'export'), null);
  assert.equal(billing.getOrCreateWallet('conc-a2').credits, 0);
});

test('(b) duplicate completion of the same job charges exactly once', async () => {
  const { dir, billing } = freshManager();
  billing.grantCredits('conc-b', 7, 'seed'); // 10 credits
  const hold = billing.reserveExport('conc-b', 'export');
  assert.ok(hold);
  await tick(); // render window: job in flight while completions race

  // The same completion callback firing three times in parallel:
  const attempts = await Promise.allSettled([
    Promise.resolve().then(() => hold.commit()),
    Promise.resolve().then(() => hold.commit()),
    Promise.resolve().then(() => hold.commit()),
  ]);
  assert.equal(attempts.filter(a => a.status === 'fulfilled').length, 1);
  assert.equal(attempts.filter(a => a.status === 'rejected').length, 2);
  for (const a of attempts) {
    if (a.status === 'rejected') assert.match(a.reason.message, /already closed/);
  }
  // A late sequential retry of the same completion also charges nothing.
  assert.throws(() => hold.commit(), /already closed/);
  hold.release(); // release after commit is a no-op, never a refund
  assert.equal(billing.getOrCreateWallet('conc-b').credits, 9);
  assert.equal(spendCount(dir, 'conc-b'), 1);
});

test('(c) failed jobs charge 0; a failed-then-retried job charges exactly once, interleaved with successes', async () => {
  const { dir, billing } = freshManager();
  billing.grantCredits('conc-c', 7, 'seed'); // 10 credits

  // One batch, interleaved: success, permanent failure, success.
  const batch = await Promise.all([
    runExportJob(billing, 'conc-c', { delayTicks: 2 }),            // A: success
    runExportJob(billing, 'conc-c', { fail: true, delayTicks: 1 }), // B: fails, never retried
    runExportJob(billing, 'conc-c', { delayTicks: 3 }),             // D: success
  ]);
  assert.deepEqual(batch.map(r => r.ok), [true, false, true]);
  assert.equal(billing.getOrCreateWallet('conc-c').credits, 8); // only A + D charged

  // Job C fails on its first attempt (charged 0), then its retry — a NEW
  // hold, which is how the server retries an export (new request, new
  // hold; the old hold was released uncommitted) — succeeds once.
  const firstTry = await runExportJob(billing, 'conc-c', { fail: true });
  assert.equal(firstTry.ok, false);
  assert.equal(billing.getOrCreateWallet('conc-c').credits, 8);
  const retry = await runExportJob(billing, 'conc-c', {});
  assert.equal(retry.ok, true);
  assert.equal(billing.getOrCreateWallet('conc-c').credits, 7);
  assert.equal(spendCount(dir, 'conc-c'), 3); // A, D, C-retry — nothing else
});

test('(d) founder grants racing user spends: no lost update either way', async () => {
  const { dir, billing } = freshManager();
  billing.grantCredits('conc-d', 17, 'seed'); // 20 credits
  const GRANTS = 20, SPENDS = 15;
  const ops = [];
  const spendResults = [];
  for (let i = 0; i < Math.max(GRANTS, SPENDS); i++) {
    if (i < GRANTS) {
      ops.push(Promise.resolve().then(() =>
        billing.applyAdminCredits({ walletId: 'conc-d', delta: 2, reason: 'race grant', txId: tx(i) })));
    }
    if (i < SPENDS) {
      ops.push(Promise.resolve().then(() => {
        const hold = billing.reserveExport('conc-d', 'race export');
        assert.ok(hold, 'spend hold must succeed while balance is ample');
        const r = hold.commit();
        hold.release();
        spendResults.push(r);
        return r;
      }));
    }
  }
  await Promise.all(ops);
  // 20 + (20 grants x +2) - (15 spends x 1) = 45, exactly.
  const w = billing.getOrCreateWallet('conc-d');
  assert.equal(w.credits, 45);
  assert.equal(billing.listAdminCreditLedger({}).total, GRANTS);
  // NOTE: spend entries cannot be counted from wallet history here —
  // history is capped at 20 entries by design and this race writes 36.
  // The spend count is proven by the fulfilled commits plus the exact
  // final balance above.
  assert.equal(spendResults.length, SPENDS);
  assert.ok(spendResults.every(r => r.allowed));
  // The racing complimentary grants still never mark the wallet paid.
  assert.equal(w.isPaid, false);
  assert.equal(billing.isPaidWallet('conc-d'), false);
});
