import fs from 'fs';
import path from 'path';
import { randomBytes } from 'crypto';

// ─── Bandwidth accounting + protection ───────────────────────────────────────
// Render's free tier allows 5 GB/month of OUTBOUND bytes, workspace-wide,
// and suspends the service when it is exhausted (this is what took
// clipvoro.net down on 2026-11-30). Before this module the app kept no byte
// accounting at all, so the exhaustion was invisible until the suspension
// email. This meter counts every byte the app sends:
//
//   - HTTP responses (instrument): exact body bytes written to the socket,
//     plus a fixed per-response overhead estimate for headers/framing
//     (Render meters whole HTTP responses; the overhead makes the meter
//     conservative — it over-counts slightly rather than under-counting).
//   - Service-initiated egress that never passes through an HTTP response
//     (recordEgress): render-worker uploads (exact file sizes), Groq ASR
//     audio uploads (documented estimate), Google Drive uploads (exact
//     file size), acquisition worker calls (exact request bodies).
//
// Counters persist through the same persister as users/wallets (local JSON
// + Neon mirror) and are bounded: at most two months are retained, days are
// keyed by date inside the month, and the per-user map is pruned to the
// largest consumers on save.
//
// Protection ladder (percentages of the monthly budget, configurable):
//   >= warn1 (50%)  level 1 — recorded; founder status shows a warning.
//   >= warn2 (70%)  level 2 — warning state in the founder status.
//   >= expensivePause (85%) — expensive operations pause gracefully when
//     enforcement is on: new remote-render submissions, new live sessions,
//     and streaming of large source files. Users get a clear
//     "temporarily paused to protect the service" response.
//   >= mediaPause (95%) — media delivery (downloads/previews) pauses too.
//   Homepage, auth, account access, pricing, SEO pages and project
//   metadata are NEVER blocked at any level, and the founder status
//   endpoint itself is never gated.
//
// Enforcement defaults ON only on the hosted deployment (RENDER=true) or
// when BANDWIDTH_PROTECTION=on, so the owner's local PC instance counts
// bytes for visibility but never blocks its own media. Accounting is
// always on.
//
// Config (env):
//   BANDWIDTH_MONTHLY_BUDGET_BYTES  default 5000000000 (Render free 5 GB)
//   BANDWIDTH_THRESHOLDS            default "50,70,85,95"
//   BANDWIDTH_RESPONSE_OVERHEAD_BYTES default 512 (per-response estimate)
//   BANDWIDTH_PROTECTION            "on" | "off" (default: on iff RENDER)
//   BANDWIDTH_STORE_FILE            override the JSON store path
//   BANDWIDTH_SAVE_DEBOUNCE_MS      default 5000
//   BANDWIDTH_PER_USER_SOFT_CAP_BYTES  per-user monthly soft cap for
//     expensive/media actions; default 0 = disabled (see guardForUser).
//
// ASR egress accounting (MM-306): the Groq ASR worker extracts 48 kbps
// mono MP3 (≈6,000 B/s of source) and POSTs the WHOLE file on every
// attempt of its fallback chain (server/asr_worker.py): English mode
// tries up to 3 endpoints, other modes 1 endpoint plus an optional
// flag-gated script-fallback retry (≤2). The old call-site estimate
// counted ONE upload (duration × 6,000) — a lower bound that
// undercounted every retry/fallback. estimateAsrEgressBytes() below is
// the conservative replacement: per-attempt bytes (audio + multipart
// framing overhead) × the attempt count when the caller knows it, else
// the worst case for the caption mode. What remains estimated: the
// Python worker's result JSON carries no attempt count, so until that
// is plumbed through, the mode worst case is used; the 48 kbps figure
// itself is the encoder target (VBR/ID3 variance is absorbed by the
// per-attempt overhead allowance and by counting failed attempts too —
// a failed POST still sent the bytes).

export const BW_CLASSES = [
  'preview', 'download', 'source', 'signed', 'demo', 'live-proxy',
  'static', 'api', 'worker-upload', 'asr-upload', 'drive-upload', 'other',
];

const MAX_MONTHS = 2;
const MAX_USERS = 500;

function monthKeyOf(date) {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}
function dayKeyOf(date) {
  return `${monthKeyOf(date)}-${String(date.getUTCDate()).padStart(2, '0')}`;
}

function emptyMonth() {
  return { total: 0, estimated: 0, savedBytes: 0, responses: 0, byClass: {}, byUser: {}, byDay: {}, updatedAt: null };
}

export function parseThresholds(raw, fallback = [50, 70, 85, 95]) {
  const parts = String(raw || '').split(',').map((s) => Number(s.trim())).filter((n) => Number.isFinite(n) && n > 0 && n < 100);
  const list = [...new Set(parts)].sort((a, b) => a - b);
  return list.length >= 2 ? list : [...fallback];
}

