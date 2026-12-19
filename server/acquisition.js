import { childEgressEnv, resolveProxyUrl } from './egress-guard.js';
import { execFile as execFileCb } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import dns from 'node:dns/promises';
import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { periodWindow } from './usage-ledger.js';

const execFile = promisify(execFileCb);

export const ERROR_CODES = Object.freeze({
  OK: 'OK',
  INVALID_URL: 'INVALID_URL',
  SSRF_BLOCKED: 'SSRF_BLOCKED',
  BOTWALL: 'BOTWALL',
  PROXY_ERROR: 'PROXY_ERROR',
  UNSUPPORTED: 'UNSUPPORTED',
  QUOTA_EXHAUSTED: 'QUOTA_EXHAUSTED',
  TIMEOUT: 'TIMEOUT',
  FFPROBE_FAILED: 'FFPROBE_FAILED',
  PROVIDER_UNAVAILABLE: 'PROVIDER_UNAVAILABLE',
});

// ── Source quality selection ─────────────────────────────────────────
// User-facing source quality for VOD/podcast acquisition. 'auto' keeps
// the provider's configured selector (today: AVC1-first, <=720p). A
// fixed tier caps the requested height — yt-dlp never upscales, so a
// source below the tier simply returns its best available format, and
// the existing max-filesize budget still rejects oversized downloads.
export const SOURCE_QUALITIES = Object.freeze(['auto', 'audio', '360', '480', '720', '1080']);

export function qualityFormatSelector(quality) {
  const q = String(quality || 'auto').toLowerCase();
  if (!SOURCE_QUALITIES.includes(q) || q === 'auto') return null;
  if (q === 'audio') {
    // Audio-first acquisition: fetch audio-only stream (M4A/Opus) for ASR + highlight
    // discovery (~9-28 MB for 10-30 min vs 117-351 MB full 720p video).
    return 'ba[ext=m4a]/ba/b[height<=360]';
  }
  const h = Number(q);
  return `bv*[height<=${h}][vcodec^=avc1]+ba[ext=m4a]/bv*[height<=${h}][ext=mp4]+ba[ext=m4a]/b[ext=mp4]/bv*+ba/b`;
}

export class AcquisitionError extends Error {
  constructor(code, message, options = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = 'AcquisitionError';
    this.code = code || ERROR_CODES.UNSUPPORTED;
    this.retryable = Boolean(options.retryable);
    this.diagnostics = options.diagnostics || null;
  }
}

/**
 * Parse an IPv4 address string into a 32-bit unsigned integer.
 * Returns null if not a valid IPv4 address.
 */
function ipv4ToInt(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let result = 0;
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const num = Number(part);
    if (num < 0 || num > 255) return null;
    result = (result * 256) + num;
  }
  return result >>> 0;
}

function isBlockedIPv4(ip) {
  const int = ipv4ToInt(ip);
  if (int === null) return false;

  const first = (int >>> 24) & 0xff;
  const second = (int >>> 16) & 0xff;
  const third = (int >>> 8) & 0xff;

  // 0.0.0.0/8 (this network / unspecified)
  if (first === 0) return true;
  // 10.0.0.0/8 (private)
  if (first === 10) return true;
  // 127.0.0.0/8 (loopback)
  if (first === 127) return true;
  // 169.254.0.0/16 (link-local / cloud metadata)
  if (first === 169 && second === 254) return true;
  // 172.16.0.0/12 (private)
  if (first === 172 && second >= 16 && second <= 31) return true;
  // 192.168.0.0/16 (private)
  if (first === 192 && second === 168) return true;
  // 100.64.0.0/10 (CGNAT shared address space)
  if (first === 100 && second >= 64 && second <= 127) return true;
  // 192.0.0.0/24 (IETF special-purpose registry)
  if (first === 192 && second === 0 && third === 0) return true;

  return false;
}

/**
 * Expand an IPv6 address into 8 16-bit hextets.
 * Handles IPv4-mapped IPv6 like ::ffff:127.0.0.1.
 */
