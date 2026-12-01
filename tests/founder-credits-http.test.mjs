// Founder console end-to-end over real HTTP (MM-1001/MM-1005/MM-309):
// boots the branch server in a throwaway copy with seeded sandbox users
// and exercises the admin credit routes, the production-parity wallet
// guards (referral/restore), founder monitoring endpoints and the
// complimentary-credits-never-paid invariant. Sandbox data only.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, scryptSync } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PASSWORD = 'test-password-123';
const FOUNDER = 'armishkhochikar@gmail.com';
const ALICE = 'alice@founder.dev';
const BOB = 'bob@founder.dev';
const idOf = email => createHash('sha256').update(email).digest('hex').slice(0, 16);
const walletOf = email => `u_${idOf(email)}`;
const pwHash = pw => { const s = randomBytes(16).toString('hex'); return `${s}:${scryptSync(pw, s, 64).toString('hex')}`; };

let scratch, child, port;
const cookies = {};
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
const tx = n => `http-tx-${String(n).padStart(4, '0')}-abcdefgh`;

before(async () => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'founder-http-'));
  fs.cpSync(path.join(ROOT_DIR, 'server'), path.join(scratch, 'server'), { recursive: true });
  fs.copyFileSync(path.join(ROOT_DIR, 'package.json'), path.join(scratch, 'package.json'));
  fs.symlinkSync(path.join(ROOT_DIR, 'node_modules'), path.join(scratch, 'node_modules'), 'junction');
  fs.mkdirSync(path.join(scratch, 'public', 'downloads'), { recursive: true });
  fs.mkdirSync(path.join(scratch, 'public', 'exports'), { recursive: true });
  fs.copyFileSync(path.join(ROOT_DIR, 'public', 'index.html'), path.join(scratch, 'public', 'index.html'));
  fs.mkdirSync(path.join(scratch, 'data'), { recursive: true });
  const users = {};
  for (const [email, name] of [[FOUNDER, 'Founder'], [ALICE, 'Alice Tester'], [BOB, 'Bob Tester']]) {
    users[email] = { id: idOf(email), email, name, passwordHash: pwHash(PASSWORD), provider: 'email', createdAt: new Date().toISOString(), lastLoginAt: new Date().toISOString() };
  }
  fs.writeFileSync(path.join(scratch, 'data', 'users.json'), JSON.stringify(users, null, 2));
  const srv = http.createServer();
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  port = srv.address().port;
  await new Promise(r => srv.close(r));
  const env = { ...process.env, PORT: String(port), ENABLE_SCHEDULER: '0', DATABASE_URL: '', RATE_LIMIT: 'off', CREDIT_ENFORCEMENT: '1', TMPDIR: os.tmpdir() };
  delete env.RAZORPAY_KEY_ID; delete env.RAZORPAY_KEY_SECRET;
  child = spawn(process.execPath, ['server/index.js'], { cwd: scratch, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let up = false;
  for (let i = 0; i < 60 && !up; i++) {
    try { const r = await req('GET', '/api/billing/config'); up = r.status === 200; await r.arrayBuffer(); } catch { await new Promise(r => setTimeout(r, 500)); }
  }
  assert.ok(up, 'sandbox server booted');
  cookies.founder = await login(FOUNDER);
  cookies.alice = await login(ALICE);
  cookies.bob = await login(BOB);
});
after(() => { child?.kill('SIGKILL'); });

describe('founder user search', () => {
  test('founder can search by email, name, user id and wallet id', async () => {
    for (const q of ['alice@founder', 'Alice Tester', idOf(ALICE).slice(0, 8), walletOf(ALICE)]) {
      const res = await req('GET', `/api/admin/users/search?q=${encodeURIComponent(q)}`, { cookie: cookies.founder });
      assert.equal(res.status, 200, q);
      const body = await res.json();
      assert.ok(body.users.some(u => u.email === ALICE), `search ${q} finds Alice`);
    }
  });
  test('new account starts with exactly 3 starter credits and is not paid', async () => {
    const res = await req('GET', `/api/admin/users/search?q=${encodeURIComponent(ALICE)}`, { cookie: cookies.founder });
    const u = (await res.json()).users.find(x => x.email === ALICE);
    assert.equal(u.credits, 3);
    assert.equal(u.isPaid, false);
    assert.equal(u.planName, null);
  });
  test('non-founder and anonymous search are refused 403', async () => {
    assert.equal((await req('GET', '/api/admin/users/search?q=a', { cookie: cookies.alice })).status, 403);
    assert.equal((await req('GET', '/api/admin/users/search?q=a')).status, 403);
  });
});

