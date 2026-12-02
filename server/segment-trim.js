/**
 * Segment-only pre-trim helper for remote HD rendering.
 *
 * Instead of uploading an entire 10-60 minute source MP4 (100-700 MB) from
 * Render's 5 GB/mo outbound allowance to the Freestyle render worker, we
 * stream-copy (-c copy, zero decode/encode, -copyts to preserve exact PTS)
 * a padded window around [startTime, startTime + duration], probe the
 * resulting segment's first video PTS, and rewrite the remote ffmpeg args
 * to seek to `relativeStart = startTime - segmentStartTime`.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_KEYFRAME_PAD_SEC = 4;

/**
 * Compute padded stream-copy window and nominal relative offset.
 * @param {number} startTime
 * @param {number} duration
 * @param {number} [padSec=DEFAULT_KEYFRAME_PAD_SEC]
 */
export function computeSegmentWindow(startTime, duration, padSec = DEFAULT_KEYFRAME_PAD_SEC) {
  const start = Math.max(0, Number(startTime) || 0);
  const dur = Math.max(1, Number(duration) || 1);
  const pad = Math.max(0, Number(padSec) || 0);
  const extractStart = Math.max(0, start - pad);
  const relativeStart = Math.max(0, start - extractStart);
  const extractDuration = relativeStart + dur + pad;
  return { extractStart, extractDuration, relativeStart, targetDuration: dur };
}

async function probeSegmentStartTime(segmentPath) {
  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=start_time',
      '-of', 'csv=p=0',
      segmentPath,
    ], { timeout: 15_000, windowsHide: true });
    const vStart = Number(String(stdout || '').trim());
    if (Number.isFinite(vStart) && vStart >= 0) return vStart;
  } catch { /* fall back to format start_time */ }
  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'error',
      '-show_entries', 'format=start_time',
      '-of', 'csv=p=0',
      segmentPath,
    ], { timeout: 15_000, windowsHide: true });
    const fStart = Number(String(stdout || '').trim());
    if (Number.isFinite(fStart) && fStart >= 0) return fStart;
  } catch { /* ignore */ }
  return null;
}

/**
 * Stream-copy a bounded segment from `inputPath` to `outputPath` preserving PTS (-copyts),
 * then probe the actual keyframe start time so downstream -accurate_seek -ss lands on
 * the exact intended frame regardless of GOP alignment or VFR.
 */
export async function extractClipSegment({
  inputPath,
  outputPath,
  startTime,
  duration,
  padSec = DEFAULT_KEYFRAME_PAD_SEC,
  timeoutMs = 60_000,
}) {
  const win = computeSegmentWindow(startTime, duration, padSec);
  await execFileAsync('ffmpeg', [
    '-y',
    '-hide_banner',
    '-loglevel', 'error',
    '-ss', String(win.extractStart),
    '-t', String(win.extractDuration),
    '-i', inputPath,
    '-c', 'copy',
    '-copyts',
    '-movflags', '+faststart',
    outputPath,
  ], { timeout: timeoutMs, windowsHide: true });

  const stat = await fs.promises.stat(outputPath);
  if (!stat.size) throw new Error('Extracted segment file is empty.');

  const actualStart = await probeSegmentStartTime(outputPath);
  const exactRelativeStart = actualStart !== null
    ? Math.max(0, Number((Math.max(0, Number(startTime) || 0) - actualStart).toFixed(4)))
    : win.relativeStart;

  return {
    ...win,
    actualStartTime: actualStart,
    relativeStart: exactRelativeStart,
    segmentBytes: stat.size,
  };
}

/**
 * Rewrite an assembled ffmpegArgs array so the primary input (`inputVideo`)
 * is replaced with `segmentPath` and its preceding `-ss <startTime>` is
 * updated to `relativeStart`. Filler, logo, sticker, and filtergraph args
 * remain untouched.
 */
export function rewriteFfmpegArgsForSegment(ffmpegArgs, inputVideo, segmentPath, relativeStart) {
  const args = [...ffmpegArgs];
  const inputIdx = args.findIndex((arg, idx) => idx > 0 && args[idx - 1] === '-i' && arg === inputVideo);
  if (inputIdx === -1) return args;

  args[inputIdx] = segmentPath;
  // Update the -ss argument that precedes the primary -i inputVideo
  for (let i = inputIdx - 2; i >= 0; i -= 1) {
    if (args[i] === '-ss') {
      args[i + 1] = String(relativeStart);
      break;
    }
  }
  return args;
}
