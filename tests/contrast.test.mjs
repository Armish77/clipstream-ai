// P2 contrast pass (MM-802): Latte Foam's accent #B57734 measured 3.71:1 on
// white — below WCAG AA for normal text. The fix keeps the theme identity:
// fills, borders, meters and focus rings keep the brand accent, while every
// TEXT-bearing usage routes through --accent-text, a darker step of the same
// copper in the light theme (the dark theme's accent already passes).
// These tests parse the real tokens out of the pages and compute WCAG
// relative-luminance ratios, so a future token tweak cannot silently
// regress below AA.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';

const index = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const landing = fs.readFileSync(new URL('../public/landing.html', import.meta.url), 'utf8');

function lum(hex) {
  const h = hex.replace('#', '');
  const [r, g, b] = [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16) / 255)
    .map(c => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function ratio(a, b) {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}
function tokens(block) {
  const out = {};
  for (const m of block.matchAll(/--([\w-]+)\s*:\s*(#[0-9A-Fa-f]{6})\b/g)) out[m[1]] = m[2];
  return out;
}
const darkBlock = index.match(/:root\{([^}]*)\}/s)[1];
const lightBlock = index.match(/html\[data-theme="light"\]\{([^}]*)\}/s)[1];
const dark = tokens(darkBlock);
const light = tokens(lightBlock);
const SURFACES = ['bg', 'surface', 'surface2', 'surface3'];

test('accent-text meets WCAG AA (>=4.5:1) on every theme surface, both themes', () => {
  for (const [name, t] of [['dark', dark], ['light', light]]) {
    assert.ok(t['accent-text'], `${name} theme defines --accent-text`);
    for (const s of SURFACES) {
      const r = ratio(t['accent-text'], t[s]);
      assert.ok(r >= 4.5, `${name}: accent-text ${t['accent-text']} on ${s} ${t[s]} = ${r.toFixed(2)}:1`);
    }
  }
});

test('body text tokens (text/dim/faint) meet AA on the page background', () => {
  for (const [name, t] of [['dark', dark], ['light', light]]) {
    for (const fg of ['text', 'dim', 'faint']) {
      const r = ratio(t[fg], t.bg);
      assert.ok(r >= 4.5, `${name}: ${fg} on bg = ${r.toFixed(2)}:1`);
    }
  }
});

test('accent-filled buttons keep AA ink contrast in both themes', () => {
  // Dark: --accent fill with --accent-ink text.
  assert.ok(ratio(dark['accent-ink'], dark.accent) >= 4.5, 'dark accent button ink');
  // Light: buttons switch to --accent-press fill with --accent-ink text.
  assert.ok(ratio(light['accent-ink'], light['accent-press']) >= 4.5, 'light accent button ink');
});

test('text-bearing accent usages route through --accent-text, not the raw accent', () => {
  for (const sel of ['.cv-accent{color:var(--accent-text)}', '#auth-pw-toggle{color:var(--accent-text)}',
    '#clip-editor-modal .ce-seek{color:var(--accent-text)}', '.vc-eyebrow{color:var(--accent-text)!important}',
    '.vc-detail-brand{color:var(--accent-text)}', 'id="credits-balance-label" class="text-sm font-bold" style="color:var(--accent-text)"']) {
    assert.ok(index.includes(sel), `missing accent-text routing: ${sel}`);
  }
});

test('landing (dark-only) accent text passes AA on its surfaces', () => {
  const t = tokens(landing.match(/:root\{([^}]*)\}/s)[1]);
  assert.ok(ratio(t.accent, t.surface) >= 4.5, 'landing eyebrow accent on surface');
  assert.ok(ratio(t.accent2, t.surface) >= 4.5, 'landing accent2 link on surface');
  assert.ok(ratio(t['accent-ink'], t.accent) >= 4.5, 'landing accent button ink');
});
