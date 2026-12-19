// D2: interrupted HD export recovery + safe startup cleanup.
// QA 515fbcf §5: kill -9 mid-export -> job poll 404, corrupt partial MP4
// (moov missing) + .ass orphaned in public/exports, credits intact
// (reserve-only hold). These tests pin the fix: persisted job receipts,
// a clean retryable terminal state after restart, default-deny orphan
// cleanup, and wallet exactly-once (never double-charge).
// All fixtures are temp dirs; no real user media is ever touched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createHash } from 'crypto';

process.env.CREDIT_ENFORCEMENT = '1';
const {
  createExportJobStore, recoverExportJobs, sweepOrphanedExports,
  mp4HasMoov, hashExportToken, verifyExportToken, EXPORT_JOB_TTL_MS,
} = await import('../server/export-recovery.js');
const { createBillingManager } = await import('../server/billing.js');

// ── MP4 fixtures: top-level boxes only, which is all moov detection reads.
function box(type, payload = Buffer.alloc(0)) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + payload.length, 0);
  head.write(type, 4, 'ascii');
  return Buffer.concat([head, payload]);
}
const FTYP = box('ftyp', Buffer.from('isom0000isomiso2'));
const MOOV = box('moov', Buffer.alloc(64, 1));
const MDAT = box('mdat', Buffer.alloc(4096, 2));
const validMp4 = () => Buffer.concat([FTYP, MOOV, MDAT]);            // faststart
const validMp4MoovLast = () => Buffer.concat([FTYP, MDAT, MOOV]);    // non-faststart
const partialMp4 = () => Buffer.concat([FTYP, MDAT]);                // kill -9: no moov

function scratch() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clipvoro-d2-'));
  const dataDir = path.join(root, 'data');
  const exportsDir = path.join(root, 'exports');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(exportsDir, { recursive: true });
  return { root, dataDir, exportsDir };
}
const ID = '1766000000000-deadbeef';
const EXPORT_NAME = `clipvoro-${ID}.mp4`;
const ASS_NAME = `sub-${ID}.ass`;
function age(file, msAgo) {
  const t = new Date(Date.now() - msAgo);
  fs.utimesSync(file, t, t);
}
const HOUR = 3600 * 1000;

function runningRecord(over = {}) {
  return {
    jobId: 'a'.repeat(32), owner: 'user-1', tokenHash: null,
    status: 'running', filename: EXPORT_NAME, sidecars: [ASS_NAME],
    creditHeld: true, creditSettled: 'reserved', previewOnly: false,
    createdAt: Date.now() - 60 * 1000, updatedAt: Date.now() - 60 * 1000,
    state: { status: 'running', progress: 40 },
    ...over,
  };
}

// ── Container validation ────────────────────────────────────────────────
test('mp4HasMoov: faststart and moov-last are valid; partial/empty/garbage are not', () => {
  const { exportsDir } = scratch();
  const put = (name, buf) => { const p = path.join(exportsDir, name); fs.writeFileSync(p, buf); return p; };
  assert.equal(mp4HasMoov(put('a.mp4', validMp4())), true);
  assert.equal(mp4HasMoov(put('b.mp4', validMp4MoovLast())), true);
  assert.equal(mp4HasMoov(put('c.mp4', partialMp4())), false);
  assert.equal(mp4HasMoov(put('d.mp4', Buffer.alloc(0))), false);
  assert.equal(mp4HasMoov(put('e.mp4', Buffer.from('not an mp4 at all........'))), false);
  // Truncated moov header (kill during moov write) is not valid.
  assert.equal(mp4HasMoov(put('f.mp4', Buffer.concat([FTYP, MDAT, MOOV.subarray(0, 20)]))), false);
  // 64-bit largesize mdat before moov.
  const large = Buffer.alloc(16);
  large.writeUInt32BE(1, 0); large.write('mdat', 4, 'ascii');
  large.writeBigUInt64BE(BigInt(16 + 100), 8);
  assert.equal(mp4HasMoov(put('g.mp4', Buffer.concat([FTYP, large, Buffer.alloc(100), MOOV]))), true);
  assert.equal(mp4HasMoov(path.join(exportsDir, 'missing.mp4')), false);
});