// Route-class fallback for responses no route explicitly attributed.
// The static media handler sets req.bwClass itself (signed/preview/
// download/source), so this only classifies everything else.
export function classifyPath(pathname) {
  const p = String(pathname || '');
  if (p === '/api/live/download') return 'live-proxy';
  if (p.startsWith('/api/')) return 'api';
  if (p.startsWith('/demo/')) return 'demo';
  if (p.startsWith('/downloads/')) return 'source';
  if (p.startsWith('/exports/')) return 'download';
  return 'static';
}

// ─── ASR egress estimate (MM-306) ────────────────────────────────────────────
export const ASR_AUDIO_BYTES_PER_SEC = 6000; // 48 kbps mono MP3 ≈ 6,000 B/s
export const ASR_ATTEMPT_OVERHEAD_BYTES = 1024; // multipart framing/fields per POST, rounded up
// Hard upper bound from the worker's fallback chain (ROOT-CAUSE.md cited
// "up to ~4 endpoints"); the current chain peaks at 3 (English) / 2 (other).
export const ASR_MAX_ATTEMPTS = 4;

export function asrMaxAttempts(captionMode) {
  return String(captionMode || '').toLowerCase() === 'english' ? 3 : 2;
}

// Conservative ASR egress for one transcription job. `attempts` is used
// when the caller knows how many POSTs actually happened (clamped to
// [1, ASR_MAX_ATTEMPTS]); otherwise the worst case for the caption mode.
export function estimateAsrEgressBytes({ durationSec = 0, captionMode = null, attempts = null } = {}) {
  const dur = Math.max(0, Number(durationSec) || 0);
  if (!dur) return 0;
  const perAttempt = Math.round(dur * ASR_AUDIO_BYTES_PER_SEC) + ASR_ATTEMPT_OVERHEAD_BYTES;
  const known = Number(attempts);
  const n = Number.isFinite(known) && known > 0
    ? Math.min(ASR_MAX_ATTEMPTS, Math.max(1, Math.floor(known)))
    : asrMaxAttempts(captionMode);
  return perAttempt * n;
}

let defaultMeter = null;
export function setDefaultBandwidthMeter(meter) { defaultMeter = meter; }
// Used by modules that initiate egress outside an HTTP response
// (render-remote, acquisition, Drive/ASR call sites in index.js).
export function recordEgress(entry) {
  try { defaultMeter?.record(entry); } catch { /* accounting must never break a job */ }
}
// Conservative ASR accounting on the default meter (MM-306).
export function recordAsrUploadEstimate(entry) {
  try { return defaultMeter?.recordAsrUpload(entry) || 0; } catch { return 0; }
}