describe('founder grant / deduct', () => {
  test('grant applies the exact amount; balance and ledger agree', async () => {
    const res = await req('POST', '/api/admin/credits/grant', { cookie: cookies.founder, body: { userId: ALICE, amount: 37, reason: 'Sandbox grant', txId: tx(1) } });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.balanceBefore, 3);
    assert.equal(body.balanceAfter, 40);
    assert.equal(body.duplicate, false);
    const hist = await (await req('GET', '/api/admin/credits/history', { cookie: cookies.founder })).json();
    assert.equal(hist.total, 1);
    assert.equal(hist.entries[0].delta, 37);
    assert.equal(hist.entries[0].reason, 'Sandbox grant');
    assert.equal(hist.entries[0].adminEmail, FOUNDER);
    assert.equal(hist.entries[0].user.email, ALICE);
  });
  test('idempotency replay: same txId returns duplicate and moves nothing; same txId with a different amount is an error', async () => {
    const replay = await req('POST', '/api/admin/credits/grant', { cookie: cookies.founder, body: { userId: ALICE, amount: 37, reason: 'Sandbox grant', txId: tx(1) } });
    assert.equal(replay.status, 200);
    assert.equal((await replay.json()).duplicate, true);
    const conflict = await req('POST', '/api/admin/credits/grant', { cookie: cookies.founder, body: { userId: ALICE, amount: 38, txId: tx(1) } });
    assert.equal(conflict.status, 400);
    const search = await (await req('GET', `/api/admin/users/search?q=${encodeURIComponent(ALICE)}`, { cookie: cookies.founder })).json();
    assert.equal(search.users[0].credits, 40);
  });
  test('deduct applies exactly; over-deduction is rejected with no side effects', async () => {
    const ok = await req('POST', '/api/admin/credits/deduct', { cookie: cookies.founder, body: { userId: ALICE, amount: 40, reason: 'Correction', txId: tx(2) } });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).balanceAfter, 0);
    const over = await req('POST', '/api/admin/credits/deduct', { cookie: cookies.founder, body: { userId: ALICE, amount: 1, txId: tx(3) } });
    assert.equal(over.status, 400);
    const search = await (await req('GET', `/api/admin/users/search?q=${encodeURIComponent(ALICE)}`, { cookie: cookies.founder })).json();
    assert.equal(search.users[0].credits, 0);
    const hist = await (await req('GET', '/api/admin/credits/history', { cookie: cookies.founder })).json();
    assert.equal(hist.total, 2); // rejected attempt wrote no ledger entry
  });
  test('self-grant to the founder account is refused; unknown user 404; invalid amounts 400', async () => {
    assert.equal((await req('POST', '/api/admin/credits/grant', { cookie: cookies.founder, body: { userId: FOUNDER, amount: 5, txId: tx(4) } })).status, 400);
    assert.equal((await req('POST', '/api/admin/credits/grant', { cookie: cookies.founder, body: { userId: 'ghost@nowhere.dev', amount: 5, txId: tx(5) } })).status, 404);
    for (const amount of [0, -5, 1.5, 'abc', 1000001]) {
      const res = await req('POST', '/api/admin/credits/grant', { cookie: cookies.founder, body: { userId: BOB, amount, txId: tx(6) } });
      assert.equal(res.status, 400, `amount ${amount}`);
    }
    assert.equal((await req('POST', '/api/admin/credits/grant', { cookie: cookies.founder, body: { userId: BOB, amount: 5 } })).status, 400); // missing txId
  });
  test('non-founder grant/deduct/history are refused 403 and move nothing', async () => {
    assert.equal((await req('POST', '/api/admin/credits/grant', { cookie: cookies.alice, body: { userId: BOB, amount: 5, txId: tx(7) } })).status, 403);
    assert.equal((await req('POST', '/api/admin/credits/deduct', { body: { userId: BOB, amount: 5, txId: tx(8) } })).status, 403);
    assert.equal((await req('GET', '/api/admin/credits/history', { cookie: cookies.bob })).status, 403);
    const search = await (await req('GET', `/api/admin/users/search?q=${encodeURIComponent(BOB)}`, { cookie: cookies.founder })).json();
    assert.equal(search.users[0].credits, 3);
  });
  test('INVARIANT: complimentary credits never set isPaid / planName', async () => {
    const grant = await req('POST', '/api/admin/credits/grant', { cookie: cookies.founder, body: { userId: BOB, amount: 500, reason: 'Founder gift', txId: tx(9) } });
    assert.equal(grant.status, 200);
    const search = await (await req('GET', `/api/admin/users/search?q=${encodeURIComponent(BOB)}`, { cookie: cookies.founder })).json();
    const bob = search.users[0];
    assert.equal(bob.credits, 503);
    assert.equal(bob.isPaid, false);
    assert.equal(bob.planName, null);
  });
});

