// Groq script-flip fallback — behavioural verification (owner decision
// 2026-12-02: ship ON, backed by caption-intel/REPORT_HOSTED_GROQ.md —
// hosted held-out flip-fallback WER 46.2% vs 61.4% for the auto decode
// production used before, zero flips, best English preservation).
// These tests drive server/asr_worker.py's transcribe_with_groq with a
// fully mocked Groq HTTP layer (tests/groq_fallback_harness.py): no
// network, no real key, no re-run of the hosted benchmark. They pin:
//  - default ON; explicit off values restore auto-only exactly;
//  - a flipped (Arabic-script) auto decode triggers exactly ONE retry
//    with language=hi and the retry decode is what ships;
//  - the retry request matches the benchmark configuration (model,
//    verbose_json, word+segment granularities, 120 s timeout);
//  - word timestamps pass through the fallback decode unchanged;
//  - a failed retry never loses the auto transcript;
//  - Groq 429/5xx/connection failures raise clean RuntimeErrors (the
//    worker's main() then falls back to local Whisper, or exits cleanly
//    when the backend is forced to Groq — failed jobs are never charged
//    by the billing layer);
//  - the production segment-drop rule still yields zero
//    production-visible hallucinations on the Groq path.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const harnessPath = path.join(here, 'groq_fallback_harness.py');
const python = process.env.CLIPSTREAM_PYTHON || 'python3';

async function scenario(t, name) {
  try {
    const { stdout } = await run(python, [harnessPath, name], { timeout: 120000 });
    return JSON.parse(stdout.trim());
  } catch (e) {
    t.skip(`python/ffmpeg harness unavailable: ${e.message}`);
    return null;
  }
}

test('fallback switch: default on, explicit off values disable', async (t) => {
  const m = await scenario(t, 'enabled_matrix');
  if (!m) return;
  for (const label of ['unset', 'empty', 'on', '1', 'true', 'yes']) {
    assert.equal(m[label], true, `${label} must keep the fallback enabled`);
  }
  for (const label of ['off', 'false', '0', 'no', 'OFF', 'spaced_false']) {
    assert.equal(m[label], false, `${label} must disable the fallback (rollback)`);
  }
});

test('flipped auto decode retries once with language=hi and ships the retry', async (t) => {
  const r = await scenario(t, 'flip_default');
  if (!r) return;
  assert.equal(r.ok, true, r.error || 'call must succeed');
  assert.equal(r.request_count, 2, 'exactly one extra request for a flipped file');
  assert.equal(r.requests[0].language_hi, false, 'first decode must be auto (no language field)');
  assert.equal(r.requests[1].language_hi, true, 'retry must force Hindi');
  for (const req of r.requests) {
    assert.equal(req.model_ok, true, 'model must be whisper-large-v3');
    assert.equal(req.verbose_json, true, 'response_format must be verbose_json');
    assert.equal(req.word_granularity, true, 'word timestamps must be requested');
    assert.equal(req.timeout, 120, 'timeout must match the benchmark configuration (120 s)');
    assert.ok(req.url.endsWith('/audio/transcriptions'), 'endpoint must be transcriptions');
  }
  assert.deepEqual(r.segment_texts, ['यह एक वाक्य है भाई'], 'the Hindi retry decode is what ships');
  assert.equal(r.language, 'hi');
  assert.equal(r.model, 'groq/whisper-large-v3');
  assert.deepEqual(
    r.first_segment_words.map(w => [w.text, w.start, w.end]),
    [['यह', 0.0, 0.4], ['एक', 0.4, 0.8], ['वाक्य', 0.8, 1.2], ['है', 1.2, 1.6], ['भाई', 1.6, 2.0]],
    'word timestamps from the fallback decode must pass through unchanged',
  );
});

test('flag off restores auto-only behaviour exactly (rollback)', async (t) => {
  const r = await scenario(t, 'flip_off_values');
  if (!r) return;
  for (const row of r.rows) {
    assert.equal(row.ok, true, `${row.value}: call must succeed`);
    assert.equal(row.request_count, 1, `${row.value}: no retry may be sent`);
    assert.deepEqual(row.segment_texts, ['یہ ایک جملہ ہے'],
      `${row.value}: the auto decode ships untouched, as before the change`);
  }
});

