import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');

test('About/FAQ section exists exactly once (crawlable SEO content preserved)', () => {
  assert.equal(html.split('id="about-clipvoro"').length - 1, 1);
  assert.match(html, /Frequently asked questions/);
});

test('About/FAQ lives INSIDE the Home page container (page-vod), so it renders only on Home', () => {
  const vodOpen = html.indexOf('<main id="page-vod"');
  const vodClose = html.indexOf('</main>', vodOpen);
  const sec = html.indexOf('id="about-clipvoro"');
  assert.ok(vodOpen !== -1 && vodClose !== -1 && sec !== -1);
  assert.ok(vodOpen < sec && sec < vodClose, 'section must be a child of page-vod');
});

test('About/FAQ is NOT a direct child of the flex-row body (the 2026-11-29 layout regression)', () => {
  const canvasClose = html.indexOf('id="main-canvas"');
  const sec = html.indexOf('id="about-clipvoro"');
  const vodClose = html.indexOf('</main>', html.indexOf('<main id="page-vod"'));
  // A body-level section after #main-canvas becomes a horizontal flex column on md+ screens.
  assert.ok(sec < vodClose, 'section must not sit outside the page containers');
  assert.ok(canvasClose < sec, 'sanity: section still exists in the document');
});
