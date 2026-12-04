// Behavioural tests for the page's refreshAuth(): a transient /api/auth/me
// failure (cold start, restart, proxy 5xx) must never render a signed-in
// user as guest or hide the Google sign-in button; only a well-formed
// response is trusted, and only googleEnabled === false hides the button.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
function extract(name, nextName) {
  const start = html.indexOf(`async function ${name}(`);
  assert.ok(start > -1, `${name} not found in index.html`);
  const end = html.indexOf(`async function ${nextName}(`, start);
  assert.ok(end > start, `${nextName} not found after ${name}`);
  return html.slice(start, end);
}
const source = extract('safeReadJson', 'requestEpisodeClips') + extract('refreshAuth', 'submitAuthForm');

function makeEl() {
  return {
    textContent: '',
    toggles: [],
    classList: {
      toggle(cls, force) { this._owner.toggles.push([cls, force]); },
      remove() {}, add() {},
      _owner: null,
    },
  };
}

function runScenario(fetchScript, search = '') {
  const els = {};
  const el = (id) => {
    if (!els[id]) { const e = makeEl(); e.classList._owner = e; els[id] = e; }
    return els[id];
  };
  const calls = { fetch: 0, sidebar: 0, wallet: [], modal: 0, replaced: [] };
  let step = 0;
  const sandbox = {
    walletGeneration: 0, refreshBilling() {}, URLSearchParams, setTimeout, Promise, JSON, Object,
    location: { search, pathname: '/', hash: '' },
    history: { replaceState: (...a) => calls.replaced.push(a) },
    document: { getElementById: el },
    openAuthModal: () => { calls.modal++; },
    renderAuthSidebar: () => { calls.sidebar++; },
    applyWalletUpdate: (w) => { calls.wallet.push(w); },
    fetch: async () => {
      calls.fetch++;
      const s = fetchScript[Math.min(step++, fetchScript.length - 1)];
      if (s.throw) throw new Error('network down');
      return { ok: s.ok, status: s.status, text: async () => s.body };
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(`let currentUser = null;\n${source}\nthis.__run = () => refreshAuth().then(() => currentUser);`, sandbox);
  return { run: sandbox.__run, calls, els };
}

const ADMIN = { user: { email: 'ceo@clipvoro.net', name: 'CEO', isAdmin: true, walletId: 'w1' }, googleEnabled: true, wallet: { credits: 999999, unlimited: true } };
const okJson = (obj) => ({ ok: true, status: 200, body: JSON.stringify(obj) });
const BAD_502 = { ok: false, status: 502, body: '<html>Bad Gateway</html>' };

test('transient failures then success: user, wallet and CEO state all land without a refresh', async () => {
  const { run, calls, els } = runScenario([{ throw: true }, BAD_502, okJson(ADMIN)], '?auth=google');
  const user = await run();
  assert.equal(calls.fetch, 3);
  assert.equal(user?.email, 'ceo@clipvoro.net');
  assert.equal(calls.sidebar >= 1, true);
  assert.equal(calls.wallet.length, 1);
  assert.deepEqual(els['auth-google-btn'].toggles, [['hidden', false]]);
  // Defect 12: founder unlimited now travels IN the wallet summary
  // (unlimited:true) and is rendered by applyWalletUpdate — refreshAuth
  // no longer string-overrides the sidebar label.
  assert.equal(calls.wallet[0].unlimited, true);
  assert.equal(els['credits-balance-label']?.textContent ?? '', '');
  assert.equal(calls.replaced.length, 1); // ?auth=google cleaned from the URL
});

test('persistent 5xx: never forces guest, never hides the Google button', async () => {
  const { run, calls, els } = runScenario([BAD_502]);
  const user = await run();
  assert.equal(calls.fetch, 4);
  assert.equal(user, null);
  assert.deepEqual(els['auth-google-btn']?.toggles ?? [], []);
  assert.equal(calls.wallet.length, 0);
});

test('explicit googleEnabled:false is the only response that hides the button', async () => {
  const { run, els } = runScenario([okJson({ user: null, googleEnabled: false, wallet: null })]);
  const user = await run();
  assert.equal(user, null);
  assert.deepEqual(els['auth-google-btn'].toggles, [['hidden', true]]);
});

test('well-formed signed-out response renders guest and keeps the button visible', async () => {
  const { run, calls, els } = runScenario([okJson({ user: null, googleEnabled: true, wallet: null })]);
  const user = await run();
  assert.equal(user, null);
  assert.equal(calls.fetch, 1);
  assert.deepEqual(els['auth-google-btn'].toggles, [['hidden', false]]);
});

test('auth_error param surfaces in the modal and is cleaned from the URL', async () => {
  const { run, calls, els } = runScenario([okJson({ user: null, googleEnabled: true, wallet: null })], '?auth_error=Google%20token%20exchange%20failed.');
  await run();
  assert.equal(calls.modal, 1);
  assert.equal(els['auth-error'].textContent, 'Google token exchange failed.');
  assert.equal(calls.replaced.length, 1);
});
