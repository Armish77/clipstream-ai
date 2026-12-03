// IMP-4 (Defects 12/13/14 + Founder Command Center data):
//  12 — ONE wallet truth: the billing wallet summary carries the founder's
//       unlimited flag from the SERVER; the client renders "Unlimited"
//       from that flag on every surface; non-founder summaries unchanged.
//  13 — Razorpay setup detail is founder-gated server-side: anonymous and
//       regular-user config/order responses contain no env-var names, no
//       hosting instructions, no key id; checkout config still delivered
//       when the gateway is configured.
//  14 — The VC1 recovery credential never rides a wallet summary: only a
//       masked form + flag; the raw code comes solely from the gated
//       reveal route; the client never persists it.
// Boots the real server in throwaway copies (same pattern as
// founder-credits-http.test.mjs). Sandbox data only.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, scryptSync } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const HTML = fs.readFileSync(path.join(ROOT_DIR, 'public', 'index.html'), 'utf8');
const PASSWORD = 'test-password-123';
const FOUNDER = 'armishkhochikar@gmail.com';
const ALICE = 'alice@imp4.dev';
const BOB = 'bob@imp4.dev';
const idOf = email => createHash('sha256').update(email).digest('hex').slice(0, 16);
const walletOf = email => `u_${idOf(email)}`;
const pwHash = pw => { const s = randomBytes(16).toString('hex'); return `${s}:${scryptSync(pw, s, 64).toString('hex')}`; };
const VC1_FULL = /VC1\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/;

