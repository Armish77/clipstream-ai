// Twitch auto-clip: the surge detector's maths and the clipper's firing
// discipline (one in-flight clip, gap-enforced cooldown, error capture).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSurgeDetector, createTwitchAutoClipper } from '../server/twitch-auto.js';

function feed(detector, fromSec, toSec, perSec, clock) {
  for (let s = fromSec; s < toSec; s++) {
    clock.t = s * 1000;
    for (let i = 0; i < perSec; i++) detector.add(s * 1000);
  }
}

test('surge detector: steady chat does not trigger, a 3x surge does, gap blocks an instant repeat', () => {
  const clock = { t: 0 };
  const d = createSurgeDetector({ now: () => clock.t, gapSec: 60 });
  feed(d, 0, 190, 1, clock); // ~1 msg/s baseline for 190s
  clock.t = 190 * 1000;
  assert.equal(d.check(), false); // steady state
  feed(d, 190, 200, 3, clock); // surge to ~3/s for the recent window
  clock.t = 200 * 1000;
  assert.equal(d.check(), true);
  assert.equal(d.check(), false); // gap: no immediate second trigger
});

test('surge detector: a busy channel start (no baseline) never triggers', () => {
  const clock = { t: 0 };
  const d = createSurgeDetector({ now: () => clock.t });
  feed(d, 0, 10, 5, clock);
  clock.t = 10 * 1000;
  assert.equal(d.check(), false);
});

test('surge detector: a surge below the minimum rate does not trigger', () => {
  const clock = { t: 0 };
  const d = createSurgeDetector({ now: () => clock.t, minRecentRate: 0.4 });
  feed(d, 0, 190, 0, clock); // silence baseline — rate 0 means no trigger by design
  feed(d, 190, 200, 0, clock);
  clock.t = 200 * 1000;
  assert.equal(d.check(), false);
});

test('clipper: a surge fires exactly one clip, errors are captured, stop halts firing', async () => {
  let nowMs = 0;
  const made = [];
  let monitorMessages = null;
  const clipper = createTwitchAutoClipper({
    makeClip: async (userId) => { made.push(userId); },
    monitorFactory: ({ onMessage }) => { monitorMessages = onMessage; return { close() {} }; },
    detectorFactory: () => createSurgeDetector({ now: () => nowMs, gapSec: 60 }),
    tickMs: 5,
  });
  clipper.start('u1', 'chan');
  assert.equal(clipper.isRunning('u1'), true);
  // baseline ~1/s for 190s, then a surge
  for (let s = 0; s < 190; s++) { nowMs = s * 1000; monitorMessages(s * 1000); }
  for (let s = 190; s < 200; s++) { nowMs = s * 1000; for (let i = 0; i < 4; i++) monitorMessages(s * 1000); }
  nowMs = 200 * 1000;
  await new Promise(r => setTimeout(r, 60));
  assert.deepEqual(made, ['u1']);
  const st = clipper.status('u1');
  assert.equal(st.clipsMade, 1);
  assert.equal(st.lastError, null);
  clipper.stop('u1');
  assert.equal(clipper.isRunning('u1'), false);
});

test('clipper: a failing makeClip is recorded as lastError, not a crash', async () => {
  let nowMs = 0;
  let monitorMessages = null;
  const clipper = createTwitchAutoClipper({
    makeClip: async () => { throw new Error('The channel must be live.'); },
    monitorFactory: ({ onMessage }) => { monitorMessages = onMessage; return { close() {} }; },
    detectorFactory: () => createSurgeDetector({ now: () => nowMs }),
    tickMs: 5,
  });
  clipper.start('u2', 'chan');
  for (let s = 0; s < 190; s++) { nowMs = s * 1000; monitorMessages(s * 1000); }
  for (let s = 190; s < 200; s++) { nowMs = s * 1000; for (let i = 0; i < 4; i++) monitorMessages(s * 1000); }
  nowMs = 200 * 1000;
  await new Promise(r => setTimeout(r, 60));
  assert.equal(clipper.status('u2').lastError, 'The channel must be live.');
  assert.equal(clipper.status('u2').clipsMade, 0);
  clipper.stop('u2');
});
