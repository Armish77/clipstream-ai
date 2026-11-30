// Per-IP fixed-window rate limiting for /api/* traffic.
//
// Limits are sized from the frontend's real polling behaviour (measured):
// job/export/live polls run every 2.5-5s, so one active user peaks near
// ~120 GET/min. The polling class allows 600/min (~5x headroom for
// multi-tab use and shared-NAT households) — a stray 429 in the export
// poller would surface as a user-visible error, so polling endpoints are
// deliberately generous. Auth POSTs are tight (brute-force damping on
// top of scrypt). Everything else sits far above human use; the heavy
// endpoints are already serialized by the heavy-pipeline gate.
//
// In-memory only, deliberately not persisted: limits reset on restart,
// which is fine for abuse damping and matches the app's other in-memory
// guards. Disable instantly with RATE_LIMIT=off (checked by the caller).

const WINDOW_MS = 60_000;
const MAX_KEYS = 10_000;

const POLLING_PREFIXES = [
  '/api/jobs/',
  '/api/export-high-res/',
  '/api/live/status',
  '/api/live/clips',
  '/api/live/render-job',
  '/api/live/watch',
  '/api/live/creators',
  '/api/live/requests',
  '/api/live/capabilities',
];
const POLLING_EXACT = new Set(['/api/auth/me', '/api/exports']);
const AUTH_POSTS = new Set(['/api/auth/login', '/api/auth/register']);
const EXEMPT = new Set(['/api/health', '/api/live/stream-events']);

export const RATE_LIMITS = {
  polling: 600,
  get: 300,
  auth: 10,
  write: 120,
};

export function classifyRateLimit({ method, pathname }) {
  if (EXEMPT.has(pathname)) return null;
  if (method === 'GET' && (POLLING_EXACT.has(pathname) || POLLING_PREFIXES.some(p => pathname.startsWith(p)))) {
    return 'polling';
  }
  if (method === 'POST' && AUTH_POSTS.has(pathname)) return 'auth';
  if (method === 'GET') return 'get';
  return 'write';
}

export function createRateLimiter({ now = Date.now, limits = RATE_LIMITS } = {}) {
  const buckets = new Map(); // `${class}|${ip}` -> { count, resetAt }

  function sweep(t) {
    for (const [key, b] of buckets) {
      if (b.resetAt <= t) buckets.delete(key);
    }
    // Hard bound: if still oversized (many live windows), drop oldest first.
    if (buckets.size > MAX_KEYS) {
      const excess = buckets.size - MAX_KEYS;
      let dropped = 0;
      for (const key of buckets.keys()) {
        if (dropped >= excess) break;
        buckets.delete(key);
        dropped++;
      }
    }
  }

  function check({ ip, method, pathname }) {
    const cls = classifyRateLimit({ method, pathname });
    if (!cls) return { limited: false, class: null };
    const limit = limits[cls];
    const t = now();
    const key = `${cls}|${ip || 'unknown'}`;
    let b = buckets.get(key);
    if (!b || b.resetAt <= t) {
      b = { count: 0, resetAt: t + WINDOW_MS };
      buckets.set(key, b);
      if (buckets.size > MAX_KEYS) sweep(t);
    }
    b.count += 1;
    if (b.count > limit) {
      return { limited: true, class: cls, retryAfter: Math.max(1, Math.ceil((b.resetAt - t) / 1000)) };
    }
    return { limited: false, class: cls };
  }

  return { check, _buckets: buckets };
}
