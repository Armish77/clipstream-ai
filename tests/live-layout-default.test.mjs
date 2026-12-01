// P2 (MM-506, owner-approved flip): natural full-frame is the Live Studio
// default layout — form preselect, client fallback and server session
// defaults all agree — while split layouts remain available as an option.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';

const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const live = fs.readFileSync(new URL('../server/live.js', import.meta.url), 'utf8');
const index = fs.readFileSync(new URL('../server/index.js', import.meta.url), 'utf8');

test('live form preselects natural full-frame; split remains an option', () => {
  assert.ok(html.includes('<option value="stream_only" selected>Natural Full-Frame'), 'full-frame preselected');
  assert.ok(html.includes('<option value="split">Speed 40/60'), 'split still offered, not selected');
  assert.ok(!html.includes('<option value="split" selected>'), 'split is not preselected anywhere');
  assert.ok(html.includes('<option value="face_only">Only Facecam'), 'facecam option remains');
});

test('client and server fallbacks default to full-frame, never split', () => {
  assert.ok(html.includes("frameLayout: document.getElementById('live-frame-layout')?.value || 'stream_only'"), 'client fallback');
  assert.ok(live.includes("const requestedFrameLayout = s.frameLayout || 'stream_only';"), 'clip-build fallback');
  assert.ok(live.includes("frameLayout: String(opts.frameLayout || 'stream_only')"), 'session default');
  assert.ok(!live.includes("|| 'split'"), 'no split fallback left in live.js');
});

test("stream_only is a real server framing path (natural full-frame crop)", () => {
  assert.ok(index.includes("framingStyle === 'center' || framingStyle === 'stream_only'"), 'buildVerticalFilter handles stream_only');
  assert.ok(index.includes("framingStyle === 'speed' || framingStyle === 'split' || framingStyle === 'stacked'"), 'split path still exists for explicit choices');
});
