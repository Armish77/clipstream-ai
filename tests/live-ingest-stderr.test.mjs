// Defect D3 regression: live ingest died "ffmpeg exit 187" with zero
// segments and no attributable cause. Root cause: an ambient HTTP(S)_PROXY
// in the environment was treated as Clipvoro's egress guard and NO_PROXY
// was stripped from the ffmpeg child, so even a loopback media URL was
// routed through an external proxy, which EOF'd it (ffmpeg exit 187).
// Bounded mode also suppressed ffmpeg stderr entirely, hiding the cause.
//
// These tests pin both halves of the fix:
//  1. only a Clipvoro-configured proxy (YTDLP_PROXY_URL / YTDLP_PROXY /
//     VIRACUT_EGRESS_URL / fail-closed sentinel) is the guard; an ambient
//     proxy + NO_PROXY pair is inherited unchanged;
//  2. ingest failure surfaces bounded, sanitized ffmpeg stderr in session
//     state in bounded mode too, with signed URLs redacted.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createLiveManager, sanitizeFfmpegStderr } from '../server/live.js';
import { childEgressEnv, resolveProxyUrl } from '../server/egress-guard.js';

test('ambient proxy is host config, not the egress guard', () => {
  assert.equal(resolveProxyUrl({ HTTPS_PROXY: 'http://proxy.example:3128' }), null);
  assert.equal(resolveProxyUrl({ http_proxy: 'http://proxy.example:3128' }), null);
  assert.equal(resolveProxyUrl({ YTDLP_PROXY_URL: 'http://127.0.0.1:4567' }), 'http://127.0.0.1:4567');
  assert.equal(resolveProxyUrl({ VIRACUT_EGRESS_URL: 'http://127.0.0.1:4568' }), 'http://127.0.0.1:4568');
  assert.equal(resolveProxyUrl({ VIRACUT_EGRESS_BLOCKED: '1', HTTPS_PROXY: 'http://proxy.example:3128' }),
    'http://127.0.0.1:9', 'fail-closed sentinel still wins');
});

test('childEgressEnv preserves an ambient proxy + NO_PROXY pair unchanged', () => {
  const base = {
    PATH: '/usr/bin',
    HTTPS_PROXY: 'http://proxy.example:3128', https_proxy: 'http://proxy.example:3128',
    NO_PROXY: 'localhost,127.0.0.1', no_proxy: 'localhost,127.0.0.1',
  };
  const env = childEgressEnv({ ...base }, { ...base });
  assert.equal(env.HTTPS_PROXY, 'http://proxy.example:3128');
  assert.equal(env.NO_PROXY, 'localhost,127.0.0.1', 'loopback must stay direct under an ambient proxy');
  assert.equal(env.no_proxy, 'localhost,127.0.0.1');
});

test('sanitizeFfmpegStderr keeps the error, drops banner/progress, redacts URLs', () => {
  const raw = [
    'ffmpeg version 8.1.2 Copyright (c) 2000-2026 the FFmpeg developers',
    '  built with gcc 13',
    '  configuration: --prefix=/usr --enable-gpl',
    "Input #0, mov,mp4, from 'https://cdn.example/v.mp4?token=SECRET123&sig=abc':",
    'frame=   39 fps=0.0 q=-1.0 size=N/A time=00:00:02.46',
    '[http @ 0x123] Error reading HTTP response: End of file',
    'Error opening input file https://cdn.example/v.mp4?token=SECRET123.',
    'Error opening input files: End of file',
  ].join('\n');
  const out = sanitizeFfmpegStderr(raw);
  assert.match(out, /End of file/);
  assert.doesNotMatch(out, /SECRET123|cdn\.example|ffmpeg version|frame=/);
  assert.ok(out.length <= 601);
  assert.equal(sanitizeFfmpegStderr(''), '');
  assert.ok(sanitizeFfmpegStderr('x'.repeat(5000)).length <= 601, 'output is bounded');
});

test('bounded ingest failure surfaces sanitized ffmpeg stderr; loopback bypasses ambient proxy', { timeout: 60000 }, async t => {
  // A proxy that would 403 anything routed through it: if the loopback
  // media URL were proxied (the D3 bug), stderr would show the 403/EOF
  // instead of a direct connection-refused.
  const proxy = http.createServer((req, res) => { res.writeHead(403); res.end('no'); });
  proxy.on('connect', (req, socket) => socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'));
  await new Promise(r => proxy.listen(0, '127.0.0.1', r));
  t.after(() => proxy.close());

  // A port with nothing listening: direct ingest fails fast and honestly.
  const dead = http.createServer();
  await new Promise(r => dead.listen(0, '127.0.0.1', r));
  const deadPort = dead.address().port;
  await new Promise(r => dead.close(r));

  const saved = {};
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'NO_PROXY', 'no_proxy', 'YTDLP_PROXY_URL', 'YTDLP_PROXY', 'VIRACUT_EGRESS_URL', 'VIRACUT_EGRESS_BLOCKED']) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
  process.env.HTTP_PROXY = proxyUrl; process.env.http_proxy = proxyUrl;
  process.env.HTTPS_PROXY = proxyUrl; process.env.https_proxy = proxyUrl;
  process.env.NO_PROXY = 'localhost,127.0.0.1'; process.env.no_proxy = 'localhost,127.0.0.1';
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });

  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'live-stderr-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const dirs = {
    downloadsDir: path.join(root, 'downloads'),
    exportsDir: path.join(root, 'exports'),
    dataDir: path.join(root, 'data'),
  };
  for (const d of Object.values(dirs)) await fsp.mkdir(d, { recursive: true });

  const mediaUrl = `http://127.0.0.1:${deadPort}/media.mp4?token=SECRET123`;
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
    resolveControlledFixture: async () => ({ title: 'Fixture', streamId: 'fixture', media: { urls: [mediaUrl], hasAudio: true } }),
    liveBounds: {
      seconds: 60, kbps: 1500, diskBytes: 64_000_000,
      networkBytes: () => 0n,
      validateMediaUrl: async u => u,
      reserve: () => ({}),
    },
  });

  const started = await live.start({ url: 'https://www.youtube.com/watch?v=controlled', owner: 'owner-1' });
  const deadline = Date.now() + 30000;
  let session = null;
  while (Date.now() < deadline) {
    session = live.listSessions().find(s => s.id === started.id);
    if (session && session.status !== 'recording') break;
    await new Promise(r => setTimeout(r, 250));
  }
  assert.ok(session, 'session exists');
  assert.equal(session.status, 'error');
  assert.match(session.error, /ffmpeg exit \d+/);
  assert.ok(session.ffmpegStderr, 'sanitized stderr is surfaced in bounded mode');
  assert.match(session.ffmpegStderr, /Connection refused|Failed to open|Error opening input/i,
    `stderr should name the direct-connection cause, got: ${session.ffmpegStderr}`);
  assert.doesNotMatch(session.error, /SECRET123/, 'signed URL must never leak into session state');
  assert.doesNotMatch(session.ffmpegStderr, /SECRET123/);
});
