// ASR transcript cache identity — behavioural tests (release-hardening).
//
// Bug fixed: transcribeCachedSource's cache identity omitted (a) the
// effective Groq script-fallback state and (b) the ASR backend route, so
// flipping CLIPSTREAM_GROQ_SCRIPT_FALLBACK or switching backend silently
// reused an incompatible cached transcript. The identity is now
// 'caption-v4' with backend + fallback components appended; the namespace
// bump makes every pre-fix ('caption-v3') sidecar unreachable, because the
// cache read requires exact identity equality.
//
// These tests exercise the REAL cache read/write path of
// transcribeCachedSource, not only a string builder. server/index.js
// resolves its Python via process.env.CLIPSTREAM_PYTHON (PYTHON_EXE) at
// import time, so this file points CLIPSTREAM_PYTHON at a small stub
// executable BEFORE importing it. The stub stands in for asr_worker.py:
// it ignores the real worker arguments, counts its own invocations, and
// prints a canned JSON transcript whose segment text encodes the env it
// was invoked under (fallback value / backend value / Groq-key presence,
// inherited from the server process env). That lets the tests count
// worker invocations and distinguish which configuration produced a
// cached transcript. What is being tested is Node's cache identity, not
// the Python worker's transcription behaviour.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'asr-cache-identity-'));
const counterPath = path.join(work, 'counter.txt');
fs.writeFileSync(counterPath, '0');

const stubPath = path.join(work, 'stub-python');
fs.writeFileSync(stubPath, [
  '#!/usr/bin/env python3',
  'import os, json',
  'counter = os.environ.get("ASR_STUB_COUNTER")',
  'if counter:',
  '    try:',
  '        n = int(open(counter).read().strip() or "0")',
  '    except Exception:',
  '        n = 0',
  '    open(counter, "w").write(str(n + 1))',
  'fb = os.environ.get("CLIPSTREAM_GROQ_SCRIPT_FALLBACK") or "<unset>"',
  'backend = os.environ.get("CLIPSTREAM_ASR_BACKEND") or "<unset>"',
  'key = "yes" if (os.environ.get("GROQ_API_KEY") or "").strip() else "no"',
  'marker = "fb=%s backend=%s key=%s" % (fb, backend, key)',
  'print(json.dumps({"language": "en", "model": "stub", "segments": [{"start": 0, "end": 1, "text": marker}]}))',
  '',
].join('\n'));
fs.chmodSync(stubPath, 0o755);

process.env.VIRACUT_NO_LISTEN = '1';
process.env.ENABLE_SCHEDULER = '0';
process.env.CLIPSTREAM_PYTHON = stubPath;
process.env.ASR_STUB_COUNTER = counterPath;

let transcribeCachedSource;
let resolveAsrCacheConfig;
before(async () => {
  ({ transcribeCachedSource, resolveAsrCacheConfig } = await import('../server/index.js'));
});

const ENV_KEYS = ['CLIPSTREAM_GROQ_SCRIPT_FALLBACK', 'CLIPSTREAM_ASR_BACKEND', 'GROQ_API_KEY', 'CLIPSTREAM_ASR_MODEL'];
function setEnv(values) {
  for (const key of ENV_KEYS) {
    if (values[key] === undefined) delete process.env[key];
    else process.env[key] = values[key];
  }
}
function invocations() {
  return Number.parseInt(fs.readFileSync(counterPath, 'utf8').trim() || '0', 10);
}
function makeMedia(name) {
  const dir = fs.mkdtempSync(path.join(work, name + '-'));
  const file = path.join(dir, 'media.mp4');
  fs.writeFileSync(file, Buffer.from('dummy-media-' + name));
  return file;
}
function readSidecar(file, language = 'english') {
  return JSON.parse(fs.readFileSync(file + '.' + language + '.asr.json', 'utf8'));
}

