#!/usr/bin/env node
/**
 * ViraCut remote acquisition microservice.
 *
 * A dependency-free HTTP service that does exactly one job: take a source
 * URL, fetch the media with yt-dlp on *this* host's egress, and stream the
 * MP4 back to the caller. It exists so ViraCut can run on a host whose IP
 * YouTube does not accept while the download happens on a host whose IP it
 * does - the one architectural fact that decides whether automatic URL
 * acquisition can work for free (see docs/CLOUD_ARCHITECTURE.md).
 *
 * Endpoints
 *   GET  /healthz   -> toolchain, egress identity, readiness, budget ledger
 *   POST /acquire   -> { url, maxBytes? } -> video/mp4 stream
 *                      headers: x-source-title, x-source-format, x-source-bytes
 *                      errors:  JSON { error, code } with a matching status
 *
 * Auth: set ACQUISITION_SERVICE_TOKEN and send `Authorization: Bearer <token>`.
 * Without the variable the service refuses to start unless
 * ACQUISITION_ALLOW_ANONYMOUS=1, because an open downloader is an open proxy
 * for anyone who finds the URL.
 *
 * Monthly budget (infra mission P3): every job first RESERVES its worst
 * case (the per-job byte cap) in a persistent ledger
 * (server/usage-ledger.js) and settles with measured bytes when it ends.
 * The provider (Freestyle) meters transfer in BOTH directions across its
 * datacenter boundary, so a delivered file of S bytes settles as 2*S:
 * S in from the platform, S out to the caller. A failed job settles the
 * bytes actually found in its work directory (ingress that crossed
 * before the failure); a job refused before any download releases its
 * reservation in full. When the period cap cannot cover a reservation
 * the job is refused with 503 ACQUISITION_BUDGET_EXHAUSTED before a
 * single byte is downloaded.
 *   ACQUISITION_CAP_BYTES      period cap (default 15 GB; env may lower
 *                              it, never raise it above 15 GB)
 *   ACQUISITION_PERIOD_START   period anchor date (default: the stored
 *                              ledger anchor, else first-boot date)
 *   ACQUISITION_PERIOD_DAYS    period length in days (default 30 — a
 *                              conservative self-imposed window, NOT a
 *                              claim about the provider's renewal day)
 *   ACQUISITION_LEDGER_PATH    ledger file (default
 *                              /var/lib/viracut-acquisition/ledger.json,
 *                              falling back to the work dir if that path
 *                              is not writable)
 *
 * Run:  PORT=8080 ACQUISITION_SERVICE_TOKEN=... node scripts/acquisition-service.mjs
 */

import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, timingSafeEqual, createHash } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { createReadStream } from 'node:fs';
import { startEgressGuard } from '../server/egress-guard.js';

import {
  ERROR_CODES,
  MediaValidator,
  SourceValidator,
  YtdlpProvider,
} from '../server/acquisition.js';
import { qualityFormatSelector } from '../server/acquisition.js';
import { createUsageLedger, clampCapBytes } from '../server/usage-ledger.js';
import { signWorkerMediaRef } from '../server/worker-media-ref.js';

const PORT = Number(process.env.PORT || 8080);
const TOKEN = process.env.ACQUISITION_SERVICE_TOKEN || '';
const ALLOW_ANONYMOUS = process.env.ACQUISITION_ALLOW_ANONYMOUS === '1';
const MAX_BYTES = Number(process.env.ACQUISITION_MAX_FILE_BYTES || 500 * 1024 * 1024);
const FORMAT = process.env.ACQUISITION_FORMAT
  || 'bv*[height<=720][vcodec^=avc1]+ba[ext=m4a]/bv*[height<=720][ext=mp4]+ba[ext=m4a]/b[ext=mp4]/bv*+ba/b';

// Owner-approved December upper limit for acquisition transfer (P3): the
// env may set a lower cap, never a higher one.
const ACQUISITION_CAP_MAX_BYTES = 15_000_000_000;
const acqCap = clampCapBytes(process.env.ACQUISITION_CAP_BYTES, ACQUISITION_CAP_MAX_BYTES, ACQUISITION_CAP_MAX_BYTES);
if (acqCap.clamped) {
  console.warn(`[acq-service] ACQUISITION_CAP_BYTES exceeds the approved ${ACQUISITION_CAP_MAX_BYTES}-byte maximum; clamped.`);
}
const ACQUISITION_CAP_BYTES = acqCap.value;

