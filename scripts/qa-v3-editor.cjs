// Optional local QA against the isolated V3 preview on port 4328.
// Uses the bundled sample video and synthetic cue metadata, never an upload or render.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const origin = 'http://127.0.0.1:4328/';
const output = process.argv[2];

async function exercise(browser) {
  const { captionPresentation } = await import('../server/captions.js');
  const page = await browser.newPage({ serviceWorkers:'block', viewport:{width:1440, height:920} });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('dialog', async dialog => { errors.push(dialog.type()); await dialog.dismiss(); });
  await page.route('**/*', route => {
    const url = route.request().url();
    if (!url.startsWith(origin)) return route.abort();
    if (/\/api\/(export|upload)/.test(url)) {
      errors.push('Unexpected media request');
      return route.abort();
    }
    return route.continue();
  });
  const click = selector => page.locator(selector).first().click();
  const settings = () => click('[aria-controls=cut-trim]');
  const captions = () => click('[aria-controls=cut-lines]');
  const video = page.locator('.cut-media video');
  const text = page.locator('#ce-captions [data-cue-text]');
  const starts = page.locator('#ce-captions [data-cue-start]');
  const ends = page.locator('#ce-captions [data-cue-end]');
  const seek = value => page.locator('#cut-seek').evaluate((input, time) => {
    input.value = String(time);
    input.dispatchEvent(new Event('input', {bubbles:true}));
  }, value);
  async function open() {
    await click('#clip-card-1 button[onclick^="openClipEditor"]');
    await page.waitForFunction(() => document.querySelector('.cut-media video').readyState >= 2);
  }
  async function checkPresentation(cue, style, ratio) {
    const expected = captionPresentation(cue, style);
    const actual = await page.locator('.cut-media').evaluate(media => {
      const frame = media.getBoundingClientRect();
      const words = [...media.querySelectorAll('.caption-word')];
      const p = media.querySelector('.caption-presentation');
      const rect = p.getBoundingClientRect();
      const css = getComputedStyle(p);
      return {
        ratio:frame.width / frame.height,
        words:words.map(word => word.textContent),
        active:words.findIndex(word => word.classList.contains('active')),
        visible:words.filter(word => getComputedStyle(word).visibility === 'visible').length,
        highlight:css.getPropertyValue('--caption-highlight').trim(),
        font:css.fontFamily, size:1920 * parseFloat(css.fontSize) / frame.height,
        y:1920 * (rect.top + rect.height / 2 - frame.top) / frame.height,
        lines:p.querySelectorAll('br').length + 1,
        fits:rect.left >= frame.left - 1 && rect.right <= frame.right + 1,
      };
    });
    assert.ok(Math.abs(actual.ratio - ratio) < .002, JSON.stringify(actual));
    assert.ok(Math.abs(actual.size - expected.size) < .1, JSON.stringify(actual));
    assert.ok(Math.abs(actual.y - expected.y) < 2, JSON.stringify(actual));
    assert.deepEqual(actual.words, expected.words);
    assert.equal(actual.active, expected.active);
    assert.equal(actual.visible, expected.visible);
    assert.equal(actual.highlight, expected.highlight);
    assert.ok(actual.font.includes(expected.font));
    assert.equal(actual.lines, expected.split < expected.words.length ? 2 : 1);
    assert.ok(actual.fits, JSON.stringify(actual));
  }
  await page.goto(origin, { waitUntil:'domcontentloaded' });
  await click('.import-options [data-sample]');
  await page.waitForSelector('#clip-card-1');
  const cue = {start:.02, end:.58, text:'Who is', layoutText:'Who is the person', activeIndex:1};
  await page.evaluate(c => {
    generatedClips[1].timedCaptions[0] = c;
    generatedClips[1].captionStyle = 'hormozi';
    generatedClips[1].previewPath = [{t:0, percent:32}, {t:2, percent:64}];
  }, cue);
  await open();
  await seek(.24);
  await page.evaluate(() => document.fonts.ready);
  await checkPresentation(cue, 'hormozi', 9/16);
  assert.equal(await video.evaluate(el => el.currentTime), 15.34);
  await page.selectOption('#ce-style', 'premium');
  await checkPresentation(cue, 'premium', 9/16);
  await page.selectOption('#ce-style', 'none');
  assert.equal(await page.locator('.cut-media .caption-word').count(), 0);
  await click('#ce-undo');
  assert.equal(await page.inputValue('#ce-style'), 'premium');
  await click('#ce-undo');
  assert.equal(await page.inputValue('#ce-style'), 'hormozi');
  const styles = await page.locator('#vod-quick-style').evaluate(el => [...el.options].map(item => item.value));
  for (const name of styles.filter(name => name !== 'none')) {
    await page.selectOption('#ce-style', name);
    await checkPresentation(cue, name, 9/16);
  }
  await page.selectOption('#ce-style', 'hormozi');
  const edited = {text:'Test <line> here', layoutText:'Test <line> here', activeIndex:-1};
  const firstBlock = await page.locator('.cut-track span').first().elementHandle();
  await text.first().fill(edited.text);
  assert.ok(await firstBlock.evaluate(block => block.isConnected && block.title === 'Test <line> here'));
  await checkPresentation(edited, 'hormozi', 9/16);
  await page.keyboard.press('Control+z');
  await checkPresentation(cue, 'hormozi', 9/16);
  await page.keyboard.press('Control+Shift+z');
  await checkPresentation(edited, 'hormozi', 9/16);
  await click('#ce-undo');
  await settings();
  assert.equal(await page.locator('#ce-title').evaluate(input => input.labels[0].textContent.trim()), 'Clip title');
  await page.selectOption('#ce-quality', 'low');
  for (const [width,height] of [[1440,920],[390,844],[320,568],[568,320]]) {
    await page.setViewportSize({width,height});
    for (const [ratio, size] of [['9:16','720 × 1280'],['1:1','720 × 720'],['16:9','1280 × 720']]) {
      await page.selectOption('#ce-ratio', ratio);
      const [w,h] = ratio.split(':').map(Number);
      await checkPresentation(cue, 'hormozi', w/h);
      assert.ok((await page.textContent('#cut-resolution')).includes(size));
      if (output) await page.screenshot({path:path.join(output, 'editor-' + width + '-' + w + '.png')});
    }
    for (const id of ['ce-start','ce-end','ce-title','ce-ratio','ce-quality','ce-speech-cleanup']) {
      const field = page.locator('#' + id);
      await field.scrollIntoViewIfNeeded();
      await field.click({trial:true});
    }
    assert.deepEqual(await page.evaluate(() =>
      [...document.querySelectorAll('.cut-editor,.cut-top,.cut-workspace,.cut-panel,.cut-left,#cut-trim')]
        .filter(node => node.scrollWidth > node.clientWidth + 1).map(node => node.className || node.id)
    ), [], 'Horizontal overflow at width ' + width);
  }
  await page.setViewportSize({width:1280,height:850});
  await page.check('#ce-speech-cleanup');
  assert.match(await page.textContent('.cut-source-note'), /audio cuts/);
  await page.fill('#ce-title', 'Sample edit');
  await captions();
  await click('.cut-labels button');
  assert.equal(await starts.last().inputValue(), '21.78');
  assert.equal(await ends.last().inputValue(), '21.9');
  await text.last().fill('One more line');
  await page.locator('#ce-captions [title="Delete this line"]').last().click();
  await click('#ce-undo');
  assert.equal(await text.last().inputValue(), 'One more line');
  await click('#ce-redo');
  assert.equal(await text.count(), 23);
  await ends.first().fill('');
  await click('.cut-save');
  assert.equal(await ends.first().evaluate(field => document.activeElement === field), true);
  await click('#ce-undo');
  await page.selectOption('#cut-rate','1.5');
  await page.locator('.ce-seek').nth(5).click();
  await page.waitForFunction(() => !document.querySelector('.cut-media video').paused);
  await click('#cut-play');
  assert.equal(await video.evaluate(el => el.playbackRate), 1.5);
  await seek(3.24);
  assert.equal(await page.locator('.ce-cue.is-playing').getAttribute('data-orig-idx'), '5');
  await click('#cut-forward');
  assert.equal(await page.inputValue('#cut-seek'), '8.24');
  await click('#cut-back');
  assert.equal(await page.inputValue('#cut-seek'), '3.24');
  await settings();
  await page.fill('#ce-start','16.15');
  await page.keyboard.press('Control+z');
  assert.equal(await starts.nth(2).inputValue(), '0.94');
  await page.keyboard.press('Control+y');
  assert.equal(await starts.nth(2).inputValue(), '-0.11');
  await page.fill('#ce-end','35.16');
  await captions();
  await text.nth(2).fill(edited.text);
  await click('.cut-save');
  await page.waitForSelector('#clip-editor-modal', {state:'hidden'});
  const clip = await page.evaluate(() => generatedClips[1]);
  assert.equal(clip.startTime,16.15);
  assert.equal(clip.duration,19.01);
  assert.equal(clip.previewPath[1].t,.95);
  assert.equal(clip.timedCaptions[0].start,0);
  assert.equal(clip.timedCaptions[0].end,.57);
  assert.equal(clip.timedCaptions[0].text,edited.text);
  assert.equal(clip.timedCaptions[0].layoutText,edited.text);
  assert.equal(clip.timedCaptions[0].activeIndex,-1);
  await open();
  assert.equal(await page.inputValue('#ce-title'),'Sample edit');
  assert.equal(await page.inputValue('#ce-ratio'),'16:9');
  assert.equal(await page.inputValue('#ce-quality'),'low');
  assert.ok(await page.isChecked('#ce-speech-cleanup'));
  await page.keyboard.press('Escape');
  assert.equal(await video.getAttribute('src'),null);
  // Simulate a bounded clip URL using the same local fixture. The editor
  // should switch from relative to source time when extending the trim.
  await page.evaluate(() => { generatedClips[1].previewUrl = '/v3/interview.mp4?bounded=1'; });
  await open();
  await seek(.3);
  assert.ok(Math.abs(await video.evaluate(el => el.currentTime) - .3) < .001);
  await settings();
  await page.fill('#ce-start','15.5');
  await page.press('#ce-start','Tab');
  await page.waitForFunction(() => {
    const media = document.querySelector('.cut-media video');
    return media.readyState >= 2 && media.src.endsWith('/v3/interview.mp4') && media.currentTime === 15.5;
  });
  assert.equal(await starts.first().inputValue(), '0.65');
  await page.fill('#ce-end', '70');
  await click('.cut-save');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'ce-end');
  await page.keyboard.press('Escape');
  await page.evaluate(() => { generatedClips[1].template = 'gameplay'; });
  await open();
  await settings();
  assert.equal(await page.inputValue('#ce-ratio'), '9:16');
  assert.equal(await page.isDisabled('#ce-ratio'), true);
  assert.equal(await page.isDisabled('#ce-speech-cleanup'), true);
  assert.match(await page.textContent('.cut-source-note'), /split layout/);
  await page.keyboard.press('Escape');
  assert.deepEqual(errors, []);
}

(async () => {
  if (output) fs.mkdirSync(output, {recursive:true});
  const browser = await chromium.launch({channel:'chrome', headless:true});
  try {
    await exercise(browser);
    console.log('PASS local sample editor and mocked caption metadata, 3 ratios × 4 viewports, seeking, undo, trim and saved settings');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