function bootServer(extraEnv = {}) {
  return new Promise(async (resolve, reject) => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'imp4-http-'));
    fs.cpSync(path.join(ROOT_DIR, 'server'), path.join(scratch, 'server'), { recursive: true });
    fs.copyFileSync(path.join(ROOT_DIR, 'package.json'), path.join(scratch, 'package.json'));
    fs.symlinkSync(path.join(ROOT_DIR, 'node_modules'), path.join(scratch, 'node_modules'), 'junction');
    fs.mkdirSync(path.join(scratch, 'public', 'downloads'), { recursive: true });
    fs.mkdirSync(path.join(scratch, 'public', 'exports'), { recursive: true });
    fs.copyFileSync(path.join(ROOT_DIR, 'public', 'index.html'), path.join(scratch, 'public', 'index.html'));
    fs.mkdirSync(path.join(scratch, 'data'), { recursive: true });
    const users = {};
    for (const [email, name] of [[FOUNDER, 'Founder'], [ALICE, 'Alice'], [BOB, 'Bob']]) {
      users[email] = { id: idOf(email), email, name, passwordHash: pwHash(PASSWORD), provider: 'email', createdAt: new Date().toISOString(), lastLoginAt: new Date().toISOString() };
    }
    fs.writeFileSync(path.join(scratch, 'data', 'users.json'), JSON.stringify(users, null, 2));
    const srv = http.createServer();
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    await new Promise(r => srv.close(r));
    const env = { ...process.env, PORT: String(port), ENABLE_SCHEDULER: '0', DATABASE_URL: '', RATE_LIMIT: 'off', CREDIT_ENFORCEMENT: '1', TMPDIR: os.tmpdir(), ...extraEnv };
    if (!extraEnv.RAZORPAY_KEY_ID) { delete env.RAZORPAY_KEY_ID; delete env.RAZORPAY_KEY_SECRET; }
    if (!extraEnv.CLIPVORO_PURCHASES_ENABLED) delete env.CLIPVORO_PURCHASES_ENABLED;
    delete env.GOOGLE_CLIENT_ID; delete env.GOOGLE_CLIENT_SECRET;
    const child = spawn(process.execPath, ['server/index.js'], { cwd: scratch, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const req = (method, p, { cookie, body } = {}) => fetch(`http://127.0.0.1:${port}${p}`, {
      method,
      headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    let up = false;
    for (let i = 0; i < 60 && !up; i++) {
      try { const r = await req('GET', '/api/billing/config'); up = r.status === 200; await r.arrayBuffer(); } catch { await new Promise(r => setTimeout(r, 500)); }
    }
    if (!up) { child.kill('SIGKILL'); reject(new Error('sandbox server did not boot')); return; }
    resolve({ child, req });
  });
}
async function login(req, email) {
  const res = await req('POST', '/api/auth/login', { body: { email, password: PASSWORD } });
  assert.equal(res.status, 200, `login ${email}`);
  const cookie = (res.headers.get('set-cookie') || '').split(';')[0];
  const body = await res.json();
  return { cookie, body };
}

// ── Client source contracts (no server) ───────────────────────────────────
describe('client source contracts', () => {
  test('no env-var names or hosting instructions anywhere in the app HTML', () => {
    assert.ok(!HTML.includes('RAZORPAY_KEY_ID'), 'RAZORPAY_KEY_ID leaked into client');
    assert.ok(!HTML.includes('RAZORPAY_KEY_SECRET'), 'RAZORPAY_KEY_SECRET leaked into client');
    assert.ok(!/add your Razorpay keys on Render/i.test(HTML));
  });
  test('no "Unlimited (CEO)" string override remains; sidebar/modal start from a neutral placeholder', () => {
    assert.ok(!HTML.includes('Unlimited (CEO)'));
    assert.match(HTML, /id="modal-wallet-balance"[^>]*>—</);
    assert.match(HTML, /id="credits-balance-label"[^>]*>— Credits</);
  });
  test('recovery code is never persisted: no setItem, and the legacy key is removed on load', () => {
    assert.ok(!HTML.includes("localStorage.setItem('viracut_recovery_code'"));
    assert.ok(HTML.includes("localStorage.removeItem('viracut_recovery_code')"));
  });
  test('Google separator has an id so it can hide together with the button', () => {
    assert.ok(HTML.includes('id="auth-google-divider"'));
    assert.ok(HTML.includes("getElementById('auth-google-divider')"));
  });
});

// ── applyWalletUpdate render path (vm, stubbed DOM) ───────────────────────
describe('applyWalletUpdate render path', () => {
  function runClient() {
    const start = HTML.indexOf('function applyWalletUpdate(');
    const end = HTML.indexOf('async function refreshBilling(', start);
    assert.ok(start > -1 && end > start, 'applyWalletUpdate block found');
    const src = HTML.slice(start, end);
    const els = {};
    const el = (id) => (els[id] ||= { textContent: '', value: '', innerHTML: '', disabled: false, classList: { toggle() {}, add() {}, remove() {} } });
    const store = {};
    const sandbox = {
      console, JSON, Object, Array, Number, String, Date,
      document: { getElementById: el },
      localStorage: { getItem: k => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); }, removeItem: k => { delete store[k]; } },
      escapeHtml: s => String(s ?? ''), escapeAttribute: s => String(s ?? ''),
      syncWatermarkBadges: undefined, renderAuthSidebar: undefined,
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(`let currentUser = null; let walletUnlimited = false; let revealedRecoveryCode = '';\nfunction renderWalletHistory(h){ const l = document.getElementById('wallet-history-list'); if (l) l.innerHTML = (h||[]).map(x => x.note || '').join('|'); }\n${src}\nthis.__apply = applyWalletUpdate; this.__setUser = u => { currentUser = u; }; this.__els = () => (${'null'});`, sandbox);
    return { apply: sandbox.__apply, setUser: sandbox.__setUser, els, store };
  }
  test('founder summary (unlimited:true, real balance 3) renders "Unlimited" on sidebar, dialog and mobile pill', () => {
    const { apply, setUser, els } = runClient();
    setUser({ isAdmin: true, walletId: walletOf(FOUNDER) });
    apply({ walletId: walletOf(FOUNDER), credits: 3, unlimited: true, isPaid: false, planName: null, hasRecoveryCode: true, recoveryCodeMasked: 'VC1 •••••••• ab12', history: [{ type: 'bonus', credits: 3, note: 'Free starter credits' }] });
    assert.equal(els['credits-balance-label'].textContent, 'Unlimited');
    assert.equal(els['modal-wallet-balance'].textContent, 'Unlimited');
    assert.equal(els['mobile-credits-label'].textContent, 'Unlimited');
    assert.equal(els['wallet-recovery-masked'].textContent, 'VC1 •••••••• ab12');
  });
  test('non-founder summary renders the real balance and never persists a recovery code', () => {
    const { apply, setUser, els, store } = runClient();
    setUser({ isAdmin: false, walletId: walletOf(ALICE) });
    apply({ walletId: walletOf(ALICE), credits: 25, isPaid: true, planName: 'Starter Pack', hasRecoveryCode: true, recoveryCodeMasked: 'VC1 •••••••• cd34', history: [] });
    assert.equal(els['credits-balance-label'].textContent, '25 Credits');
    assert.equal(els['modal-wallet-balance'].textContent, '25 Credits');
    assert.ok(!('viracut_recovery_code' in store), 'recovery code must never be written to localStorage');
    assert.ok(!VC1_FULL.test(JSON.stringify(els)), 'no raw VC1 code in any rendered element');
  });
});

