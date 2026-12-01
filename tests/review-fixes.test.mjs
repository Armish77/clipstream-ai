// Guards for the independent-review fix batch (quality mission P5b):
//  S-1 the legacy grant route/function must not come back — it bypassed the
//      idempotency key, amount cap and permanent ledger
//  S-2 the founder client mints its idempotency key once per intent, not
//      once per confirmation-modal open
//  S-3 a transaction id replayed with different parameters is an error
//  S-4 SVG is no longer served as a script-capable type from the app origin
//  S-5/S-6 the service worker only caches verified HTML as the shell and
//      only allowlisted static assets in its revalidation branch
//  A-1/A-2 token contrast fixes (light accent fill, --faint in both themes)
//  A-3 the three modals carry dialog semantics and share one dialog helper
//  A-4 navs expose aria-current for the active page
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const landing = fs.readFileSync(new URL('../public/landing.html', import.meta.url), 'utf8');
const server = fs.readFileSync(new URL('../server/index.js', import.meta.url), 'utf8');
const sw = fs.readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');

process.env.CREDIT_ENFORCEMENT = '1';
const { createBillingManager } = await import('../server/billing.js');

test('S-1: the legacy grant endpoint is gone and no server code path calls the internal helper', () => {
  assert.ok(!server.includes("'/api/admin/grant-credits'"), 'legacy route removed');
  assert.ok(!server.includes('billing.grantCredits('), 'no HTTP handler can reach the ledger-free helper');
});

test('S-3: a txId replayed with different parameters throws instead of returning the old result', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipvoro-s3-'));
  const billing = createBillingManager(dir);
  const txId = 'replay-test-tx-0001';
  const first = billing.applyAdminCredits({ walletId: 'u_bob', delta: 10, txId, adminEmail: 'armishkhochikar@gmail.com' });
  assert.equal(first.duplicate, false);
  const same = billing.applyAdminCredits({ walletId: 'u_bob', delta: 10, txId, adminEmail: 'armishkhochikar@gmail.com' });
  assert.equal(same.duplicate, true, 'identical retry stays a safe duplicate');
  assert.throws(
    () => billing.applyAdminCredits({ walletId: 'u_bob', delta: 99, txId, adminEmail: 'armishkhochikar@gmail.com' }),
    /already used for a different credit operation/
  );
  assert.throws(
    () => billing.applyAdminCredits({ walletId: 'u_eve', delta: 10, txId, adminEmail: 'armishkhochikar@gmail.com' }),
    /already used for a different credit operation/
  );
  assert.equal(billing.getOrCreateWallet('u_bob').credits, 13, 'only the first operation moved credits (3 starter + 10)');
});

test('S-2: founder client mints the idempotency key once per intent', () => {
  assert.ok(html.includes('if (!fcState.txId) fcState.txId ='), 'key minted only when none is active');
  assert.ok(html.includes('crypto.randomUUID'), 'key is crypto-grade');
  assert.ok(!html.includes("fcState.txId = 'fc' + Date.now()"), 'per-open minting is gone');
  assert.ok(html.includes('fcState.txId=null;fcUpdatePreview()'), 'changing the amount starts a new intent');
});

test('S-4: SVG is not served as image/svg+xml', () => {
  assert.ok(!server.includes("'.svg': 'image/svg+xml'"), 'svg MIME entry removed');
});