function parseIPv6Hextets(ip) {
  let clean = ip.toLowerCase();
  const zoneIdx = clean.indexOf('%');
  if (zoneIdx !== -1) {
    clean = clean.slice(0, zoneIdx);
  }

  // Handle embedded IPv4 suffix (e.g., ::ffff:127.0.0.1)
  const lastColon = clean.lastIndexOf(':');
  if (lastColon !== -1 && clean.slice(lastColon + 1).includes('.')) {
    const ipv4Part = clean.slice(lastColon + 1);
    const v4Int = ipv4ToInt(ipv4Part);
    if (v4Int === null) return null;
    const hi = ((v4Int >>> 16) & 0xffff).toString(16);
    const lo = (v4Int & 0xffff).toString(16);
    clean = `${clean.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = clean.split('::');
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];

  if (halves.length === 1 && left.length !== 8) return null;
  if (halves.length === 2 && left.length + right.length >= 8) return null;

  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  const full = [...left, ...Array(missing).fill('0'), ...right];
  if (full.length !== 8) return null;

  const hextets = [];
  for (const hex of full) {
    if (!/^[0-9a-f]{1,4}$/.test(hex)) return null;
    hextets.push(parseInt(hex, 16));
  }
  return hextets;
}

function isBlockedIPv6(ip) {
  const hextets = parseIPv6Hextets(ip);
  if (!hextets) return false;

  const isAllZeroPrefix = hextets.slice(0, 7).every((h) => h === 0);
  // :: (unspecified) and ::1 (loopback)
  if (isAllZeroPrefix && (hextets[7] === 0 || hextets[7] === 1)) {
    return true;
  }

  // IPv4-mapped IPv6 ::ffff:0:0/96 or IPv4-compatible ::0:0/96
  const isV4Mapped =
    hextets.slice(0, 5).every((h) => h === 0) &&
    (hextets[5] === 0xffff || hextets[5] === 0x0000);
  if (isV4Mapped) {
    const v4 = [
      (hextets[6] >>> 8) & 0xff,
      hextets[6] & 0xff,
      (hextets[7] >>> 8) & 0xff,
      hextets[7] & 0xff,
    ].join('.');
    if (isBlockedIPv4(v4)) return true;
  }

  const firstWord = hextets[0];
  // fc00::/7 (Unique Local Addresses: fc00:: - fdff::)
  if ((firstWord & 0xfe00) === 0xfc00) return true;
  // fe80::/10 (Link-Local: fe80:: - febf::)
  if ((firstWord & 0xffc0) === 0xfe80) return true;

  return false;
}

function isBlockedIp(ip) {
  const version = net.isIP(ip);
  if (version === 4) return isBlockedIPv4(ip);
  if (version === 6) return isBlockedIPv6(ip);
  return false;
}

export class SourceValidator {
  constructor(options = {}) {
    this.lookup = options.lookup || ((hostname) => dns.lookup(hostname, { all: true }));
    this.allowedProtocols = new Set(options.allowedProtocols || ['http:', 'https:']);
  }

  async validate(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
      throw new AcquisitionError(ERROR_CODES.INVALID_URL, 'URL must be a non-empty string');
    }

    let parsed;
    try {
      parsed = new URL(rawUrl.trim());
    } catch (err) {
      throw new AcquisitionError(ERROR_CODES.INVALID_URL, `Malformed URL: ${rawUrl}`, { cause: err });
    }

    if (parsed.username || parsed.password) throw new AcquisitionError(ERROR_CODES.INVALID_URL, 'URLs with credentials are not supported.');
    if (!this.allowedProtocols.has(parsed.protocol)) {
      throw new AcquisitionError(
        ERROR_CODES.INVALID_URL,
        `Unsupported URL protocol "${parsed.protocol}"; only http: and https: are allowed`,
      );
    }

    const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (!hostname) {
      throw new AcquisitionError(ERROR_CODES.INVALID_URL, 'URL must include a hostname');
    }

    if (
      hostname === 'localhost' ||
      hostname.endsWith('.localhost') ||
      hostname === 'localhost.localdomain'
    ) {
      throw new AcquisitionError(
        ERROR_CODES.SSRF_BLOCKED,
        `Blocked SSRF target hostname: ${hostname}`,
      );
    }

    if (net.isIP(hostname)) {
      if (isBlockedIp(hostname)) {
        throw new AcquisitionError(
          ERROR_CODES.SSRF_BLOCKED,
          `Blocked SSRF target IP address: ${hostname}`,
        );
      }
      return {
        valid: true,
        url: parsed.toString(),
        parsedUrl: parsed,
        hostname,
        resolvedAddresses: [hostname],
      };
    }

    let records;
    try {
      records = await this.lookup(hostname);
    } catch (err) {
      throw new AcquisitionError(
        ERROR_CODES.INVALID_URL,
        `DNS lookup failed for hostname "${hostname}": ${err.message}`,
        { cause: err },
      );
    }

    const addresses = Array.isArray(records)
      ? records.map((r) => (typeof r === 'string' ? r : r.address)).filter(Boolean)
      : records?.address
        ? [records.address]
        : [];

    if (addresses.length === 0) {
      throw new AcquisitionError(
        ERROR_CODES.INVALID_URL,
        `No DNS records resolved for hostname "${hostname}"`,
      );
    }

    for (const addr of addresses) {
      if (isBlockedIp(addr)) {
        throw new AcquisitionError(
          ERROR_CODES.SSRF_BLOCKED,
          `DNS rebinding/SSRF blocked: "${hostname}" resolved to private/loopback IP ${addr}`,
        );
      }
    }

    return {
      valid: true,
      url: parsed.toString(),
      parsedUrl: parsed,
      hostname,
      resolvedAddresses: addresses,
    };
  }
}

export class ErrorClassifier {
  static classify(input, context = {}) {
    if (!input) {
      return { code: ERROR_CODES.OK, retryable: false, message: 'OK' };
    }

    if (input instanceof AcquisitionError) {
      return {
        code: input.code,
        retryable: input.retryable,
        message: input.message,
      };
    }

    const rawMessage =
      typeof input === 'string'
        ? input
        : [input.message, input.stderr, input.stdout].filter(Boolean).join('\n');
    const msg = rawMessage || 'Unknown error';
    const lower = msg.toLowerCase();
    const errCode = typeof input === 'object' ? input.code : undefined;
    const statusCode = context.statusCode ?? (typeof input === 'object' ? input.statusCode : undefined);
    const viaProxy = Boolean(context.viaProxy || (typeof input === 'object' && input.viaProxy));

    if (errCode && Object.values(ERROR_CODES).includes(errCode)) {
      return {
        code: errCode,
        retryable: errCode === ERROR_CODES.TIMEOUT || errCode === ERROR_CODES.PROXY_ERROR,
        message: msg,
      };
    }

    // Access refusals are classified BEFORE timeouts: an execFile error
    // message echoes the full command line, which legitimately contains
    // the literal text "--socket-timeout" — a bot-wall refusal would
    // otherwise be misread as a (retryable) timeout.
    if (
      lower.includes('sign in to confirm') ||
      lower.includes("confirm you're not a bot") ||
      lower.includes('confirm you’re not a bot') ||
      lower.includes('bot detection') ||
      lower.includes('captcha') ||
      lower.includes('po token') ||
      lower.includes('http error 401') || (!viaProxy && lower.includes('http error 403')) ||
      lower.includes('http error 429') ||
      lower.includes('too many requests') ||
      statusCode === 429
    ) {
      // Deliberately NOT retryable. A bot wall is the source telling us to stop;
      // retrying it is both useless and a way of leaning on someone else's
      // access controls. The caller surfaces this and stops.
      return { code: ERROR_CODES.BOTWALL, retryable: false, message: msg };
    }

    if (
      errCode === 'ETIMEDOUT' ||
      errCode === 'ABORT_ERR' ||
      (typeof input === 'object' && input.killed && input.signal === 'SIGTERM') ||
      (typeof input === 'object' && input.timedOut) ||
      lower.includes('timed out') ||
      lower.includes('timeout')
    ) {
      return { code: ERROR_CODES.TIMEOUT, retryable: true, message: msg };
    }

    if (
      lower.includes('ssrf') ||
      lower.includes('dns rebinding') ||
      lower.includes('blocked ssrf')
    ) {
      return { code: ERROR_CODES.SSRF_BLOCKED, retryable: false, message: msg };
    }

    if (
      lower.includes('malformed url') ||
      lower.includes('invalid url') ||
      lower.includes('unsupported url protocol')
    ) {
      return { code: ERROR_CODES.INVALID_URL, retryable: false, message: msg };
    }

    if (
      lower.includes('proxyerror') ||
      lower.includes('unable to connect to proxy') ||
      lower.includes('407 proxy authentication required') ||
      statusCode === 407 ||
      (viaProxy && (statusCode === 403 || lower.includes('http error 403') || lower.includes('403 forbidden'))) ||
      lower.includes('proxy') && (lower.includes('403') || lower.includes('502') || lower.includes('refused'))
    ) {
      return { code: ERROR_CODES.PROXY_ERROR, retryable: true, message: msg };
    }

    if (
      lower.includes('quota') ||
      lower.includes('concurrency') ||
      lower.includes('exceeds maximum duration') ||
      lower.includes('exceeds maximum file size') ||
      lower.includes('file is larger than max-filesize') ||
      errCode === 'ENOSPC'
    ) {
      return { code: ERROR_CODES.QUOTA_EXHAUSTED, retryable: false, message: msg };
    }

    if (
      lower.includes('ffprobe') ||
      lower.includes('moov atom not found') ||
      lower.includes('invalid data found when processing input')
    ) {
      return { code: ERROR_CODES.FFPROBE_FAILED, retryable: false, message: msg };
    }

    if (
      lower.includes('unsupported url') ||
      lower.includes('video unavailable') ||
      lower.includes('this video is unavailable') ||
      lower.includes('private video') ||
      lower.includes('removed by the uploader') ||
      lower.includes('no video formats found') ||
      lower.includes('http error 404') ||
      statusCode === 404
    ) {
      return { code: ERROR_CODES.UNSUPPORTED, retryable: false, message: msg };
    }

    return { code: ERROR_CODES.UNSUPPORTED, retryable: false, message: msg };
  }
}

export class ResourceBudgetManager {
  constructor(options = {}) {
    this.maxConcurrentJobs = options.maxConcurrentJobs ?? 1;
    this.maxDurationSec = options.maxDurationSec ?? 7200;
    this.maxFileSizeBytes = options.maxFileSizeBytes ?? 500 * 1024 * 1024;
    this.maxMonthlyBytes = options.maxMonthlyBytes ?? 10 * 1024 * 1024 * 1024;
    this.now = options.now || (() => Date.now());

    this.activeJobs = new Set();
    this.inFlight = new Map();
    this.monthlyBytesUsed = options.initialMonthlyBytes ?? 0;
    // Period discipline (infra mission P3): when a period anchor is
    // configured, the budget window is a fixed-length period anchored at
    // that date and NEVER rolls merely because the calendar month
    // changed. Without an anchor the legacy calendar-month key remains
    // for unconfigured library consumers; the app wiring always sets an
    // anchor (see server/index.js).
    this.periodStart = options.periodStart || null;
    this.periodDays = Math.max(1, Math.floor(Number(options.periodDays) || 30));
    this.currentMonthKey = this._getMonthKey();
  }

  setPeriodAnchor(periodStart, periodDays) {
    this.periodStart = periodStart || null;
    if (periodDays) this.periodDays = Math.max(1, Math.floor(Number(periodDays) || 30));
    const key = this._getMonthKey();
    if (key !== this.currentMonthKey) {
      this.currentMonthKey = key;
      this.monthlyBytesUsed = 0;
    }
  }

  _getMonthKey() {
    if (this.periodStart) {
      return periodWindow({ anchor: this.periodStart, days: this.periodDays, now: new Date(this.now()) }).id;
    }
    const d = new Date(this.now());
    const y = d.getUTCFullYear();
    const m = String(d.getUTCMonth() + 1).padStart(2, '0');
    return `${y}-${m}`;
  }

  _rollMonthIfNeeded() {
    const key = this._getMonthKey();
    if (key !== this.currentMonthKey) {
      this.currentMonthKey = key;
      this.monthlyBytesUsed = 0;
    }
  }

  acquireSlot(jobId) {
    this._rollMonthIfNeeded();
    if (this.activeJobs.size >= this.maxConcurrentJobs) {
      throw new AcquisitionError(
        ERROR_CODES.QUOTA_EXHAUSTED,
        `Concurrency limit reached (${this.activeJobs.size}/${this.maxConcurrentJobs} active jobs)`,
        { retryable: true },
      );
    }
    this.activeJobs.add(jobId);
  }

  releaseSlot(jobId) {
    this.activeJobs.delete(jobId);
  }

  checkMonthlyBudget(additionalBytes = 0) {
    this._rollMonthIfNeeded();
    if (this.monthlyBytesUsed + additionalBytes > this.maxMonthlyBytes || this.monthlyBytesUsed >= this.maxMonthlyBytes) {
      throw new AcquisitionError(
        ERROR_CODES.QUOTA_EXHAUSTED,
        `Monthly bandwidth quota exhausted (${this.monthlyBytesUsed}/${this.maxMonthlyBytes} bytes)`,
        { retryable: false },
      );
    }
  }

  recordUsage(bytes) {
    this._rollMonthIfNeeded();
    if (typeof bytes === 'number' && bytes > 0) {
      this.monthlyBytesUsed += bytes;
    }
  }

  validateDuration(durationSec) {
    if (typeof durationSec !== 'number' || !Number.isFinite(durationSec) || durationSec <= 0) {
      throw new AcquisitionError(
        ERROR_CODES.FFPROBE_FAILED,
        `Invalid media duration: ${durationSec}`,
      );
    }
    if (durationSec > this.maxDurationSec) {
      throw new AcquisitionError(
        ERROR_CODES.QUOTA_EXHAUSTED,
        `Video duration ${durationSec}s exceeds maximum duration ${this.maxDurationSec}s`,
      );
    }
  }

  validateFileSize(sizeBytes) {
    if (typeof sizeBytes !== 'number' || !Number.isFinite(sizeBytes) || sizeBytes <= 0) {
      throw new AcquisitionError(
        ERROR_CODES.FFPROBE_FAILED,
        `Invalid media file size: ${sizeBytes}`,
      );
    }
    if (sizeBytes > this.maxFileSizeBytes) {
      throw new AcquisitionError(
        ERROR_CODES.QUOTA_EXHAUSTED,
        `File size ${sizeBytes} bytes exceeds maximum ${this.maxFileSizeBytes} bytes`,
      );
    }
  }

  coalesce(key, factory) {
    if (this.inFlight.has(key)) {
      return this.inFlight.get(key);
    }
    const promise = Promise.resolve().then(factory).finally(() => {
      this.inFlight.delete(key);
    });
    this.inFlight.set(key, promise);
    return promise;
  }

  getStats() {
    this._rollMonthIfNeeded();
    return {
      activeJobs: this.activeJobs.size,
      maxConcurrentJobs: this.maxConcurrentJobs,
      inFlightCount: this.inFlight.size,
      monthlyBytesUsed: this.monthlyBytesUsed,
      maxMonthlyBytes: this.maxMonthlyBytes,
      maxDurationSec: this.maxDurationSec,
      maxFileSizeBytes: this.maxFileSizeBytes,
      currentMonthKey: this.currentMonthKey,
      periodStart: this.periodStart,
      periodDays: this.periodDays,
      periodAnchored: Boolean(this.periodStart),
    };
  }
}

export class TemporaryStorageManager {
  constructor(options = {}) {
    this.baseDir = options.baseDir || path.join(os.tmpdir(), 'clipstream-acquisition');
  }

  _sanitizeJobId(jobId) {
    const clean = String(jobId || '').replace(/[^a-zA-Z0-9._-]/g, '_');
    if (!clean || clean === '.' || clean === '..') {
      throw new Error(`Invalid jobId for temporary storage: ${jobId}`);
    }
    return clean;
  }

  getJobDir(jobId) {
    return path.join(this.baseDir, this._sanitizeJobId(jobId));
  }

  async createJobDir(jobId) {
    const dir = this.getJobDir(jobId);
    await fs.mkdir(dir, { recursive: true });
    return dir;
  }

  async cleanup(jobId) {
    const dir = this.getJobDir(jobId);
    await fs.rm(dir, { recursive: true, force: true });
  }

  async sweepExpired(maxAgeMs) {
    const swept = [];
    let entries;
    try {
      entries = await fs.readdir(this.baseDir, { withFileTypes: true });
    } catch (err) {
      if (err.code === 'ENOENT') return swept;
      throw err;
    }

    const cutoff = Date.now() - maxAgeMs;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const fullPath = path.join(this.baseDir, entry.name);
      try {
        const stat = await fs.stat(fullPath);
        if (stat.mtimeMs <= cutoff) {
          await fs.rm(fullPath, { recursive: true, force: true });
          swept.push(entry.name);
        }
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
    }
    return swept;
  }
}

export class MediaValidator {
  constructor(options = {}) {
    this.ffprobePath = options.ffprobePath || 'ffprobe';
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.requireVideo = options.requireVideo ?? true;
    this.requireAudio = options.requireAudio ?? true;
    this.execFileFn = options.execFile || execFile;
  }

  async validate(filePath) {
    let stat;
    try {
      stat = await fs.stat(filePath);
    } catch (err) {
      throw new AcquisitionError(
        ERROR_CODES.FFPROBE_FAILED,
        `Downloaded media file missing: ${filePath}`,
        { cause: err },
      );
    }

    if (!stat.isFile() || stat.size <= 0) {
      throw new AcquisitionError(
        ERROR_CODES.FFPROBE_FAILED,
        `Downloaded media file is empty: ${filePath}`,
      );
    }

    let stdout;
    try {
      const res = await this.execFileFn(
        this.ffprobePath,
        ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath],
        { timeout: this.timeoutMs, maxBuffer: 5 * 1024 * 1024, windowsHide: true },
      );
      stdout = res.stdout;
    } catch (err) {
      throw new AcquisitionError(
        ERROR_CODES.FFPROBE_FAILED,
        `ffprobe failed for ${filePath}: ${err.message}`,
        { cause: err },
      );
    }

    let probe;
    try {
      probe = JSON.parse(stdout);
    } catch (err) {
      throw new AcquisitionError(
        ERROR_CODES.FFPROBE_FAILED,
        `ffprobe returned invalid JSON for ${filePath}`,
        { cause: err },
      );
    }

    const streams = Array.isArray(probe?.streams) ? probe.streams : [];
    const videoStream = streams.find((s) => s.codec_type === 'video');
    const audioStream = streams.find((s) => s.codec_type === 'audio');

    if (this.requireVideo && !videoStream) {
      throw new AcquisitionError(
        ERROR_CODES.FFPROBE_FAILED,
        `ffprobe validation failed: no video stream found in ${filePath}`,
      );
    }

    if (this.requireAudio && !audioStream) {
      throw new AcquisitionError(
        ERROR_CODES.FFPROBE_FAILED,
        `ffprobe validation failed: no audio stream found in ${filePath}`,
      );
    }

    const rawDuration = probe?.format?.duration ?? videoStream?.duration ?? audioStream?.duration;
    const durationSec = Number(rawDuration);
    if (!Number.isFinite(durationSec) || durationSec <= 0) {
      throw new AcquisitionError(
        ERROR_CODES.FFPROBE_FAILED,
        `ffprobe validation failed: invalid duration (${rawDuration})`,
      );
    }

    return {
      durationSec,
      width: Number(videoStream?.width) || 0,
      height: Number(videoStream?.height) || 0,
      hasAudio: Boolean(audioStream),
      sizeBytes: stat.size,
      videoCodec: videoStream?.codec_name || null,
      audioCodec: audioStream?.codec_name || null,
      formatName: probe?.format?.format_name || null,
    };
  }
}

export class YtdlpProvider {
  constructor(options = {}) {
    this.name = 'ytdlp';
    this.ytdlpPath = options.ytdlpPath || 'yt-dlp';
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.poToken = options.poToken || process.env.YTDLP_PO_TOKEN || null;
    this.proxyUrl = options.proxyUrl || resolveProxyUrl();
    // Ask YouTube for H.264 (AVC1) video directly instead of its AV1/VP9
    // default. AV1 is often offered in an MP4 container with the highest
    // bitrate, so a plain `[ext=mp4]` selector silently picks it and
    // fetchRealVideoAndCaptions then has to re-encode the whole file to H.264
    // (8 Mbps x264) before the browser will preview it - slow, memory-heavy,
    // and lossy on a 512 MB Render instance. `vcodec^=avc1` keeps the source
    // already H.264, so the codec-normalisation pass is skipped. The later
    // alternatives keep working for sources that have no AVC1 stream.
    this.formatSelector =
      options.formatSelector ||
      'bv*[height<=720][vcodec^=avc1]+ba[ext=m4a]/bv*[height<=720][ext=mp4]+ba[ext=m4a]/b[ext=mp4]/bv*+ba/b';
    this.execFileFn = options.execFile || execFile;
  }

  supports() {
    return true;
  }

  buildArgs({ sourceUrl, outputTemplate, maxFileSizeBytes, poToken, proxyUrl, formatSelector, section }) {
    const args = [
      '--ignore-config',
      '--no-playlist',
      '--no-warnings',
      '--no-exec',
      '--restrict-filenames',
      '--merge-output-format',
      'mp4',
      // Fail fast on a dead/slow mirror node: yt-dlp's defaults (10
      // retries, long socket waits) can burn the whole job deadline on
      // one bad redirect target — observed as ~5-minute stalls followed
      // by a timeout, while a healthy node finishes in seconds. Three
      // retries with a 20s socket timeout surface the failure quickly,
      // and callers that retry (the acquisition worker) get a fresh
      // attempt inside the same deadline.
      '--socket-timeout',
      '20',
      '--retries',
      '3',
      '--fragment-retries',
      '3',
      '-f',
      formatSelector || this.formatSelector,
      '--print-json',
      '-o',
      outputTemplate,
    ];

    if (section && Number.isFinite(section.startSec) && Number.isFinite(section.endSec) && section.endSec > section.startSec) {
      const s = Math.max(0, Number(section.startSec)).toFixed(2);
      const e = Math.max(Number(s) + 1, Number(section.endSec)).toFixed(2);
      args.push('--download-sections', `*${s}-${e}`);
    }

    if (maxFileSizeBytes) {
      args.push('--max-filesize', String(maxFileSizeBytes));
    }

    const effectiveProxy = proxyUrl ?? this.proxyUrl;
    if (effectiveProxy) {
      args.push('--proxy', effectiveProxy);
    }

    const effectivePoToken = poToken ?? this.poToken;
    if (effectivePoToken) {
      args.push('--extractor-args', `youtube:po_token=web+${effectivePoToken}`);
    }

    args.push('--', sourceUrl);
    return args;
  }

  async acquire({ jobId, sourceUrl, jobDir, maxFileSizeBytes, poToken, proxyUrl, timeoutMs, signal, formatSelector, section }) {
    const outputTemplate = path.join(jobDir, 'source.%(ext)s');
    const args = this.buildArgs({
      sourceUrl,
      outputTemplate,
      maxFileSizeBytes,
      poToken,
      proxyUrl,
      formatSelector,
      section,
    });

    const effectiveProxy = Boolean(proxyUrl ?? this.proxyUrl);
    const startedAt = Date.now();
    let stdout = '';
    let stderr = '';

    try {
      const res = await this.execFileFn(this.ytdlpPath, args, {
        timeout: Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, this.timeoutMs) : this.timeoutMs,
        signal,
        env: childEgressEnv(),
        maxBuffer: 10 * 1024 * 1024,
        windowsHide: true,
      });
      stdout = res.stdout || '';
      stderr = res.stderr || '';
    } catch (err) {
      const classified = ErrorClassifier.classify(err, { viaProxy: effectiveProxy });
      throw new AcquisitionError(classified.code, classified.message, {
        retryable: classified.retryable,
        cause: err,
        diagnostics: {
          provider: this.name,
          elapsedMs: Date.now() - startedAt,
          stderr: err.stderr || stderr,
        },
      });
    }

    let metadata = {};
    const lines = stdout.trim().split(/\r?\n/).reverse();
    for (const line of lines) {
      if (!line.startsWith('{')) continue;
      try {
        metadata = JSON.parse(line);
        break;
      } catch {
        // continue searching previous lines
      }
    }

    const files = await fs.readdir(jobDir);
    const mp4File =
      files.find((f) => f === 'source.mp4') ||
      files.find((f) => f.endsWith('.mp4')) ||
      files.find((f) => !f.endsWith('.part') && !f.endsWith('.json'));

    if (!mp4File) {
      throw new AcquisitionError(
        ERROR_CODES.UNSUPPORTED,
        `yt-dlp completed but no output media file was found in ${jobDir}`,
        {
          diagnostics: {
            provider: this.name,
            elapsedMs: Date.now() - startedAt,
            stderr,
          },
        },
      );
    }

    return {
      jobId,
      filePath: path.join(jobDir, mp4File),
      title: metadata.title || null,
      diagnostics: {
        provider: this.name,
        elapsedMs: Date.now() - startedAt,
        extractor: metadata.extractor || null,
        formatId: metadata.format_id || null,
        viaProxy: effectiveProxy,
      },
    };
  }
}

/**
 * Downloads through a remote ViraCut acquisition service instead of running
 * yt-dlp here.
 *
 * Why this exists (2026-11-27): YouTube blocks some datacenter ASNs and
 * allows others, and a free host's egress ASN cannot be chosen. Splitting
 * "fetch the media" from "render the clips" lets the app run on the host
 * with the UI and the CPU it needs while the download happens on a host
 * whose egress YouTube accepts - without a paid proxy, a cookie rotation or
 * a laptop in the loop. `scripts/acquisition-service.mjs` is the matching
 * server side; this class is the client.
 *
 * The transfer is streamed straight to disk with a byte cap, so a misbehaving
 * or oversized remote response cannot exhaust local storage or memory.
 */
export class RemoteAcquisitionProvider {
  constructor(options = {}) {
    this.name = 'remote';
    this.baseUrl = String(options.baseUrl || process.env.ACQUISITION_REMOTE_URL || '').replace(/\/+$/, '');
    this.token = options.token || process.env.ACQUISITION_REMOTE_TOKEN || '';
    this.timeoutMs = options.timeoutMs ?? 300_000;
    this.maxFileSizeBytes = options.maxFileSizeBytes ?? 500 * 1024 * 1024;
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
  }

  supports() {
    return Boolean(this.baseUrl);
  }

  async acquire({ jobId, sourceUrl, jobDir, maxFileSizeBytes, quality }) {
    if (!this.baseUrl) {
      throw new AcquisitionError(ERROR_CODES.PROVIDER_UNAVAILABLE, 'No remote acquisition service configured');
    }
    const cap = Number(maxFileSizeBytes) || this.maxFileSizeBytes;
    const target = path.join(jobDir, 'source.mp4');
    const startedAt = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    let response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/acquire`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
        },
        // Leave room inside the existing deadline for wake, probe and response.
        body: JSON.stringify({ url: sourceUrl, maxBytes: cap, timeoutMs: this.timeoutMs - Math.min(30_000, Math.floor(this.timeoutMs / 4)), quality: SOURCE_QUALITIES.includes(String(quality || 'auto')) ? String(quality || 'auto') : 'auto' }),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      const aborted = controller.signal.aborted;
      throw new AcquisitionError(
        aborted ? ERROR_CODES.TIMEOUT : ERROR_CODES.PROXY_ERROR,
        aborted ? 'Remote worker timed out before returning media.' : `Remote acquisition request failed: ${err.message}`,
        { retryable: true, cause: err, diagnostics: { provider: this.name, phase: 'awaiting-headers', elapsedMs: Date.now() - startedAt } },
      );
    }

    if (!response.ok) {
      const detail = await response.text().catch(() => '').finally(() => clearTimeout(timer));
      // Worker budget exhaustion (infra mission P3): the acquisition
      // worker's period ledger refused the job before downloading. This
      // is a graceful product state, not a failure — surface it as a
      // non-retryable quota error with a message a user can act on.
      if (detail.includes('ACQUISITION_BUDGET_EXHAUSTED')) {
        throw new AcquisitionError(
          ERROR_CODES.QUOTA_EXHAUSTED,
          'The monthly source-download budget is used up, so new video imports are paused until the next budget period. Your existing clips and exports are unaffected.',
          { retryable: false, diagnostics: { provider: this.name, statusCode: response.status, workerCode: 'ACQUISITION_BUDGET_EXHAUSTED' } },
        );
      }
      const classified = response.status === 504
        ? { code: ERROR_CODES.TIMEOUT, retryable: true }
        : ErrorClassifier.classify(detail, { statusCode: response.status });
      throw new AcquisitionError(classified.code, `Remote acquisition failed (${response.status}): ${detail.slice(0, 400)}`, {
        retryable: classified.retryable,
        diagnostics: { provider: this.name, statusCode: response.status },
      });
    }

    let written = 0;
    const stream = createWriteStream(target);
    try {
      if (!response.body) throw new Error('Remote acquisition returned an empty body');
      for await (const chunk of response.body) {
        written += chunk.length;
        if (written > cap) {
          throw new AcquisitionError(
            ERROR_CODES.QUOTA_EXHAUSTED,
            `Remote acquisition exceeded the ${cap} byte limit`,
          );
        }
        if (!stream.write(chunk)) {
          await new Promise((resolve) => stream.once('drain', resolve));
        }
      }
      await new Promise((resolve, reject) => stream.end((err) => (err ? reject(err) : resolve())));
    } catch (err) {
      stream.destroy();
      await fs.rm(target, { force: true }).catch(() => {});
      if (err instanceof AcquisitionError) throw err;
      const timedOut = controller.signal.aborted;
      throw new AcquisitionError(timedOut ? ERROR_CODES.TIMEOUT : ERROR_CODES.PROXY_ERROR, timedOut
        ? 'Remote media transfer timed out.' : `Remote transfer aborted: ${err.message}`, {
        retryable: true,
        cause: err,
        diagnostics: { provider: this.name, phase: 'transfer', bytes: written, elapsedMs: Date.now() - startedAt },
      });
    } finally {
      clearTimeout(timer);
    }

    const stat = await fs.stat(target);
    if (stat.size <= 0) {
      await fs.rm(target, { force: true }).catch(() => {});
      throw new AcquisitionError(ERROR_CODES.FFPROBE_FAILED, 'Remote acquisition produced an empty file');
    }

    const encodedTitle = response.headers?.get?.('x-source-title') || '';
    return {
      jobId,
      filePath: target,
      title: encodedTitle ? decodeURIComponent(encodedTitle) : null,
      diagnostics: {
        provider: this.name,
        viaRemote: true,
        remoteHost: new URL(this.baseUrl).host,
        elapsedMs: Date.now() - startedAt,
        bytes: stat.size,
      },
    };
  }
}

