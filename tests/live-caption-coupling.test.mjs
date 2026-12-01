// Defect 11 regression: live caption position is a function of the SELECTED
// frame layout + the user's caption-position choice, honoured end-to-end.
// Pins: full-frame + top => top in the export plan; full-frame never yields
// the split seam height (y=812); split + middle => seam height.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import { resolveLiveCaptionPlacement, liveCaptionOptionsForLayout } from '../server/live.js';
import { buildLegacyCaptionAss, buildPeakCutAss } from '../server/captions.js';

const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const live = fs.readFileSync(new URL('../server/live.js', import.meta.url), 'utf8');

const cue = [{ start: 0, end: 2, text: 'hello world', activeIndex: -1 }];
function assYs(ass) {
  return [...ass.matchAll(/\\pos\(\d+,(\d+)\)/g)].map(m => Number(m[1]));
}

test('placement resolution: full-frame honours top, never yields middle', () => {
  assert.equal(resolveLiveCaptionPlacement({ frameLayout: 'stream_only', captionLayout: 'top' }), 'top');
  assert.equal(resolveLiveCaptionPlacement({ frameLayout: 'stream_only', captionLayout: 'middle' }), 'bottom');
  assert.equal(resolveLiveCaptionPlacement({ frameLayout: 'stream_only', captionLayout: 'bottom' }), 'bottom');
  assert.equal(resolveLiveCaptionPlacement({ frameLayout: 'stream_only', captionLayout: 'lower-third' }), 'lower-third');
  assert.equal(resolveLiveCaptionPlacement({ frameLayout: 'face_only', captionLayout: 'middle' }), 'bottom');
  assert.equal(resolveLiveCaptionPlacement({ frameLayout: 'face_only', captionLayout: 'top' }), 'top');
});

test('placement resolution: split keeps its seam-aware middle', () => {
  assert.equal(resolveLiveCaptionPlacement({ frameLayout: 'split', captionLayout: 'middle' }), 'middle');
  assert.equal(resolveLiveCaptionPlacement({ frameLayout: 'split', captionLayout: 'bottom' }), 'bottom');
  assert.equal(resolveLiveCaptionPlacement({ frameLayout: 'split', captionLayout: 'top' }), 'top');
  // A split framing the director actually produced also unlocks the seam.
  assert.equal(resolveLiveCaptionPlacement({ frameLayout: 'stream_only', captionLayout: 'middle', isSplit: true }), 'middle');
  assert.equal(resolveLiveCaptionPlacement({ frameLayout: 'stream_only', captionLayout: 'middle', isSplit: false }), 'bottom');
});

test('option sets: middle is offered only for split', () => {
  assert.ok(!liveCaptionOptionsForLayout('stream_only').includes('middle'));
  assert.ok(!liveCaptionOptionsForLayout('face_only').includes('middle'));
  assert.deepEqual(liveCaptionOptionsForLayout('stream_only'), ['bottom', 'lower-third', 'top']);
  assert.ok(liveCaptionOptionsForLayout('split').includes('middle'));
});

test('export ASS: full-frame + top burns at top, full-frame never at the seam', () => {
  const topAss = buildLegacyCaptionAss(cue, false, 'hormozi', '', '&H00FFFFFF&', resolveLiveCaptionPlacement({ frameLayout: 'stream_only', captionLayout: 'top' }));
  assert.ok(assYs(topAss).length > 0 && assYs(topAss).every(y => y === 260), `top ys: ${assYs(topAss)}`);
  const midOnFull = buildLegacyCaptionAss(cue, false, 'hormozi', '', '&H00FFFFFF&', resolveLiveCaptionPlacement({ frameLayout: 'stream_only', captionLayout: 'middle' }));
  assert.ok(!assYs(midOnFull).includes(812), 'full-frame must never use the seam height');
  assert.ok(assYs(midOnFull).every(y => y === 1560));
});

test('export ASS: split + middle burns at the seam height', () => {
  const seam = buildLegacyCaptionAss(cue, false, 'hormozi', '', '&H00FFFFFF&', resolveLiveCaptionPlacement({ frameLayout: 'split', captionLayout: 'middle' }));
  assert.ok(assYs(seam).length > 0 && assYs(seam).every(y => y === 812), `seam ys: ${assYs(seam)}`);
  const peakTop = buildPeakCutAss(cue, false, 'hormozi', '', '&H00FFFFFF&', 'top');
  assert.ok(assYs(peakTop).length > 0 && assYs(peakTop).every(y => y === 280), `peakcut top ys: ${assYs(peakTop)}`);
});

test('live.js export path routes through the resolver; session default is layout-aware', () => {
  assert.ok(live.includes('resolveLiveCaptionPlacement({ frameLayout: requestedFrameLayout, captionLayout: s.captionLayout, isSplit: framing.isSplit })'), 'export uses resolver');
  assert.ok(!live.includes("s.captionLayout === 'middle' || requestedFrameLayout === 'split'"), 'old OR-condition is gone');
  assert.ok(live.includes("opts.frameLayout === 'split' ? 'middle' : 'bottom'"), 'session default follows layout');
});

test('UI coupling: caption options rebuild when the frame layout changes', () => {
  assert.ok(html.includes('id="live-frame-layout" onchange="syncLiveCaptionOptions()"'), 'frame select is wired');
  assert.ok(html.includes('function syncLiveCaptionOptions()'), 'coupling function exists');
  assert.ok(html.includes('<option value="bottom" selected>Bottom'), 'full-frame default caption = bottom');
  assert.ok(!html.includes('<option value="middle" selected>'), 'middle is never the shipped default');
  assert.ok(html.includes("captionLayout: document.getElementById('live-caption-layout')?.value || 'bottom'"), 'start payload fallback is bottom');
});
