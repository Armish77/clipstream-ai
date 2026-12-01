import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const landing = readFileSync(new URL('../public/landing.html', import.meta.url), 'utf8');

// V2 (defect 7): the logged-in Home workspace must NOT carry SEO/marketing
// copy. The public landing page is the single home for that content — it
// already had equivalent FAQ answers, and the two app-only answers
// (install / what-it-does) were merged into its FAQ when the app block
// was removed.
test('Home workspace contains no SEO paragraphs or FAQ (defect 7)', () => {
  assert.equal(html.split('id="about-clipvoro"').length - 1, 0);
  assert.ok(!html.includes('Frequently asked questions'), 'no FAQ block inside the app');
  assert.ok(!html.includes('AI Video Clipper for Shorts, Reels &amp; TikTok'), 'no SEO headline inside the app');
});

test('SEO/FAQ content lives on the public landing page instead', () => {
  assert.ok(landing.includes('id="faq"'), 'landing keeps its FAQ section');
  assert.match(landing, /Do I need to install anything\?/);
  assert.match(landing, /What does Clipvoro do\?/);
  assert.match(landing, /Which platforms can I clip from\?/);
  assert.match(landing, /How do credits work\?/);
});
