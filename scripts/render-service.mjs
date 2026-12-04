/**
 * ViraCut remote HD render microservice.
 *
 * Runs on the same Freestyle Free VM as the acquisition worker (separate
 * systemd unit, separate port). The app stays the brain: it assembles the
 * exact ffmpeg argument array it would have run locally, rewrites local
 * paths to job-local file names, uploads the inputs, and this service only
 * executes that array — no shell, fixed ffmpeg binary, job directory as cwd.
 *
 * Quota: a persistent period ledger (JSON, atomic writes) enforces the
 * owner-approved render budget before a job starts (worst-case reservation)
 * and settles with measured values when it ends:
 *   - 20 vCPU-hours / period       (settled conservatively: wall x vCPUs)
 *   - 40 GiB-hours memory / period (settled: sampled peak RSS x wall)
 *   - 3 GB combined transfer/period (settled: bytes uploaded + output size)
 *   - 1 concurrent render, per job <= 10 awake minutes and <= 500 MB total
 *
 * Periods are fixed-length windows anchored at a configured start
 * (RENDER_PERIOD_START / RENDER_PERIOD_DAYS, default 30 days) — they
 * never roll merely because the calendar month changed (infra mission
 * P3). The transfer cap defaults to the owner-approved 3 GB December
 * maximum; RENDER_CAP_TRANSFER_BYTES may lower it, never raise it.
 *
 * Endpoints (all but /healthz need the bearer token):
 *   GET    /healthz                 -> readiness + ledger summary
 *   POST   /jobs                    -> { files: [{name, size, hash?}], args: [...] }
 *                                      201 -> { id, needUpload: [names] } —
 *                                      files whose declared sha256 hash the
 *                                      content cache already holds are
 *                                      materialized in place and excluded
 *                                      from needUpload (older apps ignore
 *                                      the field and upload everything).
 *   PUT    /jobs/:id/files/:name    -> raw file body (size must match; when a
 *                                      hash was declared it must also match,
 *                                      and the file then enters the cache)
 *   POST   /jobs/:id/run            -> start ffmpeg
 *   GET    /jobs/:id                -> { status, outTimeUs, error? }
 *   GET    /jobs/:id/file           -> the rendered out.mp4
 *   DELETE /jobs/:id                -> remove job + files
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { periodWindow, clampCapBytes } from '../server/usage-ledger.js';
import { verifyWorkerMediaRef, createReplayGuard, signDirectDownload, verifyDirectDownload } from '../server/worker-media-ref.js';

const PORT = Number(process.env.PORT || 8081);
const TOKEN = String(process.env.RENDER_SERVICE_TOKEN || '');
const TMP_DIR = process.env.RENDER_TMP_DIR || '/var/tmp/viracut-render';
const LEDGER_PATH = process.env.RENDER_LEDGER_PATH || '/var/lib/viracut-render/ledger.json';
const FONTSDIR = process.env.RENDER_FONTSDIR || '/opt/viracut-render/fonts';
const VM_CPUS = Number(process.env.RENDER_VM_CPUS || 2);
const VM_MEM_GIB = Number(process.env.RENDER_VM_MEM_GIB || 4);
const JOB_MAX_MS = Number(process.env.RENDER_JOB_MAX_MS || 600_000);
const JOB_MAX_BYTES = Number(process.env.RENDER_JOB_MAX_BYTES || 500_000_000);
const RENDER_TRANSFER_MAX_BYTES = 3_000_000_000; // owner-approved December upper limit
const renderTransferCap = clampCapBytes(process.env.RENDER_CAP_TRANSFER_BYTES, RENDER_TRANSFER_MAX_BYTES, RENDER_TRANSFER_MAX_BYTES);
if (renderTransferCap.clamped) {
  console.warn(`[render] RENDER_CAP_TRANSFER_BYTES exceeds the approved ${RENDER_TRANSFER_MAX_BYTES}-byte maximum; clamped.`);
}
const CAPS = {
  cpuSeconds: Number(process.env.RENDER_CAP_CPU_SECONDS || 72_000),          // 20 vCPU-hours
  memGiBSeconds: Number(process.env.RENDER_CAP_MEM_GIB_SECONDS || 144_000),  // 40 GiB-hours
  transferBytes: renderTransferCap.value, // 3 GB default/maximum
};
const PERIOD_DAYS = Math.max(1, Math.floor(Number(process.env.RENDER_PERIOD_DAYS || 30) || 30));
const JOB_TTL_MS = 30 * 60 * 1000;

if (TOKEN.length < 32) {
  console.error('RENDER_SERVICE_TOKEN must be set and at least 32 characters.');
  process.exit(1);
}
fs.mkdirSync(TMP_DIR, { recursive: true });
fs.mkdirSync(path.dirname(LEDGER_PATH), { recursive: true });

// ------------------------------------------------------- content cache
// Job inputs may declare a sha256 content hash. Uploaded files whose hash
// verifies are kept in a content-addressed cache; a later job declaring
// the same hash+size has the file materialized from the cache at job
// creation and the app is told (via `needUpload`) not to upload it again.
// This kills the measured November leak where the same ~51 MB source was
// re-uploaded in full for every export job. Cache files are hardlinks
// into job directories, so eviction never disturbs a live job. The quota
// ledger is untouched: reservations still use declared sizes, and
// settlement now counts only bytes actually uploaded (cached inputs
// settle as 0 uploaded bytes and are reported as `cachedBytes`).
const CACHE_DIR = process.env.RENDER_CACHE_DIR || path.join(TMP_DIR, 'cache');
const CACHE_MAX_BYTES = Number(process.env.RENDER_CACHE_MAX_BYTES || 2_000_000_000);
const SHARED_DIR = process.env.WORKER_SHARED_DIR || '';
const MEDIA_REF_SECRET = process.env.WORKER_MEDIA_REF_SECRET || '';
const DIRECT_DL_SECRET = process.env.RENDER_DIRECT_DL_SECRET || '';
const DIRECT_DL_ENABLED = process.env.RENDER_DIRECT_DL_ENABLED === '1' && DIRECT_DL_SECRET.length >= 32;
const MEDIA_REFS_ENABLED = process.env.WORKER_MEDIA_REFS_ENABLED === '1' && MEDIA_REF_SECRET.length >= 32;
const refReplayGuard = createReplayGuard();
fs.mkdirSync(CACHE_DIR, { recursive: true });
const cacheIndexPath = path.join(CACHE_DIR, 'index.json');
let cacheIndex = {};
try {
  const parsed = JSON.parse(fs.readFileSync(cacheIndexPath, 'utf8'));
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) cacheIndex = parsed;
} catch { /* first boot: empty cache */ }
const HASH_RE = /^[a-f0-9]{64}$/;
function cacheFilePath(hash) { return path.join(CACHE_DIR, hash); }
function saveCacheIndex() {
  try {
    const tmp = `${cacheIndexPath}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(cacheIndex));
    fs.renameSync(tmp, cacheIndexPath);
  } catch { /* cache bookkeeping must never fail a render */ }
}
function cacheLookup(hash) {
  const entry = cacheIndex[hash];
  if (!entry) return null;
  try {
    if (fs.statSync(cacheFilePath(hash)).size === entry.size) return entry;
  } catch { /* file vanished: treat as a miss */ }
  return null;
}
function evictCache() {
  let total = Object.values(cacheIndex).reduce((sum, e) => sum + e.size, 0);
  if (total <= CACHE_MAX_BYTES) return;
  const lru = Object.entries(cacheIndex).sort((a, b) => (a[1].lastUsedAt || 0) - (b[1].lastUsedAt || 0));
  for (const [hash, entry] of lru) {
    if (total <= CACHE_MAX_BYTES) break;
    try { fs.rmSync(cacheFilePath(hash), { force: true }); } catch { /* ignore */ }
    delete cacheIndex[hash];
    total -= entry.size;
  }
}
function cacheStore(hash, size, fromPath) {
  if (cacheLookup(hash)) {
    cacheIndex[hash].lastUsedAt = Date.now();
    saveCacheIndex();
    return;
  }
  try {
    try { fs.linkSync(fromPath, cacheFilePath(hash)); } catch { fs.copyFileSync(fromPath, cacheFilePath(hash)); }
  } catch { return; }
  cacheIndex[hash] = { size, lastUsedAt: Date.now() };
  evictCache();
  saveCacheIndex();
}
function cacheSummary() {
  const entries = Object.values(cacheIndex);
  return { files: entries.length, bytes: entries.reduce((sum, e) => sum + e.size, 0), maxBytes: CACHE_MAX_BYTES };
}
function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

// ---------------------------------------------------------------- ledger
// Periods are anchored fixed-length windows (infra mission P3): the
// ledger rolls when the configured window elapses, never merely because
// the calendar month changed. A pre-existing calendar-keyed ledger
// (period 'YYYY-MM') migrates by anchoring at that month's first day;
// its totals archive through the normal roll path, never vanish.
function resolveAnchor(parsed) {
  if (process.env.RENDER_PERIOD_START) return process.env.RENDER_PERIOD_START;
  if (parsed?.anchor) return parsed.anchor;
  if (parsed && /^\d{4}-\d{2}$/.test(String(parsed.period || ''))) return `${parsed.period}-01`;
  return new Date().toISOString().slice(0, 10);
}
function currentWindow(anchor) {
  return periodWindow({ anchor, days: PERIOD_DAYS, now: new Date() });
}
function emptyTotals() {
  return { jobs: 0, cpuSeconds: 0, memGiBSeconds: 0, transferBytes: 0, awakeSeconds: 0 };
}
function loadLedger() {
  let parsed = null;
  try {
    parsed = JSON.parse(fs.readFileSync(LEDGER_PATH, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !parsed.totals) parsed = null;
  } catch { /* first boot: fall through to a fresh ledger */ }
  const anchor = resolveAnchor(parsed);
  const w = currentWindow(anchor);
  if (!parsed) {
    return { version: 2, anchor: w.anchor, period: w.id, periodStart: w.start, periodEnd: w.end, totals: emptyTotals(), archive: [], entries: [] };
  }
  return {
    version: 2,
    anchor: w.anchor,
    period: String(parsed.period || w.id),
    periodStart: String(parsed.periodStart || ''),
    periodEnd: String(parsed.periodEnd || ''),
    totals: { ...emptyTotals(), ...parsed.totals },
    archive: Array.isArray(parsed.archive) ? parsed.archive : [],
    entries: Array.isArray(parsed.entries) ? parsed.entries : [],
  };
}
const ledger = loadLedger();
function saveLedger() {
  const tmp = `${LEDGER_PATH}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(ledger, null, 1), { mode: 0o600 });
  fs.renameSync(tmp, LEDGER_PATH);
}
function rollPeriodIfNeeded() {
  const w = currentWindow(ledger.anchor);
  if (ledger.period !== w.id) {
    ledger.archive.push({ period: ledger.period, totals: ledger.totals });
    if (ledger.archive.length > 12) ledger.archive.splice(0, ledger.archive.length - 12);
    ledger.period = w.id;
    ledger.periodStart = w.start;
    ledger.periodEnd = w.end;
    ledger.totals = emptyTotals();
    ledger.entries = [];
    saveLedger();
  }
}
rollPeriodIfNeeded();
saveLedger();

