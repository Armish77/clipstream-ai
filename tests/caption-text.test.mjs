// Caption text pipeline regressions (hosted-path Hinglish accuracy):
//  - Latin-script transcripts (Groq) must get loanword repair (JIM -> GYM)
//  - bracket AND parenthesis annotations must be stripped
//  - repeated ASR segments must not render as duplicated caption lines
process.env.VIRACUT_NO_LISTEN = '1';
process.env.ENABLE_SCHEDULER = '0';

import { test } from 'node:test';
import assert from 'node:assert/strict';

const { cleanCaptionText, convertSubtitle, makeKaraokeCues } = await import('../server/index.js');

test('cleanCaptionText strips brackets and parentheses annotations', () => {
  assert.equal(cleanCaptionText('[music] hello (applause) world [हंसी]'), 'hello world');
  assert.equal(cleanCaptionText('(हंसी) kya haal hai'), 'kya haal hai');
});

test('Latin Hinglish phrase gets loanword repair (hosted path)', async () => {
  assert.equal(await convertSubtitle('jim ja raha hai', 'hinglish'), 'GYM JA RAHA HAI');
  const fixed = await convertSubtitle('bhaee kal teem ka match hai', 'hinglish');
  assert.ok(fixed.includes('BHAI'), fixed);
  assert.ok(fixed.includes('TEAM'), fixed);
});

test('makeKaraokeCues repairs Latin words from ASR', async () => {
  const cues = [{
    start: 0, end: 2, text: 'jim ja raha hai',
    words: [
      { text: 'jim', start: 0, end: 0.5 },
      { text: 'ja', start: 0.5, end: 1 },
      { text: 'raha', start: 1, end: 1.5 },
      { text: 'hai', start: 1.5, end: 2 },
    ],
  }];
  const out = await makeKaraokeCues(cues, 0, 2, 'hinglish');
  assert.ok(out.length > 0);
  const all = out.map(e => e.text).join(' ');
  assert.ok(all.includes('GYM'), all);
  assert.ok(!/\bJIM\b/.test(all), all);
});

test('makeKaraokeCues drops duplicated ASR segments', async () => {
  const seg = (s) => ({
    start: s, end: s + 2, text: 'kya baat hai',
    words: [
      { text: 'kya', start: s, end: s + 0.6 },
      { text: 'baat', start: s + 0.7, end: s + 1.3 },
      { text: 'hai', start: s + 1.4, end: s + 2 },
    ],
  });
  const out = await makeKaraokeCues([seg(0), seg(2.2)], 0, 4.2, 'hinglish');
  assert.ok(out.length > 0);
  assert.ok(out.every(e => e.start < 2.1), JSON.stringify(out));
});

test('makeKaraokeCues drops multi-word annotation fragments', async () => {
  const cues = [{
    start: 0, end: 3, text: '[music playing] (applause) kya scene hai',
    words: [
      { text: '[music', start: 0, end: 0.4 },
      { text: 'playing]', start: 0.4, end: 0.8 },
      { text: '(applause)', start: 0.8, end: 1.2 },
      { text: 'kya', start: 1.2, end: 1.8 },
      { text: 'scene', start: 1.8, end: 2.4 },
      { text: 'hai', start: 2.4, end: 3 },
    ],
  }];
  const out = await makeKaraokeCues(cues, 0, 3, 'hinglish');
  const all = out.map(e => e.text).join(' ');
  assert.ok(!/music|playing|applause/i.test(all), all);
  assert.ok(/scene/.test(all), all);
});
