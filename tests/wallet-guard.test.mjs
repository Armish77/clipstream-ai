// P8 billing-integrity regression: account wallet ids are derivable from
// the owner's email (u_ + sha256(email)[:16]), so before this fix any
// anonymous request could (a) read an account wallet's balance, history
// and a fresh recovery code via GET /api/billing/wallet?id=…, and
// (b) SPEND an account wallet's credits by naming its id in an anonymous
// export / live-clip request. Guest wallets (vc_<random>) are unguessable
// and keep the id-as-credential behaviour. These tests pin the guard.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, scryptSync } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.CREDIT_ENFORCEMENT = '1';
const { createBillingManager } = await import('../server/billing.js');

test('isAccountWalletId: only the u_<16 hex> account shape matches', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wallet-guard-unit-'));
  const billing = createBillingManager(dir);
  const idOf = email => createHash('sha256').update(email).digest('hex').slice(0, 16);
  assert.equal(billing.isAccountWalletId(`u_${idOf('victim@example.com')}`), true);
  assert.equal(billing.isAccountWalletId('vc_kx39dm2pzz'), false); // guest shape
  assert.equal(billing.isAccountWalletId('w_0123456789abcdef'), false); // server fallback shape
  assert.equal(billing.isAccountWalletId('u_0123456789abcde'), false); // 15 hex — not an account id
  assert.equal(billing.isAccountWalletId('u_0123456789abcdef0'), false); // 17 hex
  assert.equal(billing.isAccountWalletId(''), false);
  assert.equal(billing.isAccountWalletId(null), false);
  assert.equal(billing.isAccountWalletId(undefined), false);
});

