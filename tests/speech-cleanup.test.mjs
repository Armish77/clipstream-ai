import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCleanupPlan, classifyWord, flattenWords, wordsFromKaraokeCues,
  parseSilenceDetect, validatePlanSafety, mapCleanTime, buildRemovedExpr,
  resolveCleanupConfig, SPEECH_CLEANUP_DEFAULTS,
} from '../server/speech-cleanup.js';

const W = (text, start, end, segmentStart = false) => ({ text, start, end, segmentStart, norm: text.toLowerCase().replace(/[.,!?]/g, '') });
const wordsOf = (spec) => {
  let t = 0; return spec.map(([text, dur = 0.3, gap = 0.1, seg = false]) => { const w = W(text, t, t + dur, seg); t += dur + gap; return w; });
};
const segsOf = (spec) => [{ start: spec[0][1] ?? 0, end: 0, text: '', words: wordsOf(spec).map(w => ({ text: w.text, start: w.start, end: w.end })) }];

test('hesitations are fillers (um/uh/er/hmm-free set + vowel hesitations)', () => {
  for (const tok of ['um', 'uh', 'uhh', 'umm', 'er', 'erm', 'aaa', 'eee']) {
    const ws = wordsOf([['hello', .3, .1, true], [tok], ['world']]);
    assert.equal(classifyWord(ws, 1).filler, true, tok);
  }
});

test('hmm is KEPT (can signal real thinking)', () => {
  const ws = wordsOf([['hmm', .3, .1, true], ['interesting']]);
  assert.equal(classifyWord(ws, 0).filler, false);
});

test('"like" keep-cases: verb, comparative, preposition', () => {
  const cases = [
    [['I', .2, .05, true], ['really', .3, .05], ['like', .3, .05], ['this']],          // verb
    [['looks', .3, .05, true], ['like', .3, .05], ['a', .1, .05], ['pro']],            // comparative
    [['something', .4, .05, true], ['like', .3, .05], ['that']],                       // preposition-ish
    [['would', .3, .05, true], ['like', .3, .05], ['to', .2, .05], ['go']],            // would like to
  ];
  for (const spec of cases) {
    const ws = wordsOf(spec);
    const idx = ws.findIndex(w => w.norm === 'like');
    assert.equal(classifyWord(ws, idx).filler, false, JSON.stringify(spec));
  }
});

test('"like" removed only in clearly-discourse positions', () => {
  const initial = wordsOf([['Like,', .3, .05, true], ['we', .2, .05], ['went']]);
  assert.equal(classifyWord(initial, 0).filler, true);
  const bounded = wordsOf([['so,', .3, .05, true], ['like,', .3, .05], ['totally']]);
  assert.equal(classifyWord(bounded, 1).filler, true);
  const doubled = wordsOf([['like', .3, .05, true], ['like', .3, .05], ['five', .3, .05], ['people']]);
  assert.equal(classifyWord(doubled, 0).rule, 'doubled-token');
});

test('"you know": discourse removed, complement kept', () => {
  const disc = wordsOf([['You', .2, .05, true], ['know', .3, .8], ['basically', .3, .05], ['works']]);
  assert.equal(classifyWord(disc, 0).filler, true);
  const comp = wordsOf([['You', .2, .05, true], ['know', .3, .05], ['that', .3, .05], ['well']]);
  assert.equal(classifyWord(comp, 0).filler, false);
  const plan = buildCleanupPlan({ words: disc, windowEnd: 3 });
  assert.deepEqual(plan.stats.fillersRemoved.map(f => f.text), ['You', 'know']);
});

test('matlab: discourse marker removed, noun use kept', () => {
  const noun1 = wordsOf([['iska', .3, .05, true], ['matlab', .4, .05], ['hai', .3, .05]]);
  assert.equal(classifyWord(noun1, 1).filler, false);
  const noun2 = wordsOf([['matlab', .4, .05, true], ['hai', .3, .05], ['simple']]);
  assert.equal(classifyWord(noun2, 0).filler, false);
  const disc = wordsOf([['Matlab,', .4, .05, true], ['chalo', .3, .05], ['chalte', .3, .05], ['hain']]);
  assert.equal(classifyWord(disc, 0).filler, true);
});

test('woh: pronoun kept, utterance-initial hesitation woh removed', () => {
  const pron = wordsOf([['woh', .3, .05, true], ['ladka', .3, .05], ['gaya']]);
  assert.equal(classifyWord(pron, 0).filler, false);
  const hes = wordsOf([['woh', .3, 0.9, true], ['hum', .3, .05], ['jayenge']]);
  assert.equal(classifyWord(hes, 0).filler, true);
});