export class ProviderRegistry {
  constructor() {
    this.providers = new Map();
  }

  register(name, provider) {
    this.providers.set(name, provider);
    return this;
  }

  get(name) {
    return this.providers.get(name) || null;
  }

  list() {
    return Array.from(this.providers.keys());
  }

  resolve(sourceUrl, preferredName) {
    if (preferredName) {
      const explicit = this.providers.get(preferredName);
      if (!explicit) {
        throw new AcquisitionError(
          ERROR_CODES.UNSUPPORTED,
          `Requested acquisition provider "${preferredName}" is not registered`,
        );
      }
      return explicit;
    }

    for (const provider of this.providers.values()) {
      if (typeof provider.supports !== 'function' || provider.supports(sourceUrl)) {
        return provider;
      }
    }

    throw new AcquisitionError(
      ERROR_CODES.UNSUPPORTED,
      `No acquisition provider available for ${sourceUrl}`,
    );
  }
}

export class VideoAcquisitionService {
  constructor(options = {}) {
    this.validator = options.validator || new SourceValidator(options.validatorOptions);
    this.budget = options.budget || new ResourceBudgetManager(options.budgetOptions);
    this.storage = options.storage || new TemporaryStorageManager(options.storageOptions);
    this.mediaValidator = options.mediaValidator || new MediaValidator(options.mediaValidatorOptions);
    this.providers = options.providers || new ProviderRegistry();

    if (!options.providers) {
      this.providers.register('ytdlp', new YtdlpProvider(options.ytdlpOptions));
    }
  }

