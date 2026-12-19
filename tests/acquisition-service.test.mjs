/**
 * Acquisition worker budget ledger (infra mission P3).
 *
 * Boots the REAL scripts/acquisition-service.mjs with a stub yt-dlp that
 * "downloads" a tiny ffmpeg-generated MP4, and pins the budget
 * discipline end-to-end:
 *  - healthz exposes the period ledger and the clamped cap;
 *  - a successful job settles at 2x the file size (the provider meters
 *    both directions across its boundary: platform -> worker -> caller);
 *  - when the period cap cannot cover a job's worst-case reservation,
 *    the worker refuses with 503 ACQUISITION_BUDGET_EXHAUSTED before any
 *    download, and the app-side RemoteAcquisitionProvider surfaces that
 *    as a graceful, non-retryable QUOTA_EXHAUSTED with a clear message;
 *  - an env cap above the owner-approved maximum is clamped.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { RemoteAcquisitionProvider, ERROR_CODES } from '../server/acquisition.js';

const execFileP = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'acq-test-token';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let fixturePath;
let fixtureSize;
let stubPath;

before(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acq-svc-fixture-'));
  fixturePath = path.join(dir, 'fixture.mp4');
  await execFileP('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'testsrc=duration=1:size=320x240:rate=10', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', fixturePath]);
  fixtureSize = fs.statSync(fixturePath).size;
  stubPath = path.join(dir, 'yt-dlp-stub.mjs');
  fs.writeFileSync(stubPath, `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
const out = args[args.indexOf('-o') + 1].replace('%(ext)s', 'mp4');
fs.copyFileSync(process.env.STUB_FIXTURE, out);
console.log(JSON.stringify({ title: 'Stub Video', format_id: '18', extractor: 'stub' }));
`, { mode: 0o755 });
});

function findFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

async function boot(extraEnv = {}) {
  const port = await findFreePort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acq-svc-'));
  const env = {
    ...process.env,
    PORT: String(port),
    ACQUISITION_SERVICE_TOKEN: TOKEN,
    ACQUISITION_TMP_DIR: path.join(dir, 'work'),
    ACQUISITION_LEDGER_PATH: path.join(dir, 'ledger.json'),
    ACQUISITION_PERIOD_START: '2026-12-01',
    YTDLP_PATH: stubPath,
    STUB_FIXTURE: fixturePath,
    ...extraEnv,
  };
  // Windows cannot execute a checked fixture script via its POSIX shebang.
  // Adapt only the fixture's executable dispatch in this test subprocess.
  const fixturePreload = `import child from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const run = child.execFile;
    child.execFile = (file, args, ...rest) => file === process.env.YTDLP_PATH
      ? run(process.execPath, [file, ...args], ...rest)
      : run(file, args, ...rest);
    child.execFile[Symbol.for('nodejs.util.promisify.custom')] = (file, args, options) =>
      new Promise((resolve, reject) => child.execFile(file, args, options,
        (error, stdout, stderr) => error ? reject(Object.assign(error, { stdout, stderr })) : resolve({ stdout, stderr })));
    syncBuiltinESMExports();`;
  const preload = process.platform === 'win32'
    ? ['--import', 'data:text/javascript;base64,' + Buffer.from(fixturePreload).toString('base64')]
    : [];
  const child = spawn(process.execPath, [...preload, path.join(root, 'scripts', 'acquisition-service.mjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i += 1) {
    try {
      const res = await fetch(`${base}/healthz`);
      if (res.ok) return { child, dir, base };
    } catch { /* not up yet */ }
    await sleep(150);
  }
  child.kill('SIGKILL');
  throw new Error('acquisition worker did not become healthy');
}

const children = [];
after(() => { for (const c of children) c.kill('SIGKILL'); });

test('healthz exposes the ledger; a delivered job settles at 2x the file size', async () => {
  const w = await boot();
  children.push(w.child);
  const health = await (await fetch(`${w.base}/healthz`)).json();
  assert.equal(health.caps.monthlyBytes, 15_000_000_000);
  assert.equal(health.ledger.capBytes, 15_000_000_000);
  assert.equal(health.ledger.periodStart, '2026-12-01T00:00:00.000Z');
  assert.equal(health.ledger.settledBytes, 0);

  const res = await fetch(`${w.base}/acquire`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ url: 'https://8.8.8.8/video', maxBytes: 10 * 1024 * 1024 }),
  });
  assert.equal(res.status, 200);
  const body = Buffer.from(await res.arrayBuffer());
  assert.equal(body.length, fixtureSize);

  // Settlement is committed after the response has been fully piped, so the
  // ledger can trail the client by a scheduling tick while the reservation
  // still counts against the budget. Poll to a bounded deadline, then assert
  // the exact accounting: the file crossed the provider boundary twice.
  let afterHealth = await (await fetch(`${w.base}/healthz`)).json();
  const settleDeadline = Date.now() + 5000;
  while (afterHealth.ledger.settledBytes !== 2 * fixtureSize && Date.now() < settleDeadline) {
    await sleep(50);
    afterHealth = await (await fetch(`${w.base}/healthz`)).json();
  }
  assert.equal(afterHealth.ledger.settledBytes, 2 * fixtureSize, 'download + transfer both cross the provider boundary');
  assert.equal(afterHealth.ledger.reservedBytes, 0, 'reservation fully settled');
});

test('cap exhaustion refuses before any download with a graceful 503', async () => {
  const w = await boot({ ACQUISITION_CAP_BYTES: '1000' });
  children.push(w.child);
  const res = await fetch(`${w.base}/acquire`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ url: 'https://8.8.8.8/video', maxBytes: 2000 }),
  });
  assert.equal(res.status, 503);
  const payload = await res.json();
  assert.equal(payload.code, 'ACQUISITION_BUDGET_EXHAUSTED');
  assert.match(payload.error, /monthly source-download budget/i);
  const health = await (await fetch(`${w.base}/healthz`)).json();
  assert.equal(health.ledger.settledBytes, 0);
  assert.equal(health.ledger.reservedBytes, 0);
});

test('the app-side provider maps budget exhaustion to a graceful non-retryable error', async () => {
  const w = await boot({ ACQUISITION_CAP_BYTES: '1000' });
  children.push(w.child);
  const provider = new RemoteAcquisitionProvider({ baseUrl: w.base, token: TOKEN, timeoutMs: 30_000 });
  const jobDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acq-client-'));
  await assert.rejects(
    provider.acquire({ jobId: 'job-1', sourceUrl: 'https://8.8.8.8/video', jobDir, maxFileSizeBytes: 2000 }),
    (err) => {
      assert.equal(err.code, ERROR_CODES.QUOTA_EXHAUSTED);
      assert.equal(err.retryable, false);
      assert.match(err.message, /source-download budget/i);
      return true;
    },
  );
});

test('an env cap above the approved maximum is clamped to 15 GB', async () => {
  const w = await boot({ ACQUISITION_CAP_BYTES: '999999999999' });
  children.push(w.child);
  const health = await (await fetch(`${w.base}/healthz`)).json();
  assert.equal(health.caps.monthlyBytes, 15_000_000_000);
});
