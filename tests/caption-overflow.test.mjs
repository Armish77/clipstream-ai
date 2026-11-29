// Caption overflow regressions (Final Mission 4, item 4), legacy/live
// renderer (buildLegacyCaptionAss):
//  - a phrase cue (no word timings — the segment-level Groq shape) must
//    NOT be emitted as one giant token: an 80-char phrase used to render
//    ~1,490px wide on a 1,080px frame even at the minimum font size
//  - a single merged token >24 chars must be chunked to <=16-char pieces
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildLegacyCaptionAss } from '../server/captions.js';

function dialogueTexts(ass) {
  return ass.split('\n')
    .filter(l => l.startsWith('Dialogue:'))
    .map(l => l.replace(/\{[^}]*\}/g, '').split(',,').pop().trim());
}

test('phrase cue is split into fittable words, never one giant token', () => {
  const phrase = 'aaj hum gym mein bahut hi zyada intense workout karne wale hain sab log ready ho jao';
  assert.ok(phrase.length >= 80);
  const ass = buildLegacyCaptionAss([{ start: 0, end: 8, text: phrase, activeIndex: -1 }], false, 'hormozi');
  const texts = dialogueTexts(ass);
  assert.ok(texts.length > 1, 'phrase should render as multiple caption events');
  for (const t of texts) {
    for (const token of t.split(/\s+/).filter(Boolean)) {
      assert.ok(token.length <= 24, `token too long: "${token}" (${token.length} chars)`);
    }
  }
});

test('a single over-long token is chunked', () => {
  const blob = 'x'.repeat(50);
  const ass = buildLegacyCaptionAss([{ start: 0, end: 4, text: blob, activeIndex: -1 }], false, 'hormozi');
  const texts = dialogueTexts(ass);
  assert.ok(texts.length >= 3, 'blob should be chunked into several events');
  for (const t of texts) {
    for (const token of t.split(/\s+/).filter(Boolean)) {
      assert.ok(token.length <= 16, `chunk too long: ${token.length} chars`);
    }
  }
});

test('ordinary short phrase still renders', () => {
  const ass = buildLegacyCaptionAss([{ start: 0, end: 2, text: 'hello world', activeIndex: -1 }], false, 'hormozi');
  const texts = dialogueTexts(ass);
  assert.ok(texts.join(' ').toLowerCase().includes('hello'), 'content preserved');
});
