// Concurrent export admission regression.
//
// Race being pinned: the VOD export route checked `hdExportActive`, then
// awaited `billing.reserveExport(...)`, then set the flag. Two concurrent
// requests could both pass the busy check before either reservation
// completed, holding two credits and running two renders at once. A failed
// reservation also left the flag stuck true.
//
// The fix claims the shared render slot synchronously BEFORE the async
// credit reservation, and releases it on every failure path (no credit,
// reservation throw, and the request's finally block).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'node:url';
import { createRenderGate, admitExport } from '../server/export-admission.js';
import { acquireRenderSlot } from '../server/live.js';

process.env.CREDIT_ENFORCEMENT = '1';
const { createBillingManager } = await import('../server/billing.js');

const ROOT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const indexSrc = fs.readFileSync(path.join(ROOT_DIR, 'server', 'index.js'), 'utf8');
const tick = () => new Promise(r => setImmediate(r));

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function freshBilling() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipvoro-admission-'));
  return { dir, billing: createBillingManager(dir) };
}

test('render gate is atomic and its release is idempotent', () => {
  const gate = createRenderGate();
  const first = gate.tryAcquire();
  assert.ok(first, 'first caller claims the free slot');
  assert.equal(gate.isBusy(), true);
  assert.equal(gate.tryAcquire(), null, 'second caller is refused while held');
  first();
  assert.equal(gate.isBusy(), false);
  const second = gate.tryAcquire();
  assert.ok(second, 'slot is reusable after release');
  first(); // repeated release of the old owner must not free the new owner
  assert.equal(gate.isBusy(), true);
  second();
  assert.equal(gate.isBusy(), false);
});

test('two concurrent admissions: only one passes while reservation is pending', async () => {
  const gate = createRenderGate();
  const pending = deferred();
  let reserveCalls = 0;
  const first = admitExport(gate, () => { reserveCalls++; return pending.promise; });
  // First request is parked inside its slow credit reservation.
  const second = await admitExport(gate, async () => {
    reserveCalls++;
    return { release() {}, commit: () => ({ credits: 1 }) };
  });
  assert.equal(second.admitted, false);
  assert.equal(second.reason, 'busy');
  assert.equal(reserveCalls, 1, 'the refused request must not reserve credits');

  const hold = { release() {}, commit: () => ({ credits: 2 }) };
  pending.resolve(hold);
  const admitted = await first;
  assert.equal(admitted.admitted, true);
  assert.equal(admitted.hold, hold);
  admitted.release();
  assert.equal(gate.isBusy(), false);

  const third = await admitExport(gate, async () => ({ release() {}, commit: () => ({ credits: 1 }) }));
  assert.equal(third.admitted, true, 'slot is free after the admitted request finishes');
  third.release();
});

test('admission releases the slot when reservation is refused or throws', async () => {
  const gate = createRenderGate();

  const refused = await admitExport(gate, async () => null);
  assert.equal(refused.admitted, false);
  assert.equal(refused.reason, 'insufficient_credits');
  assert.equal(gate.isBusy(), false, 'no-credit must not wedge the render slot');

  await assert.rejects(admitExport(gate, async () => { throw new Error('wallet store unavailable'); }), /wallet store unavailable/);
  assert.equal(gate.isBusy(), false, 'reservation failure must not wedge the render slot');

  const next = await admitExport(gate, async () => ({ release() {}, commit: () => ({ credits: 1 }) }));
  assert.equal(next.admitted, true, 'a later export still gets the slot after failures');
  next.release();
});

test('concurrent HTTP-style export requests charge and reserve exactly one wallet', async () => {
  const { dir, billing } = freshBilling();
  const walletA = 'race-wallet-a';
  const walletB = 'race-wallet-b';
  const gate = createRenderGate();
  const pending = deferred();
  const reserve = id => () => billing.reserveExport(id, 'race export');

  // Request A claims the slot and parks in its credit reservation.
  const reqA = admitExport(gate, () => pending.promise);
  // Request B (a different funded wallet) arrives before A's reservation resolves.
  const reqB = await admitExport(gate, reserve(walletB));
  assert.equal(reqB.admitted, false);
  assert.equal(reqB.reason, 'busy');
  assert.equal(billing.getOrCreateWallet(walletB).credits, 3, 'refused request reserves nothing');
  assert.equal(billing.getOrCreateWallet(walletA).credits, 3);

  // A's reservation now settles as a real hold.
  const realHold = reserve(walletA)();
  assert.ok(realHold);
  pending.resolve(realHold);
  const admittedA = await reqA;
  assert.equal(admittedA.admitted, true);
  // While A renders, another request is still refused.
  const reqC = await admitExport(gate, reserve(walletB));
  assert.equal(reqC.admitted, false);
  assert.equal(reqC.reason, 'busy');

  // A succeeds: exactly one credit is charged.
  const { credits } = await admittedA.hold.commit();
  admittedA.release();
  assert.equal(credits, 2);
  assert.equal(billing.getOrCreateWallet(walletA).credits, 2);
  const store = JSON.parse(fs.readFileSync(path.join(dir, 'wallets.json'), 'utf8'));
  assert.equal(store.wallets[walletA].history.filter(h => h.type === 'spend').length, 1);
  assert.equal(billing.getOrCreateWallet(walletB).credits, 3, 'other wallet untouched');

  // A failed render releases the hold and the slot, and charges 0.
  const failing = await admitExport(gate, reserve(walletA));
  assert.equal(failing.admitted, true);
  failing.release();
  failing.hold.release();
  assert.equal(billing.getOrCreateWallet(walletA).credits, 2, 'failed render charges nothing');
  assert.equal(gate.isBusy(), false);

  // After cleanup a later request can be admitted and charged once.
  const next = await admitExport(gate, reserve(walletB));
  assert.equal(next.admitted, true);
  const settled = next.hold.commit();
  next.release();
  assert.equal(settled.credits, 2);
  assert.equal(billing.getOrCreateWallet(walletB).credits, 2);
});