function worstCaseReservation(bytesIn) {
  const awakeSeconds = Math.ceil(JOB_MAX_MS / 1000);
  return {
    cpuSeconds: awakeSeconds * VM_CPUS,
    memGiBSeconds: awakeSeconds * VM_MEM_GIB,
    transferBytes: bytesIn + Math.min(JOB_MAX_BYTES, Math.ceil(bytesIn * 0.25) + 16_000_000),
  };
}
function quotaAvailable(reservation) {
  return ledger.totals.cpuSeconds + reservation.cpuSeconds <= CAPS.cpuSeconds
    && ledger.totals.memGiBSeconds + reservation.memGiBSeconds <= CAPS.memGiBSeconds
    && ledger.totals.transferBytes + reservation.transferBytes <= CAPS.transferBytes;
}
function settle(entry) {
  ledger.totals.jobs += 1;
  ledger.totals.cpuSeconds += entry.cpuSeconds;
  ledger.totals.memGiBSeconds += entry.memGiBSeconds;
  ledger.totals.transferBytes += entry.transferBytes;
  ledger.totals.awakeSeconds += entry.awakeSeconds;
  ledger.entries.push(entry);
  if (ledger.entries.length > 200) ledger.entries.splice(0, ledger.entries.length - 200);
  saveLedger();
}

