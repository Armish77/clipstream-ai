// Heavy-queue cap (Final Mission 5, item 2): beyond HEAVY_QUEUE_MAX
// waiting jobs, new heavy work is rejected with a clear HEAVY_QUEUE_FULL
// error instead of piling into an unbounded FIFO of stale jobs.
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.HEAVY_JOB_LIMIT = '1';
process.env.HEAVY_QUEUE_MAX = '1';
process.env.VIRACUT_NO_LISTEN = '1';
process.env.ENABLE_SCHEDULER = '0';
const { withHeavySlot, heavySnapshot } = await import('../server/index.js');

test('queue cap rejects overflow and still drains the admitted queue', async () => {
  const first = withHeavySlot(async () => {
    await new Promise(r => setTimeout(r, 80));
    return 'first';
  });
  const second = withHeavySlot(async () => 'second');
  await new Promise(r => setTimeout(r, 10));
  const snap = heavySnapshot();
  assert.equal(snap.active, 1);
  assert.equal(snap.queued, 1);
  assert.equal(snap.queueMax, 1);

  await assert.rejects(
    withHeavySlot(async () => 'third'),
    err => err.code === 'HEAVY_QUEUE_FULL' && /Server busy/.test(err.message),
  );

  assert.equal(await first, 'first');
  assert.equal(await second, 'second');
  // After the queue drains, new work is admitted again.
  assert.equal(await withHeavySlot(async () => 'fourth'), 'fourth');
});
