#!/usr/bin/env node
/**
 * ViraCut cloud-hosting probe.
 *
 * One portable, dependency-free test a candidate host can run to answer the
 * only questions that matter for zero-cost hosting:
 *
 *   1. Can this host actually download an authorised YouTube URL, cookieless,
 *      from its own egress IP? (The thing that blocks Render.)
 *   2. Can its ffmpeg produce a 1080x1920 H.264/AAC clip, and how fast is one
 *      real second of output per second of CPU?
 *   3. How much memory does that encode need at peak, and how much disk is
 *      free?
 *   4. What is the egress network identity (ASN/organisation), so a failure
 *      can be attributed to the provider rather than to the code?
 *
 * It writes a single JSON report to stdout; nothing is uploaded and nothing
 * is written outside the temp directory it creates.
 *
 *   node scripts/cloud-probe.mjs
 *   node scripts/cloud-probe.mjs --url https://www.youtube.com/watch?v=jNQXAC9IVRw
 *   node scripts/cloud-probe.mjs --archive https://archive.org/download/.../x.mp4
 *
 * Exit code is 0 when the report was produced, whatever the results say:
 * a blocked YouTube download is *data*, not a crash. Use the JSON.
 */

import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);

const DEFAULTS = {
  // "Me at the zoo": 19s, 240p, public domain-adjacent test fixture that the
  // repo's own E2E suite already uses. Authorised test content.
  url: 'https://www.youtube.com/watch?v=jNQXAC9IVRw',
  ytdlp: process.env.YTDLP_PATH || 'yt-dlp',
  timeoutMs: 180_000,
};

const FORMAT_SELECTOR =
  'bv*[height<=720][vcodec^=avc1]+ba[ext=m4a]/bv*[height<=720][ext=mp4]+ba[ext=m4a]/b[ext=mp4]/bv*+ba/b';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function peakRssSampler(pid) {
  let peakKb = 0;
  const timer = setInterval(() => {
    try {
      const m = /VmHWM:\s+(\d+) kB/.exec(fs.readFileSync(`/proc/${pid}/status`, 'utf8'));
      if (m) peakKb = Math.max(peakKb, Number(m[1]));
    } catch { /* exited */ }
  }, 50);
  timer.unref?.();
  return () => { clearInterval(timer); return peakKb; };
}

async function run(cmd, args, opts = {}) {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const stop = peakRssSampler(child.pid);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d.toString(); });
    child.stderr.on('data', d => { stderr += d.toString(); });
    const killer = setTimeout(() => child.kill('SIGKILL'), opts.timeoutMs || DEFAULTS.timeoutMs);
    child.on('error', (err) => {
      clearTimeout(killer);
      stop();
      resolve({ ok: false, code: null, error: err.message, stdout, stderr, elapsedMs: Date.now() - startedAt, peakRssMb: null });
    });
    child.on('close', (code) => {
      clearTimeout(killer);
      const peakKb = stop();
      resolve({
        ok: code === 0,
        code,
        stdout,
        stderr,
        elapsedMs: Date.now() - startedAt,
        peakRssMb: peakKb ? Math.round(peakKb / 1024) : null,
      });
    });
  });
}

async function probeHost() {
  const free = await (async () => {
    try {
      const { stdout } = await execFileP('df', ['-Pk', os.tmpdir()]);
      const row = stdout.trim().split('\n').at(-1).split(/\s+/);
      return { freeMb: Math.round(Number(row[3]) / 1024), totalMb: Math.round(Number(row[1]) / 1024) };
    } catch { return null; }
  })();

  return {
    node: process.version,
    platform: `${os.platform()} ${os.release()} ${os.arch()}`,
    cpus: os.cpus().length,
    cpuModel: os.cpus()[0]?.model || null,
    totalMemMb: Math.round(os.totalmem() / 1048576),
    freeMemMb: Math.round(os.freemem() / 1048576),
    hostname: os.hostname(),
    disk: free,
    envHints: {
      // Names only: never record values (a host may inject secrets here).
      render: Boolean(process.env.RENDER),
      lowMemory: process.env.LOW_MEMORY === '1',
      proxyConfigured: Boolean(process.env.YTDLP_PROXY_URL || process.env.YTDLP_PROXY || process.env.HTTPS_PROXY),
      cookiesConfigured: Boolean(process.env.YOUTUBE_COOKIES || process.env.YOUTUBE_COOKIES_B64),
    },
  };
}

async function probeEgress() {
  const fetchJson = async (url) => {
    try {
      if (typeof fetch === 'function') {
        const r = await fetch(url, { signal: AbortSignal.timeout(15000) });
        if (!r.ok) return null;
        return await r.json();
      }
    } catch { /* fall through */ }
    return null;
  };
  const info = await fetchJson('https://ipinfo.io/json');
  return info
    ? { ip: info.ip, org: info.org, city: info.city, country: info.country, asn: String(info.org || '').split(' ')[0] }
    : { ip: null, note: 'ipinfo.io unreachable from this host' };
}

