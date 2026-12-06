import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { computeSegmentWindow, extractClipSegment, rewriteFfmpegArgsForSegment } from '../server/segment-trim.js';

const execFileAsync = promisify(execFile);

test('computeSegmentWindow clamps negative start and preserves relative offset', () => {
  const w0 = computeSegmentWindow(1.5, 30, 4);
  assert.equal(w0.extractStart, 0);
  assert.equal(w0.relativeStart, 1.5);
  assert.equal(w0.extractDuration, 35.5);

  const w1 = computeSegmentWindow(120, 45, 4);
  assert.equal(w1.extractStart, 116);
  assert.equal(w1.relativeStart, 4);
  assert.equal(w1.extractDuration, 53);
});

test('rewriteFfmpegArgsForSegment replaces only primary -i and its preceding -ss', () => {
  const args = [
    '-y', '-accurate_seek', '-ss', '120', '-t', '30', '-i', '/tmp/full.mp4',
    '-stream_loop', '-1', '-t', '30', '-i', '/tmp/filler.mp4',
    '-i', '/tmp/logo.png', 'out.mp4',
  ];
  const rewritten = rewriteFfmpegArgsForSegment(args, '/tmp/full.mp4', '/tmp/seg.mp4', 4.12);
  assert.equal(rewritten[3], '4.12');
  assert.equal(rewritten[7], '/tmp/seg.mp4');
  assert.equal(rewritten[13], '/tmp/filler.mp4');
  assert.equal(rewritten[15], '/tmp/logo.png');
  assert.equal(args[7], '/tmp/full.mp4'); // pure, non-mutating
});

test('extractClipSegment preserves exact frame count and cuts size >50%', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'clipvoro-seg-test-'));
  try {
    const src = path.join(dir, 'src.mp4');
    const seg = path.join(dir, 'seg.mp4');
    const outFull = path.join(dir, 'out_full.mp4');
    const outSeg = path.join(dir, 'out_seg.mp4');
    await execFileAsync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30:duration=30',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=30',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '800k', '-g', '30',
      '-c:a', 'aac', '-b:a', '96k', src,
    ]);
    const srcSize = (await fs.stat(src)).size;
    const res = await extractClipSegment({ inputPath: src, outputPath: seg, startTime: 10, duration: 5, padSec: 2 });
    assert.ok(res.segmentBytes > 1000, 'segment should be non-empty');
    assert.ok(res.segmentBytes < srcSize * 0.5, `expected segment (${res.segmentBytes}) < 50% of source (${srcSize})`);

    await execFileAsync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-accurate_seek', '-ss', '10', '-t', '5', '-i', src, '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', outFull]);
    await execFileAsync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-accurate_seek', '-ss', String(res.relativeStart), '-t', '5', '-i', seg, '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', outSeg]);

    const probe = async (f) => JSON.parse((await execFileAsync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=nb_frames,duration', '-of', 'json', f])).stdout).streams[0];
    const pFull = await probe(outFull);
    const pSeg = await probe(outSeg);
    assert.equal(pSeg.nb_frames, pFull.nb_frames, 'exact frame-count parity');
    assert.equal(pSeg.duration, pFull.duration, 'exact duration parity');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
