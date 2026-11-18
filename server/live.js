// ─── Real Live Stream Clipping Engine ────────────────────────────────────────
// How it works (honest scope):
//  • The stream's direct media URL is resolved with yt-dlp. If yt-dlp/ffmpeg is
//    missing, or the URL is not actually live, start() fails with a clear error
//    — it never pretends to be recording. A YouTube channel or @handle link is
//    rewritten to its /live page first (PeakCut-style).
//  • ffmpeg records the stream into 30-second segments (a rolling buffer on
//    disk). Segments older than ~10 minutes are deleted, except segments an
//    in-progress clip export is using.
//  • Every finished segment is measured per second (ffmpeg astats) and
//    transcribed with the same faster-whisper worker the VOD flow uses, so a
//    live transcript builds as the stream runs. A spike watcher compares the
//    last 5 seconds of loudness against the trailing ~3-minute baseline
//    (PeakCut-style): a jump of roughly +60% (scaled by sensitivity) marks a
//    spike. On Twitch streams, anonymous chat is counted per second and a
//    chat surge marks a spike too. Chat is only ever counted, never invented.
//  • Spikes, a periodic check every ~2.5 minutes, and someone in the stream
//    saying "clip it" all send the surrounding transcript window to the AI
//    judge (deps.judgeLiveWindow: Gemini when a key is set, the local scorer
//    otherwise). A clip is made when the words judge finds a moment AND the
//    room reacted (the window overlaps a spike, or its loudness sits clearly
//    above baseline) — two judges, like PeakCut. Every decision is recorded
//    as a verdict the UI shows.
//  • Clips are assembled from the buffer and exported through the same
//    vertical reframing + karaoke-caption path as VOD exports. If a window
//    has no speech, the clip fails honestly — no fake captions are burned in.
//  • Segment-boundary drift fix: stream-copy segments are cut on keyframes,
//    so a "30-second" segment is really 30s ± a keyframe interval, and the
//    error compounds over hours. Every segment's true duration is measured
//    once (ffprobe) and kept as a time map; transcript times, loudness
//    positions and clip trims are all computed from real segment starts,
//    not from index × 30.
//  • Restart recovery (PeakCut-style): if the server restarts mid-recording,
//    clips that died mid-render are re-rendered from the surviving buffer,
//    and a session whose stream is still live (same stream id) resumes
//    recording into the same session, continuing the segment numbering.

import fs from 'fs';
import path from 'path';
import tls from 'tls';
import { execFile, spawn } from 'child_process';
import { createHash } from 'crypto';

const SEGMENT_SECONDS = 30;
const BUFFER_WINDOW_SECONDS = 10 * 60;
const HOOK_WORDS = /\b(why|how|what if|wait|imagine|suddenly|actually|finally|secret|mistake|never|always|kyun|kaise|socho|lekin|phir|sach|bhai)\b/gi;
const CLIP_WORDS = /\bclip(\s+(it|that|this))?\b/i;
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

function execFileP(bin, args, timeout = 120000, maxBuffer = 32 * 1024 * 1024) {
  return new Promise((resolve, reject) => execFile(bin, args, { timeout, maxBuffer, windowsHide: true },
    (err, stdout, stderr) => err ? reject(new Error((stderr || err.message || '').slice(-1600))) : resolve({ stdout, stderr })));
}

let pythonBinCache = null;
async function pythonBin() {
  if (pythonBinCache) return pythonBinCache;
  const candidates = [process.env.CLIPSTREAM_PYTHON, 'python', 'python3'].filter(Boolean);
  for (const bin of candidates) {
    try { await execFileP(bin, ['--version'], 15000); pythonBinCache = bin; return bin; } catch { /* try next */ }
  }
  throw new Error('Python is not available on this machine, so yt-dlp cannot run.');
}

async function runYtDlp(args, timeout = 90000) {
  const bin = await pythonBin();
  try {
    const { stdout } = await execFileP(bin, ['-m', 'yt_dlp', ...args], timeout, 16 * 1024 * 1024);
    return stdout.trim();
  } catch (err) {
    if (/No module named yt_dlp/i.test(err.message)) {
      throw new Error('yt-dlp is not installed for this Python. Install it (pip install yt-dlp) and restart the server.');
    }
    throw err;
  }
}