  async acquire(rawUrl, options = {}) {
    const validated = await this.validator.validate(rawUrl);
    const normalizedUrl = validated.url;

    return this.budget.coalesce(normalizedUrl, async () => {
      const jobId = options.jobId || randomUUID();
      this.budget.checkMonthlyBudget();
      this.budget.acquireSlot(jobId);

      let jobDir = null;
      try {
        jobDir = await this.storage.createJobDir(jobId);
        const provider = this.providers.resolve(normalizedUrl, options.provider);
        // Provider-basis accounting (infra mission P3): a remote
        // acquisition crosses the worker provider's boundary twice —
        // platform -> worker, then worker -> app — and that provider
        // meters both directions, so remote bytes count 2x here. Local
        // downloads count 1x (the app's own outbound is metered
        // separately by the bandwidth module when media is served).
        const basis = provider?.name === 'remote' ? 2 : 1;
        // Conservative reservation: refuse BEFORE the download starts
        // when the period budget cannot cover this job's worst case.
        this.budget.checkMonthlyBudget(this.budget.maxFileSizeBytes * basis);

        const rawResult = await provider.acquire({
          jobId,
          sourceUrl: normalizedUrl,
          jobDir,
          maxFileSizeBytes: this.budget.maxFileSizeBytes,
          poToken: options.poToken,
          proxyUrl: options.proxyUrl,
          quality: options.quality,
          formatSelector: qualityFormatSelector(options.quality) || undefined,
        });

        const mediaInfo = await this.mediaValidator.validate(rawResult.filePath);
        this.budget.validateDuration(mediaInfo.durationSec);
        this.budget.validateFileSize(mediaInfo.sizeBytes);
        this.budget.recordUsage(mediaInfo.sizeBytes * basis);

        return {
          jobId,
          filePath: rawResult.filePath,
          sourceUrl: normalizedUrl,
          title: rawResult.title || null,
          durationSec: mediaInfo.durationSec,
          width: mediaInfo.width,
          height: mediaInfo.height,
          hasAudio: mediaInfo.hasAudio,
          sizeBytes: mediaInfo.sizeBytes,
          status: ERROR_CODES.OK,
          diagnostics: {
            ...rawResult.diagnostics,
            resolvedAddresses: validated.resolvedAddresses,
            videoCodec: mediaInfo.videoCodec,
            audioCodec: mediaInfo.audioCodec,
            formatName: mediaInfo.formatName,
          },
        };
      } catch (err) {
        if (jobDir) {
          await this.storage.cleanup(jobId).catch(() => {});
        }
        if (err instanceof AcquisitionError) {
          throw err;
        }
        const classified = ErrorClassifier.classify(err);
        throw new AcquisitionError(classified.code, classified.message, {
          retryable: classified.retryable,
          cause: err,
        });
      } finally {
        this.budget.releaseSlot(jobId);
      }
    });
  }

