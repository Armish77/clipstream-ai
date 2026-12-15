// Only run against the isolated file-backed preview on 4328. Two synthetic
// accounts exercise the real local API. No provider or checkout is allowed.
const { chromium } = require('playwright');
const { randomUUID } = require('node:crypto');
const assert = require('node:assert/strict');
const origin = 'http://127.0.0.1:4328';
const allowedPosts = new Set([
  '/api/auth/register', '/api/auth/logout', '/api/auth/login',
  '/api/account/adult-ads-attestation', '/api/billing/reveal-recovery',
  '/api/billing/restore', '/api/referral/claim'
]);
const settings = 'button[aria-label="Account settings"]';
const invite = 'button[aria-label="Invite friends"]';
const adBox = '#adult-ads-attestation-checkbox';
const recovery = '.wallet-disclosure summary:text-is("Wallet recovery")';
const activity = '.wallet-disclosure summary:text-is("Recent activity")';
const preferences = '.wallet-disclosure summary:text-is("Ad preferences")';
const errors = [];
let stage = 'Chrome launch';

async function newPage(browser) {
  const page = await browser.newPage({ serviceWorkers: 'block', viewport: { width: 1440, height: 940 } });
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.name));
  page.on('dialog', dialog => dialog.dismiss());
  await page.route('**/*', route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    if (request.method() === 'GET' || (request.method() === 'POST' && allowedPosts.has(url.pathname))) {
      return route.continue();
    }
    errors.push('unexpected write');
    return route.abort();
  });
  return page;
}

async function load(page, url = origin + '/') {
  const [session] = await Promise.all([page.waitForResponse(origin + '/api/auth/me'), page.goto(url)]);
  assert.ok(session.ok());
  await page.waitForFunction(() => typeof window.claimPendingReferral === 'function');
}

async function submit(page, path, button) {
  const [response] = await Promise.all([page.waitForResponse(origin + path), page.click(button)]);
  assert.ok(response.ok());
}

async function authenticate(page, account, register) {
  if (register) {
    await page.click('#auth-tab-reg');
    assert.equal(await page.getAttribute('#auth-password', 'autocomplete'), 'new-password');
    await page.fill('#auth-name', account.name);
  }
  await page.fill('#auth-email', account.email);
  await page.fill('#auth-password', account.password);
  await submit(page, register ? '/api/auth/register' : '/api/auth/login', '#auth-submit-btn');
  await page.waitForSelector('#auth-modal', { state: 'hidden' });
  await page.waitForFunction(() => !!currentUser && window.clipvoroAdWalletId === currentUser.walletId);
  assert.ok(await page.evaluate(() => !document.querySelector('#auth-password').value));
}

async function fits(page, selector) {
  assert.ok(await page.locator(selector).evaluate(el => {
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.left >= 0 && rect.right <= innerWidth && el.scrollWidth <= el.clientWidth;
  }));
}

async function checkBalance(page, expected) {
  await page.waitForFunction(value => ['credits-balance-label','mobile-credits-label','modal-wallet-balance']
    .every(id => parseInt(document.getElementById(id).textContent, 10) === value), expected);
}

async function checkCleared(page) {
  await page.waitForFunction(() => !revealedRecoveryCode && !document.querySelector('#wallet-recovery-input').value &&
    !document.querySelector('#restore-code-input').value && !document.querySelector('#wallet-recovery-reveal-btn').disabled &&
    document.querySelector('#wallet-recovery-input').classList.contains('hidden'));
}

