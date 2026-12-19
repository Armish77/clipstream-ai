// Bounded live engine: quota ledger, disk/transfer caps, buffer rollover and
// stop cleanup. Uses a controlled fixture (a local media file dripped over
// HTTP at 4x realtime) so no external stream or network is involved.
import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createLiveBudget } from '../server/live-budget.js';
import { createLiveManager } from '../server/live.js';

const execFileP = promisify(execFile);
const MEDIA_SECONDS = 240;
let mediaFile;

before(async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'live-bounds-media-'));
  mediaFile = path.join(dir, 'fixture.mp4');
  await execFileP('ffmpeg', ['-y', '-v', 'error',
    '-f', 'lavfi', '-i', `testsrc2=size=320x240:rate=15:duration=${MEDIA_SECONDS}`,
    '-f', 'lavfi', '-i', `sine=frequency=440:duration=${MEDIA_SECONDS}`,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '30',
    '-c:a', 'aac', '-b:a', '32k', '-movflags', '+faststart', mediaFile]);
});

after(async () => {
  if (mediaFile) await fsp.rm(path.dirname(mediaFile), { recursive: true, force: true });
});

// Serve the fixture at `speed`x realtime so ffmpeg ingest behaves like a
// live source instead of finishing the file instantly.
function drip(speed = 4) {
  const data = fs.readFileSync(mediaFile);
  const bytesPerTick = Math.max(1024, Math.round((data.length / MEDIA_SECONDS) * speed / 10));
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': data.length });
    let offset = 0;
    const timer = setInterval(() => {
      if (offset >= data.length) { clearInterval(timer); res.end(); return; }
      const n = Math.min(data.length - offset, bytesPerTick);
      res.write(data.subarray(offset, offset + n));
      offset += n;
    }, 100);
    res.on('close', () => clearInterval(timer));
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () =>
    resolve({ server, url: `http://127.0.0.1:${server.address().port}/media.mp4` })));
}

async function waitFor(fn, timeoutMs, stepMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await new Promise(r => setTimeout(r, stepMs));
  }
}

async function makeManager(t, boundsOverrides = {}) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'live-bounds-'));
  const dirs = {
    downloadsDir: path.join(root, 'downloads'),
    exportsDir: path.join(root, 'exports'),
    dataDir: path.join(root, 'data'),
  };
  for (const d of Object.values(dirs)) await fsp.mkdir(d, { recursive: true });
  const { server: dripServer, url } = await drip(4);
  t.after(async () => {
    dripServer.close();
    await fsp.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
  });
  const budget = createLiveBudget({
    file: path.join(dirs.dataDir, 'live-usage.json'),
    period: 'test-period', maxSeconds: 1_000_000, maxBytes: 10_000_000_000,
  });
  const live = createLiveManager({
    ...dirs,
    asrWorkerPath: path.join(root, 'asr_worker.py'),
    runPythonJson: async () => ({ segments: [] }),
    buildVerticalFilter: () => '',
    buildKaraokeAss: async () => '',
    makeKaraokeCues: async () => [],
    driveUpload: async () => null,
    broadcast: () => {},
    judgeLiveWindow: async () => null,
    resolveControlledFixture: async () => ({ title: 'Fixture', streamId: 'fixture', media: { urls: [url], hasAudio: true } }),
    liveBounds: {
      seconds: 1800, kbps: 1500, diskBytes: 64_000_000,
      networkBytes: () => 0n,
      validateMediaUrl: async u => u,
      ...budget,
      ...boundsOverrides,
    },
  });
  return { live, dirs };
}

const sessionOf = (live, id) => live.listSessions().find(s => s.id === id);

// ---------------------------------------------------------------- ledger
test('ledger accumulates reservations and persists them atomically', async t => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'live-ledger-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'live-usage.json');
  const budget = createLiveBudget({ file, period: '2026-11', maxSeconds: 1000, maxBytes: 5000 });
  assert.deepEqual(budget.reserve({ seconds: 100, bytes: 400 }), { period: '2026-11', seconds: 100, bytes: 400 });
  assert.deepEqual(budget.reserve({ seconds: 50, bytes: 600 }), { period: '2026-11', seconds: 150, bytes: 1000 });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { period: '2026-11', seconds: 150, bytes: 1000 });
});

test('ledger refuses reservations beyond the remaining capacity', async t => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'live-ledger-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const budget = createLiveBudget({ file: path.join(dir, 'u.json'), period: 'p', maxSeconds: 100, maxBytes: 100 });
  budget.reserve({ seconds: 90, bytes: 90 });
  assert.throws(() => budget.reserve({ seconds: 11, bytes: 1 }), /enough capacity/);
  assert.throws(() => budget.reserve({ seconds: 1, bytes: 11 }), /enough capacity/);
});

test('ledger refuses a stored period that differs — reconciliation required', async t => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'live-ledger-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'u.json');
  fs.writeFileSync(file, JSON.stringify({ period: '2026-10', seconds: 5, bytes: 5 }));
  const budget = createLiveBudget({ file, period: '2026-11', maxSeconds: 100, maxBytes: 100 });
  assert.throws(() => budget.reserve({ seconds: 1, bytes: 1 }), /needs reconciliation/);
});