// ---------------------------------------------------------------- helpers
function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
  res.end(payload);
}
function authorized(req) {
  const header = String(req.headers.authorization || '');
  const presented = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!presented || presented.length !== TOKEN.length) return false;
  return timingSafeEqual(Buffer.from(presented), Buffer.from(TOKEN));
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) { reject(new Error('Body too large.')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
const SAFE_NAME = /^[a-z0-9][a-z0-9._-]{0,80}$/;

function validateArgs(args, declaredNames) {
  if (!Array.isArray(args) || args.length < 4 || args.length > 240) return 'Invalid argument list.';
  for (const arg of args) {
    if (typeof arg !== 'string' || arg.length > 16384 || arg.includes('\0')) return 'Invalid argument.';
  }
  if (args[args.length - 1] !== 'out.mp4') return 'The output argument must be out.mp4.';
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '-i') {
      const value = args[i + 1];
      if (!value || !declaredNames.has(value)) return `Undeclared input: ${value}`;
    }
    // The only absolute path allowed anywhere is the worker fonts directory,
    // embedded in the subtitles filter the app generated.
    if (args[i].includes('/') && !args[i].includes(FONTSDIR) && args[i] !== FONTSDIR) {
      return 'Arguments may not contain paths outside the job directory.';
    }
    if (/(^|\s)(file:|http:|https:|\/etc\/|~)/.test(args[i])) return 'Forbidden argument content.';
  }
  return null;
}

