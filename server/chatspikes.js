// Chat-spike moment finder for finished streams / VODs.
//
// The method (popularised for GTA 6 clipping): the audience tells you where
// the moment is. Download the stream's chat replay, count messages in
// 10-second buckets, and the buckets where chat explodes are the clips.
// Chat reacts a few seconds AFTER the moment, so every clip starts
// PRE_ROLL_SECONDS before its spike (the "-20 second trick").
//
// Sources:
//  - Twitch VODs: the v5 comments endpoint (the same chat-replay API
//    TwitchDownloader uses), read with Twitch's public web client id.
//  - YouTube videos that were livestreams: yt-dlp's live_chat subtitle
//    track, which carries every chat message with its replay offset.
// Everything here is best-effort: any failure returns null and the normal
// transcript/loudness pipeline carries on untouched. Nothing is fabricated —
// no chat replay, no chat signal.

import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';

const BUCKET_SECONDS = 10;
const PRE_ROLL_SECONDS = 20;
const CLIP_SECONDS = 45;
const TWITCH_CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko'; // Twitch's public web client id

export function parseTwitchVodId(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (!/(^|\.)twitch\.tv$/i.test(u.hostname)) return null;
    const m = u.pathname.match(/\/videos\/(\d+)/);
    return m ? m[1] : null;
  } catch { return null; }
}

export function parseYouTubeId(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (/(^|\.)youtu\.be$/i.test(u.hostname)) return u.pathname.slice(1).split('/')[0] || null;
    if (!/(^|\.)youtube\.com$/i.test(u.hostname)) return null;
    if (u.searchParams.get('v')) return u.searchParams.get('v');
    const m = u.pathname.match(/\/(?:live|shorts|embed)\/([\w-]{6,})/);
    return m ? m[1] : null;
  } catch { return null; }
}

async function fetchJson(url, headers, timeoutMs = 30000) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// Twitch chat replay: pages of comments, each with content_offset_seconds.
async function fetchTwitchChatOffsets(vodId, duration) {
  const offsets = [];
  let cursor = null;
  for (let page = 0; page < 600; page++) {
    const url = cursor
      ? `https://api.twitch.tv/v5/videos/${vodId}/comments?cursor=${encodeURIComponent(cursor)}`
      : `https://api.twitch.tv/v5/videos/${vodId}/comments?content_offset_seconds=0`;
    const data = await fetchJson(url, {
      'Client-ID': TWITCH_CLIENT_ID,
      'Accept': 'application/vnd.twitchtv.v5+json',
    });
    const comments = Array.isArray(data?.comments) ? data.comments : [];
    for (const c of comments) {
      const t = Number(c?.content_offset_seconds);
      if (Number.isFinite(t) && t >= 0) offsets.push(t);
    }
    cursor = data?._next || null;
    if (!cursor || !comments.length) break;
    const last = offsets[offsets.length - 1];
    if (duration && last > duration + 60) break;
  }
  return offsets;
}

// YouTube live-chat replay via yt-dlp's live_chat subtitle track. Retries
// with borrowed browser cookies when YouTube's bot wall blocks the plain
// attempt (same defence as live.js / index.js).
function fetchYouTubeChatOffsets(videoUrl, workDir) {
  return new Promise((resolve) => {
    const prefix = path.join(workDir, 'livechat-fetch');
    const file = `${prefix}.live_chat.json`;
    const attempt = (cookieArgs, remaining) => {
      execFile('python', ['-m', 'yt_dlp', ...cookieArgs, '--skip-download', '--no-warnings',
        '--write-subs', '--sub-langs', 'live_chat', '--sub-format', 'json',
        '-o', `${prefix}.%(ext)s`, videoUrl],
        { timeout: 240000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
          if (err || !fs.existsSync(file)) {
            // Only the bot wall earns a cookie retry — a video without a
            // chat replay should fail once, fast.
            if (remaining.length && /not a bot|Sign in to confirm/i.test(stderr || err?.message || '')) {
              return attempt(['--cookies-from-browser', remaining[0]], remaining.slice(1));
            }
            return resolve(null);
          }
          try {
            const offsets = [];
            for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
              if (!line.trim()) continue;
              try {
                const action = JSON.parse(line)?.replayChatItemAction;
                const ms = Number(action?.videoOffsetTimeMsec);
                if (Number.isFinite(ms) && ms >= 0) offsets.push(ms / 1000);
              } catch { /* one bad line never sinks the replay */ }
            }
            fs.rmSync(file, { force: true });
            resolve(offsets.length ? offsets : null);
          } catch { resolve(null); }
        });
    };
    attempt([], ['chrome', 'edge', 'firefox']);
  });
}