  async cleanup(jobId) {
    return this.storage.cleanup(jobId);
  }

  async sweepExpired(maxAgeMs) {
    return this.storage.sweepExpired(maxAgeMs);
  }
}

// Owner-facing acquisition worker status for the shared resource
// accounting view (infra mission P3): last known budget-ledger snapshot
// from the worker's /healthz, refreshed in the background at most every
// 30s so callers never block on the worker. Mirrors the render worker's
// status pattern in render-remote.js.
let acqStatusCache = { at: 0, value: null, pending: null };
export function getAcquisitionWorkerStatus() {
  const baseUrl = String(process.env.ACQUISITION_REMOTE_URL || '').replace(/\/+$/, '');
  if (!baseUrl) return { configured: false };
  const token = String(process.env.ACQUISITION_REMOTE_TOKEN || '');
  const now = Date.now();
  if (now - acqStatusCache.at > 30000 && !acqStatusCache.pending) {
    acqStatusCache.pending = (async () => {
      try {
        const res = await fetch(`${baseUrl}/healthz`, {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
          signal: AbortSignal.timeout(8000),
        });
        const data = await res.json();
        acqStatusCache = {
          at: Date.now(),
          value: { configured: true, ok: Boolean(data.ok), caps: data.caps || null, ledger: data.ledger || null },
          pending: null,
        };
      } catch {
        acqStatusCache = { at: Date.now(), value: { configured: true, ok: false }, pending: null };
      }
    })();
  }
  return acqStatusCache.value || { configured: true, ok: null, note: 'status check in flight' };
}