describe('production-parity wallet guards (branch must never regress ff0677f)', () => {
  test('anonymous referral naming an account wallet on either side is refused; guest-to-guest works', async () => {
    const byClaimant = await req('POST', '/api/referral/claim', { body: { walletId: walletOf(ALICE), referrerId: 'vc_refguest1' } });
    assert.equal(byClaimant.status, 400);
    await byClaimant.arrayBuffer();
    await req('GET', '/api/billing/wallet?id=vc_refguest1'); // create referrer wallet
    const byReferrer = await req('POST', '/api/referral/claim', { body: { walletId: 'vc_newguest1', referrerId: walletOf(ALICE) } });
    assert.equal(byReferrer.status, 400);
    await byReferrer.arrayBuffer();
    const guest = await req('POST', '/api/referral/claim', { body: { walletId: 'vc_newguest1', referrerId: 'vc_refguest1' } });
    assert.equal(guest.status, 200);
    const g = await guest.json();
    assert.equal(g.claimed, true);
    assert.equal(g.credits, 8); // 3 starter + 5 referral
    // Alice was not burned by the refused claims:
    const w = await (await req('GET', `/api/billing/wallet?id=${walletOf(ALICE)}`, { cookie: cookies.alice })).json();
    assert.equal(w.credits, 0);
  });
  test('account-wallet recovery code: anonymous 403, other user 403, owner 200; guest code anonymous 200', async () => {
    // Defect 14: the wallet summary no longer carries the raw code — the
    // code is obtained through the gated reveal route instead.
    const summary = await (await req('GET', `/api/billing/wallet?id=${walletOf(BOB)}`, { cookie: cookies.bob })).json();
    assert.equal(summary.recoveryCode, undefined);
    assert.equal(summary.hasRecoveryCode, true);
    const mine = await (await req('POST', '/api/billing/reveal-recovery', { cookie: cookies.bob, body: { walletId: walletOf(BOB) } })).json();
    assert.ok(mine.recoveryCode);
    assert.equal((await req('POST', '/api/billing/restore', { body: { recoveryCode: mine.recoveryCode } })).status, 403);
    assert.equal((await req('POST', '/api/billing/restore', { cookie: cookies.alice, body: { recoveryCode: mine.recoveryCode } })).status, 403);
    const owner = await req('POST', '/api/billing/restore', { cookie: cookies.bob, body: { recoveryCode: mine.recoveryCode } });
    assert.equal(owner.status, 200);
    assert.equal((await owner.json()).credits, 503);
    const guestReveal = await (await req('POST', '/api/billing/reveal-recovery', { body: { walletId: 'vc_guestrestore1' } })).json();
    const guestRestore = await req('POST', '/api/billing/restore', { body: { recoveryCode: guestReveal.recoveryCode } });
    assert.equal(guestRestore.status, 200);
    assert.equal((await guestRestore.json()).credits, 3);
    assert.equal((await req('POST', '/api/billing/restore', { body: { recoveryCode: 'VC1.forged.nope' } })).status, 400);
  });
  test('create-order without gateway keys fails closed and credits nothing', async () => {
    const res = await req('POST', '/api/billing/create-order', { body: { packId: 'starter', walletId: 'vc_nogateway1' } });
    assert.equal(res.status, 400);
    const cfg = await (await req('GET', '/api/billing/config')).json();
    assert.equal(cfg.enabled, false);
    assert.deepEqual(cfg.packs.map(p => [p.priceInr, p.credits]), [[99, 25], [299, 100], [699, 300]]);
  });
});

describe('founder monitoring endpoints', () => {
  test('GET /api/admin/resources: founder-only; unreachable workers are null, never zero; envelope math is exact', async () => {
    assert.equal((await req('GET', '/api/admin/resources')).status, 403);
    assert.equal((await req('GET', '/api/admin/resources', { cookie: cookies.alice })).status, 403);
    const res = await req('GET', '/api/admin/resources', { cookie: cookies.founder });
    assert.equal(res.status, 200);
    const { resources } = await res.json();
    const f = resources.providers.freestyle;
    assert.equal(f.documentedAllowanceBytes, 50_000_000_000);
    assert.equal(f.operatingEnvelopeBytes, 22_000_000_000);
    assert.equal(f.unallocatedReserveBytes, 28_000_000_000);
    assert.equal(resources.caps.acquisitionBytes, 15_000_000_000);
    assert.equal(resources.caps.renderTransferBytes, 3_000_000_000);
    assert.equal(resources.caps.liveBytes, 4_000_000_000);
    assert.equal(resources.caps.liveSeconds, 25_200);
    assert.equal(resources.providers.b2.configured, false);
    // Sandbox has no reachable render/live worker ledgers: they must be
    // null and the rollup must declare itself incomplete — not zero.
    assert.equal(f.workers.render, null);
    assert.equal(f.accountingComplete, false);
    const present = [f.workers.acquisition, f.workers.render, f.workers.live].filter(Boolean);
    assert.equal(f.accountedBytes, present.reduce((a, w) => a + (w.usedBytes || 0), 0));
    assert.ok(resources.providers.render, 'render bandwidth section present');
  });
  test('GET /api/admin/bandwidth and /api/admin/overview are founder-only and real', async () => {
    assert.equal((await req('GET', '/api/admin/bandwidth', { cookie: cookies.alice })).status, 403);
    const bw = await (await req('GET', '/api/admin/bandwidth', { cookie: cookies.founder })).json();
    assert.ok(bw.bandwidth && typeof bw.bandwidth.totalBytes === 'number');
    const ov = await (await req('GET', '/api/admin/overview', { cookie: cookies.founder })).json();
    assert.equal(ov.stats.totalUsers, 3);
    const founderRow = ov.users.find(u => u.email === FOUNDER);
    assert.equal(founderRow.credits, 999999); // founder unlimited display
  });
});
