// Standalone production wallet patch — extension coverage beyond
// tests/wallet-guard.test.mjs (the d20a941 branch tests). The production
// port adds the same account-wallet guard to two more routes the owner's
// audit required to demand authenticated ownership:
//   - POST /api/billing/restore   (a code for an account wallet may only be
//     exercised by that account's session — before this, ANY validly-signed
//     code, including one minted anonymously via the unguarded wallet read,
//     returned the account wallet's live state to an anonymous caller)
//   - POST /api/referral/claim    (anonymous claims may not name account
//     wallets on either side — prevents referredBy griefing / quota burns)
// plus the ad-reward guard's HTTP behaviour and cross-account isolation
// when a signed-in user names ANOTHER account's wallet in an export body
// (the session wallet must win; the named account must stay untouched).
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
process.env.BILLING_SECRET = 'wallet-guard-prod-secret';
const { createBillingManager } = await import('../server/billing.js');

// Mint codes/tokens in-process with the same secret the child server gets.
const mintBilling = createBillingManager(fs.mkdtempSync(path.join(os.tmpdir(), 'wg-prod-mint-')));

describe('account-wallet guard: restore / referral / ad routes (real server)', () => {
  const ROOT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  const PASSWORD = 'test-password-123';
  const EMAIL_A = 'victim@guard.dev';
  const EMAIL_B = 'other@guard.dev';
  const idOf = email => createHash('sha256').update(email).digest('hex').slice(0, 16);
  const WALLET_A = `u_${idOf(EMAIL_A)}`;
  const CODE_A = mintBilling.getOrCreateWallet(WALLET_A).recoveryCode;
  const CODE_GUEST = mintBilling.getOrCreateWallet('vc_restoreguest').recoveryCode;
  let child; let port; let stderrLog = '';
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
  let earnedTokens;
  async function adToken() {
    if (!earnedTokens) {
      const ids = await Promise.all([1, 2].map(async () => {
        const r = await req('POST', '/api/ad-start');
        assert.equal(r.status, 200);
        return r.json();
      }));
      await new Promise(resolve => setTimeout(resolve, Math.max(...ids.map(i => i.waitMs)) + 50));
      earnedTokens = await Promise.all(ids.map(async ({ challengeId }) => {
        const r = await req('POST', '/api/ad-unlock', { body: { challengeId } });
        const result = await r.json();
        assert.equal(r.status, 200, result.error || 'ad unlock failed');
        return result.adToken;
      }));
    }
    return earnedTokens.shift();
  }
  async function login(email) {
    const res = await req('POST', '/api/auth/login', { body: { email, password: PASSWORD } });
    assert.equal(res.status, 200, `login ${email}`);
    const cookie = (res.headers.get('set-cookie') || '').split(';')[0];
    await res.arrayBuffer();
    return cookie;
  }
  async function ownerBalance() {
    const res = await req('GET', `/api/billing/wallet?id=${WALLET_A}`, { cookie: cookies.a });
    const j = await res.json();
    assert.equal(res.status, 200);
    return j.credits;
  }

  before(async () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'wallet-guard-prod-'));
    fs.cpSync(path.join(ROOT_DIR, 'server'), path.join(scratch, 'server'), { recursive: true });
    fs.copyFileSync(path.join(ROOT_DIR, 'package.json'), path.join(scratch, 'package.json'));
    fs.symlinkSync(path.join(ROOT_DIR, 'node_modules'), path.join(scratch, 'node_modules'), 'junction');
    fs.mkdirSync(path.join(scratch, 'public', 'downloads'), { recursive: true });
    fs.mkdirSync(path.join(scratch, 'public', 'exports'), { recursive: true });
    fs.copyFileSync(path.join(ROOT_DIR, 'public', 'index.html'), path.join(scratch, 'public', 'index.html'));
    fs.writeFileSync(path.join(scratch, 'public', 'downloads', 'seed.mp4'), Buffer.alloc(2048, 0x43));
    fs.mkdirSync(path.join(scratch, 'data'), { recursive: true });
    const users = {};
    for (const email of [EMAIL_A, EMAIL_B]) {
      users[email] = { id: idOf(email), email, name: email.split('@')[0], passwordHash: pwHash(PASSWORD), provider: 'email', createdAt: new Date().toISOString(), lastLoginAt: new Date().toISOString() };
    }
    fs.writeFileSync(path.join(scratch, 'data', 'users.json'), JSON.stringify(users, null, 2));

    port = await freePort();
    const env = {
      ...process.env, PORT: String(port), ENABLE_SCHEDULER: '0', RENDER: 'true',
      DATABASE_URL: '', RATE_LIMIT: 'off', CREDIT_ENFORCEMENT: '1', BILLING_SECRET: process.env.BILLING_SECRET,
    };
    delete env.AUTH_SECRET;
    child = spawn(process.execPath, ['server/index.js'], { cwd: scratch, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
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

  test('restore: anonymous holding a valid account-wallet code is refused', async () => {
    const res = await req('POST', '/api/billing/restore', { body: { recoveryCode: CODE_A } });
    const j = await res.json().catch(() => ({}));
    assert.equal(res.status, 403);
    assert.equal(j.credits, undefined);
  });

  test('restore: another signed-in user cannot exercise the code either', async () => {
    const res = await req('POST', '/api/billing/restore', { body: { recoveryCode: CODE_A }, cookie: cookies.b });
    await res.arrayBuffer();
    assert.equal(res.status, 403);
  });

  test('restore: the owning session can still use its own code', async () => {
    const res = await req('POST', '/api/billing/restore', { body: { recoveryCode: CODE_A }, cookie: cookies.a });
    const j = await res.json();
    assert.equal(res.status, 200);
    assert.equal(j.walletId, WALLET_A);
  });

  test('restore: guest-wallet codes keep working anonymously', async () => {
    const res = await req('POST', '/api/billing/restore', { body: { recoveryCode: CODE_GUEST } });
    const j = await res.json();
    assert.equal(res.status, 200);
    assert.equal(j.walletId, 'vc_restoreguest');
  });

  test('restore: forged codes are still rejected as before', async () => {
    const forged = CODE_GUEST.slice(0, -2) + (CODE_GUEST.endsWith('AA') ? 'BB' : 'AA');
    const res = await req('POST', '/api/billing/restore', { body: { recoveryCode: forged } });
    await res.arrayBuffer();
    assert.equal(res.status, 400);
  });

  test('referral: anonymous claim naming an account wallet as the new wallet is refused', async () => {
    const res = await req('POST', '/api/referral/claim', { body: { walletId: WALLET_A, referrerId: 'vc_someone' } });
    const j = await res.json().catch(() => ({}));
    assert.equal(res.status, 400);
    assert.match(j.error || '', /Sign in/);
  });

  test('referral: anonymous claim naming an account wallet as referrer is refused', async () => {
    const res = await req('POST', '/api/referral/claim', { body: { walletId: 'vc_newbie', referrerId: WALLET_A } });
    const j = await res.json().catch(() => ({}));
    assert.equal(res.status, 400);
    assert.match(j.error || '', /Sign in/);
  });

  test('referral: guest-to-guest claims keep working anonymously', async () => {
    const mk = await req('GET', '/api/billing/wallet?id=vc_refhost');
    assert.equal(mk.status, 200);
    await mk.arrayBuffer();
    const res = await req('POST', '/api/referral/claim', { body: { walletId: 'vc_newbie2', referrerId: 'vc_refhost' } });
    const j = await res.json();
    assert.equal(res.status, 200);
    assert.equal(j.claimed, true);
    assert.equal(j.credits, 8); // 3 starter + 5 referral
  });

  test('ad reward: anonymous claim naming an account wallet is refused', async () => {
    const res = await req('POST', '/api/ad-reward-credit', { body: { adToken: await adToken(), walletId: WALLET_A } });
    const j = await res.json().catch(() => ({}));
    assert.equal(res.status, 400);
    assert.match(j.error || '', /Sign in to claim ad credits/);
  });

  test('ad reward: anonymous guest claim keeps working', async () => {
    const body = { adToken: await adToken(), walletId: 'vc_adguest' };
    const res = await req('POST', '/api/ad-reward-credit', { body });
    const j = await res.json();
    assert.equal(res.status, 200);
    assert.equal(j.ok, true);
    assert.equal(j.credits, 4); // 3 starter + 1 ad credit
    const replay = await req('POST', '/api/ad-reward-credit', { body });
    assert.equal(replay.status, 400);
    const wallet = await req('GET', '/api/billing/wallet?id=vc_adguest');
    assert.equal((await wallet.json()).credits, 4);
  });

  test('isolation: after all anonymous attacks the account balance is untouched', async () => {
    assert.equal(await ownerBalance(), 3);
  });

  test('isolation: a signed-in user naming another account wallet in an export spends only their own', async () => {
    const res = await req('POST', '/api/export-high-res', {
      cookie: cookies.b,
      body: {
        videoUrl: 'downloads/seed.mp4', startTime: 0, duration: 15,
        timedCaptions: [{ start: 0, end: 2, text: 'hello' }],
        captionStyle: 'hormozi', framingStyle: 'face', walletId: WALLET_A,
      },
    });
    const j = await res.json().catch(() => ({}));
    // BRANCH DIVERGENCE from the production original of this test: the V2
    // branch adds the P1 per-owner media layer, which runs BEFORE any
    // wallet spend. seed.mp4 is not owned by B (it backfills as legacy /
    // founder-only), so B's export is refused 403 "This video belongs to
    // another account" and NO wallet is charged at all. On production
    // (no media layer) the same request is accepted as B's own job
    // (session wallet wins over the body id, 202). Both behaviours satisfy
    // this test's security invariant — A's balance is never touched by B —
    // so the branch asserts the stricter branch outcome.
    assert.equal(res.status, 403, `expected 403, got ${res.status}: ${JSON.stringify(j).slice(0, 160)}`);
    assert.match(j.error || '', /belongs to another account/);
    assert.equal(await ownerBalance(), 3);
  });

  test('referral: a signed-in account user can still claim with a guest referrer', async () => {
    const res = await req('POST', '/api/referral/claim', { body: { referrerId: 'vc_refhost' }, cookie: cookies.a });
    const j = await res.json();
    assert.equal(res.status, 200);
    assert.equal(j.claimed, true);
    assert.equal(await ownerBalance(), 8); // 3 + 5 referral bonus, own session
  });
});
