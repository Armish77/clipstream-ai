// Export-profile benchmark (D4: restored — package.json `bench:export`
// pointed here while benchmark/ was absent, so the command died with
// MODULE_NOT_FOUND).
//
// Drives the REAL export pipeline (POST /api/export-high-res) on a locally
// booted, isolated server — the method used for the 515fbcf QA measurements
// (QA-REPORT-515fbcf-FINAL.md §2): LOW_MEMORY=1, guest wallet, stub
// word-timed captions (no ASR, no hosted APIs, no real keys), wall time,
// peak RSS of the server + child process tree sampled every 100 ms, and
// output size/bitrate/frames via ffprobe. Results print as a table and as
// JSON (stdout summary + optional --json file).
//
// Usage:
//   npm run bench:export                      # standard, high, low
//   node benchmark/export-profiles.mjs --profiles standard,low --duration 15
//   node benchmark/export-profiles.mjs --source /path/to/source.mp4
//   node benchmark/export-profiles.mjs --base-url http://127.0.0.1:3210 --server-pid 1234
//   node benchmark/export-profiles.mjs --smoke   # boot + /healthz only, no encode
//   node benchmark/export-profiles.mjs --help
//
// Notes / limits:
//   - Exports are single-flight server-side (HTTP 429 for parallels), so
//     profiles run sequentially, one fresh guest wallet each (1 credit each).
//   - Default source is a deterministic synthetic lavfi clip generated into
//     public/downloads/ (gitignored) and removed afterwards unless --keep.
//     Synthetic content compresses differently from real footage: use
//     --source with real footage for publishable numbers.
//   - Default framing is 'center' so the benchmark does not depend on
//     OpenCV (cv2) being installed; --framing auto measures the face-aware
//     path (which itself falls back to center when cv2 is absent).
//   - Peak RSS uses `ps` (POSIX). Where ps is unavailable the field is null
//     rather than a fabricated number.
import fs from 'node:fs';
import path from 'node:path';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const BENCH_PROFILES = Object.freeze(['standard', 'high', 'low']);
const sleep = ms => new Promise(r => setTimeout(r, ms));

export function parseArgs(argv) {
  const opts = {
    profiles: [...BENCH_PROFILES],
    duration: 30,
    start: 5,
    source: null,
    baseUrl: null,
    serverPid: null,
    port: 0, // 0 = pick a free-ish port below
    json: null,
    framing: 'center',
    captionStyle: 'hormozi',
    keep: false,
    smoke: false,
    help: false,
    timeoutMs: 600000,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`${arg} requires a value`);
      return argv[++i];
    };
    switch (arg) {
      case '--help': case '-h': opts.help = true; break;
      case '--smoke': opts.smoke = true; break;
      case '--keep': opts.keep = true; break;
      case '--profiles': case '--profile': case '--quality':
        opts.profiles = next().split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
        break;
      case '--duration': opts.duration = Number(next()); break;
      case '--start': opts.start = Number(next()); break;
      case '--source': opts.source = next(); break;
      case '--base-url': opts.baseUrl = next().replace(/\/$/, ''); break;
      case '--server-pid': opts.serverPid = Number(next()); break;
      case '--port': opts.port = Number(next()); break;
      case '--json': opts.json = next(); break;
      case '--framing': opts.framing = next(); break;
      case '--caption-style': opts.captionStyle = next(); break;
      case '--timeout-ms': opts.timeoutMs = Number(next()); break;
      default: throw new Error(`Unknown argument: ${arg} (see --help)`);
    }
  }
  for (const p of opts.profiles) {
    if (!BENCH_PROFILES.includes(p)) {
      throw new Error(`Unknown profile "${p}" (expected one of: ${BENCH_PROFILES.join(', ')})`);
    }
  }
  if (!opts.profiles.length) throw new Error('At least one profile is required');
  // The export endpoint accepts 15–60 s clips only; fail here with a clear
  // message instead of a 400 from the server mid-benchmark.
  if (!Number.isFinite(opts.duration) || opts.duration < 15 || opts.duration > 60) {
    throw new Error(`--duration must be 15–60 seconds (export endpoint limit), got ${opts.duration}`);
  }
  if (!Number.isFinite(opts.start) || opts.start < 0) throw new Error(`--start must be >= 0, got ${opts.start}`);
  return opts;
}