test('(e) resolver switch matrix matches the Python off-set and backend route exactly', () => {
  // Fallback: mirrors groq_script_fallback_enabled() in asr_worker.py —
  // stripped/lower-cased value is OFF only for 0/off/false/no.
  const fbCases = [
    [{}, 'fb-on'],
    [{ CLIPSTREAM_GROQ_SCRIPT_FALLBACK: '' }, 'fb-on'],
    [{ CLIPSTREAM_GROQ_SCRIPT_FALLBACK: 'on' }, 'fb-on'],
    [{ CLIPSTREAM_GROQ_SCRIPT_FALLBACK: '1' }, 'fb-on'],
    [{ CLIPSTREAM_GROQ_SCRIPT_FALLBACK: 'true' }, 'fb-on'],
    [{ CLIPSTREAM_GROQ_SCRIPT_FALLBACK: 'yes' }, 'fb-on'],
    [{ CLIPSTREAM_GROQ_SCRIPT_FALLBACK: 'anything-else' }, 'fb-on'],
    [{ CLIPSTREAM_GROQ_SCRIPT_FALLBACK: '0' }, 'fb-off'],
    [{ CLIPSTREAM_GROQ_SCRIPT_FALLBACK: 'off' }, 'fb-off'],
    [{ CLIPSTREAM_GROQ_SCRIPT_FALLBACK: 'false' }, 'fb-off'],
    [{ CLIPSTREAM_GROQ_SCRIPT_FALLBACK: 'no' }, 'fb-off'],
    [{ CLIPSTREAM_GROQ_SCRIPT_FALLBACK: 'OFF' }, 'fb-off'],
    [{ CLIPSTREAM_GROQ_SCRIPT_FALLBACK: ' False ' }, 'fb-off'],
    [{ CLIPSTREAM_GROQ_SCRIPT_FALLBACK: ' No ' }, 'fb-off'],
  ];
  for (const [env, expected] of fbCases) {
    assert.equal(resolveAsrCacheConfig(env).fallbackComponent, expected, `fallback for ${JSON.stringify(env)}`);
  }
  // Backend: mirrors main() in asr_worker.py — backend lower-cased,
  // key stripped; 'local' if backend=='local' or no key, 'groq' if key
  // present and backend=='groq', otherwise 'groq-auto'.
  const backendCases = [
    [{}, 'local'],
    [{ CLIPSTREAM_ASR_BACKEND: 'groq' }, 'local'], // forced groq without a key cannot run; route component is local per spec
    [{ CLIPSTREAM_ASR_BACKEND: 'local', GROQ_API_KEY: 'k' }, 'local'],
    [{ CLIPSTREAM_ASR_BACKEND: 'LOCAL', GROQ_API_KEY: 'k' }, 'local'],
    [{ GROQ_API_KEY: 'k' }, 'groq-auto'],
    [{ GROQ_API_KEY: '  k  ', CLIPSTREAM_ASR_BACKEND: '' }, 'groq-auto'],
    [{ GROQ_API_KEY: 'k', CLIPSTREAM_ASR_BACKEND: 'auto' }, 'groq-auto'],
    [{ GROQ_API_KEY: 'k', CLIPSTREAM_ASR_BACKEND: 'groq' }, 'groq'],
    [{ GROQ_API_KEY: 'k', CLIPSTREAM_ASR_BACKEND: 'Groq' }, 'groq'],
    [{ GROQ_API_KEY: '   ' }, 'local'], // whitespace-only key counts as no key (Python .strip())
  ];
  for (const [env, expected] of backendCases) {
    assert.equal(resolveAsrCacheConfig(env).backendComponent, expected, `backend for ${JSON.stringify(env)}`);
  }
});

test('(a) fallback ON then OFF: separate invocations, separate identities, no cross-serving', async () => {
  const file = makeMedia('fallback-on-off');
  const start = invocations();

  setEnv({ CLIPSTREAM_ASR_BACKEND: 'local' }); // fallback unset => ON
  const onResult = await transcribeCachedSource(file, 'english');
  assert.equal(invocations(), start + 1, 'first call invokes the worker');
  assert.match(onResult.segments[0].text, /fb=<unset>/);
  const onIdentity = readSidecar(file).identity;
  assert.ok(onIdentity.startsWith('caption-v4|'), `identity is caption-v4: ${onIdentity}`);
  assert.ok(onIdentity.endsWith('|local|fb-on'), `identity ends with backend+fallback: ${onIdentity}`);

  setEnv({ CLIPSTREAM_ASR_BACKEND: 'local', CLIPSTREAM_GROQ_SCRIPT_FALLBACK: 'off' });
  const offResult = await transcribeCachedSource(file, 'english');
  assert.equal(invocations(), start + 2, 'fallback flip must invoke the worker again, not serve the ON cache');
  assert.match(offResult.segments[0].text, /fb=off/);
  assert.notEqual(offResult.segments[0].text, onResult.segments[0].text, 'OFF run must NOT receive the ON transcript');
  const offIdentity = readSidecar(file).identity;
  assert.ok(offIdentity.endsWith('|local|fb-off'), `identity ends with backend+fallback: ${offIdentity}`);
  assert.notEqual(offIdentity, onIdentity, 'ON and OFF identities are distinct');
});