export function validateStreamUrl(inputUrl) {
  let parsed;
  try { parsed = new URL(inputUrl); }
  catch { throw new Error('That is not a valid URL. Use a public HTTPS link from YouTube, Twitch, or Kick.'); }
  const host = parsed.hostname.toLowerCase();
  const allowed = ['youtube.com', 'youtu.be', 'twitch.tv', 'kick.com'];
  if (parsed.protocol !== 'https:' || !allowed.some(d => host === d || host.endsWith(`.${d}`))) {
    throw new Error('Use a public HTTPS link from YouTube, Twitch, or Kick.');
  }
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

function medianValue(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// PeakCut-style channel links: youtube.com/@name or /channel/ID means the
// channel's live page.
export function normalizeLiveUrl(rawUrl) {
  const m = /^(https?:\/\/(?:www\.)?youtube\.com\/(?:@[^/?#]+|channel\/[^/?#]+|c\/[^/?#]+))\/?(?:[?#].*)?$/.exec(String(rawUrl || '').trim());
  return m ? `${m[1]}/live` : rawUrl;
}

export function createLiveManager(deps) {
  const { downloadsDir, exportsDir, dataDir, asrWorkerPath, runPythonJson,
          buildVerticalFilter, buildKaraokeAss, makeKaraokeCues, driveUpload, broadcast, judgeLiveWindow, judgeLiveSignals } = deps;
  const sessionsFile = path.join(dataDir, 'live-sessions.json');
  const sessions = new Map();

  function publicSession(s) {
    const levels = s.levelsDb || [];
    const chatCounts = [];
    if (s.chatPerSec) {
      const nowSec = Math.floor((Date.now() - new Date(s.startedAt).getTime()) / 1000);
      for (let t = Math.max(0, nowSec - 59); t <= nowSec; t++) chatCounts.push(s.chatPerSec[t] || 0);
    }
    return {
      id: s.id, url: s.url, title: s.title, status: s.status,
      startedAt: s.startedAt, endedAt: s.endedAt || null,
      captionLang: s.captionLang, captionStyle: s.captionStyle,
      sensitivity: s.sensitivity, clipSeconds: s.clipSeconds,
      clipsPerHour: s.clipsPerHour ?? 4, minGapMin: s.minGapMin ?? 2,
      aiEveryMin: s.aiEveryMin ?? 3, minClipScore: s.minClipScore ?? 55,
      decisionMode: s.decisionMode || 'both', mustClipMin: s.mustClipMin ?? 0,
      bufferMinutes: s.bufferMinutes ?? 10, triggerWords: s.triggerWords || [],
      aiChecks: s.aiChecks || 0, aiSkipped: s.aiSkipped || 0, aiRejected: s.aiRejected || 0,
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
      pendingJudgments: s.pendingAiQueue?.length || 0,
      chatLevels: chatCounts,
      spikes: s.spikes || 0,
      verdicts: (s.verdicts || []).slice(-6),
      peaks: s.peaks, clips: s.clips, error: s.error || null,
    };
  }

  function persist() {
    try {
      if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
      const list = [...sessions.values()].map(s => {
        const pub = publicSession(s);
        delete pub.loudnessHistory;
        return { ...pub, loudnessHistory: (s.loudnessHistory || []).slice(-40),
                 segDurations: s.segDurations || {}, recoveryAttempted: !!s.recoveryAttempted };
      });
      fs.writeFileSync(sessionsFile, JSON.stringify(list, null, 2));
    } catch (err) { console.warn('Could not persist live sessions:', err.message); }
  }

  function loadPersisted() {
    try {
      if (!fs.existsSync(sessionsFile)) return;
      for (const raw of JSON.parse(fs.readFileSync(sessionsFile, 'utf8'))) {
        if (raw.status === 'recording') { raw.status = 'interrupted'; raw.error = 'Server restarted while recording.'; }
        sessions.set(raw.id, { ...raw, proc: null, timer: null, processed: new Set(), inUse: new Set(), clipChain: Promise.resolve(),
          segDurations: raw.segDurations || {}, recoveryAttempted: !!raw.recoveryAttempted,
          levelsDb: [], transcript: [], transcribedUpTo: 0, chatPerSec: {}, chatTotal: 0, chatOn: false, chatSocket: null,
          spike: null, pendingAiQueue: [], lastSpikeAt: -999, lastAiCheckAt: 0, lastClipMadeAt: 0, lastSaidAt: -999,
          aiChecks: raw.aiChecks || 0, aiSkipped: raw.aiSkipped || 0, aiRejected: raw.aiRejected || 0,
          verdicts: raw.verdicts || [], spikes: raw.spikes || 0, autoClipTimes: [] });
      }
    } catch (err) { console.warn('Could not load persisted live sessions:', err.message); }
  }
  loadPersisted();
  // One recovery pass for sessions a restart interrupted (see recoverSession
  // in the lifecycle section). Deferred so the factory finishes first; the
  // server never waits on yt-dlp before it can serve the UI.
  setTimeout(() => {
    for (const s of sessions.values()) {
      if (s.status === 'interrupted' && !s.recoveryAttempted) {
        recoverSession(s).catch(err => console.warn('Live recovery failed:', err.message));
      }
    }
  }, 100);

  // True stream-time at which a segment starts, from the measured duration
  // map. Unknown segments count as the nominal length. This map is the fix
  // for segment-boundary drift: index × 30 quietly diverges from the real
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
  async function exportWindowClip(s, { startSec, durationSec, score = null, reason = 'Manual live clip', sponsor = null }) {
    const clipId = `liveclip-${s.id}-${Date.now().toString(36)}`;
    const clip = { id: clipId, sessionId: s.id, startSec, duration: durationSec, score, reason, sponsor: sponsor || null,
                   status: 'processing', createdAt: new Date().toISOString(), downloadUrl: null, driveFile: null, driveError: null, error: null };
    s.clips.unshift(clip); persist(); broadcast('clip_status', { sessionId: s.id, clip });

    const workDir = path.join(segmentDir(s), `work-${clipId}`);
    try {
      const segments = listSegments(s);
      if (!segments.length) throw new Error('The rolling buffer is empty — wait for the first 30s segment to finish recording.');
      const chosen = segments.filter(seg => segEndAt(s, seg.index) > startSec && segStartAt(s, seg.index) < startSec + durationSec);
      if (!chosen.length) throw new Error('That part of the stream has already rolled out of the 10-minute buffer.');
      chosen.forEach(seg => s.inUse.add(seg.name));
      fs.mkdirSync(workDir, { recursive: true });
      try {
        // Concatenate the covering segments, then trim to the exact window.
        const listFile = path.join(workDir, 'concat.txt');
        fs.writeFileSync(listFile, chosen.map(seg => `file '${seg.filePath.replace(/'/g, "'\\''")}'`).join('\n'));
        const assembled = path.join(workDir, 'assembled.mp4');
        await execFileP('ffmpeg', ['-y', '-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', assembled], 300000);
        const relStart = startSec - segStartAt(s, chosen[0].index);
        const trimmed = path.join(workDir, 'clip-source.mp4');
        await execFileP('ffmpeg', ['-y', '-ss', String(Math.max(0, relStart)), '-t', String(durationSec), '-i', assembled, '-c:v', 'libx264', '-crf', '18', '-preset', 'veryfast', '-c:a', 'aac', '-b:a', '160k', trimmed], 300000);

        // Real captions only: transcribe this window with the VOD ASR worker.
        const asr = await runPythonJson(asrWorkerPath, [trimmed, s.captionLang], 30 * 60 * 1000);
        let cues = await makeKaraokeCues(asr.segments || [], 0, durationSec, s.captionLang);
        if (!cues.length) {
          throw new Error('Transcription found no speech in this window, so no captioned clip was made (no fake captions). Try a different moment.');
        }
        if (sponsor) {
          // Burned-in credit: the fan's name as an opening karaoke line.
          const line = `Clip requested by ${sponsor}`.slice(0, 64);
          const words = line.split(' ');
          const per = 2.4 / words.length;
          const credit = words.map((w, j) => ({ start: +(j * per).toFixed(2), end: +((j + 1) * per).toFixed(2), text: line, activeIndex: j }));
          cues = [...credit, ...cues];
        }
        let framing;
        try { framing = await buildVerticalFilter(trimmed, 0, durationSec); }
        catch { framing = { graph: 'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920', mode: 'center fallback', complex: false }; }
        const assPath = path.join(workDir, 'captions.ass');
        fs.writeFileSync(assPath, buildKaraokeAss(cues, framing.mode === 'portrait context'), 'utf8');
        const filename = `${clipId}.mp4`;
        const outputPath = path.join(exportsDir, filename);
        const escapedAss = assPath.replace(/\\/g, '/').replace(/:/g, '\\:');
        const args = ['-y', '-i', trimmed];
        if (framing.complex) args.push('-filter_complex', `${framing.graph};[v0]ass=filename='${escapedAss}'[vout]`, '-map', '[vout]', '-map', '0:a?');
        else args.push('-vf', `${framing.graph},ass='${escapedAss}'`, '-map', '0:v:0', '-map', '0:a?');
        args.push('-af', 'loudnorm=I=-14:TP=-1.5:LRA=11', '-c:v', 'libx264', '-crf', '18', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', outputPath);
        await execFileP('ffmpeg', args, 600000);
        clip.framingMode = framing.mode;
        clip.downloadUrl = `/exports/${filename}`;
        clip.filename = filename;
        try { clip.driveFile = await driveUpload(outputPath); } catch (e) { clip.driveError = e.message; }
        clip.status = 'ready';
        broadcast('clip_ready', { sessionId: s.id, clip });
      } finally { chosen.forEach(seg => s.inUse.delete(seg.name)); }
    } catch (err) {
      clip.status = 'failed';
      clip.error = err.message;
      broadcast('live_error', { sessionId: s.id, clipId, error: err.message });
    } finally {
      try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* best effort */ }
      persist();
    }
    return clip;
  }

  function queueClip(s, opts) {
    // Serialize exports per session so live transcription/exports don't pile up.
    const run = s.clipChain.then(() => exportWindowClip(s, opts));
    s.clipChain = run.catch(() => {});
    return run;
  }

  // ── Verdicts: every judging decision, shown in the UI ─────────────────────
  function addVerdict(s, atSec, result) {
    if (/^Skipped:/i.test(result)) s.aiSkipped = (s.aiSkipped || 0) + 1;
    if (/judge said no|below the minimum score|not enough reaction/i.test(result)) s.aiRejected = (s.aiRejected || 0) + 1;
    s.verdicts.push({ t: Math.round(atSec), result });
    if (s.verdicts.length > 6) s.verdicts.splice(0, s.verdicts.length - 6);
    broadcast('live_verdict', { sessionId: s.id, verdict: s.verdicts.at(-1) });
  }

  // Keep separate triggers while transcription catches up. A single pending
  // slot used to let a later spike overwrite the earlier one.
  function enqueueJudgment(s, item) {
    const queue = s.pendingAiQueue || (s.pendingAiQueue = []);
    const anchor = Number.isFinite(item.anchorSec) ? item.anchorSec : item.windowStart;
    const duplicate = queue.find(q => Math.abs((q.anchorSec ?? q.windowStart) - anchor) < 12);
    if (duplicate) {
      duplicate.peakId ||= item.peakId || null;
      duplicate.windowStart = Math.min(duplicate.windowStart, item.windowStart);
      duplicate.windowEnd = Math.max(duplicate.windowEnd, item.windowEnd);
      duplicate.why = [...new Set([duplicate.why, item.why].filter(Boolean))].join(' · ');
      return;
    }
    queue.push({ ...item, anchorSec: anchor, queuedAt: Date.now() });
    queue.sort((a, b) => a.windowEnd - b.windowEnd);
    if (queue.length > 12) {
      const dropped = queue.shift();
      addVerdict(s, dropped.anchorSec, 'Skipped: too many moments queued while transcription caught up');
    }
  }

  // ── Spike watcher (PeakCut-style) ─────────────────────────────────────────
  // The last 5 seconds of loudness against the trailing ~3 minutes (leaving
  // out the last 10 seconds). Chat gets the same treatment on Twitch.
  function watchSpikes(s) {
    const n = s.levelsDb.length;
    if (n < 60) return;
    const jumpThreshold = 1.1 - (s.sensitivity / 100) * 0.8; // sens 0→+110% … 60→+62% … 100→+30%
    const amps = s.levelsDb.map(db => Math.pow(10, db / 20));
    const baseline = medianValue(amps.slice(Math.max(0, n - 190), n - 10));
    const current = medianValue(amps.slice(n - 5));
    // Median windows require a sustained rise and ignore one-frame pops.
    const loudJump = baseline > 0 && current > 0 ? current / baseline - 1 : null;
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
    // The AI judges the stretch around the jump once its transcript is ready.
    // Chat spikes are mapped back from the live edge to buffer time first.
    const isChatOnly = why.every(w => w.startsWith('chat'));
    // Chat is timestamped at the live edge, while video trails it. Anchor it
    // to current stream time minus ingest lag, not the older segment being analyzed.
    const nowSec = Math.floor((Date.now() - new Date(s.startedAt).getTime()) / 1000);
    const center = isChatOnly ? Math.max(0, nowSec - CHAT_LAG_SECONDS) : atSec;
    enqueueJudgment(s, { windowStart: Math.max(0, center - 30), windowEnd: center + 20,
      anchorSec: center, why: reason, peakId: peak.id });
  }

  // ── The two judges ────────────────────────────────────────────────────────
  // Judge 1 (words) picks a moment from the transcript window. Judge 2 (the
  // room) confirms it: the window came from a spike or a "clip it", or the
  // moment's own loudness sits clearly above the trailing baseline.
  function momentReactionScore(s, m) {
    const levels = s.levelsDb;
    const a = Math.max(0, Math.floor(m.start)), b = Math.min(levels.length, Math.ceil(m.end));
    if (b - a < 3) return { score: 0, audio: 0, chat: 0, evidence: 'no signal window' };
    const momentAvg = medianValue(levels.slice(a, b));
    const baseSlice = levels.slice(Math.max(0, a - 190), Math.max(0, a - 10));
    if (baseSlice.length < 20) return { score: 0, audio: 0, chat: 0, evidence: 'warming up' };
    const baseAvg = medianValue(baseSlice);
    if (momentAvg == null || baseAvg == null) return { score: 0, audio: 0, chat: 0, evidence: 'audio unavailable' };
    const threshold = 1.1 - (s.sensitivity / 100) * 0.8;
    const audioRatio = Math.pow(10, (momentAvg - baseAvg) / 20);
    const audio = Math.max(0, Math.min(100, Math.round(((audioRatio - 1) / threshold) * 65)));
    let chat = 0;
    if (s.chatOn || s.chatTotal > 0) {
      const lag = /^https?:\/\/(?:www\.)?twitch\.tv\//i.test(s.url || '') ? CHAT_LAG_SECONDS : 0;
      const chatStart = Math.max(0, Math.floor(m.start + lag));
      const chatEnd = Math.min(Math.floor((Date.now() - new Date(s.startedAt).getTime()) / 1000), Math.ceil(m.end + lag));
      const baseStart = Math.max(0, chatStart - 190), baseEnd = Math.max(baseStart, chatStart - 10);
      const baseCount = Array.from({ length: Math.max(0, baseEnd - baseStart) }, (_, i) => s.chatPerSec[baseStart + i] || 0);
      const eventCount = Array.from({ length: Math.max(0, chatEnd - chatStart) }, (_, i) => s.chatPerSec[chatStart + i] || 0);
      const baseRate = baseCount.reduce((sum, n) => sum + n, 0) / Math.max(1, baseCount.length);
      const eventRate = eventCount.reduce((sum, n) => sum + n, 0) / Math.max(1, eventCount.length);
      const ratio = eventRate / Math.max(0.02, baseRate);
      if (eventRate >= 0.4) chat = Math.max(0, Math.min(100, Math.round(((ratio - 1) / threshold) * 65)));
    }
    const score = audio && chat ? Math.round(audio * 0.55 + chat * 0.45) : Math.max(audio, chat);
    const evidence = [audio >= 65 ? `audio +${(momentAvg - baseAvg).toFixed(1)} dB` : '', chat >= 65 ? 'Twitch chat surge' : ''].filter(Boolean).join(' · ') || 'no audience signal';
    return { score, audio, chat, evidence };
  }

  async function aiCheck(s, { windowStart, windowEnd, why, peakId = null, anchorSec = null }) {
    const cues = (s.transcript || []).filter(c => c.end > windowStart && c.start < windowEnd);
    if (cues.length < 3) { addVerdict(s, windowEnd, `Skipped: not enough speech in the window (${why})`); return; }
    const mustDue = (s.mustClipMin || 0) > 0 && windowEnd - (s.lastClipMadeAt || 0) >= s.mustClipMin * 60;
    if (!mustDue && windowEnd - s.lastClipMadeAt < (s.minGapMin ?? 2) * 60 && s.lastClipMadeAt > 0) {
      addVerdict(s, windowEnd, 'Skipped: too close to the last clip (min gap)');
      return;
    }
    const nowMs = Date.now();
    s.autoClipTimes = (s.autoClipTimes || []).filter(t => nowMs - t < 3600_000);
    if (s.autoClipTimes.length >= (s.clipsPerHour ?? 4) && !mustDue) {
      addVerdict(s, windowEnd, `Skipped: ${s.clipsPerHour ?? 4} clips this hour already`);
      return;
    }
    if (typeof judgeLiveWindow !== 'function') {
      addVerdict(s, windowEnd, 'AI judging is not wired up in this build');
      return;
    }
    let moments = [];
    s.aiChecks = (s.aiChecks || 0) + 1;
    try { moments = await judgeLiveWindow(cues, windowStart, { title: s.title, uploader: s.url, aiEveryMin: s.aiEveryMin, mustDue }); }
    catch (err) { addVerdict(s, windowEnd, `AI error: ${String(err.message).slice(0, 90)}`); return; }
    if (!moments.length) { addVerdict(s, windowEnd, `Words judge: nothing clip-worthy (${why})`); return; }
    const valid = moments.filter(m => Number.isFinite(Number(m.start)) && Number.isFinite(Number(m.end)) && Number(m.end) > Number(m.start));
    if (!valid.length) { addVerdict(s, windowEnd, `Skipped: the words judge returned no usable timestamps (${why})`); return; }
    const distanceToAnchor = m => !Number.isFinite(anchorSec) ? 0
      : anchorSec < m.start ? m.start - anchorSec : anchorSec > m.end ? anchorSec - m.end : 0;
    valid.sort((a, b) => distanceToAnchor(a) - distanceToAnchor(b) || (Number(b.score) || 0) - (Number(a.score) || 0));
    const m = valid[0];
    if (Number.isFinite(anchorSec) && distanceToAnchor(m) > 18) {
      addVerdict(s, windowEnd, `Skipped: no transcript moment close enough to the ${why.toLowerCase()} trigger`);
      return;
    }
    const wordsScore = Math.max(0, Math.min(100, Number(m.score) || 0));
    const minimumScore = mustDue ? Math.min(40, s.minClipScore) : s.minClipScore;
    if (wordsScore < minimumScore) {
      addVerdict(s, windowEnd, `Words judge said no: score ${Math.round(wordsScore)} is below the ${Math.round(minimumScore)} minimum`);
      return;
    }
    const fromTrigger = /jump|clip/i.test(why);
    let signalMoments = null;
    if (typeof judgeLiveSignals === 'function') {
      const sigStart = Math.max(0, Math.floor(windowStart));
      const sigEnd = Math.min(s.levelsDb.length, Math.ceil(windowEnd));
      const chatLag = /^https?:\/\/(?:www\.)?twitch\.tv\//i.test(s.url || '') ? CHAT_LAG_SECONDS : 0;
      const chatStart = Math.max(0, sigStart + chatLag);
      const chatEnd = Math.max(chatStart, sigEnd + chatLag);
      try {
        signalMoments = await judgeLiveSignals({ levels: s.levelsDb.slice(sigStart, sigEnd), baselineLevels: s.levelsDb,
          chat: Array.from({ length: Math.max(0, chatEnd - chatStart) }, (_, i) => s.chatPerSec[chatStart + i] || 0),
          start: sigStart, end: sigEnd });
      } catch { signalMoments = null; }
    }
    const signalMatches = Array.isArray(signalMoments) ? signalMoments.filter(signal =>
      signal.end >= m.start - 10 && signal.start <= m.end + 10 && signal.score >= 50) : [];
    const reaction = momentReactionScore(s, m);
    const reactionScore = signalMoments ? Math.max(0, ...signalMatches.map(signal => signal.score)) : reaction.score;
    const bothJudges = signalMoments ? signalMatches.length > 0 : reactionScore >= 65;
    const wordsSure = s.decisionMode === 'either' && wordsScore >= 90;
    if (!bothJudges && !wordsSure && !mustDue) {
      const signalEvidence = signalMoments ? 'no matching audience-reaction moment' : reaction.evidence;
      addVerdict(s, windowEnd, `Reaction judge said no: words ${Math.round(wordsScore)} · signal ${Math.round(reactionScore)} (${signalEvidence})`);
      return;
    }
    const durationSec = clamp(s.clipSeconds, 15, 90, 45);
    const startSec = Math.max(0, Math.round((Number(m.start) + Number(m.end) - durationSec) / 2));
    const decision = mustDue && !bothJudges && !wordsSure ? 'scheduled fallback' : wordsSure && !bothJudges ? 'high-confidence words judge' : 'both judges agreed';
    const signalReason = signalMatches[0]?.reason || reaction.evidence;
    const reason = `PeakCut dual judge: ${(m.reason || m.title || 'transcript moment')} · words ${Math.round(wordsScore)} · signal ${Math.round(reactionScore)} (${signalReason}) · ${decision}${fromTrigger ? ` · ${why.toLowerCase()}` : ''}`;
    s.lastClipMadeAt = m.start;
    s.autoClipTimes.push(Date.now());
    addVerdict(s, windowEnd, `Clipped: ${decision}${fromTrigger ? ` · ${why.toLowerCase()}` : ''}`);
    const peak = peakId ? s.peaks.find(p => p.id === peakId) : null;
    if (peak) peak.status = 'clipping';
    queueClip(s, { startSec, durationSec, score: Number.isFinite(Number(m.score)) ? Math.round(Number(m.score)) : null, reason })
      .then(clip => { if (peak) { peak.status = clip.status === 'ready' ? 'clipped' : 'clip-failed'; peak.clipId = clip.id; persist(); } });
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
        broadcast('live_status', { sessionId: s.id, status: s.status, elapsedSeconds: publicSession(s).elapsedSeconds, loudness: s.loudnessHistory.at(-1) });
      }
      series.perSecondDb.forEach((db, i) => { s.levelsDb[atSec + i] = db; });
      for (let i = 0; i < s.levelsDb.length; i++) if (s.levelsDb[i] === undefined) s.levelsDb[i] = -70;
    } catch (err) { console.warn(`Loudness failed for ${seg.name}:`, err.message); }

    // 2) Live transcription of this segment (the transcript everything reads).
    try {
      const asr = await runPythonJson(asrWorkerPath, [seg.filePath, s.captionLang], 20 * 60 * 1000);
      const newCues = (asr.segments || []).map(c => ({ start: atSec + Number(c.start || 0), end: atSec + Number(c.end || 0), text: String(c.text || '') })).filter(c => c.text.trim());
      if (newCues.length) s.transcript.push(...newCues);
      // Advance the analyzed media clock even through silent segments, so a
      // queued chat/audio event does not wait forever for new speech.
      s.transcribedUpTo = Math.max(s.transcribedUpTo, atSec + (s.segDurations[seg.index] || SEGMENT_SECONDS));
      if (newCues.length) {
        // "Clip it" said out loud in the stream queues an AI check at once.
        for (const cue of newCues) {
          if (CLIP_WORDS.test(cue.text) && cue.start - s.lastSaidAt > SPIKE_GAP_SECONDS) {
            s.lastSaidAt = cue.start;
            enqueueJudgment(s, { windowStart: Math.max(0, cue.start - 30), windowEnd: cue.start + 15,
              anchorSec: cue.start, why: 'Someone said "clip"', peakId: null });
          }
        }
        const phrases = s.triggerWords || [];
        if (phrases.length) {
          const normalize = value => String(value || '').toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
          const recent = s.transcript.filter(c => c.end >= atSec - 35);
          const joined = normalize(recent.map(c => c.text).join(' '));
          const matched = phrases.find(phrase => {
            const needle = normalize(phrase);
            return needle.length >= 3 && (` ${joined} `).includes(` ${needle} `);
          });
          if (matched && newCues.at(-1).start - s.lastCustomTriggerAt > SPIKE_GAP_SECONDS) {
            const anchor = newCues.at(-1).start;
            const nowMs = Date.now();
            s.autoClipTimes = (s.autoClipTimes || []).filter(t => nowMs - t < 3600_000);
            if (s.autoClipTimes.length >= s.clipsPerHour) {
              addVerdict(s, anchor, `Skipped: ${s.clipsPerHour} clips this hour already`);
            } else if (s.lastClipMadeAt > 0 && anchor - s.lastClipMadeAt < s.minGapMin * 60) {
              addVerdict(s, anchor, 'Skipped: too close to the last clip (min gap)');
            } else {
              s.lastCustomTriggerAt = anchor;
              s.lastClipMadeAt = anchor;
              s.autoClipTimes.push(nowMs);
              const durationSec = s.clipSeconds;
              const startSec = Math.max(0, Math.round(anchor - durationSec * 0.4));
              addVerdict(s, anchor, `Clipped directly: spoken trigger “${matched}”`);
              queueClip(s, { startSec, durationSec, reason: `Spoken trigger: ${matched}` });
            }
          }
        }
      }
    } catch (err) {
      if (!s.asrWarned) { s.asrWarned = true; addVerdict(s, atSec, 'Live transcription unavailable; peaks use loudness only'); }
    }

    // 3) Spikes, then any judging that is due.
    watchSpikes(s);
    const pending = s.pendingAiQueue?.[0];
    if (pending && s.transcribedUpTo >= pending.windowEnd) {
      s.pendingAiQueue.shift();
      await aiCheck(s, pending);
    } else if (!pending && s.transcribedUpTo - s.lastAiCheckAt >= (s.aiEveryMin || 3) * 60 && s.transcribedUpTo > AI_WINDOW_SECONDS / 2) {
      s.lastAiCheckAt = s.transcribedUpTo;
      await aiCheck(s, { windowStart: Math.max(0, s.transcribedUpTo - AI_WINDOW_SECONDS), windowEnd: s.transcribedUpTo, why: 'scheduled check' });
    }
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
    // A segment is "complete" when a newer segment exists (ffmpeg closed it).
    for (const seg of segments.slice(0, -1)) {
      if (s.processed.has(seg.name)) continue;
      s.processed.add(seg.name);
      // Serialize per session so the live transcript stays in stream order.
      s.analysisChain = (s.analysisChain || Promise.resolve())
        .then(() => analyzeSegment(s, seg))
        .catch(err => console.warn('Segment analysis failed:', err.message));
    }
    // Rolling window cleanup (~10 min), protecting in-use / unprocessed segments.
    const newestStart = segments.length ? segStartAt(s, segments.at(-1).index) : 0;
    for (const seg of segments) {
      const segStart = segStartAt(s, seg.index);
      if (newestStart - segStart > (s.bufferMinutes || (BUFFER_WINDOW_SECONDS / 60)) * 60 && !s.inUse.has(seg.name) && s.processed.has(seg.name)) {
        try { fs.unlinkSync(seg.filePath); } catch { /* already gone */ }
      }
    }
  }

  // ── Session lifecycle ──────────────────────────────────────────────────────
  // Spawn the ffmpeg ingest for a session. startNumber continues the segment
  // numbering when a recording is resumed after a restart.
  function beginIngest(s, mediaUrl, startNumber) {
    fs.mkdirSync(segmentDir(s), { recursive: true });
    const segPattern = path.join(segmentDir(s), 'seg-%05d.ts');
    const args = ['-y', '-i', mediaUrl, '-c', 'copy', '-f', 'segment',
      '-segment_time', String(SEGMENT_SECONDS), '-segment_format', 'mpegts', '-reset_timestamps', '1'];
    if (startNumber > 0) args.push('-segment_start_number', String(startNumber));
    args.push(segPattern);
    const proc = spawn('ffmpeg', args, { windowsHide: true });
    s.proc = proc;
    let stderrTail = '';
    proc.stderr.on('data', d => { stderrTail = (stderrTail + d.toString()).slice(-2000); });
    proc.on('error', err => {
      if (s.status !== 'recording') return;
      s.status = 'error'; s.error = `ffmpeg failed to start: ${err.message}`;
      broadcast('live_error', { sessionId: s.id, error: s.error }); persist();
    });
    proc.on('exit', code => {
      if (s.status !== 'recording') return;
      s.status = 'error';
      s.error = `Recording stopped unexpectedly (ffmpeg exit ${code}). ${stderrTail.slice(-300)}`;
      clearInterval(s.timer);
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
                       reason: `${old.reason || 'Live clip'} (recovered after restart)`, sponsor: old.sponsor || null });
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
        persist(); return;
      }
      if (s.streamId && streamId && streamId.trim() !== s.streamId) {
        s.error = 'Server restarted; the channel is live again but with a different stream, so the old session was not resumed.';
        persist(); return;
      }
      const mediaUrl = (await runYtDlp(['-g', '--no-playlist', '--no-warnings', s.url], 90000)).split(/\r?\n/).filter(Boolean).at(-1);
      if (!mediaUrl) {
        s.error = 'Server restarted; could not re-resolve the stream to resume recording.';
        persist(); return;
      }
      const existing = listSegments(s);
      existing.forEach(seg => s.processed.add(seg.name));
      const nextIndex = existing.length ? existing.at(-1).index + 1 : 0;
      s.status = 'recording'; s.error = null; s.endedAt = null;
      startChat(s);
      beginIngest(s, mediaUrl, nextIndex);
      addVerdict(s, Math.round(segStartAt(s, nextIndex)), 'Recording resumed after a server restart');
      broadcast('live_status', { sessionId: s.id, status: 'recording', title: s.title });
      persist();
    } catch (err) {
      s.error = `Server restarted; the resume check failed (${String(err.message).slice(0, 120)})`;
      persist();
    }
  }

  async function start(opts) {
    const url = validateStreamUrl(normalizeLiveUrl(String(opts.url || '').trim()));
    // Fail cleanly and early when the toolchain is missing.
    try { await execFileP('ffmpeg', ['-version'], 15000); } catch { throw new Error('ffmpeg is not available on this machine, so live recording cannot start.'); }
    const info = await runYtDlp(['--no-playlist', '--no-warnings', '--print', '%(title)s', '--print', '%(is_live)s', '--print', '%(id)s', url], 90000);
    const [title = 'Live stream', isLiveRaw = '', streamId = ''] = info.split(/\r?\n/);
    if (/^false$/i.test(isLiveRaw.trim())) {
      throw new Error('That link is not a live stream right now (yt-dlp reports is_live=false). Paste a link to a stream that is currently live.');
    }
    let mediaUrl;
    try { mediaUrl = (await runYtDlp(['-g', '--no-playlist', '--no-warnings', url], 90000)).split(/\r?\n/).filter(Boolean).at(-1); }
    catch (err) { throw new Error(`Could not resolve a playable stream URL: ${err.message.slice(-400)}`); }
    if (!mediaUrl) throw new Error('yt-dlp could not resolve a playable stream URL for that link.');

    const id = `${Date.now().toString(36)}${createHash('md5').update(url + Date.now()).digest('hex').slice(0, 6)}`;
    const s = {
      id, url, title: title || 'Live stream', status: 'recording', startedAt: new Date().toISOString(), endedAt: null,
      captionLang: (opts.captionLang === 'english' || opts.captionLang === 'hinglish' || /^[a-z]{2,3}$/.test(String(opts.captionLang || ''))) ? String(opts.captionLang).toLowerCase() : 'hinglish',
      captionStyle: String(opts.captionStyle || 'hormozi').slice(0, 40),
      sensitivity: clamp(opts.sensitivity, 0, 100, 60),
      clipSeconds: clamp(opts.clipSeconds, 15, 90, 45),
      transcribePeaks: !!opts.transcribePeaks,
      clipsPerHour: clamp(opts.clipsPerHour, 1, 60, 4),
      minGapMin: clamp(opts.minGapMin, 0, 60, 2),
      aiEveryMin: clamp(opts.aiEveryMin, 1, 30, 3),
      minClipScore: clamp(opts.minClipScore, 0, 100, 55),
      decisionMode: opts.decisionMode === 'either' ? 'either' : 'both',
      mustClipMin: clamp(opts.mustClipMin, 0, 240, 0),
      bufferMinutes: clamp(opts.bufferMinutes, 5, 120, 10),
      triggerWords: String(opts.triggerWords || '').split(',').map(x => x.trim()).filter(x => x.length >= 3 && x.length <= 80).slice(0, 12),
      autoClipTimes: [],
      aiChecks: 0, aiSkipped: 0, aiRejected: 0,
      peaks: [], clips: [], loudnessHistory: [], error: null,
      proc: null, timer: null, processed: new Set(), inUse: new Set(), clipChain: Promise.resolve(), segDurations: {},
      streamId: streamId || null,
      levelsDb: [], transcript: [], transcribedUpTo: 0, chatPerSec: {}, chatTotal: 0, chatOn: false, chatSocket: null,
      spike: null, pendingAiQueue: [], lastSpikeAt: -999, lastAiCheckAt: 0, lastClipMadeAt: 0, lastSaidAt: -999, lastCustomTriggerAt: -999,
      verdicts: [], spikes: 0, asrWarned: false,
    };
    sessions.set(id, s);
    startChat(s);
    beginIngest(s, mediaUrl, 0);
    persist();
    broadcast('live_status', { sessionId: id, status: 'recording', title: s.title });
    return publicSession(s);
  }

  async function stop(sessionId) {
    const s = sessions.get(sessionId);
    if (!s) throw new Error('Live session not found.');
    if (s.status === 'recording') {
      s.elapsedSeconds = Math.floor((Date.now() - new Date(s.startedAt).getTime()) / 1000);
      s.status = 'ended'; s.endedAt = new Date().toISOString();
      clearInterval(s.timer);
      try { s.proc?.kill('SIGTERM'); } catch { /* already gone */ }
      try { s.chatSocket?.destroy(); } catch { /* already gone */ }
      s.chatOn = false;
      // Analyze the final complete segments we already have (skip the partial last one).
      persist();
      broadcast('live_status', { sessionId: s.id, status: 'ended' });
    }
    return publicSession(s);
  }

  async function manualClip(sessionId, seconds) {
    const s = sessions.get(sessionId);
    if (!s) throw new Error('Live session not found.');
    const secs = clamp(seconds, 15, 90, s.clipSeconds);
    const segments = listSegments(s);
    if (segments.length < 2) throw new Error('Not enough of the stream has been recorded yet — wait for at least one full 30s segment.');
    const totalSec = segStartAt(s, segments.at(-1).index); // start of the last (still-recording) segment, on the true time map
    const startSec = Math.max(0, totalSec - secs);
    return queueClip(s, { startSec, durationSec: secs, reason: `Manual clip of the last ${secs}s` });
  }

  async function clipPeak(sessionId, peakId) {
    const s = sessions.get(sessionId);
    if (!s) throw new Error('Live session not found.');
    const peak = s.peaks.find(p => p.id === peakId);
    if (!peak) throw new Error('Peak not found.');
    peak.status = 'clipping'; persist();
    const clip = await queueClip(s, { startSec: Math.max(0, Math.round(peak.at - s.clipSeconds / 2)), durationSec: s.clipSeconds, score: peak.score, reason: peak.reason });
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
  function addWatch(rawUrl, options = {}) {
    const url = validateStreamUrl(normalizeLiveUrl(String(rawUrl || '').trim()));
    if (watchlist.some(w => w.url === url)) throw new Error('That channel is already on the watchlist.');
    const w = {
      id: `watch-${Date.now().toString(36)}`, url, addedAt: new Date().toISOString(), lastState: 'waiting',
      options: {
        captionLang: options.captionLang === 'english' || options.captionLang === 'hinglish' ? options.captionLang : 'hinglish',
        captionStyle: String(options.captionStyle || 'hormozi').slice(0, 40),
        sensitivity: clamp(options.sensitivity, 0, 100, 60), clipSeconds: clamp(options.clipSeconds, 15, 90, 45),
        clipsPerHour: clamp(options.clipsPerHour, 1, 60, 4), minGapMin: clamp(options.minGapMin, 0, 60, 2),
        aiEveryMin: clamp(options.aiEveryMin, 1, 30, 3), minClipScore: clamp(options.minClipScore, 0, 100, 55),
        decisionMode: options.decisionMode === 'either' ? 'either' : 'both',
        mustClipMin: clamp(options.mustClipMin, 0, 240, 0), bufferMinutes: clamp(options.bufferMinutes, 5, 120, 10),
        triggerWords: String(options.triggerWords || '').split(',').map(x => x.trim()).filter(x => x.length >= 3 && x.length <= 80).slice(0, 12).join(', '),
      },
    };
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
    if (watchBusy || !watchlist.length) return;
    watchBusy = true;
    try {
      for (const w of watchlist) {
        const active = [...sessions.values()].find(x => x.url === w.url && x.status === 'recording');
        if (active) { w.lastState = 'recording'; continue; }
        if (w.lastState === 'recording') w.lastState = 'waiting';
        try {
          const out = await runYtDlp(['--no-playlist', '--no-warnings', '--print', '%(is_live)s', w.url], 45000);
          if (/^true$/i.test(out.trim())) {
            await start({ ...w.options, url: w.url });
            w.lastState = 'recording';
          }
        } catch { /* not live yet, or yt-dlp could not tell — try again next minute */ }
      }
      persistWatch();
    } finally { watchBusy = false; }
  }
  const watchTimer = setInterval(() => { pollWatch().catch(() => {}); }, 60000);
  if (watchTimer.unref) watchTimer.unref();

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
    if (segments.length < 2) throw new Error('Not enough of the stream has been recorded yet — wait for at least one full 30s segment.');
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
            '-t', '2', '-c:v', 'libx264', '-crf', '18', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', card], 120000);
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
          '-c:v', 'libx264', '-crf', '18', '-preset', 'veryfast', '-c:a', 'aac', '-b:a', '160k', part], 600000);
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
    for (const s of sessions.values()) {
      clearInterval(s.timer);
      try { s.chatSocket?.destroy(); } catch { /* ignore */ }
      if (s.status === 'recording') { try { s.proc?.kill('SIGTERM'); } catch { /* ignore */ } }
    }
  }

  return {
    start, stop, manualClip, clipPeak, shutdown, addRequest, listRequests, setRequestPaid, dismissRequest, clipRequest, makeRecap, addWatch, removeWatch, listWatch,
    getSession: id => { const s = sessions.get(id); return s ? publicSession(s) : null; },
    listSessions: () => [...sessions.values()].map(publicSession),
    listClips: sessionId => sessionId
      ? (sessions.get(sessionId)?.clips || [])
      : [...sessions.values()].flatMap(s => s.clips),
  };
}