if (!TOKEN && !ALLOW_ANONYMOUS) {
  console.error('[acq-service] Refusing to run unauthenticated. Set ACQUISITION_SERVICE_TOKEN (or ACQUISITION_ALLOW_ANONYMOUS=1 for local tests).');
  process.exit(1);
}

const validator = new SourceValidator();
const workerEgress = await startEgressGuard();
if (workerEgress?.url) process.env.YTDLP_PROXY_URL = workerEgress.url;
if (workerEgress?.unavailable) process.env.VIRACUT_EGRESS_BLOCKED = '1';
const provider = new YtdlpProvider({
  ytdlpPath: process.env.YTDLP_PATH || 'yt-dlp',
  timeoutMs: Number(process.env.ACQUISITION_TIMEOUT_MS || 300000) || 300000,
  formatSelector: FORMAT,
});
const mediaValidator = new MediaValidator({ requireAudio: false });
const audioMediaValidator = new MediaValidator({ requireVideo: false, requireAudio: true });
const baseDir = process.env.ACQUISITION_TMP_DIR || path.join(os.tmpdir(), 'viracut-acq-service');
const SHARED_DIR = process.env.WORKER_SHARED_DIR || '';
const MEDIA_REF_SECRET = process.env.WORKER_MEDIA_REF_SECRET || '';
const SHARED_MAX_BYTES = Number(process.env.WORKER_SHARED_MAX_BYTES || 1_000_000_000);
const SHARED_TTL_MS = Number(process.env.WORKER_SHARED_TTL_MS || 15 * 60_000);

async function enforceSharedQuota() {
  if (!SHARED_DIR) return;
  try {
    await fs.mkdir(SHARED_DIR, { recursive: true });
    const entries = await fs.readdir(SHARED_DIR, { withFileTypes: true });
    const now = Date.now();
    const stats = [];
    for (const e of entries) {
      if (!e.isFile()) continue;
      const p = path.join(SHARED_DIR, e.name);
      try {
        const st = await fs.stat(p);
        if (now - st.mtimeMs > SHARED_TTL_MS) { await fs.rm(p, { force: true }); continue; }
        stats.push({ p, size: st.size, mtimeMs: st.mtimeMs });
      } catch {}
    }
    let total = stats.reduce((s, x) => s + x.size, 0);
    if (total > SHARED_MAX_BYTES) {
      stats.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const item of stats) {
        if (total <= SHARED_MAX_BYTES) break;
        await fs.rm(item.p, { force: true }).catch(() => {});
        total -= item.size;
      }
    }
  } catch {}
}

// Persistent monthly budget ledger. The production path mirrors the
// render worker's /var/lib home; if it is not writable (local dev), fall
// back to a file beside the work directory and say so loudly — a worker
// without a persistent ledger would silently lose its budget on restart.
function openLedger() {
  const configured = process.env.ACQUISITION_LEDGER_PATH || '/var/lib/viracut-acquisition/ledger.json';
  const options = {
    capBytes: ACQUISITION_CAP_BYTES,
    periodStart: process.env.ACQUISITION_PERIOD_START || undefined,
    periodDays: Number(process.env.ACQUISITION_PERIOD_DAYS || 30) || 30,
  };
  try {
    return { ledger: createUsageLedger({ ...options, file: configured }), ledgerPath: configured };
  } catch (err) {
    const fallback = path.join(baseDir, 'acquisition-ledger.json');
    console.warn(`[acq-service] ledger at ${configured} unavailable (${err.message}); falling back to ${fallback}`);
    return { ledger: createUsageLedger({ ...options, file: fallback }), ledgerPath: fallback };
  }
}
const { ledger, ledgerPath } = openLedger();

async function dirBytes(dir) {
  let total = 0;
  let entries;
  try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return 0; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) total += await dirBytes(p);
    else { try { total += (await fs.stat(p)).size; } catch { /* vanished mid-count */ } }
  }
  return total;
}