// ── Job receipt store ───────────────────────────────────────────────────
test('job store persists receipts atomically and reloads them after restart; guest token stored only as hash', () => {
  const { dataDir } = scratch();
  const token = 'b'.repeat(64);
  const store = createExportJobStore({ dataDir });
  store.record(runningRecord({ owner: null, tokenHash: hashExportToken(token) }));
  const raw = fs.readFileSync(path.join(dataDir, 'export-jobs.json'), 'utf8');
  assert.ok(!raw.includes(token), 'raw guest token must never be persisted');
  assert.ok(raw.includes(createHash('sha256').update(token).digest('hex')));

  const reloaded = createExportJobStore({ dataDir }).load();
  assert.equal(reloaded.length, 1);
  assert.equal(reloaded[0].filename, EXPORT_NAME);
  assert.equal(verifyExportToken(reloaded[0].tokenHash, token), true);
  assert.equal(verifyExportToken(reloaded[0].tokenHash, 'c'.repeat(64)), false);
  assert.equal(verifyExportToken(null, token), false);
  assert.equal(verifyExportToken(reloaded[0].tokenHash, ''), false);
});

test('job store: corrupt file loads as empty (no throw), expired records are pruned', () => {
  const { dataDir } = scratch();
  fs.writeFileSync(path.join(dataDir, 'export-jobs.json'), '{torn json');
  assert.deepEqual(createExportJobStore({ dataDir }).load(), []);

  // An expired receipt as a previous boot would have left it on disk.
  fs.writeFileSync(path.join(dataDir, 'export-jobs.json'), JSON.stringify([
    runningRecord({ jobId: 'd'.repeat(32), createdAt: Date.now() - EXPORT_JOB_TTL_MS - 1000 }),
    runningRecord({ jobId: 'e'.repeat(32) }),
  ]));
  const loaded = createExportJobStore({ dataDir }).load();
  assert.deepEqual(loaded.map(r => r.jobId), ['e'.repeat(32)]);
});

test('job store update merges state transitions and survives reload', () => {
  const { dataDir } = scratch();
  const store = createExportJobStore({ dataDir });
  store.record(runningRecord());
  store.update('a'.repeat(32), { status: 'settling', creditSettled: 'settling' });
  store.update('a'.repeat(32), {
    status: 'done', creditSettled: 'committed',
    state: { status: 'done', progress: 100, downloadUrl: `/exports/${EXPORT_NAME}` },
  });
  const [rec] = createExportJobStore({ dataDir }).load();
  assert.equal(rec.status, 'done');
  assert.equal(rec.creditSettled, 'committed');
  assert.equal(rec.state.downloadUrl, `/exports/${EXPORT_NAME}`);
});

// ── Recovery state machine ──────────────────────────────────────────────
test('interrupted running job recovers to clean retryable error (never silent 404) and names its artifacts', () => {
  const { exportsDir } = scratch();
  fs.writeFileSync(path.join(exportsDir, EXPORT_NAME), partialMp4());
  fs.writeFileSync(path.join(exportsDir, ASS_NAME), '[Script Info]');
  const { jobs, interruptedArtifacts, protectedNames } = recoverExportJobs([runningRecord()], { exportsDir });
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].state.status, 'error');
  assert.equal(jobs[0].state.code, 'EXPORT_INTERRUPTED');
  assert.equal(jobs[0].state.retryable, true);
  assert.match(jobs[0].state.error, /restarted/i);
  assert.match(jobs[0].state.error, /no.*credit.*charged/i);
  assert.deepEqual(new Set(interruptedArtifacts), new Set([EXPORT_NAME, ASS_NAME]));
  assert.ok(!protectedNames.has(EXPORT_NAME));
});

