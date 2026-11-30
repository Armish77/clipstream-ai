/**
 * ViraCut remote HD render microservice.
 *
 * Runs on the same Freestyle Free VM as the acquisition worker (separate
 * systemd unit, separate port). The app stays the brain: it assembles the
 * exact ffmpeg argument array it would have run locally, rewrites local
 * paths to job-local file names, uploads the inputs, and this service only
 * executes that array — no shell, fixed ffmpeg binary, job directory as cwd.
 *
 * Quota: a persistent monthly ledger (JSON, atomic writes) enforces the
 * owner-approved render budget before a job starts (worst-case reservation)
 * and settles with measured values when it ends:
 *   - 20 vCPU-hours / month        (settled conservatively: wall x vCPUs)
 *   - 40 GiB-hours memory / month  (settled: sampled peak RSS x wall)
 *   - 5 GB combined transfer/month (settled: bytes uploaded + output size)
 *   - 1 concurrent render, per job <= 10 awake minutes and <= 500 MB total
 *
 * Endpoints (all but /healthz need the bearer token):
 *   GET    /healthz                 -> readiness + ledger summary
 *   POST   /jobs                    -> { files: [{name, size}], args: [...] }
 *   PUT    /jobs/:id/files/:name    -> raw file body (size must match)
 *   POST   /jobs/:id/run            -> start ffmpeg
 *   GET    /jobs/:id                -> { status, outTimeUs, error? }
 *   GET    /jobs/:id/file           -> the rendered out.mp4
 *   DELETE /jobs/:id                -> remove job + files
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';

const PORT = Number(process.env.PORT || 8081);
const TOKEN = String(process.env.RENDER_SERVICE_TOKEN || '');
const TMP_DIR = process.env.RENDER_TMP_DIR || '/var/tmp/viracut-render';
const LEDGER_PATH = process.env.RENDER_LEDGER_PATH || '/var/lib/viracut-render/ledger.json';
const FONTSDIR = process.env.RENDER_FONTSDIR || '/opt/viracut-render/fonts';
const VM_CPUS = Number(process.env.RENDER_VM_CPUS || 2);
const VM_MEM_GIB = Number(process.env.RENDER_VM_MEM_GIB || 4);
const JOB_MAX_MS = Number(process.env.RENDER_JOB_MAX_MS || 600_000);
const JOB_MAX_BYTES = Number(process.env.RENDER_JOB_MAX_BYTES || 500_000_000);
const CAPS = {
  cpuSeconds: Number(process.env.RENDER_CAP_CPU_SECONDS || 72_000),          // 20 vCPU-hours
  memGiBSeconds: Number(process.env.RENDER_CAP_MEM_GIB_SECONDS || 144_000),  // 40 GiB-hours
  transferBytes: Number(process.env.RENDER_CAP_TRANSFER_BYTES || 5_000_000_000), // 5 GB
};
const JOB_TTL_MS = 30 * 60 * 1000;

if (TOKEN.length < 32) {
  console.error('RENDER_SERVICE_TOKEN must be set and at least 32 characters.');
  process.exit(1);
}
fs.mkdirSync(TMP_DIR, { recursive: true });
fs.mkdirSync(path.dirname(LEDGER_PATH), { recursive: true });

// ---------------------------------------------------------------- ledger
function currentPeriod() {
  const d = new Date();
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}
function emptyTotals() {
  return { jobs: 0, cpuSeconds: 0, memGiBSeconds: 0, transferBytes: 0, awakeSeconds: 0 };
}
function loadLedger() {
  try {
    const parsed = JSON.parse(fs.readFileSync(LEDGER_PATH, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.totals) return parsed;
  } catch { /* first boot: fall through to a fresh ledger */ }
  return { version: 1, period: currentPeriod(), totals: emptyTotals(), archive: [], entries: [] };
}
const ledger = loadLedger();
function saveLedger() {
  const tmp = `${LEDGER_PATH}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(ledger, null, 1), { mode: 0o600 });
  fs.renameSync(tmp, LEDGER_PATH);
}
function rollPeriodIfNeeded() {
  const period = currentPeriod();
  if (ledger.period !== period) {
    ledger.archive.push({ period: ledger.period, totals: ledger.totals });
    ledger.period = period;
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
  const bytesIn = job.files.reduce((sum, f) => sum + f.size, 0);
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
    if (job.finishedAt && now - job.finishedAt > JOB_TTL_MS) {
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
        ledger: { period: ledger.period, totals: ledger.totals },
      });
    }
    if (!authorized(req)) return json(res, 401, { error: 'Unauthorized.' });

    if (url.pathname === '/jobs' && req.method === 'POST') {
      if (runningJob) return json(res, 429, { error: 'Another render is already running.' });
      const body = JSON.parse((await readBody(req, 1024 * 1024)).toString('utf8') || '{}');
      const files = Array.isArray(body.files) ? body.files : [];
      if (!files.length || files.length > 12) return json(res, 400, { error: 'Invalid file list.' });
      let total = 0;
      const declared = new Map();
      for (const file of files) {
        if (!file || !SAFE_NAME.test(String(file.name || '')) || !Number.isFinite(file.size) || file.size < 0) {
          return json(res, 400, { error: 'Invalid file entry.' });
        }
        if (declared.has(file.name)) return json(res, 400, { error: 'Duplicate file name.' });
        declared.set(file.name, { name: file.name, size: Math.floor(file.size), received: 0 });
        total += file.size;
      }
      if (total > JOB_MAX_BYTES) return json(res, 413, { error: 'Job exceeds the 500 MB per-job limit.' });
      const argError = validateArgs(body.args, new Set(declared.keys()));
      if (argError) return json(res, 400, { error: argError });
      rollPeriodIfNeeded();
      if (!quotaAvailable(worstCaseReservation(total))) {
        return json(res, 429, { error: 'Monthly render quota exhausted.' });
      }
      const id = randomBytes(16).toString('hex');
      const dir = path.join(TMP_DIR, id);
      fs.mkdirSync(dir, { recursive: true });
      const job = { id, dir, files: [...declared.values()], args: body.args, status: 'created', outTimeUs: 0 };
      jobs.set(id, job);
      return json(res, 201, { id });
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
      return json(res, 200, { ok: true, received: file.received });
    }

    const jobMatch = /^\/jobs\/([a-f0-9]{32})(\/run|\/file)?$/.exec(url.pathname);
    if (jobMatch) {
      const job = jobs.get(jobMatch[1]);
      if (!job) return json(res, 404, { error: 'Job not found.' });
      const action = jobMatch[2] || '';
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
