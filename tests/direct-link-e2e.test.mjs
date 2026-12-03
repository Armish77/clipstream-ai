import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createReplayGuard, signWorkerMediaRef, verifyWorkerMediaRef, signDirectDownload, verifyDirectDownload } from '../server/worker-media-ref.js';

function waitForPort(proc, regex, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for service startup')), timeoutMs);
    const onData = (chunk) => {
      const s = chunk.toString();
      if (regex.test(s)) {
        clearTimeout(timer);
        resolve();
      }
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Service exited early with code ${code}`));
    });
  });
}

test('worker-media-ref replay guard blocks second use and direct download enforces owner/expiry', () => {
  const secret = 'test-secret-0123456789abcdef012345';
  const guard = createReplayGuard();
  const token = signWorkerMediaRef({
    secret,
    jobId: 'j1',
    ownerId: 'u1',
    filePath: '/shared/seg.mp4',
    sha256: 'b'.repeat(64),
  });
  const v1 = verifyWorkerMediaRef(token, { secret, sharedDir: '/shared', expectedJobId: 'j1', expectedOwnerId: 'u1', replayGuard: guard });
  assert.ok(v1);
  const v2 = verifyWorkerMediaRef(token, { secret, sharedDir: '/shared', expectedJobId: 'j1', expectedOwnerId: 'u1', replayGuard: guard });
  assert.equal(v2, null, 'replay must be rejected');

  const dl = signDirectDownload({ secret, jobId: 'render1', ownerId: 'u1', filename: 'clip.mp4' });
  assert.ok(verifyDirectDownload(dl, { secret, expectedOwnerId: 'u1' }));
  assert.equal(verifyDirectDownload(dl, { secret, expectedOwnerId: 'u2' }), null);
});

test('E2E co-located URL-to-direct-export: audio-first -> section mediaRef -> 0-upload render -> signed direct /dl', { timeout: 120_000 }, async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'clipvoro-e2e-'));
  const sharedDir = path.join(dir, 'shared');
  await fs.mkdir(sharedDir, { recursive: true });
  const acqPort = 18080 + Math.floor(Math.random() * 1000);
  const rndPort = 19080 + Math.floor(Math.random() * 1000);
  const token = 'e2e-bearer-token-0123456789abcdef0123456789';
  const secret = 'e2e-shared-secret-0123456789abcdef0123456';

  const acqProc = spawn(process.execPath, ['scripts/acquisition-service.mjs'], {
    env: {
      ...process.env,
      PORT: String(acqPort),
      ACQUISITION_SERVICE_TOKEN: token,
      ACQUISITION_TMP_DIR: path.join(dir, 'acq-tmp'),
      ACQUISITION_LEDGER_PATH: path.join(dir, 'acq-ledger.json'),
      WORKER_SHARED_DIR: sharedDir,
      WORKER_MEDIA_REF_SECRET: secret,
      WORKER_MEDIA_REFS_ENABLED: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const rndProc = spawn(process.execPath, ['scripts/render-service.mjs'], {
    env: {
      ...process.env,
      PORT: String(rndPort),
      RENDER_SERVICE_TOKEN: token,
      RENDER_DIRECT_DL_ENABLED: '1',
      RENDER_DIRECT_DL_SECRET: token,
      RENDER_TMP_DIR: path.join(dir, 'rnd-tmp'),
      RENDER_LEDGER_PATH: path.join(dir, 'rnd-ledger.json'),
      WORKER_SHARED_DIR: sharedDir,
      WORKER_MEDIA_REF_SECRET: secret,
      WORKER_MEDIA_REFS_ENABLED: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await Promise.all([
      waitForPort(acqProc, /listening on/),
      waitForPort(rndProc, /listening on/),
    ]);

    const testUrl = 'https://www.youtube.com/watch?v=jNQXAC9IVRw';
    // 1. Audio-first acquisition (mediaRef)
    const audRes = await fetch(`http://127.0.0.1:${acqPort}/acquire`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: testUrl, quality: 'audio', returnMediaRef: true, refJobId: 'aud1', ownerId: 'user-1' }),
    });
    const audData = await audRes.json();
    if (!audRes.ok) {
      t.skip(`Live YouTube unavailable in test environment: ${audData.error}`);
      return;
    }
    assert.ok(audData.bytes > 1000, 'audio bytes acquired');

    // 2. Section video acquisition -> co-located mediaRef (0 bytes sent to Render)
    const segRes = await fetch(`http://127.0.0.1:${acqPort}/acquire`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: testUrl,
        quality: '720',
        section: { startSec: 2, endSec: 10 },
        returnMediaRef: true,
        refJobId: 'seg1',
        ownerId: 'user-1',
      }),
    });
    const segData = await segRes.json();
    assert.equal(segRes.status, 200);
    assert.ok(segData.mediaRef, 'mediaRef returned');

    // 3. Create render job using co-located mediaRef -> needUpload must be empty!
    const jobRes = await fetch(`http://127.0.0.1:${rndPort}/jobs`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ownerId: 'user-1',
        files: [{ name: 'in0.mp4', size: segData.bytes, hash: segData.sha256, mediaRef: segData.mediaRef, refJobId: 'seg1' }],
        args: ['-y', '-i', 'in0.mp4', '-t', '4', '-vf', 'scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', 'out.mp4'],
      }),
    });
    const job = await jobRes.json();
    assert.equal(jobRes.status, 201);
    assert.deepEqual(job.needUpload, [], '0 bytes uploaded from Render when co-located mediaRef is used');

    // 4. Run render
    const runRes = await fetch(`http://127.0.0.1:${rndPort}/jobs/${job.id}/run`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(runRes.status, 202);
    for (let i = 0; i < 40; i++) {
      await new Promise(r => setTimeout(r, 500));
      const st = await (await fetch(`http://127.0.0.1:${rndPort}/jobs/${job.id}`, { headers: { Authorization: `Bearer ${token}` } })).json();
      if (st.status === 'done') break;
      if (st.status === 'error' || st.status === 'timeout') throw new Error(st.error);
    }

    // 5. Mint signed direct download URL & fetch directly (Range 206 + full 200)
    const signRes = await fetch(`http://127.0.0.1:${rndPort}/jobs/${job.id}/sign-download`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ownerId: 'user-1', filename: 'clip-e2e.mp4' }),
    });
    const signData = await signRes.json();
    assert.equal(signRes.status, 200);
    const dlRes = await fetch(`http://127.0.0.1:${rndPort}${signData.path}`, { headers: { Range: 'bytes=0-1023' } });
    assert.equal(dlRes.status, 206);
    const buf = await dlRes.arrayBuffer();
    assert.equal(buf.byteLength, 1024);

    // The same signed link must also serve the complete export. Browsers and
    // download managers issue a plain GET; a Range-only link would truncate or
    // fail the download even though the 206 path looks healthy.
    const fullRes = await fetch(`http://127.0.0.1:${rndPort}${signData.path}`);
    assert.equal(fullRes.status, 200);
    const fullBuf = await fullRes.arrayBuffer();
    assert.equal(Number(fullRes.headers.get('content-length')), fullBuf.byteLength,
      `complete export must advertise its real length (${fullBuf.byteLength}B)`);
    assert.ok(fullBuf.byteLength > buf.byteLength,
      `complete export (${fullBuf.byteLength}B) must exceed the 1 KiB range (${buf.byteLength}B)`);

    console.log(`[E2E] audioBytes=${audData.bytes}, segBytes=${segData.bytes}, renderUploadedBytes=0, directRangeBytes=${buf.byteLength}`);
  } finally {
    acqProc.kill('SIGKILL');
    rndProc.kill('SIGKILL');
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('isolated worker enforces media owner, one pending job, replay, and download authorization', { timeout: 30_000 }, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'clipvoro-worker-security-'));
  const asset = await fs.readFile(new URL('./fixtures/director/single.mp4', import.meta.url));
  await fs.writeFile(path.join(dir, 'fixture.mp4'), asset);
  const hash = createHash('sha256').update(asset).digest('hex');
  const port = 23000 + Math.floor(Math.random() * 1000);
  const token = 'test-only-worker-access-0123456789abcdef';
  const secret = 'test-only-ref-signature-0123456789abcdef';
  const child = spawn(process.execPath, ['scripts/render-service.mjs'], {
    env: {
      ...process.env, PORT: String(port), RENDER_SERVICE_TOKEN: token,
      RENDER_TMP_DIR: path.join(dir, 'render'), RENDER_LEDGER_PATH: path.join(dir, 'ledger.json'),
      WORKER_SHARED_DIR: dir, WORKER_MEDIA_REF_SECRET: secret, WORKER_MEDIA_REFS_ENABLED: '1',
      RENDER_DIRECT_DL_SECRET: token, RENDER_DIRECT_DL_ENABLED: '1',
    }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    const stopped = child.exitCode !== null || child.signalCode !== null ? null : new Promise(resolve => child.once('exit', resolve));
    if (stopped) { child.kill(); await stopped; }
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  await waitForPort(child, /listening on/);
  const base = `http://127.0.0.1:${port}`;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const request = (route, body) => fetch(base + route, { method: body === undefined ? 'GET' : 'POST', headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const mediaRef = signWorkerMediaRef({ secret, ownerId: 'owner', jobId: 'source', filePath: 'fixture.mp4', sha256: hash });
  const body = {
    ownerId: 'owner',
    files: [{ name: 'in0.mp4', size: asset.length, hash, mediaRef, refJobId: 'source' }],
    args: ['-y', '-i', 'in0.mp4', '-t', '1', '-c:v', 'libx264', '-preset', 'ultrafast', 'out.mp4'],
  };
  assert.equal((await request('/jobs', { ...body, ownerId: 'other' })).status, 400);
  assert.equal((await request('/jobs', { ...body, files: [{ ...body.files[0], refJobId: 'other' }] })).status, 400);
  const accepted = await request('/jobs', body);
  assert.equal(accepted.status, 201);
  const job = await accepted.json();
  assert.deepEqual(job.needUpload, []);
  assert.equal((await request('/jobs', body)).status, 429);
  assert.equal((await request(`/jobs/${job.id}/run`, {})).status, 202);
  let state;
  for (let i = 0; i < 40; i++) {
    state = await (await request(`/jobs/${job.id}`)).json();
    if (state.status === 'done' || state.status === 'error') break;
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  assert.equal(state.status, 'done');
  assert.equal((await request('/jobs', body)).status, 400);
  const mint = `/jobs/${job.id}/sign-download`;
  assert.equal((await request(mint, { ownerId: 'other' })).status, 403);
  const signed = await request(mint, { ownerId: 'owner' });
  assert.equal(signed.status, 200);
  const { path: download } = await signed.json();
  assert.equal((await fetch(base + download + 'a')).status, 403);
  const file = await fetch(base + download, { headers: { Range: 'bytes=0-31' } });
  assert.equal(file.status, 206);
  assert.equal(file.headers.get('cache-control'), 'private, no-store');
  assert.equal((await file.arrayBuffer()).byteLength, 32);
});