export function bucketize(offsets, duration, bucketSec = BUCKET_SECONDS) {
  const n = Math.max(1, Math.ceil((duration || (offsets.length ? Math.max(...offsets) : 0)) / bucketSec));
  const buckets = new Array(n).fill(0);
  for (const t of offsets) {
    const i = Math.floor(t / bucketSec);
    if (i >= 0 && i < n) buckets[i]++;
  }
  return buckets;
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// A spike is a run of buckets at least ~2.2x the typical (median) bucket and
// at least 8 messages in its peak bucket — quiet chats produce no spikes
// rather than noise clips.
export function findSpikes(buckets, duration, opts = {}) {
  const bucketSec = opts.bucketSec || BUCKET_SECONDS;
  const preRoll = opts.preRoll ?? PRE_ROLL_SECONDS;
  const clipLen = opts.clipLen || CLIP_SECONDS;
  const base = median(buckets.filter(b => b > 0));
  if (!base) return { baseline: 0, spikes: [] };
  const threshold = Math.max(base * 2.2, base + 6, 8);
  const spikes = [];
  let run = null;
  const flush = () => {
    if (!run) return;
    const start = Math.max(0, run.startIndex * bucketSec - preRoll);
    spikes.push({
      start,
      end: Math.min(duration || start + clipLen, start + clipLen),
      peakCount: run.peak,
      peakAt: run.peakIndex * bucketSec,
      baseline: Math.round(base * 10) / 10,
      multiple: Math.round((run.peak / base) * 10) / 10,
    });
    run = null;
  };
  buckets.forEach((count, i) => {
    if (count >= threshold) {
      if (!run) run = { startIndex: i, peak: count, peakIndex: i };
      else if (count > run.peak) { run.peak = count; run.peakIndex = i; }
    } else flush();
  });
  flush();
  spikes.sort((a, b) => b.peakCount - a.peakCount);
  const chosen = [];
  for (const s of spikes) {
    if (!chosen.some(x => Math.min(x.end, s.end) - Math.max(x.start, s.start) > clipLen * 0.3)) chosen.push(s);
    if (chosen.length >= 6) break;
  }
  return { baseline: Math.round(base * 10) / 10, spikes: chosen.sort((a, b) => a.start - b.start) };
}

// Main entry: chat candidates for a VOD URL, or null when the source has no
// readable chat replay. Never throws.
export async function getChatCandidates(sourceUrl, duration, workDir) {
  try {
    const twitchId = parseTwitchVodId(sourceUrl);
    const youtubeId = twitchId ? null : parseYouTubeId(sourceUrl);
    if (!twitchId && !youtubeId) return null;
    const offsets = twitchId
      ? await fetchTwitchChatOffsets(twitchId, duration)
      : await fetchYouTubeChatOffsets(sourceUrl, workDir);
    if (!offsets || offsets.length < 50) return null;
    const buckets = bucketize(offsets, duration);
    const { baseline, spikes } = findSpikes(buckets, duration);
    if (!spikes.length) return { source: twitchId ? 'twitch' : 'youtube', totalMessages: offsets.length, baseline, spikes: [], buckets, bucketSec: BUCKET_SECONDS };
    return { source: twitchId ? 'twitch' : 'youtube', totalMessages: offsets.length, baseline, spikes, buckets, bucketSec: BUCKET_SECONDS };
  } catch (err) {
    console.warn('Chat spike analysis unavailable:', err.message);
    return null;
  }
}