test('running job whose render finished but credit never settled: still retryable error, file not delivered free', () => {
  const { exportsDir } = scratch();
  fs.writeFileSync(path.join(exportsDir, EXPORT_NAME), validMp4());
  const { jobs, interruptedArtifacts } = recoverExportJobs([runningRecord()], { exportsDir });
  assert.equal(jobs[0].state.status, 'error');
  assert.equal(jobs[0].state.code, 'EXPORT_INTERRUPTED');
  assert.ok(interruptedArtifacts.includes(EXPORT_NAME));
});

test('settling job with a valid file recovers as done (charge may have landed; deliver, never re-charge)', () => {
  const { exportsDir } = scratch();
  fs.writeFileSync(path.join(exportsDir, EXPORT_NAME), validMp4());
  const rec = runningRecord({ status: 'settling', creditSettled: 'settling' });
  const { jobs, interruptedArtifacts, protectedNames } = recoverExportJobs([rec], { exportsDir });
  assert.equal(jobs[0].state.status, 'done');
  assert.equal(jobs[0].state.downloadUrl, `/exports/${EXPORT_NAME}`);
  assert.equal(jobs[0].creditSettled, 'committed');
  assert.deepEqual(interruptedArtifacts, []);
  assert.ok(protectedNames.has(EXPORT_NAME));
});

test('done and error records restore as-is; done filename is protected', () => {
  const { exportsDir } = scratch();
  fs.writeFileSync(path.join(exportsDir, EXPORT_NAME), validMp4());
  const done = runningRecord({
    status: 'done', creditSettled: 'committed',
    state: { status: 'done', progress: 100, downloadUrl: `/exports/${EXPORT_NAME}` },
  });
  const err = runningRecord({
    jobId: 'f'.repeat(32), status: 'error', creditSettled: 'released',
    state: { status: 'error', error: 'Could not render this HD clip. No export credit was charged.' },
  });
  const { jobs, protectedNames, interruptedArtifacts } = recoverExportJobs([done, err], { exportsDir });
  assert.equal(jobs[0].state.status, 'done');
  assert.equal(jobs[1].state.status, 'error');
  assert.ok(protectedNames.has(EXPORT_NAME));
  assert.deepEqual(interruptedArtifacts, []);
});

test('recovery ignores traversal / non-pattern filenames in records', () => {
  const { root, exportsDir } = scratch();
  const outside = path.join(root, 'evil.mp4');
  fs.writeFileSync(outside, partialMp4());
  const rec = runningRecord({ filename: '../evil.mp4', sidecars: ['../../etc/passwd', ASS_NAME] });
  const { jobs, interruptedArtifacts } = recoverExportJobs([rec], { exportsDir });
  assert.equal(jobs[0].state.status, 'error');
  assert.deepEqual(interruptedArtifacts, [ASS_NAME]);
  const { removed } = sweepOrphanedExports({ exportsDir, interruptedArtifacts });
  assert.ok(fs.existsSync(outside), 'file outside exports dir must never be touched');
  assert.deepEqual(removed, []);
});

// ── Startup sweep: safety proofs ────────────────────────────────────────
test('sweep removes interrupted partial + sidecars, keeps valid completed export and its receipt files untouched', () => {
  const { exportsDir } = scratch();
  const doneName = 'clipvoro-1766000000001-cafebabe.mp4';
  const doneAss = 'sub-1766000000001-cafebabe.ass';
  fs.writeFileSync(path.join(exportsDir, EXPORT_NAME), partialMp4());
  fs.writeFileSync(path.join(exportsDir, ASS_NAME), '[Script Info]');
  fs.writeFileSync(path.join(exportsDir, `sticker-${ID}.png`), Buffer.alloc(200));
  fs.writeFileSync(path.join(exportsDir, `seg-${ID}.mp4`), partialMp4());
  fs.writeFileSync(path.join(exportsDir, doneName), validMp4());
  fs.writeFileSync(path.join(exportsDir, doneAss), '[Script Info]');
  const before = fs.readFileSync(path.join(exportsDir, doneName));

  const { removed } = sweepOrphanedExports({
    exportsDir,
    interruptedArtifacts: [EXPORT_NAME, ASS_NAME, `sticker-${ID}.png`, `seg-${ID}.mp4`],
    protectedNames: new Set([doneName]),
  });
  assert.deepEqual(new Set(removed), new Set([EXPORT_NAME, ASS_NAME, `sticker-${ID}.png`, `seg-${ID}.mp4`]));
  assert.deepEqual(fs.readFileSync(path.join(exportsDir, doneName)), before, 'valid export bytes untouched');
  assert.ok(fs.existsSync(path.join(exportsDir, doneAss)), 'sidecar of a valid export is kept');
});