// ── HTTP: unconfigured gateway ────────────────────────────────────────────
describe('HTTP: wallet truth, config gating, recovery reveal (gateway unconfigured)', () => {
  let child, req; const cookies = {}; let founderLogin;
  before(async () => {
    ({ child, req } = await bootServer());
    founderLogin = await login(req, FOUNDER); cookies.founder = founderLogin.cookie;
    cookies.alice = (await login(req, ALICE)).cookie;
    cookies.bob = (await login(req, BOB)).cookie;
  });
  after(() => { child?.kill('SIGKILL'); });

  test('defect 12: founder billing wallet summary carries unlimited:true with the real balance intact', async () => {
    const w = await (await req('GET', `/api/billing/wallet?id=${walletOf(FOUNDER)}`, { cookie: cookies.founder })).json();
    assert.equal(w.unlimited, true);
    assert.equal(w.credits, 3, 'real stored balance stays visible for accounting');
    const me = await (await req('GET', '/api/auth/me', { cookie: cookies.founder })).json();
    assert.equal(me.wallet.unlimited, true);
    assert.equal(me.wallet.credits, 3);
    assert.equal(founderLogin.body.wallet.unlimited, true);
  });
  test('defect 12: non-founder summary is unchanged (no unlimited flag)', async () => {
    const w = await (await req('GET', `/api/billing/wallet?id=${walletOf(ALICE)}`, { cookie: cookies.alice })).json();
    assert.equal(w.unlimited, undefined);
    assert.equal(w.credits, 3);
  });
  test('defect 14: wallet summary contains no raw VC1 code — masked form + flag only', async () => {
    for (const [id, cookie] of [[walletOf(ALICE), cookies.alice], ['vc_summaryguest1', undefined]]) {
      const res = await req('GET', `/api/billing/wallet?id=${id}`, cookie ? { cookie } : {});
      const text = await res.text();
      assert.ok(!VC1_FULL.test(text), `raw recovery code in summary for ${id}`);
      const w = JSON.parse(text);
      assert.equal(w.recoveryCode, undefined);
      assert.equal(w.hasRecoveryCode, true);
      assert.match(w.recoveryCodeMasked, /^VC1 •••••••• .{4}$/);
    }
  });
  test('defect 14: reveal requires the same authorization as wallet access', async () => {
    assert.equal((await req('POST', '/api/billing/reveal-recovery', { body: { walletId: walletOf(BOB) } })).status, 403);
    assert.equal((await req('POST', '/api/billing/reveal-recovery', { cookie: cookies.alice, body: { walletId: walletOf(BOB) } })).status, 403);
    const owner = await req('POST', '/api/billing/reveal-recovery', { cookie: cookies.bob, body: { walletId: walletOf(BOB) } });
    assert.equal(owner.status, 200);
    assert.match((await owner.json()).recoveryCode, VC1_FULL);
    const guest = await req('POST', '/api/billing/reveal-recovery', { body: { walletId: 'vc_revealguest1' } });
    assert.equal(guest.status, 200);
    assert.match((await guest.json()).recoveryCode, VC1_FULL);
  });
  test('defect 14e: server-minted guest ids are high-entropy vc_ ids; legacy client ids keep working', async () => {
    const minted = await (await req('POST', '/api/billing/guest-wallet', { body: {} })).json();
    assert.match(minted.walletId, /^vc_[0-9a-f]{24}$/);
    assert.equal(minted.credits, 3);
    assert.equal(minted.recoveryCode, undefined);
    const legacy = await (await req('GET', '/api/billing/wallet?id=vc_k7x2p9zzlm3k8f2a')).json();
    assert.equal(legacy.credits, 3);
  });
  test('defect 13: anonymous + regular-user config contains no env names, no instructions, no key id', async () => {
    for (const cookie of [undefined, cookies.alice]) {
      const res = await req('GET', '/api/billing/config', cookie ? { cookie } : {});
      const text = await res.text();
      assert.ok(!text.includes('RAZORPAY'), 'env detail leaked to non-founder');
      assert.ok(!text.includes('Render'), 'hosting platform leaked to non-founder');
      const cfg = JSON.parse(text);
      assert.equal(cfg.enabled, false);
      assert.equal(cfg.paymentsEnabled, false);
      assert.equal(cfg.keyId, undefined);
      assert.equal(cfg.setup, undefined);
      assert.equal(cfg.viewerIsFounder, undefined);
      assert.equal(cfg.oauthEnabled, false);
      assert.match(cfg.paymentsMessage, /not available right now/);
      assert.deepEqual(cfg.packs.map(p => [p.priceInr, p.credits]), [[99, 25], [299, 100], [699, 300]]);
    }
  });
  test('defect 13: founder config carries the setup detail channel', async () => {
    const cfg = await (await req('GET', '/api/billing/config', { cookie: cookies.founder })).json();
    assert.equal(cfg.viewerIsFounder, true);
    assert.deepEqual(cfg.setup.missing, ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET']);
    assert.match(cfg.setup.note, /RAZORPAY_KEY_ID/);
  });
  test('defect 13: create-order error for a buyer is the generic message', async () => {
    const res = await req('POST', '/api/billing/create-order', { body: { packId: 'starter', walletId: 'vc_orderguest1' } });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.match(body.error, /not available right now/);
    assert.ok(!body.error.includes('RAZORPAY_KEY'));
  });
  test('admin overview carries genuine aggregates and stays founder-gated', async () => {
    assert.equal((await req('GET', '/api/admin/overview', { cookie: cookies.alice })).status, 403);
    const ov = await (await req('GET', '/api/admin/overview', { cookie: cookies.founder })).json();
    assert.equal(ov.stats.paymentsCount, 0);
    assert.equal(ov.stats.revenueInr, 0);
    assert.equal(typeof ov.stats.creditsOutstanding, 'number');
    assert.ok(Array.isArray(ov.transactions));
  });
});

// ── HTTP: configured gateway ──────────────────────────────────────────────
describe('HTTP: configured gateway still delivers checkout config', () => {
  let child, req; const cookies = {};
  before(async () => {
    ({ child, req } = await bootServer({ AUTH_SECRET: randomBytes(32).toString('hex'), RAZORPAY_KEY_ID: 'rzp_test_imp4_only', RAZORPAY_KEY_SECRET: '<redacted>', CLIPVORO_PURCHASES_ENABLED: '1' }));
    cookies.founder = (await login(req, FOUNDER)).cookie;
  });
  after(() => { child?.kill('SIGKILL'); });
  test('enabled config: buyers get enabled+packs, still no key id or setup block', async () => {
    const cfg = await (await req('GET', '/api/billing/config')).json();
    assert.equal(cfg.enabled, true);
    assert.equal(cfg.paymentsEnabled, true);
    assert.equal(cfg.paymentsMessage, null);
    assert.equal(cfg.keyId, undefined);
    assert.equal(cfg.setup, undefined);
    assert.equal(cfg.packs.length, 3);
    const fcfg = await (await req('GET', '/api/billing/config', { cookie: cookies.founder })).json();
    assert.equal(fcfg.viewerIsFounder, true);
    assert.equal(fcfg.setup, undefined, 'no setup block when the gateway is configured');
  });
});

// ── HTTP: gateway credentials WITHOUT the purchases switch ────────────────
// Codex P0-2: pasting Razorpay keys must not re-open checkout on its own.
describe('HTTP: gateway credentials without the purchases switch', () => {
  let child, req;
  before(async () => {
    ({ child, req } = await bootServer({ AUTH_SECRET: randomBytes(32).toString('hex'), RAZORPAY_KEY_ID: 'rzp_test_switch_only', RAZORPAY_KEY_SECRET: 'switch-only-secret' }));
  });
  after(() => { child?.kill('SIGKILL'); });
  test('buyers see payments disabled and checkout is refused', async () => {
    const cfg = await (await req('GET', '/api/billing/config')).json();
    assert.equal(cfg.enabled, false);
    assert.equal(cfg.paymentsEnabled, false);
    assert.match(cfg.paymentsMessage, /not available right now/);
    const res = await req('POST', '/api/billing/create-order', { body: { packId: 'starter', walletId: 'vc_switch_guest' } });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.match(body.error, /not available right now/);
    assert.equal(body.keyId, undefined, 'no checkout key id is delivered while sales are off');
  });
});
