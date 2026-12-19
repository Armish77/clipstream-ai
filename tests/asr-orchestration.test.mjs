// Hosted Groq transcription orchestration with a mocked worker:
// bounded concurrency, in-flight dedupe, clean outage errors and slot release.
// No network is used; a real hosted call is opt-in in groq-hosted-live.test.mjs.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAsrOrchestrator, resolveAsrConcurrency } from '../server/asr-orchestrator.js';

const execFileP = promisify(execFile);
const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'asr-orchestration-'));
fs.cpSync(path.join(repo, 'server'), path.join(work, 'server'), { recursive: true });
fs.writeFileSync(path.join(work, 'package.json'), '{"type":"module"}');
fs.symlinkSync(path.join(repo, 'node_modules'), path.join(work, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
const logPath = path.join(work, 'asr-calls.log');
fs.writeFileSync(logPath, '');

fs.writeFileSync(path.join(work, 'server', 'asr_worker.py'), [
  '#!/usr/bin/env python3',
  'import os, sys, json, time',
  'name = os.path.basename(sys.argv[1])',
  'log = os.environ["ASR_ORCH_LOG"]',
  'def mark(kind):',
  '    with open(log, "a") as f:',
  '        f.write("%s %s %.6f\\n" % (kind, name, time.time()))',
  'mark("start")',
  'if "fail" in name:',
  '    mark("end")',
  '    sys.stderr.write("HTTP 429 from Groq\\n")',
  '    sys.exit(1)',
  'time.sleep(float(os.environ.get("ASR_ORCH_DELAY", "0.25")))',
  'mark("end")',
  'print(json.dumps({"language":"en","model":"stub-groq","segments":[{"start":0,"end":1,"text":"hello world"}]}))',
  '',
].join('\n'));

process.env.VIRACUT_NO_LISTEN = '1';
process.env.ENABLE_SCHEDULER = '0';
process.env.LOW_MEMORY = '1';
process.env.CLIPSTREAM_ASR_BACKEND = 'groq';
process.env.GROQ_API_KEY = 'dummy-test-key';
process.env.CLIPSTREAM_ASR_CONCURRENCY = '1';
process.env.ASR_ORCH_LOG = logPath;
process.env.ASR_ORCH_DELAY = '0.25';
process.env.CLIPSTREAM_PYTHON = process.platform === 'win32' ? 'python' : 'python3';

let transcribeCachedSource, asrCoordinator;
before(async () => {
  ({ transcribeCachedSource, asrCoordinator } = await import(pathToFileURL(path.join(work, 'server', 'index.js')).href));
});
after(() => fs.rmSync(work, { recursive: true, force: true }));

const calls = () => fs.readFileSync(logPath, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(line => {
  const [kind, name, ts] = line.split(' ');
  return { kind, name, ts: Number(ts) };
});
const media = (name) => { const f = path.join(work, name); fs.writeFileSync(f, 'media-' + name); return f; };

test('concurrency resolver defaults hosted to 1 and local to 4, with explicit override', () => {
  assert.equal(resolveAsrConcurrency({ LOW_MEMORY: '1' }), 1);
  assert.equal(resolveAsrConcurrency({ RENDER: 'true' }), 1);
  assert.equal(resolveAsrConcurrency({}), 4);
  assert.equal(resolveAsrConcurrency({ LOW_MEMORY: '1', CLIPSTREAM_ASR_CONCURRENCY: '2' }), 2);
  assert.equal(resolveAsrConcurrency({ CLIPSTREAM_ASR_CONCURRENCY: '99' }), 8);
});

test('orchestrator releases its slot on throw and rejects overflow at queue cap', async () => {
  const gate = createAsrOrchestrator({ maxConcurrent: 1, queueMax: 0 });
  await assert.rejects(gate.runTask(async () => { throw new Error('outage'); }), /outage/);
  assert.equal(gate.snapshot().active, 0);
  assert.equal(await gate.runTask(async () => 'ok'), 'ok');
  assert.equal(gate.snapshot().active, 0);

  let release;
  const blocker = gate.runTask(() => new Promise(resolve => { release = resolve; }));
  await assert.rejects(gate.runTask(async () => 'overflow'), err => err.code === 'ASR_QUEUE_FULL');
  release('done');
  assert.equal(await blocker, 'done');
  assert.equal(gate.snapshot().active, 0);
});

test('two different hosted files never run ASR workers at the same time', async () => {
  fs.writeFileSync(logPath, '');
  const a = media('ok-a.mp4');
  const b = media('ok-b.mp4');
  const [ra, rb] = await Promise.all([
    transcribeCachedSource(a, 'english'),
    transcribeCachedSource(b, 'english'),
  ]);
  assert.equal(ra.segments[0].text, 'hello world');
  assert.equal(rb.segments[0].text, 'hello world');
  const events = calls();
  assert.equal(events.length, 4);
  assert.equal(events[0].kind, 'start');
  assert.equal(events[1].kind, 'end');
  assert.equal(events[2].kind, 'start');
  assert.equal(events[3].kind, 'end');
  assert.ok(events[2].ts >= events[1].ts, 'second worker must start only after the first ends');
  assert.equal(asrCoordinator.snapshot().active, 0);
});

test('concurrent calls for the same source share one worker invocation', async () => {
  fs.writeFileSync(logPath, '');
  const file = media('same-source.mp4');
  const [x, y] = await Promise.all([
    transcribeCachedSource(file, 'hinglish'),
    transcribeCachedSource(file, 'hinglish'),
  ]);
  assert.deepEqual(x, y);
  assert.equal(calls().filter(e => e.kind === 'start').length, 1, 'in-flight dedupe must keep one call');
  assert.equal(asrCoordinator.snapshot().active, 0);
});

test('Groq outage fails cleanly, leaves no transcript sidecar, and releases the queue', async () => {
  fs.writeFileSync(logPath, '');
  const bad = media('fail-outage.mp4');
  await assert.rejects(transcribeCachedSource(bad, 'english'), /HTTP 429 from Groq/);
  assert.equal(fs.existsSync(bad + '.english.asr.json'), false, 'failed outage must not cache a transcript');
  assert.equal(asrCoordinator.snapshot().active, 0, 'failed job must release its ASR slot');
  const good = media('ok-after-outage.mp4');
  const result = await transcribeCachedSource(good, 'english');
  assert.equal(result.segments[0].text, 'hello world');
  assert.equal(asrCoordinator.snapshot().active, 0);
  assert.equal(asrCoordinator.snapshot().queued, 0);
});

test('hosted boot defaults to the cloud-only Groq backend and image has no local Whisper', async () => {
  const probe = await execFileP(process.execPath, ['-e',
    `import(${JSON.stringify(pathToFileURL(path.join(work, 'server', 'index.js')).href)}).then(() => console.log('BACKEND=' + process.env.CLIPSTREAM_ASR_BACKEND))`,
  ], {
    cwd: work, timeout: 30000,
    env: {
      ...process.env, LOW_MEMORY: '1', GROQ_API_KEY: 'dummy-key', CLIPSTREAM_ASR_BACKEND: '',
      VIRACUT_NO_LISTEN: '1', ENABLE_SCHEDULER: '0', CLIPSTREAM_ASR_CONCURRENCY: '1',
    },
  });
  assert.match(probe.stdout, /BACKEND=groq/);
  const dockerfile = fs.readFileSync(path.join(repo, 'Dockerfile'), 'utf8');
  assert.doesNotMatch(dockerfile, /faster[-_]?whisper|openai[-_]?whisper/i, 'do not install local Whisper in the hosted image');
});
