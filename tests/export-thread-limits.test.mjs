// Hosted decoder/filter thread caps are host-posture only; encoder/audio
// quality arguments stay byte-for-byte identical.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  hostedDecoderThreadArgs, hostedFilterThreadArgs, isHostedMemoryPosture,
  EXPORT_PROFILES, buildVideoEncodeArgs,
} from '../server/export-profiles.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = fs.readFileSync(path.join(ROOT, 'server', 'index.js'), 'utf8');

test('hosted posture enables decoder and filter caps; local posture leaves them empty', () => {
  assert.equal(isHostedMemoryPosture({ LOW_MEMORY: '1' }), true);
  assert.equal(isHostedMemoryPosture({ RENDER: 'true' }), true);
  assert.equal(isHostedMemoryPosture({}), false);
  assert.deepEqual(hostedDecoderThreadArgs({ LOW_MEMORY: '1' }), ['-threads', '1']);
  assert.deepEqual(hostedFilterThreadArgs({ RENDER: 'true' }), ['-filter_threads', '1', '-filter_complex_threads', '1']);
  assert.deepEqual(hostedDecoderThreadArgs({}), []);
  assert.deepEqual(hostedFilterThreadArgs({}), []);
});

test('thread caps do not change resolution, fps, encoder profile or audio settings', () => {
  const standard = EXPORT_PROFILES.standard;
  const enc = buildVideoEncodeArgs(standard, { nvenc: false });
  assert.deepEqual(enc, [
    '-c:v', 'libx264', '-crf', '23', '-preset', 'veryfast', '-threads', '2',
    '-x264-params', 'rc-lookahead=10:bframes=0', '-r', '30', '-pix_fmt', 'yuv420p',
  ]);
  assert.equal(standard.width, 1080);
  assert.equal(standard.height, 1920);
  assert.equal(standard.fps, 30);
  assert.equal(standard.audioBitrate, '160k');
});

test('export route caps decoder threads on all templates, keeps filter cap on bounded podcast only, and keeps encoder profile logic', () => {
  assert.match(src, /const decoderThreads = hostedDecoderThreadArgs\(\);/);
  assert.match(src, /const filterThreads = boundedPodcast \? hostedFilterThreadArgs\(\) : \[\];/);
  assert.match(src, /const boundedPodcast = template === 'podcast' && Boolean\(process\.env\.RENDER \|\| process\.env\.LOW_MEMORY === '1'\);/);
  assert.match(src, /const encoderProfile = boundedPodcast/);
  assert.match(src, /'-c:a', 'aac', '-ar', '48000', '-b:a', exportProfile\.audioBitrate/);
});
