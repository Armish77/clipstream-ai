// Real HTTP framing-cache reuse across compatible templates, with no
// cross-user reuse. The Python face worker is stubbed to count invocations.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const execFileP = promisify(execFile);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const tick = (ms) => new Promise(r => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const s = http.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

test('HTTP face framing is reused across full and gameplay templates, but not across users', { timeout: 180000 }, async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'framing-cache-http-'));
  let child; let logs = '';
  try {
    fs.cpSync(path.join(ROOT, 'server'), path.join(scratch, 'server'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(scratch, 'package.json'));
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(scratch, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    const dataDir = path.join(scratch, 'data');
    const exportsDir = path.join(scratch, 'public', 'exports');
    const downloadsDir = path.join(scratch, 'public', 'downloads');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(exportsDir, { recursive: true });
    fs.mkdirSync(downloadsDir, { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'public', 'index.html'), path.join(scratch, 'public', 'index.html'));

    const source = path.join(downloadsDir, 'source.mp4');
    await execFileP('ffmpeg', ['-y', '-v', 'error',
      '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=15',
      '-f', 'lavfi', '-i', 'sine=frequency=330:duration=15',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-shortest', source]);

    const counter = path.join(scratch, 'face-calls.txt');
    fs.writeFileSync(counter, '0');
    fs.writeFileSync(path.join(scratch, 'server', 'face_worker.py'), [
      '#!/usr/bin/env python3',
      'import os, json',
      'p = os.environ["FACE_COUNTER"]',
      'n = int(open(p).read().strip() or "0")',
      'open(p, "w").write(str(n + 1))',
      'print(json.dumps({"width": 1280, "height": 720, "fps": 30, "samples": [{"t": 0, "cx": 640, "faces": []}, {"t": 3, "cx": 650, "faces": []}]}))',
      '',
    ].join('\n'));
    const calls = () => Number(fs.readFileSync(counter, 'utf8').trim() || '0');

    process.env.CREDIT_ENFORCEMENT = '1';
    const { createBillingManager } = await import(pathToFileURL(path.join(ROOT, 'server', 'billing.js')).href);
    const seed = createBillingManager(dataDir);
    seed.grantCredits('vc_cache_a', 20, 'framing cache test seed');
    seed.grantCredits('vc_cache_b', 20, 'framing cache test seed');

    const port = await freePort();
    const env = {
      ...process.env,
      PORT: String(port), ENABLE_SCHEDULER: '0', RATE_LIMIT: 'off', LOW_MEMORY: '1',
      HEAVY_JOB_LIMIT: '1', CREDIT_ENFORCEMENT: '1', DATABASE_URL: '',
      VIRACUT_ENV_FILE: path.join(scratch, 'no.env'), FACE_COUNTER: counter,
      CLIPSTREAM_PYTHON: process.env.CLIPSTREAM_PYTHON || (process.platform === 'win32' ? 'python' : 'python3'),
    };
    delete env.RENDER; delete env.VIRACUT_LIVE_MODE; delete env.VIRACUT_NO_LISTEN;
    delete env.CLIPVORO_PURCHASES_ENABLED; delete env.CLIPVORO_WALLET_READ_ONLY; delete env.REAL_PG_DATABASE_URL;
    child = spawn(process.execPath, ['server/index.js'], { cwd: scratch, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    child.stdout.on('data', c => { logs += c.toString(); });
    child.stderr.on('data', c => { logs += c.toString(); });
    const base = `http://127.0.0.1:${port}`;
    const req = (method, p, body) => fetch(base + p, {
      method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined,
    });
    const deadline = Date.now() + 45000;
    for (;;) {
      if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}: ${logs.slice(-3000)}`);
      try { const r = await fetch(base + '/api/health'); if (r.ok) { await r.arrayBuffer(); break; } } catch {}
      if (Date.now() > deadline) throw new Error(`server did not start: ${logs.slice(-3000)}`);
      await tick(200);
    }
    const waitJob = async (id, token, timeout = 120000) => {
      const end = Date.now() + timeout;
      for (;;) {
        const q = await fetch(`${base}/api/export-high-res/${id}`, { headers: { 'x-export-token': token } });
        const s = await q.json();
        if (q.status === 200 && (s.status === 'done' || s.status === 'error')) return s;
        if (Date.now() > end) throw new Error(`export timeout: ${JSON.stringify(s)}`);
        await tick(40);
      }
    };
    const runExport = async (walletId, template) => {
      const res = await req('POST', '/api/export-high-res', {
        videoUrl: 'downloads/source.mp4', startTime: 0, duration: 15,
        captionStyle: 'none', timedCaptions: [], framingStyle: 'face', template,
        aspectRatio: '9:16', quality: 'low', walletId,
      });
      const payload = await res.json();
      assert.equal(res.status, 202, JSON.stringify(payload));
      const state = await waitJob(payload.jobId, payload.jobToken);
      assert.equal(state.status, 'done', state.error);
      return state;
    };

    // Full/face: first analysis.
    const first = await runExport('vc_cache_a', 'full');
    assert.match(first.framingMode, /face tracking|center fallback/);
    assert.equal(calls(), 1, 'first full export should invoke the face worker once');

    // Gameplay/face with the same source interval/style/owner: compatible
    // template reuses the cached crop, no second Python analysis.
    const second = await runExport('vc_cache_a', 'gameplay');
    assert.equal(second.framingMode, first.framingMode);
    assert.equal(calls(), 1, 'gameplay template must reuse the full-template framing cache entry');

    // Another user's wallet must not reuse the first user's cached analysis.
    const third = await runExport('vc_cache_b', 'full');
    assert.equal(third.framingMode, first.framingMode);
    assert.equal(calls(), 2, 'different owner scope must recompute framing');

    // A different clip interval is a cache miss even for the same owner.
    const res4 = await req('POST', '/api/export-high-res', {
      videoUrl: 'downloads/source.mp4', startTime: 1, duration: 15,
      captionStyle: 'none', timedCaptions: [], framingStyle: 'face', template: 'full',
      aspectRatio: '9:16', quality: 'low', walletId: 'vc_cache_a',
    });
    const p4 = await res4.json();
    assert.equal(res4.status, 202, JSON.stringify(p4));
    const s4 = await waitJob(p4.jobId, p4.jobToken);
    assert.equal(s4.status, 'done', s4.error);
    assert.equal(calls(), 3, 'different clip interval must analyse again');

    const completed = fs.readdirSync(exportsDir);
    assert.equal(completed.filter(n => /^clipvoro-/.test(n)).length, 4);
  } finally {
    try { child?.kill('SIGKILL'); } catch {}
    try { fs.rmSync(scratch, { recursive: true, force: true }); } catch {}
  }
});