test('S-5/S-6: service worker caches only verified HTML as shell and allowlisted assets otherwise', () => {
  assert.ok(sw.includes("includes('text/html')"), 'navigation cache write requires an HTML response');
  assert.ok(sw.includes('response.ok &&'), 'navigation cache write requires a successful response');
  assert.ok(/\\\.\(\?:css\|js\|mjs\|png/.test(sw), 'revalidation branch is restricted to static asset extensions');
});

test('A-1/A-2: token contrast fixes are in place', () => {
  // V2 Studio Split tokens (DESIGN-SYSTEM.md): warm-charcoal dark + Latte
  // Foam light; --dim/--faint are the --ink-2/--ink-3 steps, both AA on bg
  // (machine-checked in contrast.test.mjs).
  assert.ok(html.includes('--dim:#C9BBA3; --faint:#A08D6F;'), 'dark --faint is the AA warm step');
  assert.ok(html.includes('--dim:#5F4B30; --faint:#7A6547;'), 'light --faint is the AA warm step');
  assert.ok(landing.includes('--faint:#8E8E99'), 'landing page tokens match');
  assert.ok(html.includes('html[data-theme="light"] .cv-btn-accent'), 'light accent fills use the pressed copper');
  assert.ok(html.includes('.cv-btn-danger{background:#C62F34'), 'danger button uses the deeper red in both themes');
  assert.ok(html.includes('--surface-2:#2A231C'), 'design-system token --surface-2 is defined (dark)');
  assert.ok(html.includes('--surface-2:#F7EFDD'), 'design-system token --surface-2 is defined (light)');
  assert.ok(!html.includes('var(--on-accent)'), 'no undefined --on-accent token remains');
});

test('CQ-2: every CSS variable used in index.html is defined there', () => {
  const defined = new Set([...html.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map(m => m[1]));
  const missing = new Set();
  for (const m of html.matchAll(/var\(\s*(--[a-z0-9-]+)(\s*,)?/gi)) {
    if (!defined.has(m[1]) && !m[2]) missing.add(m[1]); // a fallback makes an undefined var safe
  }
  assert.deepEqual([...missing], [], `undefined tokens: ${[...missing].join(', ')}`);
});

test('A-5/A-6/A-7: founder panel targets, theme state and token colours', () => {
  assert.ok(html.includes('.fc-mini-btn{display:inline-flex;align-items:center;min-height:32px'), 'small founder buttons meet a 32px target height');
  assert.ok(html.includes('class="fc-mini-btn">Refresh</button>'), 'history Refresh uses the mini-button');
  assert.ok(html.includes("style=\"padding:8px 12px;font-size:11px;min-height:32px\">Manage credits</button>"), 'Manage credits meets the target height');
  assert.ok(html.includes('.fc-dim{color:var(--dim)}'), 'founder secondary text uses the --dim token');
  assert.ok(!html.includes("'#22c55e'") && !html.includes("'#ef4444'"), 'no hardcoded delta/status colours remain');
  assert.ok(html.includes("e.delta > 0 ? 'var(--ok)' : 'var(--danger)'"), 'history deltas use tokens');
  assert.ok(html.includes("setAttribute('aria-pressed', t === 'light' ? 'true' : 'false')"), 'theme toggles expose their state');
  assert.ok((html.match(/cv2-theme-toggle/g) || []).length >= 3, 'both theme toggle buttons carry the shared class');
});

test('CQ-4: director fallback failures are logged, not swallowed silently', () => {
  assert.ok(server.includes('function logDirectorFailure(stage, err)'), 'logging helper exists');
  assert.ok(server.includes("logDirectorFailure('camera_worker', err)"), 'worker failure is logged at the inner catch');
  assert.ok(server.includes("logDirectorFailure('directorFraming', err)"), 'director failure is logged at the outer catch');
});

test('A-3/A-4: modals have dialog semantics; navs expose aria-current', () => {
  for (const id of ['fc-modal', 'auth-modal', 'clip-editor-modal']) {
    assert.ok(html.includes(`id="${id}" role="dialog" aria-modal="true"`), `${id} is a modal dialog`);
  }
  assert.ok(html.includes('function cvDialogOpen(id, closeFn)'), 'shared dialog helper exists');
  assert.ok(html.includes("e.key === 'Escape'"), 'Escape closes dialogs');
  assert.ok(html.includes("setAttribute('aria-current', 'page')"), 'active nav is exposed to assistive tech');
});
