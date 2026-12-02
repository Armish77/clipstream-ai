// R5/R6 accessibility fix pass (fix/a11y): pins the corrections for the
// PRE-PRODUCTION-VERIFICATION §3 R5 findings and the register's R6
// touch-target residual so they cannot silently regress.
//  1. Live helper text contrast (was zinc-500, 3.52:1–4.35:1)
//  2. Nine unlabelled controls
//  3. Dangling aria-labelledby="campaign-detail-title"
//  4. Studio H1→H3 heading skip
//  5. Sub-44px footer / in-dialog touch targets
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';

const index = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const srcCss = fs.readFileSync(new URL('../styles/app.src.css', import.meta.url), 'utf8');
const appCss = fs.readFileSync(new URL('../public/app.css', import.meta.url), 'utf8');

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

test('live helper text colour meets AA on every measured Live background', () => {
  // zinc-400 — the colour #page-live .text-zinc-500 is re-pointed at.
  for (const bg of ['#211B16', '#171310', '#14121A', '#000000']) {
    assert.ok(ratio('#A1A1AA', bg) >= 4.5, `#A1A1AA on ${bg} = ${ratio('#A1A1AA', bg).toFixed(2)}`);
  }
  assert.ok(srcCss.includes('#page-live .text-zinc-500{color:#A1A1AA}'), 'src rule present');
  assert.ok(appCss.includes('#page-live .text-zinc-500{color:#a1a1aa}'), 'compiled rule present');
  // Twitch panel text sits on the themed page background: --ink-3 both themes.
  assert.ok(srcCss.includes('#page-live #twitch-body .text-zinc-500{color:var(--ink-3)}'), 'twitch exception present');
  assert.ok(ratio('#A08D6F', '#171310') >= 4.5, 'ink-3 dark on page bg');
  assert.ok(ratio('#7A6547', '#F3EAD9') >= 4.5, 'ink-3 light on page bg');
});

test('the nine R5 controls carry an accessible label', () => {
  for (const frag of [
    'id="live-url" aria-label="Live stream URL (YouTube, Twitch or Kick)"',
    '<label for="live-sensitivity"',
    '<label for="live-decidemode"',
    '<label for="live-clip-seconds"',
    'id="creator-name" aria-label="Streamer name"',
    'id="creator-url" aria-label="Channel link (YouTube, Twitch or Kick)"',
    'id="watch-url" aria-label="Channel link to watch (YouTube, Twitch or Kick)"',
    'id="ws-name" aria-label="New workspace name"',
    'id="auth-password" aria-labelledby="auth-password-label"',
    'id="auth-password-label">Password</span>',
  ]) assert.ok(index.includes(frag), `missing label markup: ${frag}`);
});

test('no dangling aria-labelledby: campaign dialog reference is set only when its title exists', () => {
  assert.ok(!index.includes('<dialog id="campaign-detail" class="vc-campaign-dialog" aria-labelledby'),
    'static dialog must not reference the not-yet-rendered title');
  assert.ok(index.includes("dialog.setAttribute('aria-labelledby','campaign-detail-title')"),
    'openCampaignDetail sets the reference after rendering the title');
  // Every static aria-labelledby target in the page exists as an id.
  for (const m of index.matchAll(/aria-labelledby="([^"]+)"/g)) {
    for (const ref of m[1].split(/\s+/)) assert.ok(index.includes(`id="${ref}"`), `dangling ref: ${ref}`);
  }
});

test('studio heading hierarchy is sequential (H1 then H2 section headings)', () => {
  const seg = index.slice(index.indexOf('id="page-studio"'), index.indexOf('id="page-admin"'));
  assert.ok(!seg.includes('<h3 class="text-sm font-bold text-zinc-50">'), 'no H3 section headings remain in Studio');
  for (const t of ['Brand kit', 'Exported clips', 'Scheduled posts', 'Workspaces', 'Storage', 'MCP access']) {
    assert.ok(seg.includes(`<h2 class="text-sm font-bold text-zinc-50">${t}`) || seg.includes(`<h2 class="text-sm font-bold text-zinc-50">${t.replace('&', '&amp;')}`), `H2 present: ${t}`);
  }
});

test('R6 touch targets: footer + dialog rules and the avatar inline-size fix are in place', () => {
  assert.ok(srcCss.includes('.cv-footnav button{display:inline-flex'), 'footer rule in src');
  assert.ok(index.includes('class="cv-footnav flex flex-wrap items-center gap-4"'), 'footer nav class applied');
  assert.ok(srcCss.includes('#policy-modal button{min-height:44px!important;min-width:44px!important}') ||
            srcCss.includes('#credits-modal button') && srcCss.includes('min-height:44px!important'), 'dialog rule in src');
  assert.ok(appCss.includes('.cv-footnav button'), 'footer rule compiled');
  // The IMP-5 44px media rule for #mobile-account-btn was defeated by an
  // inline width/height — the inline size must stay gone.
  assert.ok(!index.includes('id="mobile-account-btn" class="cv3-avatar" style="width:36px'), 'avatar inline size removed');
});
