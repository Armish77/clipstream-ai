// ASR script fallback (caption-intel round 4, REPORT4.md):
//  - Whisper auto-detection sometimes renders Hindi/Hinglish speech in
//    Arabic script (15/60 held-out code-switched utterances at large-v3,
//    each a total caption loss). The local path now retries ONCE with
//    forced Hindi when — and only when — the auto decode of a Hinglish
//    job contains Arabic script. Composite measured locally: WER 41.7%
//    vs 56.8% auto / 42.8% always-forced; English preservation 44.9%
//    (best of the three); zero flips.
//  - The Groq path carries the same retry behind
//    CLIPSTREAM_GROQ_SCRIPT_FALLBACK. It shipped default-off until the
//    hosted A/B verified Groq-side behaviour; the owner enabled it by
//    default on 2026-12-02 (REPORT_HOSTED_GROQ.md), with the env flag
//    kept as the explicit-off rollback switch.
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

async function pyJson(expr) {
  const code = [
    'import sys, json',
    `sys.path.insert(0, ${JSON.stringify(serverDir)})`,
    'import asr_worker',
    `print(json.dumps(${expr}))`,
  ].join('\n');
  const { stdout } = await run(python, ['-c', code], { timeout: 30000 });
  return JSON.parse(stdout.trim());
}

test('contains_arabic_script detects Arabic/Urdu script only', async (t) => {
  let probe;
  try { probe = await pyJson('asr_worker.contains_arabic_script("یہ ایک جملہ ہے")'); }
  catch (e) { t.skip(`python unavailable: ${e.message}`); return; }
  assert.equal(probe, true, 'Urdu sentence must be detected');
  assert.equal(await pyJson('asr_worker.contains_arabic_script("یہ test ہے")'), true, 'mixed Urdu/Latin must be detected');
  assert.equal(await pyJson('asr_worker.contains_arabic_script("यह एक वाक्य है")'), false, 'Devanagari must not be detected');
  assert.equal(await pyJson('asr_worker.contains_arabic_script("this is a test")'), false, 'Latin must not be detected');
  assert.equal(await pyJson('asr_worker.contains_arabic_script("भाई click करो")'), false, 'Devanagari+Latin mix must not be detected');
  assert.equal(await pyJson('asr_worker.contains_arabic_script("")'), false);
  assert.equal(await pyJson('asr_worker.contains_arabic_script(None)'), false);
});

test('segments_have_arabic_script scans segment text', async (t) => {
  let probe;
  try { probe = await pyJson('asr_worker.segments_have_arabic_script([{"text": "ठीक है"}, {"text": "ok"}])'); }
  catch (e) { t.skip(`python unavailable: ${e.message}`); return; }
  assert.equal(probe, false);
  assert.equal(await pyJson('asr_worker.segments_have_arabic_script([{"text": "ठीक है"}, {"text": "ٹھیک ہے"}])'), true);
  assert.equal(await pyJson('asr_worker.segments_have_arabic_script([])'), false);
  assert.equal(await pyJson('asr_worker.segments_have_arabic_script(None)'), false);
});

test('local path retries via the fallback wrapper at both call sites', () => {
  const src = fs.readFileSync(workerPath, 'utf8');
  assert.ok(src.includes('def transcribe_with_script_fallback(active_model, vad_params):'),
    'fallback wrapper must exist');
  assert.ok(src.includes('caption_mode == "hinglish" and language is None and segments_have_arabic_script(result)'),
    'retry must be gated to auto-language Hinglish decodes with Arabic output');
  assert.ok(src.includes('transcribe_with_script_fallback(model, vad_parameters_for_model(loaded_model))'),
    'primary decode must use the wrapper');
  assert.ok(src.includes('transcribe_with_script_fallback(model, vad_parameters_for_model(actual_model))'),
    'CPU retry must use the wrapper');
  assert.ok(src.includes('transcribe_all(active_model, task, "hi", vad_params)'),
    'retry must force Hindi exactly once');
});

test('Groq script fallback is default-on with an explicit-off rollback switch', () => {
  const src = fs.readFileSync(workerPath, 'utf8');
  assert.ok(src.includes('CLIPSTREAM_GROQ_SCRIPT_FALLBACK'), 'env flag must gate the Groq retry');
  assert.ok(src.includes('def groq_script_fallback_enabled():'), 'a single switch helper must decide');
  assert.ok(src.includes('return setting not in ("0", "off", "false", "no")'),
    'default must be ON; only explicit off values restore auto-only behaviour');
  assert.ok(src.includes('and groq_script_fallback_enabled()'), 'the retry must consult the switch');
  assert.ok(!src.includes('os.environ.get("CLIPSTREAM_GROQ_SCRIPT_FALLBACK", "").lower() in ("1", "on", "true")'),
    'the old default-off gate must be gone');
  assert.ok(src.includes('base_fields + [("language", "hi")] + word_and_segment'),
    'Groq retry must re-post with forced Hindi');
});