test('sweep default-deny: valid unreferenced, non-pattern, young partial, symlink, and directory are all kept', () => {
  const { root, exportsDir } = scratch();
  const outside = path.join(root, 'outside.mp4');
  fs.writeFileSync(outside, validMp4());
  // Valid completed export with no surviving record (record TTL expired):
  // moov present -> keep; the 30-day retention policy governs it, not D2.
  fs.writeFileSync(path.join(exportsDir, 'clipvoro-1765000000000-1111aaaa.mp4'), validMp4());
  age(path.join(exportsDir, 'clipvoro-1765000000000-1111aaaa.mp4'), 48 * HOUR);
  // Non-pattern user media, even if corrupt and old: not ours to delete.
  fs.writeFileSync(path.join(exportsDir, 'my-video.mp4'), partialMp4());
  age(path.join(exportsDir, 'my-video.mp4'), 48 * HOUR);
  fs.writeFileSync(path.join(exportsDir, 'notes.txt'), 'keep me');
  age(path.join(exportsDir, 'notes.txt'), 48 * HOUR);
  // Young partial: may belong to a job running right now (grace).
  fs.writeFileSync(path.join(exportsDir, EXPORT_NAME), partialMp4());
  // Symlink with a pattern name pointing outside: never followed/deleted.
  // Windows without Developer Mode / elevated privilege throws EPERM for file symlinks.
  const linkPath = path.join(exportsDir, 'clipvoro-1765000000001-2222bbbb.mp4');
  let symlinkCreated = false;
  try {
    fs.symlinkSync(outside, linkPath);
    symlinkCreated = true;
  } catch (err) {
    if (!(process.platform === 'win32' && err.code === 'EPERM')) throw err;
  }
  // Directory with a pattern name.
  fs.mkdirSync(path.join(exportsDir, 'clipvoro-1765000000002-3333cccc.mp4'));

  const { removed } = sweepOrphanedExports({ exportsDir });
  assert.deepEqual(removed, []);
  assert.ok(fs.existsSync(outside));
  if (symlinkCreated) {
    assert.ok(fs.lstatSync(linkPath).isSymbolicLink());
  }
});

test('sweep removes stale unreferenced partials and their paired sidecars; stale seg temp removed', () => {
  const { exportsDir } = scratch();
  fs.writeFileSync(path.join(exportsDir, EXPORT_NAME), partialMp4());
  fs.writeFileSync(path.join(exportsDir, ASS_NAME), '[Script Info]');
  fs.writeFileSync(path.join(exportsDir, `seg-${ID}.mp4`), validMp4()); // temp segment, stale
  for (const n of [EXPORT_NAME, ASS_NAME, `seg-${ID}.mp4`]) age(path.join(exportsDir, n), 2 * HOUR);
  // Stale .ass whose export is valid: kept (retention R4 owns sidecar TTL).
  const okId = '1766000000009-9999ffff';
  fs.writeFileSync(path.join(exportsDir, `clipvoro-${okId}.mp4`), validMp4());
  fs.writeFileSync(path.join(exportsDir, `sub-${okId}.ass`), '[Script Info]');
  age(path.join(exportsDir, `sub-${okId}.ass`), 2 * HOUR);
  // Stale .ass with no export at all: kept (when in doubt, keep).
  fs.writeFileSync(path.join(exportsDir, 'sub-1766000000010-8888eeee.ass'), '[Script Info]');
  age(path.join(exportsDir, 'sub-1766000000010-8888eeee.ass'), 2 * HOUR);

  const { removed } = sweepOrphanedExports({ exportsDir });
  assert.deepEqual(new Set(removed), new Set([EXPORT_NAME, ASS_NAME, `seg-${ID}.mp4`]));
  assert.ok(fs.existsSync(path.join(exportsDir, `sub-${okId}.ass`)));
  assert.ok(fs.existsSync(path.join(exportsDir, 'sub-1766000000010-8888eeee.ass')));
});