// ---------------------------------------------------------------- jobs
const jobs = new Map();
let runningJob = null;

function publicJob(job) {
  return {
    id: job.id,
    status: job.status,
    outTimeUs: job.outTimeUs || 0,
    ...(job.error ? { error: job.error } : {}),
  };
}

function peakRssGiB(pid) {
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const match = /VmHWM:\s+(\d+)\s+kB/.exec(status);
    return match ? Number(match[1]) / 1048576 : 0;
  } catch { return 0; }
}

function runJob(job) {
  job.status = 'running';
  job.startedAt = Date.now();
  // Settlement counts bytes actually transferred: inputs served from the
  // content cache uploaded 0 bytes for this job.
  const bytesIn = job.files.reduce((sum, f) => sum + (f.uploaded ?? f.received), 0);
  const cachedBytes = job.files.reduce((sum, f) => sum + (f.fromCache ? f.size : 0), 0);
  const child = execFile('ffmpeg', job.args, {
    cwd: job.dir,
    timeout: JOB_MAX_MS,
    killSignal: 'SIGKILL',
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
  }, (error) => {
    const wallSeconds = Math.max(1, Math.round((Date.now() - job.startedAt) / 1000));
    let bytesOut = 0;
    try { bytesOut = fs.statSync(path.join(job.dir, 'out.mp4')).size; } catch { /* no output */ }
    const timedOut = Boolean(error && (error.killed || error.signal === 'SIGKILL'));
    if (error || !bytesOut) {
      job.status = timedOut ? 'timeout' : 'error';
      job.error = timedOut ? 'Render exceeded the 10-minute job limit.' : 'ffmpeg failed to render.';
    } else {
      job.status = 'done';
    }
    settle({
      id: job.id,
      at: new Date().toISOString(),
      status: job.status,
      awakeSeconds: wallSeconds,
      cpuSeconds: wallSeconds * VM_CPUS,
      memGiBSeconds: Math.round((job.peakRssGiB || VM_MEM_GIB) * wallSeconds),
      transferBytes: bytesIn + bytesOut,
      bytesIn,
      bytesOut,
      cachedBytes,
    });
    job.finishedAt = Date.now();
    if (runningJob === job) runningJob = null;
  });
  job.child = child;
  job.rssTimer = setInterval(() => {
    if (child.pid) job.peakRssGiB = Math.max(job.peakRssGiB || 0, peakRssGiB(child.pid));
  }, 1000);
  job.rssTimer.unref();
  child.on('close', () => clearInterval(job.rssTimer));
  let buffer = '';
  child.stdout.on('data', (chunk) => {
    const lines = (buffer + chunk).split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      const match = /^out_time_us=(\d+)/.exec(line);
      if (match) job.outTimeUs = Number(match[1]);
    }
  });
  child.stderr.on('data', () => {});
}

