// Live clip duration contract: a clip requested at N seconds must be
// delivered at N seconds (tolerance ±1.5s enforcement, ±2s asserted here),
// and the status payload's per-segment loudness aggregates
// (loudnessHistory / lastLoudness) must populate on the primary
// audio-pipe path, not only on the per-segment fallback path.
//
// The corrector unit tests use a synthetic 58.4s file — the exact length
// a 30s request produced in the field (PRE-PRODUCTION-VERIFICATION §4e) —
// and prove it is cut to the requested length, a correct file is left
// alone, and a too-short file fails honestly instead of being padded.
import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createLiveManager, correctClipDuration, probeDurationSec, CLIP_DURATION_TOLERANCE_SEC } from '../server/live.js';

const execFileP = promisify(execFile);
const tmpRoots = [];
async function mkTmp(prefix) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpRoots.push(dir);
  return dir;
}
after(async () => { for (const d of tmpRoots) await fsp.rm(d, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }); });

async function makeVideo(file, seconds) {
  await execFileP('ffmpeg', ['-y', '-v', 'error',
    '-f', 'lavfi', '-i', `testsrc2=size=320x240:rate=15:duration=${seconds}`,
    '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '30',
    '-c:a', 'aac', '-b:a', '32k', '-movflags', '+faststart', file]);
}

test('corrector cuts an over-long render (58.4s) to the requested 30s', { timeout: 180000 }, async () => {
  const dir = await mkTmp('live-dur-fix-');
  const file = path.join(dir, 'clip.mp4');
  await makeVideo(file, 58.4);
  const before = await probeDurationSec(file);
  assert.ok(Math.abs(before - 58.4) < 1, `fixture should be ~58.4s, got ${before}`);
  const after = await correctClipDuration(file, 30);
  assert.ok(Math.abs(after - 30) <= CLIP_DURATION_TOLERANCE_SEC, `corrected duration ${after} within tolerance of 30`);
  const onDisk = await probeDurationSec(file);
  assert.ok(Math.abs(onDisk - 30) <= CLIP_DURATION_TOLERANCE_SEC, `file on disk ${onDisk} within tolerance of 30`);
});

test('corrector leaves an in-tolerance render untouched', { timeout: 120000 }, async () => {
  const dir = await mkTmp('live-dur-ok-');
  const file = path.join(dir, 'clip.mp4');
  await makeVideo(file, 30);
  const sizeBefore = fs.statSync(file).size;
  const result = await correctClipDuration(file, 30);
  assert.ok(Math.abs(result - 30) <= CLIP_DURATION_TOLERANCE_SEC);
  assert.equal(fs.statSync(file).size, sizeBefore, 'in-tolerance file must not be re-encoded');
});

test('corrector rejects a render that is far too short instead of padding it', { timeout: 120000 }, async () => {
  const dir = await mkTmp('live-dur-short-');
  const file = path.join(dir, 'clip.mp4');
  await makeVideo(file, 12);
  await assert.rejects(() => correctClipDuration(file, 30), /12\.0s but 30s was requested/);
});

// ------------------------------------------------------------ manager E2E
const MEDIA_SECONDS = 240;
let mediaFile;
before(async () => {
  const dir = await mkTmp('live-dur-media-');
  mediaFile = path.join(dir, 'fixture.mp4');
  await makeVideo(mediaFile, MEDIA_SECONDS);
});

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

test('manager: manual 30s clip is delivered at 30s (±2s), 1080x1920 with audio; loudness aggregates populate', { timeout: 600000 }, async t => {
  const root = await mkTmp('live-dur-mgr-');
  const dirs = {
    downloadsDir: path.join(root, 'downloads'),
    exportsDir: path.join(root, 'exports'),
    dataDir: path.join(root, 'data'),
  };
  for (const d of Object.values(dirs)) await fsp.mkdir(d, { recursive: true });
  const { server, url } = await drip(4);
  t.after(() => server.close());
  const live = createLiveManager({
    ...dirs,
    asrWorkerPath: path.join(root, 'asr_worker.py'),
    runPythonJson: async () => ({ segments: [] }),
    buildVerticalFilter: async () => ({ graph: 'scale=1080:1920:force_original_aspect_ratio=increase:flags=lanczos,crop=1080:1920', mode: 'center fallback', complex: false }),
    buildKaraokeAss: () => '',
    makeKaraokeCues: async () => [],
    driveUpload: async () => null,
    broadcast: () => {},
    judgeLiveWindow: async () => null,
    resolveControlledFixture: async () => ({ title: 'Fixture', streamId: 'fixture', media: { urls: [url], hasAudio: true } }),
  });
  const started = await live.start({ url: 'https://www.youtube.com/watch?v=controlled', owner: 'owner-1' });
  const segDir = path.join(dirs.downloadsDir, `live-${started.id}`);
  const enough = await waitFor(() => {
    const names = fs.existsSync(segDir) ? fs.readdirSync(segDir).filter(n => /^seg-\d+\.ts$/.test(n)) : [];
    return names.length >= 10 ? names : null;
  }, 300000, 1000);
  assert.ok(enough, 'at least 10 segments should be recorded');

  // Loudness aggregates must populate on the audio-pipe path.
  const loud = await waitFor(() => {
    const s = live.listSessions().find(x => x.id === started.id);
    return s && s.lastLoudness && (s.loudnessHistory || []).length >= 1 ? s : null;
  }, 60000, 1000);
  assert.ok(loud, 'lastLoudness/loudnessHistory should populate while recording via the audio pipe');
  assert.ok(Number.isFinite(loud.lastLoudness.rmsDb), 'lastLoudness.rmsDb is a number');

  const clip = await live.manualClip(started.id, 30);
  assert.equal(clip.status, 'ready', `clip should render ready (error: ${clip.error})`);
  assert.equal(clip.duration, 30);
  const out = path.join(dirs.exportsDir, clip.filename);
  const { stdout } = await execFileP('ffprobe', ['-v', 'error',
    '-show_entries', 'format=duration', '-show_entries', 'stream=codec_type,width,height',
    '-of', 'default=noprint_wrappers=1', out]);
  const dur = Number(/duration=([\d.]+)/.exec(stdout)[1]);
  assert.ok(Math.abs(dur - 30) <= 2, `delivered duration ${dur}s within ±2s of the requested 30s`);
  assert.match(stdout, /width=1080/);
  assert.match(stdout, /height=1920/);
  assert.match(stdout, /codec_type=audio/);
  await live.stop(started.id);
});
