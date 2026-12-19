// ─── Interrupted HD export recovery + safe startup cleanup (D2) ─────────
// QA 515fbcf §5: kill -9 mid-export left the job poll at 404 ("Export job
// not found."), a corrupt partial MP4 (moov missing) and its .ass orphaned
// in public/exports, and no boot-time cleanup. Credits were intact because
// the hold is reserve-only (in-memory) and dies with the process.
//
// Fix, in three parts:
//  1. Receipts: every HD export job is persisted to data/export-jobs.json
//     (atomic tmp+rename, mirrored via the persister like process-jobs)
//     before rendering starts, and on every terminal transition. The guest
//     poll token is stored only as a SHA-256 hash, so a guest can still
//     poll their job after a restart without the raw token ever touching
//     disk.
//  2. Recovery: at boot, persisted jobs are restored into the poll map.
//     A job that was `running` when the server died becomes a clean
//     terminal error (code EXPORT_INTERRUPTED, retryable) — never a
//     silent 404 for a job that held credits. A job in `settling` (the
//     marker persisted immediately before the credit commit) with a
//     valid finished file recovers as `done`: the charge may already
//     have landed, so the file is delivered and never re-charged. The
//     worst case is one uncharged export if the kill landed between the
//     marker and the commit — user-fair and bounded, versus the reverse
//     (charged, no file, retry charges again).
//  3. Sweep: startup cleanup of confirmed-incomplete artifacts only.
//     Default-deny deletion — see sweepOrphanedExports for the exact
//     criteria. Valid completed exports, receipts and user media are
//     never deleted here; age-based retention (retention.js) owns those.
//
// Wallet correctness: recovery performs NO wallet writes. The reserve
// hold is in-memory only, so a restart releases it by construction; a
// retry reserves and commits exactly once through the normal path.
import fs from 'fs';
import path from 'path';
import { createHash, randomBytes, timingSafeEqual } from 'crypto';

// Receipts outlive the 30-minute in-memory poll window so a restart hours
// later still answers honestly instead of 404. Records are tiny.
export const EXPORT_JOB_TTL_MS = 24 * 60 * 60 * 1000;
// Matches retention R0: nothing younger than this is swept unless a
// recovered interrupted-job receipt confirms it incomplete (at boot no
// writer from the previous process can still be alive).
export const ORPHAN_GRACE_MS = 10 * 60 * 1000;

const JOB_ID_RE = /^[a-f0-9]{32}$/;
// Artifact names this app itself creates in the exports dir. Anything
// else in that directory is not ours to delete, ever.
const EXPORT_ID = '\\d+-[a-f0-9]{8}';
const EXPORT_MP4_RE = new RegExp(`^(?:clipvoro|podcast-preview)-(${EXPORT_ID})\\.mp4$`);
const SEG_MP4_RE = new RegExp(`^seg-(${EXPORT_ID})\\.mp4$`);
const ARTIFACT_RE = new RegExp(
  `^(?:(?:clipvoro|podcast-preview|seg)-${EXPORT_ID}\\.mp4|sub-${EXPORT_ID}\\.ass|sticker-${EXPORT_ID}\\.png)$`,
);

export function hashExportToken(token) {
  return createHash('sha256').update(String(token)).digest('hex');
}

export function verifyExportToken(tokenHash, token) {
  if (!/^[a-f0-9]{64}$/.test(String(tokenHash || ''))) return false;
  if (!/^[a-f0-9]{64}$/.test(String(token || ''))) return false;
  return timingSafeEqual(Buffer.from(hashExportToken(token)), Buffer.from(tokenHash));
}