setInterval(() => {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if ((job.finishedAt && now - job.finishedAt > JOB_TTL_MS) || (job.status === 'created' && now - job.createdAt > JOB_TTL_MS)) {
      fs.rmSync(job.dir, { recursive: true, force: true });
      jobs.delete(id);
    }
  }
}, 5 * 60 * 1000).unref();

// ---------------------------------------------------------------- server
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/healthz') {
      rollPeriodIfNeeded();
      return json(res, 200, {
        ok: true,
        service: 'viracut-render',
        running: Boolean(runningJob),
        caps: CAPS,
        jobMaxMs: JOB_MAX_MS,
        jobMaxBytes: JOB_MAX_BYTES,
        cache: cacheSummary(),
        ledger: { period: ledger.period, periodStart: ledger.periodStart, periodEnd: ledger.periodEnd, totals: ledger.totals },
      });
    }
    const dlMatch = /^\/dl\/([A-Za-z0-9_.-]+)$/.exec(url.pathname);
    if (dlMatch && req.method === 'GET') {
      if (!DIRECT_DL_ENABLED) return json(res, 404, { error: 'Direct download is unavailable.' });
      const claims = verifyDirectDownload(dlMatch[1], { secret: DIRECT_DL_SECRET });
      if (!claims) return json(res, 403, { error: 'Download link expired or invalid.' });
      const job = jobs.get(claims.jobId);
      if (!job || job.status !== 'done') return json(res, 404, { error: 'Export not found or not ready.' });
      if (!job.ownerId || claims.ownerId !== job.ownerId) return json(res, 403, { error: 'Forbidden.' });
      const target = path.join(job.dir, 'out.mp4');
      if (!fs.existsSync(target)) return json(res, 404, { error: 'Export file missing.' });
      const stat = fs.statSync(target);
      const range = req.headers.range;
      if (range && /^bytes=(\d*)-(\d*)$/.test(range)) {
        const [, sStr, eStr] = /^bytes=(\d*)-(\d*)$/.exec(range);
        const start = sStr ? Number(sStr) : 0;
        const end = eStr ? Math.min(stat.size - 1, Number(eStr)) : stat.size - 1;
        if (start > end || start >= stat.size) {
          res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
          return res.end();
        }
        res.writeHead(206, {
          'Content-Type': 'video/mp4',
          'Content-Range': `bytes ${start}-${end}/${stat.size}`,
          'Content-Length': end - start + 1,
          'Accept-Ranges': 'bytes',
          'Content-Disposition': `inline; filename="${claims.filename}"`,
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'private, no-store',
          'Referrer-Policy': 'no-referrer',
        });
        fs.createReadStream(target, { start, end }).pipe(res);
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'video/mp4',
        'Content-Length': stat.size,
        'Accept-Ranges': 'bytes',
        'Content-Disposition': `inline; filename="${claims.filename}"`,
        'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'private, no-store',
          'Referrer-Policy': 'no-referrer',
      });
      fs.createReadStream(target).pipe(res);
      return;
    }
    if (!authorized(req)) return json(res, 401, { error: 'Unauthorized.' });

    if (url.pathname === '/jobs' && req.method === 'POST') {
      if (runningJob || [...jobs.values()].some(job => job.status === 'created')) return json(res, 429, { error: 'Another render is pending.' });
      const body = JSON.parse((await readBody(req, 1024 * 1024)).toString('utf8') || '{}');
      const files = Array.isArray(body.files) ? body.files : [];
      if (!files.length || files.length > 12) return json(res, 400, { error: 'Invalid file list.' });
      let total = 0;
      const declared = new Map();
      for (const file of files) {
        if (!file || !SAFE_NAME.test(String(file.name || '')) || !Number.isFinite(file.size) || file.size < 0) {
          return json(res, 400, { error: 'Invalid file entry.' });
        }
        if (file.hash !== undefined && file.hash !== null && !HASH_RE.test(String(file.hash))) {
          return json(res, 400, { error: 'Invalid content hash.' });
        }
        if (declared.has(file.name)) return json(res, 400, { error: 'Duplicate file name.' });
        declared.set(file.name, {
          name: file.name, size: Math.floor(file.size), received: 0, uploaded: 0,
          hash: file.hash ? String(file.hash) : null,
          mediaRef: typeof file.mediaRef === 'string' ? file.mediaRef : null,
          refJobId: typeof file.refJobId === 'string' ? file.refJobId : null,
          fromCache: false,
        });
        total += file.size;
      }
      if (total > JOB_MAX_BYTES) return json(res, 413, { error: 'Job exceeds the 500 MB per-job limit.' });
      const argError = validateArgs(body.args, new Set(declared.keys()));
      if (argError) return json(res, 400, { error: argError });
      rollPeriodIfNeeded();
      if (!quotaAvailable(worstCaseReservation(total))) {
        return json(res, 429, { error: 'Monthly render quota exhausted.' });
      }
      if (runningJob || [...jobs.values()].some(job => job.status === 'created')) return json(res, 429, { error: 'Another render is pending.' });
      if ([...declared.values()].some(file => file.mediaRef && (!MEDIA_REFS_ENABLED || !body.ownerId || !file.refJobId))) {
        return json(res, 400, { error: 'Media references require an enabled owner- and job-bound handoff.' });
      }
      const id = randomBytes(16).toString('hex');
      const dir = path.join(TMP_DIR, id);
      fs.mkdirSync(dir, { recursive: true });
      const job = { id, dir, ownerId: body.ownerId ? String(body.ownerId) : null, files: [...declared.values()], args: body.args, status: 'created', createdAt: Date.now(), outTimeUs: 0 };
      jobs.set(id, job);
      // Materialize any input from co-located shared storage (worker-media-ref)
      // or content cache and tell the app which files still need upload.
      const needUpload = [];
      let touchedCache = false;
      for (const file of job.files) {
        if (file.mediaRef) {
          const verified = verifyWorkerMediaRef(file.mediaRef, {
            secret: MEDIA_REF_SECRET,
            sharedDir: SHARED_DIR,
            expectedJobId: file.refJobId,
            expectedOwnerId: job.ownerId,
            replayGuard: refReplayGuard,
          });
          if (verified && fs.lstatSync(verified.filePath, { throwIfNoEntry: false })?.isFile()) {
            const actualHash = await sha256File(verified.filePath).catch(() => null);
            const stat = fs.statSync(verified.filePath);
            if (actualHash === verified.sha256 && (!file.hash || file.hash === actualHash) && stat.size === file.size) {
              const target = path.join(dir, file.name);
              try { fs.linkSync(verified.filePath, target); } catch { fs.copyFileSync(verified.filePath, target); }
              file.received = file.size;
              file.uploaded = 0;
              file.fromCache = true;
              continue;
            }
          }
          fs.rmSync(dir, { recursive: true, force: true });
          jobs.delete(id);
          return json(res, 400, { error: 'Media reference is invalid or has already been consumed.' });
        }
        const hit = file.hash ? cacheLookup(file.hash) : null;
        if (hit && hit.size === file.size) {
          try {
            const target = path.join(dir, file.name);
            try { fs.linkSync(cacheFilePath(file.hash), target); } catch { fs.copyFileSync(cacheFilePath(file.hash), target); }
            file.received = file.size;
            file.uploaded = 0;
            file.fromCache = true;
            cacheIndex[file.hash].lastUsedAt = Date.now();
            touchedCache = true;
            continue;
          } catch { /* cache copy failed: fall through to a normal upload */ }
        }
        needUpload.push(file.name);
      }
      if (touchedCache) saveCacheIndex();
      return json(res, 201, { id, needUpload });
    }

    const filePut = /^\/jobs\/([a-f0-9]{32})\/files\/([a-z0-9._-]+)$/.exec(url.pathname);
    if (filePut && req.method === 'PUT') {
      const job = jobs.get(filePut[1]);
      const file = job?.files.find((f) => f.name === filePut[2]);
      if (!job || !file || job.status !== 'created') return json(res, 404, { error: 'Job or file not found.' });
      const target = path.join(job.dir, file.name);
      const declaredSize = file.size;
      await new Promise((resolve, reject) => {
        const out = fs.createWriteStream(target);
        let received = 0;
        req.on('data', (chunk) => {
          received += chunk.length;
          if (received > declaredSize) { out.destroy(); reject(new Error('File larger than declared.')); req.destroy(); return; }
          out.write(chunk);
        });
        req.on('end', () => out.end(() => { file.received = received; resolve(); }));
        req.on('error', reject);
        out.on('error', reject);
      }).catch((err) => { throw err; });
      if (file.received !== declaredSize) return json(res, 400, { error: 'File size does not match the declaration.' });
      file.uploaded = file.received;
      if (file.hash) {
        // A declared hash must match the bytes received before the file
        // may enter the content cache under that hash.
        const actual = await sha256File(target).catch(() => null);
        if (actual !== file.hash) {
          try { fs.rmSync(target, { force: true }); } catch { /* ignore */ }
          file.received = 0;
          file.uploaded = 0;
          return json(res, 400, { error: 'Uploaded file does not match its declared content hash.' });
        }
        cacheStore(file.hash, file.size, target);
      }
      return json(res, 200, { ok: true, received: file.received });
    }

    const jobMatch = /^\/jobs\/([a-f0-9]{32})(\/run|\/file|\/sign-download)?$/.exec(url.pathname);
    if (jobMatch) {
      const job = jobs.get(jobMatch[1]);
      if (!job) return json(res, 404, { error: 'Job not found.' });
      const action = jobMatch[2] || '';
      if (action === '/sign-download' && req.method === 'POST') {
        if (!DIRECT_DL_ENABLED) return json(res, 404, { error: 'Direct download is unavailable.' });
        if (job.status !== 'done') return json(res, 409, { error: 'Render is not finished.' });
        const body = JSON.parse((await readBody(req, 16 * 1024)).toString('utf8') || '{}');
        const ownerId = String(body.ownerId || '');
        if (!job.ownerId || ownerId !== job.ownerId) return json(res, 403, { error: 'Owner mismatch.' });
        const ttlMs = Math.min(3600_000, Math.max(60_000, Number(body.ttlMs) || 15 * 60_000));
        const token = signDirectDownload({
          secret: DIRECT_DL_SECRET,
          jobId: job.id,
          ownerId,
          filename: String(body.filename || 'clipvoro.mp4'),
          ttlMs,
        });
        return json(res, 200, { token, path: `/dl/${token}`, expiresAt: Date.now() + ttlMs });
      }
      if (action === '/run' && req.method === 'POST') {
        if (runningJob) return json(res, 429, { error: 'Another render is already running.' });
        if (job.status !== 'created') return json(res, 409, { error: 'Job already started.' });
        if (job.files.some((f) => f.received !== f.size)) return json(res, 400, { error: 'Not all files were uploaded.' });
        runningJob = job;
        runJob(job);
        return json(res, 202, publicJob(job));
      }
      if (action === '/file' && req.method === 'GET') {
        if (job.status !== 'done') return json(res, 409, { error: 'Render is not finished.' });
        const target = path.join(job.dir, 'out.mp4');
        const stat = fs.statSync(target);
        res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': stat.size });
        fs.createReadStream(target).pipe(res);
        return;
      }
      if (action === '' && req.method === 'GET') return json(res, 200, publicJob(job));
      if (action === '' && req.method === 'DELETE') {
        if (job.child && job.status === 'running') job.child.kill('SIGKILL');
        fs.rmSync(job.dir, { recursive: true, force: true });
        jobs.delete(job.id);
        if (runningJob === job) runningJob = null;
        return json(res, 200, { ok: true });
      }
    }
    return json(res, 404, { error: 'Not found.' });
  } catch (err) {
    return json(res, 500, { error: String(err?.message || err).slice(0, 300) });
  }
});

server.listen(PORT, () => console.log(`viracut-render listening on :${PORT} (ledger ${LEDGER_PATH})`));
