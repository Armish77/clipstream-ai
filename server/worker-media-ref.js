/**
 * Co-located Freestyle worker internal media reference & direct-download tokens.
 *
 * 1. Internal media refs (`signWorkerMediaRef` / `verifyWorkerMediaRef`):
 *    Allows acquisition-service and render-service on the same Freestyle VM to
 *    share segments via a private local directory without bouncing 100s of MB
 *    through Render's 5 GB/mo outbound pipe. Tokens are job-scoped, owner-bound,
 *    short-lived (default 15 min), replay-protected, and HMAC-SHA256 signed.
 *
 * 2. Direct export download tokens (`signDirectDownload` / `verifyDirectDownload`):
 *    Allows render-service to serve a finished MP4 directly to an authorized
 *    browser via `GET /dl/:token` without routing the file back through Render.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import path from 'node:path';

export function createReplayGuard({ maxEntries = 10_000, now = Date.now } = {}) {
  const seen = new Map();
  return {
    consume(jti, expiresAt) {
      const t = now();
      for (const [k, exp] of seen) {
        if (exp <= t) seen.delete(k);
      }
      if (!jti || seen.has(jti)) return false;
      if (seen.size >= maxEntries) {
        const oldest = seen.keys().next().value;
        if (oldest) seen.delete(oldest);
      }
      seen.set(jti, expiresAt);
      return true;
    },
    size: () => seen.size,
  };
}

function signPayload(payload, secret) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${sig}`;
}

function verifyPayload(token, secret, now = Date.now) {
  if (!secret || secret.length < 16 || typeof token !== 'string') return null;
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expectedSig = createHmac('sha256', secret).update(body).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  let payload;
  try { payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); }
  catch { return null; }
  if (!payload || typeof payload.exp !== 'number' || payload.exp <= now()) return null;
  return payload;
}

export function signWorkerMediaRef({ secret, jobId, ownerId = 'anon', filePath, sha256, ttlMs = 15 * 60_000, now = Date.now }) {
  if (!secret || secret.length < 16) throw new Error('Worker media ref secret must be >= 16 chars.');
  if (!jobId || !filePath || !sha256) throw new Error('jobId, filePath, and sha256 are required.');
  return signPayload({
    k: 'ref',
    jti: randomBytes(12).toString('hex'),
    j: String(jobId),
    o: String(ownerId || 'anon'),
    p: path.basename(String(filePath)),
    h: String(sha256),
    exp: now() + Math.max(1000, Number(ttlMs) || 900_000),
  }, secret);
}

export function verifyWorkerMediaRef(token, { secret, sharedDir, expectedJobId = null, expectedOwnerId = null, replayGuard = null, now = Date.now }) {
  const payload = verifyPayload(token, secret, now);
  if (!payload || payload.k !== 'ref') return null;
  if (expectedJobId && payload.j !== String(expectedJobId)) return null;
  if (expectedOwnerId && payload.o !== String(expectedOwnerId)) return null;
  if (!/^[a-f0-9]{64}$/i.test(String(payload.h || ''))) return null;

  const base = path.basename(String(payload.p || ''));
  if (!base || base !== payload.p) return null;
  const resolved = path.resolve(sharedDir, base);
  if (!resolved.startsWith(path.resolve(sharedDir) + path.sep)) return null;
  if (replayGuard && !replayGuard.consume(payload.jti, payload.exp)) return null;

  return { jobId: payload.j, ownerId: payload.o, filePath: resolved, sha256: payload.h, expiresAt: payload.exp };
}

export function signDirectDownload({ secret, jobId, ownerId = 'anon', filename = 'clipvoro.mp4', ttlMs = 15 * 60_000, now = Date.now }) {
  if (!secret || secret.length < 16) throw new Error('Direct download secret must be >= 16 chars.');
  if (!jobId) throw new Error('jobId is required.');
  return signPayload({
    k: 'dl',
    j: String(jobId),
    o: String(ownerId || 'anon'),
    f: path.basename(String(filename || 'clipvoro.mp4')),
    exp: now() + Math.max(1000, Number(ttlMs) || 900_000),
  }, secret);
}

export function verifyDirectDownload(token, { secret, expectedOwnerId = null, now = Date.now } = {}) {
  const payload = verifyPayload(token, secret, now);
  if (!payload || payload.k !== 'dl' || !payload.j) return null;
  if (expectedOwnerId && payload.o !== String(expectedOwnerId)) return null;
  return { jobId: payload.j, ownerId: payload.o, filename: path.basename(String(payload.f || 'clipvoro.mp4')), expiresAt: payload.exp };
}