export const USAGE = `Clipvoro export-profile benchmark

Usage: node benchmark/export-profiles.mjs [options]

Boots an isolated local server (LOW_MEMORY=1, no hosted APIs, stub captions)
and exports one clip per profile through POST /api/export-high-res,
measuring wall time, peak process-tree RSS (100 ms sampling) and output
size/bitrate/frames (ffprobe). Prints a table + JSON summary.

Options:
  --profiles <list>     Comma list of: ${BENCH_PROFILES.join(', ')} (default: all)
  --duration <sec>      Clip duration, 15-60 (default: 30)
  --start <sec>         Clip start offset in the source (default: 5)
  --source <path>       Source video (default: generated synthetic lavfi clip)
  --framing <style>     Framing style sent to the export (default: center;
                        use "auto" for the face-aware path, needs cv2)
  --caption-style <s>   Caption style (default: hormozi)
  --base-url <url>      Use an already-running server instead of booting one
  --server-pid <pid>    PID of that server, for RSS-tree sampling
  --port <n>            Port for the booted server (default: 3217)
  --json <path>         Also write full JSON results to this file
  --keep                Keep generated source/export files
  --smoke               Boot the server, check /healthz, exit (no encode)
  --help                This text
`;

// Stub word-timed captions covering the clip window — the QA harness used
// the same approach so no ASR/hosted API is involved in an export benchmark.
export function stubCaptions(durationSec) {
  const words = 'this is a clipvoro export profile benchmark measuring encode time memory and output size'.split(' ');
  const captions = [];
  let t = 0.3;
  let i = 0;
  while (t + 0.36 <= durationSec) {
    captions.push({ start: Number(t.toFixed(2)), end: Number((t + 0.36).toFixed(2)), text: words[i % words.length] });
    t += 0.44;
    i++;
  }
  return captions;
}

// Sum RSS (KB) of rootPid + descendants via ps; null when ps is unavailable.
export function rssTreeKB(rootPid) {
  if (!rootPid) return null;
  try {
    const out = execFileSync('ps', ['-eo', 'pid,ppid,rss'], { encoding: 'utf8', timeout: 5000 });
    const rows = out.trim().split('\n').slice(1)
      .map(l => l.trim().split(/\s+/).map(Number))
      .filter(r => r.length === 3 && r.every(Number.isFinite));
    const kids = new Map();
    const rssOf = new Map();
    for (const [pid, ppid, rss] of rows) {
      rssOf.set(pid, rss);
      if (!kids.has(ppid)) kids.set(ppid, []);
      kids.get(ppid).push(pid);
    }
    let total = 0;
    const stack = [rootPid];
    const seen = new Set();
    while (stack.length) {
      const pid = stack.pop();
      if (seen.has(pid)) continue;
      seen.add(pid);
      total += rssOf.get(pid) || 0;
      for (const cpid of kids.get(pid) || []) stack.push(cpid);
    }
    return total;
  } catch {
    return null;
  }
}

function parseFrameRate(value) {
  const m = /^(\d+)\/(\d+)$/.exec(String(value || ''));
  if (!m || Number(m[2]) === 0) return null;
  return Number(m[1]) / Number(m[2]);
}

export function probeOutput(file) {
  const out = execFileSync('ffprobe',
    ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file],
    { encoding: 'utf8', timeout: 60000 });
  const j = JSON.parse(out);
  const v = j.streams.find(s => s.codec_type === 'video');
  const a = j.streams.find(s => s.codec_type === 'audio');
  return {
    sizeBytes: Number(j.format.size),
    durationSec: Number(j.format.duration),
    formatBitrateKbps: Math.round(Number(j.format.bit_rate) / 1000),
    video: v && {
      codec: v.codec_name, width: v.width, height: v.height,
      fps: parseFrameRate(v.avg_frame_rate),
      frames: v.nb_frames != null ? Number(v.nb_frames) : null,
      bitrateKbps: Math.round(Number(v.bit_rate || 0) / 1000),
      pixFmt: v.pix_fmt, profile: v.profile, level: v.level,
    },
    audio: a && {
      codec: a.codec_name, sampleRate: Number(a.sample_rate),
      channels: a.channels, bitrateKbps: Math.round(Number(a.bit_rate || 0) / 1000),
    },
  };
}

function requireTool(name) {
  try {
    execFileSync(name, ['-version'], { stdio: 'ignore', timeout: 10000 });
  } catch {
    throw new Error(`${name} not found on PATH — the export benchmark needs ffmpeg/ffprobe installed`);
  }
}