export function createBandwidthMeter(options = {}) {
  const dataDir = options.dataDir || process.cwd();
  const persister = options.persister || null;
  const now = options.now || (() => new Date());
  const storeFile = options.storeFile
    || process.env.BANDWIDTH_STORE_FILE
    || path.join(dataDir, 'bandwidth-usage.json');
  const budgetBytes = Math.max(1, Math.floor(Number(
    options.budgetBytes ?? process.env.BANDWIDTH_MONTHLY_BUDGET_BYTES ?? 5_000_000_000,
  )) || 5_000_000_000);
  const thresholds = parseThresholds(options.thresholds ?? process.env.BANDWIDTH_THRESHOLDS);
  const warn1 = thresholds[0];
  const warn2 = thresholds[1] ?? thresholds[0];
  const expensivePause = thresholds[2] ?? 85;
  const mediaPause = thresholds[3] ?? thresholds[2] ?? 95;
  const overheadBytes = Math.max(0, Math.floor(Number(
    options.responseOverheadBytes ?? process.env.BANDWIDTH_RESPONSE_OVERHEAD_BYTES ?? 512,
  )) || 0);
  const saveDebounceMs = Math.max(0, Math.floor(Number(
    options.saveDebounceMs ?? process.env.BANDWIDTH_SAVE_DEBOUNCE_MS ?? 5000,
  )) || 0);
  const enforce = options.enforce ?? (
    process.env.BANDWIDTH_PROTECTION
      ? process.env.BANDWIDTH_PROTECTION === 'on'
      : process.env.RENDER === 'true'
  );
  // Per-user soft cap (MM-311): 0 = disabled. When set, a single user at
  // or over the cap is paused for expensive/media actions only — the
  // global ladder alone cannot stop one user griefing everyone else's
  // headroom. Protected routes are never affected (see guardForUser).
  const perUserSoftCapBytes = Math.max(0, Math.floor(Number(
    options.perUserSoftCapBytes ?? process.env.BANDWIDTH_PER_USER_SOFT_CAP_BYTES ?? 0,
  )) || 0);

  let state = { version: 1, months: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.months && typeof parsed.months === 'object') state = parsed;
  } catch { /* first boot: empty counters */ }

  let dirty = false;
  let saveTimer = null;

  function month(create = true) {
    const key = monthKeyOf(now());
    if (!state.months[key] && create) state.months[key] = emptyMonth();
    return { key, rec: state.months[key] || null };
  }

  function prune() {
    const keys = Object.keys(state.months).sort();
    while (keys.length > MAX_MONTHS) delete state.months[keys.shift()];
    for (const rec of Object.values(state.months)) {
      const users = Object.entries(rec.byUser || {});
      if (users.length > MAX_USERS) {
        users.sort((a, b) => b[1] - a[1]);
        rec.byUser = Object.fromEntries(users.slice(0, MAX_USERS));
      }
    }
  }

  function save() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    if (!dirty) return;
    dirty = false;
    prune();
    try {
      fs.mkdirSync(path.dirname(storeFile), { recursive: true });
      const tmp = `${storeFile}.${randomBytes(4).toString('hex')}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
      fs.renameSync(tmp, storeFile);
      persister?.sync(path.basename(storeFile), state);
    } catch { /* a failed counter write must never take the app down */ }
  }

  function scheduleSave() {
    dirty = true;
    if (saveDebounceMs <= 0) { save(); return; }
    if (!saveTimer) {
      saveTimer = setTimeout(() => { saveTimer = null; save(); }, saveDebounceMs);
      saveTimer.unref?.();
    }
  }

  // Record one egress event. `bytes` are bytes that left (or will leave)
  // this process toward the public internet. `estimated` marks events
  // whose size is a documented estimate rather than a measurement;
  // `savedBytes` records bytes a cache hit avoided (render-worker input
  // cache) without counting them as consumption.
  function record({ bytes = 0, cls = 'other', userId = null, estimated = false, savedBytes = 0, countResponse = false } = {}) {
    const n = Math.max(0, Math.floor(Number(bytes) || 0));
    const saved = Math.max(0, Math.floor(Number(savedBytes) || 0));
    if (!n && !saved) return;
    const { rec } = month();
    if (!rec) return;
    const dayKey = dayKeyOf(now());
    if (!rec.byDay[dayKey]) rec.byDay[dayKey] = { total: 0, byClass: {} };
    const day = rec.byDay[dayKey];
    if (n) {
      const c = BW_CLASSES.includes(cls) ? cls : 'other';
      rec.total += n;
      day.total += n;
      rec.byClass[c] = (rec.byClass[c] || 0) + n;
      day.byClass[c] = (day.byClass[c] || 0) + n;
      if (estimated) rec.estimated += n;
      if (userId) rec.byUser[userId] = (rec.byUser[userId] || 0) + n;
      if (countResponse) rec.responses += 1;
    }
    if (saved) rec.savedBytes += saved;
    rec.updatedAt = now().toISOString();
    scheduleSave();
  }

  function snapshot() {
    const { key, rec } = month(false);
    const total = rec?.total || 0;
    const pct = Math.min(999, (total / budgetBytes) * 100);
    const level = [warn1, warn2, expensivePause, mediaPause].filter((t) => pct >= t).length;
    return { key, rec, total, pct, level };
  }

  function status() {
    const { key, rec, total, pct, level } = snapshot();
    const topUsers = Object.entries(rec?.byUser || {})
      .sort((a, b) => b[1] - a[1]).slice(0, 10)
      .map(([userId, bytes]) => ({ userId, bytes }));
    const usersOverSoftCap = perUserSoftCapBytes > 0
      ? Object.entries(rec?.byUser || {}).filter(([, b]) => b >= perUserSoftCapBytes)
        .sort((a, b) => b[1] - a[1]).slice(0, 10).map(([userId, bytes]) => ({ userId, bytes }))
      : [];
    return {
      period: key,
      totalBytes: total,
      estimatedBytes: rec?.estimated || 0,
      savedBytes: rec?.savedBytes || 0,
      budgetBytes,
      pct: Math.round(pct * 100) / 100,
      level,
      thresholds: { warn1, warn2, expensivePause, mediaPause },
      enforcement: Boolean(enforce),
      byClass: rec?.byClass || {},
      byDay: rec?.byDay || {},
      topUsers,
      perUserSoftCap: { enabled: perUserSoftCapBytes > 0, capBytes: perUserSoftCapBytes },
      usersOverSoftCap,
      updatedAt: rec?.updatedAt || null,
    };
  }

  function userBytes(userId) {
    if (!userId) return 0;
    const { rec } = month(false);
    return rec?.byUser?.[userId] || 0;
  }

  // Record one ASR job's egress conservatively (MM-306) and return the
  // bytes counted. Marked estimated: see the header note for what is
  // still not measured (the worker does not report its attempt count).
  function recordAsrUpload({ durationSec = 0, captionMode = null, attempts = null, userId = null } = {}) {
    const bytes = estimateAsrEgressBytes({ durationSec, captionMode, attempts });
    if (bytes > 0) record({ bytes, cls: 'asr-upload', userId, estimated: true });
    return bytes;
  }

  // The protection ladder. 'protected' (homepage, auth, account, pricing,
  // SEO, metadata, founder status) is allowed at every level by design.
  function guard(action) {
    const { pct, level } = snapshot();
    let allowed = true;
    let reason = null;
    if (enforce && action === 'expensive' && pct >= expensivePause) {
      allowed = false;
      reason = `Bandwidth protection: ${pct.toFixed(1)}% of the monthly allowance is used, so expensive operations are paused to keep the site online.`;
    } else if (enforce && action === 'media' && pct >= mediaPause) {
      allowed = false;
      reason = `Bandwidth protection: ${pct.toFixed(1)}% of the monthly allowance is used, so media delivery is paused to keep the site online.`;
    }
    return { allowed, pct: Math.round(pct * 100) / 100, level, reason };
  }

  // Global ladder + per-user soft cap (MM-311). Rules:
  //  - 'protected' (homepage, auth, account, pricing, SEO, metadata,
  //    founder routes) is allowed for every user at every level, always.
  //  - The cap only ever pauses 'expensive'/'media' for the over-cap
  //    user; everyone else is governed by the global ladder alone.
  //  - Like the ladder, this is consulted BEFORE any credit hold at the
  //    call site, so a paused user is never charged for a paused action.
  //  - Enforcement off, cap disabled (default), or no userId → the
  //    global ladder result is returned unchanged.
  function guardForUser(userId, action) {
    const base = guard(action);
    if (!base.allowed) return { ...base, scope: 'global' };
    if (action !== 'expensive' && action !== 'media') return { ...base, scope: 'global' };
    if (!enforce || perUserSoftCapBytes <= 0 || !userId) return { ...base, scope: 'global' };
    const used = userBytes(userId);
    if (used >= perUserSoftCapBytes) {
      return {
        allowed: false,
        pct: base.pct,
        level: base.level,
        scope: 'user',
        userBytes: used,
        perUserSoftCapBytes,
        reason: `Bandwidth protection: this account has used ${used} bytes this period, at or over its per-user soft cap of ${perUserSoftCapBytes} bytes, so heavy operations are paused for this account to keep the site online for everyone.`,
      };
    }
    return { ...base, scope: 'global', userBytes: used, perUserSoftCapBytes };
  }

  // Count one HTTP response: exact body bytes via res.write/res.end
  // wrapping, plus the per-response overhead estimate. Attribution comes
  // from req.bwClass when a route sets it, else classifyPath(); the user
  // is resolved lazily at finish (sessions are cheap HMAC verifies).
  function instrument(req, res, resolveUserId) {
    const pathname = (() => { try { return new URL(req.url, 'http://localhost').pathname; } catch { return ''; } })();
    let counted = 0;
    let settled = false;
    const addChunk = (chunk, enc) => {
      if (!chunk || typeof chunk === 'function') return;
      counted += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk), typeof enc === 'string' ? enc : 'utf8');
    };
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);
    res.write = (chunk, enc, cb) => { addChunk(chunk, enc); return origWrite(chunk, enc, cb); };
    res.end = (chunk, enc, cb) => {
      if (typeof chunk === 'function') return origEnd(chunk);
      addChunk(chunk, enc);
      return origEnd(chunk, enc, cb);
    };
    const settle = () => {
      if (settled) return;
      settled = true;
      let userId = null;
      try { userId = resolveUserId?.(req) || null; } catch { /* attribution is best-effort */ }
      record({
        bytes: counted + overheadBytes,
        cls: req.bwClass || classifyPath(pathname),
        userId: userId || req.bwUserId || null,
        countResponse: true,
      });
    };
    res.on('finish', settle);
    res.on('close', settle);
  }

  return {
    record, recordAsrUpload, status, guard, guardForUser, userBytes, instrument,
    flush: save,
    config: { budgetBytes, thresholds: { warn1, warn2, expensivePause, mediaPause }, overheadBytes, enforce: Boolean(enforce), storeFile, perUserSoftCapBytes },
  };
}
