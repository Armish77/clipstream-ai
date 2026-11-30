// ASR VAD policy (caption-intel rounds 2-3, REPORT2.md §11B):
//  - the small model (live path + local fallback) uses tunedB VAD:
//    production min_silence 400ms + min_speech 250ms + speech_pad 1000ms
//    (NASA deletion 6.7% -> 0.5%, zero hallucination-panel insertions)
//  - large-v3 and every other size keep production VAD verbatim
//    (tunedB REGRESSES at large-v3: mall deletion 40.9% vs 28.2%)
// The policy lives in asr_worker.py's vad_parameters_for_model(); these
// tests execute that helper with the suite's Python and pin the wiring.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const serverDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server');
const workerPath = path.join(serverDir, 'asr_worker.py');
const python = process.env.CLIPSTREAM_PYTHON || 'python3';

const TUNED_B = { min_silence_duration_ms: 400, min_speech_duration_ms: 250, speech_pad_ms: 1000 };
const PRODUCTION = { min_silence_duration_ms: 400 };

async function vadFor(label) {
  const code = [
    'import sys, json',
    `sys.path.insert(0, ${JSON.stringify(serverDir)})`,
    'import asr_worker',
    `print(json.dumps(asr_worker.vad_parameters_for_model(${JSON.stringify(label)})))`,
  ].join('\n');
  const { stdout } = await run(python, ['-c', code], { timeout: 30000 });
  return JSON.parse(stdout.trim());
}

test('small model decodes use tunedB VAD parameters', async (t) => {
  let got;
  try { got = await vadFor('small'); } catch (e) { t.skip(`python unavailable: ${e.message}`); return; }
  assert.deepEqual(got, TUNED_B);
  assert.deepEqual(await vadFor('small (fallback)'), TUNED_B);
  assert.deepEqual(await vadFor('small (CPU fallback)'), TUNED_B);
});

test('large-v3 and other sizes keep production VAD parameters', async (t) => {
  let got;
  try { got = await vadFor('large-v3'); } catch (e) { t.skip(`python unavailable: ${e.message}`); return; }
  assert.deepEqual(got, PRODUCTION);
  assert.deepEqual(await vadFor('large-v3 (CPU fallback)'), PRODUCTION);
  assert.deepEqual(await vadFor('base'), PRODUCTION);
  assert.deepEqual(await vadFor(''), PRODUCTION);
});

test('transcribe_all receives the per-model VAD policy at both call sites', () => {
  const src = fs.readFileSync(workerPath, 'utf8');
  assert.ok(src.includes('"vad_parameters": active_vad_parameters'), 'kwargs must use the passed policy');
  assert.ok(src.includes('vad_parameters_for_model(loaded_model)'), 'primary decode must pass the policy');
  assert.ok(src.includes('vad_parameters_for_model(actual_model)'), 'CPU retry must pass the same policy');
});
