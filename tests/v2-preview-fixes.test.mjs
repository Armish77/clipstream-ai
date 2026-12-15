// V2 preview-deployment fixes (2026-12-02), pinned as DOM/contract tests:
//  FIX 1 — Home stage defaults to a real, properly framed sample CLIP
//          (muted loop with burned-in captions, started on selection), not the
//          poorly framed NASA still + mismatched Hinglish overlay line.
//          The caption-style switcher keeps working via the poster-frame
//          demo state, and a "Sample clip" affordance returns to the video.
//  FIX 2 — the Home composer had TWO controls opening the same #vod-file
//          picker (dropzone + controls-bar Upload label). The duplicate
//          label is removed; the chosen file name still shows, in the
//          dropzone subtext (#vod-file-name), fed by the same change handler.
//  FIX 3 — the Live stats "Standby" chip shipped violet (text-purple-400),
//          off-palette for the warm design system; standby now uses the
//          documented warm warning token (Tailwind amber-400, matching the
//          sibling Loudness value and DESIGN-SYSTEM §6 Paused/Limit).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';

const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');

test('FIX1: home stage retains its muted sample and plays it only when requested', () => {
  const m = html.match(/<video id="home-stage-video"[^>]*>/);
  assert.ok(m, 'stage video element exists');
  assert.ok(m[0].includes('src="/sample-clip.mp4"'), 'stage video defaults to the sample clip asset');
  assert.doesNotMatch(m[0], /\bautoplay\b/, 'the hidden V3 stage must not download and play a video at startup');
  assert.match(m[0], /preload="none"/);
  const sample = html.slice(html.indexOf('function cv3ShowSample()'), html.indexOf('function cv3SetStageVideo('));
  assert.match(sample, /vid\.play\(\)/, 'choosing the sample starts playback');
  for (const attr of ['muted', 'loop', 'playsinline']) {
    assert.ok(m[0].includes(attr), `stage video carries ${attr}`);
  }
  assert.ok(!m[0].includes('class="hidden"'), 'sample video is visible by default');
  assert.ok(fs.existsSync(new URL('../public/sample-clip.mp4', import.meta.url)), 'sample clip asset ships in public/');
});

test('FIX1: poster img starts hidden and the caption overlay starts hidden (no double captions)', () => {
  const img = html.match(/<img id="home-stage-img"[^>]*>/);
  assert.ok(img && img[0].includes('hidden'), 'poster img hidden while the sample video plays');
  const cap = html.match(/<div class="cv3-capline" id="home-stage-capline"[^>]*>/);
  assert.ok(cap && /display:\s*none/.test(cap[0]), 'caption overlay hidden while the sample video plays');
});

test('FIX1: style switcher still demos on the poster frame; Sample clip button restores the video', () => {
  assert.ok(html.includes('id="home-stage-sample-btn"'), 'a Sample clip affordance exists');
  assert.ok(html.includes('function cv3ShowSample()'), 'cv3ShowSample restores the sample state');
  assert.ok(html.includes('function cv3StageStyle('), 'style switcher handler still exists');
  // Style demo must swap the video out for the poster + overlay.
  const styleFn = html.slice(html.indexOf('function cv3StageStyle('), html.indexOf('function cv3SetStageVideo('));
  assert.ok(styleFn.includes('home-stage-video'), 'style demo touches the stage video');
  assert.ok(styleFn.includes('home-stage-img'), 'style demo shows the poster frame');
});

test('FIX1: resetting the stage (cv3SetStageVideo with no src) restores the sample, not the bare poster', () => {
  const fn = html.slice(html.indexOf('function cv3SetStageVideo('), html.indexOf('function cv3SelectClip('));
  assert.ok(fn.includes('cv3ShowSample()'), 'empty-src reset delegates to the sample state');
});

test('FIX2: duplicate controls-bar Upload label for #vod-file is gone', () => {
  assert.ok(!html.includes('<label for="vod-file"'), 'no label duplicates the dropzone picker');
  assert.ok(!html.includes('id="vod-file-label"'), 'removed control id is gone');
  assert.ok(html.includes('id="vod-file"'), 'the hidden file input itself survives');
  assert.ok(html.includes('id="vod-dropzone"'), 'the dropzone (primary affordance) survives');
});

test('FIX2: chosen file name feedback lives in the dropzone and is wired to the change handler', () => {
  const dz = html.slice(html.indexOf('id="vod-dropzone"'), html.indexOf('id="vod-url"'));
  assert.ok(dz.includes('id="vod-file-name"'), 'dropzone carries the file-name element');
  assert.ok(html.includes("getElementById('vod-file-name')"), 'change handler writes the chosen name there');
});

test('FIX2: podcast episode upload is a distinct workflow and is untouched', () => {
  assert.ok(html.includes('id="podcast-dropzone"'), 'podcast dropzone survives');
  assert.ok(html.includes('id="podcast-file"'), 'podcast file input survives');
});

test('FIX3: Live Standby chip uses the warm warning token, not violet', () => {
  const m = html.match(/<span id="live-chat-chip"[^>]*>Standby<\/span>/);
  assert.ok(m, 'chip ships Standby');
  assert.ok(!m[0].includes('text-purple-400'), 'no violet on the standby chip');
  assert.ok(m[0].includes('text-amber-400'), 'standby uses the warm amber token (DESIGN-SYSTEM warning)');
});
