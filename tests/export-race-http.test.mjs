// Real HTTP export race proof (opt-in).
//
// Runs the real server against an isolated PostgreSQL database and local
// FFmpeg. It proves:
//   1. Two simultaneous VOD export requests: exactly one is admitted (202),
//      the other is refused (429) and deducts zero credits.
//   2. A failed export (post-admission render failure) releases the render
//      slot and its credit hold; a later export succeeds and charges once.
//   3. A live clip request arriving during a VOD export sees the shared
//      render slot as busy, fails without charging, and the VOD export
//      still settles exactly once.
//
// Skipped unless REAL_PG_DATABASE_URL points at a disposable local database.
// Never point this at production.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const execFileP = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PG_URL = String(process.env.REAL_PG_DATABASE_URL || '').trim();
const SKIP = PG_URL ? false : 'REAL_PG_DATABASE_URL is not set';

const tick = (ms = 150) => new Promise(r => setTimeout(r, ms));

describe('real HTTP export race (PostgreSQL + FFmpeg)', { skip: SKIP }, () => {
  let scratch, child, port, db, logs = '';
  const req = (method, p, { body, headers } = {}) => fetch(`http://127.0.0.1:${port}${p}`, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(headers || {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const post = (p, body) => req('POST', p, { body });
  const exportBody = (walletId, extra = {}) => ({
    videoUrl: 'downloads/source.mp4', startTime: 0, duration: 15,
    captionStyle: 'none', framingStyle: 'center', aspectRatio: '9:16',
    quality: 'low', walletId, ...extra,
  });
  async function waitJob(jobId, jobToken, timeoutMs = 120_000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const res = await req('GET', `/api/export-high-res/${jobId}`, { headers: { 'x-export-token': jobToken } });
      const state = await res.json();
      if (res.status === 200 && (state.status === 'done' || state.status === 'error')) return state;
      if (Date.now() > deadline) throw new Error(`export job did not finish: ${JSON.stringify(state)}\n${logs.slice(-2000)}`);
      await tick(200);
    }
  }
  async function readWallet(walletId) {
    const res = await db.query("SELECT v FROM viracut_state WHERE k = 'wallets.json'");
    const w = res.rows[0]?.v?.wallets?.[walletId];
    if (!w) return null;
    return {
      credits: w.credits,
      spends: (w.history || []).filter(h => h.type === 'spend').length,
    };
  }

  before(async () => {
    db = new pg.Client({ connectionString: PG_URL });
    await db.connect();
    await db.query('DROP TABLE IF EXISTS viracut_state');

    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'export-race-http-'));
    fs.cpSync(path.join(ROOT, 'server'), path.join(scratch, 'server'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(scratch, 'package.json'));
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(scratch, 'node_modules'), 'junction');
    fs.mkdirSync(path.join(scratch, 'public', 'downloads'), { recursive: true });
    fs.mkdirSync(path.join(scratch, 'public', 'exports'), { recursive: true });
    fs.mkdirSync(path.join(scratch, 'data'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'public', 'index.html'), path.join(scratch, 'public', 'index.html'));

    // Real 45-second source with video and audio for local FFmpeg renders.
    await execFileP('ffmpeg', ['-y', '-v', 'error',
      '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:r=30:d=45',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=45',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-shortest', path.join(scratch, 'public', 'downloads', 'source.mp4')]);

    // Corrupt source: passes existence validation and holds a credit after
    // admission, then fails the real FFmpeg render.
    fs.writeFileSync(path.join(scratch, 'public', 'downloads', 'bad.mp4'), Buffer.alloc(2048, 0x43));

    // Minimal live session with two recorded segments so /api/live/clip
    // reaches the shared render-slot admission instead of failing on lookup.
    const liveId = 'race-live-session';
    const segDir = path.join(scratch, 'public', 'downloads', `live-${liveId}`);
    fs.mkdirSync(segDir, { recursive: true });
    fs.writeFileSync(path.join(segDir, 'seg-00000.ts'), Buffer.alloc(1024, 0x47));
    fs.writeFileSync(path.join(segDir, 'seg-00001.ts'), Buffer.alloc(1024, 0x47));
    fs.writeFileSync(path.join(scratch, 'data', 'live-sessions.json'), JSON.stringify([{
      id: liveId, url: 'https://example.test/live', title: 'Race test', status: 'ended',
      startedAt: new Date(Date.now() - 60_000).toISOString(), endedAt: new Date().toISOString(),
      captionLang: 'english', captionStyle: 'hormozi', frameLayout: 'stream_only',
      clipSeconds: 30, segDurations: { 0: 10, 1: 10 }, clips: [], peaks: [],
    }]));

    const srv = http.createServer();
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    port = srv.address().port;
    await new Promise(r => srv.close(r));

    const env = {
      ...process.env,
      PORT: String(port), ENABLE_SCHEDULER: '0', RATE_LIMIT: 'off',
      DATABASE_URL: PG_URL, CLIPVORO_TRANSACTIONAL_WALLETS: '1',
      CREDIT_ENFORCEMENT: '1', FREE_STARTER_CREDITS: '3',
      AUTH_SECRET: 'export-race-http-local-secret-1234567890',
    };
    delete env.RENDER;
    delete env.LOW_MEMORY;
    delete env.VIRACUT_LIVE_MODE;
    delete env.VIRACUT_NO_LISTEN;
    delete env.CLIPVORO_PURCHASES_ENABLED;
    delete env.CLIPVORO_WALLET_READ_ONLY;
    child = spawn(process.execPath, ['server/index.js'], {
      cwd: scratch, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    child.stdout.on('data', c => { logs += c.toString(); });
    child.stderr.on('data', c => { logs += c.toString(); });
    const deadline = Date.now() + 45_000;
    for (;;) {
      if (child.exitCode !== null) throw new Error(`server exited (${child.exitCode}): ${logs.slice(-3000)}`);
      try {
        const r = await fetch(`http://127.0.0.1:${port}/api/health`);
        if (r.ok) { await r.arrayBuffer(); break; }
      } catch {}
      if (Date.now() > deadline) throw new Error(`server did not start: ${logs.slice(-3000)}`);
      await tick(200);
    }
  });

  after(async () => {
    try { child?.kill('SIGKILL'); } catch {}
    await db?.end().catch(() => {});
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
  });

  test('two simultaneous VOD exports: one admitted, one refused, one credit charged', async () => {
    const walletId = 'vc_racevod0001';
    const body = exportBody(walletId, { duration: 15 });
    const responses = await Promise.all([post('/api/export-high-res', body), post('/api/export-high-res', body)]);
    const payloads = await Promise.all(responses.map(async r => ({ status: r.status, body: await r.json().catch(() => ({})) })));
    const statuses = payloads.map(p => p.status).sort((a, b) => a - b);
    assert.deepEqual(statuses, [202, 429], `expected one 202 and one 429, got ${JSON.stringify(payloads)}`);
    const accepted = payloads.find(p => p.status === 202).body;
    const refused = payloads.find(p => p.status === 429).body;
    assert.match(refused.error, /Another HD export is running/);
    assert.ok(accepted.jobId && accepted.jobToken, 'accepted export returns job identity');

    const final = await waitJob(accepted.jobId, accepted.jobToken);
    assert.equal(final.status, 'done', `render failed: ${JSON.stringify(final)}`);
    assert.ok(final.downloadUrl && fs.existsSync(path.join(scratch, 'public', 'exports', path.basename(final.downloadUrl))));

    const wallet = await readWallet(walletId);
    assert.equal(wallet.credits, 2, 'exactly one credit deducted for the admitted export');
    assert.equal(wallet.spends, 1, 'refused request recorded no spend');
  });

  test('failed export releases its slot and hold; later success charges once', async () => {
    const walletId = 'vc_racefail01';
    // The corrupt source passes validation and admission, then FFmpeg fails.
    const failedRes = await post('/api/export-high-res', exportBody(walletId, { videoUrl: 'downloads/bad.mp4', duration: 15 }));
    const failedJob = await failedRes.json();
    assert.equal(failedRes.status, 202, `failed render must still pass admission: ${JSON.stringify(failedJob)}`);
    const failedState = await waitJob(failedJob.jobId, failedJob.jobToken);
    assert.equal(failedState.status, 'error', 'post-admission render failure must end as error');

    let wallet = await readWallet(walletId);
    assert.equal(wallet.credits, 3, 'failed export deducts zero credits');
    assert.equal(wallet.spends, 0, 'failed export records no spend');

    // The next request must not get 429: the failed job released the slot.
    const okRes = await post('/api/export-high-res', exportBody(walletId, { duration: 15 }));
    const okJob = await okRes.json();
    assert.equal(okRes.status, 202, `slot was not released after failure: ${JSON.stringify(okJob)}`);
    const okState = await waitJob(okJob.jobId, okJob.jobToken);
    assert.equal(okState.status, 'done', `success after failure failed: ${JSON.stringify(okState)}`);
    wallet = await readWallet(walletId);
    assert.equal(wallet.credits, 2, 'successful export charged exactly once');
    assert.equal(wallet.spends, 1);
  });

  test('live clip during a VOD export is refused without charge; VOD settles once', async () => {
    const vodWallet = 'vc_racevod0002';
    const liveWallet = 'vc_racelive01';
    const vodRes = await post('/api/export-high-res', exportBody(vodWallet, { duration: 30 }));
    const vodJob = await vodRes.json();
    assert.equal(vodRes.status, 202, `VOD export must start: ${JSON.stringify(vodJob)}`);

    const liveRes = await post('/api/live/clip', { sessionId: 'race-live-session', seconds: 15, walletId: liveWallet });
    const liveBody = await liveRes.json().catch(() => ({}));
    assert.equal(liveRes.status, 422, `live clip should report busy, got ${liveRes.status}: ${JSON.stringify(liveBody)}`);
    assert.match(String(liveBody.error || ''), /Another video is rendering/);

    const liveWalletState = await readWallet(liveWallet);
    assert.equal(liveWalletState.credits, 3, 'refused live clip deducts zero credits');
    assert.equal(liveWalletState.spends, 0, 'refused live clip records no spend');

    const vodState = await waitJob(vodJob.jobId, vodJob.jobToken);
    assert.equal(vodState.status, 'done', `VOD export did not finish: ${JSON.stringify(vodState)}`);
    const vodWalletState = await readWallet(vodWallet);
    assert.equal(vodWalletState.credits, 2, 'VOD export charged exactly once');
    assert.equal(vodWalletState.spends, 1);
  });

  test('no-credit request is refused with 402, charges zero and releases the slot', async () => {
    const walletId = 'vc_racezero01';
    const created = await req('GET', `/api/billing/wallet?id=${walletId}`);
    await created.arrayBuffer();
    assert.equal(created.status, 200);
    // Isolated test database only: drain this wallet to zero credits.
    const row = await db.query("SELECT v FROM viracut_state WHERE k = 'wallets.json'");
    const snapshot = row.rows[0].v;
    snapshot.wallets[walletId].credits = 0;
    await db.query("UPDATE viracut_state SET v = $1::jsonb WHERE k = 'wallets.json'", [JSON.stringify(snapshot)]);

    const refused = await post('/api/export-high-res', exportBody(walletId, { duration: 15 }));
    const refusedBody = await refused.json().catch(() => ({}));
    assert.equal(refused.status, 402, `expected 402, got ${refused.status}: ${JSON.stringify(refusedBody)}`);
    assert.equal(refusedBody.code, 'INSUFFICIENT_CREDITS');
    const zeroWallet = await readWallet(walletId);
    assert.equal(zeroWallet.credits, 0, 'refused no-credit request deducts nothing');
    assert.equal(zeroWallet.spends, 0);

    // Slot must be free for the next funded export.
    const ok = await post('/api/export-high-res', exportBody('vc_raceafter01', { duration: 15 }));
    const okBody = await ok.json();
    assert.equal(ok.status, 202, `slot was not released after 402: ${JSON.stringify(okBody)}`);
    const state = await waitJob(okBody.jobId, okBody.jobToken);
    assert.equal(state.status, 'done');
    const afterWallet = await readWallet('vc_raceafter01');
    assert.equal(afterWallet.credits, 2);
    assert.equal(afterWallet.spends, 1);
  });
});
