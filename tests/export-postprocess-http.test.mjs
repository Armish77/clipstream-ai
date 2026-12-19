// Real HTTP concurrency regression: one heavy slot spans framing, main render,
// post-processing (reaction + music) and settle. A second heavy HTTP job must
// wait until the complete export pipeline releases the slot. Also pins credit
// safety and temporary-file cleanup on success and failure paths.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL, fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const execFileP = promisify(execFile);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const tick = (ms) => new Promise(r => setTimeout(r, ms));
let child, scratch, port, logs = '';
const markerPath = path.join(os.tmpdir(), `asr-marker-${process.pid}-${Date.now()}.txt`);

function freePort() {
  return new Promise((resolve, reject) => {
    const s = http.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

async function health() {
  const r = await fetch(`http://127.0.0.1:${port}/api/health`);
  return r.json();
}

test('HTTP concurrency: post-processing holds heavy slot; credit and temp cleanup stay correct', { timeout: 180000 }, async () => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'postprocess-http-'));
  fs.cpSync(path.join(ROOT, 'server'), path.join(scratch, 'server'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(scratch, 'package.json'));
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(scratch, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  const dataDir = path.join(scratch, 'data');
  const exportsDir = path.join(scratch, 'public', 'exports');
  const downloadsDir = path.join(scratch, 'public', 'downloads');
  fs.mkdirSync(path.join(dataDir, 'reactions'), { recursive: true });
  fs.mkdirSync(exportsDir, { recursive: true });
  fs.mkdirSync(downloadsDir, { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'public', 'index.html'), path.join(scratch, 'public', 'index.html'));

  const source = path.join(downloadsDir, 'source.mp4');
  await execFileP('ffmpeg', ['-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30:duration=15',
    '-f', 'lavfi', '-i', 'sine=frequency=330:duration=15',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-shortest', source]);
  const reaction = path.join(dataDir, 'reactions', 'reac-1.mp4');
  await execFileP('ffmpeg', ['-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=30:duration=2',
    '-f', 'lavfi', '-i', 'sine=frequency=550:duration=2',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-shortest', reaction]);
  fs.writeFileSync(path.join(dataDir, 'reactions', 'reac-2.mp4'), Buffer.alloc(1024, 0x43));
  fs.writeFileSync(path.join(downloadsDir, 'bad.mp4'), Buffer.alloc(2048, 0x43));

  // Mock hosted Groq worker: writes a timestamp when invoked, then fails fast
  // so the upload pipeline releases its slot without extra media work.
  fs.writeFileSync(path.join(scratch, 'server', 'asr_worker.py'), [
    '#!/usr/bin/env python3',
    'import os, sys, json, time',
    'p = os.environ.get("ASR_MARKER")',
    'if p:',
    '    open(p, "a").write("%.3f\\n" % (time.time() * 1000))',
    'print(json.dumps({"segments": [{"start": 0, "end": 1, "text": "hello"}]}))',
    '',
  ].join('\n'));

  process.env.CREDIT_ENFORCEMENT = '1';
  const { createBillingManager } = await import(pathToFileURL(path.join(ROOT, 'server', 'billing.js')).href);
  const seed = createBillingManager(dataDir);
  seed.grantCredits('vc_postproof', 10, 'postprocess test seed');

  port = await freePort();
  fs.writeFileSync(path.join(scratch, 'asr-marker.txt'), '');
  const env = {
    ...process.env,
    PORT: String(port), ENABLE_SCHEDULER: '0', RATE_LIMIT: 'off', LOW_MEMORY: '1',
    HEAVY_JOB_LIMIT: '1', CREDIT_ENFORCEMENT: '1', DATABASE_URL: '',
    VIRACUT_ENV_FILE: path.join(scratch, 'no.env'),
    CLIPSTREAM_PYTHON: process.env.CLIPSTREAM_PYTHON || (process.platform === 'win32' ? 'python' : 'python3'),
    ASR_MARKER: path.join(scratch, 'asr-marker.txt'),
  };
  delete env.RENDER; delete env.VIRACUT_LIVE_MODE; delete env.VIRACUT_NO_LISTEN;
  delete env.CLIPVORO_PURCHASES_ENABLED; delete env.CLIPVORO_WALLET_READ_ONLY; delete env.REAL_PG_DATABASE_URL;
  child = (await import('node:child_process')).spawn(process.execPath, ['server/index.js'], {
    cwd: scratch, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  child.stdout.on('data', c => { logs += c.toString(); });
  child.stderr.on('data', c => { logs += c.toString(); });
  const base = `http://127.0.0.1:${port}`;
  const req = (method, p, { body, headers } = {}) => fetch(base + p, {
    method,
    headers: { ...(body && !Buffer.isBuffer(body) ? { 'Content-Type': 'application/json' } : {}), ...(headers || {}) },
    body: body == null ? undefined : (Buffer.isBuffer(body) ? body : JSON.stringify(body)),
  });
  const deadline = Date.now() + 45000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}: ${logs.slice(-3000)}`);
    try { const r = await fetch(base + '/api/health'); if (r.ok) { await r.arrayBuffer(); break; } } catch {}
    if (Date.now() > deadline) throw new Error(`server did not start: ${logs.slice(-3000)}`);
    await tick(200);
  }
  const wallet = async () => (await (await req('GET', '/api/billing/wallet?id=vc_postproof')).json()).credits;
  const waitJob = async (id, token, timeout = 120000) => {
    const end = Date.now() + timeout;
    for (;;) {
      const r = await req('GET', `/api/export-high-res/${id}`, { headers: { 'x-export-token': token } });
      const s = await r.json();
      if (r.status === 200 && (s.status === 'done' || s.status === 'error')) return s;
      if (Date.now() > end) throw new Error('export timeout');
      await tick(30);
    }
  };
  const captions = [{ start: 0, end: 2, text: 'Testing post processing' }];

  try {
    const creditsBefore = await wallet();
    const body = {
      videoUrl: 'downloads/source.mp4', startTime: 0, duration: 15,
      captionStyle: 'hormozi', framingStyle: 'center', aspectRatio: '9:16', quality: 'low',
      timedCaptions: captions, walletId: 'vc_postproof', reactionId: 'reac-1', music: 'chill',
    };
    const res = await req('POST', '/api/export-high-res', { body });
    const payload = await res.json();
    assert.equal(res.status, 202, JSON.stringify(payload));

    // Wait until export holds the heavy slot, then submit a second heavy HTTP job.
    const holdEnd = Date.now() + 15000;
    for (;;) {
      const h = await health();
      if (h.heavy?.active === 1) break;
      if (Date.now() > holdEnd) throw new Error('export never acquired heavy slot');
      await tick(20);
    }
    const uploadBody = fs.readFileSync(source);
    const uploadPromise = req('POST', '/api/process-upload?framingStyle=center&captionLang=english&walletId=vc_postproof', {
      body: uploadBody,
      headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(uploadBody.length), 'x-file-name': 'upload.mp4' },
    }).then(r => r.status).catch(() => 'network-error');

    const state = await waitJob(payload.jobId, payload.jobToken);
    const doneAt = Date.now();
    assert.equal(state.status, 'done', state.error);
    assert.equal(state.reactionApplied, true, 'reaction post-processing must run');
    assert.equal(state.musicApplied, true, 'music post-processing must run');
    assert.equal(state.qualityProfile, 'low');
    assert.equal(state.credits, creditsBefore - 1, 'successful export charges exactly one credit');

    // The second heavy pipeline must not reach ASR before the export pipeline
    // (including reaction/music post-processing) released its slot.
    const markerDeadline = Date.now() + 15000;
    while (!fs.readFileSync(path.join(scratch, 'asr-marker.txt'), 'utf8').trim()) {
      if (Date.now() > markerDeadline) throw new Error('upload job never reached ASR');
      await tick(50);
    }
    const markerAt = Number(fs.readFileSync(path.join(scratch, 'asr-marker.txt'), 'utf8').trim().split(/\r?\n/)[0]);
    assert.ok(markerAt >= doneAt - 250, `second heavy job started at ${markerAt} before export finished at ${doneAt}`);
    const uploadStatus = await uploadPromise;
    assert.ok([200, 422].includes(uploadStatus), `upload should finish cleanly, got ${uploadStatus}`);

    // One outer heavy-slot release log: no premature phase release or nested double release.
    const releases = (logs.match(/\[memory\] heavy slot released/g) || []).length;
    assert.equal(releases, 1, `expected one outer heavy-slot release, got ${releases}\n${logs.slice(-3000)}`);

    // Successful export is preserved; all temporary sidecars are gone.
    const exportsNow = fs.readdirSync(exportsDir);
    const mp4s = exportsNow.filter(n => /^clipvoro-[0-9a-f-]+\.mp4$/.test(n));
    assert.equal(mp4s.length, 1, `expected only the completed export, got ${JSON.stringify(exportsNow)}`);
    assert.equal(exportsNow.length, 1, `temporary files left behind: ${JSON.stringify(exportsNow)}`);
    assert.ok(fs.statSync(path.join(exportsDir, mp4s[0])).size > 1000);
    assert.deepEqual(fs.readdirSync(downloadsDir).sort(), ['bad.mp4', 'source.mp4']);
    assert.equal(await wallet(), creditsBefore - 1);

    // A broken reaction file is a non-fatal post-processing failure: export is
    // kept, no temporary second-pass file remains, and the charge is still one.
    const badReacBody = { ...body, reactionId: 'reac-2', music: undefined };
    const badReacRes = await req('POST', '/api/export-high-res', { body: badReacBody });
    const badReacPayload = await badReacRes.json();
    assert.equal(badReacRes.status, 202);
    const badReacState = await waitJob(badReacPayload.jobId, badReacPayload.jobToken);
    assert.equal(badReacState.status, 'done', badReacState.error);
    assert.equal(badReacState.reactionApplied, false, 'corrupt reaction must not be reported applied');
    assert.equal(badReacState.credits, creditsBefore - 2);
    const afterBadReac = fs.readdirSync(exportsDir);
    assert.equal(afterBadReac.length, 2, `failed post-process left temp files: ${JSON.stringify(afterBadReac)}`);
    assert.ok(afterBadReac.every(n => /^clipvoro-[0-9a-f-]+\.mp4$/.test(n)));

    // Failed main render: no charge, no files, slot and hold released.
    const failRes = await req('POST', '/api/export-high-res', {
      body: { ...body, videoUrl: 'downloads/bad.mp4', captionStyle: 'none', timedCaptions: [], reactionId: undefined, music: undefined },
    });
    const failPayload = await failRes.json();
    assert.equal(failRes.status, 202);
    const failState = await waitJob(failPayload.jobId, failPayload.jobToken);
    assert.equal(failState.status, 'error');
    assert.equal(await wallet(), creditsBefore - 2, 'failed export must not charge');
    assert.equal(fs.readdirSync(exportsDir).length, 2, 'failed export must clean temporary files');
    const hFinal = await health();
    assert.equal(hFinal.heavy.active, 0);
    assert.equal(hFinal.heavy.queued, 0);
  } finally {
    try { child?.kill('SIGKILL'); } catch {}
    try { fs.rmSync(scratch, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(markerPath, { force: true }); } catch {}
  }
});