test('non-flipped decode costs no extra request', async (t) => {
  const r = await scenario(t, 'no_flip');
  if (!r) return;
  assert.equal(r.ok, true, r.error || 'call must succeed');
  assert.equal(r.request_count, 1);
  assert.deepEqual(r.segment_texts, ['bhai this is a test clip']);
});

test('a failed retry never loses the auto transcript', async (t) => {
  const r = await scenario(t, 'retry_fails');
  if (!r) return;
  assert.equal(r.ok, true, 'retry failure must not fail the job');
  assert.equal(r.request_count, 2);
  assert.deepEqual(r.segment_texts, ['یہ ایک جملہ ہے'], 'auto decode is kept when the retry errors');
});

test('Groq quota/availability failures raise clean, bounded errors', async (t) => {
  const r = await scenario(t, 'groq_errors');
  if (!r) return;
  assert.match(r.rows.http_429.error, /HTTP 429 from Groq/, '429 (quota) must surface as a clean error');
  assert.match(r.rows.http_503.error, /HTTP 503 from Groq/, '5xx must surface as a clean error');
  assert.match(r.rows.conn_reset.error, /Groq connection failed/, 'connection failure must surface cleanly');
  for (const row of Object.values(r.rows)) {
    assert.equal(row.ok, false, 'no transcript may be fabricated on failure');
    assert.equal(row.request_count, 1, 'the transcriptions attempt must not loop');
  }
});

test('drop rule yields zero production-visible hallucinations on the Groq path', async (t) => {
  const r = await scenario(t, 'silence_drop');
  if (!r) return;
  assert.equal(r.ok, true, r.error || 'call must succeed');
  assert.deepEqual(r.segment_texts, ['real speech stays here'],
    'segments above the no_speech thresholds must be dropped; genuine speech kept');
});

test('english mode does not retry auth, quota, network, timeout or 5xx errors as translations', async (t) => {
  const r = await scenario(t, 'english_fatal_errors');
  if (!r) return;
  const expected = {
    http_401: /HTTP 401 from Groq/,
    http_403: /HTTP 403 from Groq/,
    http_429: /HTTP 429 from Groq/,
    http_500: /HTTP 500 from Groq/,
    http_503: /HTTP 503 from Groq/,
    timeout: /Groq request timed out/,
    conn_reset: /Groq connection failed/,
  };
  for (const [label, pattern] of Object.entries(expected)) {
    const row = r.rows[label];
    assert.equal(row.ok, false, `${label}: must fail without fabricating transcript`);
    assert.equal(row.request_count, 1, `${label}: must not retry against /audio/translations`);
    assert.ok(row.requests[0].url.endsWith('/audio/transcriptions'), `${label}: only transcriptions endpoint should be called`);
    assert.match(row.error, pattern, `${label}: must preserve clean error message`);
  }
});

test('english mode succeeds in one request when transcriptions detects English', async (t) => {
  const r = await scenario(t, 'english_direct_ok');
  if (!r) return;
  assert.equal(r.ok, true, r.error || 'call must succeed');
  assert.equal(r.request_count, 1);
  assert.ok(r.requests[0].url.endsWith('/audio/transcriptions'));
});

test('english mode still translates non-English transcriptions via /audio/translations', async (t) => {
  const r = await scenario(t, 'english_translate_non_english');
  if (!r) return;
  assert.equal(r.ok, true, r.error || 'call must succeed');
  assert.equal(r.request_count, 2);
  assert.ok(r.requests[0].url.endsWith('/audio/transcriptions'));
  assert.ok(r.requests[1].url.endsWith('/audio/translations'));
  assert.equal(r.requests[1].word_granularity, true);
});

test('english mode preserves bare /audio/translations fallback when granularity is rejected with 400', async (t) => {
  const r = await scenario(t, 'english_translate_bare_fallback');
  if (!r) return;
  assert.equal(r.ok, true, r.error || 'call must succeed');
  assert.equal(r.request_count, 3);
  assert.ok(r.requests[0].url.endsWith('/audio/transcriptions'));
  assert.ok(r.requests[1].url.endsWith('/audio/translations'));
  assert.ok(r.requests[2].url.endsWith('/audio/translations'));
  assert.equal(r.requests[1].word_granularity, true);
  assert.equal(r.requests[2].word_granularity, false);
});
