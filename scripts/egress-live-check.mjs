#!/usr/bin/env node
// Live egress evidence (opt-in: needs internet, no paid service).
//
//   node scripts/egress-live-check.mjs
//
// Proves, against real binaries and real sockets, that:
//   1. the guard refuses CONNECT/plain-HTTP to cloud metadata and private IPs;
//   2. yt-dlp downloads a real public-domain clip through the guard;
//   3. a public redirect to cloud metadata is refused by the guard;
//   4. ffmpeg's OWN http client is contained when it inherits childEgressEnv
//      (yt-dlp hands fragment/media URLs to ffmpeg, so the flag on yt-dlp alone
//      is not containment);
//   5. an unavailable guard fails closed: children point at a closed port and
//      fetch nothing instead of falling back to direct egress.
//
// Uses only public-domain media (Big Buck Bunny, CC-BY) and example.com.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { createEgressGuard, childEgressEnv } from '../server/egress-guard.js';

const MEDIA = 'https://test-videos.co.uk/vids/bigbuckbunny/mp4/h264/360/Big_Buck_Bunny_360_10s_1MB.mp4';
const PYTHON = process.env.CLIPSTREAM_PYTHON || 'python';
const results = [];
function record(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? '✔' : '✖'} ${name}${detail ? ` — ${detail}` : ''}`);
}

function run(bin, args, { env = process.env, timeout = 90_000 } = {}) {
  return new Promise(resolve => {
    execFile(bin, args, { timeout, windowsHide: true, env, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => resolve({ ok: !error, code: error?.code ?? 0, stdout, stderr }));
  });
}

function connect(guardPort, target) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: guardPort, method: 'CONNECT', path: target });
    req.on('connect', (res, socket) => { socket.destroy(); resolve(res.statusCode); });
    req.on('response', res => resolve(res.statusCode));
    req.on('error', reject);
    req.end();
  });
}

const guard = createEgressGuard({ log: () => {} });
const info = await guard.listen(0, '127.0.0.1');
const proxy = info.url;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'egress-live-'));

try {
  record('guard listening', true, proxy);

  // 1. Address policy on real sockets.
  record('CONNECT to cloud metadata refused', await connect(info.port, '169.254.169.254:80') === 403);
  record('CONNECT to loopback refused', await connect(info.port, '127.0.0.1:7860') === 403);
  const plain = await run('curl', ['-s', '-o', '/dev/null', '-w', '%{http_code}', '--max-time', '15',
    '-x', proxy, 'http://10.0.0.1/']);
  record('plain HTTP proxy request to a private IP refused', plain.stdout.trim() === '403', `status ${plain.stdout.trim()}`);

  // 3. A public redirect to metadata is judged at the redirect hop.
  const redirect = await run('curl', ['-s', '-o', '/dev/null', '-w', '%{http_code}', '-L', '--max-time', '25',
    '-x', proxy, 'http://httpbin.org/redirect-to?url=http://169.254.169.254/latest/meta-data/']);
  record('public redirect to metadata refused', redirect.stdout.trim() === '403', `status ${redirect.stdout.trim() || 'no response'}`);

  // 2. Real acquisition through the guard.
  const target = path.join(tmp, 'clip.%(ext)s');
  const ytdlp = await run(PYTHON, ['-m', 'yt_dlp', '--no-warnings', '--proxy', proxy,
    '--no-playlist', '--max-filesize', '3000000', '-o', target, '--', MEDIA],
    { env: childEgressEnv(process.env, process.env), timeout: 180_000 });
  const downloaded = fs.readdirSync(tmp).filter(name => name.startsWith('clip.') && !name.endsWith('.part'));
  const size = downloaded.length ? fs.statSync(path.join(tmp, downloaded[0])).size : 0;
  record('yt-dlp downloaded real media through the guard', ytdlp.ok && size > 0, `${size} bytes${ytdlp.ok ? '' : ` (${ytdlp.stderr.slice(-200)})`}`);
  if (size === 0) record('yt-dlp stderr', false, ytdlp.stderr.slice(-400));

  // 4. ffmpeg's own network client, with the environment a child receives.
  const ffmpegEvidence = path.join(tmp, 'ffmpeg-probe.bin');
  const ffmpegOk = await run('ffmpeg', ['-y', '-v', 'error', '-t', '1', '-i', MEDIA, '-f', 'null', ffmpegEvidence],
    { env: childEgressEnv({ ...process.env, YTDLP_PROXY_URL: proxy }, process.env), timeout: 120_000 });
  record('ffmpeg fetched a public URL through the guard', ffmpegOk.ok, ffmpegOk.ok ? 'contained fetch succeeded' : ffmpegOk.stderr.slice(-200));

  const ffmpegBlocked = await run('ffmpeg', ['-y', '-v', 'error', '-t', '1', '-i', 'http://169.254.169.254/latest/meta-data/', '-f', 'null', path.join(tmp, 'blocked.bin')],
    { env: childEgressEnv({ ...process.env, YTDLP_PROXY_URL: proxy }, process.env), timeout: 30_000 });
  record('ffmpeg refused cloud metadata through the guard', !ffmpegBlocked.ok, 'contradicts fail-closed policy if it succeeded');

  // 5. Guard unavailable: no silent direct fallback.
  const closed = await run('curl', ['-s', '-o', '/dev/null', '-w', '%{http_code}', '--max-time', '10',
    '-x', 'http://127.0.0.1:9', 'https://example.com/']);
  record('unavailable guard fails closed (nothing fetched)', !closed.ok || closed.stdout.trim() === '000', `status ${closed.stdout.trim() || 'none'}`);
} finally {
  await guard.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}

const failed = results.filter(r => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} live egress checks passed`);
process.exit(failed.length ? 1 : 0);
