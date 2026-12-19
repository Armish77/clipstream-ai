// ─── Real Live Stream Clipping Engine ────────────────────────────────────────
// How it works (honest scope):
//  • The stream's direct media URL is resolved with yt-dlp. If yt-dlp/ffmpeg is
//    missing, or the URL is not actually live, start() fails with a clear error
//    — it never pretends to be recording. A YouTube channel or @handle link is
//    rewritten to its /live page first (PeakCut-style).
//  • ffmpeg records the stream into 10-second segments (a rolling buffer on
//    disk, per-session length: 20 minutes by default, 5–120 configurable) AND
//    pipes the audio out raw (16 kHz mono) at the same time, PeakCut-style.
//    The audio clock is the master clock: per-second loudness is computed in
//    Node from the pipe, and the pending audio is transcribed in ~7-second
//    steps, each cut at the quietest second nearby so words are not split —
//    so "what was just said" really is only seconds old. If a source gives
//    ffmpeg no audio pipe, the engine falls back to measuring and
//    transcribing each finished segment instead (the pre-pipe behaviour).
//  • A spike watcher compares the last 5 seconds of loudness against the
//    trailing ~3-minute baseline (PeakCut-style): a jump of roughly +60%
//    (scaled by sensitivity) marks a spike. On Twitch streams, anonymous
//    chat is counted per second and a chat surge marks a spike too. Chat is
//    only ever counted, never invented.
//  • Spikes, a periodic check every 3 minutes, and someone in the stream
//    saying "clip it" all send the surrounding transcript window to the AI
//    judge (deps.judgeLiveWindow: Gemini when a key is set, the local scorer
//    otherwise). A clip is made when the words judge finds a moment AND the
//    room reacted (the window overlaps a spike, or its loudness sits clearly
//    above baseline) — two judges, like PeakCut. In "either" judge mode a
//    words score of 90+ clips on its own. A must-clip setting can force the
//    best moment when nothing has clipped for a while, and the creator's own
//    trigger phrases (default "clip it, clip that") clip instantly with no
//    AI check at all. Every decision is recorded as a verdict the UI shows.
//  • Clips are assembled from the buffer and exported through the same
//    vertical reframing + karaoke-caption path as VOD exports. If a window
//    has no speech, the clip fails honestly — no fake captions are burned in.
//  • Segment-boundary drift fix: stream-copy segments are cut on keyframes,
//    so a segment is really its nominal length ± a keyframe interval, and the
//    error compounds over hours. Every segment's true duration is measured
//    once (ffprobe) and kept as a time map; transcript times, loudness
//    positions and clip trims are all computed from real segment starts,
//    not from index × the nominal length.
//  • Restart recovery (PeakCut-style): if the server restarts mid-recording,
//    clips that died mid-render are re-rendered from the surviving buffer,
//    and a session whose stream is still live (same stream id) resumes
//    recording into the same session, continuing the segment numbering.

import fs from 'fs';
import path from 'path';
import tls from 'tls';
import { fileURLToPath } from 'url';
import { execFile, execSync, spawn } from 'child_process';
import os from 'os';
import { wrapTwitchPlaylistUrl } from './adskip.js';
// Live resolution and ingest are downstream egress paths too: yt-dlp here used
// to run with `--proxy ''` while the guard was wired only into the acquisition
// service, and the ffmpeg/ffprobe children fetched resolved stream URLs with no
// address policy at all. Both now share the guard.
import { childEgressEnv, fetchGuarded, resolveProxyUrl } from './egress-guard.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_DATA_DIR = path.resolve(__dirname, '../data');
import { createHash } from 'crypto';

const SEGMENT_SECONDS = 10;
const DEFAULT_BUFFER_MIN = 20; // PeakCut buffer_min default (theirs: 5–120)
const AUDIO_SR = 16000;        // the raw audio pipe: 16 kHz mono s16le
const AUDIO_STEP_SECONDS = 7;  // transcribe the pending audio about every 7 s (PeakCut-style)
const AUDIO_MAX_STEP_SECONDS = 30; // a step never takes more than this; it grows only when ASR lags
const HOOK_WORDS = /\b(why|how|what if|wait|imagine|suddenly|actually|finally|secret|mistake|never|always|kyun|kaise|socho|lekin|phir|sach|bhai)\b/gi;
const CLIP_WORDS = /\bclip(\s+(it|that|this))?\b/i;
const AI_CHECK_EVERY_SECONDS = 180; // PeakCut ai_every_min = 3
const AI_WINDOW_SECONDS = 240;
const SPIKE_GAP_SECONDS = 45;
const CLIP_GAP_SECONDS = 60;
// Chat arrives on the live edge while the recorded buffer trails it by about
// one segment plus processing, so chat spikes are mapped back by this much.
const CHAT_LAG_SECONDS = 40;

function clamp(n, lo, hi, fallback) {
  const v = Number(n);
  return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback;
}

// Bounded, sanitized tail of an ffmpeg child's stderr, safe to surface in
// session state/logs in BOTH modes. Ingest stderr used to be suppressed in
// bounded mode (it can contain the signed media URL), which made failures
// unattributable — "ffmpeg exit 187" with zero segments and no cause
// (defect D3). URLs are redacted wholesale (host, path and query can all
// carry tokens), banner/progress noise is dropped, and the result is
// capped, so what remains is the actual error lines.
export function sanitizeFfmpegStderr(text, maxChars = 600) {
  const lines = String(text || '')
    .split(/\r?\n|\r/)
    .map(line => line.trim())
    .filter(line => line
      && !/^frame=\s*\d+/.test(line)
      && !/^ffmpeg version /.test(line)
      && !/Opening '[^']*' for writing/.test(line)
      && !/^\[out#/.test(line)
      && !/^\s*(built with|configuration:|lib(av|sw|postproc))/.test(line));
  const cleaned = lines.slice(-6).join(' ')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"]+/gi, '<url-redacted>')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > maxChars ? `…${cleaned.slice(-maxChars)}` : cleaned;
}

function execFileP(bin, args, timeout = 120000, maxBuffer = 32 * 1024 * 1024, signal, env = null) {
  return new Promise((resolve, reject) => execFile(bin, args, { timeout, maxBuffer, windowsHide: true, signal, ...(env ? { env } : {}) },
    (err, stdout, stderr) => err ? reject(new Error((stderr || err.message || '').slice(-1600))) : resolve({ stdout, stderr })));
}

let pythonBinCache = null;
let _nvencChecked = null;
function canUseNvenc() {
  if (_nvencChecked !== null) return _nvencChecked;
  try {
    execSync('ffmpeg -f lavfi -i testsrc=duration=1:size=320x240:rate=1 -c:v h264_nvenc -f null -', { timeout: 3000, stdio: 'pipe' });
    _nvencChecked = true;
  } catch {
    _nvencChecked = false;
  }
  return _nvencChecked;
}

function getH264EncoderArgs(bitrate = '12000k') {
  if (canUseNvenc()) {
    return ['-c:v', 'h264_nvenc', '-preset', 'p6', '-tune', 'hq', '-b:v', bitrate, '-maxrate', '16000k', '-bufsize', '24000k', '-pix_fmt', 'yuv420p'];
  }
  if (process.env.RENDER || process.env.LOW_MEMORY === '1') {
    return ['-c:v', 'libx264', '-crf', '21', '-preset', 'veryfast', '-threads', '2', '-x264-params', 'rc-lookahead=10:bframes=0', '-pix_fmt', 'yuv420p'];
  }
  return ['-c:v', 'libx264', '-crf', '17', '-preset', 'fast', '-threads', '4', '-pix_fmt', 'yuv420p'];
}
async function pythonBin() {
  if (pythonBinCache) return pythonBinCache;
  const defaultVenv = 'C:\\clipper\\.venv\\Scripts\\python.exe';
  if (fs.existsSync(defaultVenv)) {
    pythonBinCache = defaultVenv;
    return defaultVenv;
  }
  const candidates = [
    process.env.CLIPSTREAM_PYTHON,
    'python',
    'python3'
  ].filter(Boolean);
  for (const bin of candidates) {
    try { await execFileP(bin, ['--version'], 15000); pythonBinCache = bin; return bin; } catch { /* try next */ }
  }
  throw new Error('Python is not available on this machine, so yt-dlp cannot run.');
}

async function runYtDlp(args, timeout = 90000, directOnly = false) {
  const bin = await pythonBin();
  const proxyUrl = String(resolveProxyUrl(process.env) || '').trim();
  const liveProxyFlags = () => (proxyUrl ? ['--proxy', proxyUrl] : []);
  if (directOnly) {
    try {
      return (await execFileP(bin, ['-m', 'yt_dlp', '--ignore-config', '--no-plugin-dirs',
        // Bounded mode runs under egress isolation that drops IPv6 by
        // design; without this, every yt-dlp connection first stalls on a
        // dead IPv6 route (~80s per call, measured on the pilot worker).
        '--force-ipv4',
        // Never disable the proxy here: the guard (or the operator's proxy) is
        // the only thing that stops a resolved URL from reaching a private
        // address.
        ...liveProxyFlags(), '--js-runtimes', `node:${process.execPath}`, ...args], timeout, 16 * 1024 * 1024, undefined, childEgressEnv())).stdout.trim();
    } catch {
      throw new Error('The source denied access, timed out, or has no permitted format within the live limits.');
    }
  }
  const cookiesPath = path.join(PROJECT_DATA_DIR, 'cookies.txt');
  const cookieArgs = (fs.existsSync(cookiesPath) && fs.statSync(cookiesPath).size > 20) ? ['--cookies', cookiesPath] : [];
  const rawProxy = String(resolveProxyUrl(process.env) || '').trim();
  const normProxy = (() => {
    if (!rawProxy) return '';
    if (/^[a-z]+:\/\//i.test(rawProxy)) return rawProxy;
    const p4 = rawProxy.split(':');
    if (p4.length === 4) return `http://${encodeURIComponent(p4[2])}:${encodeURIComponent(p4[3])}@${p4[0]}:${p4[1]}`;
    return `http://${rawProxy}`;
  })();
  const proxyArgs = normProxy ? ['--proxy', normProxy] : [];
  const baseFlags = ['--ignore-config', '--js-runtimes', `node:${process.execPath}`, ...proxyArgs];
  try {
    return (await execFileP(bin, ['-m', 'yt_dlp', ...baseFlags, ...cookieArgs, ...args], timeout, 16 * 1024 * 1024)).stdout.trim();
  } catch (err) {
    if (/not a bot|sign in to confirm|pass cookies|Requested format is not available/i.test(err.message)) {
      const fallbacks = [
        ...(cookieArgs.length ? [[...cookieArgs, '--extractor-args', 'youtube:player_client=tv,web_safari,mweb,web']] : []),
        ['--extractor-args', 'youtube:player_client=mweb,web_embedded'],
        ['--extractor-args', 'youtube:player_client=android_vr,ios'],
        ['--extractor-args', 'youtube:player_client=tv,web_safari']
      ];
      for (const extra of fallbacks) {
        try {
          return (await execFileP(bin, ['-m', 'yt_dlp', ...baseFlags, ...extra, ...args], timeout, 16 * 1024 * 1024)).stdout.trim();
        } catch { /* try next fallback */ }
      }
    }
    if (/not a bot|sign in to confirm|pass cookies/i.test(err.message))
      throw new Error('YouTube is not releasing this stream right now. Please try again in a few minutes, or use a Twitch or Kick link instead.');
    throw err;
  }
}

export function validateStreamUrl(inputUrl) {
  let parsed;
  try { parsed = new URL(inputUrl); }
  catch { throw new Error('That is not a valid URL. Use a public HTTPS link from YouTube, Twitch, or Kick.'); }
  const host = parsed.hostname.toLowerCase();
  const allowed = ['youtube.com', 'youtu.be', 'twitch.tv', 'kick.com'];
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port || !allowed.some(d => host === d || host.endsWith(`.${d}`))) {
    throw new Error('Use a public HTTPS link from YouTube, Twitch, or Kick.');
  }
  return parsed.toString();
}

// Bounded (worker) mode only: a direct HLS/media URL is acceptable when it
// is not a platform page URL. This is safe ONLY because bounded mode is
// gated twice before recording: the transport requires an exact match
// against VIRACUT_LIVE_ALLOWED_SOURCES, and bounds.validateMediaUrl runs
// the SSRF SourceValidator on this URL and on every resolved media input.
// Never use this in the unbounded product path — validateStreamUrl's
// platform restriction is the product rule there.
export function validateBoundedMediaUrl(inputUrl) {
  let parsed;
  try { parsed = new URL(inputUrl); }
  catch { throw new Error('That is not a valid URL. Use an approved live stream URL.'); }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) {
    throw new Error('Use an approved public HTTPS live stream URL.'); }
  return parsed.toString();
}

async function measureLoudness(segmentPath) {
  // astats prints per-frame stats plus an "Overall" block at the end; the last
  // RMS / Peak values in stderr are the overall ones.
  const { stderr } = await new Promise((resolve, reject) => execFile('ffmpeg',
    ['-i', segmentPath, '-af', 'astats=metadata=1', '-f', 'null', '-'],
    { timeout: 120000, maxBuffer: 64 * 1024 * 1024, windowsHide: true },
    (err, stdout, stderr2) => err ? reject(new Error((stderr2 || err.message).slice(-1200))) : resolve({ stdout, stderr: stderr2 })));
  const rmsMatches = [...stderr.matchAll(/RMS level dB:\s*(-?[\d.]+|-inf)/g)];
  const peakMatches = [...stderr.matchAll(/Peak level dB:\s*(-?[\d.]+|-inf)/g)];
  const num = m => (m && m[1] !== '-inf' ? Number(m[1]) : -Infinity);
  return { rmsDb: num(rmsMatches.at(-1)), peakDb: num(peakMatches.at(-1)) };
}

// Pair each ametadata pts_time with the RMS level printed right after it.
export function parseAstatsFrames(text) {
  const frames = [];
  let currentPts = null;
  for (const line of String(text || '').split(/\r?\n/)) {
    const pts = /pts_time:([\d.]+)/.exec(line);
    if (pts) { currentPts = Number(pts[1]); continue; }
    const rms = /RMS_level=(-?[\d.]+|-inf)/.exec(line);
    if (rms && currentPts !== null) {
      frames.push({ t: currentPts, rmsDb: rms[1] === '-inf' ? -Infinity : Number(rms[1]) });
      currentPts = null;
    }
  }
  return frames;
}