describe('account-wallet guard over HTTP (real server)', () => {
  const ROOT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  const PASSWORD = 'test-password-123';
  const EMAIL_A = 'victim@guard.dev';
  const EMAIL_B = 'other@guard.dev';
  const idOf = email => createHash('sha256').update(email).digest('hex').slice(0, 16);
  const WALLET_A = `u_${idOf(EMAIL_A)}`;
  let scratch; let child; let port; let stderrLog = '';
  const cookies = {};

  const pwHash = pw => { const s = randomBytes(16).toString('hex'); return `${s}:${scryptSync(pw, s, 64).toString('hex')}`; };
  async function freePort() {
    const srv = http.createServer();
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    const p = srv.address().port;
    await new Promise(r => srv.close(r));
    return p;
  }
  const req = (method, p, { cookie, body } = {}) => fetch(`http://127.0.0.1:${port}${p}`, {
    method,
    headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  async function login(email) {
    const res = await req('POST', '/api/auth/login', { body: { email, password: PASSWORD } });
    assert.equal(res.status, 200, `login ${email}`);
    const cookie = (res.headers.get('set-cookie') || '').split(';')[0];
    await res.arrayBuffer();
    return cookie;
  }

  before(async () => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'wallet-guard-http-'));
    fs.cpSync(path.join(ROOT_DIR, 'server'), path.join(scratch, 'server'), { recursive: true });
    fs.copyFileSync(path.join(ROOT_DIR, 'package.json'), path.join(scratch, 'package.json'));
    fs.symlinkSync(path.join(ROOT_DIR, 'node_modules'), path.join(scratch, 'node_modules'), 'junction');
    fs.mkdirSync(path.join(scratch, 'public', 'downloads'), { recursive: true });
    fs.mkdirSync(path.join(scratch, 'public', 'exports'), { recursive: true });
    fs.copyFileSync(path.join(ROOT_DIR, 'public', 'index.html'), path.join(scratch, 'public', 'index.html'));
    // Existence is all the export handler checks before the wallet guard.
    fs.writeFileSync(path.join(scratch, 'public', 'downloads', 'seed.mp4'), Buffer.alloc(2048, 0x43));
    fs.mkdirSync(path.join(scratch, 'data'), { recursive: true });
    const users = {};
    for (const email of [EMAIL_A, EMAIL_B]) {
      users[email] = { id: idOf(email), email, name: email.split('@')[0], passwordHash: pwHash(PASSWORD), provider: 'email', createdAt: new Date().toISOString(), lastLoginAt: new Date().toISOString() };
    }
    fs.writeFileSync(path.join(scratch, 'data', 'users.json'), JSON.stringify(users, null, 2));

    port = await freePort();
    child = spawn(process.execPath, ['server/index.js'], {
      cwd: scratch,
      env: {
        ...process.env, PORT: String(port), ENABLE_SCHEDULER: '0', RENDER: 'true',
        DATABASE_URL: '', RATE_LIMIT: 'off', CREDIT_ENFORCEMENT: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child.stderr.on('data', c => { stderrLog += c.toString(); });
    const deadline = Date.now() + 30_000;
    for (;;) {
      if (child.exitCode !== null) throw new Error(`server exited (${child.exitCode}): ${stderrLog}`);
      try { const r = await fetch(`http://127.0.0.1:${port}/api/health`); if (r.ok) { await r.arrayBuffer(); break; } } catch {}
      if (Date.now() > deadline) throw new Error(`server did not come up: ${stderrLog}`);
      await new Promise(r => setTimeout(r, 200));
    }
    cookies.a = await login(EMAIL_A);
    cookies.b = await login(EMAIL_B);
  });

  after(() => { try { child.kill('SIGKILL'); } catch {} });

  test('wallet read: anonymous cannot read an account wallet', async () => {
    const res = await req('GET', `/api/billing/wallet?id=${WALLET_A}`);
    await res.arrayBuffer();
    assert.equal(res.status, 403);
  });

  test('wallet read: another signed-in user cannot read it either', async () => {
    const res = await req('GET', `/api/billing/wallet?id=${WALLET_A}`, { cookie: cookies.b });
    await res.arrayBuffer();
    assert.equal(res.status, 403);
  });

  test('wallet read: the owner session can read its own wallet', async () => {
    const res = await req('GET', `/api/billing/wallet?id=${WALLET_A}`, { cookie: cookies.a });
    const j = await res.json();
    assert.equal(res.status, 200);
    assert.equal(j.walletId, WALLET_A);
    assert.equal(typeof j.credits, 'number');
  });

  test('wallet read: guest wallets keep id-as-credential access', async () => {
    const res = await req('GET', '/api/billing/wallet?id=vc_guesttest1');
    const j = await res.json();
    assert.equal(res.status, 200);
    assert.equal(j.walletId, 'vc_guesttest1');
  });

  const exportBody = walletId => ({
    videoUrl: 'downloads/seed.mp4', startTime: 0, duration: 15,
    timedCaptions: [{ start: 0, end: 2, text: 'hello' }],
    captionStyle: 'hormozi', framingStyle: 'face', walletId,
  });

  test('export spend: anonymous naming an account wallet is refused before any charge', async () => {
    const res = await req('POST', '/api/export-high-res', { body: exportBody(WALLET_A) });
    const j = await res.json().catch(() => ({}));
    assert.equal(res.status, 403);
    assert.equal(j.code, 'WALLET_SIGNIN_REQUIRED');
    // And the wallet was not touched: owner still sees the starter balance.
    const w = await req('GET', `/api/billing/wallet?id=${WALLET_A}`, { cookie: cookies.a });
    const wj = await w.json();
    assert.equal(wj.credits, 3);
  });

  test('export spend: anonymous guest wallet passes the guard with its job capability (job accepted)', async () => {
    // P1b: filename knowledge alone no longer authorizes a guest export;
    // the guest presents the capability its processing job issued.
    const { createGuestCapabilityManager } = await import('../server/guest-capability.js');
    const guestCapability = createGuestCapabilityManager({ dataDir: path.join(scratch, 'data') })
      .issue({ walletId: 'vc_guesttest1', source: '/downloads/seed.mp4', jobId: 'job_guard', start: 0, duration: 15 });
    const noCap = await req('POST', '/api/export-high-res', { body: exportBody('vc_guesttest1') });
    assert.equal(noCap.status, 403);
    assert.equal((await noCap.json()).code, 'GUEST_CAPABILITY_REQUIRED');
    const res = await req('POST', '/api/export-high-res', { body: { ...exportBody('vc_guesttest1'), guestCapability } });
    const j = await res.json().catch(() => ({}));
    assert.equal(res.status, 202, `expected 202, got ${res.status}: ${JSON.stringify(j).slice(0, 160)}`);
    assert.ok(j.jobId);
  });

});

// The live-export routes only run server-side in LOCAL live mode: with
// RENDER=true and no VIRACUT_LIVE_MODE the live transport is 'off' and
// answers 503 before any route runs (the current production posture).
// This block boots a second instance in local mode to pin the guard in
// serveLiveExport itself.
describe('account-wallet guard on live exports (local live mode)', () => {
  const ROOT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  const EMAIL_A = 'victim@guard.dev';
  const idOf = email => createHash('sha256').update(email).digest('hex').slice(0, 16);
  const WALLET_A = `u_${idOf(EMAIL_A)}`;
  let child; let port; let stderrLog = '';

  async function freePort() {
    const srv = http.createServer();
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    const p = srv.address().port;
    await new Promise(r => srv.close(r));
    return p;
  }
  const post = (p, body) => fetch(`http://127.0.0.1:${port}${p}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });

  before(async () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'wallet-guard-live-'));
    fs.cpSync(path.join(ROOT_DIR, 'server'), path.join(scratch, 'server'), { recursive: true });
    fs.copyFileSync(path.join(ROOT_DIR, 'package.json'), path.join(scratch, 'package.json'));
    fs.symlinkSync(path.join(ROOT_DIR, 'node_modules'), path.join(scratch, 'node_modules'), 'junction');
    fs.mkdirSync(path.join(scratch, 'public'), { recursive: true });
    fs.mkdirSync(path.join(scratch, 'data'), { recursive: true });
    port = await freePort();
    const env = { ...process.env, PORT: String(port), ENABLE_SCHEDULER: '0', DATABASE_URL: '', RATE_LIMIT: 'off', CREDIT_ENFORCEMENT: '1' };
    delete env.RENDER; // local live mode: transport off, local routes serve
    delete env.VIRACUT_LIVE_MODE;
    child = spawn(process.execPath, ['server/index.js'], { cwd: scratch, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    child.stderr.on('data', c => { stderrLog += c.toString(); });
    const deadline = Date.now() + 30_000;
    for (;;) {
      if (child.exitCode !== null) throw new Error(`server exited (${child.exitCode}): ${stderrLog}`);
      try { const r = await fetch(`http://127.0.0.1:${port}/api/health`); if (r.ok) { await r.arrayBuffer(); break; } } catch {}
      if (Date.now() > deadline) throw new Error(`server did not come up: ${stderrLog}`);
      await new Promise(r => setTimeout(r, 200));
    }
  });

  after(() => { try { child.kill('SIGKILL'); } catch {} });

  test('live clip spend: anonymous naming an account wallet is refused', async () => {
    const res = await post('/api/live/clip', { sessionId: 'no-such-session', seconds: 30, walletId: WALLET_A });
    const j = await res.json().catch(() => ({}));
    assert.equal(res.status, 403);
    assert.equal(j.code, 'WALLET_SIGNIN_REQUIRED');
  });

  test('live clip spend: guest wallet is not stopped by the guard', async () => {
    const res = await post('/api/live/clip', { sessionId: 'no-such-session', seconds: 30, walletId: 'vc_guesttest1' });
    const j = await res.json().catch(() => ({}));
    assert.notEqual(j.code, 'WALLET_SIGNIN_REQUIRED');
  });
});