test('stance/address words are never classified as filler', () => {
  for (const tok of ['actually', 'basically', 'literally', 'yaar', 'arre', 'toh']) {
    const ws = wordsOf([[tok, .3, .05, true], ['listen']]);
    assert.equal(classifyWord(ws, 0).filler, false, tok);
  }
});

test('pause compression math: long gap compressed to residue, rhythm kept', () => {
  const ws = wordsOf([['hello', .3, 2.0, true], ['world', .3, 0.1]]);
  const plan = buildCleanupPlan({ words: ws, windowEnd: 3.0 });
  assert.equal(plan.stats.silenceCompressed.length, 1);
  const s = plan.stats.silenceCompressed[0];
  assert.equal(s.emotional, false);
  // gap 2.0s, residue 0.35 + 0.03 word pad = 0.38 kept, 1.62 removed
  assert.ok(Math.abs(s.removedSec - 1.62) < 1e-6, s.removedSec);
  assert.ok(Math.abs(plan.cleanedDuration - (3.0 - 1.62)) < 1e-6);
});

test('short gaps (< minSilenceSec) are never touched', () => {
  const ws = wordsOf([['a', .3, 0.5, true], ['b', .3, 0.1]]);
  const plan = buildCleanupPlan({ words: ws, windowEnd: 1.5 });
  assert.equal(plan.stats.silenceCompressed.length, 0);
  assert.equal(plan.removals.length, 0);
});

test('emotional pause: sentence-final long pause keeps the larger residue', () => {
  const ws = wordsOf([['goal!', .4, 3.0, true], ['unbelievable', .5, 0.1]]);
  const plan = buildCleanupPlan({ words: ws, windowEnd: 4.5 });
  const s = plan.stats.silenceCompressed[0];
  assert.equal(s.emotional, true);
  assert.ok(Math.abs(s.residueSec - (SPEECH_CLEANUP_DEFAULTS.emotionalResidueSec + 0.03)) < 1e-6);
});

test('config thresholds are honoured and clamped', () => {
  const cfg = resolveCleanupConfig({ minSilenceSec: 1.5, pauseResidueSec: 9 });
  assert.equal(cfg.minSilenceSec, 1.5);
  assert.equal(cfg.pauseResidueSec, 1.5); // clamped to threshold
  const ws = wordsOf([['a', .3, 1.0, true], ['b', .3, 0.1]]);
  const plan = buildCleanupPlan({ words: ws, windowEnd: 2, config: { minSilenceSec: 1.5 } });
  assert.equal(plan.removals.length, 0); // 1.0s gap now below threshold
});

test('VAD evidence gates compression when supplied', () => {
  const ws = wordsOf([['a', .3, 2.0, true], ['b', .3, 0.1]]);
  const noVadMatch = buildCleanupPlan({ words: ws, windowEnd: 3, vadSilences: [{ start: 10, end: 11 }] });
  assert.equal(noVadMatch.stats.silenceCompressed.length, 0);
  const vadMatch = buildCleanupPlan({ words: ws, windowEnd: 3, vadSilences: [{ start: 0.3, end: 2.3 }] });
  assert.equal(vadMatch.stats.silenceCompressed.length, 1);
});

test('VAD intersection: non-silent audio inside a long gap is never cut (NASA outro case)', () => {
  // Gap 0.3→8.75 contains music at 3.0→5.3 (not flagged silent); only the
  // two genuinely silent sub-intervals may be compressed.
  const ws = wordsOf([['done.', .3, 8.45, true], ['next', .3, 0.1]]);
  const plan = buildCleanupPlan({ words: ws, windowEnd: 9.4, vadSilences: [{ start: 0.3, end: 3.0 }, { start: 5.3, end: 8.75 }] });
  assert.equal(plan.stats.silenceCompressed.length, 2);
  for (const r of plan.removals) assert.ok(r.end <= 3.0 + 1e-9 || r.start >= 5.3 - 1e-9, `removal ${JSON.stringify(r)} spans the music`);
});

test('Devanagari matlab/woh follow the same rules as Roman forms', () => {
  const noun = wordsOf([['इसका', .3, .05, true], ['मतलब', .4, .05], ['है', .3, .05]]);
  assert.equal(classifyWord(noun, 1).filler, false);
  const disc = wordsOf([['मतलब,', .4, .05, true], ['चलो', .3, .05], ['चलते']]);
  // normalize strips the comma for classification; the raw token carries it
  const ws2 = disc.map((w, i) => i === 0 ? { ...w, text: 'मतलब,', norm: 'मतलब' } : w);
  assert.equal(classifyWord(ws2, 0).filler, true);
  const pron = wordsOf([['वह', .3, .05, true], ['लड़का', .3, .05], ['गया']]);
  assert.equal(classifyWord(pron, 0).filler, false);
});