// True only if the file is a structurally complete MP4: an ftyp first
// box and a moov box whose declared size fits inside the file. A kill
// mid-render leaves ftyp+mdat with no moov (ffmpeg writes moov last, or
// rewrites it to the front with +faststart only at the end), so this is
// the confirmed-incomplete test. Reads box headers only (seeking over
// payloads), never the whole file. Any doubt -> false is NOT used as a
// deletion trigger on its own: the sweep also requires an artifact name,
// no protection, and (grace age or an interrupted-job receipt).
export function mp4HasMoov(filePath) {
  let fd;
  try {
    const { size } = fs.statSync(filePath);
    if (size < 16) return false;
    fd = fs.openSync(filePath, 'r');
    const head = Buffer.alloc(16);
    let offset = 0;
    let sawFtyp = false;
    while (offset + 8 <= size) {
      if (fs.readSync(fd, head, 0, 16, offset) < 8) return false;
      let boxSize = head.readUInt32BE(0);
      const type = head.toString('ascii', 4, 8);
      let headerSize = 8;
      if (boxSize === 1) { // 64-bit largesize
        const large = head.readBigUInt64BE(8);
        if (large > BigInt(size)) return false;
        boxSize = Number(large);
        headerSize = 16;
      } else if (boxSize === 0) { // box extends to EOF (only valid last)
        boxSize = size - offset;
      }
      if (boxSize < headerSize || offset + boxSize > size) return false;
      if (offset === 0) {
        if (type !== 'ftyp') return false;
        sawFtyp = true;
      }
      if (type === 'moov') return sawFtyp;
      offset += boxSize;
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }
}

function sanitizeRecord(rec, now) {
  if (!rec || typeof rec !== 'object') return null;
  if (!JOB_ID_RE.test(String(rec.jobId || ''))) return null;
  const createdAt = Number(rec.createdAt) || 0;
  if (!createdAt || now - createdAt > EXPORT_JOB_TTL_MS) return null;
  const filename = typeof rec.filename === 'string' && ARTIFACT_RE.test(rec.filename)
    ? rec.filename : null;
  const sidecars = Array.isArray(rec.sidecars)
    ? rec.sidecars.filter(n => typeof n === 'string' && ARTIFACT_RE.test(n))
    : [];
  return {
    jobId: rec.jobId,
    owner: typeof rec.owner === 'string' && rec.owner ? rec.owner : null,
    tokenHash: /^[a-f0-9]{64}$/.test(String(rec.tokenHash || '')) ? rec.tokenHash : null,
    status: ['running', 'settling', 'done', 'error'].includes(rec.status) ? rec.status : 'error',
    filename,
    sidecars,
    creditHeld: rec.creditHeld === true,
    creditSettled: ['reserved', 'settling', 'committed', 'released'].includes(rec.creditSettled)
      ? rec.creditSettled : null,
    previewOnly: rec.previewOnly === true,
    createdAt,
    updatedAt: Number(rec.updatedAt) || createdAt,
    state: rec.state && typeof rec.state === 'object' ? rec.state : { status: 'error', error: 'Export job ended.' },
  };
}

// Persisted HD export job receipts. Local disk write is synchronous and
// atomic (tmp+rename, same pattern as process-jobs); the persister mirror
// is fire-and-forget so an ephemeral-disk restart can still recover.
export function createExportJobStore({ dataDir, persister = null, fileName = 'export-jobs.json' } = {}) {
  const file = path.join(dataDir, fileName);
  let records = null; // lazy: loaded on first use, after persister hydration

  function load() {
    if (records) return records;
    let saved = [];
    try { saved = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { saved = []; }
    const now = Date.now();
    records = (Array.isArray(saved) ? saved : [])
      .map(rec => sanitizeRecord(rec, now))
      .filter(Boolean);
    return records;
  }

  function persist() {
    const now = Date.now();
    records = load().filter(rec => now - rec.createdAt <= EXPORT_JOB_TTL_MS);
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(records, null, 2));
    fs.renameSync(tmp, file);
    try { persister?.sync(fileName, records); } catch { /* mirror is best-effort */ }
  }

  return {
    load: () => [...load()],
    record(rec) {
      const clean = sanitizeRecord({ ...rec, createdAt: rec.createdAt || Date.now(), updatedAt: Date.now() }, Date.now());
      if (!clean) throw new Error('Invalid export job receipt.');
      load();
      records = [...records.filter(r => r.jobId !== clean.jobId), clean];
      persist();
      return clean;
    },
    update(jobId, patch) {
      load();
      const rec = records.find(r => r.jobId === jobId);
      if (!rec) return null;
      Object.assign(rec, patch, { updatedAt: Date.now() });
      persist();
      return rec;
    },
  };
}

export const INTERRUPTED_EXPORT_STATE = Object.freeze({
  status: 'error',
  code: 'EXPORT_INTERRUPTED',
  retryable: true,
  error: 'The server restarted while this clip was exporting, so the export did not finish. No export credit was charged — please export the clip again.',
});

// Turn persisted receipts into pollable jobs after a restart.
// Returns { jobs, interruptedArtifacts, protectedNames }:
//  - jobs: records with their recovered public `state`, ready for the
//    in-memory poll map (owner/tokenHash authorization unchanged).
//  - interruptedArtifacts: artifact basenames confirmed incomplete by a
//    receipt (the partial render + its sidecars) for the sweep.
//  - protectedNames: finished export filenames the sweep must not touch.
export function recoverExportJobs(saved, { exportsDir, now = Date.now() } = {}) {
  const jobs = [];
  const interruptedArtifacts = [];
  const protectedNames = new Set();
  for (const raw of Array.isArray(saved) ? saved : []) {
    const rec = sanitizeRecord(raw, now);
    if (!rec) continue;
    if (rec.status === 'done') {
      if (rec.filename) protectedNames.add(rec.filename);
      jobs.push(rec);
      continue;
    }
    if (rec.status === 'error') {
      jobs.push(rec);
      continue;
    }
    // running | settling: the previous process died mid-export.
    const filePath = rec.filename && exportsDir ? path.join(exportsDir, rec.filename) : null;
    const fileValid = Boolean(filePath && fs.existsSync(filePath) && mp4HasMoov(filePath));
    if (rec.status === 'settling' && fileValid) {
      // Render finished and credit settlement had begun; the charge may
      // already be committed. Deliver the file, never charge again.
      rec.status = 'done';
      rec.creditSettled = 'committed';
      rec.state = {
        status: 'done', progress: 100, success: true, recovered: true,
        downloadUrl: `/exports/${rec.filename}`, filename: rec.filename,
      };
      protectedNames.add(rec.filename);
      jobs.push(rec);
      continue;
    }
    // running (credit definitively not committed — commit only happens
    // after the settling marker) or settling with no valid file. The
    // reserve hold died with the process, so no credit was charged and
    // nothing needs releasing; the retry path is a fresh export.
    rec.status = 'error';
    rec.creditSettled = 'released';
    rec.state = { ...INTERRUPTED_EXPORT_STATE };
    if (rec.filename) interruptedArtifacts.push(rec.filename);
    interruptedArtifacts.push(...rec.sidecars);
    jobs.push(rec);
  }
  return { jobs, interruptedArtifacts, protectedNames };
}

// Startup sweep of confirmed-incomplete export artifacts. Default-deny:
// a file is removed ONLY when every applicable condition holds —
//   * it is a regular file directly inside exportsDir (lstat; symlinks
//     and directories are never followed or removed, and only basenames
//     are ever joined, so traversal is impossible), AND
//   * its name matches an artifact pattern this app itself creates
//     (clipvoro-/podcast-preview-/seg-*.mp4, sub-*.ass, sticker-*.png), AND
//   * it is not in protectedNames (finished exports / queued posts), AND
//   * one of:
//       a) an interrupted-job receipt names it (confirmed incomplete), or
//       b) it is an export MP4 older than the grace window whose
//          container is invalid (missing/truncated moov, empty, or not
//          an MP4) — plus its paired .ass/sticker sidecars, or
//       c) it is a stale seg-*.mp4 temp segment older than grace
//          (temp naming; segments are never deliverables).
// Everything else is kept: valid MP4s with no surviving receipt (the
// 30-day retention policy governs them), unpaired or valid-paired .ass
// sidecars (retention R4), non-pattern user media, young files that may
// belong to a running job. When in doubt, keep.
export function sweepOrphanedExports({
  exportsDir,
  interruptedArtifacts = [],
  protectedNames = new Set(),
  now = Date.now(),
  graceMs = ORPHAN_GRACE_MS,
} = {}) {
  const removed = [];
  const kept = [];
  if (!exportsDir || !fs.existsSync(exportsDir)) return { removed, kept };
  const confirmed = new Set(
    interruptedArtifacts.filter(n => typeof n === 'string' && ARTIFACT_RE.test(n)),
  );

  const entries = [];
  for (const name of fs.readdirSync(exportsDir)) {
    const filePath = path.join(exportsDir, name);
    let stat;
    try { stat = fs.lstatSync(filePath); } catch { continue; }
    entries.push({ name, filePath, stat });
  }
  const byName = new Map(entries.map(e => [e.name, e]));
  const stale = e => now - e.stat.mtimeMs > graceMs;
  const doomed = new Map(); // name -> reason

  for (const e of entries) {
    if (!e.stat.isFile() || e.stat.isSymbolicLink()) continue;
    if (!ARTIFACT_RE.test(e.name)) continue;
    if (protectedNames.has(e.name)) continue;
    if (confirmed.has(e.name)) { doomed.set(e.name, 'interrupted-job'); continue; }
    if (!stale(e)) continue;
    if (SEG_MP4_RE.test(e.name)) { doomed.set(e.name, 'stale-temp-segment'); continue; }
    const mp4 = EXPORT_MP4_RE.exec(e.name);
    if (mp4 && !mp4HasMoov(e.filePath)) {
      doomed.set(e.name, 'invalid-container');
      // Paired sidecars of a confirmed partial go with it.
      for (const sidecar of [`sub-${mp4[1]}.ass`, `sticker-${mp4[1]}.png`]) {
        const s = byName.get(sidecar);
        if (s && s.stat.isFile() && !s.stat.isSymbolicLink() && !protectedNames.has(sidecar)) {
          doomed.set(sidecar, 'paired-sidecar-of-partial');
        }
      }
    }
  }

  for (const e of entries) {
    if (!doomed.has(e.name)) { kept.push(e.name); continue; }
    try {
      fs.rmSync(e.filePath, { force: true });
      removed.push(e.name);
    } catch {
      kept.push(e.name); // deletion failed: keep, never force
    }
  }
  return { removed, kept, reasons: Object.fromEntries(doomed) };
}
