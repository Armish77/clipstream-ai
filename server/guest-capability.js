import fs from 'fs';
import path from 'path';
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';

// ─── Guest export capabilities ──────────────────────────────────────────────
// Anonymous guest exports used to be authorized by filename knowledge
// alone: anyone who knew a source's exact filename could POST an export
// naming a guest wallet and render any 15–60s window of it. This module
// replaces that with a scoped capability token:
//
//   GC1.<base64url payload>.<hmac>
//
// The payload binds exactly one guest wallet, one source file, one
// originating processing job, and one clip window (start + duration),
// with a short expiry. The server issues a capability only as part of a
// processing result the guest's own job produced (see the process-video /
// process-upload handlers in index.js); the export handler verifies it
// before rendering. Filename knowledge alone authorizes NOTHING, and a
// capability cannot be replayed for another wallet, source, or window.
//
// The signing secret lives in data/guest-capability.key (mirrored through
// the same persister as the other secrets) and is re-read on every use so
// separate manager instances over the same data dir agree.

export const GUEST_CAPABILITY_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours

export function createGuestCapabilityManager({ dataDir, persister = null, secret = null, ttlMs = GUEST_CAPABILITY_TTL_MS, now = () => Date.now() } = {}) {
  const secretFile = dataDir ? path.join(dataDir, 'guest-capability.key') : null;

  function getSecret() {
    if (secret) return secret;
    if (process.env.GUEST_CAPABILITY_SECRET) return process.env.GUEST_CAPABILITY_SECRET;
    try {
      if (fs.existsSync(secretFile)) return fs.readFileSync(secretFile, 'utf8').trim();
      const generated = randomBytes(32).toString('hex');
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(secretFile, generated, 'utf8');
      persister?.sync('guest-capability.key', generated);
      return generated;
    } catch {
      // Degraded: per-process random secret — capabilities die on restart
      // but can never be forged from a known constant.
      return randomBytes(32).toString('hex');
    }
  }

  const normWindow = (start, duration) => ({
    a: Math.round(Number(start) * 1000),
    d: Math.round(Number(duration) * 1000),
  });

  function issue({ walletId, source, jobId, start, duration } = {}) {
    if (!walletId || !source || !jobId) throw new Error('Capability requires wallet, source and job.');
    const { a, d } = normWindow(start, duration);
    if (!Number.isFinite(a) || !Number.isFinite(d) || a < 0 || d <= 0) throw new Error('Capability window is invalid.');
    const payload = Buffer.from(JSON.stringify({
      w: String(walletId), s: String(source), j: String(jobId), a, d, exp: now() + ttlMs,
    })).toString('base64url');
    const sig = createHmac('sha256', getSecret()).update(payload).digest('base64url').slice(0, 24);
    return `GC1.${payload}.${sig}`;
  }

  // Returns the bound claims when the token is authentic, unexpired, and
  // matches the requested wallet/source/window exactly; otherwise null.
  function verify(token, { walletId, source, start, duration } = {}) {
    try {
      const parts = String(token || '').trim().split('.');
      if (parts.length !== 3 || parts[0] !== 'GC1') return null;
      const [, payload, sig] = parts;
      const expected = createHmac('sha256', getSecret()).update(payload).digest('base64url').slice(0, 24);
      const a = Buffer.from(sig); const b = Buffer.from(expected);
      if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
      const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      if (!data?.w || !data?.s || !data?.j || !Number.isFinite(Number(data.exp))) return null;
      if (now() > Number(data.exp)) return null;
      const { a: wa, d: wd } = normWindow(start, duration);
      if (data.w !== String(walletId) || data.s !== String(source)) return null;
      if (Number(data.a) !== wa || Number(data.d) !== wd) return null;
      return { walletId: data.w, source: data.s, jobId: data.j, startMs: Number(data.a), durationMs: Number(data.d), exp: Number(data.exp) };
    } catch { return null; }
  }

  return { issue, verify };
}
