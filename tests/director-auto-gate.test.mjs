// 'auto' framing gate (infra mission P2, 2026-11-30): the Camera Director
// is the automatic default ONLY behind the eligibility gate proven on
// genuine footage in the P1 quality mission:
//   - portrait source            -> legacy path (Director NEVER engages)
//   - landscape, single subject  -> legacy path
//   - landscape, >= 2 relevant subjects at confident coverage -> Director
//   - Director failure / no faces -> legacy fallback (exercised, not coded)
// Explicit user choices ('director', 'center', 'face', …) are unaffected.
//
// The genuine fixtures live in the P1 mission workspace
// (~/workspace/quality-mission/p1-framing); integration tests below run
// the real Python workers via buildVerticalFilter and need
// CLIPSTREAM_PYTHON set, like the rest of the suite.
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
const here = path.dirname(fileURLToPath(import.meta.url));
const P1 = path.join(here, '..', '..', 'quality-mission', 'p1-framing');
const NASA = path.join(P1, 'fixtures', 'nasa-src.mp4');              // 1280x720, single subject
const MALL = path.join(P1, 'fixtures', 'mall-src.mp4');              // 1080x1920 portrait vlog
const ISS = path.join(P1, 'fixtures-genuine', 'iss-together.mp4');   // 1920x1080, two subjects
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

test("auto: portrait vlog stays on the legacy path (mall regression cannot recur)", async () => {
  const r = await buildVerticalFilter(MALL, 0, 10, 'auto');
  assert.ok(!String(r.mode).includes('director'), `portrait must not use the director, got "${r.mode}"`);
  assert.ok(typeof r.graph === 'string' && r.graph.length > 0);
});

test('auto: landscape single-subject stays on the legacy path', async () => {
  const r = await buildVerticalFilter(NASA, 10, 12, 'auto');
  assert.ok(!String(r.mode).includes('director'), `single-subject landscape must not use the director, got "${r.mode}"`);
  assert.ok(typeof r.graph === 'string' && r.graph.length > 0);
});

test('auto: landscape two-subject footage engages the Camera Director', async () => {
  const r = await buildVerticalFilter(ISS, 0, 20, 'auto');
  assert.ok(String(r.mode).startsWith('camera director'), `expected director mode, got "${r.mode}"`);
  assert.ok(r.director && r.director.relevantIds.length >= 2, 'gate must have seen >= 2 relevant subjects');
});

test('auto: director failure (no faces ever found) falls back to legacy', async () => {
  const r = await buildVerticalFilter(FACELESS, 0, 4, 'auto');
  assert.ok(!String(r.mode).includes('director'), `faceless video must not use the director, got "${r.mode}"`);
  assert.ok(typeof r.graph === 'string' && r.graph.length > 0);
});

test('default (no style argument) is auto: landscape multi engages the Director', async () => {
  const r = await buildVerticalFilter(ISS, 0, 20);
  assert.ok(String(r.mode).startsWith('camera director'), `expected director mode, got "${r.mode}"`);
});

test("explicit choices are untouched by the gate: 'center' stays center, explicit 'director' bypasses the gate", async () => {
  const c = await buildVerticalFilter(NASA, 10, 12, 'center');
  assert.equal(c.mode, 'center lock');
  // Explicit 'director' on single-subject footage engages exactly as it
  // did before 'auto' existed — the gate guards only the automatic path.
  const d = await buildVerticalFilter(NASA, 10, 12, 'director');
  assert.ok(String(d.mode).startsWith('camera director'), `explicit director must engage, got "${d.mode}"`);
});
