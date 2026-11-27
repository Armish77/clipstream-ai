#!/usr/bin/env node
/**
 * Export-profile benchmark.
 *
 * Re-renders the same clip window with every delivery profile through the
 * real 1080x1920 pipeline shape (portrait crop + burned caption band is
 * left out on purpose: the point is the encoder, not the ASS rungs, and a
 * caption-free run keeps the comparison honest across profiles), then
 * reports actual file size, average bitrate, wall time and the child
 * process's peak RSS.
 *
 * Usage:
 *   node benchmark/export-profiles.mjs <video.mp4> [startSeconds] [durationSeconds]
 *   node benchmark/export-profiles.mjs source.mp4 8 23
 *
 * Peak memory is read from /proc/<pid>/status (VmHWM) on Linux; on other
 * platforms that column is n/a. FFmpeg must be on PATH.
 */

import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { EXPORT_PROFILE_NAMES, EXPORT_PROFILES, buildVideoEncodeArgs, outputSizeArgs } from '../server/export-profiles.js';

const execFileP = promisify(execFile);

function peakRssSampler(pid) {
  let peakKb = 0;
  const timer = setInterval(() => {
    try {
      const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
      const m = /VmHWM:\s+(\d+) kB/.exec(status);
      if (m) peakKb = Math.max(peakKb, Number(m[1]));
    } catch { /* process gone */ }
  }, 50);
  timer.unref?.();
  return () => { clearInterval(timer); return peakKb; };
}

async function probe(file) {
  const { stdout } = await execFileP('ffprobe', [
    '-v', 'error', '-print_format', 'json',
    '-show_entries', 'format=size,duration,bit_rate',
    '-show_entries', 'stream=codec_name,width,height,avg_frame_rate',
    file,
  ]);
  return JSON.parse(stdout);
}

async function render(input, start, duration, profile, outPath) {
  const args = [
    '-y', '-accurate_seek', '-ss', String(start), '-t', String(duration), '-i', input,
    '-vf', 'scale=1080:1920:force_original_aspect_ratio=increase:flags=lanczos,crop=1080:1920,setsar=1',
    ...buildVideoEncodeArgs(profile),
    ...outputSizeArgs(profile),
    '-c:a', 'aac', '-b:a', profile.audioBitrate,
    '-movflags', '+faststart', outPath,
  ];
  const startedAt = Date.now();
  const child = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
  const stopSampler = peakRssSampler(child.pid);
  let stderr = '';
  child.stderr.on('data', d => { stderr += d.toString(); });
  const code = await new Promise(resolve => child.on('close', resolve));
  const peakKb = stopSampler();
  if (code !== 0) throw new Error(`ffmpeg exited ${code}: ${stderr.slice(-400)}`);
  return { elapsedMs: Date.now() - startedAt, peakRssMb: peakKb ? Math.round(peakKb / 1024) : null };
}

async function main() {
  const input = path.resolve(process.argv[2] || '');
  const start = Number(process.argv[3] || 8);
  const duration = Number(process.argv[4] || 23);
  if (!fs.existsSync(input)) {
    console.error('usage: node benchmark/export-profiles.mjs <video.mp4> [start] [duration]');
    process.exit(2);
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viracut-bench-'));
  const rows = [];
  try {
    for (const name of EXPORT_PROFILE_NAMES) {
      const profile = EXPORT_PROFILES[name];
      const out = path.join(tmpDir, `${name}.mp4`);
      const run = await render(input, start, duration, profile, out);
      const p = await probe(out);
      const sizeBytes = Number(p.format?.size || 0);
      rows.push({
        profile: name,
        resolution: `${profile.width}x${profile.height}`,
        crf: profile.crf,
        preset: profile.preset,
        fps: profile.fps,
        sizeMb: +(sizeBytes / 1048576).toFixed(2),
        kbps: Math.round((Number(p.format?.bit_rate || 0)) / 1000),
        seconds: +(run.elapsedMs / 1000).toFixed(1),
        realtimeFactor: +(Number(p.format?.duration || duration) / (run.elapsedMs / 1000)).toFixed(2),
        peakRssMb: run.peakRssMb,
        file: out,
      });
      console.log(`[bench] ${name.padEnd(9)} ${rows.at(-1).sizeMb} MB  ${rows.at(-1).kbps} kbps  ${rows.at(-1).seconds}s  peak ${run.peakRssMb ?? 'n/a'} MB`);
    }
    console.log('\n| profile | resolution | CRF | preset | fps | size | bitrate | encode time | x realtime | peak RSS |');
    console.log('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const r of rows) {
      console.log(`| ${r.profile} | ${r.resolution} | ${r.crf} | ${r.preset} | ${r.fps} | ${r.sizeMb} MB | ${r.kbps} kbps | ${r.seconds}s | ${r.realtimeFactor}× | ${r.peakRssMb ?? 'n/a'} MB |`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch(err => { console.error(err.message); process.exit(1); });