async function audit(browser) {
  const creator = { email: randomUUID() + '@example.invalid', name: 'QA Creator', password: randomUUID() };
  const friend = { email: randomUUID() + '@example.invalid', name: 'QA Friend', password: randomUUID() };
  const page = await newPage(browser);
  stage = 'guest wallet and account settings';
  await load(page);
  await page.click('#credits-pill-btn');
  await page.waitForSelector('#credit-packs-grid button:disabled');
  assert.equal(await page.locator('#credit-packs-grid button:enabled').count(), 0);
  assert.ok(await page.isVisible('#billing-gateway-note'));
  assert.ok(await page.isHidden('#modal-wallet-balance'));
  assert.ok(await page.isHidden(preferences));
  await page.keyboard.press('Escape');
  await page.click(settings);
  await page.selectOption('#preference-theme', 'light');
  await page.selectOption('#preference-vod-quick-lang', 'english');
  await page.selectOption('#preference-vod-quick-layout', 'split');
  await load(page);
  assert.equal(await page.getAttribute('html', 'data-theme'), 'light');
  assert.equal(await page.inputValue('#vod-quick-lang'), 'english');
  assert.equal(await page.inputValue('#vod-quick-layout'), 'split');
  assert.match(await page.textContent('#clip-settings-summary'), /English.*Split screen/);

  stage = 'auth modes, validation and dismissal';
  await page.click(invite);
  await page.click('#preference-login');
  await page.waitForSelector('#auth-email:focus');
  assert.ok(await page.isHidden('#auth-google-btn'));
  assert.ok(await page.isHidden('#auth-google-divider'));
  await page.click('#auth-tab-reg');
  await page.fill('#auth-password', 'abc');
  assert.ok(await page.locator('#auth-password').evaluate(input => input.validity.tooShort));
  await page.click('#auth-pw-toggle');
  assert.equal(await page.getAttribute('#auth-password', 'type'), 'text');
  await page.keyboard.press('Escape');
  await page.click(settings);
  await page.click('#preference-auth');
  assert.ok(await page.isHidden('#auth-name'));
  assert.equal(await page.getAttribute('#auth-password', 'type'), 'password');
  assert.equal(await page.getAttribute('#auth-password', 'autocomplete'), 'current-password');
  assert.ok(await page.evaluate(() => !document.querySelector('#auth-password').value));
  await page.fill('#auth-email', creator.email);
  await page.fill('#auth-password', creator.password);
  await page.click('#auth-submit-btn');
  await page.waitForSelector('#auth-error[role="alert"]');
  await page.click('#auth-tab-reg');
  assert.ok(await page.isHidden('#auth-error'));

  stage = 'registration and restored profile';
  await authenticate(page, creator, true);
  await page.waitForSelector('#preference-name');
  assert.equal(await page.textContent('#preference-name'), creator.name);
  assert.ok(await page.evaluate(() => document.querySelector('#preference-email').textContent === currentUser.email));
  const starter = parseInt(await page.textContent('#credits-balance-label'), 10);
  assert.ok(starter > 0);
  await checkBalance(page, starter);
  await page.setViewportSize({ width:320, height:720 });
  await fits(page, '#studio-preferences');
  await page.click('#preference-wallet');
  await page.waitForSelector('#credit-packs-grid button:disabled');
  await page.click(activity);
  assert.match(await page.textContent('#wallet-history-list'), /starter credits/i);
  assert.ok(await page.isHidden('#ad-reward-credit-box'));
  await fits(page, '#credits-modal .cv-card');

  stage = 'recovery reveal, restore and clearing on collapse';
  await page.click(recovery);
  await submit(page, '/api/billing/reveal-recovery', '#wallet-recovery-reveal-btn');
  await page.waitForSelector('#wallet-recovery-input');
  await page.evaluate(() => {
    const input = document.querySelector('#wallet-recovery-input');
    if (!input.value || localStorage.getItem('viracut_recovery_code')) throw Error('Recovery state');
    document.querySelector('#restore-code-input').value = input.value;
  });
  await submit(page, '/api/billing/restore', 'button[onclick="restoreWalletCredits()"]');
  await page.waitForFunction(() => !document.querySelector('#restore-code-input').value);
  await checkBalance(page, starter);
  stage = 'guest backup refused in an account (mocked restore)';
  await page.route(origin + '/api/billing/restore', route =>
    route.fulfill({ json:{ success:true, walletId:'vc_synthetic', credits:0 } }), { times:1 });
  await page.fill('#restore-code-input', 'mock-guest-wallet');
  const [notice] = await Promise.all([
    page.waitForEvent('dialog'), page.click('button[onclick="restoreWalletCredits()"]')
  ]);
  assert.ok(notice.message().includes('Sign out'));
  await checkBalance(page, starter);
  await page.click(recovery);
  await checkCleared(page);

  stage = 'ad preference and disclosure reset';
  await page.click(preferences);
  await submit(page, '/api/account/adult-ads-attestation', adBox);
  await page.waitForFunction(() => currentUser.adultAdsAttested === true);
  assert.ok(await page.evaluate(() => !canLoadClipvoroAds() && !window.clipvoroServerAdEligible));
  // Exercise only the predicate using simulated billing flags. Do not
  // render a placement, load a script, or change the server configuration.
  stage = 'ad eligibility combinations (mocked browser flags)';
  assert.deepEqual(await page.evaluate(() => {
    const saved = {
      clipvoroAdultAdsEnabled: window.clipvoroAdultAdsEnabled,
      clipvoroServerAdEligible: window.clipvoroServerAdEligible,
      clipvoroAdWalletId: window.clipvoroAdWalletId,
      isPaidUser: window.isPaidUser
    };
    try {
      window.clipvoroAdultAdsEnabled = true;
      const unapproved = canLoadClipvoroAds();
      window.clipvoroServerAdEligible = true;
      const eligible = canLoadClipvoroAds();
      window.isPaidUser = true;
      const paid = canLoadClipvoroAds();
      window.isPaidUser = false;
      window.clipvoroAdWalletId = null;
      return [unapproved, eligible, paid, canLoadClipvoroAds()];
    } finally { Object.assign(window, saved); }
  }), [false, true, false, false]);
  stage = 'disclosure reset and saved ad preferences';
  await page.click(recovery);
  await page.fill('#restore-code-input', 'unsaved');
  await page.keyboard.press('Escape');
  await checkCleared(page);
  await page.click('.cv3-mobile-credits');
  assert.equal(await page.locator('.wallet-disclosure[open]').count(), 0);
  assert.equal(await page.locator('#credits-modal .cv-card').evaluate(el => el.scrollTop), 0);
  await page.keyboard.press('Escape');
  await load(page);
  await page.waitForFunction(() => currentUser?.adultAdsAttested === true);
  await page.click('.cv3-mobile-credits');
  await page.click(preferences);
  assert.ok(await page.isChecked(adBox));
  await submit(page, '/api/account/adult-ads-attestation', adBox);
  await page.waitForFunction(() => currentUser?.adultAdsAttested === false);

  stage = 'late recovery response after close (mocked delay)';
  let unblock;
  const held = new Promise(resolve => { unblock = resolve; });
  const endpoint = origin + '/api/billing/reveal-recovery';
  await page.route(endpoint, async route => {
    await held;
    await route.fulfill({ json:{ recoveryCode:'mock-delayed-response' } });
  }, { times:1 });
  await page.click(recovery);
  // The promise marks completion of all response handlers, even on rejection.
  await Promise.all([page.waitForRequest(endpoint), page.evaluate(() => { window.pendingReveal = revealRecoveryKey(); })]);
  await page.keyboard.press('Escape');
  await checkCleared(page);
  unblock();
  await page.evaluate(() => window.pendingReveal);
  await checkCleared(page);

  stage = 'session logout and sign-in from credits';
  await page.click(settings);
  await submit(page, '/api/auth/logout', '#preference-auth');
  assert.ok(await page.evaluate(() => !currentUser && !window.clipvoroAdWalletId && !canLoadClipvoroAds() &&
    !document.querySelector('#modal-wallet-id').textContent.startsWith('Wallet ')));
  await load(page);
  await page.click('.cv3-mobile-credits');
  await page.click('.wallet-overview button');
  await fits(page, '#auth-modal .cv-card');
  await authenticate(page, creator, false);
  await page.waitForSelector('#modal-wallet-balance');
  await checkBalance(page, starter);
  await page.click('#copy-ref-btn');
  const link = await page.inputValue('#preference-url');
  assert.ok(new URL(link).origin === origin && new URL(link).searchParams.has('ref'));
  await page.keyboard.press('Escape');

  stage = 'self referral ignored';
  const claim = origin + '/api/referral/claim';
  page.on('request', request => { if (request.url() === claim) errors.push('self referral'); });
  await load(page, link);
  await checkBalance(page, starter);
  assert.ok(await page.evaluate(() => !localStorage.getItem('viracut_pending_ref')));

  stage = 'pending invite and account claim';
  const guest = await newPage(browser);
  let claims = 0;
  guest.on('request', request => { if (request.url() === claim) claims++; });
  await load(guest, link);
  assert.ok(await guest.evaluate(() => !location.search && !!localStorage.getItem('viracut_pending_ref')));
  await guest.click('[aria-label="Sign in or sign up"]');
  assert.equal(claims, 0);
  const [claimed] = await Promise.all([guest.waitForResponse(claim), authenticate(guest, friend, true)]);
  assert.ok((await claimed.json()).claimed);
  await guest.waitForFunction(() => !localStorage.getItem('viracut_pending_ref'));
  await checkBalance(guest, starter + 5);
  assert.equal(claims, 1);
  await load(page);
  await checkBalance(page, starter + 5);

  stage = 'older wallet response arrives after fresh balance (mocked stale response)';
  const wallet = url => url.origin === origin && url.pathname === '/api/billing/wallet';
  let release;
  const delayed = new Promise(resolve => { release = resolve; });
  await page.route(wallet, async route => {
    const walletId = new URL(route.request().url()).searchParams.get('id');
    await delayed;
    await route.fulfill({ json:{ walletId, credits:starter } });
  }, { times:1 });
  await Promise.all([
    page.waitForRequest(request => wallet(new URL(request.url()))),
    page.evaluate(() => { window.olderRefresh = refreshBilling(); })
  ]);
  await page.evaluate(() => refreshBilling());
  release();
  await page.evaluate(() => window.olderRefresh);
  await checkBalance(page, starter + 5);

  stage = 'transient claim failure (mocked), retry on refresh and duplicate protection';
  await guest.route(claim, route => route.fulfill({ status:503, json:{ error:'Offline' } }), { times:1 });
  const [failed] = await Promise.all([guest.waitForResponse(claim), load(guest, link)]);
  assert.equal(failed.status(), 503);
  assert.ok(await guest.evaluate(() => !!localStorage.getItem('viracut_pending_ref')));
  const [duplicate] = await Promise.all([guest.waitForResponse(claim), load(guest)]);
  assert.equal((await duplicate.json()).claimed, false);
  await guest.waitForFunction(() => !localStorage.getItem('viracut_pending_ref'));
  await checkBalance(guest, starter + 5);
  assert.equal(claims, 3);
  assert.deepEqual(errors, []);
  console.log('PASS local Chrome: settings, auth and sessions, wallet, recovery, ad preferences, two-party referral and deduplication');
  console.log('Simulated alternate ad flags, a guest restore, late recovery and wallet responses, and one referral 503. External requests blocked.');
}

(async () => {
  const browser = await chromium.launch({ channel:'chrome', headless:true });
  try { await audit(browser); }
  finally { await browser.close(); }
})().catch(error => {
  // Playwright call logs may contain form values. Never print those logs.
  const line = error.stack?.match(/qa-v3-account\.cjs:(\d+):/)?.[1];
  console.error('FAIL', stage, error.name, 'at line', line, 'page errors', errors.length);
  process.exitCode = 1;
});
