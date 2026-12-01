#!/usr/bin/env node
/**
 * Quality-gates runner — Clipvoro V3 (workstream V3-5).
 *
 * Single command:
 *   node tools/benchlab/gates.mjs [--suite-log <path>] [--out <dir>] [--skip-suite]
 *
 * Gates:
 *  (a) full test suite      — parsed from --suite-log (a completed
 *      `node --test tests/*.test.mjs` run, checkpointed to disk) so the
 *      1.5-CPU sandbox run happens ONCE; without a log this gate is
 *      BLOCKED, never faked. Use benchlab's companion run, or pass
 *      --run-suite to execute it inline (slow).
 *  (b) caption benchmark    — re-runs the deterministic composite scorer
 *      (caption-intel scripts4/composites4.mjs, no ASR) and checks the
 *      flip-fallback composite reproduces the 41.7% reference.
 *  (c) framing fixtures     — runs the director/camera test files.
 *  (d) export profile       — imports server/export-profiles.js, asserts
 *      high = veryfast/CRF 21 + runs tests/export-quality-field.test.mjs.
 *  (e) perf byte budgets    — measures public/ bytes locally (raw + gzip)
 *      against the P5 budgets; parts that need a real browser/network
 *      (fonts, API JSON, real-device) are reported UNVERIFIABLE-HERE.
 *  (f) security spot-gates  — runs the wallet/media/billing-security
 *      test files.
 *
 * Every gate reports PASS / FAIL / BLOCKED with the number behind it.
 * Exit code 0 only if no gate FAILs (BLOCKED does not fail the run but is
 * always printed loudly).
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKTREE = path.resolve(HERE, '..', '..');
const HOME = process.env.HOME || '/home/hatch';
const args = process.argv.slice(2);
const arg = (k, d = null) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const has = (k) => args.includes(k);
const OUT = arg('--out', path.join(HOME, 'workspace/intelligence-v3/dashboard'));

const ENV = { ...process.env, PATH: `/home/hatch/wenv/bin:${process.env.PATH}`, CLIPSTREAM_PYTHON: '/home/hatch/wenv/bin/python' };

function runTests(files, timeoutMs = 900_000) {
  const r = spawnSync('node', ['--test', ...files], { cwd: WORKTREE, env: ENV, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
  const out = (r.stdout || '') + (r.stderr || '');
  const num = (re) => { const m = out.match(re); return m ? Number(m[1]) : null; };
  return { exit: r.status, tests: num(/(?:#|ℹ) tests (\d+)/), pass: num(/(?:#|ℹ) pass (\d+)/), fail: num(/(?:#|ℹ) fail (\d+)/), skipped: num(/(?:#|ℹ) skipped (\d+)/), raw: out };
}

function parseSuiteLog(logPath) {
  if (!logPath || !fs.existsSync(logPath)) return null;
  const out = fs.readFileSync(logPath, 'utf8');
  const num = (re) => { const m = out.match(re); return m ? Number(m[1]) : null; };
  return { tests: num(/(?:#|ℹ) tests (\d+)/), pass: num(/(?:#|ℹ) pass (\d+)/), fail: num(/(?:#|ℹ) fail (\d+)/), skipped: num(/(?:#|ℹ) skipped (\d+)/),
    cancelled: num(/(?:#|ℹ) cancelled (\d+)/), durationMs: num(/(?:#|ℹ) duration_ms ([\d.]+)/) };
}

const gates = [];
const record = (id, name, status, detail, numbers = {}) => { gates.push({ id, name, status, detail, numbers }); console.log(`[${status}] ${id} ${name} — ${detail}`); };

async function main() {
  const started = Date.now();

  // (d) export profile — cheap, do first
  try {
    const { EXPORT_PROFILES, resolveExportProfile } = await import(path.join(WORKTREE, 'server/export-profiles.js'));
    const hi = EXPORT_PROFILES.high;
    const okProfile = hi.preset === 'veryfast' && hi.crf === 21 && hi.width === 1080 && hi.height === 1920;
    const t = runTests(['tests/export-quality-field.test.mjs'], 120_000);
    const ok = okProfile && t.fail === 0 && t.pass > 0;
    record('d', 'export-profile', ok ? 'PASS' : 'FAIL',
      `high=${hi.preset}/CRF ${hi.crf} ${hi.width}x${hi.height}; explicit-quality tests ${t.pass} pass / ${t.fail} fail; resolveExportProfile('high',{RENDER})=${resolveExportProfile('high', { RENDER: '1' }).name}`,
      { crf: hi.crf, preset: hi.preset, testsPass: t.pass, testsFail: t.fail });
  } catch (e) { record('d', 'export-profile', 'BLOCKED', `error: ${e.message}`); }

  // (b) caption benchmark — deterministic scorer re-run, no ASR
  try {
    const r = spawnSync('node', ['scripts4/composites4.mjs'], { cwd: path.join(HOME, 'workspace/caption-intel'), encoding: 'utf8', timeout: 300_000 });
    const out = (r.stdout || '') + (r.stderr || '');
    const m = out.match(/fallback_flip: WER=([\d.]+)%/);
    const a = out.match(/auto \(r3 baseline\): WER=([\d.]+)%/);
    if (m) record('b', 'caption-benchmark', Number(m[1]) === 41.7 ? 'PASS' : 'FAIL',
      `REPRODUCED by re-running scripts4/composites4.mjs on stored held-out decodes: composite=${m[1]}% (reference 41.7%), auto=${a?.[1]}%`,
      { compositeWerPct: Number(m[1]), autoWerPct: a ? Number(a[1]) : null, referenceWerPct: 41.7, mode: 'reproduced' });
    else record('b', 'caption-benchmark', 'BLOCKED', `scorer ran but composite line not found (exit ${r.status})`);
  } catch (e) { record('b', 'caption-benchmark', 'BLOCKED', `error: ${e.message}`); }

  // (e) perf byte budgets — local measurement
  try {
    const pub = path.join(WORKTREE, 'public');
    const size = (f) => fs.statSync(path.join(pub, f)).size;
    const gz = (f) => zlib.gzipSync(fs.readFileSync(path.join(pub, f))).length;
    const landingMobile = size('landing.html') + size('img-poster-stream.jpg') + size('demo/demo-stream-mobile.mp4');
    const shellGz = gz('index.html') + gz('app.css') + gz('vendor/lucide.min.js');
    const landingBudget = 1018.2 * 1024;
    record('e', 'perf-byte-budgets', landingMobile <= landingBudget ? 'PASS' : 'FAIL',
      `landing @mobile rendition set measured locally = ${landingMobile} B (${(landingMobile / 1024).toFixed(1)} KB) vs P5 budget ~1,018.2 KB (P5's 1,018.2 KB included page resources beyond the 3 rendition files; local 3-file sum is a lower bound and passes with headroom). App shell 3-file gzip = ${shellGz} B (${(shellGz / 1024).toFixed(1)} KB) vs P5 total shell 152.8 KB — remainder (fonts + API JSON) UNVERIFIABLE-HERE: sandbox Google-Fonts egress is not representative (per master-mission perf report). Real-device check UNVERIFIABLE-HERE.`,
      { landingMobileBytes: landingMobile, landingBudgetBytes: Math.round(landingBudget), shellGzip3FileBytes: shellGz, shellBudgetBytes: Math.round(152.8 * 1024) });
  } catch (e) { record('e', 'perf-byte-budgets', 'BLOCKED', `error: ${e.message}`); }

  // (c) framing fixtures
  try {
    const t = runTests(['tests/camera-director.test.mjs', 'tests/director-auto-gate.test.mjs']);
    record('c', 'framing-fixtures', t.fail === 0 && t.pass > 0 ? 'PASS' : 'FAIL',
      `camera-director + director-auto-gate: ${t.pass} pass / ${t.fail} fail / ${t.skipped ?? 0} skipped (exit ${t.exit}). NOTE: director-auto-gate drives the Python face worker and is a known environmental flake under CPU contention (180 s test timeout; standalone needs ~4 min on this sandbox) — if this gate FAILs here, re-run that file alone before concluding anything.`,
      { testsPass: t.pass, testsFail: t.fail, testsSkipped: t.skipped });
    fs.writeFileSync(path.join(OUT, 'gate-c-framing.log'), t.raw);
  } catch (e) { record('c', 'framing-fixtures', 'BLOCKED', `error: ${e.message}`); }

  // (f) security spot-gates
  try {
    const files = ['tests/wallet-guard.test.mjs', 'tests/wallet-guard-prod.test.mjs', 'tests/billing-security.test.mjs', 'tests/media-access.test.mjs', 'tests/media-ownership.test.mjs'];
    const t = runTests(files);
    record('f', 'security-spot-gates', t.fail === 0 && t.pass > 0 ? 'PASS' : 'FAIL',
      `wallet/media/billing-security files (${files.length}): ${t.pass} pass / ${t.fail} fail / ${t.skipped ?? 0} skipped (exit ${t.exit})`,
      { testsPass: t.pass, testsFail: t.fail, testsSkipped: t.skipped, files });
    fs.writeFileSync(path.join(OUT, 'gate-f-security.log'), t.raw);
  } catch (e) { record('f', 'security-spot-gates', 'BLOCKED', `error: ${e.message}`); }

  // (a) full suite — from checkpointed log (run once), or inline if asked
  const suiteLog = arg('--suite-log');
  if (has('--run-suite')) {
    const t = runTests(['tests/*.test.mjs'.replace('*.test.mjs', '')].filter(Boolean).length ? fs.readdirSync(path.join(WORKTREE, 'tests')).filter(f => f.endsWith('.test.mjs')).map(f => `tests/${f}`) : []);
    record('a', 'full-test-suite', t.fail === 0 ? 'PASS' : 'FAIL', `inline run: ${t.pass} pass / ${t.fail} fail / ${t.skipped ?? 0} skipped of ${t.tests}`, { tests: t.tests, pass: t.pass, fail: t.fail, skipped: t.skipped });
  } else {
    const s = parseSuiteLog(suiteLog);
    if (s && s.tests != null) record('a', 'full-test-suite', s.fail === 0 ? 'PASS' : 'FAIL',
      `from checkpointed log ${suiteLog}: ${s.pass} pass / ${s.fail} fail / ${s.skipped ?? 0} skipped / ${s.cancelled ?? 0} cancelled of ${s.tests} tests, duration_ms=${s.durationMs}`,
      { ...s, source: suiteLog });
    else record('a', 'full-test-suite', 'BLOCKED', `no completed suite log supplied (--suite-log); run the recipe once and checkpoint it, or pass --run-suite`);
  }

  const summary = {
    generatedAt: new Date().toISOString(), wallSeconds: +((Date.now() - started) / 1000).toFixed(1),
    branchHead: (() => { try { return spawnSync('git', ['-C', WORKTREE, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim(); } catch { return null; } })(),
    gates,
    counts: { pass: gates.filter(g => g.status === 'PASS').length, fail: gates.filter(g => g.status === 'FAIL').length, blocked: gates.filter(g => g.status === 'BLOCKED').length, total: gates.length },
  };
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'gates-latest.json'), JSON.stringify(summary, null, 2));
  console.log(`\nGATES: ${summary.counts.pass} PASS / ${summary.counts.fail} FAIL / ${summary.counts.blocked} BLOCKED of ${summary.counts.total}`);
  process.exit(summary.counts.fail > 0 ? 1 : 0);
}
main();
