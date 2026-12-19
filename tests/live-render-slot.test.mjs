// Render-slot acquisition contract (defect-correction mission 2026-12-02).
//
// The app shares ONE render slot. Automatic live clips used to throw the
// moment the slot was busy — before any clip record existed — so the peak
// stayed in 'clipping' forever and the clip vanished silently (13/13
// auto-clips lost on the preview while one render held the slot).
// acquireRenderSlot must: fail fast for manual requests (wait:false),
// WAIT (bounded) for automatic ones (wait:true), and stay bounded so a
// stuck slot produces a visible failure instead of an infinite hang.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireRenderSlot, RENDER_SLOT_WAIT_MS } from '../server/live.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

function busyThenFree(freeAfterCalls) {
  let calls = 0;
  const release = () => {};
  return {
    release,
    deps: {
      renderSlotWaitMs: 5_000,
      renderSlotPollMs: 10,
      tryAcquireRender: () => (++calls > freeAfterCalls ? release : null),
    },
  };
}

test('no render gate configured: returns undefined immediately', async () => {
  assert.equal(await acquireRenderSlot({}, { wait: true }), undefined);
  assert.equal(await acquireRenderSlot(null, { wait: true }), undefined);
});

test('slot free: release returned on the first attempt', async () => {
  const { deps, release } = busyThenFree(0);
  assert.equal(await acquireRenderSlot(deps, { wait: true }), release);
  assert.equal(await acquireRenderSlot(deps, { wait: false }), release);
});

test('manual semantics preserved: wait:false fails fast on a busy slot', async () => {
  const { deps } = busyThenFree(Infinity);
  const t0 = Date.now();
  assert.equal(await acquireRenderSlot(deps, { wait: false }), null);
  assert.ok(Date.now() - t0 < 500, 'must not wait when wait is false');
});

test('automatic clip waits for the slot instead of being silently dropped', async () => {
  const { deps, release } = busyThenFree(5); // busy for 5 polls, then free
  const got = await acquireRenderSlot(deps, { wait: true });
  assert.equal(got, release, 'the waiting auto clip must eventually acquire the slot');
});

test('wait is bounded: a permanently busy slot returns null after the deadline', async () => {
  const { deps } = busyThenFree(Infinity);
  deps.renderSlotWaitMs = 120;
  const t0 = Date.now();
  assert.equal(await acquireRenderSlot(deps, { wait: true }), null);
  const elapsed = Date.now() - t0;
  assert.ok(elapsed >= 100, `should wait ~the full deadline, waited ${elapsed}ms`);
  assert.ok(elapsed < 2_000, `must stay bounded, waited ${elapsed}ms`);
});

test('abort during the wait rejects instead of hanging', async () => {
  const { deps } = busyThenFree(Infinity);
  const ac = new AbortController();
  const pending = acquireRenderSlot(deps, { wait: true, signal: ac.signal });
  setTimeout(() => ac.abort(new Error('session stopped')), 50);
  await assert.rejects(pending, /session stopped/);
});

test('production default wait is minutes, not seconds (a long render must not kill auto-clips)', () => {
  assert.ok(RENDER_SLOT_WAIT_MS >= 5 * 60_000, `default wait ${RENDER_SLOT_WAIT_MS}ms should be >= 5 minutes`);
});

test('live clip export is gated by the shared heavy slot after render-slot acquisition', () => {
  const liveSrc = fs.readFileSync(path.join(ROOT, 'server', 'live.js'), 'utf8');
  const indexSrc = fs.readFileSync(path.join(ROOT, 'server', 'index.js'), 'utf8');
  assert.match(liveSrc, /const runExport = \(\) => exportWindowClip\(s, opts\);[\s\S]{0,160}return await \(deps\.withHeavySlot \? deps\.withHeavySlot\(runExport\) : runExport\(\)\);/);
  assert.match(indexSrc, /const live = createLiveManager\(\{[\s\S]{0,1200}?withHeavySlot,/);
});
