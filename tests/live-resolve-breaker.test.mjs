// Source-resolution circuit breaker (live.js): consecutive yt-dlp
// resolution failures for one URL trip an exponentially growing local
// cooldown so watchlist/creator polls and manual starts stop hammering a
// platform that is refusing us. Success resets; URLs are independent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createResolveBreaker } from '../server/live.js';

const URL_A = 'https://www.twitch.tv/chan-a';
const URL_B = 'https://www.youtube.com/@chan-b/live';

test('below threshold: no cooldown, failures counted per URL', () => {
  const b = createResolveBreaker({ threshold: 3, baseMs: 1000, now: () => 0 });
  b.recordFailure(URL_A); b.recordFailure(URL_A);
  assert.equal(b.failures(URL_A), 2);
  assert.equal(b.blockedFor(URL_A), 0);
  assert.equal(b.failures(URL_B), 0);
  assert.equal(b.blockedFor(URL_B), 0);
});

test('at threshold: cooldown starts at baseMs and doubles per further failure, capped at maxMs', () => {
  let t = 0;
  const b = createResolveBreaker({ threshold: 2, baseMs: 1000, maxMs: 5000, now: () => t });
  b.recordFailure(URL_A);
  assert.equal(b.blockedFor(URL_A), 0);
  b.recordFailure(URL_A); // trips: 1000 ms
  assert.equal(b.blockedFor(URL_A), 1000);
  t = 1000; // cooldown expired
  assert.equal(b.blockedFor(URL_A), 0);
  b.recordFailure(URL_A); // 2000 ms
  assert.equal(b.blockedFor(URL_A), 2000);
  t = 3000;
  b.recordFailure(URL_A); // 4000 ms
  assert.equal(b.blockedFor(URL_A), 4000);
  t = 7000;
  b.recordFailure(URL_A); // would be 8000 ms — capped at 5000
  assert.equal(b.blockedFor(URL_A), 5000);
});

test('success resets the counter and clears the cooldown', () => {
  const b = createResolveBreaker({ threshold: 2, baseMs: 1000, now: () => 0 });
  b.recordFailure(URL_A); b.recordFailure(URL_A);
  assert.ok(b.blockedFor(URL_A) > 0);
  b.recordSuccess(URL_A);
  assert.equal(b.failures(URL_A), 0);
  assert.equal(b.blockedFor(URL_A), 0);
  b.recordFailure(URL_A); // back below threshold
  assert.equal(b.blockedFor(URL_A), 0);
});

test('defaults: threshold 5, first cooldown 60 s', () => {
  const b = createResolveBreaker({ now: () => 0 });
  for (let i = 0; i < 4; i++) b.recordFailure(URL_A);
  assert.equal(b.blockedFor(URL_A), 0);
  b.recordFailure(URL_A);
  assert.equal(b.blockedFor(URL_A), 60_000);
});