test('parallel admission attempts against one gate yield exactly one winner', async () => {
  const { billing } = freshBilling();
  const wallet = 'parallel-wallet';
  const gate = createRenderGate();
  let reserveCalls = 0;

  const attempts = await Promise.all(Array.from({ length: 8 }, () =>
    admitExport(gate, async () => {
      reserveCalls++;
      await tick(); // slow reservation window
      return billing.reserveExport(wallet, 'parallel export');
    })));
  const winners = attempts.filter(a => a.admitted);
  const losers = attempts.filter(a => !a.admitted);
  assert.equal(winners.length, 1, 'one render slot admits exactly one request');
  assert.equal(losers.length, 7);
  assert.ok(losers.every(a => a.reason === 'busy'));
  assert.equal(reserveCalls, 1, 'only the admitted request reserves a credit');
  assert.equal(billing.getOrCreateWallet(wallet).credits, 3);

  const { credits } = winners[0].hold.commit();
  winners[0].release();
  assert.equal(credits, 2);
  assert.equal(billing.getOrCreateWallet(wallet).credits, 2);
  assert.equal(gate.isBusy(), false);
});

test('live clips and VOD exports share one render slot in both directions', async () => {
  const gate = createRenderGate();
  const liveDeps = {
    tryAcquireRender: () => gate.tryAcquire(),
    renderSlotWaitMs: 500,
    renderSlotPollMs: 10,
  };
  const hold = { release() {}, commit: () => ({ credits: 1 }) };
  let reserves = 0;

  // VOD holds the slot: a manual live clip fails fast without reserving.
  const vod = await admitExport(gate, async () => { reserves++; return hold; });
  assert.equal(vod.admitted, true);
  assert.equal(await acquireRenderSlot(liveDeps, { wait: false }), null);
  vod.release();
  assert.equal(gate.isBusy(), false);

  // Live holds the slot: VOD admission is refused and reserves nothing.
  const releaseLive = await acquireRenderSlot(liveDeps, { wait: false });
  assert.equal(typeof releaseLive, 'function');
  const blockedVod = await admitExport(gate, async () => { reserves++; return hold; });
  assert.equal(blockedVod.admitted, false);
  assert.equal(blockedVod.reason, 'busy');
  assert.equal(reserves, 1, 'only the first VOD request reserved a credit');

  // An automatic live clip (wait:true) waits for the VOD slot to free.
  releaseLive();
  const vod2 = await admitExport(gate, async () => hold);
  assert.equal(vod2.admitted, true);
  const waitingLive = acquireRenderSlot(liveDeps, { wait: true });
  setTimeout(() => vod2.release(), 25);
  const waitedRelease = await waitingLive;
  assert.equal(typeof waitedRelease, 'function', 'waiting live clip acquires the slot after VOD releases');
  waitedRelease();
  assert.equal(gate.isBusy(), false);
});

test('VOD export route uses atomic admission and releases the slot in finally', () => {
  const routeStart = indexSrc.indexOf("['/api/export-high-res', '/api/podcast/preview']");
  const routeEnd = indexSrc.indexOf('// Static file serving', routeStart);
  const route = indexSrc.slice(routeStart, routeEnd);
  assert.ok(routeStart > 0 && routeEnd > routeStart);
  assert.match(route, /admitExport\(renderGate, reserveHold\)/);
  assert.doesNotMatch(indexSrc, /hdExportActive/, 'old check-then-await flag is gone');
  const finallyAt = route.lastIndexOf('} finally {');
  const finallyBlock = route.slice(finallyAt, route.indexOf('\n      }', finallyAt));
  assert.match(finallyBlock, /admission\?\.release\(\);/);
  assert.match(finallyBlock, /hold\?\.release\(\);/);
  // Guard still runs before the credit reservation.
  const guardAt = route.indexOf("guardForUser(sessUser2?.id");
  const reserveAt = route.indexOf('billing.reserveExport(effectiveWalletId');
  assert.ok(guardAt > 0 && reserveAt > guardAt, 'bandwidth guard precedes the credit hold');
});
