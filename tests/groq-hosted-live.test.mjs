// Optional real hosted Groq test. Skipped unless BOTH an API key and explicit
// authorization flag are present. Never run automatically in normal tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const execFileP = promisify(execFile);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const enabled = process.env.CLIPSTREAM_REAL_GROQ_TEST === '1' && Boolean((process.env.GROQ_API_KEY || '').trim());

test('authorized real Groq transcription', { skip: !enabled }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'groq-live-'));
  try {
    const source = path.join(ROOT, 'public', 'demo', 'demo-sample.mp4');
    const audio = path.join(dir, 'sample.mp4');
    await execFileP('ffmpeg', ['-y', '-v', 'error', '-i', source, '-t', '3', '-ac', '1', '-ar', '16000', audio]);
    const python = process.env.CLIPSTREAM_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
    const { stdout } = await execFileP(python, [path.join(ROOT, 'server', 'asr_worker.py'), audio, 'english'], {
      timeout: 120000,
      env: { ...process.env, CLIPSTREAM_ASR_BACKEND: 'groq' },
    });
    const result = JSON.parse(stdout);
    assert.ok(Array.isArray(result.segments), 'real Groq call must return a segments array');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
