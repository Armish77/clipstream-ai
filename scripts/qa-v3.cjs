// Optional headless QA. Run against the isolated preview on 4328 with
// Playwright available locally. No accounts, uploads or real renders required.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const output = process.argv[2];
const origin = 'http://127.0.0.1:4328/';

async function exercise(browser) {
  const page = await browser.newPage({ serviceWorkers: 'block' });
  page.setDefaultTimeout(8000);
  const errors = [];
  const hiddenMedia = [];
  page.on('request', r => {
    if (r.url().endsWith('/sample-clip.mp4')) hiddenMedia.push('legacy sample');
  });
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    const target = route.request().url();
    return [origin, 'https://fonts.gstatic.com/', 'https://fonts.googleapis.com/']
      .some(prefix => target.startsWith(prefix)) ? route.continue() : route.abort();
  });
  const view = width => page.setViewportSize({ width, height: width > 750 ? 940 : 844 });
  const click = selector => page.locator(selector).first().click();
  const escape = () => page.keyboard.press('Escape');
  const check = async name => {
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(300);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    assert.ok(overflow <= 0, name + ' overflows by ' + overflow);
    if (output) await page.screenshot({path: path.join(output, name + '.png')});
  };

  await view(1440);
  await page.goto(origin, {waitUntil:'domcontentloaded'});
  await page.waitForSelector('.look[aria-pressed="true"]');
  await check('home-dark');
  assert.deepEqual(hiddenMedia, []);
  await click('#cv2-sidebar-toggle');
  assert.equal(await page.getAttribute('html', 'data-sidebar'), 'collapsed');
  await click('#cv2-sidebar-toggle');
  await click('.cv3-themebtn');
  await page.mouse.move(0,0);
  assert.equal(await page.getAttribute('html', 'data-theme'), 'light');
  await check('home-light');
  await view(390);
  await check('mobile-light');
  await click('button[aria-label="Toggle theme"]');
  await check('mobile-dark');
  for (const width of [320, 768, 1024]) {
    await view(width);
    await check('home-' + width);
  }
  await view(1440);
  await click('#styles-all');
  await click('.look[data-style="neon"]');
  assert.equal(await page.inputValue('#vod-quick-style'), 'neon');
  await click('.look[data-style="hormozi"]');
  await click('#styles-all');
  await page.fill('#vod-url', 'not-a-video-link');
  await page.press('#vod-url', 'Enter');
  await page.waitForSelector('#vod-input-error');
  await page.fill('#vod-url', '');
  assert.equal(await page.evaluate(() => clipExcerpt({
    timedCaptions: ['THE', 'THE CLOCK', 'THE CLOCK HAS', 'THE CLOCK HAS STARTED.', 'WHAT', 'WHAT NOW?']
      .map(text => ({text}))
  })), 'THE CLOCK HAS STARTED. WHAT NOW?');
  await click('.import-options [data-sample]');
  await page.waitForSelector('#clip-card-1');
  await page.waitForFunction(() => {
    const v = document.querySelector('#home-stage-video');
    return !v.seeking && v.readyState >= 2 && v.currentTime > 0;
  });
  await check('results');
  await click('#mutebtn-0');
  assert.equal(await page.locator('#vid-0').evaluate(v => v.muted), false);
  await click('#mutebtn-0');
  assert.equal(await page.locator('#vid-0').evaluate(v => v.muted), true);
  await click('#playbtn-0');
  await page.waitForFunction(() => !document.getElementById('vid-0').paused);
  await click('#playbtn-0');
  await page.waitForFunction(() => document.getElementById('vid-0').paused);
  // These normally hidden sample controls use the same nodes as real project
  // controls. Simulate a prior selection to exercise persistence across save.
  await page.evaluate(() => {
    document.querySelector('#ratio-0').value = '1:1';
    pickSticker(0, '🔥');
  });
  await click('#clip-card-1 button[onclick^="openClipEditor"]');
  await page.waitForFunction(() => document.querySelector('.cut-media video').readyState >= 2);
  await page.locator('#cut-seek').evaluate(input => {
    input.value = '3.6';
    input.dispatchEvent(new Event('input'));
  });
  await page.waitForSelector('#ce-captions .is-playing');
  await check('editor');
  await view(390);
  await check('editor-mobile');
  await view(1440);
  const cue = page.locator('[data-cue-text]').first();
  const old = await cue.inputValue();
  await cue.focus();
  await cue.fill('Caption test');
  await page.keyboard.press('Tab');
  await click('#ce-undo');
  assert.equal(await cue.inputValue(), old);
  await click('#ce-redo');
  assert.equal(await cue.inputValue(), 'Caption test');
  await click('#cut-export');
  await page.waitForSelector('#sample-export');
  assert.equal(await page.locator('#ce-captions .ce-cue').count(),0);
  await check('subtitles');
  const download = page.waitForEvent('download');
  await click('#download-cues');
  assert.ok(fs.readFileSync(await (await download).path(), 'utf8').includes('Caption test'));
  await escape();
  await page.waitForSelector('#sample-export', {state:'hidden'});
  assert.equal(await page.inputValue('#ratio-0'), '1:1');
  assert.equal(await page.evaluate(() => clipExtras[0].sticker), '🔥');
  await view(390);
  await click('#clip-card-1 .cv-result-view');
  await page.waitForSelector('#home-preview-col.is-sheet');
  await click('#home-ctx-edit');
  await click('.cut-save');
  await page.waitForFunction(() => document.querySelector('#home-preview-col.is-sheet.cv-selected') &&
    document.querySelector('#home-stage-video').currentTime > 15);
  await escape();
  await view(1440);
  await click('#home-ctx-open');
  await page.waitForSelector('#my-vod-clips article');
  await click('#nav-vod');
  await page.waitForSelector('#vod-url');
  await click('#home-recent-list [data-clip-idx]');
  await page.waitForSelector('#clip-card-0');
  await click('[aria-label="Workspace home"]');
  await page.waitForSelector('#vod-url');
  await view(390);
  await click('#home-recent-list [data-clip-idx]');
  await page.waitForSelector('#home-preview-col.is-sheet');
  await escape();
  await click('#cv-bottomnav [data-tab="vod"]');
  await page.waitForSelector('#vod-url');
  await view(1440);
  for (const name of ['podcast','studio','clips','live']) {
    await click('#nav-' + name);
    if (name === 'clips') {
      // Returning from the library keeps the last tab. Reopen Discover
      // explicitly before checking the campaign feed.
      await click('#tab-btn-campaigns');
      await page.waitForSelector('#campaigns-grid :is(.vc-campaign-card,.vc-empty)', {timeout:22000});
    }
    await check(name);
    await view(390);
    await check(name + '-mobile');
    await view(1440);
    if (name === 'clips') {
      await click('#tab-btn-exports');
      await page.waitForSelector('#my-vod-clips article');
      await check('library');
      await click('#tab-btn-saved');
      await page.waitForSelector('#campaigns-grid .vc-empty');
      await check('empty');
    }
  }
  await click('#nav-vod');
  await click('[aria-label="Account settings"]');
  await check('settings');
  await escape();
  await click('[aria-label="Invite friends"]');
  await check('invite');
  await escape();
  await click('#credits-pill-btn');
  await page.waitForSelector('#credit-packs-grid button:disabled');
  await check('pricing');
  await escape();
  for (const item of ['pricing','terms','privacy','refund','contact']) {
    await click(`[onclick="openPolicyModal('${item}')"]`);
    await page.waitForSelector('#policy-modal');
    await escape();
    await page.waitForSelector('#policy-modal',{state:'hidden'});
  }
  assert.deepEqual(errors, []);
}

(async () => {
  if (output) fs.mkdirSync(output, {recursive:true});
  const browser = await chromium.launch({ channel:'chrome', headless:true });
  try {
    await exercise(browser);
    console.log('PASS: V3 workspace, editing, SRT download, navigation, themes and viewport checks');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