function authorized(req) {
  if (!TOKEN) return true;
  const header = String(req.headers.authorization || '');
  const given = header.startsWith('Bearer ') ? header.slice(7) : '';
  const a = Buffer.from(given);
  const b = Buffer.from(TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

async function egressIdentity() {
  try {
    const r = await fetch('https://ipinfo.io/json', { signal: AbortSignal.timeout(8000) });
    if (!r.ok) return null;
    const d = await r.json();
    return { ip: d.ip, org: d.org, country: d.country };
  } catch {
    return null;
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (url.pathname === '/healthz') return json(res, 200, {
    ok: true,
    service: 'viracut-acquisition',
    provider: provider.name,
    formatSelector: FORMAT,
    maxBytes: MAX_BYTES,
    caps: { monthlyBytes: ACQUISITION_CAP_BYTES },
    ledger: ledger.status(),
    ledgerPath,
    startedAt: STARTED_AT,
  });

  if (url.pathname === '/identity') {
    return json(res, 200, { egress: await egressIdentity() });
  }

  if (url.pathname === '/acquire' && req.method === 'POST') {
    if (!authorized(req)) return json(res, 401, { error: 'Unauthorized', code: 'UNAUTHORIZED' });

    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 64 * 1024) req.destroy(); });
    req.on('end', async () => {
      const jobId = `acq_${randomUUID()}`;
      const jobDir = path.join(baseDir, jobId);
      const startedAt = Date.now();
      const work = new AbortController();
      res.once('close', () => { if (!res.writableFinished) work.abort(); });
      let phase = 'source validation';
      let reserved = false;
      let probedBytes = 0;
      let deliveredBytes = 0;
      try {
        const payload = JSON.parse(body || '{}');
        const sourceUrl = String(payload.url || '').trim();
        const cap = Math.min(Number(payload.maxBytes) || MAX_BYTES, MAX_BYTES);
        // Budget gate BEFORE any byte is downloaded: reserve the job's
        // worst case (its byte cap) for the current configured period.
        try {
          ledger.reserve(jobId, cap);
          reserved = true;
        } catch (err) {
          if (err?.code === 'BUDGET_EXHAUSTED') {
            return json(res, 503, {
              error: 'The monthly source-download budget is used up, so new video imports are paused until the next budget period. Your existing clips, exports and the site itself are unaffected.',
              code: 'ACQUISITION_BUDGET_EXHAUSTED',
            });
          }
          throw err;
        }
        await validator.validate(sourceUrl); // SSRF / DNS-rebinding gate
        await fs.mkdir(jobDir, { recursive: true });

        phase = 'download/mux';
        const formatSelector = qualityFormatSelector(payload.quality) || undefined;
        const section = payload.section && Number.isFinite(payload.section.startSec) && Number.isFinite(payload.section.endSec)
          ? { startSec: Number(payload.section.startSec), endSec: Number(payload.section.endSec) }
          : undefined;
        let result;
        try {
          result = await provider.acquire({ jobId, sourceUrl, jobDir, maxFileSizeBytes: cap, timeoutMs: payload.timeoutMs, signal: work.signal, formatSelector, section });
        } catch (firstErr) {
          // One fresh attempt on a TIMEOUT only: mirror/redirect targets
          // vary per attempt, and a stalled node otherwise burns the
          // whole deadline (observed: 315s timeout, then 8s success on
          // the identical file). Refusals (BOTWALL/SSRF/QUOTA) are final
          // and never retried. The retry gets whatever deadline remains,
          // minus a safety margin, and a clean sub-directory.
          // Code only, never the message: an execFile error message echoes
          // the command line, which contains the literal "--socket-timeout",
          // so a message scan would call every failure a timeout.
          const isTimeout = firstErr && firstErr.code === 'TIMEOUT';
          const remaining = (Number(payload.timeoutMs) || 0) - (Date.now() - startedAt);
          if (!isTimeout || work.signal.aborted || remaining < 60_000) throw firstErr;
          console.warn(`[acq-service] ${jobId} first attempt timed out; retrying once with ${Math.round(remaining / 1000)}s left`);
          const retryDir = path.join(jobDir, 'retry');
          await fs.mkdir(retryDir, { recursive: true });
          result = await provider.acquire({ jobId, sourceUrl, jobDir: retryDir, maxFileSizeBytes: cap, timeoutMs: remaining - 15_000, signal: work.signal, formatSelector, section });
        }
        phase = 'media probe';
        const activeValidator = payload.quality === 'audio' ? audioMediaValidator : mediaValidator;
        const media = await activeValidator.validate(result.filePath);
        if (media.sizeBytes > cap) {
          await fs.rm(jobDir, { recursive: true, force: true });
          return json(res, 413, { error: `Source larger than ${cap} bytes`, code: ERROR_CODES.QUOTA_EXHAUSTED });
        }

        const stat = await fs.stat(result.filePath);
        probedBytes = stat.size;
        const readyAt = Date.now();
        if (payload.returnMediaRef) {
          if (process.env.WORKER_MEDIA_REFS_ENABLED !== '1' || !SHARED_DIR || MEDIA_REF_SECRET.length < 32) {
            return json(res, 409, { error: 'Co-located media handoff is unavailable.' });
          }
          if (!payload.ownerId || !payload.refJobId) return json(res, 400, { error: 'Owner and job binding are required.' });
          await enforceSharedQuota();
          const ext = path.extname(result.filePath) || '.mp4';
          const sharedName = `${jobId}${ext}`;
          const sharedPath = path.join(SHARED_DIR, sharedName);
          await fs.copyFile(result.filePath, sharedPath);
          const digest = createHash('sha256');
          for await (const block of createReadStream(sharedPath)) digest.update(block);
          const sha256 = digest.digest('hex');
          const refJobId = String(payload.refJobId || jobId);
          const mediaRef = signWorkerMediaRef({
            secret: MEDIA_REF_SECRET,
            jobId: refJobId,
            ownerId: String(payload.ownerId || 'anon'),
            filePath: sharedPath,
            sha256,
            ttlMs: SHARED_TTL_MS,
          });
          // Co-located handoff: only 1xS crossed Freestyle ingress (0 egress to Render).
          deliveredBytes = stat.size;
          return json(res, 200, {
            mediaRef,
            refJobId,
            sha256,
            bytes: stat.size,
            durationSec: media.durationSec,
            title: result.title || '',
            expiresAt: Date.now() + SHARED_TTL_MS,
          });
        }
        phase = 'transfer';
        res.writeHead(200, {
          'Content-Type': 'video/mp4',
          'Content-Length': stat.size,
          'x-source-title': encodeURIComponent(result.title || ''),
          'x-source-format': String(result.diagnostics?.formatId || ''),
          'x-source-bytes': String(stat.size),
          'x-source-duration': String(media.durationSec),
        });
        const stream = (await import('node:fs')).createReadStream(result.filePath);
        await pipeline(stream, res);
        // Provider transfer basis: the file crossed the datacenter
        // boundary twice — in from the platform, out to the caller.
        deliveredBytes = 2 * stat.size;
        console.log(`[acq-service] ${jobId} bytes=${stat.size} downloadMuxMs=${result.diagnostics.elapsedMs} readyMs=${readyAt - startedAt} transferMs=${Date.now() - readyAt}`);
      } catch (err) {
        const code = err?.code && Object.values(ERROR_CODES).includes(err.code) ? err.code : ERROR_CODES.UNSUPPORTED;
        const status = code === ERROR_CODES.SSRF_BLOCKED || code === ERROR_CODES.INVALID_URL ? 400
          : code === ERROR_CODES.BOTWALL ? 429
            : code === ERROR_CODES.QUOTA_EXHAUSTED ? 413
              : code === ERROR_CODES.TIMEOUT ? 504 : 502;
        console.warn(`[acq-service] ${jobId} phase=${phase} elapsedMs=${Date.now() - startedAt} code=${code}`);
        if (!res.destroyed && !res.headersSent) {
          const error = code === ERROR_CODES.TIMEOUT ? 'Worker download or mux exceeded its time budget.' : String(err.message || 'acquisition failed').slice(0, 500);
          json(res, status, { error, code });
        }
      } finally {
        if (reserved) {
          try {
            if (deliveredBytes > 0) ledger.settle(jobId, deliveredBytes);
            else if (probedBytes > 0) ledger.settle(jobId, 2 * probedBytes);
            else {
              // Failed before/while downloading: settle whatever partial
              // ingress is on disk; if nothing crossed, release in full.
              const partial = await dirBytes(jobDir);
              if (partial > 0) ledger.settle(jobId, partial);
              else ledger.release(jobId);
            }
          } catch { /* accounting must never break cleanup */ }
        }
        await fs.rm(jobDir, { recursive: true, force: true }).catch(() => {});
      }
    });
    return;
  }

  json(res, 404, { error: 'Not found' });
});

const STARTED_AT = new Date().toISOString();
server.listen(PORT, '0.0.0.0', () => {
  const s = ledger.status();
  console.log(`[acq-service] listening on 0.0.0.0:${PORT} (auth: ${TOKEN ? 'bearer token' : 'ANONYMOUS'}, budget: ${s.usedBytes}/${s.capBytes} bytes in period ${s.periodId}, ledger ${ledgerPath})`);
});