// Bucket per-frame RMS values into per-second dB (power-averaged).
export function perSecondBuckets(frames) {
  const bySecond = new Map();
  for (const f of frames) {
    const sec = Math.floor(f.t);
    if (!bySecond.has(sec)) bySecond.set(sec, []);
    bySecond.get(sec).push(Number.isFinite(f.rmsDb) ? Math.pow(10, f.rmsDb / 10) : 0);
  }
  const seconds = [];
  const maxSec = bySecond.size ? Math.max(...bySecond.keys()) : -1;
  for (let sec = 0; sec <= maxSec; sec++) {
    const powers = bySecond.get(sec);
    if (!powers || !powers.length) { seconds.push(-70); continue; }
    const mean = powers.reduce((a, b) => a + b, 0) / powers.length;
    seconds.push(mean > 0 ? Math.max(-70, 10 * Math.log10(mean)) : -70);
  }
  return seconds;
}

// Per-second loudness for one segment, plus the segment overall figures.
export async function measureLoudnessSeries(segmentPath) {
  const { stdout, stderr } = await new Promise((resolve, reject) => execFile('ffmpeg',
    ['-i', segmentPath, '-af', 'astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level', '-f', 'null', '-'],
    { timeout: 120000, maxBuffer: 64 * 1024 * 1024, windowsHide: true },
    (err, out, err2) => err ? reject(new Error((err2 || err.message).slice(-1200))) : resolve({ stdout: out, stderr: err2 })));
  const frames = parseAstatsFrames(`${stdout}\n${stderr}`);
  const perSecondDb = perSecondBuckets(frames);
  let overall = await measureLoudness(segmentPath).catch(() => null);
  if (!overall && perSecondDb.length) {
    const meanPower = perSecondDb.reduce((a, db) => a + Math.pow(10, db / 10), 0) / perSecondDb.length;
    overall = { rmsDb: 10 * Math.log10(Math.max(meanPower, 1e-9)), peakDb: Math.max(...perSecondDb) };
  }
  return { perSecondDb, rmsDb: overall?.rmsDb ?? -Infinity, peakDb: overall?.peakDb ?? -Infinity };
}

// True duration of one segment file, in seconds (ffprobe ships with ffmpeg).
// Falls back to the nominal segment length when probing fails.
async function segmentDuration(filePath) {
  try {
    const { stdout } = await execFileP('ffprobe', ['-v', 'error', '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1', filePath], 30000);
    const d = Number(stdout.trim());
    return Number.isFinite(d) && d > 0 ? d : SEGMENT_SECONDS;
  } catch { return SEGMENT_SECONDS; }
}

// Probed container duration in seconds, or null when the probe itself
// fails (callers must not treat a failed probe as a measured duration).
export async function probeDurationSec(filePath) {
  try {
    const { stdout } = await execFileP('ffprobe', ['-v', 'error', '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1', filePath], 30000);
    const d = Number(stdout.trim());
    return Number.isFinite(d) && d > 0 ? d : null;
  } catch { return null; }
}

// Delivered-duration contract for live clips: the file handed to the user
// must match the requested length within CLIP_DURATION_TOLERANCE_SEC.
// The trim in exportWindowClip bounds the window with input -ss/-t, which
// operate in the assembled file's timestamp space: when the stream-copy
// concatenation of .ts segments carries a timestamp offset or stretch
// (broadcaster A/V offsets survive -c copy), the encoded file can come
// out materially longer than requested (field report: 30s requested,
// 58.4s delivered). So the finished render is measured, and an
// out-of-tolerance file gets ONE corrective re-encode bounded by an
// output-side -t (output timestamps, which start at zero on a finished
// file). If it is still out of tolerance — or far too short, which no
// trim can invent content for — this throws and the clip fails honestly
// instead of silently delivering the wrong length.
export const CLIP_DURATION_TOLERANCE_SEC = 1.5;
export async function correctClipDuration(outputPath, durationSec, toleranceSec = CLIP_DURATION_TOLERANCE_SEC) {
  const actual = await probeDurationSec(outputPath);
  if (actual === null) return null; // probe failed: nothing truthful to enforce against
  if (Math.abs(actual - durationSec) <= toleranceSec) return actual;
  if (actual < durationSec - toleranceSec) {
    throw new Error(`Rendered clip is ${actual.toFixed(1)}s but ${durationSec}s was requested.`);
  }
  const fixedPath = outputPath.replace(/\.mp4$/, '.duration-fixed.mp4');
  await execFileP('ffmpeg', ['-y', '-i', outputPath, '-t', String(durationSec),
    '-vf', 'setpts=PTS-STARTPTS', '-af', 'asetpts=PTS-STARTPTS,aresample=async=1:first_pts=0',
    ...getH264EncoderArgs('12000k'), '-c:a', 'aac', '-b:a', '192k', '-ar', '44100',
    '-movflags', '+faststart', fixedPath], 600000);
  const corrected = await probeDurationSec(fixedPath);
  if (corrected === null || Math.abs(corrected - durationSec) > toleranceSec) {
    try { fs.rmSync(fixedPath, { force: true }); } catch { /* best effort */ }
    throw new Error(`Rendered clip is ${actual.toFixed(1)}s but ${durationSec}s was requested, and the duration correction did not converge (${corrected === null ? 'unprobeable' : corrected.toFixed(1)}s).`);
  }
  fs.renameSync(fixedPath, outputPath);
  return corrected;
}

// PeakCut-style jump check: the last few seconds against the trailing
// baseline (which leaves out the most recent seconds). Works on plain
// amplitudes so a percentage means something. Returns the jump ratio or null
// when there is not enough history yet.
export function jumpRatio(baselineAmps, currentAmps) {
  if (!baselineAmps.length || !currentAmps.length) return null;
  const base = baselineAmps.reduce((a, b) => a + b, 0) / baselineAmps.length;
  const cur = currentAmps.reduce((a, b) => a + b, 0) / currentAmps.length;
  if (!(base > 0) || !(cur > 0)) return null;
  return cur / base - 1;
}

// Choose how many seconds of pending audio the next transcription step takes.
// PeakCut cuts each step at the quietest moment between 4 and ~7 seconds in,
// so a word is not split across steps; here the quietest *second* in that
// range wins (the pipe gives us per-second loudness). When ASR has fallen
// behind (a long backlog), the step grows — up to AUDIO_MAX_STEP_SECONDS —
// again ending on a quiet second, so the transcript catches up in fewer,
// bigger bites instead of spinning.
export function pickQuietCutSecond(levelsDb, baseSec, pendingSec) {
  if (pendingSec <= AUDIO_STEP_SECONDS) return pendingSec;
  const lo = pendingSec > AUDIO_MAX_STEP_SECONDS ? 10 : 4;
  const hi = Math.min(pendingSec > AUDIO_MAX_STEP_SECONDS ? AUDIO_MAX_STEP_SECONDS : AUDIO_STEP_SECONDS, Math.floor(pendingSec));
  let best = hi, bestDb = Infinity;
  for (let len = lo; len <= hi; len++) {
    const db = levelsDb[Math.floor(baseSec) + len - 1];
    const v = Number.isFinite(db) ? db : -70;
    if (v < bestDb) { bestDb = v; best = len; }
  }
  return best;
}

// The creator's own trigger phrases ("clip it, clip that" by default in
// PeakCut): matched against the live transcript's word stream, they clip
// instantly with no AI check. Returns the parsed phrase list.
export function parseTriggerPhrases(raw) {
  return String(raw ?? 'clip it, clip that').split(',').map(p => p.trim().toLowerCase()).filter(Boolean).slice(0, 8);
}

// Caption placement for a live export, derived from BOTH the selected frame
// layout and the user's caption-position choice (defect 11 fix — this used
// to be an OR: any 'middle' choice OR any split framing forced the split
// seam height, and 'top' was silently collapsed to 'bottom').
//   - 'middle' (the 40/60 seam, y=812) exists ONLY on a split layout: the
//     selected layout is 'split', or the framing the director actually
//     produced for this window is a split.
//   - 'top' and 'lower-third' are honoured on every layout.
//   - Everything else (including 'middle' requested on a full-frame or
//     facecam layout) resolves to 'bottom' — a full-frame export can never
//     land on the seam height.
export function resolveLiveCaptionPlacement({ frameLayout = 'stream_only', captionLayout = 'bottom', isSplit = false } = {}) {
  const splitLike = frameLayout === 'split' || isSplit === true;
  if (splitLike && captionLayout === 'middle') return 'middle';
  if (captionLayout === 'top') return 'top';
  if (captionLayout === 'lower-third') return 'lower-third';
  return 'bottom';
}

// The caption-position choices a frame layout actually offers. The UI
// renders exactly this set, so an impossible combination (full-frame +
// seam 'middle') can never be selected in the first place.
export function liveCaptionOptionsForLayout(frameLayout) {
  if (frameLayout === 'split') return ['middle', 'bottom', 'lower-third', 'top'];
  return ['bottom', 'lower-third', 'top'];
}