test('mid-word safety: no removal intersects a kept word (fillers + silence)', () => {
  const ws = wordsOf([['um', .25, 0.05, true], ['hello', .4, 2.2], ['beautiful', .5, 0.05], ['world', .4, 0.1]]);
  const plan = buildCleanupPlan({ words: ws, windowEnd: 4.5 });
  assert.deepEqual(validatePlanSafety(plan, ws), []);
  // every silence removal sits strictly inside a word gap
  for (const r of plan.removals.filter(r => r.kind === 'silence')) {
    for (const w of ws) assert.ok(r.end <= w.start + 1e-9 || r.start >= w.end - 1e-9, 'removal overlaps word');
  }
});

test('disabled plan is an identity plan (unchanged behaviour)', () => {
  const ws = wordsOf([['um', .25, 2.0, true], ['hello', .4, 0.1]]);
  const plan = buildCleanupPlan({ words: ws, windowEnd: 3, enabled: false });
  assert.equal(plan.enabled, false);
  assert.deepEqual(plan.removals, []);
  assert.equal(plan.cleanedDuration, plan.originalDuration);
  assert.equal(buildRemovedExpr(plan), '0');
});

test('filler-off / silence-off switches act independently', () => {
  const ws = wordsOf([['um', .25, 2.0, true], ['hello', .4, 0.1]]);
  const noFill = buildCleanupPlan({ words: ws, windowEnd: 3, config: { removeFillers: false } });
  assert.equal(noFill.stats.fillersRemoved.length, 0);
  assert.ok(noFill.stats.silenceCompressed.length >= 1);
  const noSil = buildCleanupPlan({ words: ws, windowEnd: 3, config: { removeSilence: true, removeFillers: true, minSilenceSec: 99 } });
  assert.equal(noSil.stats.silenceCompressed.length, 0);
  assert.equal(noSil.stats.fillersRemoved.length, 1);
});

test('segments input: captions remapped, removed filler words dropped from text', () => {
  const segments = segsOf([['um', .25, 0.05, true], ['hello', .4, 0.1], ['world', .4, 0.1]]);
  segments[0].end = 1.5; segments[0].text = 'um hello world';
  const plan = buildCleanupPlan({ segments, windowEnd: 1.5 });
  assert.equal(plan.captions.length, 1);
  assert.equal(plan.captions[0].text, 'hello world');
  assert.ok(plan.captions[0].start >= 0 && plan.captions[0].end <= plan.cleanedDuration + 1e-6);
});

test('flattenWords synthesizes timings for segment-only transcripts', () => {
  const words = flattenWords([{ start: 0, end: 2, text: 'hello there world' }]);
  assert.equal(words.length, 3);
  assert.ok(words[0].start === 0 && words[2].end <= 2.001);
});

test('karaoke cues reconstruct a word timeline', () => {
  const cues = [
    { start: 0, end: 0.3, text: 'hello', activeIndex: 0, layoutText: 'hello world' },
    { start: 0.3, end: 0.7, text: 'hello world', activeIndex: 1, layoutText: 'hello world' },
  ];
  const ws = wordsFromKaraokeCues(cues);
  assert.deepEqual(ws.map(w => w.text), ['hello', 'world']);
});

test('parseSilenceDetect parses ffmpeg stderr incl. unterminated tail', () => {
  const stderr = '[silencedetect] silence_start: 1.5\n[silencedetect] silence_end: 4.0 | silence_duration: 2.5\n[silencedetect] silence_start: 9.0\n';
  assert.deepEqual(parseSilenceDetect(stderr, 10), [{ start: 1.5, end: 4 }, { start: 9, end: 10 }]);
});

test('mapCleanTime is monotonic and lands inside keeps', () => {
  const ws = wordsOf([['a', .3, 2.0, true], ['b', .3, 0.1]]);
  const plan = buildCleanupPlan({ words: ws, windowEnd: 3 });
  let last = -1;
  for (let t = 0; t <= 3; t += 0.1) { const m = mapCleanTime(plan, t); assert.ok(m >= last - 1e-9); last = m; }
  assert.ok(Math.abs(mapCleanTime(plan, 3) - plan.cleanedDuration) < 0.05);
});

test('leading/trailing silence compressed with edge residue', () => {
  const ws = wordsOf([['hello', .4, 0.1, true]]);
  const plan = buildCleanupPlan({ words: [{ ...ws[0], start: 2.5, end: 2.9 }], windowStart: 0, windowEnd: 5 });
  const kinds = plan.stats.silenceCompressed.map(s => s.removedSec);
  assert.equal(kinds.length, 2); // leading 2.5s and trailing 2.1s
});