test('ledger with requireExisting refuses a missing file', async t => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'live-ledger-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const budget = createLiveBudget({
    file: path.join(dir, 'missing.json'), period: 'p', maxSeconds: 100, maxBytes: 100, requireExisting: true,
  });
  assert.throws(() => budget.reserve({ seconds: 1, bytes: 1 }), /Reconcile provider usage/);
});

test('ledger refuses invalid reservation values', async t => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'live-ledger-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const budget = createLiveBudget({ file: path.join(dir, 'u.json'), period: 'p', maxSeconds: 100, maxBytes: 100 });
  assert.throws(() => budget.reserve({ seconds: -1, bytes: 1 }), /Invalid live usage reservation/);
  assert.throws(() => budget.reserve({ seconds: 1, bytes: 0 }), /Invalid live usage reservation/);
});

// ---------------------------------------------------------------- caps
test('bounded session stops when the rolling buffer exceeds the disk cap, and cleans up', { timeout: 120000 }, async t => {
  const { live, dirs } = await makeManager(t, { diskBytes: 40_000 });
  const started = await live.start({ url: 'https://www.youtube.com/watch?v=controlled', owner: 'owner-1' });
  const ended = await waitFor(() => {
    const s = sessionOf(live, started.id);
    return s && s.status !== 'recording' ? s : null;
  }, 60000);
  assert.ok(ended, 'session should stop on the disk cap');
  assert.equal(ended.error, 'Rolling buffer disk limit reached.');
  const segDir = path.join(dirs.downloadsDir, `live-${started.id}`);
  const removed = await waitFor(() => !fs.existsSync(segDir), 15000, 500);
  assert.ok(removed, 'bounded stop should remove the segment directory');
});

test('bounded session stops when interface counters exceed the transfer cap', { timeout: 120000 }, async t => {
  // kbps 100 x 60 s x 1.25 = 937,500 byte session transfer limit.
  let wire = 0n;
  const { live } = await makeManager(t, {
    seconds: 60, kbps: 100, diskBytes: 64_000_000,
    networkBytes: () => wire,
  });
  const started = await live.start({ url: 'https://www.youtube.com/watch?v=controlled', owner: 'owner-1' });
  wire = 937_501n; // next poll sees the counter past the session limit
  const ended = await waitFor(() => {
    const s = sessionOf(live, started.id);
    return s && s.status !== 'recording' ? s : null;
  }, 60000);
  assert.ok(ended, 'session should stop on the transfer cap');
  assert.equal(ended.error, 'Recorded media byte limit reached.');
});

// ---------------------------------------------------------------- rollover
test('bounded buffer rolls over: segments older than the buffer are deleted while recording', { timeout: 180000 }, async t => {
  const { live, dirs } = await makeManager(t, { bufferMin: 1 });
  const started = await live.start({ url: 'https://www.youtube.com/watch?v=controlled', owner: 'owner-1' });
  const segDir = path.join(dirs.downloadsDir, `live-${started.id}`);
  const firstSeg = path.join(segDir, 'seg-00000.ts');
  const appeared = await waitFor(() => fs.existsSync(firstSeg), 30000, 500);
  assert.ok(appeared, 'first segment should be recorded');
  const rolled = await waitFor(() => {
    const s = sessionOf(live, started.id);
    if (!s || s.status !== 'recording') return null;
    if (fs.existsSync(firstSeg)) return null;
    const names = fs.existsSync(segDir) ? fs.readdirSync(segDir).filter(n => /^seg-\d+\.ts$/.test(n)) : [];
    return names.length >= 2 ? names : null;
  }, 120000, 2000);
  assert.ok(rolled, `oldest segment should roll out while recording continues (kept: ${rolled})`);
  await live.stop(started.id);
  const s = sessionOf(live, started.id);
  assert.equal(s.status, 'ended');
  const removed = await waitFor(() => !fs.existsSync(segDir), 15000, 500);
  assert.ok(removed, 'stop should remove the segment directory');
});

test('ledger recovers from a stale .pending file left by a crash', async t => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'live-ledger-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'u.json');
  fs.writeFileSync(file + '.pending', '{"period":"p","seconds":999');
  const budget = createLiveBudget({ file, period: 'p', maxSeconds: 100, maxBytes: 100 });
  assert.deepEqual(budget.reserve({ seconds: 10, bytes: 10 }), { period: 'p', seconds: 10, bytes: 10 });
  assert.equal(fs.existsSync(file + '.pending'), false);
});

test('corrupt ledger fails with the reconciliation error, not a raw parse error', async t => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'live-ledger-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'u.json');
  const budget = createLiveBudget({ file, period: 'p', maxSeconds: 100, maxBytes: 100 });
  fs.writeFileSync(file, 'not json at all');
  assert.throws(() => budget.reserve({ seconds: 1, bytes: 1 }), /needs reconciliation/);
  fs.writeFileSync(file, 'null');
  assert.throws(() => budget.reserve({ seconds: 1, bytes: 1 }), /needs reconciliation/);
});
