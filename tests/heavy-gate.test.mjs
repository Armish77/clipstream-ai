import { test } from 'node:test';
import assert from 'node:assert/strict';

// Force the hosted-style limit before the module reads its environment.
process.env.HEAVY_JOB_LIMIT = '1';
process.env.VIRACUT_NO_LISTEN = '1';
const { withHeavySlot, heavySnapshot } = await import('../server/index.js');

test('heavy gate serializes at limit 1 and reports the queue', async () => {
  const order = [];
  let queuedSeen = false;
  const first = withHeavySlot(async () => {
    order.push('first-start');
    await new Promise((r) => setTimeout(r, 60));
    order.push('first-end');
    return 1;
  });
  const second = withHeavySlot(async () => {
    order.push('second-start');
    return 2;
  }, { onQueued: () => { queuedSeen = true; } });
  // While the first holds the slot, the second must be queued, not active.
  await new Promise((r) => setTimeout(r, 10));
  const snap = heavySnapshot();
  assert.equal(snap.limit, 1);
  assert.equal(snap.active, 1);
  assert.equal(snap.queued, 1);
  assert.equal(queuedSeen, true);
  assert.deepEqual(await Promise.all([first, second]), [1, 2]);
  assert.deepEqual(order, ['first-start', 'first-end', 'second-start']);
  const after = heavySnapshot();
  assert.equal(after.active, 0);
  assert.equal(after.queued, 0);
});

test('heavy gate releases the slot when the work throws', async () => {
  await assert.rejects(withHeavySlot(async () => { throw new Error('boom'); }), /boom/);
  assert.equal(heavySnapshot().active, 0);
  assert.equal(await withHeavySlot(async () => 'ok'), 'ok');
  assert.equal(heavySnapshot().active, 0);
});
