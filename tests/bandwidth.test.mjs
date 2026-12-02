/**
 * Bandwidth accounting + protection (infra mission P0c).
 *
 * Unit level: the meter's counting, persistence, bounded store, month
 * rollover and the 50/70/85/95 protection ladder.
 * HTTP level: the real server booted with a tiny 1 MB budget and
 * BANDWIDTH_PROTECTION=on — bytes counted must equal bytes served (plus
 * the documented per-response overhead), the ladder must pause expensive
 * operations at 85% and media at 95%, and protected routes (homepage,
 * health, founder status gate) must keep working at every level.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBandwidthMeter, classifyPath, parseThresholds } from '../server/bandwidth.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-meter-'));
  return { dir, storeFile: path.join(dir, 'bandwidth-usage.json') };
}

// ─── Unit: counting, persistence, bounds ─────────────────────────────────────

test('meter counts by class, day and user; estimates and savings tracked separately', () => {
  const { storeFile } = tmpStore();
  const meter = createBandwidthMeter({ storeFile, saveDebounceMs: 0, budgetBytes: 10_000, enforce: true });
  meter.record({ bytes: 1000, cls: 'preview', userId: 'u1' });
  meter.record({ bytes: 500, cls: 'download', userId: 'u1' });
  meter.record({ bytes: 250, cls: 'download', userId: 'u2' });
  meter.record({ bytes: 300, cls: 'asr-upload', estimated: true });
  meter.record({ cls: 'worker-upload', bytes: 0, savedBytes: 7000 });
  const s = meter.status();
  assert.equal(s.totalBytes, 2050);
  assert.equal(s.byClass.preview, 1000);
  assert.equal(s.byClass.download, 750);
  assert.equal(s.estimatedBytes, 300);
  assert.equal(s.savedBytes, 7000);
  assert.deepEqual(s.topUsers[0], { userId: 'u1', bytes: 1500 });
  const today = Object.values(s.byDay)[0];
  assert.equal(today.total, 2050);
  meter.flush();
  const again = createBandwidthMeter({ storeFile, saveDebounceMs: 0, budgetBytes: 10_000, enforce: true });
  assert.equal(again.status().totalBytes, 2050, 'counters survive a restart via the persisted store');
});

test('month rollover starts a fresh month and the store keeps at most two months', () => {
  const { storeFile } = tmpStore();
  let clock = new Date('2026-10-15T12:00:00Z');
  const meter = createBandwidthMeter({ storeFile, saveDebounceMs: 0, budgetBytes: 1000, now: () => clock, enforce: true });
  meter.record({ bytes: 100, cls: 'api' });
  clock = new Date('2026-11-15T12:00:00Z');
  meter.record({ bytes: 200, cls: 'api' });
  assert.equal(meter.status().period, '2026-11');
  assert.equal(meter.status().totalBytes, 200);
  clock = new Date('2026-12-15T12:00:00Z');
  meter.record({ bytes: 300, cls: 'api' });
  meter.flush();
  const persisted = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
  assert.deepEqual(Object.keys(persisted.months).sort(), ['2026-11', '2026-12']);
});

test('protection ladder: 50/70 warn, 85 pauses expensive, 95 pauses media, protected never blocked', () => {
  const { storeFile } = tmpStore();
  const meter = createBandwidthMeter({ storeFile, saveDebounceMs: 0, budgetBytes: 1000, enforce: true });
  assert.equal(meter.guard('expensive').allowed, true);
  meter.record({ bytes: 500, cls: 'api' });
  assert.equal(meter.status().level, 1);
  assert.equal(meter.guard('expensive').allowed, true);
  meter.record({ bytes: 200, cls: 'api' });
  assert.equal(meter.status().level, 2);
  assert.equal(meter.guard('expensive').allowed, true);
  meter.record({ bytes: 150, cls: 'api' }); // 85%
  assert.equal(meter.status().level, 3);
  assert.equal(meter.guard('expensive').allowed, false);
  assert.equal(meter.guard('media').allowed, true);
  assert.equal(meter.guard('protected').allowed, true);
  meter.record({ bytes: 100, cls: 'api' }); // 95%
  assert.equal(meter.status().level, 4);
  assert.equal(meter.guard('media').allowed, false);
  assert.equal(meter.guard('protected').allowed, true);
});

test('with enforcement off the ladder reports levels but never blocks', () => {
  const { storeFile } = tmpStore();
  const meter = createBandwidthMeter({ storeFile, saveDebounceMs: 0, budgetBytes: 1000, enforce: false });
  meter.record({ bytes: 990, cls: 'api' });
  assert.equal(meter.status().level, 4);
  assert.equal(meter.guard('expensive').allowed, true);
  assert.equal(meter.guard('media').allowed, true);
});

test('classifyPath and parseThresholds', () => {
  assert.equal(classifyPath('/api/live/download'), 'live-proxy');
  assert.equal(classifyPath('/api/health'), 'api');
  assert.equal(classifyPath('/demo/demo-stream.mp4'), 'demo');
  assert.equal(classifyPath('/downloads/x.mp4'), 'source');
  assert.equal(classifyPath('/exports/x.mp4'), 'download');
  assert.equal(classifyPath('/index.html'), 'static');
  assert.deepEqual(parseThresholds('70,50,95,85'), [50, 70, 85, 95]);
  assert.deepEqual(parseThresholds('junk'), [50, 70, 85, 95]);
});

test('instrument counts exact response bytes plus the configured overhead', async () => {
  const { storeFile } = tmpStore();
  const meter = createBandwidthMeter({ storeFile, saveDebounceMs: 0, budgetBytes: 1_000_000, responseOverheadBytes: 100, enforce: false });
  const payload = Buffer.alloc(4321, 7);
  const server = http.createServer((req, res) => {
    meter.instrument(req, res, () => 'u9');
    if (req.url.startsWith('/exports/')) req.bwClass = 'download';
    res.writeHead(200, { 'Content-Length': payload.length });
    res.end(payload);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const body = await (await fetch(`http://127.0.0.1:${port}/exports/x.mp4`)).arrayBuffer();
  assert.equal(body.byteLength, 4321);
  await sleep(50);
  const s = meter.status();
  assert.equal(s.byClass.download, 4321 + 100);
  assert.equal(s.topUsers[0].userId, 'u9');
  await new Promise((r) => server.close(r));
});

// ─── HTTP: the real server under a tiny budget ───────────────────────────────

describe('server integration: accounting accuracy + ladder over HTTP', () => {
  const PORT = 17931;
  const base = `http://127.0.0.1:${PORT}`;
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-http-'));
  const storeFile = path.join(storeDir, 'bandwidth-usage.json');
  const srcFile = path.join(root, 'public', 'downloads', 'bwtest-source.mp4');
  const previewFile = path.join(root, 'public', 'exports', 'preview-bwtest-1.mp4');
  const exportFile = path.join(root, 'public', 'exports', 'clipvoro-bwtest.mp4');
  let child;
  let stderr = '';

  function readStore() {
    try { return JSON.parse(fs.readFileSync(storeFile, 'utf8')); } catch { return null; }
  }
  async function waitForStore(predicate, timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const store = readStore();
      const month = store && Object.values(store.months)[0];
      if (month && predicate(month)) return month;
      await sleep(100);
    }
    throw new Error(`store did not reach the expected state; last: ${JSON.stringify(readStore())}`);
  }

  before(async () => {
    for (const file of [srcFile, previewFile, exportFile]) fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(srcFile, Buffer.alloc(700_000, 3));
    fs.writeFileSync(previewFile, Buffer.alloc(50_000, 4));
    fs.writeFileSync(exportFile, Buffer.alloc(50_000, 5));
    child = spawn(process.execPath, ['server/index.js'], {
      cwd: root,
      env: {
        ...process.env,
        PORT: String(PORT),
        ENABLE_SCHEDULER: '0',
        RATE_LIMIT: 'off',
        DATABASE_URL: '',
        VIRACUT_LIVE_MODE: 'off',
        BANDWIDTH_MONTHLY_BUDGET_BYTES: '1000000',
        BANDWIDTH_PROTECTION: 'on',
        BANDWIDTH_LARGE_FILE_BYTES: '100000',
        BANDWIDTH_STORE_FILE: storeFile,
        BANDWIDTH_SAVE_DEBOUNCE_MS: '50',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stderr.on('data', (c) => { stderr += c; });
    // Wait for the listen line on stdout instead of polling an HTTP
    // endpoint, so the boot itself adds no counted responses.
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    const deadline = Date.now() + 30000;
    while (!out.includes('Engine live')) {
      if (child.exitCode !== null) throw new Error(`server exited early: ${stderr}`);
      if (Date.now() > deadline) throw new Error(`server did not start: ${stderr}`);
      await sleep(100);
    }
  });

  after(() => {
    child?.kill('SIGKILL');
    for (const f of [srcFile, previewFile, exportFile]) { try { fs.rmSync(f, { force: true }); } catch {} }
  });

  test('bytes counted equal bytes served for full and Range media responses', async () => {
    const full = await fetch(`${base}/downloads/bwtest-source.mp4`);
    assert.equal(full.status, 200);
    assert.equal((await full.arrayBuffer()).byteLength, 700_000);
    let month = await waitForStore((m) => (m.byClass.source || 0) >= 700_512);
    assert.equal(month.byClass.source, 700_512, 'full body + 512 overhead');
    const ranged = await fetch(`${base}/downloads/bwtest-source.mp4`, { headers: { Range: 'bytes=0-999' } });
    assert.equal(ranged.status, 206);
    assert.equal((await ranged.arrayBuffer()).byteLength, 1000);
    month = await waitForStore((m) => (m.byClass.source || 0) >= 702_024);
    assert.equal(month.byClass.source, 702_024, 'range body + 512 overhead');
  });

  test('preview and download classes are attributed separately', async () => {
    const preview = await fetch(`${base}/exports/preview-bwtest-1.mp4`);
    assert.equal(preview.status, 200);
    await preview.arrayBuffer();
    const download = await fetch(`${base}/exports/clipvoro-bwtest.mp4`);
    assert.equal(download.status, 200);
    await download.arrayBuffer();
    const month = await waitForStore((m) => (m.byClass.preview || 0) >= 50_512 && (m.byClass.download || 0) >= 50_512);
    assert.equal(month.byClass.preview, 50_512);
    assert.equal(month.byClass.download, 50_512);
  });

  test('at 85%: live starts and large-source streaming pause; previews, homepage and health keep working', async () => {
    // One more download takes the month to ~85.4% of the 1 MB budget.
    const extra = await fetch(`${base}/exports/clipvoro-bwtest.mp4`);
    assert.equal(extra.status, 200);
    await extra.arrayBuffer();
    const month = await waitForStore((m) => m.total >= 850_000);
    assert.ok(month.total < 950_000, `expected the 85% band, got ${month.total}`);
    const live = await fetch(`${base}/api/live/start`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: 'https://www.twitch.tv/example' }),
    });
    assert.equal(live.status, 503);
    assert.equal((await live.json()).code, 'BANDWIDTH_PAUSED');
    const source = await fetch(`${base}/downloads/bwtest-source.mp4`);
    assert.equal(source.status, 503, 'large source file is an expensive operation at 85%');
    await source.text();
    const preview = await fetch(`${base}/exports/preview-bwtest-1.mp4`);
    assert.equal(preview.status, 200, 'bounded previews keep flowing until 95%');
    await preview.arrayBuffer();
    const home = await fetch(`${base}/`);
    assert.equal(home.status, 200);
    await home.arrayBuffer();
    const health = await fetch(`${base}/api/health`);
    assert.equal(health.status, 200);
    await health.arrayBuffer();
  });

  test('at 95%: media delivery pauses but the site and founder gate stay up', async () => {
    // The preview + homepage traffic of the previous test carried the
    // month past 95% (the ~89 KB gzipped app shell is counted too).
    const month = await waitForStore((m) => m.total >= 950_000);
    assert.ok(month.total >= 950_000);
    const preview = await fetch(`${base}/exports/preview-bwtest-1.mp4`);
    assert.equal(preview.status, 503);
    assert.match(await preview.text(), /temporarily paused to protect the service/);
    const exportAgain = await fetch(`${base}/exports/clipvoro-bwtest.mp4`);
    assert.equal(exportAgain.status, 503);
    await exportAgain.text();
    const home = await fetch(`${base}/`);
    assert.equal(home.status, 200, 'homepage is never blocked');
    await home.arrayBuffer();
    const health = await fetch(`${base}/api/health`);
    assert.equal(health.status, 200, 'API is never blocked');
    await health.arrayBuffer();
    const statusGate = await fetch(`${base}/api/admin/bandwidth`);
    assert.equal(statusGate.status, 403, 'bandwidth status is founder-only, and the gate itself answers');
    await statusGate.arrayBuffer();
  });
});
