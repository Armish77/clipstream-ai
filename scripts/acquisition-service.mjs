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
 *   GET  /healthz   -> toolchain, egress identity, readiness
 *   POST /acquire   -> { url, maxBytes? } -> video/mp4 stream
 *                      headers: x-source-title, x-source-format, x-source-bytes
 *                      errors:  JSON { error, code } with a matching status
 *
 * Auth: set ACQUISITION_SERVICE_TOKEN and send `Authorization: Bearer <token>`.
 * Without the variable the service refuses to start unless
 * ACQUISITION_ALLOW_ANONYMOUS=1, because an open downloader is an open proxy
 * for anyone who finds the URL.
 *
 * Run:  PORT=8080 ACQUISITION_SERVICE_TOKEN=... node scripts/acquisition-service.mjs
 */

import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { pipeline } from 'node:stream/promises';

import {
  ERROR_CODES,
  MediaValidator,
  SourceValidator,
  YtdlpProvider,
} from '../server/acquisition.js';
import { qualityFormatSelector } from '../server/acquisition.js';

const PORT = Number(process.env.PORT || 8080);
const TOKEN = process.env.ACQUISITION_SERVICE_TOKEN || '';
const ALLOW_ANONYMOUS = process.env.ACQUISITION_ALLOW_ANONYMOUS === '1';
const MAX_BYTES = Number(process.env.ACQUISITION_MAX_FILE_BYTES || 500 * 1024 * 1024);
const FORMAT = process.env.ACQUISITION_FORMAT
  || 'bv*[height<=720][vcodec^=avc1]+ba[ext=m4a]/bv*[height<=720][ext=mp4]+ba[ext=m4a]/b[ext=mp4]/bv*+ba/b';

if (!TOKEN && !ALLOW_ANONYMOUS) {
  console.error('[acq-service] Refusing to run unauthenticated. Set ACQUISITION_SERVICE_TOKEN (or ACQUISITION_ALLOW_ANONYMOUS=1 for local tests).');
  process.exit(1);
}

const validator = new SourceValidator();
const provider = new YtdlpProvider({
  ytdlpPath: process.env.YTDLP_PATH || 'yt-dlp',
  timeoutMs: Number(process.env.ACQUISITION_TIMEOUT_MS || 300000) || 300000,
  formatSelector: FORMAT,
});
const mediaValidator = new MediaValidator({ requireAudio: false });
const baseDir = process.env.ACQUISITION_TMP_DIR || path.join(os.tmpdir(), 'viracut-acq-service');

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
      try {
        const payload = JSON.parse(body || '{}');
        const sourceUrl = String(payload.url || '').trim();
        const cap = Math.min(Number(payload.maxBytes) || MAX_BYTES, MAX_BYTES);
        await validator.validate(sourceUrl); // SSRF / DNS-rebinding gate
        await fs.mkdir(jobDir, { recursive: true });

        phase = 'download/mux';
        const formatSelector = qualityFormatSelector(payload.quality) || undefined;
        let result;
        try {
          result = await provider.acquire({ jobId, sourceUrl, jobDir, maxFileSizeBytes: cap, timeoutMs: payload.timeoutMs, signal: work.signal, formatSelector });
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
          result = await provider.acquire({ jobId, sourceUrl, jobDir: retryDir, maxFileSizeBytes: cap, timeoutMs: remaining - 15_000, signal: work.signal, formatSelector });
        }
        phase = 'media probe';
        const media = await mediaValidator.validate(result.filePath);
        if (media.sizeBytes > cap) {
          await fs.rm(jobDir, { recursive: true, force: true });
          return json(res, 413, { error: `Source larger than ${cap} bytes`, code: ERROR_CODES.QUOTA_EXHAUSTED });
        }

        const stat = await fs.stat(result.filePath);
        const readyAt = Date.now();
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
        await fs.rm(jobDir, { recursive: true, force: true }).catch(() => {});
      }
    });
    return;
  }

  json(res, 404, { error: 'Not found' });
});

const STARTED_AT = new Date().toISOString();
server.listen(PORT, '0.0.0.0', () => {
  console.log(`[acq-service] listening on 0.0.0.0:${PORT} (auth: ${TOKEN ? 'bearer token' : 'ANONYMOUS'})`);
});
