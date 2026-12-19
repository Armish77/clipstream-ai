// D6: hosted ASR backend pin + missing-key behaviour.
//
// Hosted transcription is Groq-or-nothing (the image ships no
// faster-whisper), but render.yaml relied on key-presence routing instead
// of pinning CLIPSTREAM_ASR_BACKEND=groq. These tests pin the config in
// every hosted/example surface and verify the failure mode that makes the
// pin safe: backend=groq with no GROQ_API_KEY must fail clearly and
// immediately in asr_worker.py — explicit error, no silent fallback to the
// dead local Whisper path, no retry/crash loop. No network, no real key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.join(here, '..');
const python = process.env.CLIPSTREAM_PYTHON || 'python3';

test('render.yaml pins CLIPSTREAM_ASR_BACKEND=groq (key stays a dashboard secret)', () => {
  const render = fs.readFileSync(path.join(repo, 'render.yaml'), 'utf8');
  assert.match(render, /- key: CLIPSTREAM_ASR_BACKEND\s*\n\s*value: "groq"/);
  assert.match(render, /- key: GROQ_API_KEY\s*\n\s*sync: false/);
});

test('staging + .env.example agree on the groq pin, with no embedded secret', () => {
  const staging = fs.readFileSync(path.join(repo, 'deploy', 'limited-staging.env.example'), 'utf8');
  assert.match(staging, /^CLIPSTREAM_ASR_BACKEND=groq$/m);
  const example = fs.readFileSync(path.join(repo, '.env.example'), 'utf8');
  assert.match(example, /^CLIPSTREAM_ASR_BACKEND=groq$/m);
  assert.match(example, /^GROQ_API_KEY=\s*$/m, '.env.example must carry an empty key placeholder only');
});

function runWorker(env) {
  return new Promise((resolve) => {
    const started = Date.now();
    execFile(python, [path.join(repo, 'server', 'asr_worker.py'), 'nonexistent.mp4', 'english'],
      { env, timeout: 30000 }, (error, stdout, stderr) => {
        resolve({ error, stdout, stderr, elapsedMs: Date.now() - started });
      });
  });
}

for (const [label, keyValue] of [['unset', undefined], ['empty', ''], ['whitespace', '   ']]) {
  test(`backend=groq with GROQ_API_KEY ${label}: explicit failure, no local fallback`, async (t) => {
    const env = { ...process.env, CLIPSTREAM_ASR_BACKEND: 'groq' };
    if (keyValue === undefined) delete env.GROQ_API_KEY;
    else env.GROQ_API_KEY = keyValue;
    const { error, stdout, stderr, elapsedMs } = await runWorker(env);
    if (error?.code === 'ENOENT') { t.skip(`python unavailable: ${error.message}`); return; }
    assert.ok(error, 'worker must exit non-zero');
    assert.equal(error.code, 1, 'clean exit 1, not a crash/traceback code');
    const output = `${stdout}\n${stderr}`;
    assert.match(output, /Groq ASR is configured but its credential is missing\./);
    assert.doesNotMatch(output, /faster_whisper|Local Whisper|falling back/i,
      'must not silently fall back to the dead local ASR path');
    assert.doesNotMatch(output, /Traceback/, 'explicit error, not an unhandled exception');
    assert.ok(elapsedMs < 15000, `fails fast (${elapsedMs} ms), no retry loop`);
  });
}
