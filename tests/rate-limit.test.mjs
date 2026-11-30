// Per-IP API rate limiting (Final Mission 4, item 6): the limits must
// stop floods without ever throttling the frontend's legitimate polling
// (2.5-5s intervals, ~120 GET/min worst case for one active user).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRateLimiter, classifyRateLimit, RATE_LIMITS } from '../server/rate-limit.js';

function makeLimiter() {
  let t = 1_000_000;
  const limiter = createRateLimiter({ now: () => t });
  return { limiter, advance: ms => { t += ms; } };
}
function hits(limiter, ip, method, pathname, n) {
  let last;
  for (let i = 0; i < n; i++) last = limiter.check({ ip, method, pathname });
  return last;
}

test('classification matches the polling/auth/write design', () => {
  assert.equal(classifyRateLimit({ method: 'GET', pathname: '/api/jobs/abc' }), 'polling');
  assert.equal(classifyRateLimit({ method: 'GET', pathname: '/api/export-high-res/abc' }), 'polling');
  assert.equal(classifyRateLimit({ method: 'GET', pathname: '/api/live/status' }), 'polling');
  assert.equal(classifyRateLimit({ method: 'GET', pathname: '/api/auth/me' }), 'polling');
  assert.equal(classifyRateLimit({ method: 'POST', pathname: '/api/auth/login' }), 'auth');
  assert.equal(classifyRateLimit({ method: 'POST', pathname: '/api/process-video' }), 'write');
  assert.equal(classifyRateLimit({ method: 'GET', pathname: '/api/admin/overview' }), 'get');
  assert.equal(classifyRateLimit({ method: 'GET', pathname: '/api/health' }), null);
  assert.equal(classifyRateLimit({ method: 'GET', pathname: '/api/live/stream-events' }), null);
});

test('polling class allows a full minute of heavy legitimate polling, then caps', () => {
  const { limiter } = makeLimiter();
  const ok = hits(limiter, '1.2.3.4', 'GET', '/api/jobs/abc', RATE_LIMITS.polling);
  assert.equal(ok.limited, false);
  const over = limiter.check({ ip: '1.2.3.4', method: 'GET', pathname: '/api/jobs/abc' });
  assert.equal(over.limited, true);
  assert.ok(over.retryAfter >= 1 && over.retryAfter <= 60);
});

test('auth class caps credential guessing at 10/min', () => {
  const { limiter } = makeLimiter();
  hits(limiter, '5.6.7.8', 'POST', '/api/auth/login', RATE_LIMITS.auth);
  assert.equal(limiter.check({ ip: '5.6.7.8', method: 'POST', pathname: '/api/auth/login' }).limited, true);
});

test('limits are per-IP and reset after the window', () => {
  const { limiter, advance } = makeLimiter();
  hits(limiter, '9.9.9.9', 'POST', '/api/auth/login', RATE_LIMITS.auth + 1);
  assert.equal(limiter.check({ ip: '8.8.8.8', method: 'POST', pathname: '/api/auth/login' }).limited, false, 'other IP unaffected');
  advance(61_000);
  assert.equal(limiter.check({ ip: '9.9.9.9', method: 'POST', pathname: '/api/auth/login' }).limited, false, 'window resets');
});

test('exempt endpoints never limit', () => {
  const { limiter } = makeLimiter();
  const last = hits(limiter, '1.1.1.1', 'GET', '/api/live/stream-events', 5000);
  assert.equal(last.limited, false);
});