async function probeToolchain() {
  const out = {};
  for (const [name, cmd, args] of [
    ['ffmpeg', 'ffmpeg', ['-version']],
    ['ffprobe', 'ffprobe', ['-version']],
    ['ytdlp', DEFAULTS.ytdlp, ['--version']],
    ['python3', 'python3', ['--version']],
  ]) {
    const r = await run(cmd, args, { timeoutMs: 15000 });
    out[name] = r.ok ? String(r.stdout).split('\n')[0].trim() : { missing: true, error: r.error || r.stderr.split('\n')[0] };
  }
  return out;
}

/** Classification mirrors server/acquisition.js ErrorClassifier for the
 *  signals a blocked host produces, without importing the app. */
function classifyFailure(text) {
  const t = String(text || '').toLowerCase();
  if (/sign in to confirm|not a bot|confirm you.re not a bot|captcha|po token/.test(t)) return 'BOTWALL';
  if (/429|too many requests/.test(t)) return 'RATE_LIMITED';
  if (/video unavailable|private video|removed by the uploader|unsupported url/.test(t)) return 'UNAVAILABLE';
  if (/timed out|timeout/.test(t)) return 'TIMEOUT';
  if (/proxy/.test(t)) return 'PROXY_ERROR';
  return 'OTHER';
}

async function probeAcquisition(dir) {
  const startedAt = Date.now();
  const result = await run(
    DEFAULTS.ytdlp,
    ['--no-playlist', '--no-warnings', '--no-exec', '--restrict-filenames',
      '--merge-output-format', 'mp4', '-f', FORMAT_SELECTOR,
      '--print-json', '-o', path.join(dir, 'source.%(ext)s'), '--', arg('url', DEFAULTS.url)],
    { timeoutMs: 240_000 },
  );
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.endsWith('.mp4')) : [];
  const file = files[0] ? path.join(dir, files[0]) : null;
  let media = null;
  let format = null;
  if (file) {
    const { stdout } = await execFileP('ffprobe', [
      '-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file,
    ]).catch(() => ({ stdout: '{}' }));
    const p = JSON.parse(stdout || '{}');
    const v = (p.streams || []).find(s => s.codec_type === 'video');
    const a = (p.streams || []).find(s => s.codec_type === 'audio');
    media = {
      bytes: Number(p.format?.size || 0),
      durationSec: Number(p.format?.duration || 0),
      videoCodec: v?.codec_name || null,
      audioCodec: a?.codec_name || null,
      width: Number(v?.width || 0),
      height: Number(v?.height || 0),
      fps: v?.avg_frame_rate || null,
    };
  }
  for (const line of String(result.stdout).split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    try {
      const meta = JSON.parse(line);
      format = { id: meta.format_id, vcodec: meta.vcodec, acodec: meta.acodec, height: meta.height };
      break;
    } catch { /* next line */ }
  }
  return {
    ok: result.ok && Boolean(file),
    elapsedMs: result.elapsedMs,
    failureClass: result.ok ? null : classifyFailure(`${result.stderr}\n${result.error || ''}`),
    stderrTail: result.ok ? '' : String(result.stderr || '').trim().split('\n').slice(-3).join(' | '),
    format,
    media,
    bytesPerSecond: media && result.elapsedMs ? Math.round(media.bytes / (result.elapsedMs / 1000)) : null,
  };
}

async function probeEncode(dir, source) {
  // 6 seconds of a 1080x1920 CRF-23 veryfast portrait encode: the exact shape
  // of a ViraCut export, small enough for a 512 MB box.
  const out = path.join(dir, 'encode.mp4');
  const args = [
    '-y', '-i', source, '-t', '6',
    '-vf', 'scale=1080:1920:force_original_aspect_ratio=increase:flags=lanczos,crop=1080:1920,setsar=1',
    '-c:v', 'libx264', '-crf', '23', '-preset', 'veryfast', '-threads', '2',
    '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', out,
  ];
  const r = await run('ffmpeg', args, { timeoutMs: 240_000 });
  const exists = fs.existsSync(out);
  return {
    ok: r.ok && exists,
    elapsedMs: r.elapsedMs,
    realtimeFactor: r.elapsedMs ? +(6 / (r.elapsedMs / 1000)).toFixed(2) : null,
    peakRssMb: r.peakRssMb,
    bytes: exists ? fs.statSync(out).size : 0,
    stderrTail: r.ok ? '' : String(r.stderr).trim().split('\n').slice(-3).join(' | '),
  };
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viracut-probe-'));
  const report = { probedAt: new Date().toISOString(), testUrl: arg('url', DEFAULTS.url) };
  try {
    report.host = await probeHost();
    report.toolchain = await probeToolchain();
    report.egress = await probeEgress();
    report.acquisition = await probeAcquisition(dir);
    const mediaFile = fs.readdirSync(dir).find(f => f.endsWith('.mp4'));
    report.encode = mediaFile ? await probeEncode(dir, path.join(dir, mediaFile)) : { ok: false, skipped: 'no downloaded media to encode' };
    report.verdict = {
      acquisition: report.acquisition.ok ? 'WORKS' : `BLOCKED (${report.acquisition.failureClass})`,
      encode: report.encode.ok ? 'WORKS' : 'FAILED',
      usableForViraCut:
        report.acquisition.ok && report.encode.ok && report.host.totalMemMb >= 400 ? 'yes' : 'no — see acquisition/encode',
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(JSON.stringify(report, null, 2));
}

main().catch((err) => {
  console.error(JSON.stringify({ error: err.message }, null, 2));
  process.exit(1);
});
