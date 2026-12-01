// RC integration hunks (Master Mission Phases 16–18):
//  (a) bandwidth call-sites wired in server/index.js (source pins — the
//      meter functions themselves are covered by bandwidth-asr-usercap)
//  (b) EventSub mount is fully inert while TWITCH_EVENTSUB_SECRET is unset
//  (c) live-usage stores are in the persister hydration list
//  (d) MM-603 regression: context lead-in extension must not overlap picks
//  (e) MM-1606: vendored YuNet ONNX pinned by SHA-256 + size
process.env.VIRACUT_NO_LISTEN = '1';
process.env.ENABLE_SCHEDULER = '0';

import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const indexSrc = fs.readFileSync(path.join(ROOT_DIR, 'server', 'index.js'), 'utf8');

test('(a) ASR accounting call sites use the per-attempt estimator', () => {
  assert.match(indexSrc, /bandwidth\.recordAsrUpload\(\{ durationSec, captionMode \}\)/);
  assert.match(indexSrc, /noteAsrEgress\(file, language\)/);
  assert.match(indexSrc, /noteAsrEgress\(savedPath, captionLang\)/);
  assert.ok(!/recordEgress\(\{ cls: 'asr-upload'/.test(indexSrc), 'old single-upload ASR accounting is gone');
});

test('(a) per-user soft-cap guard runs at the ladder call sites, before credit holds', () => {
  assert.match(indexSrc, /bandwidth\.guardForUser\(auth\.getSessionUser\(req\)\?\.id \|\| null, 'expensive'\)/);
  assert.match(indexSrc, /bandwidth\.guardForUser\(sessUser2\?\.id \|\| null, 'expensive'\)/);
  const guardAt = indexSrc.indexOf("guardForUser(sessUser2?.id");
  const holdAt = indexSrc.indexOf('billing.reserveExport(effectiveWalletId', guardAt);
  assert.ok(guardAt > 0 && holdAt > guardAt, 'export guard precedes the credit hold');
});

test('(c) live-usage stores are hydrated from Neon on boot', () => {
  const initBlock = indexSrc.slice(indexSrc.indexOf('await persister.init(['), indexSrc.indexOf(']);', indexSrc.indexOf('await persister.init([')));
  assert.ok(initBlock.includes("'live-usage-accounts.json'"), 'live-usage-accounts.json in hydration list');
  assert.ok(initBlock.includes("'live-usage.json'"), 'live-usage.json in hydration list');
});

test('(e) YuNet ONNX checksum pin (MM-1606)', () => {
  const model = path.join(ROOT_DIR, 'server', 'models', 'face_detection_yunet_2023mar.onnx');
  const buf = fs.readFileSync(model);
  assert.equal(buf.length, 232589);
  assert.equal(createHash('sha256').update(buf).digest('hex'),
    '8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4');
  assert.ok(fs.existsSync(path.join(ROOT_DIR, 'server', 'models', 'face_detection_yunet_2023mar.LICENSE.txt')), 'MIT licence ships beside the model');
});

test('(d) MM-603 regression: lead-in extension cannot overlap the previous pick', async () => {
  const { analyzeLocalNarrativeMoments } = await import('../server/index.js');
  // Two rich clusters: A cues at 20/28/36 (window 20–38), B at 44/52/60
  // (window 44–62). Intermediate anchors cannot form a qualifying window
  // (span < 12 s), so A and B are the only picks. B's previous cue starts
  // at 36 — exactly within the 8 s lead-in — so the extension moves
  // B.start to 36, overlapping A's tail by 2.0 s (the ISS-fixture failure
  // mode) unless the re-clamp runs.
  const text = 'why did this happen but actually the secret story because finally.';
  const cues = [20, 28, 36, 44, 52, 60].map((start) => ({ start, end: start + 2, text }));
  const picks = analyzeLocalNarrativeMoments(90, cues, 2);
  assert.equal(picks.length, 2, `expected 2 picks, got ${JSON.stringify(picks.map(p => [p.start, p.end]))}`);
  assert.equal(picks[0].start, 20);
  for (let i = 1; i < picks.length; i++) {
    assert.ok(picks[i].start >= picks[i - 1].end,
      `pick ${i} starts at ${picks[i].start} before previous pick ends at ${picks[i - 1].end} (overlap)`);
  }
  assert.equal(picks[1].start, picks[0].end, 'extended start is clamped exactly at the previous pick end');
});

describe('(b) EventSub mount inertness over HTTP', () => {
  let scratch, child, port;
  before(async () => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-eventsub-'));
    fs.cpSync(path.join(ROOT_DIR, 'server'), path.join(scratch, 'server'), { recursive: true });
    fs.copyFileSync(path.join(ROOT_DIR, 'package.json'), path.join(scratch, 'package.json'));
    if (fs.existsSync(path.join(ROOT_DIR, 'node_modules'))) {
      fs.symlinkSync(path.join(ROOT_DIR, 'node_modules'), path.join(scratch, 'node_modules'), 'junction');
    }
    fs.mkdirSync(path.join(scratch, 'public', 'downloads'), { recursive: true });
    fs.mkdirSync(path.join(scratch, 'public', 'exports'), { recursive: true });
    fs.copyFileSync(path.join(ROOT_DIR, 'public', 'index.html'), path.join(scratch, 'public', 'index.html'));
    fs.mkdirSync(path.join(scratch, 'data'), { recursive: true });
    const srv = http.createServer();
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    port = srv.address().port;
    await new Promise((r) => srv.close(r));
    const env = { ...process.env, PORT: String(port), ENABLE_SCHEDULER: '0', DATABASE_URL: '', RATE_LIMIT: 'off' };
    delete env.TWITCH_EVENTSUB_SECRET;
    delete env.VIRACUT_NO_LISTEN;
    child = spawn(process.execPath, ['server/index.js'], { cwd: scratch, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let up = false;
    for (let i = 0; i < 160 && !up; i++) {
      try { const r = await fetch(`http://127.0.0.1:${port}/api/billing/config`); up = r.status === 200; await r.arrayBuffer(); }
      catch { await new Promise((r) => setTimeout(r, 500)); }
    }
    assert.ok(up, 'sandbox server booted');
  });
  after(() => { child?.kill('SIGKILL'); });

  test('POST /api/twitch/eventsub answers 404 with the secret unset (mount present, pipeline inert)', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/twitch/eventsub`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subscription: { type: 'stream.online' }, event: {} }),
    });
    assert.equal(res.status, 404);
    await res.arrayBuffer();
  });

  test('server otherwise healthy with the mount in place', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.ok(body.length > 1000, 'homepage body is real');
  });
});