async function waitForHealth(baseUrl, child, timeoutMs = 60000) {
  const t0 = Date.now();
  let lastError = null;
  while (Date.now() - t0 < timeoutMs) {
    if (child && child.exitCode !== null) {
      throw new Error(`benchmark server exited early (code ${child.exitCode})`);
    }
    try {
      const r = await fetch(`${baseUrl}/healthz`);
      if (r.ok) return;
      lastError = new Error(`healthz HTTP ${r.status}`);
    } catch (e) { lastError = e; }
    await sleep(250);
  }
  throw new Error(`server did not answer /healthz within ${timeoutMs} ms (${lastError?.message || 'no response'})`);
}

function bootServer(port) {
  // Isolated posture mirroring the QA runs: low-memory hosted profile,
  // credit enforcement on, every hosted/secret integration blanked so the
  // benchmark can never reach a paid API or production state. VIRACUT_ENV_FILE
  // points at /dev/null so a developer .env cannot leak keys into the run.
  const env = {
    ...process.env,
    PORT: String(port),
    LOW_MEMORY: '1',
    CREDIT_ENFORCEMENT: '1',
    CLIPVORO_TRANSACTIONAL_WALLETS: '0',
    CLIPVORO_PURCHASES_ENABLED: '0',
    VIRACUT_LIVE_MODE: 'off',
    ENABLE_SCHEDULER: '0',
    VIRACUT_ENV_FILE: process.platform === 'win32' ? 'NUL' : '/dev/null',
    DATABASE_URL: '',
    GROQ_API_KEY: '',
    GEMINI_API_KEY: '',
    CLIPSTREAM_ASR_BACKEND: 'local',
  };
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
    cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', d => { log = (log + d).slice(-4000); });
  child.stderr.on('data', d => { log = (log + d).slice(-4000); });
  child.benchLog = () => log;
  return child;
}

function ensureSource(opts) {
  const downloadsDir = path.join(ROOT, 'public', 'downloads');
  fs.mkdirSync(downloadsDir, { recursive: true });
  if (opts.source) {
    const src = path.resolve(opts.source);
    if (!fs.existsSync(src)) throw new Error(`--source not found: ${src}`);
    // The export endpoint only reads sources under public/downloads/.
    if (path.dirname(src) === downloadsDir) return { file: src, generated: false };
    const staged = path.join(downloadsDir, `clipvoro-bench-source-${process.pid}${path.extname(src) || '.mp4'}`);
    fs.copyFileSync(src, staged);
    return { file: staged, generated: true };
  }
  const file = path.join(downloadsDir, `clipvoro-bench-source-${process.pid}.mp4`);
  const total = opts.start + opts.duration + 2;
  execFileSync('ffmpeg', [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', `testsrc2=size=854x480:rate=30:duration=${total}`,
    '-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000:duration=${total}`,
    '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-shortest', file,
  ], { timeout: 300000 });
  return { file, generated: true };
}

async function mintWallet(baseUrl) {
  const r = await fetch(`${baseUrl}/api/billing/guest-wallet`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  });
  const j = await r.json().catch(() => ({}));
  if (!j.walletId) throw new Error(`guest-wallet mint failed (HTTP ${r.status}): ${JSON.stringify(j).slice(0, 200)}`);
  return j.walletId;
}