test('(a-reverse) fallback OFF then ON: separate invocations, no cross-serving', async () => {
  const file = makeMedia('fallback-off-on');
  const start = invocations();

  setEnv({ CLIPSTREAM_ASR_BACKEND: 'local', CLIPSTREAM_GROQ_SCRIPT_FALLBACK: 'no' });
  const offResult = await transcribeCachedSource(file, 'english');
  assert.equal(invocations(), start + 1);
  assert.match(offResult.segments[0].text, /fb=no/);

  setEnv({ CLIPSTREAM_ASR_BACKEND: 'local' }); // unset => ON
  const onResult = await transcribeCachedSource(file, 'english');
  assert.equal(invocations(), start + 2, 'turning the fallback back ON must invoke the worker again');
  assert.match(onResult.segments[0].text, /fb=<unset>/);
  assert.notEqual(onResult.segments[0].text, offResult.segments[0].text, 'ON run must NOT receive the OFF transcript');
});

test('(b) backend switch: separate entries, no cross-serving', async () => {
  const file = makeMedia('backend-switch');
  const start = invocations();

  setEnv({ CLIPSTREAM_ASR_BACKEND: 'local' }); // no Groq key
  const localResult = await transcribeCachedSource(file, 'english');
  assert.equal(invocations(), start + 1);
  assert.match(localResult.segments[0].text, /backend=local key=no/);
  assert.ok(readSidecar(file).identity.endsWith('|local|fb-on'));

  // The stub ignores the dummy key and still returns canned JSON — it
  // stands in for the real worker; Node's cache identity is what is
  // being tested here.
  setEnv({ CLIPSTREAM_ASR_BACKEND: 'groq', GROQ_API_KEY: 'dummy-test-key' });
  const groqResult = await transcribeCachedSource(file, 'english');
  assert.equal(invocations(), start + 2, 'backend switch must invoke the worker again, not serve the local cache');
  assert.match(groqResult.segments[0].text, /backend=groq key=yes/);
  assert.notEqual(groqResult.segments[0].text, localResult.segments[0].text, 'groq run must NOT receive the local transcript');
  assert.ok(readSidecar(file).identity.endsWith('|groq|fb-on'));

  setEnv({ GROQ_API_KEY: 'dummy-test-key' }); // backend unset with a key => groq-auto
  const autoResult = await transcribeCachedSource(file, 'english');
  assert.equal(invocations(), start + 3, 'groq-auto is a third distinct cache entry');
  assert.match(autoResult.segments[0].text, /backend=<unset> key=yes/);
  assert.ok(readSidecar(file).identity.endsWith('|groq-auto|fb-on'));
});

test('(c) pre-fix caption-v3 sidecar is never served', async () => {
  const file = makeMedia('prefix-poison');
  const stat = fs.statSync(file);
  setEnv({ CLIPSTREAM_ASR_BACKEND: 'local' });
  const model = process.env.CLIPSTREAM_ASR_MODEL || 'large-v3';
  const oldIdentity = ['caption-v3', stat.size, stat.mtimeMs, 'english', model].join('|');
  const poison = { segments: [{ start: 0, end: 1, text: 'POISON-PREFIX-TRANSCRIPT' }] };
  fs.writeFileSync(file + '.english.asr.json', JSON.stringify({ identity: oldIdentity, result: poison }));

  const start = invocations();
  const result = await transcribeCachedSource(file, 'english');
  assert.equal(invocations(), start + 1, 'worker must be invoked; the pre-fix entry must not satisfy the cache');
  assert.notEqual(result.segments[0].text, 'POISON-PREFIX-TRANSCRIPT', 'poison transcript must NOT be returned');
  assert.match(result.segments[0].text, /fb=/, 'result comes from the stub worker');
  assert.ok(readSidecar(file).identity.startsWith('caption-v4|'), 'sidecar is rewritten under the caption-v4 identity');
});

test('(d) cache still works: identical calls with identical env invoke the worker exactly once', async () => {
  const file = makeMedia('cache-hit');
  setEnv({ CLIPSTREAM_ASR_BACKEND: 'local', CLIPSTREAM_GROQ_SCRIPT_FALLBACK: 'on' });
  const start = invocations();
  const first = await transcribeCachedSource(file, 'english');
  const second = await transcribeCachedSource(file, 'english');
  assert.equal(invocations(), start + 1, 'second identical call must be served from the sidecar');
  assert.deepEqual(second, first, 'second result is identical to the first');
});