function normToken(w) { return String(w || '').toLowerCase().replace(/[^a-z0-9']/g, ''); }

// Find trigger-phrase matches in new transcript cues. Word times are
// interpolated inside each cue (the live transcript is segment-timed, not
// word-timed), which is plenty for a "clip the last 30 seconds" decision.
export function findTriggerPhrases(cues, phrases) {
  const hits = [];
  if (!cues?.length || !phrases?.length) return hits;
  const tokens = [];
  for (const cue of cues) {
    const words = String(cue.text || '').split(/\s+/).filter(Boolean);
    words.forEach((w, i) => {
      const tok = normToken(w);
      if (tok) tokens.push({ tok, t: cue.start + (words.length > 1 ? (i / words.length) * Math.max(0, cue.end - cue.start) : 0) });
    });
  }
  for (const phrase of phrases) {
    const parts = String(phrase).split(/\s+/).map(normToken).filter(Boolean);
    if (!parts.length || parts.length > tokens.length) continue;
    for (let i = 0; i + parts.length <= tokens.length; i++) {
      if (parts.every((p, j) => tokens[i + j].tok === p)) { hits.push({ phrase, t: tokens[i].t }); break; }
    }
  }
  return hits;
}

// The words judge's 0–100 score for one picked moment, from the words alone
// (hook words and excitement carry it; speech density, lively cue turnover
// and a clip-shaped duration support it) — the reaction judge never feeds
// into it, like PeakCut's split. Calibrated so plain narration lands under
// 40, a decent moment sits in the 50s–70s, and only a genuinely electric
// stretch reaches 90+. Used by either-mode (90+) and the must-clip floor (40+).
export function wordsJudgeScore(cues, m) {
  const mc = (cues || []).filter(c => c.end > m.start && c.start < m.end);
  const text = mc.map(c => c.text).join(' ');
  const words = text.match(/[\p{L}\p{N}']+/gu) || [];
  if (words.length < 8) return 0;
  const hookHits = (text.match(HOOK_WORDS) || []).length;
  const excitement = Math.min(1, ((text.match(/!/g) || []).length) / 3);
  const dur = Math.max(1, m.end - m.start);
  const wps = words.length / dur;
  const density = wps >= 2.2 ? 16 : wps >= 1.6 ? 10 : wps >= 1.0 ? 5 : 0;
  const durBonus = dur >= 20 && dur <= 60 ? 10 : 4;
  const score = Math.min(44, hookHits * 11) + excitement * 20 + density + Math.min(10, mc.length * 2) + durBonus;
  return Math.round(Math.min(100, score));
}

// PeakCut-style channel links: youtube.com/@name or /channel/ID means the
// channel's live page.
export function normalizeLiveUrl(rawUrl) {
  const m = /^(https?:\/\/(?:www\.)?youtube\.com\/(?:@[^/?#]+|channel\/[^/?#]+|c\/[^/?#]+))\/?(?:[?#].*)?$/.exec(String(rawUrl || '').trim());
  return m ? `${m[1]}/live` : rawUrl;
}

// Source-resolution circuit breaker. Resolving a live URL shells out to
// yt-dlp; a platform that is refusing us (bot wall, throttling, outage)
// must not be hammered by the 60 s watchlist/creator polls or by repeated
// manual starts. After `threshold` consecutive resolution failures for the
// same URL, resolution is refused locally for a cooldown that doubles per
// further failure (baseMs → maxMs cap); any success resets the counter.
// "Stream is simply offline" (is_live=false) is NOT a failure — the
// platform answered fine — and callers must not record it as one.
// ── Render-slot acquisition ─────────────────────────────────────────────
// The whole app shares ONE render slot (index.js tryAcquireRender). A
// manual clip request may fail fast — a human is watching and can retry.
// An AUTOMATIC clip has no human: when it met a busy slot it used to throw
// before any clip record existed, so the peak stayed in 'clipping'
// forever and the clip vanished silently (defect-correction mission
// 2026-12-02: 13/13 auto-clips lost on the preview while one render held
// the slot for ~14 minutes). Auto clips therefore WAIT for the slot,
// bounded by RENDER_SLOT_WAIT_MS, and the caller surfaces a final failure.
export const RENDER_SLOT_WAIT_MS = 10 * 60_000;
export const RENDER_SLOT_POLL_MS = 1_500;
const delayMs = ms => new Promise(resolve => setTimeout(resolve, ms));
export async function acquireRenderSlot(deps, { signal = null, wait = false } = {}) {
  if (!deps?.tryAcquireRender) return undefined;
  let release = deps.tryAcquireRender();
  if (release || !wait) return release;
  const waitMs = deps.renderSlotWaitMs ?? RENDER_SLOT_WAIT_MS;
  const pollMs = deps.renderSlotPollMs ?? RENDER_SLOT_POLL_MS;
  const deadline = Date.now() + waitMs;
  while (!release && Date.now() < deadline) {
    await delayMs(pollMs);
    signal?.throwIfAborted();
    release = deps.tryAcquireRender();
  }
  return release;
}

export function createResolveBreaker({ threshold = 5, baseMs = 60_000, maxMs = 30 * 60_000, now = Date.now } = {}) {
  const state = new Map(); // url -> { failures, blockedUntil }
  return {
    // Milliseconds of cooldown remaining for this URL (0 = may attempt).
    blockedFor(url) {
      const s = state.get(url);
      if (!s || s.failures < threshold) return 0;
      return Math.max(0, s.blockedUntil - now());
    },
    recordFailure(url) {
      const s = state.get(url) || { failures: 0, blockedUntil: 0 };
      s.failures += 1;
      if (s.failures >= threshold) {
        const over = s.failures - threshold;
        s.blockedUntil = now() + Math.min(maxMs, baseMs * 2 ** Math.min(over, 10));
      }
      state.set(url, s);
      return s.failures;
    },
    recordSuccess(url) { state.delete(url); },
    failures(url) { return state.get(url)?.failures || 0; },
  };
}

export function createLiveManager(deps) {
  const { downloadsDir, exportsDir, dataDir, asrWorkerPath, runPythonJson,
          buildVerticalFilter, buildKaraokeAss, makeKaraokeCues, driveUpload, broadcast, judgeLiveWindow } = deps;
  const sessionsFile = path.join(dataDir, 'live-sessions.json');
  const sessions = new Map();
  const bounds = deps.liveBounds || null;
  const resolveBreaker = deps.resolveBreaker || createResolveBreaker(deps.resolveBreakerOptions);
  let starting = false;
  if (bounds && (!Number.isSafeInteger(bounds.seconds) || bounds.seconds < 1 ||
      !Number.isSafeInteger(bounds.kbps) || bounds.kbps < 1 ||
      !Number.isSafeInteger(bounds.diskBytes) || bounds.diskBytes < 1 ||
      (bounds.bufferMin !== undefined && (!Number.isSafeInteger(bounds.bufferMin) || bounds.bufferMin < 1 || bounds.bufferMin > 120)) ||
      typeof bounds.reserve !== 'function' || typeof bounds.networkBytes !== 'function' || typeof bounds.validateMediaUrl !== 'function')) throw new Error('Invalid bounded live configuration.');

  function publicSession(s) {
    const levels = s.levelsDb || [];
    const chatCounts = [];
    if (s.chatPerSec) {
      const nowSec = Math.floor((Date.now() - new Date(s.startedAt).getTime()) / 1000);
      for (let t = Math.max(0, nowSec - 59); t <= nowSec; t++) chatCounts.push(s.chatPerSec[t] || 0);
    }
    return {
      id: s.id, url: s.url, title: s.title, status: s.status,
      creatorId: s.creatorId || null, creatorName: s.creatorName || null, autoMode: !!s.autoMode,
      startedAt: s.startedAt, endedAt: s.endedAt || null,
      captionLang: s.captionLang, captionStyle: s.captionStyle,
      frameLayout: s.frameLayout, captionLayout: s.captionLayout,
      sensitivity: s.sensitivity, clipSeconds: s.clipSeconds,
      clipsPerHour: s.clipsPerHour ?? 4, minGapMin: s.minGapMin ?? 2,
      bufferMin: s.bufferMin ?? DEFAULT_BUFFER_MIN,
      decideMode: s.decideMode || 'both',
      mustClipMin: s.mustClipMin ?? 0,
      triggerWords: s.triggerWords ?? 'clip it, clip that',
      transcribePeaks: s.transcribePeaks,
      elapsedSeconds: s.status === 'recording'
        ? Math.floor((Date.now() - new Date(s.startedAt).getTime()) / 1000)
        : (s.elapsedSeconds || 0),
      lastLoudness: s.loudnessHistory?.at(-1) || null,
      loudnessHistory: (s.loudnessHistory || []).slice(-40),
      streamId: s.streamId || null,
      levels: levels.slice(-60).map(v => Number(v.toFixed(1))),
      transcriptTail: (s.transcript || []).slice(-5).map(c => c.text),
      transcribedUpTo: Math.round(s.transcribedUpTo || 0),
      chatOn: !!s.chatOn,
      chatTotal: s.chatTotal || 0,
      chatLevels: chatCounts,
      spikes: s.spikes || 0,
      verdicts: (s.verdicts || []).slice(-6),
      peaks: s.peaks, clips: s.clips, error: s.error || null,
      ffmpegStderr: s.ffmpegStderr || null,
    };
  }

  function persist() {
    try {
      if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
      const list = [...sessions.values()].map(s => {
        const pub = publicSession(s);
        delete pub.loudnessHistory;
        return { ...pub, owner: s.owner || null, loudnessHistory: (s.loudnessHistory || []).slice(-40),
                 segDurations: s.segDurations || {}, recoveryAttempted: !!s.recoveryAttempted };
      });
      const tmpFile = sessionsFile + '.tmp';
      fs.writeFileSync(tmpFile, JSON.stringify(list, null, 2));
      fs.renameSync(tmpFile, sessionsFile);
    } catch (err) { console.warn('Could not persist live sessions:', err.message); }
  }

  // Ended sessions stay listed (their clips remain downloadable), but the
  // registry itself must not grow forever: keep the newest 25 finished
  // sessions in memory + the persisted file. Clip files on disk are not
  // touched — only the session listing entry is retired.
  const MAX_RETAINED_ENDED_SESSIONS = 25;
  function pruneEndedSessions() {
    const ended = [...sessions.values()].filter(s => s.status !== 'recording');
    if (ended.length <= MAX_RETAINED_ENDED_SESSIONS) return;
    ended.sort((a, b) => String(a.endedAt || a.startedAt || '').localeCompare(String(b.endedAt || b.startedAt || '')));
    for (const s of ended.slice(0, ended.length - MAX_RETAINED_ENDED_SESSIONS)) sessions.delete(s.id);
  }

  function loadPersisted() {
    try {
      if (!fs.existsSync(sessionsFile)) return;
      for (const raw of JSON.parse(fs.readFileSync(sessionsFile, 'utf8'))) {
        if (raw.status === 'recording') { raw.status = 'interrupted'; raw.error = 'Server restarted while recording.'; }
        sessions.set(raw.id, { ...raw, proc: null, timer: null, processed: new Set(), inUse: new Map(), clipChain: Promise.resolve(), analysisChain: Promise.resolve(),
          segDurations: raw.segDurations || {}, recoveryAttempted: !!raw.recoveryAttempted,
          levelsDb: [], transcript: [], transcribedUpTo: 0, chatPerSec: {}, chatTotal: 0, chatOn: false, chatSocket: null,
          spike: null, pendingAi: null, lastSpikeAt: -999, lastAiCheckAt: 0, lastClipMadeAt: -999, lastSaidAt: -999, verdicts: raw.verdicts || [], spikes: raw.spikes || 0, autoClipTimes: [],
          bufferMin: raw.bufferMin ?? DEFAULT_BUFFER_MIN, decideMode: raw.decideMode || 'both', mustClipMin: raw.mustClipMin ?? 0,
          triggerWords: raw.triggerWords ?? 'clip it, clip that', triggerPhrases: parseTriggerPhrases(raw.triggerWords),
          lastClipWallAt: Date.now(), lastTriggerAt: -999,
          audioBuf: Buffer.alloc(0), audioTotalBytes: 0, audioBaseSamples: 0, audioLevelSec: 0, audioStartSec: 0,
          audioPipeSeen: false, audioDead: false, audioStepBusy: false, lagWarned: false, asrWarned: false });
      }
      pruneEndedSessions();
    } catch (err) { console.warn('Could not load persisted live sessions:', err.message); }
  }
  loadPersisted();
  // One recovery pass for sessions a restart interrupted (see recoverSession
  // in the lifecycle section). Deferred so the factory finishes first; the
  // server never waits on yt-dlp before it can serve the UI.
  setTimeout(() => {
    for (const s of sessions.values()) {
      if (bounds && s.status === 'interrupted') {
        s.status = 'error';
        s.error = 'Worker restarted. Start a new live session.';
        for (const clip of s.clips || []) {
          if (clip.status !== 'processing') continue;
          clip.status = 'failed';
          clip.error = 'Worker restarted during rendering.';
          if (/^liveclip-[a-z0-9-]+$/i.test(clip.id)) {
            try { fs.rmSync(path.join(exportsDir, clip.id + '.mp4'), { force: true }); } catch {}
          }
        }
        if (/^[a-z0-9-]+$/i.test(s.id)) {
          try { fs.rmSync(segmentDir(s), { recursive: true, force: true }); } catch {}
        }
        persist();
      }
      if (!bounds && s.status === 'interrupted' && !s.recoveryAttempted) {
        recoverSession(s).catch(err => console.warn('Live recovery failed:', err.message));
      }
    }
  }, 100);

  // True stream-time at which a segment starts, from the measured duration
  // map. Unknown segments count as the nominal length. This map is the fix
  // for segment-boundary drift: index × the nominal length quietly diverges from the real
  // content over a long stream because stream-copy cuts land on keyframes.
  function segStartAt(s, index) {
    let t = 0;
    const durs = s.segDurations || {};
    for (let i = 0; i < index; i++) t += durs[i] || SEGMENT_SECONDS;
    return t;
  }
  function segEndAt(s, index) {
    return segStartAt(s, index) + ((s.segDurations || {})[index] || SEGMENT_SECONDS);
  }

  function segmentDir(s) { return path.join(downloadsDir, `live-${s.id}`); }
  function listSegments(s) {
    try {
      return fs.readdirSync(segmentDir(s)).filter(n => /^seg-\d+\.ts$/.test(n)).sort()
        .map(name => ({ name, index: Number(name.match(/\d+/)[0]), filePath: path.join(segmentDir(s), name) }));
    } catch { return []; }
  }

  // ── Clip assembly + export (shared by auto-clips and manual clips) ────────
  async function exportWindowClip(s, { startSec, durationSec, score = null, reason = 'Manual live clip', sponsor = null, signal }) {
    const clipId = `liveclip-${s.id}-${Date.now().toString(36)}`;
    const clip = { id: clipId, sessionId: s.id, startSec, duration: durationSec, score, reason, sponsor: sponsor || null,
                   status: 'processing', createdAt: new Date().toISOString(), downloadUrl: null, driveFile: null, driveError: null, error: null };
    s.clips.unshift(clip); persist(); broadcast('clip_status', { sessionId: s.id, clip });

    const workDir = path.join(segmentDir(s), `work-${clipId}`);
    const filename = `${clipId}.mp4`;
    const outputPath = path.join(exportsDir, filename);
    try {
      signal?.throwIfAborted();
      const segments = listSegments(s);
      if (!segments.length) throw new Error('The rolling buffer is empty — wait for the first segment to finish recording.');
      const chosen = segments.filter(seg => segEndAt(s, seg.index) > startSec && segStartAt(s, seg.index) < startSec + durationSec);
      if (!chosen.length && startSec >= segEndAt(s, segments.at(-1).index)) throw new Error('That moment has not reached the recorded buffer yet.');
      if (!chosen.length) throw new Error(`That part of the stream has already rolled out of the ${s.bufferMin ?? DEFAULT_BUFFER_MIN}-minute buffer.`);

      fs.mkdirSync(workDir, { recursive: true });
      {
        // Concatenate the covering segments, then trim to the exact window.
        const listFile = path.join(workDir, 'concat.txt');
        fs.writeFileSync(listFile, chosen.map(seg => `file '${path.resolve(seg.filePath).split('\\').join('/').replace(/'/g, "'\\''")}'`).join('\n'));
        const assembled = path.join(workDir, 'assembled.mp4');
        await execFileP('ffmpeg', ['-y', '-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', assembled], 300000, undefined, signal);
        const relStart = startSec - segStartAt(s, chosen[0].index);
        const trimmed = path.join(workDir, 'clip-source.mp4');
        await execFileP('ffmpeg', ['-y', '-ss', String(Math.max(0, relStart)), '-t', String(durationSec), '-i', assembled, '-t', String(durationSec), ...getH264EncoderArgs('12000k'), '-c:a', 'aac', '-b:a', '160k', trimmed], 300000, undefined, signal);

        // Real captions only: transcribe this window with the VOD ASR worker.
        let asr = { segments: [] };
        try { asr = await runPythonJson(asrWorkerPath, [trimmed, s.captionLang || 'hinglish'], 5 * 60 * 1000, signal); } catch (err) { console.warn('[Live ASR Error]:', err.message); }
        signal?.throwIfAborted();
        let cues = [];
        try { cues = await makeKaraokeCues(asr?.segments || [], 0, durationSec, s.captionLang || 'hinglish', { spokenOnly: true, leadSeconds: 0 }); } catch (err) { console.warn('[Live Cues Error]:', err.message); }
        if (bounds && !cues.length) {
          throw new Error('Live captions unavailable. No captionless export was created.');
        }
        if (sponsor) {
          const line = `Clip requested by ${sponsor}`.slice(0, 64);
          const words = line.split(' ');
          const per = 2.4 / words.length;
          const credit = words.map((w, j) => ({ start: +(j * per).toFixed(2), end: +((j + 1) * per).toFixed(2), text: line, activeIndex: j }));
          cues = [...credit, ...cues];
        }
        let framing;
        const requestedFrameLayout = s.frameLayout || 'stream_only';
        try { framing = await buildVerticalFilter(trimmed, 0, durationSec, requestedFrameLayout); }
        catch { framing = { graph: 'scale=1080:1920:force_original_aspect_ratio=increase:flags=lanczos,crop=1080:1920', mode: 'center fallback', complex: false }; }
        signal?.throwIfAborted();
        const args = ['-y', '-i', trimmed];
        if (cues.length > 0) {
          const assPath = path.join(workDir, 'captions.ass');
          const captionPlacement = resolveLiveCaptionPlacement({ frameLayout: requestedFrameLayout, captionLayout: s.captionLayout, isSplit: framing.isSplit });
          fs.writeFileSync(assPath, buildKaraokeAss(cues, captionPlacement === 'middle', s.captionStyle || 'hormozi', '', '&H00FFFFFF&', captionPlacement), 'utf8');
          const escapedAss = assPath.replace(/\\/g, '/').replace(/:/g, '\\:');
          const fontsDir = path.join(__dirname, 'fonts');
          const assFilter = fs.existsSync(fontsDir)
            ? `ass=filename='${escapedAss}':fontsdir='${fontsDir.replace(/\\/g, '/').replace(/:/g, '\\:')}'`
            : `ass=filename='${escapedAss}'`;
          if (framing.complex) args.push('-filter_complex', `${framing.graph};[v0]${assFilter}[vout]`, '-map', '[vout]', '-map', '0:a?');
          else args.push('-vf', `${framing.graph},${assFilter}`, '-map', '0:v?', '-map', '0:a?');
        } else {
          if (framing.complex) args.push('-filter_complex', framing.graph, '-map', '[v0]', '-map', '0:a?');
          else args.push('-vf', framing.graph, '-map', '0:v?', '-map', '0:a?');
        }
        args.push('-af', 'aresample=async=1:first_pts=0,loudnorm=I=-14:TP=-1.5:LRA=11', ...getH264EncoderArgs('12000k'), '-c:a', 'aac', '-b:a', '192k', '-ar', '44100', '-movflags', '+faststart', outputPath);
        await execFileP('ffmpeg', args, 600000, undefined, signal);
        signal?.throwIfAborted();
        // Enforce the requested duration on the finished file (see
        // correctClipDuration): a wrong-length render fails here with an
        // explicit error rather than being delivered as-is.
        await correctClipDuration(outputPath, durationSec);
        signal?.throwIfAborted();
        clip.framingMode = framing.mode;
        clip.downloadUrl = `/exports/${filename}`;
        clip.filename = filename;
        clip.status = 'ready';
        deps.onMediaCreated?.(filename, s.owner || null, 'live-clip');
        persist();
        broadcast('clip_ready', { sessionId: s.id, clip });
        driveUpload(outputPath).then(file => { clip.driveFile = file; })
          .catch(error => { clip.driveError = error.message; })
          .finally(() => { persist(); broadcast('clip_status', { sessionId: s.id, clip }); });
      }
    } catch (err) {
      clip.status = signal?.aborted ? 'cancelled' : 'failed';
      clip.error = bounds && !err.message.startsWith('Live captions unavailable.')
        ? 'Live render failed.' : err.message;
      try { fs.rmSync(outputPath, { force: true }); } catch {}
      broadcast('live_error', { sessionId: s.id, clipId, error: clip.error });
    } finally {
      try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* best effort */ }
      persist();
    }
    return clip;
  }

  // Surface an automatic clip's failure where a human can see it: the peak
  // (when there is one) is marked clip-failed with the reason, and a
  // live_error is broadcast. Before this existed, auto-clip queue rejections
  // were unhandled — the peak stayed in 'clipping' forever, no clip record
  // was created, and nothing anywhere reported the loss.
  function noteAutoClipFailure(s, peak, err) {
    if (peak) { peak.status = 'clip-failed'; peak.error = err.message; }
    persist();
    broadcast('live_error', { sessionId: s.id, peakId: peak?.id ?? null, error: err.message });
  }

  function queueClip(s, opts) {
    // Any clip — judged, manual, trigger, requested — resets the must-clip
    // clock (PeakCut measures "no clip for a while" from the last clip made).
    s.lastClipWallAt = Date.now();
    // Serialize exports per session so live transcription/exports don't pile up.
    const reserved = listSegments(s).filter(seg => segEndAt(s, seg.index) > opts.startSec && segStartAt(s, seg.index) < opts.startSec + opts.durationSec);
    for (const { name } of reserved) s.inUse.set(name, (s.inUse.get(name) || 0) + 1);
    const run = s.clipChain.then(async () => {
      opts.signal?.throwIfAborted();
      const release = await acquireRenderSlot(deps, { signal: opts.signal, wait: !!opts.waitForSlot });
      if (deps.tryAcquireRender && !release) throw new Error('Another video is rendering. Try again shortly.');
      try {
        // Live renders share the heavy-job admission gate with VOD renders
        // and processing pipelines, so they cannot overlap one another's
        // ASR/FFmpeg work on a hosted instance. Lock order is always
        // render slot -> heavy slot, matching VOD exports (no deadlock).
        const runExport = () => exportWindowClip(s, opts);
        return await (deps.withHeavySlot ? deps.withHeavySlot(runExport) : runExport());
      }
      finally { release?.(); }
    }).finally(() => {
      for (const { name } of reserved) {
        const count = s.inUse.get(name) - 1;
        if (count) s.inUse.set(name, count);
        else s.inUse.delete(name);
      }
    });
    s.clipChain = run.catch(() => {});
    return run;
  }

  // ── Verdicts: every judging decision, shown in the UI ─────────────────────
  function addVerdict(s, atSec, result) {
    s.verdicts.push({ t: Math.round(atSec), result });
    if (s.verdicts.length > 6) s.verdicts.splice(0, s.verdicts.length - 6);
    broadcast('live_verdict', { sessionId: s.id, verdict: s.verdicts.at(-1) });
  }

  // ── Spike watcher (PeakCut-style) ─────────────────────────────────────────
  // The last 5 seconds of loudness against the trailing ~3 minutes (leaving
  // out the last 10 seconds). Chat gets the same treatment on Twitch.
  function watchSpikes(s) {
    const n = s.levelsDb.length;
    if (n < 60) return;
    const jumpThreshold = 1.1 - (s.sensitivity / 100) * 0.8; // sens 0→+110% … 60→+62% … 100→+30%
    const amps = s.levelsDb.map(db => Math.pow(10, db / 20));
    const loudJump = jumpRatio(amps.slice(Math.max(0, n - 190), n - 10), amps.slice(n - 5));
    const why = [];
    if (loudJump !== null && loudJump >= jumpThreshold) why.push(`loudness +${Math.round(loudJump * 100)}%`);
    if (s.chatOn || s.chatTotal > 0) {
      const nowSec = Math.floor((Date.now() - new Date(s.startedAt).getTime()) / 1000);
      const baseSecs = [], curSecs = [];
      for (let t = Math.max(0, nowSec - 190); t < nowSec - 10; t++) baseSecs.push(s.chatPerSec[t] || 0);
      for (let t = Math.max(0, nowSec - 8); t <= nowSec; t++) curSecs.push(s.chatPerSec[t] || 0);
      const chatJump = jumpRatio(baseSecs.map(v => v + 0.01), curSecs.map(v => v + 0.01));
      const curRate = curSecs.reduce((a, b) => a + b, 0) / Math.max(1, curSecs.length);
      if (chatJump !== null && chatJump >= jumpThreshold && curRate >= 0.4) why.push(`chat +${Math.round(chatJump * 100)}%`);
    }
    if (!why.length) return;
    const atSec = n - 3;
    if (atSec - s.lastSpikeAt < SPIKE_GAP_SECONDS) return;
    s.lastSpikeAt = atSec;
    s.spikes += 1;
    const reason = `Jump: ${why.join(' · ')}`;
    const peak = { id: `peak-${s.id}-${atSec}`, sessionId: s.id, at: atSec, segmentRef: null,
                   score: null, reason, status: 'detected', detectedAt: new Date().toISOString() };
    s.peaks.unshift(peak);
    broadcast('peak_detected', { sessionId: s.id, peak });
    if (deps.manualExportsOnly) return;
    // If live transcription is unavailable or lagging, auto-cut the audio peak directly
    if (s.asrWarned || !s.transcribePeaks) {
      const durationSec = s.clipSeconds || 45;
      const startSec = Math.max(0, atSec - 20);
      const reason = `Audio Peak: ${why.join(' · ')}`;
      s.lastClipMadeAt = atSec;
      addVerdict(s, atSec, `Auto-cut: ${reason}`);
      peak.status = 'clipping';
      queueClip(s, { startSec, durationSec, score: 88, reason, waitForSlot: true })
        .then(clip => {
          peak.status = clip.status === 'ready' ? 'clipped' : 'clip-failed';
          peak.clipId = clip.id;
          persist();
        })
        .catch(err => noteAutoClipFailure(s, peak, err));
      return;
    }
    // The AI judges the stretch around the jump once its transcript is ready.
    // Chat spikes are mapped back from the live edge to buffer time first.
    const isChatOnly = why.every(w => w.startsWith('chat'));
    const center = isChatOnly ? Math.max(0, atSec + 30 - CHAT_LAG_SECONDS) : atSec;
    s.pendingAi = { windowStart: Math.max(0, center - 30), windowEnd: center + 20, why: reason, peakId: peak.id };
  }

  // ── The two judges ────────────────────────────────────────────────────────
  // Judge 1 (words) picks a moment from the transcript window. Judge 2 (the
  // room) confirms it: the window came from a spike or a "clip it", or the
  // moment's own loudness sits clearly above the trailing baseline.
  function momentLoudnessOk(s, m) {
    const levels = s.levelsDb;
    const a = Math.max(0, Math.floor(m.start)), b = Math.min(levels.length, Math.ceil(m.end));
    if (b - a < 3) return false;
    const momentAvg = levels.slice(a, b).reduce((x, y) => x + y, 0) / (b - a);
    const baseSlice = levels.slice(Math.max(0, a - 190), Math.max(0, a - 10));
    if (baseSlice.length < 20) return true; // not enough history to argue
    const baseAvg = baseSlice.reduce((x, y) => x + y, 0) / baseSlice.length;
    return momentAvg >= baseAvg + 2.5;
  }

  async function aiCheck(s, { windowStart, windowEnd, why, peakId = null }) {
    const cues = (s.transcript || []).filter(c => c.end > windowStart && c.start < windowEnd);
    if (cues.length < 3) {
      const fromTrigger = /jump|clip|loudness/i.test(why);
      if (fromTrigger || s.decideMode === 'either' || momentLoudnessOk(s, { start: windowStart, end: windowEnd })) {
        const durationSec = s.clipSeconds || 45;
        const startSec = Math.max(0, windowStart);
        const reason = `Peak clip: ${why} · audio energy spike`;
        s.lastClipMadeAt = startSec;
        s.autoClipTimes = (s.autoClipTimes || []);
        s.autoClipTimes.push(Date.now());
        addVerdict(s, windowEnd, `Clipped from audio peak: ${why}`);
        const peak = peakId ? s.peaks.find(p => p.id === peakId) : null;
        if (peak) peak.status = 'clipping';
        queueClip(s, { startSec, durationSec, score: 85, reason, waitForSlot: true })
          .then(clip => { if (peak) { peak.status = clip.status === 'ready' ? 'clipped' : 'clip-failed'; peak.clipId = clip.id; persist(); } })
          .catch(err => noteAutoClipFailure(s, peak, err));
        return;
      }
      addVerdict(s, windowEnd, `Skipped: not enough speech in the window (${why})`);
      return;
    }
    if (windowEnd - s.lastClipMadeAt < (s.minGapMin ?? 2) * 60 && s.lastClipMadeAt > 0) {
      addVerdict(s, windowEnd, 'Skipped: too close to the last clip (min gap)');
      return;
    }
    const nowMs = Date.now();
    // Must-clip (PeakCut): when nothing has clipped for mustClipMin minutes,
    // the best moment is forced through — it bypasses the hourly cap and the
    // reaction gate, but still needs a words score of 40+.
    const must = (s.mustClipMin ?? 0) > 0
      && nowMs - (s.lastClipWallAt || new Date(s.startedAt).getTime()) >= s.mustClipMin * 60000;
    s.autoClipTimes = (s.autoClipTimes || []).filter(t => nowMs - t < 3600_000);
    if (s.autoClipTimes.length >= (s.clipsPerHour ?? 4) && !must) {
      addVerdict(s, windowEnd, `Skipped: ${s.clipsPerHour ?? 4} clips this hour already`);
      return;
    }
    if (typeof judgeLiveWindow !== 'function') {
      addVerdict(s, windowEnd, 'AI judging is not wired up in this build');
      return;
    }
    let moments = [];
    try { moments = await judgeLiveWindow(cues, windowStart); }
    catch (err) { addVerdict(s, windowEnd, `AI error: ${String(err.message).slice(0, 90)}`); return; }
    if (!moments.length) { addVerdict(s, windowEnd, `Words judge: nothing clip-worthy (${why})`); return; }
    const m = moments[0];
    const score = wordsJudgeScore(cues, m);
    const fromTrigger = /jump|clip/i.test(why);
    let confirmed = fromTrigger || momentLoudnessOk(s, m);
    let how = fromTrigger ? why.toLowerCase() : 'both judges agreed';
    if (!confirmed && s.decideMode === 'either' && score >= 90) {
      // Either-mode (PeakCut): the words judge alone, when it is very sure.
      confirmed = true;
      how = `words judge very sure (score ${score}/100)`;
    }
    if (!confirmed && must && score >= 40) {
      confirmed = true;
      how = `must-clip: no clip for ${s.mustClipMin} min, best moment forced (score ${score}/100)`;
    }
    if (!confirmed) {
      addVerdict(s, windowEnd, must
        ? `Must-clip was due, but the best moment only scored ${score}/100 — not forced`
        : `Reaction judge said no: words scored ${score}/100 but the room stayed quiet`);
      return;
    }
    const durationSec = Math.min(90, Math.max(15, Math.round(m.end - m.start)));
    const reason = `AI judge: ${(m.reason || m.title || 'transcript moment')} · words score ${score}/100 · confirmed by ${how}`;
    s.lastClipMadeAt = m.start;
    s.autoClipTimes.push(Date.now());
    addVerdict(s, windowEnd, `Clipped: ${how}`);
    const peak = peakId ? s.peaks.find(p => p.id === peakId) : null;
    if (peak) peak.status = 'clipping';
    queueClip(s, { startSec: Math.max(0, m.start), durationSec, score, reason, waitForSlot: true })
      .then(clip => { if (peak) { peak.status = clip.status === 'ready' ? 'clipped' : 'clip-failed'; peak.clipId = clip.id; persist(); } })
      .catch(err => noteAutoClipFailure(s, peak, err));
  }

  // ── Triggers in new transcript cues (shared by both transcription paths) ──
  // The built-in "clip it" queues an AI check around the moment; the
  // creator's own trigger phrases clip instantly, no judges involved.
  function scanTriggers(s, newCues) {
    if (deps.manualExportsOnly) return;
    for (const cue of newCues) {
      if (CLIP_WORDS.test(cue.text) && cue.start - s.lastSaidAt > SPIKE_GAP_SECONDS) {
        s.lastSaidAt = cue.start;
        s.pendingAi = { windowStart: Math.max(0, cue.start - 60), windowEnd: cue.start + 15, why: 'Someone said "clip"', peakId: null };
      }
    }
    for (const hit of findTriggerPhrases(newCues, s.triggerPhrases || [])) {
      if (hit.t - (s.lastTriggerAt ?? -999) <= SPIKE_GAP_SECONDS) continue;
      s.lastTriggerAt = hit.t;
      s.lastClipMadeAt = hit.t; // the judges' min-gap now measures from here too
      addVerdict(s, hit.t, `Clipped: trigger phrase "${hit.phrase}" — no AI check`);
      queueClip(s, { startSec: Math.max(0, hit.t - 30), durationSec: 32, reason: `Trigger phrase: "${hit.phrase}"`, waitForSlot: true })
        .catch(err => { addVerdict(s, hit.t, `Clip failed: ${err.message}`); noteAutoClipFailure(s, null, err); });
    }
  }

  // ── Judging that is due (shared): a queued spike/"clip" check first, else
  // the scheduled check over the recent transcript.
  async function dispatchChecks(s) {
    if (deps.manualExportsOnly) return;
    const segments = listSegments(s);
    const streamClock = Math.max(s.transcribedUpTo || 0, s.levelsDb?.length || 0, s.audioLevelSec || 0, segments.length * 10);
    if (s.pendingAi && streamClock >= s.pendingAi.windowEnd) {
      const pending = s.pendingAi; s.pendingAi = null;
      await aiCheck(s, pending);
    } else if (streamClock - s.lastAiCheckAt >= AI_CHECK_EVERY_SECONDS && streamClock > AI_WINDOW_SECONDS / 2) {
      s.lastAiCheckAt = streamClock;
      await aiCheck(s, { windowStart: Math.max(0, streamClock - AI_WINDOW_SECONDS), windowEnd: streamClock, why: 'scheduled check' });
    }
  }

  // ── The raw audio pipe (PeakCut's engine core) ────────────────────────────
  // ffmpeg's second output is 16 kHz mono s16le on stdout. The samples are
  // the session's master clock: per-second loudness is computed here, and
  // the not-yet-transcribed audio waits in s.audioBuf for the next step.
  function writeWavFile(filePath, pcm) {
    const header = Buffer.alloc(44);
    header.write('RIFF', 0); header.writeUInt32LE(36 + pcm.length, 4); header.write('WAVE', 8);
    header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20);
    header.writeUInt16LE(1, 22); header.writeUInt32LE(AUDIO_SR, 24); header.writeUInt32LE(AUDIO_SR * 2, 28);
    header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34); header.write('data', 36);
    header.writeUInt32LE(pcm.length, 40);
    fs.writeFileSync(filePath, Buffer.concat([header, pcm]));
  }

  // Flush the audio-pipe loudness bucket into s.loudnessHistory as one
  // per-segment aggregate entry (mean-power RMS + peak), mirroring the
  // entries analyzeSegment pushes on the fallback path.
  function flushLoudnessBucket(s) {
    const bucket = s.loudnessBucket;
    s.loudnessBucket = null;
    if (!bucket?.dbs.length) return;
    const meanPower = bucket.dbs.reduce((a, db) => a + Math.pow(10, db / 10), 0) / bucket.dbs.length;
    s.loudnessHistory.push({
      segment: `seg-${String(Math.floor(bucket.start / SEGMENT_SECONDS)).padStart(5, '0')}.ts`,
      at: bucket.start,
      rmsDb: Number((10 * Math.log10(Math.max(meanPower, 1e-9))).toFixed(2)),
      peakDb: Number(Math.max(...bucket.dbs).toFixed(2)),
    });
    if (s.loudnessHistory.length > 600) s.loudnessHistory.splice(0, s.loudnessHistory.length - 600);
  }

  function feedAudio(s, chunk) {
    if (!chunk?.length || s.status !== 'recording') return;
    s.audioPipeSeen = true;
    s.audioBuf = s.audioBuf?.length ? Buffer.concat([s.audioBuf, chunk]) : chunk;
    s.audioTotalBytes += chunk.length;
    const totalSamples = Math.floor(s.audioTotalBytes / 2);
    // Turn every newly completed second into a loudness reading.
    const readySecs = Math.floor(totalSamples / AUDIO_SR);
    while (s.audioLevelSec < readySecs) {
      const secIndex = Math.floor((s.audioStartSec || 0) + s.audioLevelSec);
      const offset = (s.audioLevelSec * AUDIO_SR - s.audioBaseSamples) * 2;
      let sum = 0;
      for (let i = 0; i < AUDIO_SR; i++) {
        const v = s.audioBuf.readInt16LE(offset + i * 2) / 32768;
        sum += v * v;
      }
      const db = sum > 0 ? Math.max(-70, 20 * Math.log10(Math.sqrt(sum / AUDIO_SR))) : -70;
      while (s.levelsDb.length < secIndex) s.levelsDb.push(-70);
      s.levelsDb[secIndex] = Number(db.toFixed(1));
      s.audioLevelSec += 1;
      // Keep the per-segment loudness aggregates (loudnessHistory /
      // lastLoudness in the status payload) populated on this primary
      // path too: they were previously only filled by the per-segment
      // fallback analyser, so on the audio-pipe path they stayed empty
      // and the client's dB readout never showed a value. Same entry
      // shape and ~one-entry-per-segment cadence as analyzeSegment.
      if (!s.loudnessBucket) s.loudnessBucket = { start: secIndex, dbs: [] };
      s.loudnessBucket.dbs.push(db);
      if (s.loudnessBucket.dbs.length >= SEGMENT_SECONDS) flushLoudnessBucket(s);
    }
    if (s.levelsDb.length) {
      const last = s.levelsDb[s.levelsDb.length - 1];
      broadcast('live_status', { sessionId: s.id, status: s.status, elapsedSeconds: publicSession(s).elapsedSeconds, loudness: { at: s.levelsDb.length - 1, rmsDb: last, peakDb: last } });
    }
    watchSpikes(s);
    // Transcribe in ~7-second steps, serialized with everything else.
    const pendingSec = (Math.floor(s.audioTotalBytes / 2) - s.audioBaseSamples) / AUDIO_SR;
    if (pendingSec >= (bounds ? AUDIO_MAX_STEP_SECONDS : AUDIO_STEP_SECONDS) && !s.audioStepBusy) {
      s.audioStepBusy = true;
      s.analysisChain = (s.analysisChain || Promise.resolve())
        .then(() => transcribeStep(s))
        .catch(err => console.warn('Live transcription step failed:', err.message))
        .finally(() => { s.audioStepBusy = false; });
    }
  }

  async function transcribeStep(s, flush = false) {
    let pendingSec = (Math.floor(s.audioTotalBytes / 2) - s.audioBaseSamples) / AUDIO_SR;
    if (pendingSec < 1 || (!flush && pendingSec < AUDIO_STEP_SECONDS)) return;
    if (pendingSec > 120) {
      // ASR is far behind the stream: drop a minute of untranscribed audio
      // rather than letting the pending buffer grow for hours.
      const dropSamples = 60 * AUDIO_SR;
      s.audioBuf = s.audioBuf.subarray(dropSamples * 2);
      s.audioBaseSamples += dropSamples;
      pendingSec -= 60;
      if (!s.lagWarned) { s.lagWarned = true; addVerdict(s, s.audioStartSec + s.audioBaseSamples / AUDIO_SR, 'Live transcription fell behind; skipped 60s of audio to catch up'); }
    }
    const baseSec = (s.audioStartSec || 0) + s.audioBaseSamples / AUDIO_SR;
    const cutSec = flush || bounds ? Math.min(pendingSec, AUDIO_MAX_STEP_SECONDS) : pickQuietCutSecond(s.levelsDb, baseSec, pendingSec);
    const cutSamples = Math.max(1, Math.floor(cutSec * AUDIO_SR));
    const pcm = s.audioBuf.subarray(0, cutSamples * 2);
    const wavPath = path.join(segmentDir(s), `step-${Math.round(baseSec * 10)}.wav`);
    let newCues = [];
    try {
      writeWavFile(wavPath, pcm);
      const asr = await runPythonJson(asrWorkerPath, [wavPath, s.captionLang, 'live-analysis'], 20 * 60 * 1000);
      newCues = (asr.segments || []).map(c => ({ start: baseSec + Number(c.start || 0), end: baseSec + Number(c.end || 0), text: String(c.text || '') })).filter(c => c.text.trim());
    } catch (err) {
      if (!s.asrWarned) { s.asrWarned = true; addVerdict(s, baseSec, 'Live transcription unavailable; peaks use loudness only'); }
    } finally {
      try { fs.rmSync(wavPath, { force: true }); } catch { /* best effort */ }
    }
    // Consume the audio either way: a failed step must not spin forever.
    s.audioBuf = s.audioBuf.subarray(cutSamples * 2);
    if (!s.audioBuf.length) s.audioBuf = Buffer.alloc(0);
    s.audioBaseSamples += cutSamples;
    if (newCues.length) s.transcript.push(...newCues);
    s.transcribedUpTo = Math.max(s.transcribedUpTo, baseSec + cutSec);
    scanTriggers(s, newCues);
    await dispatchChecks(s);
    persist();
  }

  // ── Segment analysis: loudness per second, live transcript, triggers ─────
  async function analyzeSegment(s, seg) {
    // Measure the segment's true duration once; every timestamp derived from
    // this segment (transcript cues, loudness seconds) uses the real start.
    if (!s.segDurations) s.segDurations = {};
    if (!(seg.index in s.segDurations)) s.segDurations[seg.index] = await segmentDuration(seg.filePath);
    const atSec = segStartAt(s, seg.index);
    // 1) Loudness, per second.
    try {
      const series = await measureLoudnessSeries(seg.filePath);
      if (Number.isFinite(series.rmsDb)) {
        s.loudnessHistory.push({ segment: seg.name, at: atSec, rmsDb: Number(series.rmsDb.toFixed(2)), peakDb: Number((series.peakDb ?? -Infinity).toFixed?.(2) ?? series.peakDb) });
        if (s.loudnessHistory.length > 600) s.loudnessHistory.splice(0, s.loudnessHistory.length - 600);
        broadcast('live_status', { sessionId: s.id, status: s.status, elapsedSeconds: publicSession(s).elapsedSeconds, loudness: s.loudnessHistory.at(-1) });
      }
      series.perSecondDb.forEach((db, i) => { s.levelsDb[atSec + i] = db; });
      for (let i = 0; i < s.levelsDb.length; i++) if (s.levelsDb[i] === undefined) s.levelsDb[i] = -70;
    } catch (err) { console.warn(`Loudness failed for ${seg.name}:`, err.message); }

    // 2) Live transcription of this segment (fallback path: only used when
    // the source gave ffmpeg no audio pipe — see poll()).
    try {
      const asr = await runPythonJson(asrWorkerPath, [seg.filePath, s.captionLang, 'live-analysis'], 20 * 60 * 1000);
      const newCues = (asr.segments || []).map(c => ({ start: atSec + Number(c.start || 0), end: atSec + Number(c.end || 0), text: String(c.text || '') })).filter(c => c.text.trim());
      if (newCues.length) {
        s.transcript.push(...newCues);
        s.transcribedUpTo = Math.max(s.transcribedUpTo, atSec + (s.segDurations[seg.index] || SEGMENT_SECONDS));
        scanTriggers(s, newCues);
      }
    } catch (err) {
      if (!s.asrWarned) { s.asrWarned = true; addVerdict(s, atSec, 'Live transcription unavailable; peaks use loudness only'); }
    }

    // 3) Spikes, then any judging that is due.
    watchSpikes(s);
    await dispatchChecks(s);
    persist();
  }

  // ── Twitch chat (anonymous, read-only counting) ───────────────────────────
  function startChat(s) {
    const m = /^https?:\/\/(?:www\.)?twitch\.tv\/([A-Za-z0-9_]+)/.exec(s.url || '');
    if (!m) return;
    const channel = m[1].toLowerCase();
    const connect = () => {
      if (s.status !== 'recording') return;
      let sock;
      try {
        sock = tls.connect(6697, 'irc.chat.twitch.tv', { servername: 'irc.chat.twitch.tv' }, () => {
          sock.write(`NICK justinfan${10000 + Math.floor(Math.random() * 80000)}\r\nJOIN #${channel}\r\n`);
          s.chatOn = true;
        });
      } catch { return; }
      s.chatSocket = sock;
      let rest = '';
      sock.on('data', (chunk) => {
        rest += chunk.toString('utf8');
        let idx;
        while ((idx = rest.indexOf('\r\n')) >= 0) {
          const line = rest.slice(0, idx); rest = rest.slice(idx + 2);
          if (line.startsWith('PING')) { try { sock.write('PONG :tmi.twitch.tv\r\n'); } catch { /* closed */ } }
          else if (line.includes(' PRIVMSG #')) {
            const sec = Math.floor((Date.now() - new Date(s.startedAt).getTime()) / 1000);
            s.chatPerSec[sec] = (s.chatPerSec[sec] || 0) + 1;
            s.chatTotal += 1;
          }
        }
      });
      const retry = () => { s.chatOn = false; if (s.status === 'recording') setTimeout(connect, 10000); };
      sock.on('error', retry);
      sock.on('close', retry);
    };
    connect();
  }

  async function poll(s) {
    if (s.status !== 'recording') return;
    const segments = listSegments(s);
    if (bounds) {
      try {
        let bytes = 0;
        for (const segment of segments) {
          const size = fs.statSync(segment.filePath).size;
          bytes += size;
          const previous = s.segmentBytes.get(segment.index) || 0;
          s.ingestBytes += Math.max(0, size - previous);
          s.segmentBytes.set(segment.index, size);
        }
        try {
          for (const entry of fs.readdirSync(segmentDir(s))) {
            if (!entry.startsWith('work-')) continue;
            for (const f of fs.readdirSync(path.join(segmentDir(s), entry))) {
              try { bytes += fs.statSync(path.join(segmentDir(s), entry, f)).size; } catch {}
            }
          }
        } catch {}
        const sessionTransferLimit = Math.ceil(bounds.kbps * 125 * bounds.seconds * 1.25);
        const wireBytes = bounds.networkBytes() - s.networkStart;
        if (wireBytes < 0n) { await stop(s.id, 'Network counters reset.'); return; }
        if (wireBytes >= BigInt(sessionTransferLimit) || s.ingestBytes >= sessionTransferLimit) { await stop(s.id, 'Recorded media byte limit reached.'); return; }
        if (bytes > bounds.diskBytes) { await stop(s.id, 'Rolling buffer disk limit reached.'); return; }
      } catch {
        await stop(s.id, 'Could not verify recording disk or network usage.');
        return;
      }
    }
    // A segment is "complete" when a newer segment exists (ffmpeg closed it).
    const complete = segments.slice(0, -1);
    // Keep the true-duration time map current either way (one cheap ffprobe
    // per finished segment) — clip assembly reads segment times from it.
    if (!s.segDurations) s.segDurations = {};
    for (const seg of complete) {
      if (!(seg.index in s.segDurations)) {
        try { s.segDurations[seg.index] = await segmentDuration(seg.filePath); } catch { /* nominal length is the fallback */ }
      }
    }
    // Watchdog: if the audio pipe has produced nothing ~25 s in, this
    // source gave ffmpeg no usable audio track — fall back to analysing
    // each finished segment (loudness + transcription) as before.
    if (!s.audioPipeSeen && !s.audioDead && Date.now() - new Date(s.startedAt).getTime() > 25000) s.audioDead = true;
    if (s.audioDead) {
      for (const seg of complete) {
        if (s.processed.has(seg.name)) continue;
        s.processed.add(seg.name);
        // Serialize per session so the live transcript stays in stream order.
        s.analysisChain = (s.analysisChain || Promise.resolve())
          .then(() => analyzeSegment(s, seg))
          .catch(err => console.warn('Segment analysis failed:', err.message));
      }
    }
    // Rolling window cleanup (the session's buffer length), protecting
    // in-use segments — and, on the fallback path, unprocessed ones.
    const newestStart = segments.length ? segStartAt(s, segments.at(-1).index) : 0;
    const keepSec = (s.bufferMin ?? DEFAULT_BUFFER_MIN) * 60;
    for (const seg of segments) {
      const segStart = segStartAt(s, seg.index);
      if (newestStart - segStart > keepSec && !s.inUse.has(seg.name) && (!s.audioDead || s.processed.has(seg.name))) {
        try { fs.unlinkSync(seg.filePath); } catch { /* already gone */ }
        // Prune the per-segment bookkeeping with the file: left alone,
        // these three structures grew for the whole session even though
        // the segment itself was long gone.
        s.processed.delete(seg.name);
        s.segmentBytes?.delete(seg.index);
        if (segStart + (s.segDurations?.[seg.index] || 0) < (s.transcribedUpTo || 0)) delete s.segDurations[seg.index];
      }
    }
    // Transcript cues older than the retained buffer (+ a 2-minute clip
    // lookback) can never be clipped — their segment files are gone — so
    // drop them instead of accumulating the full session's speech.
    if (Array.isArray(s.transcript) && s.transcript.length > 400) {
      const cutoff = newestStart - keepSec - 120;
      s.transcript = s.transcript.filter(c => (c.end ?? c.start ?? 0) >= cutoff);
    }
  }

  // yt-dlp -g answers with one URL per format: YouTube usually gives TWO —
  // a video-only URL and an audio-only URL. Taking only one line (or mapping
  // streams by fixed input positions) records the wrong thing or kills
  // ffmpeg outright ("Failed to set value '0:v:0' for option 'map'" when the
  // kept URL has no video). So: probe every resolved URL for the stream
  // types it carries, feed ALL of them to ffmpeg as inputs, and let
  // ffmpeg's own stream selection pick the best video + audio across them —
  // the behaviour the pre-pipe engine relied on.
  async function probeMediaInputs(urls) {
    let hasVideo = false, hasAudio = false, probed = false;
    for (const u of urls) {
      try {
        const { stdout } = await execFileP('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type',
          '-of', 'default=noprint_wrappers=1:nokey=1', u], 45000, 32 * 1024 * 1024, undefined, childEgressEnv());
        const types = stdout.split(/\r?\n/).map(x => x.trim());
        if (types.includes('video')) hasVideo = true;
        if (types.includes('audio')) hasAudio = true;
        probed = true;
      } catch { /* unprobeable URL: stay optimistic, like the old engine */ }
    }
    if (!probed) return { hasVideo: true, hasAudio: true };
    return { hasVideo, hasAudio };
  }

  async function resolveMediaInputs(url) {
    const format = bounds ? `best[tbr<=${bounds.kbps}][vcodec!=none][acodec!=none]`
      : 'best[height>=720][height<=1080][vcodec!=none][acodec!=none]/bestvideo[height<=1080]+bestaudio/best';
    const rawUrls = (await runYtDlp(['-g', '-f', format, '-S', bounds ? 'br' : 'res:1080,fps,br',
      '--no-playlist', '--no-warnings', url], 90000, Boolean(bounds))).split(/\r?\n/).filter(Boolean);
    if (!rawUrls.length) throw new Error('yt-dlp could not resolve a playable stream URL for that link.');
    const urls = bounds
      ? await Promise.all(rawUrls.map(u => bounds.validateMediaUrl(u)))
      : await Promise.all(rawUrls.map(u => wrapTwitchPlaylistUrl(u)));
    const kinds = await probeMediaInputs(urls);
    if (!kinds.hasVideo) throw new Error('yt-dlp resolved that stream without a video track, so there is nothing to clip. Try the stream link again in a moment.');
    return { urls, hasAudio: kinds.hasAudio };
  }

  // ── Session lifecycle ──────────────────────────────────────────────────────
  // Spawn the ffmpeg ingest for a session. startNumber continues the segment
  // numbering when a recording is resumed after a restart.
  // One cleanup for every ingest-death path: the poll timer, the bounded
  // deadline and the chat socket must all die with the recorder, and the
  // process handle must be released — the bounded single-session guard
  // reads a leftover handle as "still running" and would block every
  // future start.
  function onIngestEnded(s) {
    clearInterval(s.timer);
    if (s.deadline) { clearTimeout(s.deadline); s.deadline = null; }
    if (s.chatSocket) { try { s.chatSocket.destroy(); } catch {} s.chatSocket = null; }
    s.chatOn = false;
    s.proc = null;
  }

  // Remove a session directory, tolerating the short window in which Windows
  // still holds handles to a child process's just-closed files.
  async function removeDirWithRetry(dir, attempts = 8, delayMs = 250) {
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try { fs.rmSync(dir, { recursive: true, force: true }); return true; }
      catch (error) {
        if (attempt === attempts) {
          console.warn(`Live segment cleanup deferred (${error.code || error.message}).`);
          return false;
        }
        await new Promise(resolve => setTimeout(resolve, delayMs));
      }
    }
    return false;
  }

  function beginIngest(s, mediaUrls, startNumber) {
    fs.mkdirSync(segmentDir(s), { recursive: true });
    if (s.audioStartSec == null) s.audioStartSec = startNumber > 0 ? segStartAt(s, startNumber) : 0;
    const segPattern = path.join(segmentDir(s), 'seg-%05d.ts');
    // Two outputs (PeakCut-style): the video buffer as stream-copy segments,
    // and — when the source has audio — the audio again as raw 16 kHz mono
    // on stdout, the pipe that drives per-second loudness and the
    // ~7-second transcription steps. No -map anywhere: ffmpeg selects the
    // best streams across all inputs itself (-vn keeps the pipe audio-only).
    // With no audio track at all, poll()'s watchdog falls back to
    // per-segment analysis.
    const args = ['-y'];
    for (const u of mediaUrls) args.push('-i', u);
    args.push('-c', 'copy', '-f', 'segment',
      '-segment_time', String(SEGMENT_SECONDS), '-segment_format', 'mpegts', '-reset_timestamps', '1');
    if (startNumber > 0) args.push('-segment_start_number', String(startNumber));
    args.push(segPattern);
    if (s.hasAudioPipe !== false) args.push('-vn', '-ac', '1', '-ar', String(AUDIO_SR), '-f', 's16le', 'pipe:1');
    else s.audioDead = true;
    const proc = spawn('ffmpeg', args, { windowsHide: true, env: childEgressEnv() });
    if (bounds) {
      s.deadline = setTimeout(() => stop(s.id, 'Live session time limit reached.').catch(() => {}),
        bounds.seconds * 1000);
      s.deadline.unref();
      proc.once('close', () => clearTimeout(s.deadline));
    }
    try { if (proc && proc.pid) os.setPriority(proc.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch {}
    s.proc = proc;
    proc.stdout.on('data', d => feedAudio(s, d));
    proc.stdout.on('end', () => { if (s.status === 'recording') s.audioDead = true; });
    // Bounded stderr tail (never unbounded): enough to hold the banner
    // plus the terminal error lines, which are what diagnose an ingest
    // death. Sanitized before it is surfaced anywhere.
    let stderrTail = '';
    proc.stderr.on('data', d => { stderrTail = (stderrTail + d.toString()).slice(-8000); });
    proc.on('error', err => {
      if (s.status !== 'recording') return;
      s.status = 'error'; s.error = `ffmpeg failed to start: ${err.message}`;
      onIngestEnded(s);
      broadcast('live_error', { sessionId: s.id, error: s.error }); persist();
    });
    // 'close', not 'exit': stdio is fully flushed by then, so the final
    // stderr lines (the actual cause) cannot be lost to a pipe race.
    proc.on('close', (code, signal) => {
      if (s.status !== 'recording') return;
      s.status = 'error';
      s.ffmpegStderr = sanitizeFfmpegStderr(stderrTail) || null;
      s.error = `Recording stopped unexpectedly (ffmpeg exit ${code ?? signal ?? 'unknown'}).`
        + (s.ffmpegStderr ? ` ${s.ffmpegStderr}` : '');
      console.warn(`Live ingest ffmpeg died (session ${s.id}, exit ${code ?? signal ?? 'unknown'}): ${s.ffmpegStderr || '(no stderr)'}`);
      onIngestEnded(s);
      broadcast('live_error', { sessionId: s.id, error: s.error }); persist();
    });
    s.timer = setInterval(() => poll(s).catch(err => console.warn('Live poll failed:', err.message)), 5000);
  }

  // Restart recovery: clips that died mid-render are re-rendered from the
  // surviving buffer; if the same stream is still live, recording resumes
  // into the same session with the segment numbering continued.
  async function recoverSession(s) {
    s.recoveryAttempted = true; persist();
    for (const old of (s.clips || []).filter(c => c.status === 'processing')) {
      if (old.recap) {
        old.status = 'failed';
        old.error = 'Server restarted while this recap was rendering — build it again from the session.';
        continue;
      }
      const segs = listSegments(s);
      const covered = segs.length
        && segStartAt(s, segs[0].index) <= old.startSec
        && segEndAt(s, segs.at(-1).index) >= old.startSec + (old.duration || 0);
      old.status = 'failed';
      if (covered) {
        old.error = 'Server restarted while this clip was rendering — it has been re-queued.';
        queueClip(s, { startSec: old.startSec, durationSec: old.duration, score: old.score ?? null,
                       reason: `${old.reason || 'Live clip'} (recovered after restart)`, sponsor: old.sponsor || null, waitForSlot: true })
          .catch(err => { old.error = `Re-queued clip failed: ${err.message}`; persist(); broadcast('live_error', { sessionId: s.id, clipId: old.id, error: err.message }); });
      } else {
        old.error = 'Server restarted while this clip was rendering, and its part of the buffer is no longer on disk.';
      }
    }
    persist();
    try {
      const info = await runYtDlp(['--no-playlist', '--no-warnings', '--print', '%(title)s', '--print', '%(is_live)s', '--print', '%(id)s', s.url], 90000);
      const [, isLiveRaw = '', streamId = ''] = info.split(/\r?\n/);
      if (/^false$/i.test(isLiveRaw.trim())) {
        s.error = 'Server restarted; this stream is no longer live, so recording was not resumed.';
        s.status = 'error'; s.endedAt = new Date().toISOString();
        persist(); return;
      }
      if (s.streamId && streamId && streamId.trim() !== s.streamId) {
        s.error = 'Server restarted; the channel is live again but with a different stream, so the old session was not resumed.';
        s.status = 'error'; s.endedAt = new Date().toISOString();
        persist(); return;
      }
      let media;
      try { media = await resolveMediaInputs(s.url); }
      catch {
        s.error = 'Server restarted; could not re-resolve the stream to resume recording.';
        s.status = 'error'; s.endedAt = new Date().toISOString();
        persist(); return;
      }
      const existing = listSegments(s);
      existing.forEach(seg => s.processed.add(seg.name));
      const nextIndex = existing.length ? existing.at(-1).index + 1 : 0;
      s.status = 'recording'; s.error = null; s.endedAt = null;
      s.hasAudioPipe = media.hasAudio;
      startChat(s);
      beginIngest(s, media.urls, nextIndex);
      addVerdict(s, Math.round(segStartAt(s, nextIndex)), 'Recording resumed after a server restart');
      broadcast('live_status', { sessionId: s.id, status: 'recording', title: s.title });
      persist();
    } catch (err) {
      s.error = `Server restarted; the resume check failed (${String(err.message).slice(0, 120)})`;
      s.status = 'error'; s.endedAt = new Date().toISOString();
      persist();
    }
  }

  async function start(opts) {
    if (!bounds) return startRecording(opts);
    if (starting || [...sessions.values()].some(s => s.status === 'recording' || s.proc?.exitCode === null && !s.proc?.signalCode)) {
      throw new Error('A bounded live session is already running.');
    }
    starting = true;
    try {
      const networkStart = bounds.networkBytes();
      await bounds.validateMediaUrl(validateBoundedMediaUrl(normalizeLiveUrl(String(opts.url || '').trim())));
      // Reserve only after startRecording's probes succeed (ffmpeg present,
      // stream actually live, media resolved): reservations are never
      // refunded, so a failed start must not burn a full session of quota.
      return await startRecording(opts, networkStart, () => bounds.reserve({
        seconds: bounds.seconds + 300,
        bytes: Math.ceil(bounds.kbps * 125 * bounds.seconds * 1.25),
      }));
    } finally {
      starting = false;
    }
  }

  async function startRecording(opts, networkStart, onProbed) {
    const url = (bounds ? validateBoundedMediaUrl : validateStreamUrl)(normalizeLiveUrl(String(opts.url || '').trim()));
    // Fail cleanly and early when the toolchain is missing.
    try { await execFileP('ffmpeg', ['-version'], 15000); } catch { throw new Error('ffmpeg is not available on this machine, so live recording cannot start.'); }
    let title, isLiveRaw, streamId, media;
    if (deps.resolveControlledFixture) {
      ({ title, streamId, media } = await deps.resolveControlledFixture(url));
    } else {
      // Circuit breaker: a source that keeps refusing resolution is not
      // retried until its cooldown expires (see createResolveBreaker).
      const blockedMs = resolveBreaker.blockedFor(url);
      if (blockedMs > 0) {
        throw new Error(`That source has failed to resolve repeatedly, so Clipvoro is pausing retries for about ${Math.max(1, Math.ceil(blockedMs / 60000))} more minute(s) instead of hammering it. Try again later.`);
      }
      let info;
      try {
        info = await runYtDlp(['--no-playlist', '--no-warnings', '--print', '%(title)s', '--print', '%(is_live)s', '--print', '%(id)s', url], 90000, Boolean(bounds));
      } catch (err) { resolveBreaker.recordFailure(url); throw err; }
      [title = 'Live stream', isLiveRaw = '', streamId = ''] = info.split(/\r?\n/);
      if (/^false$/i.test(isLiveRaw.trim())) {
        // The platform answered — not a resolution failure, no backoff.
        resolveBreaker.recordSuccess(url);
        throw new Error('That link is not a live stream right now (yt-dlp reports is_live=false). Paste a link to a stream that is currently live.');
      }
      try { media = await resolveMediaInputs(url); }
      catch (err) {
        resolveBreaker.recordFailure(url);
        throw new Error(err.message.startsWith('yt-dlp') ? err.message : `Could not resolve a playable stream URL: ${err.message.slice(-400)}`);
      }
      resolveBreaker.recordSuccess(url);
    }

    if (onProbed) onProbed();
    const id = `${Date.now().toString(36)}${createHash('md5').update(url + Date.now()).digest('hex').slice(0, 6)}`;
    const s = {
      id, url, owner: bounds ? opts.owner : null, title: title || 'Live stream', status: 'recording', startedAt: new Date().toISOString(), endedAt: null,
      creatorId: opts.creatorId || null, creatorName: opts.creatorName || null, autoMode: !!opts.autoMode,
      frameLayout: String(opts.frameLayout || 'stream_only'),
      captionLayout: String(opts.captionLayout || (opts.frameLayout === 'split' ? 'middle' : 'bottom')),
      captionLang: (opts.captionLang === 'english' || opts.captionLang === 'hinglish' || /^[a-z]{2,3}$/.test(String(opts.captionLang || ''))) ? String(opts.captionLang).toLowerCase() : 'hinglish',
      captionStyle: String(opts.captionStyle || 'hormozi').slice(0, 40),
      sensitivity: clamp(opts.sensitivity, 0, 100, 60),
      clipSeconds: clamp(opts.clipSeconds, 15, 90, 45),
      transcribePeaks: !!opts.transcribePeaks,
      clipsPerHour: clamp(opts.clipsPerHour, 1, 60, 4),
      minGapMin: clamp(opts.minGapMin, 0, 60, 2),
      bufferMin: bounds ? (bounds.bufferMin ?? DEFAULT_BUFFER_MIN) : clamp(opts.bufferMin, 5, 120, DEFAULT_BUFFER_MIN),
      decideMode: opts.decideMode === 'either' ? 'either' : 'both',
      mustClipMin: clamp(opts.mustClipMin, 0, 240, 0),
      triggerWords: String(opts.triggerWords ?? 'clip it, clip that').slice(0, 200),
      triggerPhrases: parseTriggerPhrases(opts.triggerWords),
      lastClipWallAt: Date.now(), lastTriggerAt: -999,
      autoClipTimes: [],
      peaks: [], clips: [], loudnessHistory: [], error: null,
      proc: null, timer: null, processed: new Set(), inUse: new Map(), clipChain: Promise.resolve(), analysisChain: Promise.resolve(), segDurations: {},
      streamId: streamId || null,
      levelsDb: [], transcript: [], transcribedUpTo: 0, chatPerSec: {}, chatTotal: 0, chatOn: false, chatSocket: null,
      spike: null, pendingAi: null, lastSpikeAt: -999, lastAiCheckAt: 0, lastClipMadeAt: -999, lastSaidAt: -999,
      verdicts: [], spikes: 0, asrWarned: false,
      audioBuf: Buffer.alloc(0), audioTotalBytes: 0, audioBaseSamples: 0, audioLevelSec: 0, audioStartSec: 0,
      audioPipeSeen: false, audioDead: false, audioStepBusy: false, lagWarned: false,
      hasAudioPipe: media.hasAudio,
      segmentBytes: new Map(), ingestBytes: 0, networkStart,
    };
    sessions.set(id, s);
    startChat(s);
    beginIngest(s, media.urls, 0);
    persist();
    broadcast('live_status', { sessionId: id, status: 'recording', title: s.title });
    return publicSession(s);
  }

  async function stop(sessionId, reason) {
    const s = sessions.get(sessionId);
    if (!s) throw new Error('Live session not found.');
    if (s.status === 'recording') {
      s.elapsedSeconds = Math.floor((Date.now() - new Date(s.startedAt).getTime()) / 1000);
      s.status = 'ended'; s.endedAt = new Date().toISOString();
      clearInterval(s.timer);
      clearTimeout(s.deadline);
      if (reason) s.error = reason;
      const recorder = s.proc;
      const recordingClosed = bounds && recorder && recorder.exitCode === null && recorder.signalCode === null
        ? new Promise(resolve => recorder.once('close', resolve)) : Promise.resolve();
      try { recorder?.kill('SIGTERM'); } catch { /* already gone */ }
      if (bounds && recorder && recorder.exitCode === null) {
        const killTimer = setTimeout(() => {
          if (recorder.exitCode === null) try { recorder.kill('SIGKILL'); } catch {}
        }, 3000);
        killTimer.unref();
        recorder.once('close', () => clearTimeout(killTimer));
      }
      try { s.chatSocket?.destroy(); } catch { /* already gone */ }
      s.chatOn = false;
      // Flush whatever audio is still waiting so the saved transcript is
      // complete (no new AI checks are started after a user stop).
      if (!bounds && s.audioPipeSeen && !s.audioDead) {
        s.analysisChain = (s.analysisChain || Promise.resolve())
          .then(() => transcribeStep(s, true))
          .catch(err => console.warn('Final transcription flush failed:', err.message));
      }
      if (bounds) {
        // Windows can still hold the just-closed segment file for a moment, so
        // a single rmSync throws EBUSY. This used to run in a floating promise
        // where that rejection was unhandled (a process-killing crash in
        // production). Retry briefly and never leave the promise rejected.
        void Promise.allSettled([recordingClosed, s.analysisChain, s.clipChain]).then(async () => {
          await removeDirWithRetry(segmentDir(s));
          s.audioBuf = Buffer.alloc(0);
          s.segmentBytes?.clear();
        }).catch(error => console.warn('Live segment cleanup failed:', error.message));
      }
      persist();
      pruneEndedSessions();
      persist();
      broadcast('live_status', { sessionId: s.id, status: 'ended' });
    }
    return publicSession(s);
  }

  async function manualClip(sessionId, seconds, signal) {
    const s = sessions.get(sessionId);
    if (!s) throw new Error('Live session not found.');
    const secs = clamp(seconds, 15, 90, s.clipSeconds);
    const segments = listSegments(s);
    if (segments.length < 2) throw new Error('Not enough of the stream has been recorded yet — wait for at least two segments.');
    const totalSec = segStartAt(s, segments.at(-1).index); // start of the last (still-recording) segment, on the true time map
    const startSec = Math.max(0, totalSec - secs);
    return queueClip(s, { startSec, durationSec: secs, signal, reason: `Manual clip of the last ${secs}s` });
  }

  async function clipPeak(sessionId, peakId, signal) {
    const s = sessions.get(sessionId);
    if (!s) throw new Error('Live session not found.');
    const peak = s.peaks.find(p => p.id === peakId);
    if (!peak) throw new Error('Peak not found.');
    peak.status = 'clipping'; persist();
    const clip = await queueClip(s, { startSec: Math.max(0, peak.at - 5), durationSec: s.clipSeconds, score: peak.score, reason: peak.reason, signal });
    peak.status = clip.status === 'ready' ? 'clipped' : 'clip-failed'; peak.clipId = clip.id; persist();
    return clip;
  }

  // ── Auto-watch (PeakCut-style): record a channel the moment it goes live ──
  const watchFile = path.join(dataDir, 'live-watch.json');
  let watchlist = [];
  try { if (fs.existsSync(watchFile)) watchlist = JSON.parse(fs.readFileSync(watchFile, 'utf8')); } catch { watchlist = []; }
  function persistWatch() {
    try {
      if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(watchFile, JSON.stringify(watchlist, null, 2));
    } catch (err) { console.warn('Could not persist watchlist:', err.message); }
  }
  function addWatch(rawUrl) {
    const url = validateStreamUrl(normalizeLiveUrl(String(rawUrl || '').trim()));
    if (watchlist.some(w => w.url === url)) throw new Error('That channel is already on the watchlist.');
    const w = { id: `watch-${Date.now().toString(36)}`, url, addedAt: new Date().toISOString(), lastState: 'waiting' };
    watchlist.unshift(w); persistWatch();
    return w;
  }
  function removeWatch(id) {
    const before = watchlist.length;
    watchlist = watchlist.filter(w => w.id !== id);
    if (watchlist.length === before) throw new Error('Watch entry not found.');
    persistWatch();
    return { ok: true };
  }
  function listWatch() {
    return watchlist.map(w => {
      const active = [...sessions.values()].find(x => x.url === w.url && x.status === 'recording');
      return { ...w, state: active ? 'recording' : w.lastState, sessionId: active?.id || null };
    });
  }
  let watchBusy = false;
  async function pollWatch() {
    if (watchBusy) return;
    watchBusy = true;
    try {
      for (const w of watchlist) {
        const active = [...sessions.values()].find(x => x.url === w.url && x.status === 'recording');
        if (active) { w.lastState = 'recording'; continue; }
        if (w.lastState === 'recording') w.lastState = 'waiting';
        // Circuit breaker: skip sources in resolution cooldown instead of
        // probing a refusing platform every minute, forever.
        if (resolveBreaker.blockedFor(w.url) > 0) continue;
        let out;
        try {
          out = await runYtDlp(['--no-playlist', '--no-warnings', '--print', '%(is_live)s', w.url], 45000);
          resolveBreaker.recordSuccess(w.url);
        } catch { resolveBreaker.recordFailure(w.url); continue; }
        if (/^true$/i.test(out.trim())) {
          try {
            await start({ url: w.url, captionLang: 'hinglish', captionStyle: 'hormozi', sensitivity: 60, clipSeconds: 45, clipsPerHour: 4, minGapMin: 2, autoMode: true });
            w.lastState = 'recording';
          } catch { /* could not start — start() applies its own backoff accounting */ }
        }
      }
      if (watchlist.length) persistWatch();
      await pollCreators();
    } finally { watchBusy = false; }
  }
  const watchTimer = deps.enableWatch === false ? null : setInterval(() => { pollWatch().catch(() => {}); }, 60000);
  watchTimer?.unref?.();

  // ── Creators (PeakCut's model): save a creator once — every channel they
  // stream on, their own clipping settings, optional auto-record — instead
  // of pasting a fresh link for every session.
  const creatorsFile = path.join(dataDir, 'creators.json');
  let creators = [];
  try { if (fs.existsSync(creatorsFile)) creators = JSON.parse(fs.readFileSync(creatorsFile, 'utf8')); } catch { creators = []; }
  const channelState = new Map(); // channel url -> { live, checkedAt }
  function persistCreators() {
    try {
      if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(creatorsFile, JSON.stringify(creators, null, 2));
    } catch (err) { console.warn('Could not persist creators:', err.message); }
  }
  function platformOf(url) {
    if (/twitch\.tv/i.test(url)) return 'Twitch';
    if (/kick\.com/i.test(url)) return 'Kick';
    return 'YouTube';
  }
  function deriveCreatorName(url) {
    const tw = /twitch\.tv\/([A-Za-z0-9_]+)/i.exec(url); if (tw) return tw[1];
    const kk = /kick\.com\/([A-Za-z0-9_]+)/i.exec(url); if (kk) return kk[1];
    const yt = /youtube\.com\/@([A-Za-z0-9_.-]+)/i.exec(url); if (yt) return yt[1];
    return 'Creator';
  }
  function cleanCreatorSettings(raw = {}) {
    return {
      captionLang: ['english', 'hinglish'].includes(raw.captionLang) ? raw.captionLang : 'hinglish',
      captionStyle: String(raw.captionStyle || 'hormozi').slice(0, 40),
      clipSeconds: clamp(raw.clipSeconds, 15, 90, 45),
      clipsPerHour: clamp(raw.clipsPerHour, 1, 60, 4),
      minGapMin: clamp(raw.minGapMin, 0, 60, 2),
      sensitivity: clamp(raw.sensitivity, 0, 100, 60),
      bufferMin: clamp(raw.bufferMin, 5, 120, DEFAULT_BUFFER_MIN),
      decideMode: raw.decideMode === 'either' ? 'either' : 'both',
      mustClipMin: clamp(raw.mustClipMin, 0, 240, 0),
      triggerWords: String(raw.triggerWords ?? 'clip it, clip that').slice(0, 200),
    };
  }
  function publicCreator(c) {
    const active = [...sessions.values()].find(x => x.creatorId === c.id && x.status === 'recording');
    return {
      id: c.id, name: c.name, autoRecord: !!c.autoRecord, recordFrom: c.recordFrom || null,
      settings: c.settings, createdAt: c.createdAt,
      channels: (c.channels || []).map(url => ({ url, platform: platformOf(url), live: channelState.get(url)?.live ?? null })),
      live: (c.channels || []).some(url => channelState.get(url)?.live),
      activeSessionId: active?.id || null,
    };
  }
  function listCreators() { return creators.map(publicCreator); }
  function getCreator(id) {
    const c = creators.find(x => x.id === id);
    if (!c) throw new Error('Creator not found.');
    return c;
  }
  function addCreator({ url, name }) {
    const clean = validateStreamUrl(normalizeLiveUrl(String(url || '').trim()));
    const owner = creators.find(c => (c.channels || []).includes(clean));
    if (owner) throw new Error(`That channel already belongs to ${owner.name}.`);
    const c = {
      id: `creator-${Date.now().toString(36)}${createHash('md5').update(clean + Date.now()).digest('hex').slice(0, 5)}`,
      name: String(name || '').trim().slice(0, 60) || deriveCreatorName(clean),
      channels: [clean], recordFrom: clean, autoRecord: false,
      settings: cleanCreatorSettings(), createdAt: new Date().toISOString(),
    };
    creators.unshift(c); persistCreators();
    return publicCreator(c);
  }
  function addCreatorChannel(id, url) {
    const c = getCreator(id);
    const clean = validateStreamUrl(normalizeLiveUrl(String(url || '').trim()));
    const owner = creators.find(x => (x.channels || []).includes(clean));
    if (owner) throw new Error(`That channel already belongs to ${owner.name}.`);
    c.channels.push(clean);
    if (!c.recordFrom) c.recordFrom = clean;
    persistCreators();
    return publicCreator(c);
  }
  function removeCreatorChannel(id, url) {
    const c = getCreator(id);
    c.channels = (c.channels || []).filter(u => u !== url);
    if (c.recordFrom === url) c.recordFrom = c.channels[0] || null;
    persistCreators();
    return publicCreator(c);
  }
  function updateCreator(id, patch = {}) {
    const c = getCreator(id);
    if (patch.name != null) c.name = String(patch.name).trim().slice(0, 60) || c.name;
    if (patch.autoRecord != null) c.autoRecord = !!patch.autoRecord;
    if (patch.recordFrom != null && (c.channels || []).includes(patch.recordFrom)) c.recordFrom = patch.recordFrom;
    if (patch.settings) c.settings = cleanCreatorSettings({ ...c.settings, ...patch.settings });
    persistCreators();
    return publicCreator(c);
  }
  function removeCreator(id) {
    const before = creators.length;
    creators = creators.filter(c => c.id !== id);
    if (creators.length === before) throw new Error('Creator not found.');
    persistCreators();
    return { ok: true };
  }
  async function channelIsLive(url) {
    try {
      // 1. Ultra-fast direct HTTP probe (no bot-wall, zero delay)
      const u = String(url || '').toLowerCase();
      if (u.includes('youtube.com') || u.includes('youtu.be')) {
        let liveUrl = url;
        if (!liveUrl.includes('/live') && !liveUrl.includes('watch?v=')) {
          liveUrl = liveUrl.replace(/\/+$/, '') + '/live';
        }
        try {
          const res = await fetchGuarded(liveUrl, {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36' },
            timeoutMs: 8000,
          });
          const html = res.text;
          const isLive = html.includes('"isLive":true') || (res.url.includes('/watch?v=') && !html.includes('LIVE_STREAM_OFFLINE') && !html.includes('"isUpcoming":true'));
          channelState.set(url, { live: isLive, checkedAt: Date.now() });
          return isLive;
        } catch { /* fallback */ }
      } else if (u.includes('twitch.tv')) {
        try {
          const res = await fetchGuarded(url, {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36' },
            timeoutMs: 8000,
          });
          const html = res.text;
          const isLive = html.includes('"isLiveBroadcast":true') || html.includes('"status":"live"');
          channelState.set(url, { live: isLive, checkedAt: Date.now() });
          return isLive;
        } catch { /* fallback */ }
      } else if (u.includes('kick.com')) {
        try {
          const slug = u.split('kick.com/')[1]?.split('/')[0]?.split('?')[0];
          if (slug) {
            const res = await fetchGuarded(`https://kick.com/api/v2/channels/${slug}`, {
              headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
              timeoutMs: 8000,
            });
            if (res.status >= 200 && res.status < 300) {
              const data = JSON.parse(res.text);
              const isLive = !!data.livestream;
              channelState.set(url, { live: isLive, checkedAt: Date.now() });
              return isLive;
            }
          }
        } catch { /* fallback */ }
      }

      // 2. yt-dlp fallback — skipped entirely while the breaker has this
      // URL in cooldown; the last known state (or "not live") is returned.
      if (resolveBreaker.blockedFor(url) > 0) {
        return channelState.get(url)?.live || false;
      }
      const out = await runYtDlp(['--no-playlist', '--no-warnings', '--print', '%(is_live)s', url], 30000);
      resolveBreaker.recordSuccess(url);
      const live = /^true$/i.test(out.trim());
      channelState.set(url, { live, checkedAt: Date.now() });
      return live;
    } catch { resolveBreaker.recordFailure(url); channelState.set(url, { live: false, checkedAt: Date.now() }); return false; }
  }
  async function recordCreator(id) {
    const c = getCreator(id);
    const candidates = [c.recordFrom, ...(c.channels || []).filter(u => u !== c.recordFrom)].filter(Boolean);
    if (!candidates.length) throw new Error(`${c.name} has no channels yet — add one first.`);
    for (const url of candidates) {
      if (await channelIsLive(url)) {
        return start({ url, ...c.settings, creatorId: c.id, creatorName: c.name, autoMode: true });
      }
    }
    throw new Error(`None of ${c.name}'s channels are live right now.`);
  }
  async function pollCreators() {
    if (!creators.length) return;
    let checked = 0;
    for (const c of creators) {
      const candidates = [c.recordFrom, ...(c.channels || []).filter(u => u !== c.recordFrom)].filter(Boolean);
      for (const url of candidates) {
        if (checked >= 12) break;
        checked++;
        await channelIsLive(url);
      }
      if (!c.autoRecord) continue;
      const already = [...sessions.values()].some(x => x.status === 'recording' && (x.creatorId === c.id || candidates.includes(x.url)));
      if (already) continue;
      const liveUrl = candidates.find(u => channelState.get(u)?.live);
      if (liveUrl) {
        try { await start({ url: liveUrl, ...c.settings, creatorId: c.id, creatorName: c.name, autoMode: true }); }
        catch { /* could not start (tools missing, resolve failed) — try again next minute */ }
      }
    }
  }

  // ── Paid clip requests: fans pay, their name goes on the clip ──────────
  const requestsFile = path.join(dataDir, 'live-requests.json');
  let requests = [];
  try { if (fs.existsSync(requestsFile)) requests = JSON.parse(fs.readFileSync(requestsFile, 'utf8')); } catch { requests = []; }
  function persistRequests() {
    try {
      if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(requestsFile, JSON.stringify(requests, null, 2));
    } catch (err) { console.warn('Could not persist live requests:', err.message); }
  }
  function addRequest({ name, amount, message, seconds, sessionId }) {
    const clean = String(name || '').trim().slice(0, 40);
    if (!clean) throw new Error('The fan’s name is required.');
    const r = {
      id: `req-${Date.now().toString(36)}`,
      name: clean,
      amount: Math.max(0, Math.round(Number(amount) || 0)),
      message: String(message || '').trim().slice(0, 140),
      seconds: clamp(seconds, 15, 90, 45),
      sessionId: sessionId || null,
      status: 'waiting', clipId: null,
      createdAt: new Date().toISOString(),
    };
    requests.unshift(r); persistRequests();
    return r;
  }
  function listRequests() {
    const earned = requests.filter(r => r.status === 'paid' || r.status === 'clipped').reduce((sum, r) => sum + (r.amount || 0), 0);
    return { requests, earned };
  }
  function setRequestPaid(id) {
    const r = requests.find(x => x.id === id);
    if (!r) throw new Error('Request not found.');
    if (r.status === 'waiting') { r.status = 'paid'; persistRequests(); }
    return r;
  }
  function dismissRequest(id) {
    const before = requests.length;
    requests = requests.filter(x => x.id !== id);
    if (requests.length === before) throw new Error('Request not found.');
    persistRequests();
    return { ok: true };
  }
  async function clipRequest(id) {
    const r = requests.find(x => x.id === id);
    if (!r) throw new Error('Request not found.');
    const s = (r.sessionId && sessions.get(r.sessionId)) || [...sessions.values()].find(x => x.status === 'recording');
    if (!s || s.status !== 'recording') throw new Error('No live session is recording — start live clipping first, then make the sponsored clip.');
    const segments = listSegments(s);
    if (segments.length < 2) throw new Error('Not enough of the stream has been recorded yet — wait for at least two segments.');
    const totalSec = segStartAt(s, segments.at(-1).index);
    const startSec = Math.max(0, totalSec - r.seconds);
    const clip = await queueClip(s, { startSec, durationSec: r.seconds, reason: `Paid clip request by ${r.name}`, sponsor: r.name });
    r.status = clip.status === 'ready' ? 'clipped' : r.status;
    r.clipId = clip.id; persistRequests();
    return { request: r, clip };
  }

  // ── Stream Recap: auto-montage of the session's best clips ─────────────
  // No current clipping tool builds this automatically (Powder's AutoMontage
  // died with Powder). Takes up to 6 ready clips, trims each to 12s with
  // fade in/out, adds a title card when a font is available, concatenates.
  async function buildRecap(s, clip, picks) {
    const workDir = path.join(segmentDir(s), `work-${clip.id}`);
    try {
      fs.mkdirSync(workDir, { recursive: true });
      const parts = [];
      const font = ['C:/Windows/Fonts/arialbd.ttf', 'C:/Windows/Fonts/arial.ttf', '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf', '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'].find(f => fs.existsSync(f));
      if (font) {
        const title = (s.title || 'Stream Highlights').replace(/[':\\[\]]/g, ' ').slice(0, 60).trim() || 'Stream Highlights';
        const card = path.join(workDir, 'title.mp4');
        const escFont = font.replace(/\\/g, '/').replace(/:/g, '\\:');
        try {
          await execFileP('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=0x12161C:s=1080x1920:r=30:d=2', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',
            '-vf', `drawtext=fontfile='${escFont}':text='${title}':fontcolor=white:fontsize=64:x=(w-text_w)/2:y=(h-text_h)/2`,
            '-t', '2', ...getH264EncoderArgs('4000k'), '-c:a', 'aac', '-shortest', card], 120000);
          if (fs.existsSync(card)) parts.push(card);
        } catch { /* title card is best-effort */ }
      }
      let totalSec = parts.length ? 2 : 0;
      for (let i = 0; i < picks.length; i++) {
        const src = path.join(exportsDir, picks[i].filename);
        if (!fs.existsSync(src)) continue;
        const part = path.join(workDir, `part-${i}.mp4`);
        await execFileP('ffmpeg', ['-y', '-i', src, '-t', '12',
          '-vf', 'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,fps=30,fade=t=in:st=0:d=0.3,fade=t=out:st=11.6:d=0.4,format=yuv420p',
          '-af', 'aresample=48000,afade=t=in:st=0:d=0.3,afade=t=out:st=11.6:d=0.4',
          ...getH264EncoderArgs('5000k'), '-c:a', 'aac', '-b:a', '160k', part], 600000);
        parts.push(part); totalSec += 12;
      }
      if (parts.length < 2) throw new Error('Not enough finished clip files were found on disk to build the recap.');
      const listFile = path.join(workDir, 'concat.txt');
      fs.writeFileSync(listFile, parts.map(p => `file '${p.replace(/'/g, "'\\''")}'`).join('\n'));
      const filename = `${clip.id}.mp4`;
      const outputPath = path.join(exportsDir, filename);
      await execFileP('ffmpeg', ['-y', '-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', '-movflags', '+faststart', outputPath], 600000);
      clip.duration = totalSec;
      clip.downloadUrl = `/exports/${filename}`;
      clip.filename = filename;
      try { clip.driveFile = await driveUpload(outputPath); } catch (e) { clip.driveError = e.message; }
      clip.status = 'ready';
      deps.onMediaCreated?.(filename, s.owner || null, 'recap');
      broadcast('clip_ready', { sessionId: s.id, clip });
    } catch (err) {
      clip.status = 'failed';
      clip.error = err.message;
      broadcast('live_error', { sessionId: s.id, clipId: clip.id, error: err.message });
    } finally {
      try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* best effort */ }
      persist();
    }
    return clip;
  }

  async function makeRecap(sessionId) {
    const s = sessions.get(sessionId);
    if (!s) throw new Error('Live session not found.');
    const picks = (s.clips || []).filter(c => c.status === 'ready' && c.filename && !c.recap).slice(0, 6);
    if (picks.length < 2) throw new Error('A Stream Recap needs at least 2 finished clips from this session — clip a few moments first.');
    const clip = { id: `recap-${s.id}-${Date.now().toString(36)}`, sessionId: s.id, startSec: 0, duration: 0, score: null,
                   reason: 'Stream Recap — auto montage of the best moments', recap: true,
                   status: 'processing', createdAt: new Date().toISOString(), downloadUrl: null, driveFile: null, driveError: null, error: null };
    s.clips.unshift(clip); persist(); broadcast('clip_status', { sessionId: s.id, clip });
    const run = s.clipChain.then(() => buildRecap(s, clip, picks));
    s.clipChain = run.catch(() => {});
    return run;
  }

  function shutdown() {
    clearInterval(watchTimer);
    for (const s of sessions.values()) {
      clearInterval(s.timer);
      try { s.chatSocket?.destroy(); } catch { /* ignore */ }
      if (s.status === 'recording') { try { s.proc?.kill('SIGTERM'); } catch { /* ignore */ } }
    }
  }

  return {
    sessionOwner: id => sessions.get(id)?.owner,
    start, stop, manualClip, clipPeak, shutdown, addRequest, listRequests, setRequestPaid, dismissRequest, clipRequest, makeRecap, addWatch, removeWatch, listWatch,
    listCreators, addCreator, addCreatorChannel, removeCreatorChannel, updateCreator, removeCreator, recordCreator,
    getActiveSession: () => {
      const active = [...sessions.values()].find(x => x.status === 'recording');
      return active ? publicSession(active) : null;
    },
    getSession: id => { const s = sessions.get(id); return s ? publicSession(s) : null; },
    listSessions: () => [...sessions.values()].map(publicSession),
    listClips: sessionId => sessionId
      ? (sessions.get(sessionId)?.clips || [])
      : [...sessions.values()].flatMap(s => s.clips),
  };
}