async function runProfile({ baseUrl, serverPid, profile, opts, sourceRel }) {
  const walletId = await mintWallet(baseUrl);
  const payload = {
    videoUrl: sourceRel,
    startTime: opts.start,
    duration: opts.duration,
    quality: profile,
    timedCaptions: stubCaptions(opts.duration),
    captionStyle: opts.captionStyle,
    framingStyle: opts.framing,
    walletId,
  };
  const t0 = Date.now();
  let peakRssKB = null;
  const sampler = setInterval(() => {
    const rss = rssTreeKB(serverPid);
    if (rss != null && (peakRssKB == null || rss > peakRssKB)) peakRssKB = rss;
  }, 100);
  try {
    const res = await fetch(`${baseUrl}/api/export-high-res`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const body = await res.json().catch(() => ({}));
    if (res.status !== 202) {
      return { profile, ok: false, status: res.status, error: body, wallMs: Date.now() - t0, peakRssMB: peakRssKB == null ? null : peakRssKB / 1024 };
    }
    const { jobId, jobToken } = body;
    let state = {};
    for (;;) {
      await sleep(250);
      const pr = await fetch(`${baseUrl}/api/export-high-res/${jobId}`, {
        headers: jobToken ? { 'x-export-token': jobToken } : {},
      });
      state = await pr.json().catch(() => ({}));
      if (state.status === 'done' || state.status === 'error' || state.error) break;
      if (Date.now() - t0 > opts.timeoutMs) { state = { status: 'timeout' }; break; }
    }
    const result = {
      profile,
      ok: state.status === 'done',
      status: state.status,
      wallMs: Date.now() - t0,
      peakRssMB: peakRssKB == null ? null : Math.round((peakRssKB / 1024) * 10) / 10,
      downloadUrl: state.downloadUrl || null,
      error: state.error || null,
    };
    if (result.ok && state.downloadUrl) {
      const file = path.join(ROOT, 'public', state.downloadUrl.replace(/^\/+/, ''));
      result.file = file;
      result.probe = probeOutput(file);
    }
    return result;
  } finally {
    clearInterval(sampler);
  }
}

export async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) {
    console.log(USAGE);
    return 0;
  }
  requireTool('ffmpeg');
  requireTool('ffprobe');

  const port = opts.port || 3217;
  const baseUrl = opts.baseUrl || `http://127.0.0.1:${port}`;
  let child = null;
  let source = null;
  const results = [];
  try {
    if (!opts.baseUrl) {
      child = bootServer(port);
    }
    const serverPid = opts.serverPid || child?.pid || null;
    try {
      await waitForHealth(baseUrl, child);
    } catch (e) {
      if (child?.benchLog) console.error(`--- benchmark server log ---\n${child.benchLog()}`);
      throw e;
    }
    if (opts.smoke) {
      console.log(`smoke ok: server healthy at ${baseUrl} (LOW_MEMORY=1, profiles: ${opts.profiles.join(', ')})`);
      return 0;
    }

    source = ensureSource(opts);
    const sourceRel = `/downloads/${path.basename(source.file)}`;
    console.log(`benchmark: ${opts.profiles.join(', ')} | clip ${opts.start}s + ${opts.duration}s | framing=${opts.framing} | source=${sourceRel}${opts.source ? '' : ' (synthetic)'}`);
    for (const profile of opts.profiles) {
      const r = await runProfile({ baseUrl, serverPid, profile, opts, sourceRel });
      results.push(r);
      if (r.ok) {
        const v = r.probe?.video;
        console.log(
          `${profile.padEnd(9)} wall ${(r.wallMs / 1000).toFixed(1)}s | peak RSS ${r.peakRssMB == null ? 'n/a' : `${r.peakRssMB} MB`} | ` +
          `${r.probe.sizeBytes} B | ${v?.width}x${v?.height} ${v?.codec} ${v?.bitrateKbps} kbps | frames ${v?.frames ?? 'n/a'} | audio ${r.probe.audio?.bitrateKbps ?? 'n/a'} kbps`,
        );
      } else {
        console.log(`${profile.padEnd(9)} FAILED status=${r.status} wall ${(r.wallMs / 1000).toFixed(1)}s error=${JSON.stringify(r.error).slice(0, 300)}`);
      }
      if (!opts.keep && r.file) fs.rmSync(r.file, { force: true });
    }
  } finally {
    if (source?.generated && !opts.keep) fs.rmSync(source.file, { force: true });
    if (child && child.exitCode === null) {
      child.kill('SIGTERM');
      await Promise.race([new Promise(r => child.once('exit', r)), sleep(5000)]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
  }

  const summary = {
    tool: 'benchmark/export-profiles.mjs',
    generatedAt: new Date().toISOString(),
    lowMemory: true,
    clip: { startSec: opts.start, durationSec: opts.duration },
    framing: opts.framing,
    syntheticSource: !opts.source,
    results,
  };
  console.log(JSON.stringify(summary, null, 2));
  if (opts.json) {
    fs.writeFileSync(path.resolve(opts.json), JSON.stringify(summary, null, 2) + '\n');
    console.log(`wrote ${opts.json}`);
  }
  return results.every(r => r.ok) ? 0 : 1;
}

const invokedDirectly = process.argv[1]
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) {
  main().then(
    code => { process.exitCode = code; },
    err => { console.error(`bench:export failed: ${err.message}`); process.exitCode = 1; },
  );
}