test('sweep never deletes a protected name, even a stale partial', () => {
  const { exportsDir } = scratch();
  fs.writeFileSync(path.join(exportsDir, EXPORT_NAME), partialMp4());
  age(path.join(exportsDir, EXPORT_NAME), 2 * HOUR);
  const { removed } = sweepOrphanedExports({ exportsDir, protectedNames: new Set([EXPORT_NAME]) });
  assert.deepEqual(removed, []);
  assert.ok(fs.existsSync(path.join(exportsDir, EXPORT_NAME)));
});

// ── Wallet exactly-once across the interruption ─────────────────────────
test('wallet: reserve -> kill/restart -> recovery charges nothing; retry commits exactly once', () => {
  const { dataDir, exportsDir } = scratch();
  const billing1 = createBillingManager(dataDir);
  const before = billing1.getOrCreateWallet('vc_d2guest').credits;
  assert.ok(before >= 1);
  const hold = billing1.reserveExport('vc_d2guest', 'VOD clip export');
  assert.ok(hold, 'reserve succeeds');
  // Reserve-only: balance unchanged while held, second reserve blocked at limit is N/A here.
  assert.equal(billing1.getOrCreateWallet('vc_d2guest').credits, before);

  // Persist the running receipt, leave a partial, then "restart": brand-new
  // billing manager (in-memory holds gone) + recovery + sweep.
  const store = createExportJobStore({ dataDir });
  store.record(runningRecord({ owner: null, tokenHash: hashExportToken('b'.repeat(64)) }));
  fs.writeFileSync(path.join(exportsDir, EXPORT_NAME), partialMp4());
  fs.writeFileSync(path.join(exportsDir, ASS_NAME), '[Script Info]');

  const billing2 = createBillingManager(dataDir);
  const { jobs, interruptedArtifacts, protectedNames } =
    recoverExportJobs(createExportJobStore({ dataDir }).load(), { exportsDir });
  sweepOrphanedExports({ exportsDir, interruptedArtifacts, protectedNames });
  assert.equal(jobs[0].state.code, 'EXPORT_INTERRUPTED');
  assert.ok(!fs.existsSync(path.join(exportsDir, EXPORT_NAME)));
  // The hold died with the process: balance intact, nothing to release.
  assert.equal(billing2.getOrCreateWallet('vc_d2guest').credits, before);

  // User retries: exactly one credit total is ever spent for the clip.
  const retry = billing2.reserveExport('vc_d2guest', 'VOD clip export');
  assert.ok(retry);
  const settled = retry.commit();
  assert.equal(settled.credits, before - 1);
  assert.throws(() => retry.commit(), /already closed/);
  retry.release(); // idempotent no-op after commit
  assert.equal(billing2.getOrCreateWallet('vc_d2guest').credits, before - 1);
});

// ── Wiring (static, following existing route-audit conventions) ─────────
test('index.js wires receipt persistence, boot recovery/sweep, and hashed-token poll auth', () => {
  const src = fs.readFileSync(new URL('../server/index.js', import.meta.url), 'utf8');
  assert.match(src, /from '\.\/export-recovery\.js'/);
  assert.match(src, /recoverExportJobs\(/);
  assert.match(src, /sweepOrphanedExports\(/);
  assert.match(src, /verifyExportToken\(/);
  assert.match(src, /'export-jobs\.json'/);
});
