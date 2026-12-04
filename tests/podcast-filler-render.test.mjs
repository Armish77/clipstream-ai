// Regression: podcast rendering failed 3/3 in pre-production verification
// ("Could not render the podcast preview." / "Could not render this HD
// clip.", fast failures) while podcast framing and the standard/gameplay
// templates rendered the same sources fine. Root cause: for the podcast
// filler size (1080x960), ensureFillerLoop returned
// public/assets/sky-parkour.mp4 when no gameplay library was installed —
// a file that was never shipped — so FFmpeg died opening its second
// input: "Error opening input file .../sky-parkour.mp4: No such file or
// directory". The gameplay size (1080x740) never hit this because it
// generates its loop. These tests pin the contract the render path
// relies on: the filler path handed to FFmpeg must exist and must open
// as a real video input in the podcast stack.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

process.env.VIRACUT_NO_LISTEN = '1';
const { ensureFillerLoop } = await import('../server/index.js');

test('podcast filler (1080x960) resolves to a file that exists', async () => {
  const filler = await ensureFillerLoop('1080x960', 'podcast-filler-regression');
  assert.ok(fs.existsSync(filler), `podcast filler must exist on disk, got: ${filler}`);
  const { stdout } = await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', filler], { timeout: 30000 });
  assert.equal(stdout.trim(), 'video', 'podcast filler must probe as a video stream');
});

test('podcast filler opens as the second input of a stack render', async () => {
  const filler = await ensureFillerLoop('1080x960', 'podcast-filler-regression');
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'podcast-filler-')), 'stack.mp4');
  // Mirror the podcast render shape: source on top, filler loop below,
  // vstacked — the exact arrangement that failed pre-fix.
  await run('ffmpeg', ['-y',
    '-f', 'lavfi', '-i', 'color=c=0x336699:s=360x320:r=24:d=1',
    '-stream_loop', '-1', '-t', '1', '-i', filler,
    '-filter_complex',
    '[0:v]scale=360:320,setsar=1[top];[1:v]scale=360:320,setsar=1,fps=24[bot];[top][bot]vstack=inputs=2:shortest=1[v]',
    '-map', '[v]', '-t', '1', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '26', out],
    { timeout: 120000 });
  assert.ok(fs.statSync(out).size > 0, 'stack render with podcast filler must produce output');
  const { stdout } = await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height', '-of', 'csv=p=0', out], { timeout: 30000 });
  assert.equal(stdout.trim(), '360,640');
});

test('gameplay filler (1080x740) still resolves to an existing file', async () => {
  const filler = await ensureFillerLoop('1080x740', 'podcast-filler-regression');
  assert.ok(fs.existsSync(filler), `gameplay filler must exist on disk, got: ${filler}`);
});
