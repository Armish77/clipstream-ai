// 'auto' framing gate (infra mission P2, 2026-11-30): the Camera Director
// is the automatic default ONLY behind the eligibility gate proven on
// genuine footage in the P1 quality mission:
//   - portrait source            -> legacy path (Director NEVER engages)
//   - landscape, single subject  -> legacy path
//   - landscape, >= 2 relevant subjects at confident coverage -> Director
//   - Director failure / no faces -> legacy fallback (exercised, not coded)
// Explicit user choices ('director', 'center', 'face', …) are unaffected.
//
// The checked-in NASA footage and deterministic derivatives run the real
// Python detector. See fixtures/director/README.md for source and provenance.
process.env.VIRACUT_NO_LISTEN = '1';
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const execFileP = promisify(execFile);

// D5: face_worker.py imports cv2 at module top. Without OpenCV the
// end-to-end tests below skip with an explicit reason in an ordinary local
// run, but FAIL under production validation (CLIPVORO_PRODUCTION_VALIDATION=1,
// set by CI/docker-verify) — OpenCV is mandatory in production and must
// never be skipped silently there. Pure gate-logic tests always run.
const { openCvGate } = await import('../server/opencv-detection.js');
const cv2Gate = openCvGate();
const cv2Skip = cv2Gate.action === 'run' ? false : cv2Gate.reason;
const here = path.dirname(fileURLToPath(import.meta.url));
const fixtureDir = path.join(here, 'fixtures', 'director');
const NASA = path.join(fixtureDir, 'single.mp4');
const MALL = path.join(fixtureDir, 'portrait.mp4');
const ISS = path.join(fixtureDir, 'two-subjects.mp4');
const FACELESS = path.join(os.tmpdir(), 'cv2-gate-faceless.mp4');

let buildVerticalFilter, directorAutoEligibility;
before(async () => {
  ({ buildVerticalFilter, directorAutoEligibility } = await import('../server/index.js'));
  if (!fs.existsSync(FACELESS)) {
    await execFileP('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=320x180:d=4:r=10', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', FACELESS]);
  }
});

// --- Pure gate logic -------------------------------------------------------

test('gate: portrait source is refused even with many relevant subjects', () => {
  const g = directorAutoEligibility({ width: 1080, height: 1920, relevantCount: 3, coverage: 0.95 });
  assert.equal(g.ok, false);
  assert.match(g.reason, /landscape/);
});

test('gate: square source is refused (portrait rule is width > height)', () => {
  const g = directorAutoEligibility({ width: 1080, height: 1080, relevantCount: 2, coverage: 1 });
  assert.equal(g.ok, false);
});

test('gate: landscape single subject stays on legacy', () => {
  const g = directorAutoEligibility({ width: 1920, height: 1080, relevantCount: 1, coverage: 0.99 });
  assert.equal(g.ok, false);
  assert.match(g.reason, /two relevant/);
});

test('gate: landscape multi-subject at low coverage stays on legacy', () => {
  // The mall failure signature (background faces promoted at coverage
  // 0.40) must not take over the default even if a landscape variant of
  // it appears.
  const g = directorAutoEligibility({ width: 1920, height: 1080, relevantCount: 3, coverage: 0.40 });
  assert.equal(g.ok, false);
  assert.match(g.reason, /coverage/);
});

test('gate: landscape multi-subject at confident coverage engages', () => {
  assert.equal(directorAutoEligibility({ width: 1920, height: 1080, relevantCount: 2, coverage: 1 }).ok, true);
  // Jenks (weakest genuine win) sits at 0.66 and must still engage.
  assert.equal(directorAutoEligibility({ width: 1920, height: 1080, relevantCount: 2, coverage: 0.66 }).ok, true);
});

// --- End-to-end through buildVerticalFilter --------------------------------

test("auto: portrait vlog stays on the legacy path (mall regression cannot recur)", { skip: cv2Skip }, async () => {
  const r = await buildVerticalFilter(MALL, 0, 12, 'auto');
  assert.ok(!String(r.mode).includes('director'), `portrait must not use the director, got "${r.mode}"`);
  assert.ok(typeof r.graph === 'string' && r.graph.length > 0);
});

test('auto: landscape single-subject stays on the legacy path', { skip: cv2Skip }, async () => {
  const r = await buildVerticalFilter(NASA, 0, 12, 'auto');
  assert.ok(!String(r.mode).includes('director'), `single-subject landscape must not use the director, got "${r.mode}"`);
  assert.ok(typeof r.graph === 'string' && r.graph.length > 0);
});

test('auto: landscape two-subject footage engages the Camera Director', { skip: cv2Skip }, async () => {
  const r = await buildVerticalFilter(ISS, 0, 12, 'auto');
  assert.ok(String(r.mode).startsWith('camera director'), `expected director mode, got "${r.mode}"`);
  assert.ok(r.director && r.director.relevantIds.length >= 2, 'gate must have seen >= 2 relevant subjects');
});

test('auto: director failure (no faces ever found) falls back to legacy', { skip: cv2Skip }, async () => {
  const r = await buildVerticalFilter(FACELESS, 0, 4, 'auto');
  assert.ok(!String(r.mode).includes('director'), `faceless video must not use the director, got "${r.mode}"`);
  assert.ok(typeof r.graph === 'string' && r.graph.length > 0);
});

test('default (no style argument) is auto: landscape multi engages the Director', { skip: cv2Skip }, async () => {
  const r = await buildVerticalFilter(ISS, 0, 12);
  assert.ok(String(r.mode).startsWith('camera director'), `expected director mode, got "${r.mode}"`);
});

test("explicit choices are untouched by the gate: 'center' stays center, explicit 'director' bypasses the gate", { skip: cv2Skip }, async () => {
  const c = await buildVerticalFilter(NASA, 0, 12, 'center');
  assert.equal(c.mode, 'center lock');
  // Explicit 'director' on single-subject footage engages exactly as it
  // did before 'auto' existed — the gate guards only the automatic path.
  const d = await buildVerticalFilter(NASA, 0, 12, 'director');
  assert.ok(String(d.mode).startsWith('camera director'), `explicit director must engage, got "${d.mode}"`);
});

test('production validation: OpenCV (cv2) is mandatory', (t) => {
  if (!cv2Gate.productionValidation) {
    t.skip('not a production-validation run (CLIPVORO_PRODUCTION_VALIDATION unset); cv2 absence skips locally');
    return;
  }
  assert.equal(cv2Gate.action, 'run', cv2Gate.reason);
});
