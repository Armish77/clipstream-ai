import { exportName } from './export-archive.js';
import { createExportJobStore, recoverExportJobs, sweepOrphanedExports, hashExportToken, verifyExportToken } from './export-recovery.js';
import http from 'http';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';
import { exec, execFile, execSync } from 'child_process';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { gzipSync } from 'zlib';
import https from 'https';
import { createLiveManager } from './live.js';
import { createLiveTransport } from './live-transport.js';
import { createLiveEntitlements, liveTierFor } from './live-entitlements.js';
import { createLiveBudget } from './live-budget.js';
import { getChatCandidates } from './chatspikes.js';
import { createBillingManager } from './billing.js';
import { createCampaignFeed } from './campaigns.js';
import { createAuthManager } from './auth.js';
import { createRateLimiter } from './rate-limit.js';
import { twitchConfig, twitchClipGate, createTwitchStore, createTwitchClient, freshRecord } from './twitch.js';
import { createTwitchAutoClipper } from './twitch-auto.js';
import { eventsubConfig, createEventSubHandler, createCreatorStateStore } from './eventsub.js';
import { createPersister } from './persist.js';
import { resolveWalletMode } from './wallet-mode.js';
import { pythonExecutablePath } from './python-runtime.js';
import { createMediaOwnership } from './media-ownership.js';
import { createGuestCapabilityManager } from './guest-capability.js';
import { createBandwidthMeter, setDefaultBandwidthMeter, recordEgress } from './bandwidth.js';
import { buildLegacyCaptionAss, buildPeakCutAss, captionPresentation } from './captions.js';
import { startEgressGuard } from './egress-guard.js';
import { VideoAcquisitionService, AcquisitionError, ERROR_CODES, YtdlpProvider, SourceValidator, RemoteAcquisitionProvider, getAcquisitionWorkerStatus } from './acquisition.js';
import { createResourceAccounting, DECEMBER_CAPS } from './resource-accounting.js';
import { planExportsRetention } from './retention.js';
import { clampCapBytes } from './usage-ledger.js';
import { EXPORT_PROFILES, resolveExportQuality, exportQualityCapability, buildVideoEncodeArgs, outputSizeArgs, hostedDecoderThreadArgs, hostedFilterThreadArgs, isHostedMemoryPosture } from './export-profiles.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createFramingCache, framingOwnerScope, normalizeFramingStyle } from './framing-cache.js';
import { createAsrOrchestrator, resolveAsrConcurrency } from './asr-orchestrator.js';
import { remoteRenderEnabled, runRemoteExport, getRenderWorkerStatus } from './render-remote.js';
import { extractClipSegment, rewriteFfmpegArgsForSegment } from './segment-trim.js';
import { evaluateFreeAccess } from './free-access.js';
import { planFraming, buildDirectorGraph } from './camera-director.js';
import { targetClipCount, minimumStartSeparation, heatWeights, heatPeakThreshold } from './clip-planning.js';
import { buildCleanupPlan, parseSilenceDetect, remapCueTimings, wordsFromKaraokeCues } from './speech-cleanup.js';
import { createRenderGate, admitExport } from './export-admission.js';

// Process safety net (added 2026-11-27): jobs live in memory, so one stray
// async error anywhere (a timer, a background sync, a fire-and-forget
// promise) would otherwise crash the whole server and wipe every running
// job when Render restarts it. Log the error and keep serving instead.
process.on('unhandledRejection', (err) => {
  console.error('Unhandled rejection (server kept alive):', err?.stack || err);
});
process.on('uncaughtException', (err) => {
  console.error('Uncaught exception (server kept alive):', err?.stack || err);
});

// Lower background process priority so CPU fan stays quiet
try { os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL); } catch {}

let _nvencChecked = null;
function canUseNvenc() {
  if (_nvencChecked !== null) return _nvencChecked;
  try {
    execSync('ffmpeg -f lavfi -i testsrc=duration=1:size=320x240:rate=1 -c:v h264_nvenc -f null -', { timeout: 3000, stdio: 'pipe' });
    _nvencChecked = true;
  } catch {
    _nvencChecked = false;
  }
  return _nvencChecked;
}

// Export bitrate. 1080×1920 at 30/60fps needs real headroom: 6.5 Mbps
// (the old value) made upscaled crops and captions look soft and blocky in
// motion, which Juned reported on 2026-11-23. 12 Mbps capped at 16 Mbps
// keeps text crisp and motion clean; the reaction second pass re-encodes at
// the same rate so it no longer compounds the loss.
const EXPORT_BITRATE = '12000k';
function getH264EncoderArgs(bitrate = EXPORT_BITRATE, constantBitrate = false) {
  if (canUseNvenc()) {
    return ['-c:v', 'h264_nvenc', '-preset', 'p6', '-tune', 'hq', ...(constantBitrate ? ['-rc', 'cbr'] : []), '-b:v', bitrate, '-maxrate', '16000k', '-bufsize', '24000k', '-pix_fmt', 'yuv420p'];
  }
  if (process.env.RENDER || process.env.LOW_MEMORY === '1') {
    return ['-c:v', 'libx264', '-crf', '21', '-preset', 'veryfast', '-threads', '2', '-x264-params', 'rc-lookahead=10:bframes=0', '-pix_fmt', 'yuv420p'];
  }
  return ['-c:v', 'libx264', '-crf', '17', '-preset', 'fast', '-threads', '4', '-pix_fmt', 'yuv420p'];
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const DOWNLOADS_DIR = path.join(PUBLIC_DIR, 'downloads');
const EXPORTS_DIR = path.join(PUBLIC_DIR, 'exports');
const DATA_DIR = path.join(ROOT_DIR, 'data');
// Hydrate data/cookies.txt from Render env var so cookies survive free-tier restarts/deploys.
try {
  const envCookies = process.env.YOUTUBE_COOKIES_B64
    ? Buffer.from(process.env.YOUTUBE_COOKIES_B64, 'base64').toString('utf8')
    : (process.env.YOUTUBE_COOKIES || '');
  if (envCookies.trim().length > 20) {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(path.join(DATA_DIR, 'cookies.txt'), envCookies, 'utf8');
  }
} catch {}
// V-1: refuse to boot a self-contradicting or incomplete wallet mode instead
// of serving a deployment whose writes all fail closed by accident.
const WALLET_MODE = resolveWalletMode(process.env);
if (WALLET_MODE.mode === 'invalid') {
  for (const err of WALLET_MODE.errors) console.error(`❌ Wallet configuration: ${err.code} — ${err.message}`);
  console.error('❌ Refusing to start with an invalid wallet mode.');
  process.exit(1);
}
if (process.env.CLIPVORO_NEON_MEDIA === '1' && WALLET_MODE.mode !== 'transactional') {
  throw Error('Private media storage requires transactional wallets');
}
const persister = createPersister(DATA_DIR);
const billing = createBillingManager(DATA_DIR, persister);
const auth = createAuthManager(DATA_DIR, persister);
// Per-owner media registry (audit S-7): every file created under
// /downloads or /exports is recorded with its owner, and the media gate,
// signed-URL minting and Drive sharing all authorize against it.
const mediaOwnership = createMediaOwnership({ dataDir: DATA_DIR, persister, downloadsDir: DOWNLOADS_DIR, exportsDir: EXPORTS_DIR });
// Guest export capabilities: an anonymous guest's processing result
// carries one signed capability per clip, bound to that guest wallet +
// source + job + clip window. The export handler verifies it; filename
// knowledge alone authorizes nothing (P1b).
const guestCapabilities = createGuestCapabilityManager({ dataDir: DATA_DIR, persister });
function attachGuestCapabilities(result, { walletId, jobId } = {}) {
  if (!result || !walletId || billing.isAccountWalletId(walletId)) return result;
  const source = String(result.videoUrl || '').replace(/^\/+/, '');
  if (!source) return result;
  for (const clip of result.clips || []) {
    try {
      clip.exportCapability = guestCapabilities.issue({
        walletId, source: `/${source}`, jobId,
        start: clip.startTime, duration: clip.duration,
      });
    } catch { /* a clip without a usable window simply gets no capability */ }
  }
  return result;
}
// Bandwidth accounting + protection (infra mission P0c): Render's 5 GB
// monthly outbound allowance is the budget this meter watches. It counts
// every response byte plus service-initiated egress (worker uploads, ASR,
// Drive) and drives the 50/70/85/95% protection ladder — see
// server/bandwidth.js for the full design and env config.
const bandwidth = createBandwidthMeter({ dataDir: DATA_DIR, persister });
setDefaultBandwidthMeter(bandwidth);
// At the ladder's expensive-operations level, streaming a source file
// larger than this counts as an expensive operation (clip preview
// renditions are far below it and keep flowing until the media level).
const BANDWIDTH_LARGE_SOURCE_BYTES = Math.max(0, Number(process.env.BANDWIDTH_LARGE_FILE_BYTES || 10 * 1024 * 1024) || 0);
const USE_ACQUISITION_SERVICE = process.env.USE_ACQUISITION_SERVICE !== '0';
// Shared SSRF/DNS-rebinding gate for every URL a client can hand the server
// (the acquisition service builds its own instance; this one guards the
// request handlers that run even when that service is disabled).
const sourceValidator = new SourceValidator();
const ACQUISITION_QUOTA_FILE = path.join(DATA_DIR, 'acquisition-quota.json');
// Prefer H.264 (AVC1) at the source. YouTube usually ranks its AV1 rendition
// highest inside MP4, so `[ext=mp4]` alone downloads AV1 and the
// codec-normalisation step below then re-encodes the entire file to H.264 at
// 8 Mbps - the slowest, most memory-hungry part of acquisition on the 512 MB
// Render free instance. With `vcodec^=avc1` first, the downloaded file is
// already the codec the preview and export need, so that pass is skipped.
const DEFAULT_ACQUISITION_FORMAT = 'bv*[height<=720][vcodec^=avc1]+ba[ext=m4a]/bv*[height<=720][ext=mp4]+ba[ext=m4a]/b[ext=mp4]/bv*+ba/b';
const LOW_MEM_FALLBACK_FORMAT = 'bv*[height<=480][vcodec^=avc1]+ba[ext=m4a]/bv*[height<=480][ext=mp4]+ba[ext=m4a]/b[height<=480][ext=mp4]/bv*[height<=360][vcodec^=avc1]+ba[ext=m4a]/bv*[height<=360]+ba/b[height<=360]/b';
// Acquisition period budget (infra mission P3): the owner-approved
// December upper limit is 15 GB per period; the env may lower it, never
// raise it. The period is an anchored fixed-length window (default 30
// days) — the anchor is persisted in acquisition-quota.json on first
// boot and can be pinned with ACQUISITION_PERIOD_START. It never rolls
// merely because the calendar month changed.
const ACQUISITION_BUDGET_CAP = clampCapBytes(process.env.ACQUISITION_MAX_MONTHLY_BYTES, DECEMBER_CAPS.acquisitionBytes, DECEMBER_CAPS.acquisitionBytes);
if (ACQUISITION_BUDGET_CAP.clamped) {
  console.warn(`[acquisition] ACQUISITION_MAX_MONTHLY_BYTES exceeds the approved ${DECEMBER_CAPS.acquisitionBytes}-byte maximum; clamped.`);
}
const ACQUISITION_PERIOD_DAYS = Math.max(1, Math.floor(Number(process.env.ACQUISITION_PERIOD_DAYS || 30) || 30));
// P4: every downstream acquisition connection (including yt-dlp redirects and
// fragment fetches) passes through the egress guard, which resolves and pins the
// address. Started before the providers are constructed so --proxy is wired.
const egressGuard = process.env.VIRACUT_NO_LISTEN === '1' ? null : await startEgressGuard();
if (egressGuard?.url) {
  // Both names: the acquisition provider reads YTDLP_PROXY_URL, the live
  // resolver historically read YTDLP_PROXY. Children also get the standard
  // http(s)_proxy variables (see childEgressEnv) so ffmpeg and ffprobe cannot
  // fetch a resolved URL around the guard.
  process.env.YTDLP_PROXY_URL = egressGuard.url;
  process.env.YTDLP_PROXY = egressGuard.url;
  process.env.VIRACUT_EGRESS_URL = egressGuard.url;
} else if (egressGuard?.unavailable) {
  // Fail closed: no guard and no operator proxy means media egress must stop
  // rather than silently run direct.
  process.env.VIRACUT_EGRESS_BLOCKED = '1';
}

const acquisitionService = new VideoAcquisitionService({
  storageOptions: {
    baseDir: path.join(DATA_DIR, 'tmp-acquisition'),
  },
  budgetOptions: {
    maxConcurrentJobs: Math.max(1, Number(process.env.ACQUISITION_MAX_CONCURRENT || 2) || 2),
    maxDurationSec: Number(process.env.ACQUISITION_MAX_DURATION_SEC || 7200) || 7200,
    maxFileSizeBytes: Number(process.env.ACQUISITION_MAX_FILE_BYTES || 500 * 1024 * 1024) || (500 * 1024 * 1024),
    maxMonthlyBytes: ACQUISITION_BUDGET_CAP.value,
    periodStart: process.env.ACQUISITION_PERIOD_START || null,
    periodDays: ACQUISITION_PERIOD_DAYS,
  },
  ytdlpOptions: {
    ytdlpPath: process.env.YTDLP_PATH || 'yt-dlp',
    timeoutMs: Number(process.env.ACQUISITION_TIMEOUT_MS || 300000) || 300000,
    formatSelector: DEFAULT_ACQUISITION_FORMAT,
  },
  mediaValidatorOptions: {
    requireAudio: false,
  },
});
// Split acquisition (2026-11-27): when ACQUISITION_REMOTE_URL is set, the
// download can run on another free host whose egress YouTube accepts, while
// this instance keeps the UI, Whisper and ffmpeg. ACQUISITION_PROVIDER=remote
// makes it the default leg; the local yt-dlp provider stays registered, so
// deleting that one env var (the rollback) puts local yt-dlp back first.
if (process.env.ACQUISITION_REMOTE_URL) {
  acquisitionService.providers.register(
    'remote',
    new RemoteAcquisitionProvider({
      baseUrl: process.env.ACQUISITION_REMOTE_URL,
      token: process.env.ACQUISITION_REMOTE_TOKEN || '',
      timeoutMs: Number(process.env.ACQUISITION_TIMEOUT_MS || 300000) || 300000,
      maxFileSizeBytes: Number(process.env.ACQUISITION_MAX_FILE_BYTES || 500 * 1024 * 1024) || (500 * 1024 * 1024),
    }),
  );
  console.log(`[acquisition] remote provider registered: ${process.env.ACQUISITION_REMOTE_URL}`);
}
if (process.env.LOW_MEMORY === '1') {
  acquisitionService.providers.register(
    'ytdlp_lowmem',
    new YtdlpProvider({
      ytdlpPath: process.env.YTDLP_PATH || 'yt-dlp',
      timeoutMs: Number(process.env.ACQUISITION_TIMEOUT_MS || 300000) || 300000,
      formatSelector: LOW_MEM_FALLBACK_FORMAT,
    }),
  );
}
function loadAcquisitionQuota() {
  try {
    let saved = null;
    if (fs.existsSync(ACQUISITION_QUOTA_FILE)) {
      saved = JSON.parse(fs.readFileSync(ACQUISITION_QUOTA_FILE, 'utf8'));
    }
    // Period anchor (infra mission P3): env wins; otherwise reuse the
    // persisted anchor; on the very first boot anchor today and persist
    // it immediately so the window is stable across restarts. A legacy
    // (pre-P3) quota file has no anchor and a calendar key that cannot
    // match the anchored window, so its count does not carry over — the
    // worker-side ledger is the enforcement of record in remote mode.
    if (!process.env.ACQUISITION_PERIOD_START) {
      const anchor = saved?.periodStart || new Date().toISOString().slice(0, 10);
      acquisitionService.budget.setPeriodAnchor(anchor, ACQUISITION_PERIOD_DAYS);
      if (!saved?.periodStart) persistAcquisitionQuota();
    }
    if (!saved) return;
    const currentKey = acquisitionService.budget._getMonthKey();
    if (saved.currentMonthKey === currentKey && Number.isFinite(Number(saved.monthlyBytesUsed))) {
      acquisitionService.budget.currentMonthKey = currentKey;
      acquisitionService.budget.monthlyBytesUsed = Math.max(0, Number(saved.monthlyBytesUsed));
    }
  } catch (err) {
    console.warn('[acquisition] Could not load quota file:', err.message);
  }
}
function persistAcquisitionQuota() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    const stats = acquisitionService.budget.getStats();
    const payload = {
      currentMonthKey: stats.currentMonthKey,
      monthlyBytesUsed: stats.monthlyBytesUsed,
      maxMonthlyBytes: stats.maxMonthlyBytes,
      periodStart: stats.periodStart,
      periodDays: stats.periodDays,
      updatedAt: new Date().toISOString(),
    };
    fs.writeFileSync(ACQUISITION_QUOTA_FILE, JSON.stringify(payload, null, 2), 'utf8');
    persister.sync('acquisition-quota.json', payload);
  } catch (err) {
    console.warn('[acquisition] Could not persist quota file:', err.message);
  }
}
// OAuth state entries carry a 10-minute expiry that is enforced on read;
// abandoned flows would otherwise accumulate forever. Sweep expired
// entries opportunistically whenever a new state is minted.
function sweepExpiredStates(map, getExp) {
  if (map.size < 50) return;
  const now = Date.now();
  for (const [k, v] of map) if (getExp(v) <= now) map.delete(k);
}
const oauthStates = new Map();
const twitchOauthStates = new Map();
const twitchClipCooldowns = new Map();
const twitchStore = createTwitchStore({ file: path.join(DATA_DIR, 'twitch-tokens.json'), persister });
// EventSub (MM-705): handler is fully inert while TWITCH_EVENTSUB_SECRET is
// unset — eventsubConfig().enabled is false and the handler answers 404 to
// every delivery, so this mount changes no behaviour until the owner sets
// the secret in the server environment.
const eventsubStateStore = createCreatorStateStore({ file: path.join(DATA_DIR, 'twitch-creators.json'), persister });
const eventsubHandler = createEventSubHandler({ secret: eventsubConfig().secret, stateStore: eventsubStateStore });
function twitchRedirectUriFor(req) {
  const envUri = twitchConfig().redirectUri;
  if (envUri) return envUri;
  const proto = req?.headers?.['x-forwarded-proto'] || (process.env.RENDER ? 'https' : 'http');
  const host = req?.headers?.host;
  if (host && (GOOGLE_OAUTH_HOSTS.has(host) || host.startsWith('localhost') || host.startsWith('127.0.0.1'))) {
    return `${proto}://${host}/api/twitch/callback`;
  }
  return 'http://localhost:3001/api/twitch/callback';
}
function twitchClientFor(req) {
  const cfg = twitchConfig();
  return createTwitchClient({ clientId: cfg.clientId, clientSecret: cfg.clientSecret, redirectUri: twitchRedirectUriFor(req) });
}
const twitchAutoClipper = createTwitchAutoClipper({
  makeClip: async (userId) => {
    const client = twitchClientFor(null);
    const rec = await freshRecord(client, twitchStore, userId);
    if (!rec) throw new Error('Twitch is not connected.');
    const made = await client.createClip(rec.accessToken, rec.twitchId);
    twitchStore.addClipId(userId, made.clipId);
    return made;
  },
});
// Limited release. Stored OAuth grants and legacy ad flags are not launch approval.
const googleVerified = false;
const adsVerified = false;
const DRIVE_TOKEN_FILE = path.join(DATA_DIR, 'google-drive-token.json');
const DRIVE_FOLDER_NAME = 'ClipStream AI';
const authOauthStates = new Map();
const processJobs = new Map();
// Duplicate-submission protection: an identical async URL job (same
// user, URL and settings) that is already waiting/running is returned
// to the second submitter instead of starting a second pipeline that
// would download and transcribe the same video twice.
const activeJobKeys = new Map();
function forgetProcessJob(jobId) {
  processJobs.delete(jobId);
  for (const [k, v] of activeJobKeys) if (v === jobId) activeJobKeys.delete(k);
}
const gzipCache = new Map();

// ─── Heavy-pipeline memory gate ─────────────────────────────────────────────
// Root cause of the Nov 2026 Render memory-limit restarts (5 in 3 days):
// process jobs were unbounded. One pipeline — Node + the face-analysis
// Python worker + ffmpeg — peaks near the 512 MB hosted cap on its own;
// two overlapping pipelines (or one pipeline plus an export's face
// analysis) exceed it and the platform kills the process. Media transfers
// already stream end-to-end (acquisition, render worker, uploads), so the
// fix is admission control, not buffering: hosted runs serialize heavy
// pipelines FIFO and extra jobs queue with a visible status instead of
// piling into RAM. Local installs keep parallel throughput. The limit is
// HEAVY_JOB_LIMIT when set, else 1 on hosted (RENDER / LOW_MEMORY), else 4.
const HEAVY_JOB_LIMIT = (() => {
  const fromEnv = parseInt(process.env.HEAVY_JOB_LIMIT || '', 10);
  if (Number.isFinite(fromEnv) && fromEnv >= 1) return Math.min(fromEnv, 16);
  return (process.env.RENDER === 'true' || process.env.LOW_MEMORY === '1') ? 1 : 4;
})();
let heavyActive = 0;
const heavyWaiters = [];
const heavySlotContext = new AsyncLocalStorage();
// Queue cap: an unbounded FIFO turns a traffic burst (or abandoned
// browser tabs) into a pile of stale jobs that each eventually burn a
// full pipeline. Beyond this many waiting jobs, new heavy work is
// rejected with a clear "server busy" instead of queueing forever.
const HEAVY_QUEUE_MAX = (() => {
  const fromEnv = parseInt(process.env.HEAVY_QUEUE_MAX || '', 10);
  if (Number.isFinite(fromEnv) && fromEnv >= 0) return Math.min(fromEnv, 64);
  return 8;
})();
function heavyQueueFullError() {
  const err = new Error('Server busy — too many videos are already in the queue. Please try again in a few minutes.');
  err.code = 'HEAVY_QUEUE_FULL';
  return err;
}
function heavySnapshot() {
  return { limit: HEAVY_JOB_LIMIT, active: heavyActive, queued: heavyWaiters.length, queueMax: HEAVY_QUEUE_MAX };
}
function memorySnapshot() {
  const m = process.memoryUsage();
  return {
    rssMb: Math.round(m.rss / 1048576),
    heapUsedMb: Math.round(m.heapUsed / 1048576),
    externalMb: Math.round(m.external / 1048576),
  };
}
function acquireHeavySlot() {
  if (heavyActive < HEAVY_JOB_LIMIT) { heavyActive++; return Promise.resolve(); }
  return new Promise((resolve) => heavyWaiters.push(resolve));
}
function releaseHeavySlot() {
  const next = heavyWaiters.shift();
  if (next) { next(); return; }
  heavyActive = Math.max(0, heavyActive - 1);
}
const HEAVY_QUEUE_MESSAGE = 'In queue — another video is processing right now. Yours starts automatically.';
// Runs fn holding one heavy slot. hooks.onQueued fires (once) when the
// caller actually has to wait, so job state can show an honest "queued"
// message; hooks.onAcquired fires when the slot is granted.
async function withHeavySlot(fn, hooks = {}) {
  // Re-entrant within the same async work chain: a helper stage that calls
  // withHeavySlot while its caller already holds the slot must not deadlock
  // waiting for itself, and must not release the caller's slot early.
  const held = heavySlotContext.getStore();
  if (held?.active) return await fn();
  if (heavyActive >= HEAVY_JOB_LIMIT) {
    if (heavyWaiters.length >= HEAVY_QUEUE_MAX) throw heavyQueueFullError();
    try { hooks.onQueued?.(); } catch { /* status hint only */ }
  }
  await acquireHeavySlot();
  const token = { active: true };
  try { hooks.onAcquired?.(); } catch { /* status hint only */ }
  const startedAt = Date.now();
  try {
    return await heavySlotContext.run(token, () => fn());
  } finally {
    token.active = false;
    releaseHeavySlot();
    const mem = memorySnapshot();
    console.log(`[memory] heavy slot released after ${Math.round((Date.now() - startedAt) / 1000)}s — rss ${mem.rssMb} MB, heap ${mem.heapUsedMb} MB, heavy ${heavySnapshot().active} active / ${heavySnapshot().queued} queued`);
  }
}
// Watchdog line for the host logs: if RSS still climbs past the warn mark
// with the gate in place, the next investigation has numbers, not guesses.
setInterval(() => {
  const mem = memorySnapshot();
  if (mem.rssMb >= 400) {
    const heavy = heavySnapshot();
    console.warn(`[memory] WARN rss ${mem.rssMb} MB, heap ${mem.heapUsedMb} MB, external ${mem.externalMb} MB, heavy ${heavy.active} active / ${heavy.queued} queued, processJobs ${processJobs.size}`);
  }
}, 60_000).unref();
const PROCESS_JOBS_FILE = path.join(DATA_DIR, 'process-jobs.json');
// Processing jobs run in memory, but their public state is snapshotted to
// disk (and to Postgres via the persister) on every transition, so a server
// restart — a deploy or a memory-limit restart — no longer makes a
// customer's status poll hang on a job that silently vanished.
function persistProcessJobs() {
  try {
    const now = Date.now();
    const snapshot = [...processJobs.values()]
      .filter(j => now - (j.createdAt || 0) < 60 * 60 * 1000)
      .map(j => {
        const out = { jobId: j.jobId, userId: j.userId, status: j.status, createdAt: j.createdAt };
        if (j.result) out.result = j.result;
        if (j.error) out.error = j.error;
        if (j.message) out.message = j.message;
        if (j.retryCount) out.retryCount = j.retryCount;
        return out;
      });
    writeJsonFile(PROCESS_JOBS_FILE, snapshot);
    persister.sync('process-jobs.json', snapshot);
  } catch {}
}
function restoreProcessJobs() {
  try {
    const saved = readJsonFile(PROCESS_JOBS_FILE, []);
    if (!Array.isArray(saved)) return;
    const now = Date.now();
    let restored = 0;
    for (const j of saved) {
      if (!j?.jobId || now - (j.createdAt || 0) > 60 * 60 * 1000) continue;
      if (j.status === 'done') {
        const rel = String(j.result?.videoUrl || '').replace(/^\//, '');
        if (!rel || !fs.existsSync(path.join(PUBLIC_DIR, rel))) {
          processJobs.set(j.jobId, { jobId: j.jobId, userId: j.userId, status: 'error', createdAt: j.createdAt,
            error: 'This video finished processing just before a server restart, but its file did not survive. Please submit the link again.' });
        } else {
          processJobs.set(j.jobId, j);
        }
      } else if (j.status === 'error') {
        processJobs.set(j.jobId, j);
      } else {
        // Was running/waiting when the server stopped: the work is gone,
        // so say so plainly instead of polling forever. Processing is
        // free — credits are only charged at export time.
        processJobs.set(j.jobId, { jobId: j.jobId, userId: j.userId, status: 'error', createdAt: j.createdAt,
          error: 'The server restarted while this video was processing. Please submit the link again — processing is free and no credits were charged.' });
      }
      const ttl = setTimeout(() => processJobs.delete(j.jobId), 60 * 60 * 1000);
      ttl.unref?.();
      restored++;
    }
    if (restored) console.log(`[jobs] Restored ${restored} processing job record(s) after restart.`);
  } catch {}
}
// YouTube sometimes refuses downloads from server IPs ("sign in to confirm
// you're not a bot"). Customers must never see that raw error or any mention
// of cookies: the job waits and retries in the background instead, and any
// error that does reach a customer is rewritten into a plain message. The
// real error stays in the server logs only.
const BOTWALL_RE = /not a bot|sign in to confirm|pass cookies|requires sign-in|cookies\.txt|YOUTUBE_COOKIES/i;
const BOTWALL_PUBLIC_MESSAGE = 'YouTube is not releasing this video to the server. No credits were spent. Upload a video you can use or paste a direct HTTPS media link.';
function isBotwallError(err) {
  return !!err && (err.code === 'YT_BOTWALL' || err.code === ERROR_CODES.BOTWALL || BOTWALL_RE.test(String(err.message || '')));
}
function publicErrorMessage(err) {
  if (isBotwallError(err)) return BOTWALL_PUBLIC_MESSAGE;
  const message = String(err?.message || 'Processing failed.');
  if (err instanceof AcquisitionError || /yt[_-]dlp|^ERROR:|Traceback \(most recent call|Command failed:/im.test(message)) {
    const diagnostic = message.replace(/https?:\/\/[^\s]+/gi, '[URL]').replace(/(?:--cookies|--password|--proxy)\s+\S+/gi, '[redacted]');
    console.warn('[media acquisition]', err?.code || 'download', diagnostic.slice(-1500));
    if (err?.code === ERROR_CODES.QUOTA_EXHAUSTED) return 'The import allowance has been reached. Try again after it resets.';
    if (err?.code === ERROR_CODES.INVALID_URL || err?.code === ERROR_CODES.SSRF_BLOCKED) return 'Choose a public HTTPS video link.';
    return 'The source could not be imported. Check that the video is publicly available or choose a video file.';
  }
  return message;
}
// There is no access-avoidance path left in this file: no Piped mirror, no
// GitHub fetch worker, no PO-token provider, no WARP egress. A refusal from a
// source is reported to the user as a refusal.
let driveFolderId = null;

// Load private local settings without exposing them through the public static directory.
const envFile = process.env.VIRACUT_ENV_FILE ?? path.join(ROOT_DIR, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (match && !process.env[match[1]]) process.env[match[1]] = match[2].replace(/^['"]|['"]$/g, '');
  }
}

// Hosted Groq posture: when a key exists on a hosted memory profile, default
// to the cloud-only route so an outage returns a clean Groq error instead of
// attempting an unavailable local Whisper fallback inside the 512 MB image.
if (!process.env.CLIPSTREAM_ASR_BACKEND && isHostedMemoryPosture(process.env) && String(process.env.GROQ_API_KEY || '').trim()) {
  process.env.CLIPSTREAM_ASR_BACKEND = 'groq';
}
const asrCoordinator = createAsrOrchestrator({ maxConcurrent: resolveAsrConcurrency(process.env) });
const PYTHON_EXE = pythonExecutablePath();
function runPythonJson(scriptPath, args, timeout = 3600000, signal) {
  const exec = () => new Promise((resolve, reject) => {
    const cp = execFile(PYTHON_EXE, [scriptPath, ...args.map(String)], {
      timeout, signal, maxBuffer: 64 * 1024 * 1024, windowsHide: true,
    }, (err, stdout, stderr) => {
      if (err) return reject(new Error((stderr || err.message).slice(-2400)));
      try { resolve(JSON.parse(stdout)); }
      catch (parseError) { reject(new Error(`Local media worker returned invalid JSON: ${parseError.message}`)); }
    });
    try { if (cp && cp.pid) os.setPriority(cp.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch {}
  });
  return path.basename(String(scriptPath || '')) === 'asr_worker.py'
    ? asrCoordinator.runTask(exec)
    : exec();
}

[DOWNLOADS_DIR, EXPORTS_DIR].forEach(dir => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

// The free demo's video assets are stored in the repo as base64 text (the
// deploy pipeline cannot carry binary files); materialize the real .mp4
// files once at boot. Guarded so a failure here can never block startup.
// The .b64 seeds live under server/assets/ — NOT under public/ — so the
// encoded duplicates are never statically downloadable (P8 fix; they were
// 5.5 MB of web-reachable duplicates of the demo videos).
try {
  const demoSeedDir = path.join(__dirname, 'assets', 'demo');
  const demoDir = path.join(PUBLIC_DIR, 'demo');
  if (fs.existsSync(demoSeedDir)) {
    if (!fs.existsSync(demoDir)) fs.mkdirSync(demoDir, { recursive: true });
    for (const name of fs.readdirSync(demoSeedDir)) {
      if (!name.endsWith('.mp4.b64')) continue;
      const target = path.join(demoDir, name.slice(0, -4));
      const encoded = fs.readFileSync(path.join(demoSeedDir, name), 'utf8').trim();
      const expectedBytes = Math.floor(encoded.length * 3 / 4);
      if (!fs.existsSync(target) || Math.abs(fs.statSync(target).size - expectedBytes) > 2) {
        fs.writeFileSync(target, Buffer.from(encoded, 'base64'));
      }
    }
  }
} catch (err) { console.warn('Demo asset materialization skipped:', err.message); }

// Google OAuth redirect URIs must match the domain the user is actually on:
// deriving from the request host (for known app hosts) keeps sign-in on
// clipvoro.net instead of bouncing to the legacy domain pinned in env.
const GOOGLE_OAUTH_HOSTS = new Set(['clipvoro.net', 'www.clipvoro.net', 'viracut.dpdns.org', 'viracut-fyyq.onrender.com']);
function googleRedirectUriFor(req) {
  const proto = (req && (req.headers['x-forwarded-proto'] || (process.env.RENDER ? 'https' : 'http'))) || 'https';
  const host = req && req.headers.host;
  if (host && (GOOGLE_OAUTH_HOSTS.has(host) || host.startsWith('localhost') || host.startsWith('127.0.0.1'))) {
    return `${proto}://${host}/drive/callback`;
  }
  return process.env.GOOGLE_REDIRECT_URI || (host ? `${proto}://${host}/drive/callback` : 'http://localhost:3001/drive/callback');
}

function driveOAuthClient(req) {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  const redirectUri = req ? googleRedirectUriFor(req) : (process.env.GOOGLE_REDIRECT_URI || 'http://localhost:3001/drive/callback');
  if (!clientId || !clientSecret) throw new Error('Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in the server environment first.');
  return { clientId, clientSecret, redirectUri };
}

async function driveAccessToken() {
  if (!googleVerified || !fs.existsSync(DRIVE_TOKEN_FILE)) return null;
  const credentials = driveOAuthClient();
  const tokens = JSON.parse(fs.readFileSync(DRIVE_TOKEN_FILE, 'utf8'));
  if (tokens.access_token && Number(tokens.expires_at) > Date.now() + 60000) return tokens.access_token;
  if (!tokens.refresh_token) throw new Error('Google Drive authorization expired. Connect Drive again.');
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: credentials.clientId, client_secret: credentials.clientSecret, refresh_token: tokens.refresh_token, grant_type: 'refresh_token' })
  });
  const renewed = await response.json();
  if (!response.ok) throw new Error(renewed.error_description || 'Could not refresh Google Drive authorization.');
  const saved = { ...tokens, ...renewed, refresh_token: renewed.refresh_token || tokens.refresh_token, expires_at: Date.now() + Number(renewed.expires_in || 3600) * 1000 };
  fs.writeFileSync(DRIVE_TOKEN_FILE, JSON.stringify(saved, null, 2));
  persister.sync('google-drive-token.json', saved);
  return saved.access_token;
}

async function driveUpload(filePath, mimeType = 'video/mp4') {
  const token = await driveAccessToken();
  if (!token) return null;
  const request = async (url, options = {}) => {
    const response = await fetch(url, { ...options, headers: { Authorization: `Bearer ${token}`, ...(options.headers || {}) } });
    if (!response.ok) throw new Error(`Google Drive API error (${response.status}): ${(await response.text()).slice(0, 300)}`);
    return response;
  };
  if (!driveFolderId) {
    const query = encodeURIComponent(`name='${DRIVE_FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`);
    const listed = await (await request(`https://www.googleapis.com/drive/v3/files?q=${query}&fields=files(id)&pageSize=1`)).json();
    driveFolderId = listed.files?.[0]?.id;
    if (!driveFolderId) {
      const made = await (await request('https://www.googleapis.com/drive/v3/files?fields=id', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: DRIVE_FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder' }) })).json();
      driveFolderId = made.id;
    }
  }
  const size = fs.statSync(filePath).size;
  const init = await request('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,webViewLink,size', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Upload-Content-Type': mimeType, 'X-Upload-Content-Length': String(size) },
    body: JSON.stringify({ name: path.basename(filePath), parents: [driveFolderId] })
  });
  const sessionUrl = init.headers.get('location');
  if (!sessionUrl) throw new Error('Google Drive did not return a resumable upload URL.');
  const chunkSize = 8 * 1024 * 1024;
  let uploaded = 0;
  let result = null;
  while (uploaded < size) {
    const end = Math.min(size, uploaded + chunkSize);
    const chunk = Buffer.allocUnsafe(end - uploaded);
    const fd = fs.openSync(filePath, 'r');
    try { fs.readSync(fd, chunk, 0, chunk.length, uploaded); } finally { fs.closeSync(fd); }
    const response = await fetch(sessionUrl, { method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Length': String(chunk.length), 'Content-Range': `bytes ${uploaded}-${end - 1}/${size}` }, body: chunk });
    if (response.status !== 308 && !response.ok) throw new Error(`Google Drive upload failed (${response.status}): ${(await response.text()).slice(0, 300)}`);
    uploaded = end;
    if (response.status !== 308) result = await response.json();
  }
  // The whole file just left this process for Google Drive: on Render
  // that is outbound bandwidth, so it belongs in the meter (exact size).
  recordEgress({ cls: 'drive-upload', bytes: size });
  return { id: result?.id, name: result?.name || path.basename(filePath), url: result?.webViewLink || `https://drive.google.com/file/d/${result?.id}/view` };
}

// ─── Brand kit, share links, scheduler, workspaces (ScaleReach parity) ──────
const BRAND_FILE = path.join(DATA_DIR, 'brand.json');
const BRAND_LOGO_PATH = path.join(DATA_DIR, 'brand-logo.png');
const SCHEDULE_FILE = path.join(DATA_DIR, 'schedule.json');
const WORKSPACES_FILE = path.join(DATA_DIR, 'workspaces.json');
function readJsonFile(file, fallback) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } }
function writeJsonFile(file, value) {
  // Atomic write-rename (durability audit MM-1202): a direct write can
  // leave a torn file if the process dies mid-write, and every reader of
  // these stores treats unparseable JSON as "empty", silently losing the
  // record. Same pattern as billing/auth/bandwidth stores.
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}
function loadBrand() { return readJsonFile(BRAND_FILE, { name: '', color: '#7C3AED', logo: false }); }
function hexToAssColor(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''));
  if (!m) return '&H00FFFFFF&';
  const n = parseInt(m[1], 16);
  const h2 = v => v.toString(16).padStart(2, '0').toUpperCase();
  return `&H00${h2(n & 255)}${h2((n >> 8) & 255)}${h2((n >> 16) & 255)}&`;
}
// Public share link for an exported clip, through the user's own Drive:
// upload (or reuse) the file, open it to anyone-with-the-link, return the URL.
async function driveShareLink(filePath) {
  const file = await driveUpload(filePath).catch(() => null);
  if (!file?.id) return null;
  const token = await driveAccessToken();
  if (!token) return null;
  const response = await fetch(`https://www.googleapis.com/drive/v3/files/${file.id}/permissions`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ role: 'reader', type: 'anyone' })
  });
  if (!response.ok) throw new Error(`Drive share failed (${response.status})`);
  return file.url;
}
// Real YouTube upload through the app's Google connection (needs the
// youtube.upload scope — added to the connect flow; until Google verifies
// the app, YouTube may keep uploads from it private).
async function youtubeUpload(filePath, meta) {
  const token = await driveAccessToken();
  if (!token) throw new Error('Google is not connected. Connect Google first.');
  const size = fs.statSync(filePath).size;
  const init = await fetch('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-Upload-Content-Type': 'video/mp4', 'X-Upload-Content-Length': String(size) },
    body: JSON.stringify({ snippet: { title: String(meta.title || 'ClipStream clip').slice(0, 100), description: String(meta.description || ''), tags: ['shorts', 'clipstream'], categoryId: '22' }, status: { privacyStatus: 'public', selfDeclaredMadeForKids: false } })
  });
  if (!init.ok) throw new Error(`YouTube upload could not start (${init.status}): ${(await init.text()).slice(0, 200)}`);
  const sessionUrl = init.headers.get('location');
  const response = await fetch(sessionUrl, { method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Length': String(size) }, body: fs.readFileSync(filePath) });
  if (!response.ok) throw new Error(`YouTube upload failed (${response.status}): ${(await response.text()).slice(0, 200)}`);
  const video = await response.json();
  return { id: video.id, url: `https://youtube.com/shorts/${video.id}`, privacy: video.status?.privacyStatus || 'public' };
}
const scheduleInFlight = new Set();
async function processSchedule() {
  const items = readJsonFile(SCHEDULE_FILE, []);
  let changed = false;
  for (const item of items) {
    if (item.status !== 'queued' || scheduleInFlight.has(item.id) || new Date(item.at).getTime() > Date.now()) continue;
    const filePath = path.join(EXPORTS_DIR, path.basename(item.filename || ''));
    changed = true;
    if (!fs.existsSync(filePath)) { item.status = 'failed'; item.result = 'The clip file is missing from exports.'; continue; }
    if (googleVerified && item.platform === 'youtube') {
      scheduleInFlight.add(item.id);
      try {
        const r = await youtubeUpload(filePath, item);
        item.status = 'posted'; item.result = r.url; item.privacy = r.privacy;
      } catch (err) { item.status = 'failed'; item.result = String(err.message).slice(0, 240); }
      finally { scheduleInFlight.delete(item.id); }
    } else {
      // Instagram/TikTok posting APIs sit behind platform app reviews that a
      // local app cannot pass; the honest behaviour is a due reminder.
      item.status = 'manual';
      item.result = 'Due now. Auto-posting to this platform needs its app review, so download the clip and post it.';
    }
  }
  if (changed) writeJsonFile(SCHEDULE_FILE, items);
  return items;
}
// ── Smart auto cleanup ─────────────────────────────────────────────────────
// Keeps the folders that fill up (downloaded sources, live buffers, exports)
// from eating the disk — and from churning Drive sync. Conservative by
// design: nothing younger than 10 minutes is touched, a clip a queued post
// still needs is protected, a live session that is still recording (its
// newest segment is fresh) is never touched, and only the app's own media
// folders are ever cleaned — settings, brand kit and tokens are off-limits.
const CLEANUP_FILE = path.join(DATA_DIR, 'cleanup.json');
const REACTIONS_DIR = path.join(DATA_DIR, 'reactions');
const CLEANUP_DEFAULTS = { enabled: true, sourceHours: 48, exportDays: 30, exportMaxMB: 2048, liveHours: 12, previewDays: 7, lastRun: null };
function loadCleanupSettings() { return { ...CLEANUP_DEFAULTS, ...readJsonFile(CLEANUP_FILE, {}) }; }
function dirStats(dir) {
  let files = 0, bytes = 0;
  if (!fs.existsSync(dir)) return { files, bytes };
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { const s = dirStats(p); files += s.files; bytes += s.bytes; }
    else { try { const st = fs.statSync(p); files++; bytes += st.size; } catch {} }
  }
  return { files, bytes };
}
function newestMtimeMs(dir) {
  let newest = 0;
  if (!fs.existsSync(dir)) return 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) newest = Math.max(newest, newestMtimeMs(p));
    else { try { newest = Math.max(newest, fs.statSync(p).mtimeMs); } catch {} }
  }
  return newest;
}
function storageStats() {
  const sources = { files: 0, bytes: 0 };
  const live = { dirs: 0, bytes: 0 };
  if (fs.existsSync(DOWNLOADS_DIR)) {
    for (const e of fs.readdirSync(DOWNLOADS_DIR, { withFileTypes: true })) {
      const p = path.join(DOWNLOADS_DIR, e.name);
      if (e.isDirectory() && e.name.startsWith('live-')) { live.dirs++; live.bytes += dirStats(p).bytes; }
      else if (!e.isDirectory()) { try { const st = fs.statSync(p); sources.files++; sources.bytes += st.size; } catch {} }
    }
  }
  const exportsStats = dirStats(EXPORTS_DIR);
  return { sources, live, exports: exportsStats, totalBytes: sources.bytes + live.bytes + exportsStats.bytes };
}
let cleanupRunning = false;
function runCleanup() {
  if (cleanupRunning) return { skipped: 'already running', removed: 0, freedBytes: 0 };
  cleanupRunning = true;
  const settings = loadCleanupSettings();
  const now = Date.now();
  const GRACE_MS = 10 * 60 * 1000;
  let removed = 0, freedBytes = 0;
  const drop = (p, isDir) => {
    try {
      const size = isDir ? dirStats(p).bytes : fs.statSync(p).size;
      if (isDir) fs.rmSync(p, { recursive: true, force: true }); else fs.unlinkSync(p);
      removed++; freedBytes += size;
    } catch {}
  };
  try {
    // 1) Downloaded / uploaded source videos past their retention.
    if (settings.sourceHours > 0 && fs.existsSync(DOWNLOADS_DIR)) {
      const cutoff = now - settings.sourceHours * 3600 * 1000;
      for (const e of fs.readdirSync(DOWNLOADS_DIR, { withFileTypes: true })) {
        if (e.isDirectory()) continue;
        const p = path.join(DOWNLOADS_DIR, e.name);
        try { const st = fs.statSync(p); if (st.mtimeMs < cutoff && now - st.mtimeMs > GRACE_MS) drop(p, false); } catch {}
      }
    }
    // 2) Live buffers: a session folder whose newest segment is stale is a
    //    dead session (a recording one writes every ~30s). Stale per-clip
    //    work folders inside still-active sessions go too.
    if (settings.liveHours > 0 && fs.existsSync(DOWNLOADS_DIR)) {
      const cutoff = now - settings.liveHours * 3600 * 1000;
      for (const e of fs.readdirSync(DOWNLOADS_DIR, { withFileTypes: true })) {
        if (!e.isDirectory() || !e.name.startsWith('live-')) continue;
        const dir = path.join(DOWNLOADS_DIR, e.name);
        if (newestMtimeMs(dir) < cutoff) { drop(dir, true); continue; }
        for (const w of fs.readdirSync(dir, { withFileTypes: true })) {
          if (w.isDirectory() && w.name.startsWith('work-')) {
            const wp = path.join(dir, w.name);
            if (newestMtimeMs(wp) < now - 3600 * 1000) drop(wp, true);
          }
        }
      }
    }
    // 3) Exports: the retention planner (server/retention.js) decides —
    //    sidecars after a day, preview renditions after previewDays,
    //    exports after exportDays, then a size cap oldest-first — never
    //    a clip a queued scheduled post still needs, never anything
    //    younger than the grace window.
    if (fs.existsSync(EXPORTS_DIR)) {
      const protectedNames = new Set(readJsonFile(SCHEDULE_FILE, []).filter(i => i.status === 'queued').map(i => path.basename(i.filename || '')));
      const entries = fs.readdirSync(EXPORTS_DIR).map(name => {
        const p = path.join(EXPORTS_DIR, name);
        try { const st = fs.statSync(p); return st.isFile() ? { name, p, size: st.size, mtimeMs: st.mtimeMs } : null; } catch { return null; }
      }).filter(Boolean);
      const plan = planExportsRetention({
        entries,
        kindOf: (name) => { try { return mediaOwnership.record(`/exports/${name}`)?.kind || null; } catch { return null; } },
        protectedNames,
        now,
        settings: { ...settings, graceMs: GRACE_MS },
      });
      const byName = new Map(entries.map(e => [e.name, e]));
      for (const item of plan.delete) {
        const e = byName.get(item.name);
        if (e) drop(e.p, false);
      }
    }
    const result = { at: new Date().toISOString(), removed, freedBytes };
    writeJsonFile(CLEANUP_FILE, { ...settings, lastRun: result });
    if (removed) console.log(`🧹 Cleanup: removed ${removed} files, freed ${(freedBytes / 1048576).toFixed(1)} MB`);
    return result;
  } finally { cleanupRunning = false; }
}
// Silence removal for exports: find dead air (>0.9s under -38dB) in the clip
// window, keep a 0.15s breath at each silence, and remap the (clip-relative)
// caption timings onto the tightened cut. Returns null-safe via rejection —
// the export falls back to the plain render whenever a plan is not usable.
function planSilenceRemoval(inputVideo, startTime, duration, captions) {
  return new Promise((resolve, reject) => {
    execFile('ffprobe', ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'csv=p=0', inputVideo],
      { timeout: 30000, windowsHide: true }, (probeErr, probeOut) => {
        if (probeErr || !String(probeOut).trim()) return reject(new Error('no audio stream'));
        execFile('ffmpeg', ['-ss', String(startTime), '-t', String(duration), '-i', inputVideo, '-af', 'silencedetect=noise=-38dB:d=0.9', '-f', 'null', '-'],
          { timeout: 120000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
            if (err) return reject(err);
            const silences = [];
            let open = null;
            for (const line of String(stderr || '').split('\n')) {
              const s = /silence_start: ([\d.]+)/.exec(line);
              const e = /silence_end: ([\d.]+)/.exec(line);
              if (s) open = parseFloat(s[1]);
              if (e && open !== null) { silences.push([open, parseFloat(e[1])]); open = null; }
            }
            if (open !== null) silences.push([open, duration]);
            if (!silences.length) return reject(new Error('no long silences found'));
            const removed = silences.map(([s, e]) => [Math.min(e, s + 0.15), e]).filter(([s, e]) => e - s > 0.25);
            if (!removed.length) return reject(new Error('silences too short to matter'));
            const keeps = [];
            let cursor = 0;
            for (const [s, e] of removed) { if (s > cursor) keeps.push({ start: cursor, end: s }); cursor = Math.max(cursor, e); }
            if (cursor < duration) keeps.push({ start: cursor, end: duration });
            const clean = keeps.filter(k => k.end - k.start >= 0.35);
            const keptTotal = clean.reduce((a, k) => a + (k.end - k.start), 0);
            if (!clean.length || keptTotal < 8 || clean.length > 40) return reject(new Error('silence plan not usable'));
            const mapT = (t) => {
              let acc = 0;
              for (const k of clean) { if (t <= k.start) break; if (t < k.end) return acc + (t - k.start); acc += k.end - k.start; }
              return acc;
            };
            const remapped = [];
            for (const cue of captions) {
              const ns = mapT(Number(cue.start) || 0);
              const ne = mapT(Number(cue.end) || 0);
              if (ne > ns + 0.04) remapped.push({ ...cue, start: ns, end: ne });
            }
            if (!remapped.length) return reject(new Error('no captions survive the cut'));
            // `removed` rides along: the export cuts with single-pass
            // select/aselect over these intervals (drift-free joins).
            resolve({ keeps: clean, captions: remapped, removed: removed.filter(([s, e]) => e > s) });
          });
      });
  });
}
// Speech cleanup (D2): word-timestamp filler excision + pause compression
// as a non-destructive edit plan (server/speech-cleanup.js). VAD evidence
// comes from ffmpeg silencedetect over the clip window; when that pass is
// unavailable the plan falls back to word gaps alone. Returns the same
// {keeps, captions, removed} shape planSilenceRemoval produces, so the
// export renders it through the identical single-pass select/aselect cut.
// The full plan rides along as `cleanup` for stats/preview. Throws when a
// plan is not usable — the export then falls back to the plain render.
function planSpeechCleanup(inputVideo, startTime, duration, captions, cleanupConfig) {
  const build = (vadSilences) => {
    const plan = buildCleanupPlan({
      words: wordsFromKaraokeCues(captions),
      windowStart: 0, windowEnd: duration,
      config: cleanupConfig || {}, vadSilences,
    });
    if (!plan.enabled || !plan.removals.length) throw new Error('speech cleanup found nothing to remove');
    const keptTotal = plan.keeps.reduce((a, k) => a + (k.end - k.start), 0);
    if (!plan.keeps.length || keptTotal < 8 || plan.keeps.length > 40) throw new Error('speech cleanup plan not usable');
    const remapped = remapCueTimings(captions, plan);
    if (!remapped.length) throw new Error('no captions survive speech cleanup');
    return { keeps: plan.keeps, captions: remapped, removed: plan.removals.map(r => [r.start, r.end]), cleanup: plan };
  };
  return new Promise((resolve, reject) => {
    execFile('ffmpeg', ['-ss', String(startTime), '-t', String(duration), '-i', inputVideo, '-vn', '-af', 'silencedetect=noise=-38dB:d=0.5', '-f', 'null', '-'],
      { timeout: 120000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) { try { resolve(build(null)); } catch (e) { reject(e); } return; }
        try { resolve(build(parseSilenceDetect(stderr, duration))); } catch (e) { reject(e); }
      });
  });
}
// Filler loop for the split-screen (gameplay) template: the user's own
// public/assets/gameplay.mp4 wins; otherwise a generated animated loop.
const GAMEPLAY_FILE = path.join(PUBLIC_DIR, 'assets', 'gameplay.mp4');
const pendingFillerLoops = new Map();
const podcastGames = ['minecraft', 'subway-surfers', 'gta-v', 'cs2-surf', 'going-balls', 'trackmania', 'roblox'];
async function ensureFillerLoop(size = '1080x740', clipKey = '') {
  if (fs.existsSync(GAMEPLAY_FILE)) return GAMEPLAY_FILE;
  if (size === '1080x960') {
    const library = podcastGames.map(game => path.join(PUBLIC_DIR, 'assets', 'gameplay', game + '.mp4')).filter(file => fs.existsSync(file));
    if (library.length) {
      const seed = createHash('sha256').update(clipKey).digest().readUInt32BE();
      return library[seed % library.length];
    }
    // No gameplay library installed: fall through to the generated loop
    // below. This branch previously returned assets/sky-parkour.mp4, a
    // file that was never shipped, so every podcast render died opening
    // its second input ("Error opening input file .../sky-parkour.mp4:
    // No such file or directory") while framing and other templates —
    // which use this generated loop — rendered fine.
  }
  const generated = path.join(DATA_DIR, size === '1080x740' ? 'filler-loop.mp4' : `filler-loop-${size}.mp4`);
  if (fs.existsSync(generated)) return generated;
  if (pendingFillerLoops.has(generated)) return pendingFillerLoops.get(generated);
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const source = `gradients=s=${size}:c0=0x0ea5e9:c1=0x8b5cf6:c2=0xec4899:c3=0xf59e0b:speed=0.008`;
  const temp = path.join(DATA_DIR, `filler-${randomBytes(8).toString('hex')}.mp4`);
  const render = new Promise((resolve, reject) => {
    execFile('ffmpeg', ['-y', '-f', 'lavfi', '-i', source, '-t', '12', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', temp],
      { timeout: 120000, windowsHide: true }, err => err ? reject(err) : resolve());
  }).then(() => {
    fs.renameSync(temp, generated);
    return generated;
  }).finally(() => {
    pendingFillerLoops.delete(generated);
    fs.rmSync(temp, { force: true });
  });
  pendingFillerLoops.set(generated, render);
  return render;
}

function gameplayStatus() {
  const stat = fs.statSync(GAMEPLAY_FILE, { throwIfNoEntry: false });
  return { custom: !!stat, url: stat ? `/assets/gameplay.mp4?v=${stat.mtimeMs}` : null };
}

async function savePodcastGameplay(req) {
  const limit = 400 * 1024 * 1024;
  const tooLarge = () => Object.assign(new Error('Gameplay exceeds the 400 MB limit.'), { status: 413 });
  if (Number(req.headers['content-length']) > limit) { req.resume(); throw tooLarge(); }
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const temp = path.join(DATA_DIR, `gameplay-upload-${randomBytes(12).toString('hex')}.mp4`);
  const file = await fs.promises.open(temp, 'wx');
  try {
    let size = 0;
    try {
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > limit) { req.resume(); throw tooLarge(); }
        await file.writeFile(chunk);
      }
    } finally { await file.close(); }
    // Only accept a local MP4-family container with a real video stream.
    const duration = await new Promise((resolve, reject) => {
      execFile('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file', '-f', 'mov', '-select_streams', 'V:0', '-show_entries', 'stream=width,height:format=duration', '-of', 'json', temp],
        { timeout: 30000, windowsHide: true }, (err, stdout) => {
          let info;
          try { info = JSON.parse(stdout); } catch {}
          const seconds = Number(info?.format?.duration);
          if (err || !info?.streams?.[0]?.width || !info.streams[0].height || !Number.isFinite(seconds) || seconds <= 0) {
            reject(Object.assign(new Error('Choose an MP4 with a readable video track and duration.'), { status: 422 }));
          } else resolve(seconds);
        });
    });
    fs.mkdirSync(path.dirname(GAMEPLAY_FILE), { recursive: true });
    fs.renameSync(temp, GAMEPLAY_FILE);
    return { ...gameplayStatus(), duration };
  } finally { fs.rmSync(temp, { force: true }); }
}

const MIME_TYPES = {
  '.ttf': 'font/ttf',
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'application/javascript',
  '.json': 'application/json',
  '.txt': 'text/plain',
  '.xml': 'application/xml',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.vtt': 'text/vtt',
  '.zip': 'application/zip',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json'
};

// ─── Live SSE Broadcast ──────────────────────────────────────────────────────
const sseClients = new Set();
function broadcastSSE(type, data) {
  const payload = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of sseClients) client.write(payload);
}
// Real live clipping lives in server/live.js (rolling-buffer recording,
// loudness peak detection, captioned exports) and broadcasts over this SSE bus.

// ─── Extract YouTube ID ───────────────────────────────────────────────────────
function extractYouTubeId(url) {
  if (!url) return null;
  const m = url.match(/(?:youtu\.be\/|youtube\.com\/(?:embed\/|v\/|watch\?v=|watch\?.+&v=|shorts\/|live\/))([\w-]{11})/);
  return m ? m[1] : null;
}

// ─── VTT Parser ───────────────────────────────────────────────────────────────
function parseVTT(content) {
  const cues = [];
  if (!content) return cues;
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const timeRegex = /(?:(\d{2}):)?(\d{2}):(\d{2})[.,](\d{3})\s*-->\s*(?:(\d{2}):)?(\d{2}):(\d{2})[.,](\d{3})/;
  const tagTimeRegex = /<((?:\d{2}:)?\d{2}:\d{2}[.,]\d{3})>/g;
  const stampToSeconds = (stamp) => {
    const parts = stamp.replace(',', '.').split(':').map(Number);
    return parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : parts[0] * 60 + parts[1];
  };
  // YouTube VTT carries real per-word timings as inline <00:00:01.200> tags.
  // Keep them: guessing word timing by evenly splitting a cue drifts off lip sync.
  const finalizeCue = (cue) => {
    const chunks = cue.timedChunks || [];
    delete cue.timedChunks;
    if (chunks.length) {
      const words = [];
      for (let i = 0; i < chunks.length; i++) {
        const chunkStart = chunks[i].start;
        const chunkEnd = i + 1 < chunks.length ? chunks[i + 1].start : cue.end;
        const tokens = chunks[i].text.split(/\s+/).filter(Boolean);
        if (!tokens.length || !(chunkEnd > chunkStart)) continue;
        const weights = tokens.map(t => Math.max(2, t.length + 1));
        const total = weights.reduce((a, b) => a + b, 0);
        let cursor = chunkStart;
        tokens.forEach((text, j) => {
          const next = j === tokens.length - 1 ? chunkEnd : cursor + (chunkEnd - chunkStart) * weights[j] / total;
          words.push({ text, start: Math.round(cursor * 1000) / 1000, end: Math.round(next * 1000) / 1000 });
          cursor = next;
        });
      }
      if (words.length) cue.words = words;
    }
    return cue;
  };

  let currentCue = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith('WEBVTT') || line.startsWith('NOTE') || line.startsWith('Kind:') || line.startsWith('Language:')) {
      continue;
    }
    const match = line.match(timeRegex);
    if (match) {
      if (currentCue && currentCue.text) cues.push(finalizeCue(currentCue));
      const startH = parseInt(match[1] || '0', 10);
      const startM = parseInt(match[2], 10);
      const startS = parseInt(match[3], 10);
      const startMs = parseInt(match[4], 10);
      const startTime = startH * 3600 + startM * 60 + startS + startMs / 1000;

      const endH = parseInt(match[5] || '0', 10);
      const endM = parseInt(match[6], 10);
      const endS = parseInt(match[7], 10);
      const endMs = parseInt(match[8], 10);
      const endTime = endH * 3600 + endM * 60 + endS + endMs / 1000;

      currentCue = { start: startTime, end: endTime, text: '', timedChunks: [] };
    } else if (currentCue) {
      const noCTags = line.replace(/<\/?c[^>]*>/g, '');
      let foundTag = false;
      for (const tagMatch of noCTags.matchAll(tagTimeRegex)) {
        if (!foundTag) {
          // Only text before the first tag is untimed; later "before" text is
          // the previous tag's chunk, already captured below.
          const before = noCTags.slice(0, tagMatch.index).replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim();
          if (before) currentCue.timedChunks.push({ start: currentCue.start, text: before });
        }
        const chunkText = (noCTags.slice(tagMatch.index + tagMatch[0].length).split('<')[0] || '').replace(/&nbsp;/g, ' ').trim();
        if (chunkText) currentCue.timedChunks.push({ start: stampToSeconds(tagMatch[1]), text: chunkText });
        foundTag = true;
      }
      if (!foundTag) {
        const cleanLine = line.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim();
        if (cleanLine) {
          currentCue.text += (currentCue.text ? ' ' : '') + cleanLine;
        }
      } else {
        const timedText = currentCue.timedChunks.map(c => c.text).join(' ');
        if (timedText) currentCue.text = currentCue.text ? `${currentCue.text} ${timedText}`.replace(/\s+/g, ' ').trim() : timedText;
      }
    }
  }
  if (currentCue && currentCue.text) cues.push(finalizeCue(currentCue));
  return cues;
}

// ─── Caption text cleaning ───────────────────────────────────────────────────
// Downloadable captions and ASR both emit sound annotations like [हंसी],
// [संगीत], [music], (applause). They are not speech; left in, conversion
// mangles them into on-screen garbage (an earlier build turned the laughter
// tag [हंसी] into "[HNSEE]"). Strip them before any conversion.
function cleanCaptionText(text) {
  if (!text) return '';
  return String(text)
    .replace(/\[[^\]]{0,40}\]/g, ' ')
    .replace(/\([^)]{0,40}\)/g, ' ')
    .replace(/♪[^♪]*♪/g, ' ')
    .replace(/[♪🎵🎶]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// ─── Devanagari → Roman Hinglish transliteration ─────────────────────────────
// Syllable-based engine with Hindi schwa deletion. Replaces the old
// character-by-character mapper, which dropped the inherent vowel before
// anusvara (हंसी → "hnsee"), ignored nukta (ज़रूर → "jaroor"), mapped
// ड़ to "r" (लड़का → "larak") and shortened long vowels (ता → "ta").
const DEV_VOWELS = { 'अ': 'a', 'आ': 'aa', 'इ': 'i', 'ई': 'ee', 'उ': 'u', 'ऊ': 'oo', 'ऋ': 'ri', 'ए': 'e', 'ऐ': 'ai', 'ओ': 'o', 'औ': 'au' };
const DEV_MATRAS = { 'ा': 'aa', 'ि': 'i', 'ी': 'ee', 'ु': 'u', 'ू': 'oo', 'ृ': 'ri', 'े': 'e', 'ै': 'ai', 'ो': 'o', 'ौ': 'au' };
const DEV_CONS = {
  'क': 'k', 'ख': 'kh', 'ग': 'g', 'घ': 'gh', 'ङ': 'ng', 'च': 'ch', 'छ': 'chh', 'ज': 'j', 'झ': 'jh', 'ञ': 'n',
  'ट': 't', 'ठ': 'th', 'ड': 'd', 'ढ': 'dh', 'ण': 'n', 'त': 't', 'थ': 'th', 'द': 'd', 'ध': 'dh', 'न': 'n',
  'प': 'p', 'फ': 'f', 'ब': 'b', 'भ': 'bh', 'म': 'm', 'य': 'y', 'र': 'r', 'ल': 'l', 'व': 'v', 'श': 'sh',
  'ष': 'sh', 'स': 's', 'ह': 'h', 'ड़': 'd', 'ढ़': 'dh'
};
const DEV_NUKTA = { 'क': 'q', 'ख': 'kh', 'ग': 'g', 'ज': 'z', 'ड': 'd', 'ढ': 'dh', 'फ': 'f', 'य': 'y' };
const DEV_DIGITS = { '०': '0', '१': '1', '२': '2', '३': '3', '४': '4', '५': '5', '६': '6', '७': '7', '८': '8', '९': '9' };
const DEV_HALANT = '्', DEV_NUKTA_CH = '़', DEV_ANUSVARA = 'ं', DEV_CHANDRA = 'ँ', DEV_VISARGA = 'ः';

function devWordToHinglish(word) {
  const syllables = [];
  let cur = null;
  const flush = () => { if (cur) { syllables.push(cur); cur = null; } };
  const chars = [...word];
  let i = 0;
  while (i < chars.length) {
    const ch = chars[i];
    if (DEV_VOWELS[ch]) {
      flush();
      const s = { cons: [], vowel: DEV_VOWELS[ch], full: true, coda: '' };
      syllables.push(s);
      i++;
      if (chars[i] === DEV_ANUSVARA || chars[i] === DEV_CHANDRA) { s.coda = 'n'; i++; }
      else if (chars[i] === DEV_VISARGA) { s.coda = 'h'; i++; }
      continue;
    }
    if (DEV_CONS[ch]) {
      let roman = DEV_CONS[ch];
      if (chars[i + 1] === DEV_NUKTA_CH) { roman = DEV_NUKTA[ch] || roman; i++; }
      if (!cur) cur = { cons: [], vowel: null, full: false, coda: '' };
      cur.cons.push(roman);
      i++;
      const next = chars[i];
      if (next === DEV_HALANT) { i++; continue; }
      if (DEV_MATRAS[next]) { cur.vowel = DEV_MATRAS[next]; cur.full = true; i++; }
      else cur.vowel = 'a';
      if (chars[i] === DEV_ANUSVARA || chars[i] === DEV_CHANDRA) { cur.coda = 'n'; i++; }
      else if (chars[i] === DEV_VISARGA) { cur.coda = 'h'; i++; }
      flush();
      continue;
    }
    if (ch === DEV_ANUSVARA || ch === DEV_CHANDRA) { const t = cur || syllables[syllables.length - 1]; if (t) t.coda = 'n'; i++; continue; }
    if (ch === DEV_VISARGA) { const t = cur || syllables[syllables.length - 1]; if (t) t.coda = 'h'; i++; continue; }
    if (DEV_DIGITS[ch]) { flush(); syllables.push({ cons: [], vowel: null, raw: DEV_DIGITS[ch], full: true, coda: '' }); i++; continue; }
    i++;
  }
  flush();
  for (const s of syllables) {
    const joined = s.cons.join('|');
    if (joined === 'k|sh') s.cons = ['ksh'];
    else if (joined === 't|r') s.cons = ['tr'];
    else if (joined === 'j|n' || joined === 'g|y') s.cons = ['gy'];
  }
  // Schwa deletion: a medial inherent 'a' drops when the next syllable
  // carries a full vowel (नमकीन → namkeen, लड़का → ladka) or the previous
  // syllable carries one (मेहनत → mehnat). Never word-initial, never two in
  // a row, never if it would fuse 4+ consonants between vowels.
  const drop = new Array(syllables.length).fill(false);
  for (let k = 1; k < syllables.length - 1; k++) {
    const s = syllables[k];
    if (s.vowel !== 'a' || s.raw || !s.cons.length) continue;
    if (!syllables[k + 1].full && !syllables[k - 1].full) continue;
    if (drop[k - 1]) continue;
    if (s.cons.length + syllables[k + 1].cons.length > 3) continue;
    drop[k] = true;
  }
  let out = '';
  syllables.forEach((s, idx) => {
    if (s.raw) { out += s.raw; return; }
    out += s.cons.join('');
    if (s.vowel && !drop[idx]) {
      const isFinal = idx === syllables.length - 1;
      let v = s.vowel;
      if (!(v === 'a' && isFinal)) {
        // Roman Hinglish writes a word-final long aa as a single a
        // (लड़का → ladka, खाना → khana), and shortens aa before a
        // vowel-only syllable (जाओ → jao, but आओ stays aao). A lone
        // vowel word (आ → aa, "aa sakte") keeps its length.
        if (v === 'aa' && isFinal && !(s.cons.length === 0 && syllables.length === 1)) v = 'a';
        else if (v === 'aa' && s.cons.length && syllables[idx + 1] && !syllables[idx + 1].cons.length && syllables[idx + 1].vowel) v = 'a';
        out += v;
      }
    }
    out += s.coda || '';
  });
  return out;
}

function devanagariToHinglish(text) {
  const converted = String(text).replace(/[\u0900-\u097F]+/g, (run) => devWordToHinglish(run));
  return converted.replace(/\s+/g, ' ').trim().toUpperCase();
}

// ─── AI Hinglish conversion (Gemini / OpenAI-compatible when a key exists) ───
// A language model writes the Hinglish Indian creators actually use; the
// syllable engine above is the offline fallback. Same key + endpoints as
// AI clip selection. Any failure or implausible result returns null.
// ─── English loanword restoration ────────────────────────────────────────────
// Hinglish mode forces Whisper to Hindi, so English words the speaker said
// arrive as Devanagari phonetics (जिम, टीम, गेम) and transliterate to JIM,
// TEEM, GEM — spellings no Indian creator would post. This map restores the
// common, unambiguous loanwords to their real English spelling. Words that
// are ALSO ordinary Hindi (बस "enough", बीच "middle", मोल "price") are
// deliberately NOT in the map — restoring those would corrupt real Hindi.
const ENGLISH_LOANWORDS = {
  KRIKET: 'CRICKET', VIKET: 'WICKET', BAITSMAN: 'BATSMAN', BAITING: 'BATTING',
  JIM: 'GYM', TEEM: 'TEAM', SKOOL: 'SCHOOL', KOLEJ: 'COLLEGE', INGLISH: 'ENGLISH',
  // Urdu-script skeletons of the same loanwords (Whisper 'hi' often emits
  // Urdu script for Hinglish speech; its romanizer drops short vowels, so
  // جمی arrives as JMI, not JIM). Measured on a scripted Hinglish fixture,
  // 2026-11-29. Only forms that are not ordinary Hindi words, as above.
  JMI: 'GYM', TRINR: 'TRAINER', PROTIN: 'PROTEIN', SHIK: 'SHAKE',
  FON: 'PHONE', FOTO: 'PHOTO', KAMPYOOTAR: 'COMPUTER', INTARANET: 'INTERNET',
  KAIMRA: 'CAMERA', KALEJ: 'COLLEGE', KAFEE: 'COFFEE', SABSAKRAIB: 'SUBSCRIBE', CHAINL: 'CHANNEL', FIS: 'OFFICE',
  MOBAAIL: 'MOBILE', CHAARJAR: 'CHARGER', BAITAREE: 'BATTERY', KAIMARA: 'CAMERA',
  KLAAS: 'CLASS', GLAAS: 'GLASS', STESHAN: 'STATION', OFIS: 'OFFICE',
  MAINEJAR: 'MANAGER', DRAAIVAR: 'DRIVER', TREN: 'TRAIN', KAAR: 'CAR',
  BAAIK: 'BIKE', SAAIKIL: 'CYCLE', HOTAL: 'HOTEL', RESTORENT: 'RESTAURANT',
  BARGAR: 'BURGER', KOFEE: 'COFFEE', JOOS: 'JUICE', KEK: 'CAKE', MAICH: 'MATCH',
  GEM: 'GAME', PLEYAR: 'PLAYER', SKOR: 'SCORE', LEVAL: 'LEVEL', CHAILENJ: 'CHALLENGE',
  PABLIK: 'PUBLIC', PRAAIVET: 'PRIVATE', CHAINAL: 'CHANNEL', SABSKRAAIB: 'SUBSCRIBE',
  LAAIK: 'LIKE', SHEYAR: 'SHARE', KAMENT: 'COMMENT', FOLO: 'FOLLOW',
  ONLAAIN: 'ONLINE', DAAUNLOD: 'DOWNLOAD', APLOD: 'UPLOAD', PAASVARD: 'PASSWORD',
  SKREEN: 'SCREEN', TRAIFIK: 'TRAFFIC', PIKCHAR: 'PICTURE', MOOVEE: 'MOVIE',
  DAANS: 'DANCE', PAARTEE: 'PARTY', BARTHDE: 'BIRTHDAY', HAIPPEE: 'HAPPY',
  SOREE: 'SORRY', PLEEZ: 'PLEASE', VEREE: 'VERY', FREND: 'FRIEND',
  SHOPING: 'SHOPPING', MAARKET: 'MARKET', PRAAIS: 'PRICE', OFAR: 'OFFER',
  SEL: 'SALE', BRAAND: 'BRAND', KVAALITEE: 'QUALITY', FAISHAN: 'FASHION',
  STAAIL: 'STYLE', BYOOTEE: 'BEAUTY', HEYAR: 'HAIR', MEKAP: 'MAKEUP',
  KREEM: 'CREAM', VOCH: 'WATCH', SMAART: 'SMART', LAIPTOP: 'LAPTOP',
  TAIBLET: 'TABLET', CHAARJING: 'CHARGING', BAILENS: 'BALANCE', AKAAUNT: 'ACCOUNT',
  BAINK: 'BANK', LON: 'LOAN', BIJANES: 'BUSINESS', EGJAAM: 'EXAM',
  RIJALT: 'RESULT', STOODENT: 'STUDENT', TEECHAR: 'TEACHER', DOKTAR: 'DOCTOR',
  PULIS: 'POLICE', AARMEE: 'ARMY', TIKAT: 'TICKET', VEEJA: 'VISA', TOOR: 'TOUR',
  PAARK: 'PARK', GAARDAN: 'GARDEN', BILDING: 'BUILDING', KICHAN: 'KITCHEN',
  LANCH: 'LUNCH', DINAR: 'DINNER', BRED: 'BREAD', BATAR: 'BUTTER',
  CHEEJ: 'CHEESE', CHIKAN: 'CHICKEN', MATAN: 'MUTTON', TEEVEE: 'TV',
  // Spelling variants produced when Whisper still writes an English loanword
  // in Devanagari (before hotwords, "हेंडलिंग" romanized to "HENDLING").
  HENDLING: 'HANDLING', HANDELING: 'HANDLING', PERFOMANCE: 'PERFORMANCE',
  PERFOMRANCE: 'PERFORMANCE', PERFORMANS: 'PERFORMANCE', MAKET: 'MARKET',
  INTIRIYAR: 'INTERIOR', EKSTIRIYAR: 'EXTERIOR', GAIRAJ: 'GARAGE',
  INJAN: 'ENGINE', MULTIPLEYAR: 'MULTIPLAYER',
  KAIMERA: 'CAMERA', KAIMRA: 'CAMERA', KAIMARA: 'CAMERA', CAMRA: 'CAMERA', KEMRA: 'CAMERA',
  JHOOM: 'ZOOM', ZHOOM: 'ZOOM', JOOM: 'ZOOM', JUM: 'ZOOM',
  PHOKAS: 'FOCUS', FOKAS: 'FOCUS', MAIK: 'MIC', LAIT: 'LIGHT', LAITS: 'LIGHTS',
  ODIYO: 'AUDIO', SAUND: 'SOUND', KLIP: 'CLIP', KLIPS: 'CLIPS',
  PHOTOO: 'PHOTO', FOTOO: 'PHOTO', BAITREE: 'BATTERY', BAITARI: 'BATTERY', BAITRI: 'BATTERY',
  AIDITING: 'EDITING', PHILTAR: 'FILTER', FILTAR: 'FILTER',
  VEEDIYO: 'VIDEO', VIDIYO: 'VIDEO', VEEDIO: 'VIDEO', REKORD: 'RECORD', REKORDING: 'RECORDING',
  // Added 2026-11-30 from the caption-intel benchmark (folds measured on
  // genuine Hinglish ASR output; each never hurt any tested variant):
  TAIM: 'TIME', VEST: 'WASTE', KALAR: 'COLOR', BRAIT: 'BRIGHT'
};
function restoreEnglishLoanwords(romanText) {
  return String(romanText || '').replace(/[A-Za-z]+/g, (w) => ENGLISH_LOANWORDS[w.toUpperCase()] || w);
}

// Syllable-engine spellings that every Hinglish creator writes differently.
// Only applied to roman Hinglish output, never to the source transcript.
const HINGLISH_WORD_FIXES = {
  BHAEE: 'BHAI', NAHEEN: 'NAHIN', HANN: 'HAAN', HAN: 'HAAN',
  UPR: 'UPAR', OOPR: 'OOPAR', BHEE: 'BHI', SAHEE: 'SAHI',
  RAHEE: 'RAHI', ABHEE: 'ABHI', PAANEE: 'PAANI',
  JALDEE: 'JALDI' // caption-intel benchmark fold, 2026-11-30 (never hurt any tested variant)
};
function normalizeHinglishSpellings(text) {
  return String(text || '').replace(/[A-Za-z]+/g, (w) => HINGLISH_WORD_FIXES[w.toUpperCase()] || w);
}

async function aiToHinglish(text) {
  const astraKey = process.env.ASTRA_API_KEY;
  if (astraKey) {
    try {
      const endpoint = (process.env.ASTRA_API_BASE || 'https://api.xingchiapi.com/v1').replace(/\/+$/, '') + '/responses';
      const prompt = `Convert this Hindi or Urdu transcript into natural Roman Hinglish (Hindi written in English alphabet, e.g. "bhai kya ho raha hai", "scene mein kitne characters"). Keep the same words in the same order — do not add, remove or translate words. Reply with ONLY the Roman Hinglish text, no quotes, no explanation:\n\n${text}`;
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${astraKey}`,
          'User-Agent': 'opencode/1.0.0'
        },
        body: JSON.stringify({
          model: process.env.ASTRA_MODEL || 'gpt-6.1-sol',
          input: prompt
        }),
        signal: AbortSignal.timeout(12000)
      });
      if (res.ok) {
        const data = await res.json();
        const msg = data.output?.find(o => o.type === 'message');
        const txt = msg?.content?.[0]?.text;
        if (txt) {
          const cleaned = txt.replace(/^["'\s]+|["'\s]+$/g, '').split('\n')[0].trim();
          const srcWords = text.split(/\s+/).filter(Boolean).length;
          const outWords = cleaned.split(/\s+/).filter(Boolean).length;
          // A conversion that adds or drops many words can no longer be mapped
          // back onto the word-level timings; reject it so the caller can try
          // the next fallback instead of shipping a desynced karaoke line.
          if (cleaned && !/[\u0900-\u097F\u0600-\u06FF]/.test(cleaned) && outWords >= srcWords * 0.5 && outWords <= srcWords * 1.8) {
            return cleaned.toUpperCase();
          }
        }
      }
    } catch (e) {
      console.warn('Astra AI Hinglish conversion warning:', e.message);
    }
  }

  const groqKey = process.env.GROQ_API_KEY;
  const apiKey = process.env.CLIPSTREAM_AI_KEY || process.env.OPENAI_API_KEY || groqKey;
  if (!apiKey) return null;
  const prompt = `Convert this Hindi (Devanagari) transcript line into natural Roman Hinglish — Hindi written in English letters, exactly the way Indian creators write video captions (examples: तैयार हो जाओ → taiyaar ho jao; लड़का बहुत खुश है → ladka bahut khush hai). IMPORTANT: Write all English loanwords in their real English spelling (e.g. कैमरा → camera, ज़ूम → zoom, वीडियो → video, माइक → mic, फोकस → focus, बैटरी → battery), NEVER phonetic Hinglish like kaimera or jhoom. Keep the same words in the same order — do not add, remove or translate words. Reply with ONLY the converted line, no quotes, no explanation.\n\n${text}`;
  try {
    let responseText;
    const useGroq = Boolean(!process.env.CLIPSTREAM_AI_KEY && !process.env.OPENAI_API_KEY && groqKey);
    const model = process.env.CLIPSTREAM_AI_MODEL || (useGroq ? 'llama-3.3-70b-versatile' : 'gpt-4o-mini');
    const endpoint = process.env.CLIPSTREAM_AI_BASE_URL || (useGroq ? 'https://api.groq.com/openai/v1/chat/completions' : 'https://api.openai.com/v1/chat/completions');
    const response = await fetch(endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model, temperature: 0, messages: [{ role: 'user', content: prompt }] }),
      signal: AbortSignal.timeout(20000)
    });
    if (!response.ok) return null;
    responseText = (await response.json()).choices?.[0]?.message?.content;
    const line = String(responseText || '').replace(/^["'\s]+|["'\s]+$/g, '').split('\n')[0].trim();
    if (!line || /[\u0900-\u097F]/.test(line)) return null;
    const srcWords = text.split(/\s+/).filter(Boolean).length;
    const outWords = line.split(/\s+/).filter(Boolean).length;
    if (!srcWords || outWords < srcWords * 0.5 || outWords > srcWords * 1.8) return null;
    return line.toUpperCase();
  } catch { return null; }
}

const URDU_ARABIC_CHAR_MAP = {
  '\u0627': 'A', '\u0622': 'AA', '\u0628': 'B', '\u067E': 'P', '\u062A': 'T', '\u0679': 'T', '\u062B': 'S',
  '\u062C': 'J', '\u0686': 'CH', '\u062D': 'H', '\u062E': 'KH', '\u062F': 'D', '\u0688': 'D', '\u0630': 'Z',
  '\u0631': 'R', '\u0698': 'ZH', '\u0691': 'R', '\u0632': 'Z', '\u0633': 'S', '\u0634': 'SH', '\u0635': 'S',
  '\u0636': 'Z', '\u0637': 'T', '\u0638': 'Z', '\u0639': 'A', '\u063A': 'GH', '\u0641': 'F', '\u0642': 'Q',
  '\u06A9': 'K', '\u06AF': 'G', '\u0644': 'L', '\u0645': 'M', '\u0646': 'N', '\u06BA': 'N', '\u0648': 'O',
  '\u06C1': 'H', '\u06BE': 'H', '\u0621': '', '\u06CC': 'I', '\u06D2': 'E', '\u0629': 'H'
};
function urduToArabicToRoman(str) {
  if (!str) return '';
  return str.split('').map(c => URDU_ARABIC_CHAR_MAP[c] !== undefined ? URDU_ARABIC_CHAR_MAP[c] : (c.charCodeAt(0) > 127 ? ' ' : c)).join('').replace(/\s+/g, ' ').trim().toUpperCase();
}

// ─── Google Roman Hinglish Transliteration (&dt=rm) ──────────────────────────
// Two hosts: the Chrome-extension client (clients5) answers real romanization
// and is not burst-throttled like the free gtx endpoint, which started
// returning 429 and silently pushed every line onto the syllable engine.
// Each host gets a hard timeout; a stalled socket must never hang a caption
// conversion.
function googleRomanHinglishOnce(text) {
  const encoded = encodeURIComponent(text);
  const urls = [
    `https://clients5.google.com/translate_a/single?client=dict-chrome-ex&sl=hi&tl=en&dt=t&dt=rm&q=${encoded}`,
    `https://translate.googleapis.com/translate_a/single?client=gtx&sl=hi&tl=en&dt=t&dt=rm&q=${encoded}`,
  ];
  const request = (url) => new Promise((resolve) => {
    const req = https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          if (parsed && Array.isArray(parsed[0])) {
            const rm = parsed[0].find(item => item && item[3]);
            if (rm && rm[3] && !/[\u0900-\u097F\u0600-\u06FF]/.test(rm[3])) {
              return resolve(rm[3].trim().toUpperCase());
            }
          }
          resolve(null);
        } catch {
          resolve(null);
        }
      });
    });
    req.setTimeout(8000, () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
  return (async () => {
    for (const url of urls) {
      const roman = await request(url);
      if (roman) return roman;
    }
    return null;
  })();
}

// Serialized queue with a minimum gap and 429 cooldown. A 45s clip fires
// ~15-20 transliteration requests; the old per-request retry loop burst them
// and one throttled minute dumped every remaining line onto the crude
// syllable engine ("BHAEE", "NAHEEN", "INTR"), which is what the viewer sees
// as inaccurate captions. Requests now go out one at a time, and after three
// consecutive failures the remaining lines skip straight to AI/offline for
// two minutes instead of stalling the export on doomed retries.
let googleRomanQueue = Promise.resolve();
let googleRomanLastStart = 0;
let googleRomanFailures = 0;
let googleRomanCooldownUntil = 0;
const GOOGLE_ROMAN_MIN_GAP_MS = 700;
const GOOGLE_ROMAN_COOLDOWN_MS = 120000;

async function googleRomanHinglish(text) {
  text = cleanCaptionText(text);
  if (!text) return '';
  if (Date.now() < googleRomanCooldownUntil) return null;
  const run = async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const gap = GOOGLE_ROMAN_MIN_GAP_MS - (Date.now() - googleRomanLastStart);
      if (gap > 0) await new Promise(resolve => setTimeout(resolve, gap));
      googleRomanLastStart = Date.now();
      const roman = await googleRomanHinglishOnce(text);
      if (roman) { googleRomanFailures = 0; return roman; }
      await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
    }
    googleRomanFailures += 1;
    if (googleRomanFailures >= 3) googleRomanCooldownUntil = Date.now() + GOOGLE_ROMAN_COOLDOWN_MS;
    return null;
  };
  const result = googleRomanQueue.then(run, run);
  googleRomanQueue = result.then(() => {}, () => {});
  return result;
}

// ─── Translate Hindi/Urdu to English (Google API with offline Roman fallback) ─────
function translateToEnglish(text) {
  return new Promise((resolve) => {
    text = cleanCaptionText(text);
    if (!text) return resolve('');
    const hasDevanagari = /[\u0900-\u097F]/.test(text);
    const hasArabic = /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF]/.test(text);
    if (!hasDevanagari && !hasArabic) return resolve(text.toUpperCase());

    // The offline fallback IS the caption text whenever Google is
    // unreachable, and callers cannot tell it apart from a real
    // translation (it is Latin, so it passes their script checks) — so
    // it must go through the same loanword repair + spelling
    // normalization here, or Urdu-script segments ship raw skeletons
    // (JMI for "gym") while every other path is repaired. Both repair
    // maps are idempotent, so callers re-applying them is harmless.
    // Measured on the scripted Hinglish fixture, 2026-11-29.
    const fallback = () => hasArabic
      ? normalizeHinglishSpellings(restoreEnglishLoanwords(urduToArabicToRoman(text)))
      : restoreEnglishLoanwords(devanagariToHinglish(text));

    const encoded = encodeURIComponent(text);
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=en&dt=t&q=${encoded}`;

    https.get(url, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          if (parsed && parsed[0]) {
            const eng = parsed[0].map(x => x[0] || '').join('').trim();
            if (eng && !/[\u0900-\u097F\u0600-\u06FF]/.test(eng)) return resolve(eng.toUpperCase());
          }
          resolve(fallback());
        } catch {
          resolve(fallback());
        }
      });
    }).on('error', () => resolve(fallback()));
  });
}

// ─── Convert Subtitle (Hinglish or English) ───────────────────────────────────
const subtitleCache = new Map();
async function convertSubtitle(text, targetLang) {
  if (!text) return '';
  const cacheKey = `${targetLang}|${text}`;
  if (subtitleCache.has(cacheKey)) return subtitleCache.get(cacheKey);
  const converted = await convertSubtitleUncached(text, targetLang);
  // Soft cap: evict the oldest ~1000 entries instead of clearing the whole
  // cache at the limit (a cliff-clear made every conversion after the cap
  // pay full price until the cache refilled).
  if (subtitleCache.size > 5000) {
    let evicted = 0;
    for (const k of subtitleCache.keys()) {
      if (evicted >= 1000) break;
      subtitleCache.delete(k);
      evicted++;
    }
  }
  subtitleCache.set(cacheKey, converted);
  return converted;
}
async function convertSubtitleUncached(text, targetLang) {
  if (!text) return '';
  const cleaned = cleanCaptionText(text);
  if (!cleaned) return '';
  const hasDevanagari = /[\u0900-\u097F]/.test(cleaned);
  const hasArabic = /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF]/.test(cleaned);

  if (targetLang === 'english') {
    if (hasDevanagari || hasArabic) {
      const translated = await translateToEnglish(cleaned);
      if (translated && !/[\u0900-\u097F\u0600-\u06FF]/.test(translated)) return translated;
      return hasArabic ? normalizeHinglishSpellings(restoreEnglishLoanwords(urduToArabicToRoman(cleaned))) : restoreEnglishLoanwords(devanagariToHinglish(cleaned));
    }
    return cleaned.toUpperCase();
  }

  // Target is Hinglish (Roman Hinglish). Latin-script transcripts — what
  // the hosted Groq path returns for English-leaning Hinglish — still need
  // loanword repair and spelling normalization (JIM -> GYM, BHAEE -> BHAI).
  if (!hasDevanagari && !hasArabic) return normalizeHinglishSpellings(restoreEnglishLoanwords(cleaned.toUpperCase()));

  // Keep code-switched English out of transliteration and spelling repair.
  // Whisper often writes the English honorific as सर. Preserve सिर (head).
  const mixed = cleaned.replace(/(?<![\p{L}\p{M}])सर(?![\p{L}\p{M}])/gu, 'sir');
  const parts = mixed.split(/([A-Za-z][A-Za-z0-9]*(?:['’-][A-Za-z0-9]+)*)/);
  if (parts.length > 1) {
    const converted = [];
    for (const part of parts) {
      if (!/[\u0900-\u097F\u0600-\u06FF]/.test(part)) converted.push(part.toUpperCase());
      else converted.push(part.replace(part.trim(), await convertSubtitle(part.trim(), targetLang)));
    }
    return converted.join('');
  }

  const ai = await aiToHinglish(cleaned);
  if (ai && !/[\u0900-\u097F\u0600-\u06FF]/.test(ai)) return normalizeHinglishSpellings(restoreEnglishLoanwords(ai));

  const googleHinglish = await googleRomanHinglish(cleaned);
  if (googleHinglish) return normalizeHinglishSpellings(restoreEnglishLoanwords(googleHinglish));

  if (hasArabic) {
    const translated = await translateToEnglish(cleaned);
    if (translated && !/[\u0900-\u097F\u0600-\u06FF]/.test(translated)) return normalizeHinglishSpellings(translated);
    // The Urdu fallback gets the same loanword repair + spelling
    // normalization as every other Hinglish path — it previously returned
    // the raw romanization (JMI for "gym" stayed JMI). Measured 2026-11-29.
    return normalizeHinglishSpellings(restoreEnglishLoanwords(urduToArabicToRoman(cleaned)));
  }

  return normalizeHinglishSpellings(restoreEnglishLoanwords(devanagariToHinglish(cleaned)));
}

// ─── Word Wrap for Subtitles (Never cut off screen) ───────────────────────────
function wrapCaptionText(text, maxLineChars = 32) {
  if (!text) return '';
  const words = text.split(/\s+/);
  const lines = [];
  let cur = '';
  for (const w of words) {
    if ((cur + ' ' + w).trim().length <= maxLineChars) {
      cur = (cur + ' ' + w).trim();
    } else {
      if (cur) lines.push(cur);
      cur = w;
    }
  }
  if (cur) lines.push(cur);
  return lines.join('\n');
}

// ─── Format Seconds to SRT Timestamp (00:00:00,000) ──────────────────────────
function formatSRTTime(sec) {
  const s = Math.max(0, sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const wholeSec = Math.floor(s % 60);
  const ms = Math.floor((s - Math.floor(s)) * 1000);
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  return `${pad(h)}:${pad(m)}:${pad(wholeSec)},${pad(ms, 3)}`;
}

function formatAssTime(seconds) {
  const csTotal = Math.max(0, Math.round(Number(seconds) * 100));
  const hours = Math.floor(csTotal / 360000);
  const minutes = Math.floor((csTotal % 360000) / 6000);
  const secs = Math.floor((csTotal % 6000) / 100);
  const centis = csTotal % 100;
  return `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(centis).padStart(2, '0')}`;
}

// The four caption styles the UI offers. Until now they changed only the
// preview; the export always burned the same style. They now drive the real
// ASS render too (PeakCut parity check, 2026-11-17): size, outline and the
// active-word colour differ per style. Colours are ASS &HAABBGGRR.
const ASS_STYLES = {
  hormozi: { size: 66, outline: 4, shadow: 1, active: '&H0000FFFF&' },
  mrbeast: { size: 88, outline: 7, shadow: 2, active: '&H0000FFFF&' },
  neon: { size: 62, outline: 3, shadow: 2, active: '&H00FFFF00&' },
  clean: { size: 54, outline: 2, shadow: 1, active: '&H00FFCC66&' },
  // Instagram-derived styles (reviewed 2026-11-17): twowords shows only a
  // 2-word window around the spoken word — the fastest-reading Reels format;
  // whitecard puts dark text on a white box (tips/tutorials); podcast is
  // heavy caps with an amber active word for interviews.
  twowords: { size: 92, outline: 5, shadow: 1, active: '&H0000FFFF&', maxWords: 2 },
  whitecard: { size: 56, outline: 10, shadow: 0, active: '&H0088940D&', primary: '&H00000000&', outlineCol: '&H00FFFFFF&', back: '&H00FFFFFF&', borderStyle: 3 },
  podcast: { size: 76, outline: 5, shadow: 1, active: '&H0000CCFF&' },
};
const FONTS_DIR = path.join(__dirname, 'fonts');
function assFilterArg(assPath) {
  const escAss = assPath.replace(/\\/g, '/').replace(/:/g, '\\:');
  const escFonts = FONTS_DIR.replace(/\\/g, '/').replace(/:/g, '\\:');
  return fs.existsSync(FONTS_DIR)
    ? `ass=filename='${escAss}':fontsdir='${escFonts}'`
    : `ass=filename='${escAss}'`;
}

function buildKaraokeAss(cues, contextFit = false, styleName = 'hormozi', hookText = '', hookColorAss = '&H00FFFFFF&', captionPlacement = 'bottom') {
  return buildPeakCutAss(cues, contextFit, styleName, hookText, hookColorAss, captionPlacement);
}

function cropPathExpression(values, cropWidth) {
  let expr = values.at(-1).x.toFixed(1);
  for (let i = values.length - 2; i >= 0; i--) {
    const a = values[i], b = values[i + 1];
    const span = Math.max(0.02, b.t - a.t);
    const lerp = b.cut ? a.x.toFixed(1) : `(${a.x.toFixed(1)}+(${(b.x - a.x).toFixed(1)})*(t-${a.t.toFixed(2)})/${span.toFixed(2)})`;
    expr = `if(lt(t\\,${b.t.toFixed(2)})\\,${lerp}\\,${expr})`;
  }
  return `max(0\\,min(iw-${cropWidth}\\,${expr}))`;
}

// Framing is analysed once per clip during processing (so the preview crop
// matches what export will do) and cached here; export reuses the cached
// result instead of analysing a second time. The cache key includes source
// bytes identity, clip interval, framing style/settings, analysis worker and
// model version, and owner scope (no stale or cross-user reuse).
const framingCache = createFramingCache();

// Podcast framing crops the original speaker shot to the shape of one panel.
// Count each face location once per sample and share the crop between hosts
// when the second face is persistent and appeared alongside the first.
function podcastPanel(width, height, position) {
  // Size from display aspect ratio before converting to square pixels.
  const scale = `scale=w='ceil(max(${width},${height}*dar)/2)*2':h='ceil(max(${height},${width}/dar)/2)*2':flags=lanczos,setsar=1`;
  const crop = position ? `:x='(iw-ow)*${position}':y=(ih-oh)/2` : '';
  return `${scale},crop=${width}:${height}${crop}`;
}

async function podcastFraming(videoPath, start, duration) {
  const analysis = await runPythonJson(path.join(__dirname, 'face_worker.py'), [videoPath, start, duration, 'shot'], 180000).catch(() => null);
  const travel = Math.max(0, (analysis?.width || 0) - (analysis?.height || 0) * 1080 / 960);
  const shots = (analysis?.shots || []).map(({t, cx}) => ({
    t, position: travel ? Math.max(0, Math.min(1, (cx - analysis.height * 1080 / 1920) / travel)) : 0.5
  }));
  if (!shots.length) shots.push({ t: 0, position: 0.5 });
  function positionAt(first, last) {
    if (first === last) return shots[first].position.toFixed(5);
    const mid = Math.ceil((first + last) / 2);
    return `if(lt(t,${Math.max(0, shots[mid].t - 0.0001)}),${positionAt(first, mid - 1)},${positionAt(mid, last)})`;
  }
  const position = shots[0].position;
  const podcastPosition = positionAt(0, shots.length - 1);
  const graph = podcastPanel(1080, 960, podcastPosition);
  const fps = Number(analysis?.fps);
  return { graph, podcastPosition, mode: 'podcast 50/50', complex: false, podcastHalf: true, gameplayKey: path.basename(videoPath) + '|' + start, isSplit: true, previewCenters: [position * 100], fps: fps >= 1 && fps <= 120 ? Number(fps.toFixed(3)) : 30 };
}

function podcastStack(framing, width = 1080, height = 960) {
  const top = podcastPanel(width, height, framing.podcastPosition);
  const bottom = podcastPanel(width, height);
  const timing = `fps=${framing.fps},setpts=PTS-STARTPTS`;
  return `[0:v]${top},${timing}[top];[1:v]${bottom},${timing}[bot];[top][bot]vstack=inputs=2:shortest=1,drawbox=x=0:y=ih/2-ih/960:w=iw:h=max(1\\,ih/480):color=black@0.55:t=fill`;
}

// Camera Director framing (smart-framing mission, 2026-11-30): multi-person
// tracking, relevance filtering and a smoothed virtual-camera path from
// camera_worker.py samples. Opt-in via framingStyle 'director', and the
// DEFAULT via framingStyle 'auto' behind the eligibility gate below. ANY
// failure or low-confidence plan returns null and the caller falls back to
// the untouched default face path — the director can never make framing
// worse than today by crashing a job.
// The director fallback is silent BY DESIGN for users, but never silent in
// the logs: a broken worker/model/environment must be distinguishable from a
// legitimate "no faces found" null (review finding CQ-4). Log once per
// process per failure stage.
const directorFailureLog = new Set();
function logDirectorFailure(stage, err) {
  if (directorFailureLog.has(stage)) return;
  directorFailureLog.add(stage);
  console.warn(`[director] ${stage} failed, falling back to default framing: ${err?.message || err}`);
}

// 'auto' eligibility gate (P1 genuine-footage evidence, quality mission
// 2026-11-30; ported in the infra mission): the Director becomes the
// automatic default ONLY where the evidence says it wins — landscape
// sources with at least two relevant subjects and confident track
// coverage. Every genuine Director win is landscape multi-person
// (ISS/STA/VOA/Makalu/DTNS/Jenks); the one genuine regression is portrait
// (the mall vlog: relevance promotes background shoppers, standard
// visibility 100% -> 91.1%), so portrait sources NEVER engage the
// Director under 'auto'. Single-subject landscape stays on the legacy
// path too: the NASA control showed only a marginal, noisy Director gain
// (standard visibility 98.1% -> 99.1% against added camera motion), which
// is not evidence enough to move the most common creator shape off the
// proven path. The coverage floor sits between the mall failure (0.40,
// shoppers promoted at low coverage) and the weakest genuine win (Jenks,
// 0.66 — masked/walking subjects the Director still frames far better
// than the baseline); planFraming itself already falls back below 0.30.
const AUTO_DIRECTOR_MIN_COVERAGE = 0.5;
function directorAutoEligibility({ width, height, relevantCount, coverage }) {
  if (!(width > height)) return { ok: false, reason: 'source is not landscape' };
  if (!(relevantCount >= 2)) return { ok: false, reason: 'fewer than two relevant subjects' };
  if (!(coverage >= AUTO_DIRECTOR_MIN_COVERAGE)) return { ok: false, reason: 'relevant-subject coverage too low' };
  return { ok: true, reason: 'landscape multi-subject with confident coverage' };
}

// Cheap dimension probe (ffprobe) so the 'auto' gate can refuse portrait
// sources BEFORE paying for camera_worker analysis they will never use.
function probeVideoDims(videoPath) {
  return new Promise((resolve) => {
    execFile('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', videoPath], { timeout: 30000, windowsHide: true }, (e, o) => {
      const [w, hh] = String(o || '').trim().split(',').map(Number);
      resolve(w > 0 && hh > 0 ? { width: w, height: hh } : null);
    });
  });
}

async function directorFraming(videoPath, start, duration, { auto = false } = {}) {
  const analysis = await runPythonJson(path.join(__dirname, 'camera_worker.py'), [videoPath, start, duration], 180000)
    .catch(err => { logDirectorFailure('camera_worker', err); return null; });
  if (!analysis?.samples?.length) return null;
  const width = Number(analysis.width), height = Number(analysis.height);
  if (!width || !height) return null;
  // 'auto' gate, layer 1 (aspect): portrait/square sources keep the legacy
  // path — the Director is never engaged for them under 'auto'. (Explicit
  // 'director' keeps its historical behaviour below.)
  if (auto && width <= height) return null;
  if (width < height * 0.60) {
    return { graph: 'scale=1080:1920:force_original_aspect_ratio=increase:flags=lanczos,crop=1080:1920', mode: 'portrait fill', complex: false };
  }
  const plan = planFraming(analysis);
  if (plan.fallback) return null;
  // 'auto' gate, layer 2 (subjects + confidence): only landscape plans
  // with >= 2 relevant subjects at confident coverage may take over the
  // default. Anything else returns null and the caller uses legacy.
  if (auto && !directorAutoEligibility({ width, height, relevantCount: plan.relevantIds?.length || 0, coverage: plan.coverage }).ok) return null;
  const built = buildDirectorGraph({ width, height, keyframes: plan.keyframes, fps: Number(analysis.fps) || 30 });
  if (!built) return null;
  return {
    ...built,
    mode: `camera director (${plan.smoother})`,
    director: {
      tracks: plan.tracks, relevantIds: plan.relevantIds, coverage: plan.coverage,
      duoSuggested: plan.duoSuggested, metrics: plan.metrics, smootherComparison: plan.smootherComparison,
    },
    previewPath: built.previewPath,
  };
}

async function buildVerticalFilter(videoPath, start, duration, framingStyle = 'auto') {
  if (framingStyle === 'podcast') return podcastFraming(videoPath, start, duration);
  // 'auto' is the DEFAULT when the user made no explicit framing choice:
  // the Camera Director plans first, but only behind the eligibility gate
  // (landscape + >= 2 relevant subjects + confident coverage — see
  // directorAutoEligibility); on any ineligibility, failure or
  // low-confidence plan it falls through to the legacy face path below.
  // An explicit 'director' behaves as it always has (no gate); every
  // other explicit style bypasses the Director entirely.
  if (framingStyle === 'director' || framingStyle === 'auto') {
    const auto = framingStyle === 'auto';
    let engage = true;
    if (auto) {
      // Gate layer 0 (cheap pre-check): probe dimensions first so
      // portrait sources — the common case — never pay for Director
      // analysis. An unprobeable file simply skips the Director.
      const dims = await probeVideoDims(videoPath).catch(() => null);
      if (!dims || dims.width <= dims.height) engage = false;
    }
    if (engage) {
      const directed = await directorFraming(videoPath, start, duration, { auto })
        .catch(err => { logDirectorFailure('directorFraming', err); return null; });
      if (directed) return directed;
    }
    framingStyle = 'face'; // ineligible / low confidence: fall through to the default path
  }
  // Speed 40/60 Layout (Top: 40% Streamer Facecam 1080x768, Middle: Captions in Between, Bottom: 60% Gameplay 1080x1152)
  // ONLY for live streams / gameplay clipping when explicitly requested as speed / split / stacked
  if (framingStyle === 'speed' || framingStyle === 'split' || framingStyle === 'stacked') {
    const analysis = await runPythonJson(path.join(__dirname, 'face_worker.py'), [videoPath, start, duration, 'webcam'], 120000).catch(() => null);
    const panel = analysis?.panel;
    // Fit the complete camera inset. A center crop here can remove the
    // speaker's forehead or chin even when the correct inset was detected.
    const crop = panel ? `crop=${panel.w}:${panel.h}:${panel.x}:${panel.y},` : '';
    const topCrop = `${crop}scale=1080:768:force_original_aspect_ratio=decrease:flags=lanczos,pad=1080:768:(ow-iw)/2:(oh-ih)/2,setsar=1`;
    const bottomCrop = 'scale=1080:1152:force_original_aspect_ratio=increase:flags=lanczos,crop=1080:1152,setsar=1';
    const graph = `[0:v]${topCrop}[top];[0:v]${bottomCrop}[bottom];[top][bottom]vstack=inputs=2[vstacked];[vstacked]drawbox=x=0:y=764:w=1080:h=8:color=black:t=fill[v0]`;
    return { graph, mode: panel ? 'split stacked 40/60' : 'split 40/60 with full source above', complex: true, isSplit: true, previewCenters: [40] };
  }

  // Center Lock never needs face analysis: probe the dimensions directly, so
  // this framing still works when the face worker is unavailable (screen
  // recordings and gameplay have no faces to track anyway).
  if (framingStyle === 'center' || framingStyle === 'stream_only') {
    const dims = await new Promise((resolve) => {
      execFile('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', videoPath], { timeout: 30000, windowsHide: true }, (e, o) => {
        const [w, hh] = String(o || '').trim().split(',').map(Number);
        resolve(w > 0 && hh > 0 ? { width: w, height: hh } : null);
      });
    });
    if (dims) {
      const cropWidth = Math.max(2, Math.floor((dims.height * 9 / 16) / 2) * 2);
      if (dims.width < dims.height * 0.60 || dims.width <= cropWidth) {
        return { graph: 'scale=1080:1920:force_original_aspect_ratio=increase:flags=lanczos,crop=1080:1920', mode: 'portrait fill', complex: false };
      }
      return { graph: `crop=w=${cropWidth}:h=${dims.height}:x=(iw-${cropWidth})/2:y=0,scale=1080:1920:flags=lanczos`, mode: 'center lock', complex: false, previewCenters: [50] };
    }
  }
  const analysis = await runPythonJson(path.join(__dirname, 'face_worker.py'), [videoPath, start, duration, framingStyle === 'shot' ? 'shot' : 'vod'], 180000);
  const width = Number(analysis.width), height = Number(analysis.height);
  if (!width || !height) throw new Error('Video dimensions could not be read for reframing.');
  if (width < height * 0.60) {
    return { graph: 'scale=1080:1920:force_original_aspect_ratio=increase:flags=lanczos,crop=1080:1920', mode: 'portrait fill', complex: false };
  }
  const cropWidth = Math.max(2, Math.floor((height * 9 / 16) / 2) * 2);
  if (width <= cropWidth) {
    return { graph: 'scale=1080:1920:force_original_aspect_ratio=increase:flags=lanczos,crop=1080:1920', mode: 'portrait fill', complex: false };
  }
  if (analysis.shots?.length) {
    const hasZoomOut = analysis.shots.some(s => s.zoomOut);
    if (hasZoomOut && analysis.shots.length <= 30) {
      const segs = [];
      for (let i = 0; i < analysis.shots.length; i++) {
        const s = analysis.shots[i];
        const t0 = Math.max(0, Number(s.t) || 0);
        const t1 = i + 1 < analysis.shots.length ? Math.max(t0 + 0.05, Number(analysis.shots[i + 1].t)) : duration;
        const wCrop = s.zoomOut
          ? Math.min(width, Math.max(cropWidth, Math.round((Number(s.spanW) || width) / 2) * 2))
          : cropWidth;
        const maxLeft = Math.max(0, width - wCrop);
        const xLeft = Math.max(0, Math.min(maxLeft, Math.round(((Number(s.cx) || width / 2) - wCrop / 2) / 2) * 2));
        const chain = s.zoomOut
          ? `trim=start=${t0.toFixed(3)}:end=${t1.toFixed(3)},setpts=PTS-STARTPTS,crop=w=${wCrop}:h=${height}:x=${xLeft}:y=0,scale=1080:1920:force_original_aspect_ratio=decrease:flags=lanczos,pad=1080:1920:(ow-iw)/2:(oh-ih)/2:color=#0B0B0F,setsar=1`
          : `trim=start=${t0.toFixed(3)}:end=${t1.toFixed(3)},setpts=PTS-STARTPTS,crop=w=${cropWidth}:h=${height}:x=${xLeft}:y=0,scale=1080:1920:flags=lanczos,setsar=1`;
        segs.push(`[0:v]${chain}[s${i}]`);
      }
      const inputs = segs.map((_, i) => `[s${i}]`).join('');
      const graph = `${segs.join(';')};${inputs}concat=n=${segs.length}:v=1:a=0[v0]`;
      const previewPath = analysis.shots.map(s => ({ t: Math.max(0, s.t - 0.0001), percent: 100 * Math.max(0, Math.min(1, (s.cx || width / 2) / width)), cut: true }));
      return { graph, mode: 'shot cut (auto zoom-out 2-shot)', complex: true, clipStart: start, previewPath, previewCenters: [previewPath[0].percent] };
    }
    const travel = width - cropWidth;
    const shots = analysis.shots.map(({ t, cx }) => ({
      t: Math.max(0, t - 0.0001),
      x: Math.max(0, Math.min(travel, Math.round((cx - cropWidth / 2) / 2) * 2))
    }));
    // A balanced expression also handles fast-cut montages without exhausting
    // FFmpeg's expression nesting limit.
    function shotX(first, last) {
      if (first === last) return String(shots[first].x);
      const mid = Math.ceil((first + last) / 2);
      return `if(lt(t,${shots[mid].t.toFixed(5)}),${shotX(first, mid - 1)},${shotX(mid, last)})`;
    }
    const previewPath = shots.map(p => ({ t: p.t, percent: 100 * p.x / travel, cut: true }));
    return { graph: `crop=w=${cropWidth}:h=${height}:x='${shotX(0, shots.length - 1)}':y=0,scale=1080:1920:flags=lanczos,setsar=1`,
      mode: 'shot cut', complex: false, clipStart: start, previewPath, previewCenters: [previewPath[0].percent] };
  }
  // Center Lock: a fixed centre crop, no tracking at all — the right choice
  // for screen recordings, gameplay and anything without a clear speaker.
  if (framingStyle === 'center') {
    return { graph: `crop=w=${cropWidth}:h=${height}:x=(iw-${cropWidth})/2:y=0,scale=1080:1920:flags=lanczos`, mode: 'center lock', complex: false, previewCenters: [50] };
  }
  const samples = analysis.samples || [];
  // The old 'portrait context' blurred-band mode for wide group shots was
  // removed at the user's request (2026-11-15): exports now always fill the
  // 9:16 frame with a face-tracking crop, even for group scenes.
  const singlePoints = [];
  for (const sample of samples) {
    const faces = sample.faces || [];
    const subjects = faces.slice().sort((a, b) => b.w * b.h - a.w * a.h);
    const primary = subjects[0];
    const peer = subjects[1];
    let cx = primary?.cx ?? (sample.cut ? width / 2 : singlePoints.at(-1)?.cx ?? width / 2);
    if (peer && peer.w >= primary.w * 0.8) {
      const left = Math.min(primary.cx - primary.w / 2, peer.cx - peer.w / 2);
      const right = Math.max(primary.cx + primary.w / 2, peer.cx + peer.w / 2);
      if (right - left <= cropWidth * 0.9) cx = (left + right) / 2;
    }
    singlePoints.push({ t: sample.t, cx, cut: sample.cut });
  }
  // Smooth Follow: average the face path over a 5-sample window and cap how
  // far the crop may travel between samples, so the frame glides instead of
  // stepping with every head movement.
  if (framingStyle === 'smooth' && singlePoints.length >= 2) {
    const averaged = singlePoints.map(p => ({ ...p }));
    for (let i = 1; i < averaged.length; i++) {
      const p = averaged[i], prev = averaged[i - 1];
      if (p.cut) continue;
      const maxStep = width * 0.12 * (p.t - prev.t);
      const delta = p.cx - prev.cx;
      p.cx = prev.cx + Math.sign(delta) * Math.min(Math.abs(delta), maxStep);
      // Keep the measured face inside the crop even during a fast pan.
      p.cx = Math.max(singlePoints[i].cx - cropWidth * 0.20, Math.min(singlePoints[i].cx + cropWidth * 0.20, p.cx));
    }
    singlePoints.splice(0, singlePoints.length, ...averaged);
  }
  if (singlePoints.length >= 1) {
    const travel = width - cropWidth;
    const path = singlePoints.map(p => ({ t: p.t, x: Math.max(0, Math.min(travel, p.cx - cropWidth / 2)), cut: p.cut }));
    const expr = cropPathExpression(path, cropWidth);
    const previewPath = path.map(p => ({ t: p.t, percent: 100 * p.x / travel, cut: p.cut }));
    return { graph: `crop=w=${cropWidth}:h=${height}:x='${expr}':y=0,scale=1080:1920:flags=lanczos`, mode: framingStyle === 'smooth' ? 'smooth follow' : 'face tracking', complex: false, previewCenters: [previewPath[0].percent], previewPath };
  }
  return { graph: `crop=w=${cropWidth}:h=${height}:x=(iw-${cropWidth})/2:y=0,scale=1080:1920:flags=lanczos`, mode: 'center fallback', complex: false };
}

// targetClipCount() lives in ./clip-planning.js: one clip per six minutes,
// floored at 3 and capped at 10, then capped again by the number of
// non-overlapping slots the duration can actually hold (2026-11-27).

// ─── Semantic Narrative Intelligence: Deep Semantic Viral Moments ────────────
// Analyzes the full script and dialogues to identify highest-retention hooks
function analyzeLocalNarrativeMoments(duration, rawCues, limit = 3) {
  if (!rawCues?.length) return [];
  const clipLen = Math.min(45, Math.max(20, Math.floor(duration / 8)));
  const windows = [];
  // Windows anchor on sentence (cue) boundaries, never the bare clock: a
  // clip that starts mid-sentence — or mid-laugh — drops the viewer into a
  // moment with no context.
  let anchor = 0;
  while (anchor < rawCues.length) {
    const start = rawCues[anchor].start;
    if (start + 12 > duration) break;
    const cues = [];
    for (let j = anchor; j < rawCues.length && rawCues[j].start < start + clipLen; j++) cues.push(rawCues[j]);
    const end = cues.length ? cues[cues.length - 1].end : start;
    if (cues.length >= 3 && end - start >= 12) {
      const text = cues.map(c => c.text).join(' ').toLowerCase();
      const hook = /\b(why|how|what if|here's why|kyun|kaise|socho|guess what|wait|imagine|secret|never|biggest|shocking|mistake|real reason|truth|bataun|dekho|sun|story|listen)\b/i.test(text);
      const turn = /\b(but|however|until|turns out|suddenly|actually|lekin|phir|magar|sach|plot twist|badal gaya)\b/i.test(text);
      const payoff = /[.!?]/.test(cues.at(-1)?.text || '') || /\b(because|therefore|that's why|isliye|result|finally|end mein|pata chala|asliyat|outcome|proof)\b/i.test(text);
      const reaction = /\[(laugh|applause|cheer|music)|laughing|laughter|applause|cheering|हंसी|हँस|तालिय/.test(text);
      const excitement = Math.min(1, ((text.match(/!/g) || []).length) / 3);
      const words = text.match(/[\p{L}\p{N}']+/gu) || [];
      const uniqueRatio = new Set(words).size / Math.max(1, words.length);
      // Laughter/applause is a payoff signal, not a moment by itself: it
      // scores fully only when the window also carries narrative substance
      // (a hook, a turn or a payoff). Reaction alone earns almost nothing,
      // and a window DOMINATED by reaction cues (a laugh track with a few
      // spoken lines around it) is halved outright — density and word
      // variety from those few lines must not carry it into the picks.
      const substance = hook || turn || payoff;
      let score = (hook ? 2 : 0) + (turn ? 2 : 0) + (payoff ? 1 : 0) + (reaction ? (substance ? 2 : 0.25) : 0) + excitement + Math.min(2, uniqueRatio * 2) + Math.min(2, cues.length / 10);
      const reactionCues = cues.filter(c => /\[(laugh|applause|cheer)|laughing|laughter|applause|cheering|हंसी|हँस|तालिय/i.test(c.text || '')).length;
      if (reactionCues > cues.length * 0.4) score *= 0.5;
      windows.push({ start, end: Math.min(end, start + clipLen + 8), score, cues, text: cues.map(c => c.text).join(' ') });
    }
    // Advance the anchor ~5 seconds of speech.
    let next = anchor + 1;
    while (next < rawCues.length && rawCues[next].start < start + 5) next++;
    anchor = next;
  }
  windows.sort((a, b) => b.score - a.score);
  const chosen = [];
  for (const w of windows) {
    const minGap = minimumStartSeparation(w.end - w.start);
    const clash = chosen.some(x => (Math.min(x.end, w.end) - Math.max(x.start, w.start)) > (w.end - w.start) * 0.1 || Math.abs(x.start - w.start) < minGap);
    if (!clash) chosen.push(w);
    if (chosen.length === limit) break;
  }
  // Context lead-in: extend each chosen clip back to include the sentence
  // before it (up to ~8s back), so the moment opens with its setup line
  // instead of dropping the viewer into the middle of the reaction.
  for (const w of chosen) {
    const idx = rawCues.findIndex(c => c.start === w.start);
    if (idx > 0) {
      const prev = rawCues[idx - 1];
      if (w.start - prev.start <= 8) w.start = prev.start;
    }
  }
  // MM-603: the extension above runs AFTER the clash check and can push a
  // window's start into the previous pick's tail (measured: 2.0 s overlap
  // on the ISS fixture). Re-clamp in start order: an extended start never
  // crosses the previous chosen window's end.
  const ordered = chosen.sort((a, b) => a.start - b.start);
  for (let i = 1; i < ordered.length; i++) {
    if (ordered[i].start < ordered[i - 1].end) ordered[i].start = ordered[i - 1].end;
  }
  return ordered;
}

// Duration of a local media file in seconds, via ffprobe when present and
// an ffmpeg header parse otherwise. Returns 0 when neither works.
function probeVideoHeight(filePath) {
  return new Promise((resolve) => {
    execFile('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=height', '-of', 'csv=p=0', filePath],
      { timeout: 30000, windowsHide: true }, (err, stdout) => {
        const h = Number(String(stdout || '').trim());
        resolve(!err && Number.isFinite(h) && h > 0 ? h : 0);
      });
  });
}
function probeDurationSeconds(filePath) {
  return new Promise((resolve) => {
    execFile('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', filePath],
      { timeout: 30000, windowsHide: true }, (err, stdout) => {
        const fromProbe = Number(String(stdout || '').trim());
        if (!err && Number.isFinite(fromProbe) && fromProbe > 0) return resolve(fromProbe);
        execFile('ffmpeg', ['-i', filePath], { timeout: 30000, windowsHide: true }, (err2, stdout2, stderr2) => {
          const match = /Duration:\s*(\d+):(\d+):([\d.]+)/.exec(String(stderr2 || stdout2 || ''));
          resolve(match ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) : 0);
        });
      });
  });
}

// Run an async fn over items with bounded concurrency, preserving order.
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() { while (next < items.length) { const i = next++; results[i] = await fn(items[i], i); } }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return results;
}

// Measure a window's peak loudness with ffmpeg volumedetect (audio only, so
// it is fast). Returns max_volume in dB (closer to 0 = louder) or null.
// Results are cached: the re-ranker and the viral scorer often measure the
// same window twice, and every measurement is a full ffmpeg run.
const volumeCache = new Map();
async function measureWindowVolume(localPath, start, durationSec) {
  const key = `${localPath}|${start}|${durationSec}`;
  if (volumeCache.has(key)) return volumeCache.get(key);
  const value = await measureWindowVolumeRaw(localPath, start, durationSec);
  if (volumeCache.size > 200) volumeCache.clear();
  volumeCache.set(key, value);
  return value;
}
function measureWindowVolumeRaw(localPath, start, durationSec) {
  return new Promise((resolve) => {
    execFile('ffmpeg', ['-ss', String(start), '-t', String(durationSec), '-i', localPath, '-vn', '-af', 'volumedetect', '-f', 'null', '-'],
      { timeout: 60000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
        const match = /max_volume:\s*(-?[\d.]+) dB/.exec(String(stderr || stdout || ''));
        resolve(match ? Number(match[1]) : null);
      });
  });
}

// Local fallback ranking: take the transcript scorer's top candidates and
// re-rank them by real audio loudness — but loudness is only a tiebreaker
// now (capped at +1.5). Letting it dominate picked any loud burst, which in
// comedy/talk videos means clip after clip starting on audience laughter.
async function rerankLocalMoments(duration, cues, localPath) {
  const target = targetClipCount(duration);
  const candidates = analyzeLocalNarrativeMoments(duration, cues, target + 5);
  if (!localPath || candidates.length <= target) return candidates.slice(0, target);
  const scored = await mapLimit(candidates, 3, async (c) => {
    const maxDb = await measureWindowVolume(localPath, c.start, c.end - c.start);
    const loudBonus = maxDb === null ? 0 : Math.max(0, Math.min(1.5, (maxDb + 28) / 28 * 1.5));
    return { ...c, score: c.score + loudBonus };
  });
  scored.sort((a, b) => b.score - a.score);
  globalThis.lastClipSelectionEngine = 'local transcript + loudness scorer';
  return scored.slice(0, target).sort((a, b) => a.start - b.start);
}

// Viral score with a ScaleReach-style breakdown (v4), computed only from
// signals this app actually measures: hook and turn wording in the opening
// seconds, speech pacing from the transcript, and the clip's real peak
// loudness plus audience-reaction markers. Nothing is invented: a clip with
// no loudness reading gets a neutral engagement score.
function computeViralScore(segmentText, wordsCount, clipDur, maxDb) {
  const text = String(segmentText || '').toLowerCase();
  let hook = 35;
  if (/\b(why|how|what if|here's why|kyun|kaise|socho|guess what|wait|imagine)\b/.test(text)) hook += 30;
  if (/\b(but|however|until|turns out|suddenly|actually|lekin|phir|magar|sach)\b/.test(text)) hook += 20;
  if (/^(no|stop|listen|look|secret|truth)\b/.test(text.trim())) hook += 15;
  hook = Math.min(100, hook);
  const wps = clipDur > 0 ? wordsCount / clipDur : 0;
  const pacing = Math.round(wps <= 0 ? 40 : Math.max(15, 100 - Math.abs(wps - 2.6) * 45));
  let engagement = maxDb === null || maxDb === undefined ? 50 : Math.round(Math.max(5, Math.min(100, (maxDb + 30) / 26 * 100)));
  if (/\[(laugh|applause|cheer)|laughing|laughter|applause|हंसी|हँस|तालिय/.test(text)) engagement = Math.min(100, engagement + 15);
  const overall = Math.round(hook * 0.4 + pacing * 0.35 + engagement * 0.25);
  return { overall, hook, pacing, engagement };
}

// Best-frame thumbnail for a clip (v4): one frame from inside the clip run
// through the same framing graph as the export, with the hook title burned
// across the bottom when a usable font exists. Any failure returns null and
// the clip simply has no thumbnail.
async function analyzeWithAI(duration, cues, localPath) {
  const astraKey = process.env.ASTRA_API_KEY;
  const geminiKey = (process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.startsWith('AIza')) ? process.env.GEMINI_API_KEY : null;
  const groqKey = process.env.GROQ_API_KEY;
  const apiKey = astraKey || process.env.CLIPSTREAM_AI_KEY || geminiKey || groqKey || process.env.OPENAI_API_KEY;
  if (!apiKey || !cues.length) {
    globalThis.lastClipSelectionEngine = 'local transcript scorer';
    return rerankLocalMoments(duration, cues, localPath);
  }
  const useGroq = Boolean(!astraKey && !process.env.CLIPSTREAM_AI_KEY && !geminiKey && groqKey);
  const activeSelectionEngine = astraKey
    ? `Astra Cloud AI (${process.env.ASTRA_MODEL || 'gpt-6.1-sol'})`
    : geminiKey
      ? `Gemini ${process.env.CLIPSTREAM_AI_MODEL || 'gemini-2.5-flash'}`
      : useGroq
        ? `Groq ${process.env.CLIPSTREAM_AI_MODEL || 'llama-3.3-70b-versatile'}`
        : `OpenAI-compatible ${process.env.CLIPSTREAM_AI_MODEL || 'gpt-4o-mini'}`;
  globalThis.lastClipSelectionEngine = activeSelectionEngine;
  const transcript = cues.map(c => `${c.start.toFixed(1)}-${c.end.toFixed(1)} ${c.text}`).join('\n');
  const chunks = [];
  // Keep every part of a long video's transcript in scope; ask one candidate per time block.
  // Enough chunks to fill the clip count: with a single 24k-character chunk a
  // 10-minute video produced exactly one AI request and therefore at most one
  // clip. Capped so a multi-hour VOD does not fan out into dozens of calls.
  const maxChars = Math.max(6000, Math.min(24000, Math.ceil(transcript.length / Math.max(1, targetClipCount(duration) + 2))));
  for (let i = 0; i < transcript.length; i += maxChars) chunks.push(transcript.slice(i, i + maxChars));
  let output = [];
  try {
  const perChunk = await mapLimit(chunks, 3, async (chunkText, i) => {
    const found = [];
    const prompt = `You are editing short-form vertical clips (Reels, Shorts, TikTok) from a long video. From the transcript section below, choose up to 3 moments a stranger would watch to the end.

What earns a place:
- It opens on a hook: a question, a bold claim, a number, a stake, a problem, or the first line of a story. Not a greeting, not "so anyway", not the middle of a sentence.
- It carries its own context: someone who never saw the video understands who, what and why within the first 10 seconds.
- It pays off: a reveal, a turn, a punchline, a concrete tip, a result, an emotional beat.
- It is one idea, 20-60 seconds, ending on the payoff instead of trailing off.

Avoid: intros, outros, subscribe asks, housekeeping, ad reads, sponsor segments, reactions or laughter with no setup, and anything that only makes sense if the viewer saw the two minutes around it.

Use the exact transcript timestamps and never cut a sentence in half at the edge. Return them strongest first with a "score" 0-100 for how likely a stranger is to watch to the end. Return only JSON: {"clips":[{"start":number,"end":number,"title":"short hook-style title","hook":"3-6 word punchy on-screen hook","category":"story|hot_take|funny|tip|clutch|reaction","description":"1-2 sentence social post caption","hashtags":["#shorts","#viral"],"highlight_words":["word1","word2"],"reason":"why this holds attention","score":number}]}. Video duration: ${duration}s.
TRANSCRIPT PART ${i + 1}/${chunks.length}:
${chunks[i]}`;
    let responseText;
    if (astraKey) {
      const model = process.env.ASTRA_MODEL || 'gpt-6.1-sol';
      const endpoint = (process.env.ASTRA_API_BASE || 'https://api.xingchiapi.com/v1').replace(/\/+$/, '') + '/responses';
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'authorization': `Bearer ${astraKey}`,
          'user-agent': 'opencode/1.0.0'
        },
        body: JSON.stringify({ model, input: prompt })
      });
      if (!response.ok) throw new Error(`Astra AI request failed (${response.status})`);
      const resData = await response.json();
      const assistantMsg = (resData.output || []).find(o => o.role === 'assistant');
      responseText = assistantMsg?.content?.[0]?.text;
    } else if (geminiKey) {
      const model = process.env.CLIPSTREAM_AI_MODEL || 'gemini-2.5-flash';
      const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${geminiKey}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseMimeType: 'application/json', temperature: 0.2 } })
      });
      if (!response.ok) throw new Error(`Gemini request failed (${response.status})`);
      responseText = (await response.json()).candidates?.[0]?.content?.parts?.[0]?.text;
    } else {
      const model = process.env.CLIPSTREAM_AI_MODEL || (useGroq ? 'llama-3.3-70b-versatile' : 'gpt-4o-mini');
      const endpoint = process.env.CLIPSTREAM_AI_BASE_URL || (useGroq ? 'https://api.groq.com/openai/v1/chat/completions' : 'https://api.openai.com/v1/chat/completions');
      const response = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model, temperature: 0.2, response_format: { type: 'json_object' }, messages: [{ role: 'user', content: prompt }] }) });
      if (!response.ok) throw new Error(`AI request failed (${response.status})`);
      responseText = (await response.json()).choices?.[0]?.message?.content;
    }
    const cleanJson = (responseText || '').replace(/```json/gi, '').replace(/```/g, '').trim();
    const parsed = JSON.parse(cleanJson || '{}');
    for (const clip of (parsed.clips || []).slice(0, 3)) {
      const start = Math.max(0, Number(clip.start));
      const end = Math.min(duration, Number(clip.end));
      if (!Number.isFinite(start) || !Number.isFinite(end) || end - start < 15 || end - start > 60) continue;
      const clipCues = cues.filter(c => c.end > start && c.start < end);
      if (clipCues.length) found.push({
        start, end, cues: clipCues,
        score: Math.max(0, Math.min(100, Number(clip.score) || 0)),
        title: String(clip.title || 'Transcript highlight').slice(0, 90),
        hook: String(clip.hook || '').slice(0, 70),
        category: String(clip.category || 'highlight').slice(0, 30),
        description: String(clip.description || '').slice(0, 300),
        hashtags: Array.isArray(clip.hashtags) ? clip.hashtags.slice(0, 6).map(h => String(h).slice(0, 32)) : [],
        highlightWords: Array.isArray(clip.highlight_words) ? clip.highlight_words.slice(0, 8).map(w => String(w).slice(0, 32)) : [],
        reason: String(clip.reason || 'Selected from the complete transcript.').slice(0, 240)
      });
    }
    return found;
  });
  output = perChunk.flat();
  const ranked = output.slice().sort((a, b) => (b.score || 0) - (a.score || 0));
  const chosen = [];
  const wanted = targetClipCount(duration);
  for (const cand of ranked) {
    if (chosen.length >= wanted) break;
    const clashes = chosen.some(x => Math.min(x.end, cand.end) - Math.max(x.start, cand.start) > (cand.end - cand.start) * 0.25);
    if (!clashes) chosen.push(cand);
  }
  const unique = chosen.sort((a, b) => a.start - b.start);
  if (unique.length) {
    globalThis.lastClipSelectionEngine = activeSelectionEngine;
    return unique;
  }
  } catch (err) { console.warn('AI clip selection failed; using transcript scorer:', err.message); }
  globalThis.lastClipSelectionEngine = output.length
    ? `local transcript scorer (${activeSelectionEngine} returned no usable clip)`
    : 'local transcript scorer (AI unavailable)';
  return rerankLocalMoments(duration, cues, localPath);
}

// ─── Fetch Real Video & Captions via yt-dlp ───────────────────────────────────
// Bandwidth accounting (P0c + MM-306): when the Groq backend is used, the
// ASR worker uploads the extracted audio (48 kbps mono MP3 ≈ 6,000 B/s of
// source) to api.groq.com — service-initiated egress on Render. The
// worker's fallback chain re-POSTs the whole file per attempt (English
// ≤3, other modes ≤2), so accounting goes through the bandwidth meter's
// conservative per-attempt estimator (server/bandwidth.js recordAsrUpload)
// instead of the old single-upload lower bound.
async function noteAsrEgress(file, captionMode = null) {
  if (!process.env.GROQ_API_KEY || process.env.CLIPSTREAM_ASR_BACKEND === 'local') return;
  try {
    const durationSec = await new Promise((resolve) => {
      execFile('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file],
        { timeout: 15000, windowsHide: true }, (err, stdout) => resolve(err ? NaN : Number.parseFloat(stdout)));
    });
    if (Number.isFinite(durationSec) && durationSec > 0) {
      bandwidth.recordAsrUpload({ durationSec, captionMode });
    }
  } catch { /* estimate is best-effort */ }
}

const pendingTranscripts = new Map();
// Effective ASR configuration for cache identity. This mirrors
// server/asr_worker.py and MUST be kept in sync with it:
//  - groq_script_fallback_enabled(): CLIPSTREAM_GROQ_SCRIPT_FALLBACK,
//    stripped and lower-cased, is OFF only for '0'/'off'/'false'/'no';
//    every other value (including unset) is ON.
//  - main(): backend = (CLIPSTREAM_ASR_BACKEND || '').lower-cased and
//    groq_key = (GROQ_API_KEY || '').strip(); the route is 'local' when
//    backend == 'local' or there is no Groq key, 'groq' when a key is
//    present and backend == 'groq', and 'groq-auto' when a key is present
//    and backend is neither 'local' nor 'groq' (Groq with local fallback).
// Transcripts produced under different effective configurations are not
// interchangeable, so both components are part of the cache identity.
function resolveAsrCacheConfig(env = process.env) {
  const fallbackSetting = (env.CLIPSTREAM_GROQ_SCRIPT_FALLBACK || '').trim().toLowerCase();
  const fallbackComponent = ['0', 'off', 'false', 'no'].includes(fallbackSetting) ? 'fb-off' : 'fb-on';
  const backend = (env.CLIPSTREAM_ASR_BACKEND || '').toLowerCase();
  const groqKey = (env.GROQ_API_KEY || '').trim();
  const backendComponent = (backend === 'local' || !groqKey) ? 'local' : (backend === 'groq' ? 'groq' : 'groq-auto');
  return { backendComponent, fallbackComponent };
}
async function transcribeCachedSource(file, language) {
  const stat = await fs.promises.stat(file);
  const { backendComponent, fallbackComponent } = resolveAsrCacheConfig();
  const identity = ['caption-v4', stat.size, stat.mtimeMs, language, process.env.CLIPSTREAM_ASR_MODEL || 'large-v3', backendComponent, fallbackComponent].join('|');
  const sidecar = file + '.' + language + '.asr.json';
  const saved = readJsonFile(sidecar, null);
  if (saved?.identity === identity && saved.result?.segments?.length) return saved.result;
  const key = file + '|' + identity;
  if (pendingTranscripts.has(key)) return pendingTranscripts.get(key);
  const job = runPythonJson(path.join(__dirname, 'asr_worker.py'), [file, language], 3600000).then(async result => {
    await noteAsrEgress(file, language);
    if (result.segments?.length) {
      const tmp = sidecar + '.' + randomBytes(8).toString('hex') + '.tmp';
      try {
        await fs.promises.writeFile(tmp, JSON.stringify({identity, result}));
        await fs.promises.rename(tmp, sidecar);
      } catch (error) { console.warn('Transcript cache write failed:', error.message); }
      finally { await fs.promises.rm(tmp, {force: true}).catch(() => {}); }
    }
    return result;
  }).finally(() => pendingTranscripts.delete(key));
  pendingTranscripts.set(key, job);
  return job;
}

async function fetchRealVideoAndCaptions(inputUrl, captionLang = 'english', options = {}) {
  if (USE_ACQUISITION_SERVICE) {
    await acquisitionService.validator.validate(inputUrl);
  }
  const parsed = new URL(inputUrl);
  const host = parsed.hostname.toLowerCase();
  // v4: any public HTTPS link yt-dlp can read is welcome (YouTube, Twitch,
  // Kick, Google Drive, Dropbox, Loom, Rumble, direct video files and more),
  // matching the input reach of tools like ScaleReach. Local and private
  // network addresses stay blocked.
  const privateHost = host === 'localhost' || host.endsWith('.local') || /^127\.|^10\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\.|^0\./.test(host);
  if (parsed.protocol !== 'https:' || privateHost) {
    throw new Error('Use a public HTTPS video link (YouTube, Twitch, Kick, Drive, Dropbox, Loom, Rumble or a direct video file).');
  }
  const fallbackId = ((host === 'youtu.be' || host === 'youtube.com' || host.endsWith('.youtube.com')) && extractYouTubeId(inputUrl)) || `vid_${createHash('md5').update(inputUrl).digest('hex').slice(0, 8)}`;
  // Remote mode (ACQUISITION_PROVIDER=remote) means the remote worker is the
  // only leg allowed to talk to the source. Every local yt-dlp call here runs
  // from Render's egress, which the source rejects: a metadata/subtitle probe
  // (`--skip-download --write-subs`) failed production on 2026-11-28 with
  // "ProxyError: Tunnel connection failed: 403 Forbidden" before the remote
  // acquire was ever attempted. So in this mode: no local yt-dlp, no cookie
  // jar, no YTDLP_PROXY - metadata comes from the worker's response and from
  // ffprobe on the file it delivered.
  const remoteMode = USE_ACQUISITION_SERVICE
    && (process.env.ACQUISITION_PROVIDER || '').trim().toLowerCase() === 'remote'
    && Boolean(acquisitionService.providers.get('remote'));
  const pythonExecutable = PYTHON_EXE;
  const cookiesPath = path.join(DATA_DIR, 'cookies.txt');
  const cookieArgs = (!remoteMode && fs.existsSync(cookiesPath) && fs.statSync(cookiesPath).size > 20) ? ['--cookies', cookiesPath] : [];
  const runOnce = (args, timeout = 300000) => new Promise((resolve, reject) => execFile(pythonExecutable, ['-m', 'yt_dlp', ...args], { timeout, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => err ? reject(new Error(stderr?.slice(-1200) || err.message)) : resolve(stdout.trim())));
  // The legacy egress proxy belongs to the local yt-dlp path only. In remote
  // mode it is neither read nor forwarded to the worker.
  const rawProxy = remoteMode ? '' : (process.env.YTDLP_PROXY || '').trim();
  const normProxy = (() => {
    if (!rawProxy) return '';
    // Strip accidental whitespace/newlines/tabs inside proxy strings (e.g. "@ brd.superproxy.io")
    const cleaned = rawProxy.replace(/^['"]|['"]$/g, '').replace(/\s+/g, '');
    if (!cleaned) return '';
    let candidate = '';
    if (/^[a-z]+:\/\//i.test(cleaned)) {
      candidate = cleaned;
    } else {
      const p4 = cleaned.split(':');
      if (p4.length === 4 && !cleaned.includes('@')) {
        candidate = `http://${encodeURIComponent(p4[2])}:${encodeURIComponent(p4[3])}@${p4[0]}:${p4[1]}`;
      } else {
        candidate = `http://${cleaned}`;
      }
    }
    try {
      return new URL(candidate).href.replace(/\/$/, '');
    } catch {
      console.warn('[yt-dlp] Invalid YTDLP_PROXY format; ignoring proxy');
      return '';
    }
  })();
  const proxyArgs = normProxy ? ['--proxy', normProxy] : [];
  // An explicit refusal is terminal. Never switch player identities or routes.
  const run = (args, timeout) => runOnce(['--ignore-config', '--js-runtimes', `node:${process.execPath}`,
    ...proxyArgs, ...cookieArgs, ...args], timeout);
  const maxH = (process.env.RENDER || process.env.LOW_MEMORY === '1') ? 720 : 1080;
  const formatArgs = ['-f', `bv*[height<=${maxH}][vcodec^=avc1]+ba[acodec^=mp4a]/bv*[height<=${maxH}]+ba/b[height<=${maxH}]/bv*+ba/b/best`, '-S', 'res,fps,vcodec:h264,acodec:m4a'];
  const cachedPath = path.join(DOWNLOADS_DIR, fallbackId + '.mp4');
  // Library sources are explicitly kept by video ID, outside the temporary download cache.
  const libraryPath = path.join(DATA_DIR, 'source-library', fallbackId + '.mp4');
  if (!fs.existsSync(cachedPath) && fs.existsSync(libraryPath)) {
    const staging = cachedPath + '.' + randomBytes(8).toString('hex') + '.tmp';
    try {
      await fs.promises.copyFile(libraryPath, staging);
      if (!fs.existsSync(cachedPath)) fs.renameSync(staging, cachedPath);
    } finally {
      fs.rmSync(staging, { force: true });
    }
  }
  const cachedDuration = fs.existsSync(cachedPath) ? await probeDurationSeconds(cachedPath).catch(() => 0) : 0;
  let info = '';
  if (remoteMode) {
    // No local metadata/subtitle request: the remote worker already fetched
    // this source, so title and duration come from its response and from
    // ffprobe on the delivered file (both filled in below).
    info = '';
  } else if (cachedDuration) {
    info = [fallbackId, fallbackId, cachedDuration].join('\n');
  } else {
    info = await run([...formatArgs, '--write-auto-subs', '--write-subs', '--sub-lang', 'hi,en', '--convert-subs', 'vtt', '--skip-download', '--no-playlist', '--no-warnings', '-o', path.join(DOWNLOADS_DIR, '%(id)s.%(ext)s'), '--print', '%(id)s', '--print', '%(title)s', '--print', '%(duration)s', '--print', '%(height)s', inputUrl], 90000);
  }
  const lines = info.split(/\r?\n/);
  const actualId = (lines[0] || fallbackId).replace(/[^\w-]/g, '').slice(0, 120) || fallbackId;
  let title = lines[1] || (remoteMode ? fallbackId : 'Video');
  // A direct link (archive.org, Drive, a plain .mp4) or a cache hit can leave
  // the metadata call without a usable duration. It must not stay 0: the clip
  // count and the heat-map buckets are both derived from it.
  let duration = Number(lines[2]) || 0;
  if (!(duration > 0) && fs.existsSync(cachedPath)) {
    duration = await probeDurationSeconds(cachedPath).catch(() => 0);
  }
  const finalVideo = path.join(DOWNLOADS_DIR, `${actualId}.mp4`);
  const subtitlePrefix = path.join(DOWNLOADS_DIR, actualId);
  // Subtitles already fetched alongside metadata above when available. In
  // remote mode none were fetched and none may be read from an older local
  // run: captions come from the existing transcription pipeline below.
  let rawCues = [];
  if (!remoteMode) {
    const subtitleFiles = fs.readdirSync(DOWNLOADS_DIR).filter(n => n.startsWith(`${actualId}.`) && n.endsWith('.vtt'));
    if (captionLang === 'english') {
      const enFile = subtitleFiles.find(n => n.includes('.en.'));
      if (enFile) rawCues = parseVTT(fs.readFileSync(path.join(DOWNLOADS_DIR, enFile), 'utf8'));
    } else {
      const preferredFile = subtitleFiles.find(n => n.includes('.hi.')) || (captionLang === 'hinglish' && subtitleFiles.find(n => n.includes('.en.')));
      if (preferredFile) {
        const cues = parseVTT(fs.readFileSync(path.join(DOWNLOADS_DIR, preferredFile), 'utf8'));
        // A "hi" track with zero Devanagari is not a Hindi transcript: YouTube
        // serves its machine-translated English there (seen on a Hindi story
        // VOD whose hi track read "He's like, Where are you going?"), and
        // burning that is exactly what inaccurate Hinglish captions look like.
        // Transcribe the real audio with Whisper instead.
        const isHindiTrack = /[\u0900-\u097F]/.test(cues.map(c => c.text || '').join(' '));
        if (preferredFile.includes('.hi.') && !isHindiTrack) {
          console.log(`Ignoring ${preferredFile}: no Devanagari text, so it is machine-translated English, not a Hindi transcript.`);
        } else {
          rawCues = cues;
        }
      }
    }
  }
  const cached = fs.existsSync(finalVideo) && fs.statSync(finalVideo).size >= 100000;
  // Declared at function scope: the return statement below uses these on
  // EVERY path, including the cache-hit path that skips the acquisition
  // block entirely. (They previously lived inside that block, so any
  // repeat URL crashed the job with "sourceHeight is not defined".)
  let sourceHeight = 0;
  let sourceSizeBytes = 0;
  let upgrade = false;
  if (cached && Number(lines[3]) > 0) {
    const height = await new Promise(resolve => execFile('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=height', '-of', 'csv=p=0', finalVideo],
      { timeout: 15000, windowsHide: true }, (err, out) => resolve(err ? 0 : Number(out))));
    upgrade = height > 0 && height < Number(lines[3]);
  }
  if (!cached || upgrade) {
    const pending = path.join(DOWNLOADS_DIR, `source-${randomBytes(8).toString('hex')}.mp4`);
    try {
      if (USE_ACQUISITION_SERVICE) {
        const userScope = String(options.userId || 'anon').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 32) || 'anon';
        const jobScope = String(options.jobId || randomBytes(6).toString('hex')).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48);
        const scopedJobId = `${userScope}_${jobScope}`;
        let acqResult = null;
        try {
          try {
            acqResult = await acquisitionService.acquire(inputUrl, {
              jobId: scopedJobId,
              proxyUrl: normProxy || undefined,
              provider: process.env.ACQUISITION_PROVIDER || undefined,
              quality: options.quality || 'auto',
            });
          } catch (primaryAcqErr) {
            const canLowMemFallback = !remoteMode && !isBotwallError(primaryAcqErr) && process.env.LOW_MEMORY === '1'
              && primaryAcqErr instanceof AcquisitionError
              && primaryAcqErr.code === ERROR_CODES.UNSUPPORTED;
            if (!canLowMemFallback) throw primaryAcqErr;
            console.warn('[acquisition] <=720p failed under LOW_MEMORY=1; retrying with 480p/360p fallback');
            acqResult = await acquisitionService.acquire(inputUrl, {
              jobId: `${scopedJobId}_lm`,
              provider: 'ytdlp_lowmem',
              proxyUrl: normProxy || undefined,
            });
          }
          persistAcquisitionQuota();
          sourceHeight = Number(acqResult.height) || 0;
          sourceSizeBytes = Number(acqResult.sizeBytes) || 0;
          // The acquisition service already probed the file; use that duration
          // instead of relying on yt-dlp's printed metadata.
          if (!(duration > 0) && Number(acqResult.durationSec) > 0) duration = Number(acqResult.durationSec);
          // In remote mode this is the only metadata the job gets: the title
          // travels back on the worker's response header.
          if (remoteMode) {
            const remoteTitle = String(acqResult.title || '').trim();
            if (remoteTitle) title = remoteTitle.slice(0, 300);
          }
          await fs.promises.copyFile(acqResult.filePath, pending);
          fs.renameSync(pending, finalVideo);
        } finally {
          if (acqResult?.jobId) {
            await acquisitionService.cleanup(acqResult.jobId).catch(() => {});
          }
        }
      } else {
        await run([...formatArgs, '--no-progress', '--socket-timeout', '30', '--retries', '3', '--merge-output-format', 'mp4', '--no-playlist', '-o', pending, inputUrl], 3600000);
        fs.renameSync(pending, finalVideo);
      }
    } catch (err) {
      if (err instanceof AcquisitionError && (
        err.code === ERROR_CODES.SSRF_BLOCKED ||
        err.code === ERROR_CODES.INVALID_URL ||
        err.code === ERROR_CODES.QUOTA_EXHAUSTED ||
        // An explicit access refusal is final: never fall back to the cached
        // copy as if the source had worked.
        err.code === ERROR_CODES.BOTWALL
      )) {
        throw err;
      }
      // No alternate source is tried here: a failed acquisition is reported.
      if (!cached) throw err;
      console.warn('Higher-resolution download unavailable; using the cached source.');
    } finally {
      fs.rmSync(pending, { force: true });
    }
  }
  if (!fs.existsSync(finalVideo)) throw new Error('yt-dlp did not produce an MP4 file. Check that FFmpeg is installed and the URL is publicly accessible.');

  // Ensure universal H.264 codec so HTML5 <video> can play preview in all browsers without AV1 extensions
  try {
    const vcodec = await new Promise((res) => {
      execFile('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name', '-of', 'default=noprint_wrappers=1:nokey=1', finalVideo], { timeout: 30000, windowsHide: true }, (e, o) => res(String(o || '').trim().toLowerCase()));
    });
    if (vcodec === 'av1' || vcodec === 'av01' || vcodec === 'vp9') {
      console.log(`Transcoding ${actualId}.mp4 from ${vcodec} to H.264 for instant browser preview playback...`);
      const tempH264 = path.join(DOWNLOADS_DIR, `${actualId}-h264-${randomBytes(6).toString('hex')}.mp4`);
      await new Promise((res, rej) => {
        execFile('ffmpeg', ['-y', '-i', finalVideo, ...getH264EncoderArgs('8000k'), '-c:a', 'aac', '-b:a', '192k', tempH264], { timeout: 300000, windowsHide: true }, (e) => e ? rej(e) : res());
      });
      if (fs.existsSync(tempH264) && fs.statSync(tempH264).size > 100000) {
        fs.renameSync(tempH264, finalVideo);
      }
    }
  } catch (probeErr) {
    console.warn('Video codec verification warning:', probeErr.message);
  }
  if (!(duration > 0)) {
    duration = await probeDurationSeconds(finalVideo).catch(() => 0);
    if (duration > 0) console.log(`[duration] probed ${duration.toFixed(2)}s from ${path.basename(finalVideo)}`);
  }
  let transcriptSource = 'downloaded captions';
  if (!rawCues.some(c => c.words?.length)) {
    try {
      const asr = await transcribeCachedSource(finalVideo, captionLang);
      if (asr.segments?.length) {
        rawCues = asr.segments;
        transcriptSource = 'local Whisper word timestamps';
      }
    } catch (error) {
      if (!rawCues.length) throw error;
    }
    if (!rawCues.length) throw new Error('Whisper could not detect speech in this video.');
  }
  // Sync the source to Drive in the background. Awaiting a full-video upload
  // here made users stare at "processing" for many extra minutes even though
  // their clips were already ready.
  if (process.env.CLIPSTREAM_SYNC_RAW_SOURCES === 'true') {
    driveUpload(finalVideo)
      .then(file => console.log(`Google Drive source sync complete: ${file?.name || finalVideo}`))
      .catch(err => console.warn('Google Drive source sync:', err.message));
  }
  if (!sourceHeight && fs.existsSync(finalVideo)) {
    // Cache-hit path: report the cached file's real height/size.
    sourceHeight = await probeVideoHeight(finalVideo);
    try { sourceSizeBytes = fs.statSync(finalVideo).size; } catch { /* informational only */ }
  }
  // Register the acquired source with the media registry (see
  // media-ownership.js). The bytes are cached by video ID and shared
  // internally — the pipeline reads them server-side for any user's job —
  // but DELIVERY is per-user (owner ruling, 2026-12-01): the first
  // acquirer is the owner, and every later user whose own job resolves
  // this same source (fresh download or cache hit — both pass through
  // here) is recorded as holding an access grant, so their previews and
  // exports work while the file stays closed to everyone else.
  mediaOwnership.register(`/downloads/${actualId}.mp4`, {
    ownerId: options.userId && options.userId !== 'anon' ? options.userId : null,
    kind: 'source',
  });
  if (options.userId && options.userId !== 'anon') {
    try { mediaOwnership.grantAccess(`/downloads/${actualId}.mp4`, options.userId); } catch {}
  }
  return { id: actualId, title, duration, videoUrl: `/downloads/${actualId}.mp4`, rawCues, localPath: finalVideo, transcriptSource, sourceUrl: inputUrl, driveSource: null, driveSourceError: null, sourceHeight, sourceSizeBytes, ownerId: options.userId && options.userId !== 'anon' ? options.userId : null };
}

async function makeKaraokeCues(cues, clipStart, clipEnd, captionLang) {
  const entries = [];
  let lastCueKey = '';
  let lastCueEnd = -Infinity;
  for (const cue of cues) {
    if (!(cue.end > clipStart && cue.start < clipEnd)) continue;
    const source = (cue.words || []).filter(w => cleanCaptionText(w.text) && !/[\[\]()]/.test(w.text) &&
      Number.isFinite(w.start) && Number.isFinite(w.end) && w.end > w.start);
    const original = source.map(w => cleanCaptionText(w.text)).join(' ') || cleanCaptionText(cue.text);
    if (!original) continue;
    // ASR (Groq especially) sometimes emits the same segment twice in a
    // row; without this the clip shows duplicated caption lines.
    const cueKey = original.toLowerCase().replace(/[\p{P}\p{S}]/gu, '').replace(/\s+/g, ' ').trim();
    if (cueKey && cueKey === lastCueKey && cue.start - lastCueEnd < 1.5) continue;
    lastCueKey = cueKey;
    lastCueEnd = cue.end;
    const mixedHindi = captionLang === 'hinglish' && /[A-Za-z]/.test(original) && /[\u0900-\u097f]/u.test(original);
    const contextual = mixedHindi && source.length ? await aiToHinglish(original) : null;
    let phrase = captionLang === 'hi' ? original : contextual && !/[\u0900-\u097f\u0600-\u06ff]/u.test(contextual)
      ? contextual : await convertSubtitle(original, captionLang);
    if (captionLang === 'hinglish') phrase = phrase.replace(/\bkriket\b/gi, 'cricket');
    const tokens = phrase.split(/\s+/).filter(Boolean);
    const needsTranslation = captionLang === 'english' && /[\u0900-\u097f\u0600-\u06ff]/u.test(original);
    if (!source.length || needsTranslation) {
      if (phrase) entries.push({ start: Number(cue.start), end: Number(cue.end), text: phrase, phrase: true });
      continue;
    }
    const localRoman = text => /^[A-Za-z]/.test(text) ? text.replace(/\bkriket\b/gi, 'cricket') : normalizeHinglishSpellings(restoreEnglishLoanwords(
      devanagariToHinglish(text.replace(/(?<![\p{L}\p{M}])सर(?![\p{L}\p{M}])/gu, 'sir'))
    )).replace(/\bkriket\b/gi, 'cricket');
    const preservesEnglish = source.every((word, i) => !/^[A-Za-z]/.test(word.text) ||
      tokens[i]?.toLowerCase() === word.text.toLowerCase());
    const aligned = tokens.length === source.length && preservesEnglish;
    for (let i = 0; i < source.length; i++) {
      const w = source[i];
      const latinWord = captionLang === 'hinglish' && /^[A-Za-z]/.test(w.text);
      const text = latinWord ? normalizeHinglishSpellings(restoreEnglishLoanwords(w.text)) : aligned ? tokens[i] : captionLang === 'hinglish' ? localRoman(w.text) : w.text;
      entries.push({ ...w, text });
    }
  }

  const clean = [];
  const comparable = text => text.toLowerCase().replace(/[\p{P}\p{S}]/gu, '').trim();
  entries.sort((a, b) => a.start - b.start);
  for (const entry of entries) {
    const word = { ...entry, start: Math.max(clipStart, entry.start), end: Math.min(clipEnd, entry.end) };
    if (!(word.end > word.start)) continue;
    const previous = clean.at(-1);
    if (previous && word.start < previous.end &&
      comparable(word.text) === comparable(previous.text)) continue;
    if (previous && word.start <= previous.start) continue;
    if (previous) previous.end = Math.min(previous.end, word.start);
    clean.push(word);
  }

  const output = [];
  for (let i = 0; i < clean.length;) {
    const group = [clean[i++]];
    while (!group[0].phrase && group.length < 5 && i < clean.length) {
      const last = group.at(-1);
      const next = clean[i];
      if (next.phrase || /[.!?।,;:]$/.test(last.text) || next.start - last.end > 0.35 ||
          next.end - group[0].start > 2.6 || group.map(w => w.text).join(' ').length + next.text.length + 1 > 34) break;
      group.push(next);
      i++;
    }
    const layoutText = group.map(w => w.text).join(' ');
    group.forEach((word, j) => output.push({
      start: word.start - clipStart,
      end: word.end - clipStart,
      text: group.slice(0, j + 1).map(w => w.text).join(' '),
      activeIndex: word.phrase ? -1 : j,
      layoutText,
    }));
  }
  return output;
}

// ─── Heat map (multi-signal moment graph) ────────────────────────────────────
// One pass over the audio with astats reset per bucket gives an RMS loudness
// series; combined with chat-replay density (when the source has one) and
// speech density from the transcript it produces the "heat across the video"
// graph: where the audience and the audio both spiked, there is a moment.
function measureLoudnessSeries(localPath, bucketSec) {
  return new Promise((resolve) => {
    const sr = 16000;
    const reset = Math.max(1, Math.round(sr * bucketSec));
    execFile('ffmpeg', ['-i', localPath, '-vn', '-af', `aresample=${sr},astats=metadata=1:reset=${reset},ametadata=print:key=lavfi.astats.Overall.RMS_level`, '-f', 'null', '-'],
      { timeout: 900000, maxBuffer: 128 * 1024 * 1024 }, (err, stdout, stderr) => {
        const text = `${stderr || ''}\n${stdout || ''}`;
        const points = [];
        let curTime = null;
        for (const line of text.split('\n')) {
          const tm = line.match(/pts_time:([0-9.]+)/);
          if (tm) curTime = parseFloat(tm[1]);
          const rm = line.match(/lavfi\.astats\.Overall\.RMS_level=(-?[0-9.]+|-inf)/);
          if (rm && curTime != null) points.push({ t: curTime, db: rm[1] === '-inf' ? -60 : parseFloat(rm[1]) });
        }
        resolve(points.length ? points : null);
      });
  });
}

async function computeHeatMap(videoInfo, chatInfo) {
  const duration = videoInfo.duration || 300;
  const bucketSec = duration > 10800 ? 30 : 10;
  const n = Math.max(1, Math.ceil(duration / bucketSec));
  const r2 = (v) => Math.round(v * 100) / 100;

  const speechRaw = new Array(n).fill(0);
  for (const cue of videoInfo.rawCues || []) {
    const words = Array.isArray(cue.words) && cue.words.length ? cue.words.length : String(cue.text || '').split(/\s+/).filter(Boolean).length;
    if (!words) continue;
    const mid = ((Number(cue.start) || 0) + (Number(cue.end) || 0)) / 2;
    speechRaw[Math.min(n - 1, Math.floor(mid / bucketSec))] += words;
  }

  let loud = new Array(n).fill(0);
  try {
    const points = (process.env.RENDER || process.env.LOW_MEMORY === '1') && duration < 300 ? null : await measureLoudnessSeries(videoInfo.localPath, bucketSec);
    if (points) {
      const best = new Array(n).fill(-60);
      for (const p of points) {
        const i = Math.min(n - 1, Math.floor(p.t / bucketSec));
        if (p.db > best[i]) best[i] = p.db;
      }
      loud = best.map(db => Math.max(0, Math.min(1, (db + 55) / 50)));
    }
  } catch (err) { console.warn('Heat loudness series failed:', err.message); }

  const chatRaw = new Array(n).fill(0);
  const hasChat = !!(chatInfo && Array.isArray(chatInfo.buckets) && chatInfo.buckets.length);
  if (hasChat) {
    const cs = chatInfo.bucketSec || 10;
    chatInfo.buckets.forEach((count, i) => {
      const j = Math.min(n - 1, Math.floor((i * cs + cs / 2) / bucketSec));
      chatRaw[j] += count;
    });
  }
  const norm = (arr) => { const max = Math.max(...arr, 0); return max > 0 ? arr.map(v => v / max) : arr.map(() => 0); };
  const speech = norm(speechRaw);
  const chat = norm(chatRaw);

  // Weights only apply to signals this source actually has (2026-11-27).
  // A free-tier short clip has no loudness series and no chat replay; the
  // fixed 0.70/0.30 weighting then capped heat at 0.30, below the old 0.50
  // peak threshold, and the graph came back empty for a perfectly valid
  // source. Missing signals hand their weight to the ones present.
  const weights = heatWeights({
    hasChat,
    hasLoudness: loud.some(v => v > 0),
    hasSpeech: speechRaw.some(v => v > 0),
  });

  const series = [];
  for (let i = 0; i < n; i++) {
    const heat = weights.loud * loud[i] + weights.chat * chat[i] + weights.speech * speech[i];
    series.push({ t: i * bucketSec, heat: r2(heat), loud: r2(loud[i]), chat: r2(chat[i]), speech: r2(speech[i]) });
  }

  const threshold = heatPeakThreshold(Math.max(...series.map(s => s.heat), 0));
  const candidates = [];
  for (let i = 0; i < n; i++) {
    const h = series[i].heat;
    if (h < threshold) continue;
    if (i > 0 && series[i - 1].heat > h) continue;
    if (i < n - 1 && series[i + 1].heat > h) continue;
    candidates.push({ t: series[i].t, heat: h });
  }
  candidates.sort((a, b) => b.heat - a.heat);
  const peaks = [];
  for (const p of candidates) {
    if (!peaks.some(c => Math.abs(c.t - p.t) < 45)) peaks.push(p);
    if (peaks.length >= 12) break;
  }
  peaks.forEach((p, i) => { p.rank = i + 1; });
  peaks.sort((a, b) => a.t - b.t);
  return { bucketSec, duration, hasChat, series, peaks };
}

// ─── Reaction composite (second export pass) ────────────────────────────────
// The recorded reaction (browser camera + mic) is composited onto the
// finished export as a bordered picture-in-picture at the top-left, with
// the reaction voice mixed under the clip audio. Doing it as a second
// pass keeps it independent of which export branch produced the clip
// (silence-cut, gameplay, logo, complex framing all work the same).
async function applyReaction(exportPath, reactionFile) {
  const probe = (args) => new Promise((res, rej) => execFile('ffprobe', args, { timeout: 30000, windowsHide: true }, (e, o) => e ? rej(e) : res(o)));
  const outDur = parseFloat(await probe(['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', exportPath])) || 0;
  const hasAudio = async (file) => {
    try { const s = JSON.parse(await probe(['-v', 'error', '-show_streams', '-of', 'json', file])); return (s.streams || []).some(x => x.codec_type === 'audio'); }
    catch { return false; }
  };
  const [expAudio, reacAudio] = [await hasAudio(exportPath), await hasAudio(reactionFile)];
  let fc = `[1:v]scale=320:-1,pad=iw+12:ih+12:6:6:white,format=yuv420p[reac];[0:v][reac]overlay=36:36[v]`;
  let audioMap;
  if (expAudio && reacAudio) {
    fc += `;[0:a]aresample=48000[a0];[1:a]aresample=48000[a1];[a0][a1]amix=inputs=2:duration=first:weights=1 0.85:normalize=0[a]`;
    audioMap = '[a]';
  } else if (reacAudio) {
    fc += `;[1:a]aresample=48000[a]`;
    audioMap = '[a]';
  } else {
    audioMap = '0:a?';
  }
  const tmpOut = exportPath.replace(/\.mp4$/, `-reac-${randomBytes(4).toString('hex')}.mp4`);
  const args = ['-y', ...hostedFilterThreadArgs(), ...hostedDecoderThreadArgs(), '-i', exportPath,
    '-stream_loop', '-1', ...hostedDecoderThreadArgs(), '-i', reactionFile, '-filter_complex', fc, '-map', '[v]', '-map', audioMap];
  if (outDur > 0) args.push('-t', String(outDur));
  args.push(...getH264EncoderArgs(EXPORT_BITRATE), '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', tmpOut);
  try {
    await new Promise((res, rej) => execFile('ffmpeg', args, { timeout: 300000, maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (e) => e ? rej(new Error('reaction composite ffmpeg failed')) : res()));
    fs.renameSync(tmpOut, exportPath);
  } finally {
    // A failed second pass must not leave a temporary sidecar behind.
    try { fs.rmSync(tmpOut, { force: true }); } catch {}
  }
}

// ─── Copyright-free music beds ──────────────────────────────────────────────
// The beds are synthesised note-by-note with ffmpeg's aevalsrc — no audio
// files, no samples, nothing licensed: the music is generated by the app
// itself at export time, so clips using it carry no copyright-claim risk.
const MUSIC_BEDS = {
  chill:     { L: 4, envPow: 1.5, pulse: false, chords: [[220.00, 261.63, 329.63], [174.61, 220.00, 261.63], [130.81, 196.00, 261.63], [196.00, 246.94, 293.66]] },
  upbeat:    { L: 2, envPow: 1.0, pulse: true,  chords: [[261.63, 329.63, 392.00], [196.00, 246.94, 293.66], [220.00, 261.63, 329.63], [174.61, 220.00, 261.63]] },
  cinematic: { L: 6, envPow: 2.0, pulse: false, chords: [[146.83, 220.00, 293.66], [116.54, 174.61, 233.08], [174.61, 220.00, 261.63], [130.81, 196.00, 261.63]] },
};
function musicBedExpression(style) {
  const bed = MUSIC_BEDS[style];
  const total = bed.L * bed.chords.length;
  const tone = (freqs) => freqs.map((f, j) => `${[1, 0.6, 0.45][j]}*sin(2*PI*${f}*t)`).join('+') + `+0.5*sin(2*PI*${(freqs[0] / 2).toFixed(2)}*t)`;
  let expr = tone(bed.chords[bed.chords.length - 1]);
  for (let i = bed.chords.length - 2; i >= 0; i--) {
    expr = `if(lt(mod(t,${total}),${(i + 1) * bed.L}),${tone(bed.chords[i])},${expr})`;
  }
  let full = `0.16*(${expr})*pow(sin(PI*mod(t,${bed.L})/${bed.L}),${bed.envPow})`;
  if (bed.pulse) full = `(${full})*(0.65+0.35*sin(2*PI*2*t))`;
  return full;
}
async function applyMusicBed(exportPath, style) {
  const dur = await probeDurationSeconds(exportPath);
  if (!dur || dur < 2) throw new Error('export too short for a music bed');
  const expr = musicBedExpression(style);
  const tmpPath = exportPath.replace(/\.mp4$/, `-music-${randomBytes(4).toString('hex')}.mp4`);
  const fadeOutStart = Math.max(0.5, dur - 1.5).toFixed(2);
  const args = ['-y', ...hostedFilterThreadArgs(), ...hostedDecoderThreadArgs(), '-i', exportPath,
    '-f', 'lavfi', ...hostedDecoderThreadArgs(), '-i', `aevalsrc='${expr}':s=44100`,
    '-filter_complex', `[1:a]afade=t=in:st=0:d=0.8,afade=t=out:st=${fadeOutStart}:d=1.5,pan=stereo|c0=c0|c1=c0[bed];[0:a][bed]amix=inputs=2:duration=first:weights=1 0.40:normalize=0,alimiter=limit=0.94[aout]`,
    '-map', '0:v', '-map', '[aout]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-t', dur.toFixed(3), '-movflags', '+faststart', tmpPath];
  try {
    await new Promise((resolve, reject) => execFile('ffmpeg', args, { timeout: 300000, maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (e) => e ? reject(new Error('music mix ffmpeg failed')) : resolve()));
    fs.renameSync(tmpPath, exportPath);
  } finally {
    try { fs.rmSync(tmpPath, { force: true }); } catch {}
  }
}

// ─── Generate Smart Vertical Clips ───────────────────────────────────────────
// ─── Bounded clip preview renditions (infra mission P0c) ────────────────────
// Clip cards used to stream the FULL source file (typical ~51 MB, cap
// 500 MB) just to show a ~30 s window — the largest single Render-egress
// leak in the root-cause report. Each VOD clip now gets a small rendition
// of only its own window (<=480 px wide, CRF 30, faststart) stored in
// /exports and registered owner-only; the card plays that instead (see
// renderClips in public/index.html). Exports still use the full source.
// Podcast clips are skipped: their previews are rendered on request.
// Disable with CLIP_PREVIEW_RENDITIONS=off.
async function renderClipPreview(videoInfo, clip) {
  if (process.env.CLIP_PREVIEW_RENDITIONS === 'off') return;
  // The rendition filename is scoped to the job owner (short hash of the
  // user id). Renditions are small derived artefacts, not the shared
  // source: when two users process the same cached source, an unscoped
  // name would collide — the registry's first-owner-wins rule would then
  // lock the second user out of their OWN clip preview and hand it to
  // the first user instead (found by the P1 media smoke, 2026-12-01).
  // Per-user names keep filename and ownership in agreement; the source
  // itself stays deduplicated as before.
  const ownerScope = videoInfo.ownerId ? createHash('sha256').update(videoInfo.ownerId).digest('hex').slice(0, 8) : 'anon';
  const name = `preview-${videoInfo.id}-${clip.clipNumber}-${ownerScope}.mp4`;
  const outPath = path.join(EXPORTS_DIR, name);
  const rel = `/exports/${name}`;
  if (!fs.existsSync(outPath) || !fs.statSync(outPath).size) {
    await new Promise((resolve, reject) => execFile('ffmpeg', [
      '-y', '-ss', String(clip.startTime), '-i', videoInfo.localPath, '-t', String(Math.max(1, clip.duration)),
      '-vf', "scale='min(480,iw)':-2:force_divisible_by=2", '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '30',
      '-c:a', 'aac', '-b:a', '64k', '-movflags', '+faststart', outPath,
    ], { timeout: 240000, windowsHide: true }, (e) => (e ? reject(new Error('preview ffmpeg failed')) : resolve())));
  }
  if (!fs.statSync(outPath).size) throw new Error('preview rendition is empty');
  mediaOwnership.register(rel, { ownerId: videoInfo.ownerId || null, kind: 'clip-preview' });
  clip.previewUrl = rel;
}

async function generateSmartClips(videoInfo, captionLang, captionStyle, framingStyle = 'auto') {
  const duration = videoInfo.duration || 300;
  const moments = await analyzeWithAI(duration, videoInfo.rawCues || [], videoInfo.localPath);

  // Chat-spike moments: for a Twitch VOD or a YouTube video that was a
  // livestream, the chat replay is a second audience signal on top of the
  // transcript. Where chat exploded, there is a moment — and the clip starts
  // 20 seconds before the spike, because chat reacts after the moment.
  // Best-effort: no readable chat replay, no change to the clips.
  let chatInfo = null;
  const isTwitchUrl = /twitch\.tv/i.test(videoInfo.sourceUrl || '');
  if (videoInfo.sourceUrl && framingStyle !== 'podcast' && (isTwitchUrl || duration >= 1200)) {
    try { chatInfo = await getChatCandidates(videoInfo.sourceUrl, duration, DOWNLOADS_DIR); }
    catch (err) { console.warn('Chat spike analysis failed:', err.message); }
  }
  globalThis.lastChatInfo = chatInfo;
  if (chatInfo?.spikes?.length) {
    for (const spike of chatInfo.spikes) {
      const overlap = moments.find(m => Math.min(m.end, spike.end) - Math.max(m.start, spike.start) > (spike.end - spike.start) * 0.3);
      if (overlap) { overlap.chatSpike = spike; continue; }
      if (moments.length >= targetClipCount(duration) + 2) break;
      moments.push({
        start: spike.start, end: spike.end,
        cues: (videoInfo.rawCues || []).filter(c => c.end > spike.start && c.start < spike.end),
        score: 0,
        title: 'Chat spike moment',
        reason: `Chat exploded here — ${spike.peakCount} messages in 10 seconds (${spike.multiple}× the stream's usual ${spike.baseline}). Clip starts 20s before the spike, because chat reacts after the moment.`,
        chatSpike: spike,
      });
    }
    moments.sort((a, b) => a.start - b.start);
  }
  // Heat map over the whole video (loudness + chat + speech). Best-effort:
  // the results page draws it when present, and each clip gets a heat score.
  let heatMap = null;
  try { if (framingStyle !== 'podcast') heatMap = await computeHeatMap(videoInfo, chatInfo); }
  catch (err) { console.warn('Heat map failed:', err.message); }
  globalThis.lastHeatMap = heatMap;
  const heatAt = (start, end) => {
    if (!heatMap) return null;
    let max = 0;
    for (const b of heatMap.series) if (b.t + heatMap.bucketSec > start && b.t < end && b.heat > max) max = b.heat;
    return Math.round(max * 100);
  };

  if (!moments.length) throw new Error('Whisper could not find enough speech to create clips from this video.');

  const clips = [];
  const enrichJobs = [];
  for (let i = 0; i < moments.length; i++) {
    const sTime = moments[i].start;
    const eTime = moments[i].end;
    const clipDur = eTime - sTime;

    const cuesInSegment = videoInfo.rawCues.filter(c => (c.start < eTime && c.end > sTime));

    const timedCaptions = await makeKaraokeCues(cuesInSegment, sTime, eTime, captionLang);

    if (!timedCaptions.length) continue;

    const primaryLine = timedCaptions[0]?.text || "VIRAL HIGHLIGHT";

    clips.push({
      id: `clip-${videoInfo.id}-${i + 1}`,
      clipNumber: i + 1,
      title: moments[i].title || `Clip ${i + 1} — ${videoInfo.title.slice(0, 36)}`,
      hookType: moments[i].category || "STORY_HOOK",
      hook: moments[i].hook || '',
      description: moments[i].description || '',
      hashtags: moments[i].hashtags || [],
      highlightWords: moments[i].highlightWords || [],
      duration: clipDur,
      startTime: sTime,
      endTime: eTime,
      viralScore: null,
      captionText: primaryLine,
      timedCaptions: timedCaptions.map(cue => ({ ...cue, presentation: captionPresentation(cue, captionStyle) })),
      previewMode: 'center fallback',
      captionLang,
      captionStyle,
      videoUrl: videoInfo.videoUrl,
      realTitle: videoInfo.title,
      reason: moments[i].reason || `Selected from the full transcript at ${sTime.toFixed(1)}s–${eTime.toFixed(1)}s.`,
      chatSpike: moments[i].chatSpike || null,
      heatScore: heatAt(sTime, eTime)
    });
    enrichJobs.push({ clip: clips.at(-1), sTime, clipDur, cuesInSegment });
  }

  // Podcast framing and preview rendering start on request. VOD still
  // analyses framing during processing and shares it with export.
  // Hosted runs enrich one clip at a time: each enrichment spawns the
  // face-analysis Python worker, and two in parallel plus Node approach
  // the 512 MB hosted memory cap (see the heavy-pipeline gate above).
  await mapLimit(enrichJobs, (process.env.RENDER || process.env.LOW_MEMORY === '1') ? 1 : 4, async (job) => {
    const { clip, sTime, clipDur, cuesInSegment } = job;
    // Bounded preview rendition (P0c): failure is non-fatal — the card
    // falls back to streaming the source, exactly as before.
    if (!videoInfo.audioOnly && framingStyle !== 'podcast') {
      try { await renderClipPreview(videoInfo, clip); }
      catch (previewError) { console.warn('Clip preview rendition failed; card falls back to the source:', previewError.message); }
    }
    if (videoInfo.audioOnly) {
      clip.framingStyle = 'browser-local';
      clip.previewMode = 'browser-canvas';
    } else if (framingStyle === 'podcast') {
      clip.framingStyle = 'podcast';
      clip.previewMode = 'podcast 50/50';
    } else try {
      const framingKey = {
        videoPath: videoInfo.localPath, start: sTime, duration: clipDur, framingStyle,
        ownerScope: videoInfo.framingOwnerScope || framingOwnerScope({ userId: videoInfo.ownerId }),
      };
      let framing = framingCache.get(framingKey);
      if (!framing) {
        framing = await buildVerticalFilter(videoInfo.localPath, sTime, clipDur, normalizeFramingStyle(framingStyle));
        framingCache.set(framingKey, framing);
      }
      clip.framingStyle = framingStyle;
      clip.previewMode = framing.mode;
      clip.previewCenters = framing.previewCenters || [];
      clip.previewPath = framing.previewPath;
    } catch (frameError) {
      console.warn('Framing analysis failed for one clip; preview uses centre crop:', frameError.message);
    }
    // Viral score (v4, ScaleReach-style): from the clip's real hook
    // wording, pacing and peak loudness.
    try {
      const maxDb = await measureWindowVolume(videoInfo.localPath, sTime, clipDur);
      const segText = cuesInSegment.map(c => c.text).join(' ');
      const wordCount = (segText.match(/[\p{L}\p{N}']+/gu) || []).length;
      const vs = computeViralScore(segText, wordCount, clipDur, maxDb);
      clip.viralScore = vs.overall;
      clip.scoreBreakdown = { hook: vs.hook, pacing: vs.pacing, engagement: vs.engagement };
    } catch (scoreError) {
      console.warn('Viral score failed for one clip:', scoreError.message);
    }
  });

  return clips;
}

// ─── Live Clipping Manager ───────────────────────────────────────────────────
// The live words judge: the same moment picker the VOD flow uses (Gemini when
// a key is set, the local transcript + loudness scorer otherwise), run on one
// live transcript window. Cues arrive in stream time; the picker works in
// window-relative time, so shift in and shift the moments back out.
async function judgeLiveWindow(cues, windowStart) {
  const rel = cues.map(c => ({ ...c, start: Math.max(0, c.start - windowStart), end: Math.max(0, c.end - windowStart) }));
  const duration = rel.reduce((max, c) => Math.max(max, c.end), 0);
  if (duration < 10 || rel.length < 3) return [];
  const moments = await analyzeWithAI(duration, rel, null);
  return moments.slice(0, 2).map(m => ({
    ...m,
    start: m.start + windowStart,
    end: m.end + windowStart,
  }));
}

const remoteLiveMode = process.env.VIRACUT_LIVE_MODE || (process.env.RENDER === 'true' ? 'off' : '');
const workerMode = remoteLiveMode === 'worker';
// December upper limits (infra mission P3): the live budget env may set
// lower caps, never higher ones. A missing/invalid value passes through
// untouched so createLiveBudget keeps failing loudly on misconfiguration.
function clampLiveCap(raw, max, name) {
  const n = Number(raw);
  if (Number.isFinite(n) && n > max) {
    console.warn(`[live] ${name} exceeds the approved ${max} maximum; clamped.`);
    return max;
  }
  return n;
}
const LIVE_CAPS = {
  maxSeconds: clampLiveCap(process.env.VIRACUT_LIVE_BUDGET_SECONDS, DECEMBER_CAPS.liveSeconds, 'VIRACUT_LIVE_BUDGET_SECONDS'),
  maxBytes: clampLiveCap(process.env.VIRACUT_LIVE_BUDGET_BYTES, DECEMBER_CAPS.liveBytes, 'VIRACUT_LIVE_BUDGET_BYTES'),
};
// Shared account-wide resource accounting (infra mission P3): rolls the
// Render bandwidth meter and every Freestyle worker ledger into one
// founder-visible summary (GET /api/admin/resources). All getters are
// cheap/cached; an unreachable worker reports null, never a fake zero.
const resourceAccounting = createResourceAccounting({
  getRenderBandwidth: () => bandwidth.status(),
  getAcquisitionApp: () => acquisitionService.budget.getStats(),
  getAcquisitionWorker: () => getAcquisitionWorkerStatus(),
  getRenderWorker: () => getRenderWorkerStatus(),
  getLiveLedger: () => readJsonFile(path.join(DATA_DIR, 'live-usage.json'), null),
  liveCaps: {
    maxSeconds: Number.isFinite(LIVE_CAPS.maxSeconds) ? LIVE_CAPS.maxSeconds : DECEMBER_CAPS.liveSeconds,
    maxBytes: Number.isFinite(LIVE_CAPS.maxBytes) ? LIVE_CAPS.maxBytes : DECEMBER_CAPS.liveBytes,
  },
});
if (workerMode && (process.env.VIRACUT_LIVE_NETWORK_ISOLATED !== '1' || !/^[\w.-]{1,32}$/.test(process.env.VIRACUT_LIVE_NETWORK_INTERFACE || ''))) {
  throw new Error('Remote live worker requires verified private-network egress isolation.');
}
const liveBounds = workerMode ? {
  seconds: Number(process.env.VIRACUT_LIVE_SECONDS || 1800),
  kbps: Number(process.env.VIRACUT_LIVE_KBPS || 1500),
  diskBytes: Number(process.env.VIRACUT_LIVE_DISK_BYTES || 320000000),
  // Staging may shorten the rolling buffer (e.g. 1) so rollover can be proven
  // inside a small awake/transfer budget. Production default stays 20.
  bufferMin: (() => {
    const raw = process.env.VIRACUT_LIVE_BUFFER_MIN;
    if (raw === undefined || raw === '') return 20;
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < 1 || value > 120) throw new Error('VIRACUT_LIVE_BUFFER_MIN must be an integer between 1 and 120.');
    return value;
  })(),
  networkBytes() {
    const base = '/sys/class/net/' + process.env.VIRACUT_LIVE_NETWORK_INTERFACE + '/statistics/';
    const read = name => {
      const value = fs.readFileSync(base + name, 'utf8').trim();
      if (!/^\d+$/.test(value)) throw new Error('Invalid network counters.');
      return BigInt(value);
    };
    return read('rx_bytes') + read('tx_bytes');
  },
  async validateMediaUrl(url) {
    const parsed = new URL(url);
    if (parsed.username || parsed.password || parsed.port) throw Error('Invalid media endpoint.');
    const validated = await new SourceValidator({ allowedProtocols: ['https:'] }).validate(url);
    return validated.url;
  },
  ...createLiveBudget({
    file: path.join(DATA_DIR, 'live-usage.json'),
    period: process.env.VIRACUT_LIVE_BILLING_PERIOD,
    maxSeconds: LIVE_CAPS.maxSeconds,
    maxBytes: LIVE_CAPS.maxBytes,
    requireExisting: true,
  }),
} : null;
const renderGate = createRenderGate();
function tryAcquireRender() {
  return renderGate.tryAcquire();
}
const live = createLiveManager({
  enableWatch: !remoteLiveMode && process.env.ENABLE_SCHEDULER !== '0',
  // The bounded pilot ran the worker manual-only (a deliberate safety
  // scope for its first proof). The product objective is automatic
  // clipping, so worker sessions now judge peaks and auto-clip by
  // default; VIRACUT_LIVE_MANUAL_ONLY=1 restores the pilot behaviour as
  // a kill switch. Usage stays bounded by the worker budget ledger and,
  // in control mode, by per-plan entitlements.
  manualExportsOnly: process.env.VIRACUT_LIVE_MANUAL_ONLY === '1',
  downloadsDir: DOWNLOADS_DIR,
  exportsDir: EXPORTS_DIR,
  dataDir: DATA_DIR,
  asrWorkerPath: path.join(__dirname, 'asr_worker.py'),
  runPythonJson,
  buildVerticalFilter,
  buildKaraokeAss: buildLegacyCaptionAss,
  makeKaraokeCues,
  driveUpload,
  // Live clips and recaps land in /exports like every other render: the
  // session owner becomes the media owner (audit S-7).
  onMediaCreated: (filename, ownerId, kind) => {
    try { mediaOwnership.register(`/exports/${filename}`, { ownerId: ownerId || null, kind }); } catch {}
  },
  broadcast: broadcastSSE,
  judgeLiveWindow,
  liveBounds,
  tryAcquireRender,
  withHeavySlot,
});

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    let settled = false;
    req.on('data', c => {
      if (settled) return;
      body += c;
      if (body.length > 1024 * 1024) {
        settled = true;
        reject(new Error('Request body is too large.'));
        req.destroy();
      }
    });
    req.on('end', () => { if (settled) return; settled = true; try { resolve(JSON.parse(body || '{}')); } catch { reject(new Error('Request body must be JSON.')); } });
    req.on('error', err => { if (!settled) { settled = true; reject(err); } });
  });
}

// Owner-only operations (brand kit, scheduler, storage cleanup, cookie and
// gameplay management, Drive/YouTube connection) require an admin session —
// or a loopback request, which is the owner's own PC running the local app.
function isLoopbackRequest(req) {
  // Hosted (Render): the platform router can present as loopback, so a
  // loopback source proves nothing there — owner routes need the admin
  // session. The loopback allowance is only for the owner's own PC,
  // where the local app runs without the RENDER env marker.
  if (process.env.RENDER === 'true') return false;
  const a = String(req.socket?.remoteAddress || '');
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}
// Real client IP for rate limiting. Behind Render the socket address is
// the platform router (shared by every visitor), so the first
// x-forwarded-for hop is the client — trusted only when RENDER marks the
// hosted deployment, mirroring isLoopbackRequest's proxy posture. On a
// direct connection the header is ignored, so it cannot be spoofed.
function clientIp(req) {
  if (process.env.RENDER === 'true') {
    const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (xff) return xff.replace(/^::ffff:/, '');
  }
  return String(req.socket?.remoteAddress || 'unknown').replace(/^::ffff:/, '');
}
const rateLimiter = process.env.RATE_LIMIT === 'off' ? null : createRateLimiter();
function requireOwnerAccess(req, res) {
  if (auth.getSessionUser(req)?.isAdmin || isLoopbackRequest(req)) return true;
  sendJson(res, 403, { error: 'Owner access required. Sign in as the owner.' });
  return false;
}

// ─── HTTP Server ──────────────────────────────────────────────────────────────
const getCampaigns = createCampaignFeed();
const hdExports = new Map();
// D2: persisted HD export job receipts (data/export-jobs.json, mirrored via
// the persister) so a restart mid-export recovers a clean retryable state
// instead of a 404, and boot can sweep confirmed partial artifacts.
const exportJobStore = createExportJobStore({ dataDir: DATA_DIR, persister });
const liveEntitlements = remoteLiveMode === 'control'
  ? createLiveEntitlements({ file: path.join(DATA_DIR, 'live-usage-accounts.json'), persister })
  : null;
const remoteLive = createLiveTransport({
  mode: remoteLiveMode, token: process.env.VIRACUT_LIVE_WORKER_TOKEN || process.env.VIRACUT_LIVE_TOKEN, workerUrl: process.env.VIRACUT_LIVE_WORKER_URL,
  allowedSources: process.env.VIRACUT_LIVE_ALLOWED_SOURCES,
  sourcePolicy: process.env.VIRACUT_LIVE_SOURCE_POLICY === 'platforms' ? 'platforms' : 'allowlist',
  live, auth, billing, exportsDir: EXPORTS_DIR, sendJson, entitlements: liveEntitlements,
  reserveTransfer: workerMode ? bytes => liveBounds.reserve({ seconds: 0, bytes }) : null,
});
const archive = persister.exportArchive;
const server = http.createServer((req, res) => {
  handleRequest(req, res).catch(error => {
    if (res.headersSent) return res.destroy();
    if (error?.code === 'BILLING_STORE_UNAVAILABLE') return sendJson(res, 503, { error: error.message, code: error.code });
    console.error('Unhandled HTTP request failure.', error?.name);
    sendJson(res, 500, { error: 'Unexpected server error.' });
  });
});

async function handleRequest(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  // Bandwidth accounting: count every byte this response carries (plus a
  // per-response overhead estimate). Attribution defaults to the route
  // class; the media handler refines req.bwClass for media responses.
  bandwidth.instrument(req, res, (r) => auth.getSessionUser(r)?.id || null);
  // Bandwidth protection: starting a live session is an expensive
  // operation. This single check covers every live mode (local, control,
  // worker) because all of them enter through POST /api/live/start.
  if (url.pathname === '/api/live/start' && req.method === 'POST' && !bandwidth.guardForUser(auth.getSessionUser(req)?.id || null, 'expensive').allowed) {
    return sendJson(res, 503, { error: 'Live clipping is temporarily paused to protect the service. The site, your account and your saved projects are unaffected — please try again after the monthly bandwidth allowance renews.', code: 'BANDWIDTH_PAUSED' });
  }
  // Per-IP API rate limiting (server/rate-limit.js). Skipped on the
  // bounded-live worker (its only client is the app server itself, and it
  // is already bearer-token + single-flight protected) and for non-API
  // traffic (static files and media ranges are not an abuse vector here).
  if (!workerMode && rateLimiter && url.pathname.startsWith('/api/')) {
    const verdict = rateLimiter.check({ ip: clientIp(req), method: req.method, pathname: url.pathname });
    if (verdict.limited) {
      res.setHeader('Retry-After', String(verdict.retryAfter));
      return sendJson(res, 429, { error: 'Too many requests. Please slow down and try again in a few seconds.' });
    }
    // Account-aware second key for writes: a signed-in account keeps its
    // write budget even if its IP changes (mobile networks, VPNs), so
    // rotating IPs cannot multiply one account's write allowance. Read
    // polling is unaffected — it stays keyed by IP only, generously.
    if (req.method === 'POST' || req.method === 'PUT' || req.method === 'DELETE') {
      const sessUser = auth.getSessionUser(req);
      if (sessUser?.id) {
        const acctVerdict = rateLimiter.check({ ip: `acct:${sessUser.id}`, method: req.method, pathname: url.pathname });
        if (acctVerdict.limited) {
          res.setHeader('Retry-After', String(acctVerdict.retryAfter));
          return sendJson(res, 429, { error: 'Too many requests from this account. Please slow down and try again in a few seconds.' });
        }
      }
    }
  }
  if (!workerMode && url.pathname === '/api/live/capabilities' && req.method === 'GET') {
    res.setHeader('Cache-Control', 'private, no-store');
    let controlCanStart = false;
    if (remoteLiveMode === 'control') {
      const user = auth.getSessionUser(req);
      let tier = null;
      if (user) {
        let wallet = null;
        try { wallet = await billing.getOrCreateWallet(user.walletId); } catch { /* treated as unpaid */ }
        tier = liveTierFor({ isAdmin: Boolean(user.isAdmin), isPaid: Boolean(wallet?.isPaid), planName: wallet?.planName });
      }
      controlCanStart = Boolean(
        user && tier
        && process.env.VIRACUT_LIVE_WORKER_URL?.trim()
        && (process.env.VIRACUT_LIVE_WORKER_TOKEN?.trim() || process.env.VIRACUT_LIVE_TOKEN?.trim())
        && (process.env.VIRACUT_LIVE_SOURCE_POLICY === 'platforms' || process.env.VIRACUT_LIVE_ALLOWED_SOURCES?.trim()),
      );
    }
    // Live-minute usage for the signed-in user, from the same entitlements
    // ledger that gates session starts — the client renders these numbers
    // verbatim and never invents its own. monthlySec null = no monthly cap
    // (founder). Absent entirely when signed out or on a free tier.
    let liveUsage = null;
    if (remoteLiveMode === 'control') {
      const user = auth.getSessionUser(req);
      if (user) {
        let wallet = null;
        try { wallet = await billing.getOrCreateWallet(user.walletId); } catch { /* treated as unpaid */ }
        const tier = liveTierFor({ isAdmin: Boolean(user.isAdmin), isPaid: Boolean(wallet?.isPaid), planName: wallet?.planName });
        if (tier) {
          liveUsage = liveEntitlements
            ? liveEntitlements.usage(user.id, tier)
            : { tier: tier.name, usedSec: 0, reservedSec: 0, monthlySec: tier.monthlySec, sessionSec: tier.sessionSec, period: new Date().toISOString().slice(0, 7) };
          if (!Number.isFinite(liveUsage.monthlySec)) liveUsage = { ...liveUsage, monthlySec: null };
        }
      }
    }
    return sendJson(res, 200, {
      mode: remoteLiveMode || 'local',
      canStart: remoteLiveMode === 'control' ? controlCanStart : !remoteLiveMode,
      liveUsage,
    });
  }
  if (remoteLive && (workerMode || url.pathname.startsWith('/api/live/'))) {
    remoteLive(req, res, url).catch(() => {
      if (!res.headersSent && !res.destroyed) sendJson(res, 503, { error: 'Remote live unavailable.' });
      else res.destroy();
    });
    return;
  }

  if (url.pathname === '/api/free-access/status' && req.method === 'GET') {
    const bw = bandwidth.status();
    const acq = acquisitionService.budget.status();
    const rw = getRenderWorkerStatus();
    const rwPct = rw?.ledger?.totals ? Math.round(((rw.ledger.totals.transferBytes || 0) / DECEMBER_CAPS.renderTransferBytes) * 10000) / 100 : 0;
    const acqPct = acq.maxMonthlyBytes ? Math.round((acq.monthlyBytesUsed / acq.maxMonthlyBytes) * 10000) / 100 : 0;
    return sendJson(res, 200, evaluateFreeAccess({
      renderPct: bw.pct || 0,
      freestyleAcqPct: acqPct,
      freestyleRenderPct: rwPct,
    }));
  }

  if (url.pathname === '/api/campaigns' && req.method === 'GET') {
    getCampaigns().then(data => sendJson(res, 200, data)).catch(error => sendJson(res, 503, { error: error.message }));
    return;
  }

  if ((url.pathname === '/healthz' || url.pathname === '/api/health') && req.method === 'GET') {
    (async () => {
      const cookiesPath = path.join(DATA_DIR, 'cookies.txt');
      const hasCookies = fs.existsSync(cookiesPath) && fs.statSync(cookiesPath).size > 20;
      const groqActive = Boolean(process.env.GROQ_API_KEY);
      sendJson(res, 200, {
        ok: true,
        brand: 'Clipvoro',
        cloud: Boolean(process.env.RENDER || process.env.LOW_MEMORY === '1'),
        exportQuality: exportQualityCapability(process.env),
        asr: groqActive ? 'Groq Whisper v3' : 'Local Whisper',
        ai: groqActive ? (process.env.CLIPSTREAM_AI_MODEL === 'openai/gpt-oss-120b' ? 'Groq GPT-OSS 120B' : 'Groq') : (process.env.GEMINI_API_KEY ? 'Gemini Flash' : 'Local Scorer'),
        driveConnected: googleVerified && fs.existsSync(DRIVE_TOKEN_FILE),
        cookiesConfigured: hasCookies,
        memory: memorySnapshot(),
        heavy: heavySnapshot(),
        uptimeSec: Math.round(process.uptime()),
        subsystems: {
          acquisition: {
            enabled: USE_ACQUISITION_SERVICE,
            providers: acquisitionService.providers.list(),
          },
        },
      });
    })().catch(err => sendJson(res, 500, { ok: false, error: err.message }));
    return;
  }

  // Instant link preview (PeakCut-style "Ready" card) using public oEmbed / metadata
  if (url.pathname === '/api/oembed' && req.method === 'GET') {
    (async () => {
      const rawUrl = (url.searchParams.get('url') || '').trim();
      if (!rawUrl) return sendJson(res, 400, { error: 'Missing url' });
      try {
        const parsed = new URL(rawUrl);
        if (parsed.protocol !== 'https:') return sendJson(res, 400, { error: 'HTTPS required' });
        const host = parsed.hostname.toLowerCase();
        if (host === 'youtu.be' || host === 'youtube.com' || host.endsWith('.youtube.com')) {
          const ytId = extractYouTubeId(rawUrl);
          const oe = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(rawUrl)}&format=json`, { signal: AbortSignal.timeout(5000) });
          if (oe.ok) {
            const data = await oe.json();
            return sendJson(res, 200, {
              ok: true,
              platform: 'youtube',
              title: data.title || 'YouTube Video',
              author: data.author_name || 'YouTube',
              thumbnail: data.thumbnail_url || (ytId ? `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg` : ''),
            });
          }
          if (ytId) {
            return sendJson(res, 200, {
              ok: true,
              platform: 'youtube',
              title: 'YouTube Video',
              author: 'YouTube',
              thumbnail: `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg`,
            });
          }
        }
        if (host === 'twitch.tv' || host.endsWith('.twitch.tv')) {
          const parts = parsed.pathname.split('/').filter(Boolean);
          return sendJson(res, 200, {
            ok: true,
            platform: 'twitch',
            title: parts[0] === 'videos' ? `Twitch VOD #${parts[1] || ''}` : `${parts[0] || 'Twitch'} Stream`,
            author: parts[0] !== 'videos' ? (parts[0] || 'Twitch') : 'Twitch',
            thumbnail: '',
          });
        }
        if (host === 'kick.com' || host.endsWith('.kick.com')) {
          const parts = parsed.pathname.split('/').filter(Boolean);
          return sendJson(res, 200, {
            ok: true,
            platform: 'kick',
            title: `${parts[0] || 'Kick'} Stream`,
            author: parts[0] || 'Kick',
            thumbnail: '',
          });
        }
        return sendJson(res, 200, {
          ok: true,
          platform: 'video',
          title: parsed.pathname.split('/').pop() || host,
          author: host,
          thumbnail: '',
        });
      } catch (err) {
        return sendJson(res, 400, { error: err.message || 'Invalid URL' });
      }
    })();
    return;
  }

  if (url.pathname === '/api/cookies') {
    const cookiesPath = path.join(DATA_DIR, 'cookies.txt');
    if (req.method === 'GET') {
      const configured = fs.existsSync(cookiesPath) && fs.statSync(cookiesPath).size > 20;
      const st = configured ? fs.statSync(cookiesPath) : null;
      sendJson(res, 200, { configured, sizeBytes: st ? st.size : 0, updatedAt: st ? st.mtime.toISOString() : null });
      return;
    }
    if (req.method === 'DELETE') {
      if (!requireOwnerAccess(req, res)) return;
      fs.rmSync(cookiesPath, { force: true });
      sendJson(res, 200, { ok: true, configured: false });
      return;
    }
    if (req.method === 'POST') {
      if (!requireOwnerAccess(req, res)) return;
      let body = '';
      let tooBig = false;
      req.on('data', c => {
        body += c;
        if (body.length > 2 * 1024 * 1024) { tooBig = true; req.destroy(); }
      });
      req.on('end', () => {
        if (tooBig) { sendJson(res, 413, { error: 'Cookies file is too large (max 2 MB).' }); return; }
        try {
          let content = body;
          if (body.trim().startsWith('{')) content = String(JSON.parse(body).content || '');
          const lines = content.split(/\r?\n/).filter(l => l.trim() && !l.trim().startsWith('#'));
          if (!lines.length || !lines.some(l => l.includes('\t'))) {
            throw new Error('Invalid cookies.txt format. Export Netscape cookies.txt from your browser while logged into YouTube.');
          }
          if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
          fs.writeFileSync(cookiesPath, content, 'utf8');
          sendJson(res, 200, { ok: true, configured: true, lines: lines.length });
        } catch (err) {
          sendJson(res, 400, { error: err.message });
        }
      });
      return;
    }
    sendJson(res, 405, { error: 'Use GET, POST, or DELETE for /api/cookies.' });
    return;
  }

  // Secret-protected 1-click cookie sync from owner PC (no Render dashboard needed)
  if (url.pathname === '/api/admin/cookies' && req.method === 'POST') {
    readJsonBody(req).then(payload => {
      const expected = (process.env.ADMIN_SYNC_SECRET || process.env.BILLING_SECRET || process.env.RAZORPAY_KEY_SECRET || '').trim();
      const provided = String(req.headers['x-admin-secret'] || payload.secret || '').trim();
      const providedHash = createHash('sha256').update(provided).digest();
      const expectedHash = createHash('sha256').update(expected).digest();
      if (!expected || !provided || !timingSafeEqual(providedHash, expectedHash)) { sendJson(res, 401, { error: 'Unauthorized' }); return; }
      const raw = payload.cookiesB64 ? Buffer.from(String(payload.cookiesB64), 'base64').toString('utf8') : String(payload.cookiesText || payload.content || '');
      if (raw.trim().length < 50 || !/youtube\.com/i.test(raw)) { sendJson(res, 400, { error: 'Invalid YouTube cookies.txt' }); return; }
      if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
      const cookiesPath = path.join(DATA_DIR, 'cookies.txt');
      fs.writeFileSync(cookiesPath, raw, { encoding: 'utf8' });
      sendJson(res, 200, { ok: true, bytes: Buffer.byteLength(raw, 'utf8') });
    }).catch(err => sendJson(res, 400, { error: err.message }));
    return;
  }

  // ── Wallet summary: the SINGLE source of truth every UI surface reads ──
  // Defect 12: founder "unlimited" used to be synthesized only by the auth
  // endpoints ({credits:999999}) while /api/billing/wallet returned the
  // founder's real stored wallet (seeded 3), so the sidebar and the Top-Up
  // dialog disagreed. Now ONE builder serves auth + billing: it returns
  // the real stored balance (kept intact for accounting — founder spend
  // paths never debit it: export holds are no-ops for admins at the
  // /api/export-high-res and VOD paths, and liveTierFor grants the founder
  // tier an infinite allowance) PLUS unlimited:true when the session is
  // the founder's own. Defect 14: the summary never carries the raw
  // recovery code — only the masked form + hasRecoveryCode (see billing).
  async function walletSummaryFor(walletId, sessionUser) {
    if (!walletId) return null;
    const summary = await billing.getWalletSummary(walletId);
    if (sessionUser?.isAdmin && sessionUser.walletId === walletId) {
      return { ...summary, unlimited: true };
    }
    return summary;
  }
  // Strip a raw recovery code from any action response before it leaves
  // the server; the code is available only via the gated reveal route.
  function withoutRecoveryCode(obj) {
    if (!obj || typeof obj !== 'object' || !('recoveryCode' in obj)) return obj;
    const { recoveryCode, ...rest } = obj;
    return { ...rest, hasRecoveryCode: Boolean(recoveryCode), recoveryCodeMasked: billing.maskRecoveryCode(recoveryCode) };
  }

  // ── Auth & Founder/Admin Console ──────────────────────────────────────────
  if (url.pathname === '/api/auth/me' && req.method === 'GET') {
    const user = auth.getSessionUser(req);
    const googleEnabled = Boolean(googleVerified && process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
    const wallet = user ? await walletSummaryFor(user.walletId, user) : null;
    sendJson(res, 200, { user, googleEnabled, oauthEnabled: googleEnabled, wallet });
    return;
  }
  if (url.pathname === '/api/auth/register' && req.method === 'POST') {
    readJsonBody(req).then(async payload => {
      // Durable first: the account row must be committed before any session is
      // issued. A storage fault answers 503 and creates nothing.
      const user = await auth.registerUser(payload.email, payload.password, payload.name);
      auth.setSessionHeader(res, user, req);
      // The account record (users.json) and the wallet row (PostgreSQL) live in
      // different stores, so account creation and the starter grant cannot be a
      // single atomic write. They are safely RECOVERABLE instead: the wallet id
      // is derived from the email, so getOrCreateWallet is idempotent under the
      // wallet row lock and the sign-in path provisions the very same wallet if
      // this request cannot. Say that plainly — the old bare 503 made an account
      // that already existed look like a failed sign-up, and told the user
      // nothing about the account they now had.
      let wallet = null;
      let walletError = null;
      try { wallet = await walletSummaryFor(user.walletId, user); }
      catch (err) { walletError = err; }
      if (walletError) {
        sendJson(res, 503, {
          error: 'Your account was created, but starter credits could not be provisioned yet. Sign in to finish setup.',
          code: 'WALLET_PROVISION_PENDING',
          accountCreated: true,
          retryable: true,
        });
        return;
      }
      sendJson(res, 200, { ok: true, user, wallet });
    }).catch(err => sendJson(res, err.status || 400, { error: err.message }));
    return;
  }
  if (url.pathname === '/api/auth/login' && req.method === 'POST') {
    readJsonBody(req).then(async payload => {
      const user = await auth.loginUser(payload.email, payload.password);
      auth.setSessionHeader(res, user, req);
      const wallet = await walletSummaryFor(user.walletId, user);
      sendJson(res, 200, { ok: true, user, wallet });
    }).catch(err => sendJson(res, err.status || 401, { error: err.message }));
    return;
  }
  if (url.pathname === '/api/auth/logout' && req.method === 'POST') {
    // Server-side revocation first: every token issued before now dies,
    // including copies of this cookie held elsewhere. Then clear locally.
    (async () => {
      const me = auth.getSessionUser(req);
      try { if (me) await auth.revokeSessions(me.email); }
      catch { /* the cookie is cleared below even if revocation cannot be stored */ }
      auth.clearSessionHeader(res);
      sendJson(res, 200, { ok: true });
    })();
    return;
  }
  if (url.pathname === '/api/account/adult-ads-attestation' && req.method === 'POST') {
    const me = auth.getSessionUser(req);
    if (!me) { sendJson(res, 401, { error: 'Sign in required to confirm 18+ ad eligibility.' }); return; }
    let body = '';
    req.on('data', c => body += c);
    req.on('end', async () => {
      try {
        const p = JSON.parse(body || '{}');
        if (typeof p.attested !== 'boolean') {
          sendJson(res, 400, { error: 'Explicit boolean attested value is required.' });
          return;
        }
        const updated = await auth.setAdultAdsAttestation(me.id, p.attested);
        const wallet = await billing.getWalletSummary(updated.walletId, updated);
        const adEligible = adsVerified && Boolean(!updated.isAdmin && !wallet?.isPaid && (
          process.env.CLIPVORO_AD_INVENTORY_APPROVED_FOR_GENERAL_AUDIENCE === '1' ||
          (process.env.CLIPVORO_ADULT_ADS_ENABLED === '1' && updated.adultAdsAttested === true)
        ));
        sendJson(res, 200, { ok: true, adultAdsAttested: updated.adultAdsAttested, adultAdsAttestedAt: updated.adultAdsAttestedAt, adEligible, user: updated });
      } catch (e) {
        sendJson(res, e.statusCode || 400, { error: e.message || 'Could not update 18+ attestation.' });
      }
    });
    return;
  }
  if (!googleVerified && ['/api/auth/google','/api/auth/google/callback','/drive/callback'].includes(url.pathname)) {
    return sendJson(res,503,{error:'Google integration is disabled. Use email sign-in.'});
  }
  if (url.pathname === '/api/auth/google' && req.method === 'GET') {
    const clientId = process.env.GOOGLE_CLIENT_ID;
    if (!clientId || !process.env.GOOGLE_CLIENT_SECRET) { sendJson(res, 400, { error: "Google sign-in is not configured on this server." }); return; }
    const redirectUri = googleRedirectUriFor(req);
    const state = randomBytes(16).toString('hex');
    sweepExpiredStates(authOauthStates, v => v.exp);
    authOauthStates.set(state, { redirectUri, exp: Date.now() + 10 * 60 * 1000 });
    const params = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: 'openid email profile', state, prompt: 'select_account' });
    res.writeHead(302, { Location: `https://accounts.google.com/o/oauth2/v2/auth?${params}` });
    res.end();
    return;
  }
  if (url.pathname === '/api/auth/google/callback' && req.method === 'GET') {
    (async () => {
      try {
        const code = url.searchParams.get('code') || '';
        const state = url.searchParams.get('state') || '';
        const st = authOauthStates.get(state);
        authOauthStates.delete(state);
        if (!st || Date.now() > st.exp || !code) throw new Error("Invalid or expired Google OAuth state.");
        const tokRes = await fetch("https://oauth2.googleapis.com/token", {
          method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ code, client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET, redirect_uri: st.redirectUri, grant_type: 'authorization_code' })
        });
        const tok = await tokRes.json();
        if (!tok.access_token) throw new Error(tok.error_description || "Google token exchange failed.");
        const uiRes = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", { headers: { Authorization: `Bearer ${tok.access_token}` } });
        const profile = await uiRes.json();
        const user = await auth.upsertGoogleUser(profile.email, profile.name, profile.picture);
        auth.setSessionHeader(res, user, req);
        res.writeHead(302, { Location: '/?auth=google' });
        res.end();
      } catch (err) {
        res.writeHead(302, { Location: '/?auth_error=' + encodeURIComponent(err.message) });
        res.end();
      }
    })();
    return;
  }
  if (url.pathname === '/api/admin/overview' && req.method === 'GET') {
    const me = auth.getSessionUser(req);
    if (!me?.isAdmin) { sendJson(res, 403, { error: 'Founder / Admin access only.' }); return; }
    const users = await Promise.all(auth.listUsers().map(async u => ({
      ...u,
      credits: u.isAdmin ? 999999 : (await billing.getOrCreateWallet(u.walletId)).credits,
    })));
    const cookiesPath = path.join(DATA_DIR, "cookies.txt");
    sendJson(res, 200, {
      ok: true,
      admin: me,
      users,
      stats: {
        totalUsers: users.length,
        activeJobs: processJobs.size,
        // Job outcomes are counted from the live job registry (the same
        // records the status poller serves; roughly the last hour).
        jobsDone: [...processJobs.values()].filter(j => j.status === 'done').length,
        jobsFailed: [...processJobs.values()].filter(j => j.status === 'error').length,
        billingEnabled: billing.isPurchasesEnabled(),
        cookiesConfigured: fs.existsSync(cookiesPath) && fs.statSync(cookiesPath).size > 20,
        proxyConfigured: Boolean((process.env.YTDLP_PROXY || "").trim()),
        // Exact payment ledger aggregates + recorded credit consumption.
        ...await billing.adminPaymentSummary(),
      },
      // Recent wallet transactions across all wallets (recorded history).
      transactions: await billing.recentTransactions({ limit: 25 }),
      // One shared view of the three resource budgets (acquisition bytes,
      // render-worker quota ledger, live mode) for the owner console.
      resources: {
        acquisition: (() => { try { return acquisitionService.budget.getStats(); } catch { return null; } })(),
        render: getRenderWorkerStatus(),
        live: { mode: process.env.VIRACUT_LIVE_MODE || 'local' },
      }
    });
    return;
  }
  // Bandwidth status (infra mission P0c): month-to-date egress against the
  // configured allowance, per-class breakdown and the protection-ladder
  // state. Founder-only, and never gated by the ladder itself.
  if (url.pathname === '/api/admin/bandwidth' && req.method === 'GET') {
    const me = auth.getSessionUser(req);
    if (!me?.isAdmin) { sendJson(res, 403, { error: 'Founder / Admin access only.' }); return; }
    sendJson(res, 200, { ok: true, bandwidth: bandwidth.status() });
    return;
  }
  // Shared resource accounting (infra mission P3): every provider
  // allowance in one view — Render outbound plus the three Freestyle
  // worker ledgers against the shared account envelope, with B2 shown
  // as not-yet-configured. Founder-only, like the bandwidth status.
  if (url.pathname === '/api/admin/resources' && req.method === 'GET') {
    const me = auth.getSessionUser(req);
    if (!me?.isAdmin) { sendJson(res, 403, { error: 'Founder / Admin access only.' }); return; }
    sendJson(res, 200, { ok: true, resources: resourceAccounting.summary() });
    return;
  }
  // The legacy /api/admin/grant-credits route was removed in the V2 quality
  // pass: it bypassed the idempotency key, the amount cap and the permanent
  // admin ledger that the custom credit flow below guarantees. All founder
  // credit movements now go through /api/admin/credits/{grant,deduct}.
  // ── Founder-only custom credit management ────────────────────────────────
  // Search a specific user, grant or deduct an exact custom amount with an
  // idempotency key, and review the permanent admin ledger. Authorization is
  // enforced here on the server for every route; the UI merely mirrors it.
  if (url.pathname === '/api/admin/users/search' && req.method === 'GET') {
    const me = auth.getSessionUser(req);
    if (!me?.isAdmin) { sendJson(res, 403, { error: 'Founder / Admin access only.' }); return; }
    const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
    const matches = await Promise.all(auth.listUsers()
      .filter(u => !q || u.email.toLowerCase().includes(q) || String(u.name || '').toLowerCase().includes(q) || String(u.id).includes(q) || u.walletId.toLowerCase().includes(q))
      .slice(0, 25)
      .map(async u => {
        const w = u.isAdmin ? { credits: 999999, isPaid: true, planName: 'Founder' } : await billing.getOrCreateWallet(u.walletId);
        return { id: u.id, email: u.email, name: u.name, isAdmin: u.isAdmin, walletId: u.walletId, credits: w.credits, isPaid: Boolean(w.isPaid), planName: w.planName || null, createdAt: u.createdAt, lastLoginAt: u.lastLoginAt };
      }));
    sendJson(res, 200, { ok: true, users: matches });
    return;
  }
  if ((url.pathname === '/api/admin/credits/grant' || url.pathname === '/api/admin/credits/deduct') && req.method === 'POST') {
    const me = auth.getSessionUser(req);
    if (!me?.isAdmin) { sendJson(res, 403, { error: 'Founder / Admin access only.' }); return; }
    const sign = url.pathname.endsWith('/grant') ? 1 : -1;
    readJsonBody(req).then(async payload => {
      const target = auth.listUsers().find(u => String(u.id) === String(payload?.userId || '') || u.email.toLowerCase() === String(payload?.userId || '').trim().toLowerCase() || u.walletId === String(payload?.userId || ''));
      if (!target) { sendJson(res, 404, { error: 'User not found.' }); return; }
      if (target.isAdmin) { sendJson(res, 400, { error: 'The Founder account already has unlimited credits; complimentary grants do not apply.' }); return; }
      const amount = Number(payload?.amount);
      if (!Number.isInteger(amount) || amount < 1 || amount > 1000000) { sendJson(res, 400, { error: 'Enter a whole-number amount between 1 and 1,000,000.' }); return; }
      const result = await billing.applyAdminCredits({ walletId: target.walletId, delta: sign * amount, reason: payload?.reason || '', txId: payload?.txId, adminEmail: me.email });
      sendJson(res, 200, { ok: true, user: { id: target.id, email: target.email, name: target.name }, ...result });
    }).catch(err => sendJson(res, err.status || 400, { error: err.message }));
    return;
  }
  if (url.pathname === '/api/admin/credits/history' && req.method === 'GET') {
    const me = auth.getSessionUser(req);
    if (!me?.isAdmin) { sendJson(res, 403, { error: 'Founder / Admin access only.' }); return; }
    const byWallet = new Map(auth.listUsers().map(u => [u.walletId, { email: u.email, name: u.name }]));
    const { total, entries } = await billing.listAdminCreditLedger({ limit: url.searchParams.get('limit'), offset: url.searchParams.get('offset') });
    sendJson(res, 200, { ok: true, total, entries: entries.map(e => ({ ...e, user: byWallet.get(e.walletId) || null })) });
    return;
  }

  // ── Founder-only refund records (P2) ──────────────────────────────────
  // Record-keeping skeleton: the founder executes refunds manually in the
  // Razorpay dashboard; these routes only keep the secure record + audit
  // trail. No live Razorpay refund API is ever called from here.
  if (url.pathname === '/api/admin/refunds' && req.method === 'POST') {
    const me = auth.getSessionUser(req);
    if (!me?.isAdmin) { sendJson(res, 403, { error: 'Founder / Admin access only.' }); return; }
    readJsonBody(req).then(async payload => {
      try {
        const result = payload?.status
          ? await billing.updateRefundStatus({ txId: payload.txId, status: payload.status, adminEmail: me.email })
          : await billing.recordRefund({ txId: payload?.txId, paymentId: payload?.paymentId, amountInr: payload?.amountInr, reason: payload?.reason || '', adminEmail: me.email });
        sendJson(res, 200, { ok: true, ...result });
      } catch (err) { sendJson(res, err.status || 400, { error: err.message }); }
    }).catch(err => sendJson(res, err.status || 400, { error: err.message }));
    return;
  }
  if (url.pathname === '/api/admin/refunds' && req.method === 'GET') {
    const me = auth.getSessionUser(req);
    if (!me?.isAdmin) { sendJson(res, 403, { error: 'Founder / Admin access only.' }); return; }
    const { total, entries } = await billing.listRefunds({ limit: url.searchParams.get('limit'), offset: url.searchParams.get('offset') });
    sendJson(res, 200, { ok: true, total, entries });
    return;
  }

function formatAssTime(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = (s % 60).toFixed(2).padStart(5, '0');
  return `${h}:${String(m).padStart(2, '0')}:${rem}`;
}
function appendWatermarkToAss(assText, durationSec) {
  const end = formatAssTime(durationSec);
  const line = `Dialogue: 5,0:00:00.00,${end},Default,,0,36,36,,{\\an9\\fnArial\\fs28\\b1\\1c&HFFFFFF&\\3c&H000000&\\bord1.5\\shad0\\alpha&H68&}Clipvoro`;
  return `${assText.trimEnd()}\n${line}\n`;
}

  // ── Rewarded Ad Unlock (Watermark Removal) ────────────────────────────────
  if (url.pathname === '/api/ad-reward-credit' && req.method === 'POST') {
    return sendJson(res, 503, { error: 'Ad credits are unavailable until ad completion can be verified.' });
  }
  if (['/api/ad-start', '/api/ad-unlock'].includes(url.pathname) && req.method === 'POST') {
    return sendJson(res, 503, { error: 'Rewarded watermark removal is unavailable.' });
  }

  if (url.pathname === '/api/referral/claim' && req.method === 'POST') {
    readJsonBody(req).then(async payload => {
      const sessUser = auth.getSessionUser(req);
      const walletId = sessUser?.walletId || payload?.walletId;
      // Account wallet ids are derivable from the owner's email: an
      // anonymous claim must never write to one (it would, among other
      // things, burn the account's one referral claim). Guest ids only.
      // (Ported from production ff0677f.)
      if (!sessUser && (billing.isAccountWalletId(walletId) || billing.isAccountWalletId(payload?.referrerId))) {
        throw new Error('Sign in to use an account wallet in a referral claim.');
      }
      const result = await billing.claimReferral(walletId, payload?.referrerId);
      sendJson(res, 200, withoutRecoveryCode(result));
    }).catch(err => sendJson(res, err.status || 400, { error: err.message }));
    return;
  }

  // ── Razorpay Credit Packs Billing ─────────────────────────────────────────
  if (url.pathname === '/api/billing/config' && req.method === 'GET') {
    // Defect 13: buyers get ONLY what a buyer needs — a paymentsEnabled
    // boolean, the packs, and (when disabled) an honest generic message.
    // No env-var names, no hosting instructions, no key id. Setup detail
    // (which keys are missing, where to configure them) is returned ONLY
    // to a founder session, in the `setup` block. The checkout key id is
    // delivered inside the create-order response, never broadcast here.
    const me = auth.getSessionUser(req);
    // Checkout needs the explicit purchases switch AND gateway credentials.
    const enabled = billing.isPurchasesEnabled();
    const body = {
      enabled,
      paymentsEnabled: enabled,
      enforced: billing.isEnforced(),
      adultAdsEnabled: adsVerified && process.env.CLIPVORO_ADULT_ADS_ENABLED === '1',
      oauthEnabled: Boolean(googleVerified && process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET),
      packs: billing.packs,
      paymentsMessage: enabled ? null : 'Payments are not available right now — please check back soon.',
    };
    if (me?.isAdmin) {
      body.viewerIsFounder = true;
      if (!enabled) {
        const missing = ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET'].filter(k => !process.env[k]);
        body.setup = {
          missing,
          note: missing.length
            ? `Founder only: add ${missing.join(' and ')} in the server environment (Render → Environment), then set CLIPVORO_PURCHASES_ENABLED=1 to open checkout.`
            : 'Founder only: checkout is switched off. Set CLIPVORO_PURCHASES_ENABLED=1 to open new purchases; settlement of already-accepted payments stays active.',
        };
      }
    }
    sendJson(res, 200, body);
    return;
  }
  if (url.pathname === '/api/billing/wallet' && req.method === 'GET') {
    try {
      const walletId = url.searchParams.get('id');
      // Account wallet ids are derivable from the owner's email, so the
      // wallet summary (balance, history) for one may only be read by
      // that account's own session. Guest wallets (unguessable ids) keep
      // the id-as-credential behaviour. The summary NEVER contains the
      // raw recovery code (Defect 14) — see the reveal route below.
      const sessUser = auth.getSessionUser(req);
      if (billing.isAccountWalletId(walletId)) {
        if (!sessUser || sessUser.walletId !== walletId) {
          sendJson(res, 403, { error: 'Sign in to view this wallet.' });
          return;
        }
      }
      const wSummary = await walletSummaryFor(walletId, sessUser);
      const adEligible = adsVerified && Boolean(sessUser && !sessUser.isAdmin && !wSummary?.isPaid && (
        process.env.CLIPVORO_AD_INVENTORY_APPROVED_FOR_GENERAL_AUDIENCE === '1' ||
        (process.env.CLIPVORO_ADULT_ADS_ENABLED === '1' && sessUser.adultAdsAttested === true)
      ));
      sendJson(res, 200, { success: true, adEligible, ...wSummary });
    } catch (err) {
      sendJson(res, err.status || 400, { error: err.message });
    }
    return;
  }
  if (url.pathname === '/api/billing/reveal-recovery' && req.method === 'POST') {
    readJsonBody(req).then(async payload => {
      try {
        // The raw recovery code leaves the server ONLY here, on explicit
        // user action, under exactly the same authorization as wallet
        // access: account wallets require the owner's own session; guest
        // wallets keep the existing id-as-credential bearer model.
        const walletId = String(payload?.walletId || '');
        const sessUser = auth.getSessionUser(req);
        if (billing.isAccountWalletId(walletId)) {
          if (!sessUser || sessUser.walletId !== walletId) {
            sendJson(res, 403, { error: 'Sign in to reveal this wallet\'s recovery key.' });
            return;
          }
        } else if (!walletId) {
          sendJson(res, 400, { error: 'A wallet id is required.' });
          return;
        }
        sendJson(res, 200, { success: true, ...await billing.revealRecoveryCode(walletId) });
      } catch (err) { sendJson(res, err.status || 400, { error: err.message }); }
    }).catch(err => sendJson(res, err.status || 400, { error: err.message }));
    return;
  }
  if (url.pathname === '/api/billing/guest-wallet' && req.method === 'POST') {
    // Server-minted guest wallet ids (Defect 14e): 96-bit CSPRNG ids
    // replace client-side Math.random+timestamp minting. Legacy
    // client-minted ids keep working unchanged.
    try {
      const walletId = billing.mintGuestWalletId();
      sendJson(res, 200, { success: true, ...await walletSummaryFor(walletId, null) });
    } catch (err) {
      sendJson(res, err.status || 400, { error: err.message });
    }
    return;
  }
  if (url.pathname === '/api/billing/restore' && req.method === 'POST') {
    readJsonBody(req).then(async payload => {
      try {
        // A recovery code for an ACCOUNT wallet may only be exercised by
        // that account's own session: account holders recover by signing
        // in, and before the wallet-read guard an anonymous caller could
        // mint a fresh code for any account from its email-derived id.
        // Guest-wallet codes (unguessable ids) remain the credential.
        // (Ported from production ff0677f.)
        const codeWalletId = billing.walletIdFromRecoveryCode(payload.recoveryCode);
        if (billing.isAccountWalletId(codeWalletId)) {
          const sessUser = auth.getSessionUser(req);
          if (!sessUser || sessUser.walletId !== codeWalletId) {
            sendJson(res, 403, { error: 'Sign in to restore an account wallet.' });
            return;
          }
        }
        sendJson(res, 200, { success: true, ...withoutRecoveryCode(await billing.restoreWallet(payload.recoveryCode)) });
      }
      catch (err) { sendJson(res, err.status || 400, { error: err.message }); }
    }).catch(err => sendJson(res, err.status || 400, { error: err.message }));
    return;
  }
  if (url.pathname === '/api/billing/create-order' && req.method === 'POST') {
    readJsonBody(req).then(async payload => {
      try { sendJson(res, 200, { success: true, ...(await billing.createOrder(payload.packId, payload.walletId)) }); }
      catch (err) {
        // Defect 13: never echo internal setup detail to a buyer; the
        // founder sees setup detail via the gated config channel instead.
        const me = auth.getSessionUser(req);
        const safe = me?.isAdmin ? err.message : (/razorpay|env|render/i.test(err.message) && !/not available/i.test(err.message) ? 'Payments are not available right now — please check back soon.' : err.message);
        sendJson(res, 400, { error: safe });
      }
    }).catch(err => sendJson(res, err.status || 400, { error: err.message }));
    return;
  }
  // Razorpay webhook: raw body required (HMAC over the exact bytes).
  // Credits payments whose browser never reached /api/billing/verify;
  // exactly-once is guaranteed by the shared crediting core + the
  // x-razorpay-event-id dedupe inside billing.handleWebhook.
  if (url.pathname === '/api/billing/webhook' && req.method === 'POST') {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size <= 1024 * 1024) chunks.push(c); });
    req.on('end', async () => {
      try {
        const rawBody = Buffer.concat(chunks);
        const result = await billing.handleWebhook({
          rawBody,
          signature: req.headers['x-razorpay-signature'],
          eventId: req.headers['x-razorpay-event-id'] || null,
        });
        sendJson(res, 200, { success: true, ...result });
      } catch (err) {
        sendJson(res, err.status || 400, { error: err.message });
      }
    });
    return;
  }
  if (url.pathname === '/api/billing/verify' && req.method === 'POST') {
    readJsonBody(req).then(async payload => {
      try { sendJson(res, 200, { success: true, ...withoutRecoveryCode(await billing.verifyAndCredit(payload)) }); }
      catch (err) { sendJson(res, err.status || 400, { error: err.message }); }
    }).catch(err => sendJson(res, err.status || 400, { error: err.message }));
    return;
  }

  // Google Drive uses the user's Google One/Drive quota via a narrow OAuth scope.
  if (url.pathname === '/api/drive/status' && req.method === 'GET') {
    if (!googleVerified) return sendJson(res,200,{enabled:false,connected:false,youtube:false});
    let youtube = false;
    try { const t = JSON.parse(fs.readFileSync(DRIVE_TOKEN_FILE, 'utf8')); youtube = String(t.scope || '').includes('youtube.upload'); } catch {}
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ connected: fs.existsSync(DRIVE_TOKEN_FILE), youtube }));
    return;
  }
  // ── Twitch (official Helix integration) ────────────────────────────────
  // EventSub webhook delivery (MM-705 mount). Raw body is required: the
  // HMAC is computed over the exact bytes Twitch sent.
  if (url.pathname === '/api/twitch/eventsub' && req.method === 'POST') {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size <= 1024 * 1024) chunks.push(c); });
    req.on('end', () => {
      const out = eventsubHandler.handle({ headers: req.headers, rawBody: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(out.status, { 'Content-Type': out.contentType });
      res.end(out.body);
    });
    return;
  }
  if (url.pathname === '/api/twitch/status' && req.method === 'GET') {
    const cfg = twitchConfig();
    const me = auth.getSessionUser(req);
    const rec = me ? twitchStore.get(me.id) : null;
    const canClip = me ? twitchClipGate({ isAdmin: me.isAdmin, ...await billing.getOrCreateWallet(me.walletId) }).allowed : false;
    // Self-heal: a creator who left auto-clip on gets their monitor back
    // whenever the app is awake and they check in — no local machine needed.
    if (me && rec?.autoClipEnabled && canClip && !twitchAutoClipper.isRunning(me.id)) {
      twitchAutoClipper.start(me.id, rec.login);
    }
    sendJson(res, 200, {
      configured: cfg.configured,
      signedIn: Boolean(me),
      connected: Boolean(rec),
      login: rec?.login || null,
      displayName: rec?.displayName || null,
      canClip,
      autoClip: { enabled: Boolean(rec?.autoClipEnabled), ...(me ? twitchAutoClipper.status(me.id) : { running: false, clipsMade: 0, lastClipAt: null, lastError: null }) },
    });
    return;
  }
  if (url.pathname === '/api/twitch/auto' && req.method === 'POST') {
    readJsonBody(req).then(async (payload) => {
      try {
        const me = auth.getSessionUser(req);
        if (!me) { sendJson(res, 401, { error: 'Sign in first.' }); return; }
        const rec = twitchStore.get(me.id);
        if (!rec) { sendJson(res, 400, { error: 'Connect your Twitch channel first.' }); return; }
        if (payload.enabled) {
          const wallet = await billing.getOrCreateWallet(me.walletId);
          const gate = twitchClipGate({ isAdmin: me.isAdmin, isPaid: wallet.isPaid, planName: wallet.planName });
          if (!gate.allowed) { sendJson(res, 403, { error: 'Automatic Twitch clipping is a paid-plan feature.', code: 'UPGRADE_REQUIRED' }); return; }
          twitchStore.update(me.id, { autoClipEnabled: true });
          twitchAutoClipper.start(me.id, rec.login);
        } else {
          twitchStore.update(me.id, { autoClipEnabled: false });
          twitchAutoClipper.stop(me.id);
        }
        sendJson(res, 200, { success: true, autoClip: { enabled: Boolean(payload.enabled), ...twitchAutoClipper.status(me.id) } });
      } catch (err) { sendJson(res, 500, { error: err.message }); }
    }).catch(err => sendJson(res, 400, { error: err.message }));
    return;
  }
  if (url.pathname === '/api/twitch/connect' && req.method === 'GET') {
    const me = auth.getSessionUser(req);
    if (!me) { sendJson(res, 401, { error: 'Sign in first, then connect Twitch.' }); return; }
    if (!twitchConfig().configured) { sendJson(res, 503, { error: 'Twitch is not configured on this server yet.' }); return; }
    const state = randomBytes(24).toString('hex');
    sweepExpiredStates(twitchOauthStates, v => v.exp);
    twitchOauthStates.set(state, { userId: me.id, exp: Date.now() + 10 * 60 * 1000 });
    res.writeHead(302, { Location: twitchClientFor(req).authorizeUrl(state) });
    res.end();
    return;
  }
  if (url.pathname === '/api/twitch/callback' && req.method === 'GET') {
    (async () => {
      try {
        const state = url.searchParams.get('state') || '';
        const st = twitchOauthStates.get(state);
        twitchOauthStates.delete(state);
        if (!st || Date.now() > st.exp) throw new Error('Twitch connection expired. Try connecting again.');
        if (url.searchParams.get('error')) throw new Error(`Twitch declined the connection: ${url.searchParams.get('error_description') || url.searchParams.get('error')}`);
        const code = url.searchParams.get('code') || '';
        if (!code) throw new Error('Twitch did not return an authorization code.');
        const client = twitchClientFor(req);
        const tok = await client.exchangeCode(code);
        const own = await client.getOwnUser(tok.access_token);
        twitchStore.set(st.userId, {
          twitchId: own.twitchId, login: own.login, displayName: own.displayName,
          accessToken: tok.access_token, refreshToken: tok.refresh_token || '',
          expiresAt: Date.now() + Number(tok.expires_in || 0) * 1000,
          scope: tok.scope || [], connectedAt: new Date().toISOString(), clipIds: [],
        });
        res.writeHead(302, { Location: '/?twitch=connected' });
        res.end();
      } catch (err) {
        res.writeHead(302, { Location: '/?twitch_error=' + encodeURIComponent(err.message) });
        res.end();
      }
    })();
    return;
  }
  if (url.pathname === '/api/twitch/disconnect' && req.method === 'POST') {
    const me = auth.getSessionUser(req);
    if (!me) { sendJson(res, 401, { error: 'Sign in first.' }); return; }
    twitchAutoClipper.stop(me.id);
    twitchStore.delete(me.id);
    sendJson(res, 200, { ok: true });
    return;
  }
  if (url.pathname === '/api/twitch/clip' && req.method === 'POST') {
    (async () => {
      try {
        const me = auth.getSessionUser(req);
        if (!me) { sendJson(res, 401, { error: 'Sign in first.' }); return; }
        if (!twitchStore.get(me.id)) { sendJson(res, 400, { error: 'Connect your Twitch channel first.' }); return; }
        const wallet = await billing.getOrCreateWallet(me.walletId);
        const gate = twitchClipGate({ isAdmin: me.isAdmin, isPaid: wallet.isPaid, planName: wallet.planName });
        if (!gate.allowed) { sendJson(res, 403, { error: 'Creating clips through Twitch is a paid-plan feature. Free accounts can connect and view clips.', code: 'UPGRADE_REQUIRED' }); return; }
        const last = twitchClipCooldowns.get(me.id) || 0;
        if (Date.now() - last < 10_000) { sendJson(res, 429, { error: 'Give it a few seconds between clips.' }); return; }
        twitchClipCooldowns.set(me.id, Date.now());
        let rec;
        try { rec = await freshRecord(twitchClientFor(req), twitchStore, me.id); }
        catch { sendJson(res, 401, { error: 'Twitch connection expired — disconnect and connect again.', code: 'TWITCH_RECONNECT' }); return; }
        const made = await twitchClientFor(req).createClip(rec.accessToken, rec.twitchId);
        twitchStore.addClipId(me.id, made.clipId);
        sendJson(res, 200, { success: true, clipId: made.clipId, editUrl: made.editUrl });
      } catch (err) { sendJson(res, err.status === 401 ? 401 : 422, { error: err.message }); }
    })();
    return;
  }
  if (url.pathname === '/api/twitch/clips' && req.method === 'GET') {
    (async () => {
      try {
        const me = auth.getSessionUser(req);
        if (!me) { sendJson(res, 401, { error: 'Sign in first.' }); return; }
        const existing = twitchStore.get(me.id);
        if (!existing) { sendJson(res, 200, { success: true, clips: [] }); return; }
        let rec;
        try { rec = await freshRecord(twitchClientFor(req), twitchStore, me.id); }
        catch { sendJson(res, 401, { error: 'Twitch connection expired — disconnect and connect again.', code: 'TWITCH_RECONNECT' }); return; }
        const client = twitchClientFor(req);
        const clips = [];
        for (const clipId of (rec.clipIds || []).slice(0, 20)) {
          const c = await client.getClip(rec.accessToken, clipId).catch(() => null);
          if (!c) continue; // freshly created clips can take a few seconds to appear
          c.downloadUrl = await client.getClipDownload(rec.accessToken, rec.twitchId, clipId).catch(() => null);
          clips.push(c);
        }
        sendJson(res, 200, { success: true, clips });
      } catch (err) { sendJson(res, 500, { error: err.message }); }
    })();
    return;
  }

  if ((url.pathname === '/api/drive/connect' || url.pathname === '/api/youtube/connect') && req.method === 'GET') {
    if (!requireOwnerAccess(req, res)) return;
    try {
      if (!googleVerified) return sendJson(res,503,{error:'Google integration is disabled.'});
      const auth = driveOAuthClient(req);
      const state = randomBytes(24).toString('hex');
      sweepExpiredStates(oauthStates, v => v);
      oauthStates.set(state, Date.now() + 10 * 60 * 1000);
      const isYoutube = url.pathname === '/api/youtube/connect' || url.searchParams.get('service') === 'youtube';
      const targetScope = isYoutube
        ? 'https://www.googleapis.com/auth/youtube.upload'
        : 'https://www.googleapis.com/auth/drive.file';
      const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      authUrl.search = new URLSearchParams({
        client_id: auth.clientId,
        redirect_uri: auth.redirectUri,
        response_type: 'code',
        scope: targetScope,
        access_type: 'offline',
        prompt: 'consent',
        state
      }).toString();
      res.writeHead(302, { Location: authUrl.toString() }); res.end();
    } catch (err) {
      res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end(err.message);
    }
    return;
  }
  if (url.pathname === '/drive/callback' && req.method === 'GET') {
    const preState = url.searchParams.get('state') || '';
    if (authOauthStates.has(preState)) {
      (async () => {
        try {
          const code = url.searchParams.get('code') || '';
          const st = authOauthStates.get(preState);
          authOauthStates.delete(preState);
          if (!st || Date.now() > st.exp || !code) throw new Error('Invalid or expired Google OAuth state.');
          const tokRes = await fetch('https://oauth2.googleapis.com/token', {
            method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ code, client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET, redirect_uri: st.redirectUri, grant_type: 'authorization_code' })
          });
          const tok = await tokRes.json();
          if (!tok.access_token) throw new Error(tok.error_description || 'Google token exchange failed.');
          const uiRes = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', { headers: { Authorization: `Bearer ${tok.access_token}` } });
          const profile = await uiRes.json();
          const user = await auth.upsertGoogleUser(profile.email, profile.name, profile.picture);
          auth.setSessionHeader(res, user, req);
          res.writeHead(302, { Location: '/?auth=google' });
          res.end();
        } catch (err) {
          res.writeHead(302, { Location: '/?auth_error=' + encodeURIComponent(err.message) });
          res.end();
        }
      })();
      return;
    }
    (async () => {
      const state = url.searchParams.get('state') || '';
      const expires = oauthStates.get(state);
      oauthStates.delete(state);
      if (url.searchParams.get('error')) throw new Error(`Google declined the request: ${url.searchParams.get('error')}`);
      if (!expires || expires < Date.now() || !url.searchParams.get('code')) throw new Error('Google authorization expired. Connect Drive again.');
      const auth = driveOAuthClient(req);
      const response = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ code: url.searchParams.get('code'), client_id: auth.clientId, client_secret: auth.clientSecret, redirect_uri: auth.redirectUri, grant_type: 'authorization_code' })
      });
      const tokens = await response.json();
      if (!response.ok) throw new Error(tokens.error_description || 'Google did not issue an access token.');
      tokens.expires_at = Date.now() + Number(tokens.expires_in || 3600) * 1000;
      if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
      let existingTokens = {};
      try { existingTokens = JSON.parse(fs.readFileSync(DRIVE_TOKEN_FILE, 'utf8')); } catch {}
      const mergedTokens = { ...existingTokens, ...tokens };
      fs.writeFileSync(DRIVE_TOKEN_FILE, JSON.stringify(mergedTokens, null, 2));
      persister.sync('google-drive-token.json', mergedTokens);
      res.writeHead(302, { Location: '/?drive=connected' }); res.end();
    })().catch(err => { res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end(`Drive connection failed: ${err.message}`); });
    return;
  }

  if (url.pathname === '/api/library/exports' && req.method === 'GET') {
    res.setHeader('Cache-Control', 'private, no-store');
    const owner = auth.getSessionUser(req);
    if (!owner?.id) return sendJson(res, 401, { error: 'Sign in to see your exports.' });
    try {
      return sendJson(res, 200, { files: await mediaOwnership.history(owner.id) });
    } catch {
      return sendJson(res, 503, { error: 'The export library is temporarily unavailable.' });
    }
  }
  if (url.pathname === '/api/exports' && req.method === 'GET') {
    // P1b route audit: this listed EVERY export filename to anonymous
    // callers — filename knowledge was itself an authorization input
    // for guest exports, so the listing must be owner-only.
    if (!requireOwnerAccess(req, res)) return;
    const files = fs.readdirSync(EXPORTS_DIR).filter(f => f.endsWith('.mp4'))
      .map(name => { const st = fs.statSync(path.join(EXPORTS_DIR, name)); return { name, size: st.size, mtime: st.mtimeMs }; })
      .sort((a, b) => b.mtime - a.mtime);
    sendJson(res, 200, { files });
    return;
  }

  // ── Storage / smart auto cleanup ───────────────────────────────────────────
  if (url.pathname === '/api/storage' && req.method === 'GET') {
    // P1b route audit: storage stats/settings are owner tooling (both
    // POST siblings were already owner-gated); the read side was not.
    if (!requireOwnerAccess(req, res)) return;
    sendJson(res, 200, { stats: storageStats(), settings: loadCleanupSettings() });
    return;
  }


  if (url.pathname === '/api/storage/settings' && req.method === 'POST') {
    if (!requireOwnerAccess(req, res)) return;
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      try {
        const p = JSON.parse(body || '{}');
        const s = loadCleanupSettings();
        if (typeof p.enabled === 'boolean') s.enabled = p.enabled;
        const clamp = (v, max) => Math.max(0, Math.min(max, Math.round(Number(v))));
        if (p.sourceHours !== undefined && Number.isFinite(Number(p.sourceHours))) s.sourceHours = clamp(p.sourceHours, 24 * 365);
        if (p.exportDays !== undefined && Number.isFinite(Number(p.exportDays))) s.exportDays = clamp(p.exportDays, 3650);
        if (p.exportMaxMB !== undefined && Number.isFinite(Number(p.exportMaxMB))) s.exportMaxMB = clamp(p.exportMaxMB, 1024 * 1024);
        if (p.liveHours !== undefined && Number.isFinite(Number(p.liveHours))) s.liveHours = clamp(p.liveHours, 24 * 365);
        writeJsonFile(CLEANUP_FILE, s);
        sendJson(res, 200, { ok: true, settings: s });
      } catch (err) { sendJson(res, 400, { error: err.message }); }
    });
    return;
  }
  if (url.pathname === '/api/storage/cleanup' && req.method === 'POST') {
    if (!requireOwnerAccess(req, res)) return;
    const result = runCleanup();
    sendJson(res, 200, { ok: true, result, stats: storageStats(), settings: loadCleanupSettings() });
    return;
  }

  // ── Brand kit ──────────────────────────────────────────────────────────────
  if (url.pathname === '/api/brand' && req.method === 'GET') {
    const brand = loadBrand();
    sendJson(res, 200, { ...brand, logoUrl: brand.logo ? '/api/brand/logo' : null });
    return;
  }
  if (url.pathname === '/api/brand/logo' && req.method === 'GET') {
    if (!fs.existsSync(BRAND_LOGO_PATH)) { sendJson(res, 404, { error: 'No logo saved.' }); return; }
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-cache' });
    res.end(fs.readFileSync(BRAND_LOGO_PATH));
    return;
  }
  if (url.pathname === '/api/brand' && req.method === 'POST') {
    if (!requireOwnerAccess(req, res)) return;
    let body = '';
    req.on('data', c => body += c);
    req.on('end', async () => {
      try {
        const p = JSON.parse(body || '{}');
        const brand = loadBrand();
        if (typeof p.name === 'string') brand.name = p.name.slice(0, 60);
        if (typeof p.color === 'string' && /^#[0-9a-f]{6}$/i.test(p.color)) brand.color = p.color;
        if (p.clearLogo) { brand.logo = false; try { fs.unlinkSync(BRAND_LOGO_PATH); } catch {} }
        else if (typeof p.logoDataUrl === 'string' && p.logoDataUrl.startsWith('data:image/')) {
          const buf = Buffer.from(p.logoDataUrl.split(',')[1] || '', 'base64');
          if (buf.length > 2 * 1024 * 1024) throw new Error('Logo is too large (2 MB max).');
          fs.mkdirSync(DATA_DIR, { recursive: true });
          fs.writeFileSync(BRAND_LOGO_PATH, buf);
          brand.logo = true;
        }
        writeJsonFile(BRAND_FILE, brand);
        sendJson(res, 200, { ok: true, brand });
      } catch (err) { sendJson(res, 400, { error: err.message }); }
    });
    return;
  }

  // ── Signed media URLs (expiring access to a private media file) ────────────
  // Minting is owner-only (audit S-7): a signed-in user can no longer mint
  // a sharing link for someone else's file. The signature is bound to the
  // file's current owner + link generation, so links die on ownership
  // change or revocation instead of living out their full TTL.
  if (url.pathname === '/api/media/sign' && req.method === 'GET') {
    const user = auth.getSessionUser(req);
    if (!user && !isLoopbackRequest(req)) { sendJson(res, 401, { error: 'Sign in required.' }); return; }
    const p = String(url.searchParams.get('path') || '');
    if (!/^\/(downloads|exports)\/[\w.@-]+$/.test(p) || p.includes('..')) { sendJson(res, 400, { error: 'Invalid media path.' }); return; }
    if (p.startsWith('/exports/') && exportName.test(path.posix.basename(p)) && mediaOwnership.record(p)?.ownerId) {
      return sendJson(res,403,{error:'Completed exports are private. Download the file from your library.'});
    }
    if (user && !mediaOwnership.canMint(p, user)) { sendJson(res, 403, { error: 'You can only create links for your own files.' }); return; }
    const { exp, sig } = auth.signMediaAccess(p, 60 * 60 * 1000, mediaOwnership.linkBind(p));
    sendJson(res, 200, { url: `${p}?exp=${exp}&sig=${sig}`, exp });
    return;
  }

  // Revoke every outstanding signed link for one file (bumps the file's
  // link generation, which is bound into every link's HMAC — see
  // media-ownership.js). Authorization mirrors minting exactly: only the
  // file's owner or the founder may revoke (a source access grant confers
  // delivery only, never link control). The registry's revokeLinks()
  // existed since P1 but was never wired to a route until now.
  if (url.pathname === '/api/media/revoke-links' && req.method === 'POST') {
    const user = auth.getSessionUser(req);
    if (!user && !isLoopbackRequest(req)) { sendJson(res, 401, { error: 'Sign in required.' }); return; }
    readJsonBody(req).then(payload => {
      const p = String(payload?.path || '');
      if (!/^\/(downloads|exports)\/[\w.@-]+$/.test(p) || p.includes('..')) { sendJson(res, 400, { error: 'Invalid media path.' }); return; }
      const owner = p.startsWith('/exports/') && exportName.test(path.posix.basename(p)) && mediaOwnership.record(p)?.ownerId;
      if (owner ? user?.id !== owner : user && !mediaOwnership.canMint(p, user)) {
        return sendJson(res, 403, { error: 'You can only revoke links for your own files.' });
      }
      if (!mediaOwnership.revokeLinks(p)) { sendJson(res, 404, { error: 'Unknown media file.' }); return; }
      sendJson(res, 200, { ok: true, path: p });
    }).catch(err => sendJson(res, 400, { error: err.message }));
    return;
  }

  // ── Share links (through the user's Drive) ─────────────────────────────────
  // This route previously had no authorization at all: anyone who knew a
  // filename could push that export to the connected Drive and receive a
  // public link. It now requires a session and ownership of the file.
  if (url.pathname === '/api/share' && req.method === 'POST') {
    const shareUser = auth.getSessionUser(req);
    if (!shareUser && !isLoopbackRequest(req)) { sendJson(res, 401, { error: 'Sign in required.' }); return; }
    let body = '';
    req.on('data', c => body += c);
    req.on('end', async () => {
      try {
        const p = JSON.parse(body || '{}');
        const filePath = path.join(EXPORTS_DIR, path.basename(String(p.filename || '')));
        if (!p.filename || !fs.existsSync(filePath)) throw new Error('That clip file is not in exports.');
        if (shareUser && !mediaOwnership.canMint(`/exports/${path.basename(filePath)}`, shareUser)) {
          sendJson(res, 403, { error: 'You can only share your own files.' });
          return;
        }
        if (!googleVerified) return sendJson(res,400,{error:'Google Drive sharing is disabled. Download your clip instead.'});
        const link = await driveShareLink(filePath);
        if (!link) throw new Error('Connect Google in the app first — share links are created through your Drive.');
        sendJson(res, 200, { url: link });
      } catch (err) { sendJson(res, 400, { error: err.message }); }
    });
    return;
  }

  // ── Scheduler ──────────────────────────────────────────────────────────────
  if (url.pathname === '/api/schedule' && req.method === 'GET') {
    // The schedule is owner tooling (its POST routes are already
    // founder-gated); the read side leaked posting plans + export
    // filenames to anonymous callers, so it takes the same gate.
    if (!requireOwnerAccess(req, res)) return;
    sendJson(res, 200, { items: readJsonFile(SCHEDULE_FILE, []) });
    return;
  }
  if (url.pathname === '/api/schedule' && req.method === 'POST') {
    if (!requireOwnerAccess(req, res)) return;
    let body = '';
    req.on('data', c => body += c);
    req.on('end', async () => {
      try {
        const p = JSON.parse(body || '{}');
        const filePath = path.join(EXPORTS_DIR, path.basename(String(p.filename || '')));
        if (!p.filename || !fs.existsSync(filePath)) throw new Error('That clip file is not in exports.');
        const at = new Date(p.at);
        if (isNaN(at.getTime())) throw new Error('Pick a valid date and time.');
        const items = readJsonFile(SCHEDULE_FILE, []);
        const item = { id: `sched-${Date.now()}`, filename: path.basename(p.filename), title: String(p.title || p.filename).slice(0, 100), description: String(p.description || ''), platform: ['youtube', 'instagram', 'tiktok'].includes(p.platform) ? p.platform : 'youtube', at: at.toISOString(), status: 'queued', result: null, createdAt: new Date().toISOString() };
        items.push(item);
        writeJsonFile(SCHEDULE_FILE, items);
        sendJson(res, 200, { ok: true, item });
      } catch (err) { sendJson(res, 400, { error: err.message }); }
    });
    return;
  }
  if (url.pathname === '/api/schedule/remove' && req.method === 'POST') {
    if (!requireOwnerAccess(req, res)) return;
    let body = '';
    req.on('data', c => body += c);
    req.on('end', async () => {
      try {
        const p = JSON.parse(body || '{}');
        const items = readJsonFile(SCHEDULE_FILE, []).filter(i => i.id !== p.id);
        writeJsonFile(SCHEDULE_FILE, items);
        sendJson(res, 200, { ok: true });
      } catch (err) { sendJson(res, 400, { error: err.message }); }
    });
    return;
  }
  if (url.pathname === '/api/schedule/post-now' && req.method === 'POST') {
    if (!requireOwnerAccess(req, res)) return;
    let body = '';
    req.on('data', c => body += c);
    req.on('end', async () => {
      try {
        const p = JSON.parse(body || '{}');
        const items = readJsonFile(SCHEDULE_FILE, []);
        const item = items.find(i => i.id === p.id);
        if (!item) throw new Error('Scheduled item not found.');
        item.at = new Date().toISOString();
        if (item.status !== 'posted') item.status = 'queued';
        writeJsonFile(SCHEDULE_FILE, items);
        const after = await processSchedule();
        sendJson(res, 200, { ok: true, item: after.find(i => i.id === p.id) || item });
      } catch (err) { sendJson(res, 400, { error: err.message }); }
    });
    return;
  }

  // ── Workspaces (organisation; member accounts arrive with publishing) ──────
  if (url.pathname === '/api/workspaces' && req.method === 'GET') {
    // Owner tooling like the schedule routes: previously both workspace
    // routes were unauthenticated — anyone could read and even rewrite
    // the workspace list/tags. Same founder/loopback gate as the rest of
    // the studio surface.
    if (!requireOwnerAccess(req, res)) return;
    sendJson(res, 200, readJsonFile(WORKSPACES_FILE, { active: 'default', list: [{ id: 'default', name: 'Default' }] }));
    return;
  }
  if (url.pathname === '/api/workspaces' && req.method === 'POST') {
    if (!requireOwnerAccess(req, res)) return;
    let body = '';
    req.on('data', c => body += c);
    req.on('end', async () => {
      try {
        const p = JSON.parse(body || '{}');
        const ws = readJsonFile(WORKSPACES_FILE, { active: 'default', list: [{ id: 'default', name: 'Default' }] });
        if (p.action === 'add' && String(p.name || '').trim()) {
          ws.list.push({ id: `ws-${Date.now()}`, name: String(p.name).trim().slice(0, 40) });
        } else if (p.action === 'activate' && ws.list.some(w => w.id === p.id)) {
          ws.active = p.id;
        } else if (p.action === 'tag' && p.filename) {
          ws.tags = ws.tags || {};
          ws.tags[path.basename(String(p.filename))] = p.workspaceId || ws.active;
        }
        writeJsonFile(WORKSPACES_FILE, ws);
        sendJson(res, 200, { ok: true, workspaces: ws });
      } catch (err) { sendJson(res, 400, { error: err.message }); }
    });
    return;
  }

  // SSE Live Events
  if (url.pathname === '/api/live/stream-events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' });
    res.write('event: connected\ndata: {"status":"connected"}\n\n');
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    return;
  }

  // ─── Live Clipping API (real — see server/live.js) ───────────────────────
  if (url.pathname === '/api/live/sessions' && req.method === 'GET') {
    sendJson(res, 200, { success: true, sessions: live.listSessions() });
    return;
  }
  if (url.pathname === '/api/live/status' && req.method === 'GET') {
    const qId = url.searchParams.get('sessionId');
    const session = qId ? live.getSession(qId) : (live.getActiveSession() || live.listSessions().slice(-1)[0]);
    if (!session) { sendJson(res, 404, { error: 'Live session not found.' }); return; }
    sendJson(res, 200, { success: true, session });
    return;
  }
  if (url.pathname === '/api/live/clips' && req.method === 'GET') {
    sendJson(res, 200, { success: true, clips: live.listClips(url.searchParams.get('sessionId') || undefined) });
    return;
  }
  if (url.pathname === '/api/live/start' && req.method === 'POST') {
    readJsonBody(req).then(async payload => {
      try {
        const session = await live.start(payload);
        sendJson(res, 200, { success: true, session });
      } catch (err) {
        const clientError = /public HTTPS|not a live stream|Paste/i.test(err.message);
        sendJson(res, clientError ? 422 : 503, { error: err.message });
      }
    }).catch(err => sendJson(res, 400, { error: err.message }));
    return;
  }
  if (url.pathname === '/api/live/stop' && req.method === 'POST') {
    readJsonBody(req).then(async payload => {
      try { sendJson(res, 200, { success: true, session: await live.stop(payload.sessionId) }); }
      catch (err) { sendJson(res, 404, { error: err.message }); }
    }).catch(err => sendJson(res, 400, { error: err.message }));
    return;
  }
  async function serveLiveExport(res, walletId, reason, render) {
    const sessUser = auth.getSessionUser(req);
    // Same account-wallet guard as the VOD export path: a body-supplied
    // account wallet id without that account's session must never be
    // charged (account ids are derivable from the owner's email).
    if (!sessUser && billing.isAccountWalletId(walletId)) {
      return sendJson(res, 403, { error: 'Sign in to export with an account wallet.', code: 'WALLET_SIGNIN_REQUIRED' });
    }
    const hold = sessUser?.isAdmin ? { release() {}, commit: () => ({ credits: 999999 }) } : await billing.reserveExport(sessUser?.walletId || walletId, reason);
    if (!hold) return sendJson(res, 402, { error: 'No export credit available.', code: 'INSUFFICIENT_CREDITS' });
    try {
      const result = await render();
      const clip = result.clip;
      if (clip?.status !== 'ready' || !clip.downloadUrl || !clip.filename ||
          !fs.statSync(path.join(EXPORTS_DIR, clip.filename)).size) {
        throw new Error(clip?.error || 'Export did not produce a clip.');
      }
      const { credits } = await hold.commit();
      // No recoveryCode here (Defect 14): balance updates carry the
      // balance only; the code is available via the gated reveal route.
      sendJson(res, 200, { success: true, ...result, credits });
    } catch (err) { sendJson(res, 422, { error: err.message }); }
    finally { hold.release(); }
  }

  if (url.pathname === '/api/live/clip' && req.method === 'POST') {
    readJsonBody(req).then(async payload => {
      return serveLiveExport(res, payload.walletId, 'Live clip', async () => ({ clip: await live.manualClip(payload.sessionId, payload.seconds) }));
    }).catch(err => sendJson(res, 400, { error: err.message }));
    return;
  }
  if (url.pathname === '/api/live/clip-peak' && req.method === 'POST') {
    readJsonBody(req).then(async payload => {
      return serveLiveExport(res, payload.walletId, 'Live peak clip', async () => ({ clip: await live.clipPeak(payload.sessionId, payload.peakId) }));
    }).catch(err => sendJson(res, 400, { error: err.message }));
    return;
  }

  if (url.pathname === '/api/live/watch' && req.method === 'GET') {
    try { sendJson(res, 200, { success: true, watchlist: live.listWatch() }); }
    catch (err) { sendJson(res, 500, { error: err.message }); }
    return;
  }
  if (url.pathname === '/api/live/watch' && req.method === 'POST') {
    readJsonBody(req).then(async payload => {
      try { sendJson(res, 200, { success: true, watch: live.addWatch(payload.url) }); }
      catch (err) { sendJson(res, 422, { error: err.message }); }
    }).catch(err => sendJson(res, 400, { error: err.message }));
    return;
  }
  if (url.pathname === '/api/live/watch/remove' && req.method === 'POST') {
    readJsonBody(req).then(async payload => {
      try { sendJson(res, 200, { success: true, ...live.removeWatch(payload.id) }); }
      catch (err) { sendJson(res, 404, { error: err.message }); }
    }).catch(err => sendJson(res, 400, { error: err.message }));
    return;
  }
  if (url.pathname === '/api/live/creators' && req.method === 'GET') {
    try { sendJson(res, 200, { success: true, creators: live.listCreators() }); }
    catch (err) { sendJson(res, 500, { error: err.message }); }
    return;
  }
  if (url.pathname === '/api/live/creators' && req.method === 'POST') {
    readJsonBody(req).then(async payload => {
      try { sendJson(res, 200, { success: true, creator: live.addCreator(payload) }); }
      catch (err) { sendJson(res, 422, { error: err.message }); }
    }).catch(err => sendJson(res, 400, { error: err.message }));
    return;
  }
  if (url.pathname === '/api/live/creators/channel' && req.method === 'POST') {
    readJsonBody(req).then(async payload => {
      try { sendJson(res, 200, { success: true, creator: live.addCreatorChannel(payload.id, payload.url) }); }
      catch (err) { sendJson(res, 422, { error: err.message }); }
    }).catch(err => sendJson(res, 400, { error: err.message }));
    return;
  }
  if (url.pathname === '/api/live/creators/channel/remove' && req.method === 'POST') {
    readJsonBody(req).then(async payload => {
      try { sendJson(res, 200, { success: true, creator: live.removeCreatorChannel(payload.id, payload.url) }); }
      catch (err) { sendJson(res, 404, { error: err.message }); }
    }).catch(err => sendJson(res, 400, { error: err.message }));
    return;
  }
  if (url.pathname === '/api/live/creators/update' && req.method === 'POST') {
    readJsonBody(req).then(async payload => {
      try { sendJson(res, 200, { success: true, creator: live.updateCreator(payload.id, payload) }); }
      catch (err) { sendJson(res, 404, { error: err.message }); }
    }).catch(err => sendJson(res, 400, { error: err.message }));
    return;
  }
  if (url.pathname === '/api/live/creators/remove' && req.method === 'POST') {
    readJsonBody(req).then(async payload => {
      try { sendJson(res, 200, { success: true, ...live.removeCreator(payload.id) }); }
      catch (err) { sendJson(res, 404, { error: err.message }); }
    }).catch(err => sendJson(res, 400, { error: err.message }));
    return;
  }
  if (url.pathname === '/api/live/creators/record' && req.method === 'POST') {
    readJsonBody(req).then(async payload => {
      try { sendJson(res, 200, { success: true, session: await live.recordCreator(payload.id) }); }
      catch (err) { sendJson(res, 422, { error: err.message }); }
    }).catch(err => sendJson(res, 400, { error: err.message }));
    return;
  }
  if (url.pathname === '/api/live/recap' && req.method === 'POST') {
    readJsonBody(req).then(async payload => {
      return serveLiveExport(res, payload.walletId, 'Live stream recap', async () => ({ clip: await live.makeRecap(payload.sessionId) }));
    }).catch(err => sendJson(res, 400, { error: err.message }));
    return;
  }
  if (url.pathname === '/api/live/requests' && req.method === 'GET') {
    try { sendJson(res, 200, { success: true, ...live.listRequests() }); }
    catch (err) { sendJson(res, 500, { error: err.message }); }
    return;
  }
  // Paid Clip Requests was retired by owner decision (2026-11-30): the panel
  // is removed from the public interface and no new requests can be created,
  // marked paid, clipped or dismissed. Existing request records are preserved
  // untouched in the live store and stay readable via GET /api/live/requests.
  if (url.pathname.startsWith('/api/live/requests') && req.method === 'POST') {
    sendJson(res, 410, { error: 'Paid Clip Requests has been retired.' });
    return;
  }

  // Backward compatibility: the old endpoint only set a UI flag and never
  // recorded anything. Point callers at the real endpoint instead of faking it.
  if (url.pathname === '/api/live/connect' && req.method === 'POST') {
    sendJson(res, 410, { error: 'This endpoint was UI scaffolding and has been removed. Use POST /api/live/start to begin real live clipping.' });
    return;
  }

  if (url.pathname === '/api/podcast/gameplay') {
    if (req.method === 'POST') {
      if (!requireOwnerAccess(req, res)) return;
      savePodcastGameplay(req).then(status => sendJson(res, 200, status))
        .catch(err => sendJson(res, err.status || 500, { error: err.message }));
    } else if (req.method === 'GET' || req.method === 'DELETE') {
      try {
        if (req.method === 'DELETE') { if (!requireOwnerAccess(req, res)) return; fs.rmSync(GAMEPLAY_FILE, { force: true }); }
        sendJson(res, 200, gameplayStatus());
      } catch (err) { sendJson(res, 500, { error: err.message }); }
    } else {
      sendJson(res, 405, { error: 'Use GET, POST or DELETE for podcast gameplay.' });
    }
    return;
  }
  // Process Video (VOD) — supports async: true to avoid Render/Cloudflare proxy timeouts
  if (url.pathname.startsWith('/api/jobs/') && req.method === 'GET') {
    const jobId = url.pathname.slice('/api/jobs/'.length);
    const job = processJobs.get(jobId);
    res.setHeader('Cache-Control', 'private, no-store');
    if (!job || (job.userId !== 'anon' && job.userId !== auth.getSessionUser(req)?.id)) {
      sendJson(res, 404, { error: 'Job not found or expired.' }); return;
    }
    sendJson(res, 200, job);
    return;
  }
  if (url.pathname === '/api/process-video' && req.method === 'POST') {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body || '{}');
        const inputUrl = (payload.url || '').trim();
        const captionLang = ['english', 'hi'].includes(payload.captionLang) ? payload.captionLang : 'hinglish';
        const sourceQuality = ['360', '480', '720', '1080'].includes(String(payload.quality)) ? String(payload.quality) : 'auto';
        const captionStyle = payload.captionStyle || 'hormozi';
        const framingStyle = ['face', 'smooth', 'center', 'speed', 'split', 'stacked', 'podcast', 'director', 'auto'].includes(payload.framingStyle) ? payload.framingStyle : 'auto';

        if (!inputUrl) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Paste a public HTTPS link from YouTube, Twitch, or Kick.' }));
          return;
        }

        // Validate the URL before any job starts, not only inside the
        // acquisition service (2026-11-27). Every leg that can touch the
        // network - the acquisition service, or the legacy inline yt-dlp path
        // when USE_ACQUISITION_SERVICE=0 - receives this same string, so the
        // SSRF/DNS-rebinding gate sits in front of both, or disabling the
        // service would disable the check with it.
        try {
          await sourceValidator.validate(inputUrl);
        } catch (validationErr) {
          if (validationErr instanceof AcquisitionError) throw validationErr;
          throw new AcquisitionError(ERROR_CODES.INVALID_URL, validationErr.message, { cause: validationErr });
        }

        const sessUser = auth.getSessionUser(req);
        const acqUserId = sessUser?.id || 'anon';
        const guestWalletId = sessUser ? null : (payload.walletId || null);
        const jobId = `job_${randomBytes(6).toString('hex')}`;
        const runJob = async () => {
          const videoInfo = await fetchRealVideoAndCaptions(inputUrl, captionLang, { userId: acqUserId, jobId, quality: sourceQuality });
          if (videoInfo.downloadFailed || !videoInfo.videoUrl) {
            throw new Error('Could not download video. Please check URL.');
          }
          videoInfo.framingOwnerScope = framingOwnerScope({ userId: acqUserId, walletId: guestWalletId, loopback: isLoopbackRequest(req) });
          const clips = await generateSmartClips(videoInfo, captionLang, captionStyle, framingStyle);
          return attachGuestCapabilities({
            success: true,
            videoTitle: videoInfo.title,
            videoUrl: videoInfo.videoUrl,
            totalDuration: videoInfo.duration,
            sourceHeight: videoInfo.sourceHeight || null,
            sourceSizeBytes: videoInfo.sourceSizeBytes || null,
            transcriptSource: videoInfo.transcriptSource,
            selectionEngine: globalThis.lastClipSelectionEngine || 'local transcript scorer',
            chatInfo: globalThis.lastChatInfo || null,
            heatMap: globalThis.lastHeatMap || null,
            driveSource: videoInfo.driveSource,
            driveSourceError: videoInfo.driveSourceError,
            clips
          }, { walletId: guestWalletId, jobId });
        };

        if (payload.async) {
          const dedupeKey = createHash('sha256')
            .update([acqUserId, inputUrl, captionLang, captionStyle, framingStyle, sourceQuality].join('|'))
            .digest('hex');
          const existingId = activeJobKeys.get(dedupeKey);
          const existing = existingId ? processJobs.get(existingId) : null;
          if (existing && (existing.status === 'running' || existing.status === 'waiting')) {
            sendJson(res, 202, { jobId: existingId, status: existing.status, deduped: true });
            return;
          }
          const entry = { jobId, userId: acqUserId, status: 'running', createdAt: Date.now() };
          processJobs.set(jobId, entry);
          activeJobKeys.set(dedupeKey, jobId);
          persistProcessJobs();
          setTimeout(() => forgetProcessJob(jobId), 30 * 60 * 1000).unref();
          sendJson(res, 202, { jobId, status: 'running' });
          withHeavySlot(() => runJob(), {
              onQueued: () => {
                entry.status = 'waiting';
                entry.message = HEAVY_QUEUE_MESSAGE;
                persistProcessJobs();
              },
              onAcquired: () => {
                if (entry.message === HEAVY_QUEUE_MESSAGE) {
                  entry.status = 'running';
                  delete entry.message;
                  persistProcessJobs();
                }
              },
            })
              .then(result => { entry.status = 'done'; entry.result = result; delete entry.message; activeJobKeys.delete(dedupeKey); persistProcessJobs(); })
              .catch(err => {
                entry.status = 'error';
                entry.error = publicErrorMessage(err);
                activeJobKeys.delete(dedupeKey);
                persistProcessJobs();
                if (isBotwallError(err)) console.warn(`[jobs] ${jobId}: source refused access, stopped`);
              });
          return;
        }

        const result = await withHeavySlot(() => runJob());
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err) {
        const isAcqClientErr = err instanceof AcquisitionError && (
          err.code === ERROR_CODES.INVALID_URL ||
          err.code === ERROR_CODES.SSRF_BLOCKED ||
          err.code === ERROR_CODES.QUOTA_EXHAUSTED ||
          err.code === ERROR_CODES.UNSUPPORTED
        );
        const clientError = isAcqClientErr || /public HTTPS|usable transcript|captions|duration/i.test(err.message);
        res.writeHead(clientError ? 422 : 500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: publicErrorMessage(err) }));
      }
    });
    return;
  }

  // Process an uploaded video file (v4): the raw request body is the file.
  // Query params carry captionLang and captionStyle. The file is transcribed
  // locally with Whisper, then flows through the same clip pipeline as a VOD.
  if (url.pathname === '/api/process-upload' && req.method === 'POST') {
    const requestedLang = url.searchParams.get('captionLang');
    const captionLang = ['english', 'hi'].includes(requestedLang) ? requestedLang : 'hinglish';
    const captionStyle = url.searchParams.get('captionStyle') || 'hormozi';
    const framingStyle = ['face', 'smooth', 'center', 'speed', 'split', 'stacked', 'podcast', 'director', 'auto'].includes(url.searchParams.get('framingStyle')) ? url.searchParams.get('framingStyle') : 'auto';
    const rawName = String(req.headers['x-file-name'] || 'upload.mp4').replace(/[^\w.\- ]+/g, '').slice(0, 80) || 'upload.mp4';
    // Timestamp + random suffix, matching the export id scheme: a bare
    // millisecond timestamp is guessable and two uploads landing in the
    // same millisecond would collide on one path — the second write
    // clobbering the first user's file while the ownership registry
    // still names the first uploader.
    const uploadId = `upload-${Date.now()}-${randomBytes(4).toString('hex')}`;
    const savedPath = path.join(DOWNLOADS_DIR, `${uploadId}.mp4`);
    const maxBytes = 2 * 1024 * 1024 * 1024;
    const tooLarge = () => {
      req.resume();
      sendJson(res,413,{error:'The upload limit is 2 GB. Choose a smaller video.'});
    };
    if (Number(req.headers['content-length']) > maxBytes) return tooLarge();
    let received = 0;
    try {
      const file = await fs.promises.open(savedPath, 'wx', 0o600);
      try {
        for await (const chunk of req.iterator({destroyOnReturn:false})) {
          received += chunk.length;
          if (received > maxBytes) break;
          await file.writeFile(chunk);
        }
      } finally { await file.close(); }
      if (received > maxBytes) {
        await fs.promises.rm(savedPath,{force:true});
        return tooLarge();
      }
      if (!req.complete) throw Error('Upload interrupted');
    } catch {
      await fs.promises.rm(savedPath,{force:true}).catch(()=>{});
      if (!res.destroyed) sendJson(res, 503, {error:'The file could not be saved. No credits were spent. Try uploading again.'});
      return;
    }
    let uploadSlotHeld = false;
    try {
      if (!fs.existsSync(savedPath) || fs.statSync(savedPath).size < 10000) throw new Error('The uploaded file looks empty or unreadable.');
      const duration = await probeDurationSeconds(savedPath);
      const sourceHeight = await probeVideoHeight(savedPath);
      let sourceSizeBytes = 0;
      try { sourceSizeBytes = fs.statSync(savedPath).size; } catch { /* size is informational only */ }
      if (!duration || !sourceHeight) throw new Error('Could not read that video file. Try an MP4, MOV or WebM export.');
      // The transcription + clip pipeline below is a heavy pipeline:
      // it queues behind any running one on hosted instances.
      if (heavyActive >= HEAVY_JOB_LIMIT && heavyWaiters.length >= HEAVY_QUEUE_MAX) throw heavyQueueFullError();
      await acquireHeavySlot(); uploadSlotHeld = true;
      const asr = await runPythonJson(path.join(__dirname, 'asr_worker.py'), [savedPath, captionLang], 60 * 60 * 1000);
      await noteAsrEgress(savedPath, captionLang);
      const rawCues = asr.segments || [];
      if (!rawCues.length) throw new Error('Whisper could not detect speech in this video.');
      // Uploaded files are the user's private content: register the
      // uploader as owner (kind 'upload' is owner-only in the registry).
      const uploadUser = auth.getSessionUser(req);
      mediaOwnership.register(`/downloads/${uploadId}.mp4`, {
        ownerId: uploadUser?.id || null,
        ownerEmail: uploadUser?.email || '',
        kind: 'upload',
      });
      const videoInfo = {
        id: uploadId,
        title: rawName.replace(/\.[^.]+$/, '') || 'Uploaded video',
        duration,
        ownerId: uploadUser?.id || null,
        framingOwnerScope: framingOwnerScope({ userId: uploadUser?.id, walletId: uploadUser ? null : url.searchParams.get('walletId'), loopback: isLoopbackRequest(req) }),
        videoUrl: `/downloads/${uploadId}.mp4`,
        rawCues,
        localPath: savedPath,
        transcriptSource: `Whisper${asr.model ? ' ' + asr.model : ''} (${asr.language || 'auto-detected'}) · uploaded file`,
        sourceHeight: sourceHeight || null,
        sourceSizeBytes: sourceSizeBytes || null,
        driveSource: null,
        driveSourceError: null
      };
      if (process.env.CLIPSTREAM_SYNC_RAW_SOURCES === 'true') {
        driveUpload(savedPath)
          .then(file => console.log(`Google Drive source sync complete: ${file?.name || savedPath}`))
          .catch(err => console.warn('Google Drive source sync:', err.message));
      }
      const clips = await generateSmartClips(videoInfo, captionLang, captionStyle, framingStyle);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(attachGuestCapabilities({
        success: true,
        videoTitle: videoInfo.title,
        videoUrl: videoInfo.videoUrl,
        totalDuration: videoInfo.duration,
        sourceHeight: videoInfo.sourceHeight || null,
        sourceSizeBytes: videoInfo.sourceSizeBytes || null,
        transcriptSource: videoInfo.transcriptSource,
        selectionEngine: globalThis.lastClipSelectionEngine || 'local transcript scorer',
        chatInfo: globalThis.lastChatInfo || null,
        heatMap: globalThis.lastHeatMap || null,
        driveSource: null,
        driveSourceError: null,
        clips
      }, { walletId: uploadUser ? null : (url.searchParams.get('walletId') || null), jobId: uploadId })));
    } catch (err) {
      await fs.promises.rm(savedPath,{force:true}).catch(()=>{});
      const error = /empty or unreadable|Could not read that video file|could not detect speech/i.test(err.message)
        ? err.message : 'Could not process this upload. Check the video and audio tracks or try again later. No credits were spent.';
      sendJson(res,422,{error});
    }
    if (uploadSlotHeld) {
      releaseHeavySlot();
      const mem = memorySnapshot();
      console.log(`[memory] upload pipeline released — rss ${mem.rssMb} MB, heap ${mem.heapUsedMb} MB, heavy ${heavySnapshot().active} active / ${heavySnapshot().queued} queued`);
    }
    return;
  }

  // Audio-first URL acquisition: validates URL (SSRF-safe), acquires audio-only
  // stream (quality='audio'), runs ASR + highlight scoring, and deletes temp audio.
  if (url.pathname === '/api/url-audio-process' && req.method === 'POST') {
    if (process.env.CLIPVORO_EXPERIMENTAL_DIRECT_LINK !== '1') {
      return sendJson(res, 404, { error: 'This import workflow is unavailable.' });
    }
    if (!auth.getSessionUser(req)) return sendJson(res, 401, { error: 'Sign in to import media.' });
    let body = '';
    req.on('data', c => { body += c; if (body.length > 64 * 1024) req.destroy(); });
    req.on('end', async () => {
      let slotHeld = false;
      let acqResult = null;
      try {
        const p = JSON.parse(body || '{}');
        const sourceUrl = String(p.url || '').trim();
        const captionLang = ['english', 'hi'].includes(p.captionLang) ? p.captionLang : 'hinglish';
        const captionStyle = p.captionStyle || 'hormozi';
        await acquisitionService.validator.validate(sourceUrl);
        if (heavyActive >= HEAVY_JOB_LIMIT && heavyWaiters.length >= HEAVY_QUEUE_MAX) throw heavyQueueFullError();
        await acquireHeavySlot(); slotHeld = true;
        acqResult = await acquisitionService.acquire(sourceUrl, {
          jobId: `aud_${randomBytes(6).toString('hex')}`,
          quality: 'audio',
          provider: process.env.ACQUISITION_PROVIDER || undefined,
        });
        persistAcquisitionQuota();
        const asr = await runPythonJson(path.join(__dirname, 'asr_worker.py'), [acqResult.filePath, captionLang], 60 * 60 * 1000);
        await noteAsrEgress(acqResult.filePath, captionLang);
        const rawCues = asr.segments || [];
        if (!rawCues.length) throw new Error('Whisper could not detect speech in this audio.');
        const clips = await generateSmartClips({
          id: acqResult.jobId,
          title: acqResult.title || 'URL Video',
          duration: acqResult.durationSec || await probeDurationSeconds(acqResult.filePath),
          rawCues,
          localPath: acqResult.filePath,
          audioOnly: true,
        }, captionLang, captionStyle, 'auto');
        sendJson(res, 200, {
          success: true,
          audioBytes: acqResult.sizeBytes,
          totalDuration: acqResult.durationSec,
          title: acqResult.title || 'URL Video',
          clips,
        });
      } catch (err) {
        const status = err instanceof AcquisitionError && (err.code === ERROR_CODES.SSRF_BLOCKED || err.code === ERROR_CODES.INVALID_URL) ? 400 : 422;
        sendJson(res, status, { error: publicErrorMessage(err) });
      } finally {
        if (acqResult?.jobId) await acquisitionService.cleanup(acqResult.jobId).catch(() => {});
        if (slotHeld) releaseHeavySlot();
      }
    });
    return;
  }

  // On-demand URL video segment acquisition: fetches ONLY [startSec, endSec]
  // for preview or browser-side rendering, with owner-bound signed URL delivery.
  if (url.pathname === '/api/url-segment-fetch' && req.method === 'POST') {
    if (process.env.CLIPVORO_EXPERIMENTAL_DIRECT_LINK !== '1') {
      return sendJson(res, 404, { error: 'This import workflow is unavailable.' });
    }
    if (!auth.getSessionUser(req)) return sendJson(res, 401, { error: 'Sign in to import media.' });
    let body = '';
    req.on('data', c => { body += c; if (body.length > 64 * 1024) req.destroy(); });
    req.on('end', async () => {
      let acqResult = null;
      try {
        const p = JSON.parse(body || '{}');
        const sourceUrl = String(p.url || '').trim();
        const startSec = Math.max(0, Number(p.startSec) || 0);
        const endSec = Math.min(startSec + 90, Math.max(startSec + 5, Number(p.endSec) || startSec + 30));
        await acquisitionService.validator.validate(sourceUrl);
        acqResult = await acquisitionService.acquire(sourceUrl, {
          jobId: `seg_${randomBytes(6).toString('hex')}`,
          quality: p.quality || '720',
          section: { startSec, endSec },
          provider: process.env.ACQUISITION_PROVIDER || undefined,
        });
        persistAcquisitionQuota();
        const segName = `urlseg-${Date.now()}-${randomBytes(4).toString('hex')}.mp4`;
        const segDest = path.join(DOWNLOADS_DIR, segName);
        await fs.promises.copyFile(acqResult.filePath, segDest);
        const sessUser = auth.getSessionUser(req);
        const relUrl = `/downloads/${segName}`;
        mediaOwnership.register(relUrl, { ownerId: sessUser?.id || null, ownerEmail: sessUser?.email || '', kind: 'segment' });
        const signedUrl = mediaOwnership.signUrl(relUrl, 15 * 60_000);
        sendJson(res, 200, { success: true, segmentUrl: signedUrl, bytes: acqResult.sizeBytes, durationSec: acqResult.durationSec });
      } catch (err) {
        const status = err instanceof AcquisitionError && (err.code === ERROR_CODES.SSRF_BLOCKED || err.code === ERROR_CODES.INVALID_URL) ? 400 : 422;
        sendJson(res, status, { error: publicErrorMessage(err) });
      } finally {
        if (acqResult?.jobId) await acquisitionService.cleanup(acqResult.jobId).catch(() => {});
      }
    });
    return;
  }

  // Audio-only transcription + highlight selection for browser-side rendering:
  // accepts <= 25 MB extracted audio (WAV/MP3/M4A/WebM/OGG), skips video upload,
  // runs Groq/local ASR + highlight scoring, and deletes temp audio immediately.
  if (url.pathname === '/api/transcribe-audio' && req.method === 'POST') {
    const requestedLang = url.searchParams.get('captionLang');
    const captionLang = ['english', 'hi'].includes(requestedLang) ? requestedLang : 'hinglish';
    const captionStyle = url.searchParams.get('captionStyle') || 'hormozi';
    const rawName = String(req.headers['x-file-name'] || 'audio.wav').replace(/[^\w.\- ]+/g, '').slice(0, 80) || 'audio.wav';
    const extMatch = rawName.match(/\.(wav|mp3|m4a|webm|ogg)$/i);
    const ext = extMatch ? extMatch[0].toLowerCase() : '.wav';
    const audioId = `asr-${Date.now()}-${randomBytes(4).toString('hex')}`;
    const savedPath = path.join(DOWNLOADS_DIR, `${audioId}${ext}`);
    const out = fs.createWriteStream(savedPath);
    let received = 0;
    let tooBig = false;
    req.on('data', (chunk) => {
      received += chunk.length;
      if (received > 25 * 1024 * 1024) { tooBig = true; req.destroy(); return; }
      if (!out.write(chunk)) { req.pause(); out.once('drain', () => req.resume()); }
    });
    req.on('error', () => { try { out.destroy(); } catch {} });
    out.on('error', () => {});
    req.on('end', async () => {
      out.end();
      await new Promise((resolve) => out.on('finish', resolve));
      if (tooBig) {
        try { fs.unlinkSync(savedPath); } catch {}
        return sendJson(res, 413, { error: 'Audio upload exceeds the 25 MB limit.' });
      }
      let slotHeld = false;
      try {
        if (!fs.existsSync(savedPath) || fs.statSync(savedPath).size < 1024) throw new Error('Audio file is empty or unreadable.');
        const duration = await probeDurationSeconds(savedPath);
        if (!duration) throw new Error('Could not read audio duration.');
        if (heavyActive >= HEAVY_JOB_LIMIT && heavyWaiters.length >= HEAVY_QUEUE_MAX) throw heavyQueueFullError();
        await acquireHeavySlot(); slotHeld = true;
        const asr = await runPythonJson(path.join(__dirname, 'asr_worker.py'), [savedPath, captionLang], 60 * 60 * 1000);
        await noteAsrEgress(savedPath, captionLang);
        const rawCues = asr.segments || [];
        if (!rawCues.length) throw new Error('Whisper could not detect speech in this audio.');
        const clips = await generateSmartClips({
          id: audioId,
          title: rawName.replace(/\.[^.]+$/, '') || 'Local video',
          duration,
          rawCues,
          localPath: savedPath,
          audioOnly: true,
        }, captionLang, captionStyle, 'auto');
        sendJson(res, 200, {
          success: true,
          audioBytes: received,
          totalDuration: duration,
          transcriptSource: `Whisper${asr.model ? ' ' + asr.model : ''} (${asr.language || 'auto'}) · audio-only upload`,
          clips,
        });
      } catch (err) {
        sendJson(res, 422, { error: err.message });
      } finally {
        try { fs.rmSync(savedPath, { force: true }); } catch {}
        if (slotHeld) releaseHeavySlot();
      }
    });
    return;
  }

  // ─── Export with DYNAMIC SYNCHRONIZED SUBTITLES (libass Subtitles Filter) ──
  // Never stuck on one line! Captions change continuously with spoken dialogue.
  if (url.pathname === '/api/reaction-upload' && req.method === 'POST') {
    const chunks = [];
    let size = 0;
    let tooBig = false;
    req.on('data', c => {
      size += c.length;
      if (size > 200 * 1024 * 1024) { tooBig = true; chunks.length = 0; return; }
      if (!tooBig) chunks.push(c);
    });
    req.on('end', () => {
      if (tooBig) {
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Reaction video is too large (200 MB max).' }));
        return;
      }
      try {
        const type = req.headers['content-type'] || '';
        const ext = type.includes('mp4') ? 'mp4' : 'webm';
        fs.mkdirSync(REACTIONS_DIR, { recursive: true });
        const id = `reac-${Date.now()}`;
        fs.writeFileSync(path.join(REACTIONS_DIR, `${id}.${ext}`), Buffer.concat(chunks));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // Speech cleanup PREVIEW (D2): build the edit plan from a transcript
  // without rendering anything — no media access, no credit, no files.
  // The client shows removals/stats/cleaned captions; undo is simply
  // exporting without the speechCleanup option. Transcript-only input
  // (segments, karaoke cues or a flat word list), size-capped.
  if (url.pathname === '/api/speech-cleanup/plan' && req.method === 'POST') {
    let body = '';
    let tooBig = false;
    req.on('data', c => { body += c; if (body.length > 4 * 1024 * 1024) { tooBig = true; req.destroy(); } });
    req.on('end', () => {
      if (tooBig) return sendJson(res, 413, { error: 'Transcript too large for a cleanup preview.' });
      try {
        const p = JSON.parse(body || '{}');
        const plan = buildCleanupPlan({
          segments: Array.isArray(p.segments) ? p.segments : undefined,
          cues: Array.isArray(p.cues || p.timedCaptions) ? (p.cues || p.timedCaptions) : undefined,
          words: Array.isArray(p.words) ? p.words : undefined,
          windowStart: Number(p.windowStart) || 0,
          windowEnd: Number(p.windowEnd ?? p.duration),
          config: (p.config && typeof p.config === 'object') ? p.config : (p.speechCleanup && typeof p.speechCleanup === 'object' ? p.speechCleanup : {}),
          enabled: p.enabled !== false,
          vadSilences: Array.isArray(p.vadSilences) ? p.vadSilences : undefined,
        });
        sendJson(res, 200, { ok: true, plan });
      } catch (err) { sendJson(res, 400, { error: 'Invalid cleanup preview request.' }); }
    });
    return;
  }
  const exportPoll = /^\/api\/export-high-res\/([a-f0-9]{32})$/.exec(url.pathname);
  if (exportPoll && req.method === 'GET') {
    const job = hdExports.get(exportPoll[1]);
    const owner = auth.getSessionUser(req)?.id || null;
    const token = String(req.headers['x-export-token'] || '');
    const authorized = job && (job.owner
      ? job.owner === owner
      : !owner && /^[a-f0-9]{64}$/.test(token) && (job.token
        ? timingSafeEqual(Buffer.from(token), Buffer.from(job.token))
        : verifyExportToken(job.tokenHash, token)));
    if (!authorized) return sendJson(res, 404, { error: 'Export job not found.' });
    res.setHeader('Cache-Control', 'no-store');
    return sendJson(res, 200, job.state);
  }
  if (['/api/export-high-res', '/api/podcast/preview'].includes(url.pathname) && req.method === 'POST') {
    const previewOnly = url.pathname === '/api/podcast/preview';
    let body = '';
    req.on('data', c => body += c);
    req.on('end', async () => {
      let hold, job, ticket, completed = false, admission = null;
      const files = [];
      try {
        const p = JSON.parse(body || '{}');
        const startTime = Number(p.startTime);
        const duration  = Number(p.duration);
        if (!Number.isFinite(startTime) || !Number.isFinite(duration) || startTime < 0 || duration < 15 || duration > 60) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Clip timestamps are invalid. Select a 15–60 second transcript highlight.' }));
          return;
        }
        const captionsOff = String(p.captionStyle || '').toLowerCase() === 'none' || p.captionsEnabled === false;
        const timedCaptions = p.timedCaptions || [];
        if (!captionsOff && (!Array.isArray(timedCaptions) || !timedCaptions.length)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'This clip has no real timed transcript captions, so it cannot be exported with a fake title substitute.' }));
          return;
        }

        const relPath = (p.videoUrl || '').replace(/^\/+/, '');
        const inputVideo = path.resolve(PUBLIC_DIR, relPath);

        if (!inputVideo.startsWith(`${DOWNLOADS_DIR}${path.sep}`) || !fs.existsSync(inputVideo)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Source video not found.' }));
          return;
        }

        const sessUser2 = auth.getSessionUser(req);
        // Media privacy (owner ruling, 2026-12-01): the export reads the
        // source server-side, bypassing the static delivery gate, so a
        // signed-in user must be authorized for the source itself —
        // owner, founder, or a grant from their own processing job —
        // before any window of it can be rendered into their export.
        if (sessUser2 && !isLoopbackRequest(req) && !mediaOwnership.canAccess(`/${relPath}`, sessUser2)) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'This video belongs to another account.' }));
          return;
        }
        const effectiveWalletId = sessUser2?.walletId || p.walletId;
        // An anonymous request may only spend a GUEST wallet (unguessable
        // id). Account wallet ids are derivable from the owner's email —
        // naming one without that account's session is credit theft.
        if (!sessUser2 && billing.isAccountWalletId(effectiveWalletId)) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Sign in to export with an account wallet.', code: 'WALLET_SIGNIN_REQUIRED' }));
          return;
        }
        // Guest source-window authorization (P1b): an anonymous export
        // must present the capability its own processing job issued —
        // signed, short-lived, bound to this guest wallet + source +
        // job + clip window. Filename knowledge alone authorizes
        // NOTHING. (Loopback keeps the owner's local-app allowance,
        // mirroring every other media gate.)
        if (!sessUser2 && !isLoopbackRequest(req)) {
          const claims = guestCapabilities.verify(p.guestCapability, {
            walletId: effectiveWalletId, source: `/${relPath}`, start: startTime, duration,
          });
          if (!claims) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'This export needs the capability issued with your processing result. Process the video first, then export from its clips.', code: 'GUEST_CAPABILITY_REQUIRED' }));
            return;
          }
        }
        const isPaidUser = Boolean(sessUser2?.isAdmin || await billing.isPaidWallet(effectiveWalletId));
        if (!previewOnly && p.removeWatermark && !isPaidUser) {
          return sendJson(res, 402, {error:'Free exports include a watermark.',code:'WATERMARK_REQUIRED'});
        }
        const addWatermark = !isPaidUser;
        // Bandwidth protection (P0c): a remote-render submission uploads
        // the full source to the worker — an expensive operation that
        // pauses at the ladder's 85% level, before any credit is held.
        if (!previewOnly && remoteRenderEnabled() && !bandwidth.guardForUser(sessUser2?.id || null, 'expensive').allowed) {
          return sendJson(res, 503, { error: 'HD exports are temporarily paused to protect the service. Your credits are untouched — please try again after the monthly bandwidth allowance renews.', code: 'BANDWIDTH_PAUSED' });
        }
        // Atomic admission: claim the shared render slot synchronously BEFORE
        // awaiting the credit reservation, so two concurrent requests cannot
        // both pass the busy check while the first reservation is pending.
        // admitExport releases the slot itself if reservation fails or throws.
        const reserveHold = previewOnly ? null
          : sessUser2?.isAdmin ? () => ({ release() {}, commit: () => ({ credits: 999999 }) })
          : () => billing.reserveExport(effectiveWalletId, 'VOD clip export');
        admission = await admitExport(renderGate, reserveHold);
        if (!admission.admitted) {
          if (admission.reason === 'busy') {
            return sendJson(res, 429, { error: 'Another HD export is running. Try again shortly.' });
          }
          res.writeHead(402, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'You have 0 export credits remaining. Buy a Credit Pack to export this clip.', code: 'INSUFFICIENT_CREDITS' }));
          return;
        }
        hold = admission.hold || undefined;

        // D1: effective quality decided up front (explicit high downgrades
        // to standard Full HD under LOW_MEMORY=1) so the 202, the running
        // job and the done state all report the same truthful quality.
        const exportQualityDecision = resolveExportQuality(p.quality, process.env);
        const qualityFields = {
          requestedQuality: exportQualityDecision.requestedQuality,
          quality: exportQualityDecision.quality,
          qualityProfile: exportQualityDecision.quality,
          qualityDowngraded: exportQualityDecision.qualityDowngraded,
          qualityDowngradeReason: exportQualityDecision.qualityDowngradeReason,
        };
        const jobId = randomBytes(16).toString('hex');
        const jobToken = sessUser2 ? null : randomBytes(32).toString('hex');
        job = { id: jobId, token: jobToken, owner: sessUser2?.id || null, state: { status: 'running', progress: 0, ...qualityFields } };
        hdExports.set(jobId, job);
        res.setHeader('Cache-Control', 'no-store');
        sendJson(res, 202, { jobId, jobToken, status: 'running', ...qualityFields });

        const exportId = Date.now() + '-' + randomBytes(4).toString('hex');
        const filename = `${previewOnly ? "podcast-preview" : "clipvoro"}-${exportId}.mp4`;
        const outputPath = path.join(EXPORTS_DIR, filename);
        // Register ownership before the file exists, so the export is
        // protected from the first byte written (audit S-7).
        mediaOwnership.register(`/exports/${filename}`, {
          ownerId: sessUser2?.id || null,
          ownerEmail: sessUser2?.email || '',
          kind: previewOnly ? 'podcast-preview' : 'export',
        });
        const assPath = path.join(EXPORTS_DIR, `sub-${exportId}.ass`);
        // D2 receipt: persisted before rendering starts. Sidecar names are
        // deterministic from exportId, so list every candidate now; the
        // boot sweep only ever removes ones that actually exist. Best-
        // effort: a receipt failure must not break the export itself (the
        // settling marker below is the mandatory write).
        job.tokenHash = jobToken ? hashExportToken(jobToken) : null;
        try {
          exportJobStore.record({
            jobId, owner: sessUser2?.id || null, tokenHash: job.tokenHash,
            status: 'running', filename,
            sidecars: [`sub-${exportId}.ass`, `sticker-${exportId}.png`, `seg-${exportId}.mp4`],
            creditHeld: !previewOnly, creditSettled: previewOnly ? null : 'reserved',
            previewOnly, createdAt: Date.now(), state: job.state,
          });
        } catch (err) { console.warn('[export-recovery] receipt persist failed:', err.message); }

        files.push(outputPath, assPath);
        // Escape backslashes for FFmpeg subtitles filter on Windows
        const escapedAssPath = assPath.replace(/\\/g, '/').replace(/:/g, '\\:');
        // Reuse the framing analysed during processing when available, so
        // the export crop is exactly the crop the preview showed.
        const template = previewOnly ? 'podcast' : (['gameplay', 'podcast'].includes(p.template) ? p.template : 'full');
        const framingStyle = template === 'podcast' ? 'podcast'
          : ['face', 'smooth', 'center', 'speed', 'split', 'stacked', 'director', 'auto'].includes(p.framingStyle) ? p.framingStyle : 'auto';
        const framingCacheKey = {
          videoPath: inputVideo, start: startTime, duration, framingStyle,
          ownerScope: framingOwnerScope({
            userId: sessUser2?.id,
            walletId: sessUser2 ? null : effectiveWalletId,
            loopback: isLoopbackRequest(req),
          }),
        };
        // One shared heavy slot covers framing, the main render, every
        // post-processing pass (reaction, music, future Editor Studio effects)
        // and the final settle. Inner withHeavySlot calls are re-entrant.
        await withHeavySlot(async () => {
        let framing = framingCache.get(framingCacheKey);
        if (!framing) {
          try {
            framing = await buildVerticalFilter(inputVideo, startTime, duration, normalizeFramingStyle(framingStyle));
            framingCache.set(framingCacheKey, framing);
          } catch (frameError) {
            console.warn('Face analysis unavailable; using a centered crop:', frameError.message);
            framing = { graph: 'scale=1080:1920:force_original_aspect_ratio=increase:flags=lanczos,crop=1080:1920', mode: 'center fallback', complex: false };
          }
        }
        if (previewOnly) {
          const filler = await ensureFillerLoop('1080x960', framing.gameplayKey);
          const previewCaps = captionsOff ? [] : timedCaptions;
          const previewHook = captionsOff ? '' : (p.hookTitle || '');
          fs.writeFileSync(assPath, buildKaraokeAss(previewCaps, false, p.captionStyle || 'podcast', previewHook, hexToAssColor(loadBrand().color), 'podcast-heading'));
          const stack = podcastStack({ ...framing, fps: 24 }, 360, 320);
          await withHeavySlot(() => new Promise((resolve, reject) => execFile('ffmpeg', ['-y', '-ss', String(startTime), '-t', String(duration), '-i', inputVideo,
            '-stream_loop', '-1', '-t', String(duration), '-i', filler, '-filter_complex_threads', '1',
            '-filter_complex', `${stack},${assFilterArg(assPath)}[preview]`, '-map', '[preview]', '-map', '0:a?',
            '-t', String(duration), '-c:v', 'libx264', '-threads', '2', '-preset', 'ultrafast', '-crf', '26', '-c:a', 'aac', '-movflags', '+faststart', outputPath],
            { timeout: 180000, windowsHide: true }, error => error ? reject(error) : resolve())));
          if (!fs.statSync(outputPath).size) throw new Error('Podcast preview is empty.');
          completed = true;
          job.state = { status: 'done', progress: 100, downloadUrl: `/exports/${filename}` };
          try { exportJobStore.update(job.id, { status: 'done', state: job.state }); } catch {}
          setTimeout(() => fs.promises.rm(outputPath, { force: true }).catch(() => {}), 30 * 60 * 1000).unref();
          return;
        }

        // Brand kit, templates and tightening (ScaleReach parity): the brand
        // colour drives the hook box, the logo overlays every export, the
        // gameplay template stacks a filler loop under the speaker panel,
        // and silence removal tightens dead air with the captions remapped
        // onto the shorter cut.
        const brand = loadBrand();
        const hookColor = hexToAssColor(brand.color);
        const logoPath = brand.logo && fs.existsSync(BRAND_LOGO_PATH) ? BRAND_LOGO_PATH : null;
        // Sticker (reel-style editor extra): the browser renders the chosen
        // emoji to a PNG with its own colour emoji font and sends it as a
        // data URL — that guarantees the exact colour emoji on any OS,
        // which ffmpeg drawtext cannot do with colour emoji fonts.
        let reactionFile = null;
        if (typeof p.reactionId === 'string' && /^reac-[0-9]+$/.test(p.reactionId)) {
          for (const ext of ['webm', 'mp4']) {
            const f = path.join(REACTIONS_DIR, `${p.reactionId}.${ext}`);
            if (fs.existsSync(f)) { reactionFile = f; break; }
          }
        }
        let stickerPath = null, stickerPos = 'br', stickerWhen = 'full';
        if (p.sticker && typeof p.sticker.image === 'string' && p.sticker.image.startsWith('data:image/png;base64,')) {
          try {
            const buf = Buffer.from(p.sticker.image.split(',')[1] || '', 'base64');
            if (buf.length > 100 && buf.length < 600 * 1024) {
              stickerPath = path.join(EXPORTS_DIR, `sticker-${exportId}.png`);
              files.push(stickerPath);
              fs.writeFileSync(stickerPath, buf);
            }
          } catch { stickerPath = null; }
          if (['tl', 'tr', 'bl', 'br', 'tc', 'bc'].includes(p.sticker.position)) stickerPos = p.sticker.position;
          if (p.sticker.when === 'start') stickerWhen = 'start';
        }
        // No export zoom: an auto punch-in (first zoompan, then a smooth
        // expression scale) was tried and the user asked for it removed
        // outright on 2026-11-17 — exports keep the plain framed picture.
        let silencePlan = null;
        let speechCleanupSummary = null;
        // Speech cleanup (D2) is an explicit opt-in: `speechCleanup: true`
        // or a config object. Absent/false = the export is byte-for-byte
        // the old behaviour (undo = export without the option). When it
        // runs it supersedes the older removeSilence cutter, whose shape
        // it shares; the original media/transcript are never modified.
        const speechCleanupOpt = p.speechCleanup === true ? {}
          : (p.speechCleanup && typeof p.speechCleanup === 'object' ? p.speechCleanup : null);
        if (speechCleanupOpt && template === 'full' && !framing.complex) {
          try {
            silencePlan = await planSpeechCleanup(inputVideo, startTime, duration, timedCaptions, speechCleanupOpt);
            const cp = silencePlan.cleanup;
            speechCleanupSummary = {
              savedSec: cp.savedSec, cleanedDuration: cp.cleanedDuration,
              fillersRemoved: cp.stats.fillersRemoved, silenceCompressed: cp.stats.silenceCompressed,
              keptAmbiguous: cp.stats.keptAmbiguous,
            };
            console.log(`[speech-cleanup] saved ${cp.savedSec}s (${cp.stats.fillersRemoved.length} fillers, ${cp.stats.silenceCompressed.length} pauses)`);
          } catch (e) { console.warn('Speech cleanup skipped:', e.message); }
        }
        if (!silencePlan && p.removeSilence && template === 'full' && !framing.complex) {
          try { silencePlan = await planSilenceRemoval(inputVideo, startTime, duration, timedCaptions); }
          catch (e) { console.warn('Silence removal skipped:', e.message); }
        }
        // Declared before the aspect-ratio block: that block reads it, and
        // with `const` further down it was a temporal-dead-zone reference, so
        // every 1:1 or 16:9 export threw "Cannot access 'hasFiller' before
        // initialization" and returned a 500 (fixed 2026-11-27).
        const hasFiller = template === 'gameplay' || template === 'podcast';
        const aspectRatio = ['9:16', '1:1', '16:9'].includes(p.aspectRatio) ? p.aspectRatio : '9:16';
        if (aspectRatio === '1:1' && !hasFiller) {
          framing = { graph: 'scale=1080:1080:force_original_aspect_ratio=increase:flags=lanczos,crop=1080:1080,setsar=1', mode: 'square 1:1', complex: false };
        } else if (aspectRatio === '16:9' && !hasFiller) {
          framing = { graph: 'scale=1920:1080:force_original_aspect_ratio=increase:flags=lanczos,crop=1920:1080,setsar=1', mode: 'landscape 16:9', complex: false };
        }
        const rawCaps = captionsOff ? [] : (silencePlan ? silencePlan.captions : timedCaptions);
        const fillerRe = /^\s*(um+|uh+|uhh+|umm+|err+|hmm+)\s*$/i;
        const captionsForAss = (p.cleanFillers === false) ? rawCaps : rawCaps.map(c => {
          if (c.layoutText) return c;
          const words = Array.isArray(c.words) ? c.words.filter(w => !fillerRe.test(String(w.text || w.word || ''))) : undefined;
          const text = String(c.text || '').replace(/\b(um+|uh+|uhh+|umm+|err+|hmm+)\b/gi, '').replace(/\s{2,}/g, ' ').trim();
          return { ...c, text: text || c.text, ...(words ? { words } : {}) };
        }).filter(c => c.text);
        // Put context-fit captions over the lower edge of the full-frame panel.
        const captionPlacement = template === 'podcast' ? 'podcast-heading' : 'bottom';
        let assText = buildKaraokeAss(captionsForAss, framing.mode === 'portrait context' || template === 'gameplay', p.captionStyle || (template === 'podcast' ? 'podcast' : 'hormozi'), captionsOff ? '' : (p.hookTitle || ''), hookColor, captionPlacement);
        if (addWatermark) assText = appendWatermarkToAss(assText, duration);
        fs.writeFileSync(assPath, assText, 'utf8');
        const boundedPodcast = template === 'podcast' && Boolean(process.env.RENDER || process.env.LOW_MEMORY === '1');
        // Hosted decoder cap applies to all templates: a controlled 15 s matrix
        // showed single-thread decode cuts FFmpeg peak RSS ~31% with identical
        // output/time. The filter scheduler cap gave no measurable memory gain
        // there, so keep it only on the existing bounded podcast path. Encoder
        // quality settings (profile, CRF, preset, frame rate, audio bitrate)
        // do not change.
        const decoderThreads = hostedDecoderThreadArgs();
        const filterThreads = boundedPodcast ? hostedFilterThreadArgs() : [];
        const ffmpegArgs = ['-y', ...filterThreads, '-accurate_seek', '-ss', String(startTime), '-t', String(duration), ...decoderThreads, '-i', inputVideo];
        // The filler loops forever, so bound it on input AND output: unbound,
        // the vstack framesync kept generating frames past the clip window
        // (a 16s test rendered 17+ minutes before the timeout killed it).
        if (hasFiller) ffmpegArgs.push('-stream_loop', '-1', '-t', String(duration), ...decoderThreads, '-i', await ensureFillerLoop(template === 'podcast' ? '1080x960' : '1080x740', framing.gameplayKey));
        if (logoPath) ffmpegArgs.push(...decoderThreads, '-i', logoPath);
        const logoIdx = hasFiller ? 2 : 1;
        if (stickerPath) ffmpegArgs.push(...decoderThreads, '-i', stickerPath);
        const stickerIdx = logoIdx + (logoPath ? 1 : 0);
        const stickerXY = { tl: '40:40', tr: 'W-w-40:40', bl: '40:H-h-40', br: 'W-w-40:H-h-40', tc: '(W-w)/2:40', bc: '(W-w)/2:H-h-40' }[stickerPos];
        const preLogo = stickerPath ? 'vpreS' : 'vpre';
        const stickerStep = stickerPath ? `;[${stickerIdx}:v]scale=200:-1[stk];[vpre][stk]overlay=${stickerXY}${stickerWhen === 'start' ? ":enable='lt(t,3.2)'" : ''}[vpreS]` : '';
        if (silencePlan) {
          // Single-pass select/aselect cut. The old per-keep trim+concat
          // drifted: every join re-based video on frame boundaries while
          // audio stayed sample-exact, so captions crept ~11ms earlier per
          // join (measured 0.13s over 12 joins on a synthetic beep test,
          // 2026-11-17). Selecting frames/samples in one pass and renumbering
          // both streams from their own counters keeps one shared timeline.
          let srcFps = 30;
          try {
            const fpsOut = await new Promise((res, rej) => execFile('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=r_frame_rate', '-of', 'csv=p=0', inputVideo], { timeout: 30000, windowsHide: true }, (e, o) => e ? rej(e) : res(o)));
            const [n, d] = String(fpsOut).trim().split('/').map(Number);
            if (n > 0 && d > 0 && n / d >= 10 && n / d <= 120) srcFps = Math.round((n / d) * 1000) / 1000;
          } catch { /* keep 30fps default */ }
          const removedExpr = silencePlan.removed.length
            ? silencePlan.removed.map(([s, e]) => `between(t,${s.toFixed(3)},${e.toFixed(3)})`).join('+')
            : '0';
          let chain = `[0:v]${framing.graph},fps=${srcFps},select='not(${removedExpr})',setpts=N/${srcFps}/TB,${assFilterArg(assPath)}[vpre];[0:a]aselect='not(${removedExpr})',asetpts=N/SR/TB,loudnorm=I=-14:TP=-1.5:LRA=11[aout]`;
          chain += stickerStep;
          chain += logoPath ? `;[${logoIdx}:v]scale=170:-1[logo];[${preLogo}][logo]overlay=W-w-34:34[vout]` : `;[${preLogo}]null[vout]`;
          ffmpegArgs.push('-filter_complex', chain, '-map', '[vout]', '-map', '[aout]');
        } else if (hasFiller) {
          const stack = template === 'podcast' ? podcastStack(framing)
            : '[0:v]scale=1080:1180:force_original_aspect_ratio=increase:flags=lanczos,crop=1080:1180[top];[1:v]scale=1080:740:force_original_aspect_ratio=increase:flags=lanczos,crop=1080:740[bot];[top][bot]vstack=inputs=2';
          let chain = `${stack},${assFilterArg(assPath)}[vpre]`;
          chain += stickerStep;
          chain += logoPath ? `;[${logoIdx}:v]scale=170:-1[logo];[${preLogo}][logo]overlay=W-w-34:34[vout]` : `;[${preLogo}]null[vout]`;
          ffmpegArgs.push('-filter_complex', chain, '-map', '[vout]', '-map', '0:a?', '-af', 'aresample=async=1,asetpts=PTS-STARTPTS,loudnorm=I=-14:TP=-1.5:LRA=11');
        } else if (framing.complex) {
          let chain = `${framing.graph};[v0]${assFilterArg(assPath)}[vpre]`;
          chain += stickerStep;
          chain += logoPath ? `;[${logoIdx}:v]scale=170:-1[logo];[${preLogo}][logo]overlay=W-w-34:34[vout]` : `;[${preLogo}]null[vout]`;
          ffmpegArgs.push('-filter_complex', chain, '-map', '[vout]', '-map', '0:a?', '-af', 'aresample=async=1,asetpts=PTS-STARTPTS,loudnorm=I=-14:TP=-1.5:LRA=11');
        } else if (logoPath || stickerPath) {
          let chain = `[0:v]${framing.graph},${assFilterArg(assPath)}[vpre]`;
          chain += stickerStep;
          chain += logoPath ? `;[${logoIdx}:v]scale=170:-1[logo];[${preLogo}][logo]overlay=W-w-34:34[vout]` : `;[${preLogo}]null[vout]`;
          ffmpegArgs.push('-filter_complex', chain, '-map', '[vout]', '-map', '0:a?', '-af', 'aresample=async=1,asetpts=PTS-STARTPTS,loudnorm=I=-14:TP=-1.5:LRA=11');
        } else {
          ffmpegArgs.push('-vf', `${framing.graph},${assFilterArg(assPath)}`, '-map', '0:v:0', '-map', '0:a?', '-af', 'aresample=async=1,asetpts=PTS-STARTPTS,loudnorm=I=-14:TP=-1.5:LRA=11');
        }
        // Delivery profile (2026-11-27): resolution, rate control, preset and
        // the 30 fps cap come from one object instead of one hardcoded
        // encoder call, so "standard" cannot mean 60 fps H.264 at 8.9 Mbps
        // again. `quality` is optional; absent means the host default.
        const exportProfile = exportQualityDecision.profile;
        console.log(`[export] profile=${exportProfile.name} (crf ${exportProfile.crf}, ${exportProfile.width}x${exportProfile.height}@${exportProfile.fps}, requested ${p.quality || 'auto'})`);
        ffmpegArgs.unshift('-progress', 'pipe:1', '-nostats');
        const encoderProfile = boundedPodcast
          ? { ...exportProfile, threads: 1, x264Params: 'rc-lookahead=3:bframes=0:sync-lookahead=0' }
          : exportProfile;
        const encoderArgs = buildVideoEncodeArgs(encoderProfile, { nvenc: !boundedPodcast && canUseNvenc(), constantBitrate: template === 'podcast' });
        const params = encoderArgs.indexOf('-x264-params');
        if (params >= 0) encoderArgs[params + 1] = 'rc-lookahead=3:bframes=0:sync-lookahead=0';
        ffmpegArgs.push(
          '-t', String(duration),
          ...encoderArgs,
          ...outputSizeArgs(exportProfile, hasFiller ? '9:16' : aspectRatio),
          '-c:a', 'aac', '-ar', '48000', '-b:a', exportProfile.audioBitrate, '-movflags', '+faststart', outputPath,
        );

        console.log(`🎬 Exporting ${framing.mode} clip with word-highlight captions: ${filename}`);
        if (remoteRenderEnabled()) {
          // Segment-only remote render: stream-copy only the padded clip window
          // (-c copy -copyts) so Render uploads ~9 MB instead of the full 100-700 MB
          // source. Falls back to the full inputVideo if trimming fails.
          let remoteArgs = ffmpegArgs;
          try {
            const segPath = path.join(EXPORTS_DIR, `seg-${exportId}.mp4`);
            const segInfo = await extractClipSegment({
              inputPath: inputVideo,
              outputPath: segPath,
              startTime,
              duration,
            });
            const srcSize = fs.statSync(inputVideo).size;
            if (segInfo.segmentBytes > 0 && segInfo.segmentBytes < srcSize * 0.85) {
              files.push(segPath);
              remoteArgs = rewriteFfmpegArgsForSegment(ffmpegArgs, inputVideo, segPath, segInfo.relativeStart);
              console.log(`[segment-trim] ${exportId}: ${(srcSize / 1048576).toFixed(1)} MB -> ${(segInfo.segmentBytes / 1048576).toFixed(1)} MB (relStart=${segInfo.relativeStart}s)`);
            } else {
              fs.rmSync(segPath, { force: true });
            }
          } catch (segErr) {
            console.warn(`[segment-trim] skipped (${segErr.message}); using full source`);
          }
          // Remote HD render (Freestyle worker): the exact argument array
          // assembled above runs on the worker under its quota ledger; the
          // finished MP4 lands at outputPath, so the reaction/music/Drive/
          // credit steps below are unchanged. Falls back to local rendering
          // whenever the RENDER_* env vars are unset.
          await runRemoteExport({
            ffmpegArgs: remoteArgs,
            assPath,
            fontsDir: FONTS_DIR,
            outputPath,
            // Phase floors keep the progress bar honest: without them the
            // bar sat at 0% for the whole upload of the source file
            // (the longest single phase) and looked frozen to users.
            onPhase: (phase) => {
              const floor = phase === 'upload' ? 3 : phase === 'render' ? 10 : phase === 'download' ? 95 : 0;
              job.state.progress = Math.max(job.state.progress, floor);
            },
            onProgress: (outTimeUs) => {
              const pct = Math.floor(outTimeUs / (duration * 10000));
              job.state.progress = Math.max(job.state.progress, Math.min(90, 10 + Math.floor(pct * 0.8)));
            },
          });
        } else {
          await withHeavySlot(() => new Promise((resolve, reject) => {
            const child = execFile('ffmpeg', ffmpegArgs, { timeout: 900000, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
              error => error ? reject(error) : resolve());
            let buffer = '';
            child.stdout.on('data', chunk => {
              const lines = (buffer + chunk).split('\n');
              buffer = lines.pop();
              for (const line of lines) {
                const match = /^out_time_us=(\d+)/.exec(line);
                if (match) job.state.progress = Math.max(job.state.progress, Math.min(98, Math.floor(Number(match[1]) / (duration * 10000))));
              }
            });
          }));
        }
        {
          let reactionApplied = false;
          if (reactionFile) {
            try { await applyReaction(outputPath, reactionFile); reactionApplied = true; }
            catch (e) { console.warn('Reaction overlay failed; export kept without it:', e.message); }
          }
          let musicApplied = false;
          const musicStyle = ['chill', 'upbeat', 'cinematic'].includes(p.music) ? p.music : null;
          if (musicStyle) {
            try { await applyMusicBed(outputPath, musicStyle); musicApplied = true; }
            catch (e) { console.warn('Music bed failed; export kept without it:', e.message); }
          }
          if (!fs.statSync(outputPath).size) throw new Error('Export produced an empty file.');
          if (archive && sessUser2?.id) {
            const budget = bandwidth.status();
            const canBackUp = bandwidth.guardForUser(sessUser2.id, 'expensive').allowed &&
              budget.totalBytes + fs.statSync(outputPath).size * 1.01 < budget.budgetBytes * 0.85;
            ticket = await archive.prepare(outputPath, sessUser2.id, canBackUp);
          }
          // A production wallet and the export receipt settle in the same transaction.
          // Admin and file-wallet configurations have no transactional debit.
          const atomic = ticket && persister.walletTransaction && !sessUser2.isAdmin;
          const receipt = ticket && !atomic ? await archive.settle(ticket) : null;
          // D2: persist the settling marker BEFORE the credit commit. If
          // the server dies from here on, recovery knows settlement had
          // begun and delivers the valid file instead of charging again.
          // This write is mandatory: if it fails, abort before committing
          // (hold released in finally, no charge, clean retry).
          exportJobStore.update(job.id, { status: 'settling', creditSettled: 'settling' });
          const creditCheck = await hold.commit(atomic ? ticket : undefined);
          const confirmation = creditCheck.receipt || receipt;
          completed = true;
          // A library-index failure must not cause a second charge on retry.
          try { mediaOwnership.finishExport(`/exports/${filename}`, sessUser2?.id, {...confirmation, size:ticket?.size}); }
          catch { console.warn('[library] Unable to persist the completed export index.'); }
          let driveFile = null, driveError = null;
          try { driveFile = await driveUpload(outputPath); }
          catch (error) { driveError = error.message; console.warn('Drive clip sync:', driveError); }
          job.state = { status: 'done', progress: 100, driveFile, driveError, success: true, restoreUntil:confirmation?.restoreUntil || null, downloadUrl: `/exports/${filename}`, filename, framingMode: framing.mode, qualityProfile: exportProfile.name, quality: exportQualityDecision.quality, requestedQuality: exportQualityDecision.requestedQuality, qualityDowngraded: exportQualityDecision.qualityDowngraded, qualityDowngradeReason: exportQualityDecision.qualityDowngradeReason, reactionApplied, musicApplied, speechCleanup: speechCleanupSummary, credits: creditCheck.credits };
          try { exportJobStore.update(job.id, { status: 'done', creditSettled: 'committed', state: job.state }); } catch {}
        }
        });
      } catch (cause) {
        if (job) console.error(previewOnly ? 'Podcast preview failed:' : 'HD export failed:', job.id, cause.stderr?.trim().slice(-4000) || cause.message);
        const error = previewOnly ? 'Could not render the podcast preview.' : 'Could not render this HD clip. No export credit was charged.';
        if (job) {
          job.state = { status: 'error', error };
          try { exportJobStore.update(job.id, { status: 'error', creditSettled: previewOnly ? null : 'released', state: job.state }); } catch {}
        }
        else sendJson(res, 400, { error: 'Invalid export request.' });
      } finally {
        admission?.release();
        hold?.release();
        if (ticket && !completed) await archive.cancel(ticket).catch(()=>console.warn('[library] pending cleanup deferred'));
        for (const file of files.slice(completed ? 1 : 0)) {
          try { fs.rmSync(file, { force: true }); } catch {}
        }
        if (job) {
          setTimeout(() => hdExports.delete(job.id), 30 * 60 * 1000).unref();
        }
      }
    });
    return;
  }

  // Static file serving
  // URL policy always uses slash-separated paths, including on Windows.
  let safePath = path.posix.normalize(url.pathname);
  if (process.platform === 'win32' && safePath.split('/').some(part => /[:\\]|[. ]$/.test(part))) {
    return sendJson(res, 400, { error: 'Invalid file path.' });
  }
  // Private user media is never public-by-filename, and a session alone
  // no longer opens every file (audit S-7): files under /downloads and
  // /exports require the local owner's loopback app, an expiring signed
  // URL bound to the file's current owner, or a session the media
  // registry authorizes for this exact file. Anonymous visitors still
  // get 401; a signed-in user reaching for someone else's file gets 403.
  if (/^\/(downloads|exports)\//i.test(safePath)) {
    const sessionUser = auth.getSessionUser(req);
    res.setHeader('Cache-Control', 'private, no-store');
    const name = safePath.slice('/exports/'.length);
    if (archive && sessionUser?.id && safePath.startsWith('/exports/') && exportName.test(name) &&
        ['GET','HEAD'].includes(req.method) && !fs.existsSync(path.join(EXPORTS_DIR,name))) {
      const current = mediaOwnership.record(safePath);
      if ((!current || (current.ownerId===sessionUser.id && !current.legacy && current.kind==='export')) && bandwidth.guard('media').allowed) {
        try {
          const recovered = await archive.restore(name,sessionUser.id,EXPORTS_DIR);
          if (recovered) mediaOwnership.restored(name,sessionUser.id,recovered);
        } catch {
          return sendJson(res,503,{error:'Could not restore this export. Your credit balance is unchanged.'});
        }
      }
    }
    const signedOk = auth.verifyMediaAccess(
      safePath, url.searchParams.get('exp'), url.searchParams.get('sig'),
      mediaOwnership.linkBind(safePath));
    const receipt = safePath.startsWith('/exports/') && exportName.test(name) && mediaOwnership.record(safePath);
    const allowed = receipt?.ownerId
      ? sessionUser?.id === receipt.ownerId && !receipt.missing
      : isLoopbackRequest(req) || signedOk || mediaOwnership.canAccess(safePath, sessionUser);
    if (!allowed) {
      if (sessionUser) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('This file belongs to another account.');
      } else {
        res.writeHead(401, { 'Content-Type': 'text/plain' });
        res.end('Sign in to access this file.');
      }
      return;
    }
    // Bandwidth attribution + protection ladder (infra mission P0c).
    // Signed-link delivery is its own class; clip/podcast preview
    // renditions are 'preview'; finished exports are 'download'; files
    // under /downloads are 'source' (full-length originals).
    const isPreviewFile = /^\/exports\/(preview-|podcast-preview)/.test(safePath);
    req.bwClass = signedOk ? 'signed' : isPreviewFile ? 'preview' : safePath.startsWith('/exports/') ? 'download' : 'source';
    if (!bandwidth.guard('media').allowed) {
      res.writeHead(503, { 'Content-Type': 'text/plain' });
      res.end('Media delivery is temporarily paused to protect the service. The site itself is unaffected — please try again after the monthly allowance renews.');
      return;
    }
    if (req.bwClass === 'source' && !bandwidth.guard('expensive').allowed) {
      let sourceSize = 0;
      try { sourceSize = fs.statSync(path.join(PUBLIC_DIR, safePath)).size; } catch {}
      if (sourceSize > BANDWIDTH_LARGE_SOURCE_BYTES) {
        res.writeHead(503, { 'Content-Type': 'text/plain' });
        res.end('Full-source streaming is temporarily paused to protect the service. Clip previews and downloads are unaffected.');
        return;
      }
    }
  }
  // The public demo video is media too: at the media-pause level its file
  // pauses (the page around it keeps loading normally).
  if (safePath.startsWith('/demo/') && /\.(mp4|webm)$/i.test(safePath) && !bandwidth.guard('media').allowed) {
    res.writeHead(503, { 'Content-Type': 'text/plain' });
    res.end('Media delivery is temporarily paused to protect the service. The site itself is unaffected — please try again after the monthly allowance renews.');
    return;
  }
  if (safePath === '/' || safePath === '\\') safePath = '/index.html';
  const captionFont = /^\/caption-fonts\/(Poppins-ExtraBold|Poppins-Black|Anton-Regular|TitanOne-Regular|LuckiestGuy-Regular|ArchivoBlack-Regular|BebasNeue-Regular)\.ttf$/.exec(url.pathname);
  let filePath = captionFont
    ? path.join(__dirname, 'fonts', captionFont[1] + '.ttf')
    : path.join(PUBLIC_DIR, safePath);
  if (!fs.existsSync(filePath)) {
    if (safePath.includes('exports') || safePath.includes('downloads')) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Media file not found or still rendering');
      return;
    }
    filePath = path.join(PUBLIC_DIR, 'index.html');
  }

  const stat = fs.statSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  // The service worker script and the manifest must never be served stale:
  // a cached sw.js would delay PWA updates by a day.
  const privateMedia = /^\/(downloads|exports)\//i.test(safePath);
  const cacheControl = privateMedia ? 'private, no-store'
    : (ext === '.html' || ext === '.webmanifest' || safePath === '/sw.js' || safePath === 'sw.js') ? 'no-cache' : 'public, max-age=86400';
  const isMedia = ext === '.mp4' || ext === '.webm';

  if (isMedia) {
    const range = req.headers.range;
    // Byte ranges, parsed per RFC 9110: "bytes=A-B", "bytes=A-", and the
    // suffix form "bytes=-N" (the LAST N bytes — what a player requests
    // when the file's index/metadata sits at the end). The end is clamped
    // to the real file size: the previous handler returned the file's
    // head for suffix requests and promised bytes past EOF for oversized
    // ends, so players stalled after the first seconds waiting for data
    // that could never arrive. Unparseable/multi-range headers are
    // ignored and the full body is served below.
    let rangeStart = null;
    let rangeEnd = null;
    let rangeInvalid = false;
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
      if (m && (m[1] !== '' || m[2] !== '')) {
        if (m[1] === '') {
          rangeStart = Math.max(0, stat.size - parseInt(m[2], 10));
          rangeEnd = stat.size - 1;
        } else {
          rangeStart = parseInt(m[1], 10);
          rangeEnd = m[2] === '' ? stat.size - 1 : Math.min(parseInt(m[2], 10), stat.size - 1);
        }
        if (rangeStart >= stat.size || rangeStart > rangeEnd) rangeInvalid = true;
      }
    }
    if (rangeInvalid) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}`, 'Accept-Ranges': 'bytes' });
      res.end();
      return;
    }
    if (rangeStart !== null) {
      res.writeHead(206, {
        'Content-Range': `bytes ${rangeStart}-${rangeEnd}/${stat.size}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': rangeEnd - rangeStart + 1,
        'Content-Type': contentType,
        'Cache-Control': cacheControl
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      fs.createReadStream(filePath, { start: rangeStart, end: rangeEnd }).pipe(res);
      return;
    }
    if (req.method === 'HEAD') {
      res.writeHead(200, {
        'Content-Length': stat.size,
        'Content-Type': contentType,
        'Accept-Ranges': 'bytes',
        'Cache-Control': cacheControl
      });
      res.end();
      return;
    }
  }

  // Gzip text assets: the app shell is a single 300+ KB HTML file, and
  // gzip cuts its transfer to roughly a fifth. Compressed bytes are cached
  // per file version, so repeat requests cost a Map lookup, not a deflate.
  const COMPRESSIBLE = new Set(['.html', '.css', '.js', '.mjs', '.json', '.svg', '.txt', '.xml']);
  if (!isMedia && COMPRESSIBLE.has(ext) && stat.size > 1024 && /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) {
    const key = `${filePath}:${stat.mtimeMs}:${stat.size}`;
    let packed = gzipCache.get(key);
    if (!packed) {
      packed = gzipSync(fs.readFileSync(filePath));
      if (gzipCache.size > 32) gzipCache.clear();
      gzipCache.set(key, packed);
    }
    res.writeHead(200, {
      'Content-Length': packed.length,
      'Content-Type': contentType,
      'Cache-Control': cacheControl,
      'Content-Encoding': 'gzip',
      'Vary': 'Accept-Encoding'
    });
    if (req.method === 'HEAD') { res.end(); return; }
    res.end(packed);
    return;
  }

  res.writeHead(200, {
    'Content-Length': stat.size,
    'Content-Type': contentType,
    'Cache-Control': cacheControl,
    ...(isMedia ? { 'Accept-Ranges': 'bytes' } : {})
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(filePath).pipe(res);
}

const PORT = process.env.PORT || 3001;
await persister.init([
  'users.json',
  'wallets.json',
  'workspaces.json',
  'brand.json',
  'schedule.json',
  ...(googleVerified ? ['google-drive-token.json'] : []),
  'twitch-tokens.json',
  'media-owners.json',
  'bandwidth-usage.json',
  'auth-secret.key',
  'billing-secret.key',
  'acquisition-quota.json',
  'process-jobs.json',
  'export-jobs.json',
  'live-usage-accounts.json',
  'live-usage.json',
]);
// V-2: transactional wallets promise database-authoritative settlement. If the
// pool could not be initialised, starting anyway would silently write to
// ephemeral disk, so the process fails closed instead.
if (WALLET_MODE.mode === 'transactional' && !persister.isEnabled()) {
  console.error('❌ CLIPVORO_TRANSACTIONAL_WALLETS=1 but PostgreSQL is unavailable; refusing to start.');
  process.exit(1);
}
loadAcquisitionQuota();

// VIRACUT_NO_LISTEN=1 imports this module for tests without booting services.
const BOOT_SERVICES = process.env.VIRACUT_NO_LISTEN !== '1';
if (BOOT_SERVICES) restoreProcessJobs();
// D2: restore HD export job receipts and sweep confirmed partial artifacts
// before the media-registry backfill below (which then prunes the partial's
// ownership record). Recovery makes no wallet writes: the reserve hold was
// in-memory only and died with the previous process.
if (BOOT_SERVICES) {
  try {
    const { jobs, interruptedArtifacts, protectedNames } =
      recoverExportJobs(exportJobStore.load(), { exportsDir: EXPORTS_DIR });
    for (const item of readJsonFile(SCHEDULE_FILE, [])) {
      if (item?.status === 'queued' && item.filename) protectedNames.add(path.basename(item.filename));
    }
    let interrupted = 0;
    for (const rec of jobs) {
      hdExports.set(rec.jobId, { id: rec.jobId, token: null, tokenHash: rec.tokenHash, owner: rec.owner, state: rec.state });
      setTimeout(() => hdExports.delete(rec.jobId), 60 * 60 * 1000).unref();
      if (rec.state?.code === 'EXPORT_INTERRUPTED') interrupted++;
      try { exportJobStore.update(rec.jobId, { status: rec.status, creditSettled: rec.creditSettled, state: rec.state }); } catch {}
    }
    const { removed } = sweepOrphanedExports({ exportsDir: EXPORTS_DIR, interruptedArtifacts, protectedNames });
    if (jobs.length || removed.length) {
      console.log(`[export-recovery] Restored ${jobs.length} export job record(s) (${interrupted} interrupted, retryable, no credit charged); swept ${removed.length} partial artifact(s).`);
    }
  } catch (err) { console.warn('[export-recovery] boot recovery skipped:', err.message); }
}
if (BOOT_SERVICES && archive) {
  const sweep = () => archive.cleanup().catch(()=>console.warn('[library] backup cleanup unavailable'));
  await sweep();
  setInterval(sweep, 60 * 60 * 1000).unref();
}
// Media migration (audit S-7): any media file the registry does not know
// is recorded as legacy (founder-only). Nothing is deleted or made public;
// files created from now on are registered with their real owner.
if (BOOT_SERVICES) {
  try {
    const { added, pruned } = mediaOwnership.backfill();
    if (added || pruned) console.log(`🗂️  Media registry migration: ${added} legacy file(s) recorded, ${pruned} stale record(s) pruned.`);
  } catch (err) { console.warn('Media registry migration:', err.message); }
}
if (BOOT_SERVICES && !workerMode && process.env.ENABLE_SCHEDULER !== '0') setInterval(() => processSchedule().catch(err => console.warn('Scheduler:', err.message)), 30000);
if (BOOT_SERVICES) setTimeout(() => { if (loadCleanupSettings().enabled) { try { runCleanup(); } catch {} } }, 90000);
if (BOOT_SERVICES) setInterval(() => {
  if (loadCleanupSettings().enabled) { try { runCleanup(); } catch (err) { console.warn('Cleanup:', err.message); } }
  acquisitionService.sweepExpired(2 * 3600 * 1000).catch(err => console.warn('Acquisition sweep:', err.message));
}, 6 * 3600 * 1000);
if (BOOT_SERVICES) server.listen(PORT, () => console.log(`🚀 ClipStream AI Engine live on http://localhost:${PORT}`));

export { cleanCaptionText, restoreEnglishLoanwords, normalizeHinglishSpellings, devanagariToHinglish, convertSubtitle, makeKaraokeCues };
export { withHeavySlot, heavySnapshot, memorySnapshot, HEAVY_JOB_LIMIT };
export { buildVerticalFilter, directorAutoEligibility, AUTO_DIRECTOR_MIN_COVERAGE };
export { ensureFillerLoop };
export { analyzeLocalNarrativeMoments };
export { resolveAsrCacheConfig, transcribeCachedSource, framingCache, asrCoordinator };
export { buildCleanupPlan, planSpeechCleanup };

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    live.shutdown();
    try { bandwidth.flush(); } catch {}
    persister.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
