// V2 "Studio Split" shell + Home guards (Implementer 1):
//  - grouped labelled sidebar with pinned wallet/account, rail contract
//  - Founder Console truly hidden for non-founders (bonus defect) and the
//    admin page guarded client-side
//  - Home: Studio Split structure, persistent preview column, no internal
//    engine labels in user-facing progress/health copy
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';

const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const css = fs.readFileSync(new URL('../styles/app.src.css', import.meta.url), 'utf8');

test('sidebar is grouped and labelled (Create / Library / Founder)', () => {
  for (const g of ['>Create<', '>Library<', '>Founder<']) assert.ok(html.includes(g), `group ${g}`);
  for (const id of ['nav-vod', 'nav-podcast', 'nav-live', 'nav-clips', 'nav-studio', 'nav-admin']) {
    assert.ok(html.includes(`id="${id}"`), `nav item ${id}`);
  }
  assert.ok(html.includes('cv3-navscroll'), 'only the nav list scrolls');
  assert.ok(html.includes('cv3-pinned'), 'wallet + account pinned at the bottom');
});

test('every rail-capable nav element carries a tooltip + accessible name', () => {
  for (const id of ['nav-vod', 'nav-podcast', 'nav-live', 'nav-clips', 'nav-studio', 'nav-admin', 'cookies-btn', 'cv2-sidebar-toggle']) {
    const m = html.match(new RegExp(`id="${id}"[^>]*>`));
    assert.ok(m, `${id} exists`);
    assert.ok(/title=/.test(m[0]) || /aria-label=/.test(m[0]), `${id} has title/aria-label`);
    assert.ok(/data-tip=/.test(m[0]), `${id} has a rail tooltip`);
  }
  assert.ok(css.includes('[data-tip]:hover::after'), 'custom rail tooltip styling exists');
  assert.ok(css.includes('html[data-sidebar="collapsed"] .cv3-sidebar{width:64px}'), 'rail is 64px');
});

test('Founder Console entry is truly hidden for non-founders (specificity bug fixed)', () => {
  assert.ok(css.includes('#nav-admin.hidden{display:none!important}'), 'compiled CSS carries the fix');
  assert.ok(html.includes('#nav-admin.hidden{display:none!important}'), 'inline shell CSS carries the fix');
  assert.ok(html.includes("navAdmin.classList.toggle('hidden', !currentUser?.isAdmin)"), 'auth state drives visibility');
});

test('admin page never renders its shell for non-founders (client guard)', () => {
  assert.ok(html.includes("if (page === 'admin' && !currentUser?.isAdmin) page = 'vod';"), 'goToPage bounces non-founders to Home');
});

test('wallet card: Top Up always visible; founder badge never truncated', () => {
  assert.ok(html.includes('id="credits-pill-btn"'), 'Top Up button exists');
  assert.ok(css.includes('#credits-pill-btn{flex:none'), 'Top Up cannot be squeezed out');
  assert.ok(css.includes('.cv3-badge{flex:none;white-space:nowrap'), 'badge never wraps or truncates');
  assert.ok(css.includes('.cv3-acct-name .nm{white-space:nowrap;overflow:hidden;text-overflow:ellipsis'), 'the NAME truncates instead');
  assert.ok(css.includes('overflow-x:clip'), 'sidebar can never grow a horizontal scrollbar');
});

test('mobile has a dedicated nav: top bar Credits pill + labelled bottom nav', () => {
  assert.ok(html.includes('id="mobile-credits-label"'), 'mobile top-bar Credits pill (borrowing #2)');
  assert.ok(html.includes('id="mobile-account-btn"'), 'mobile top-bar account button');
  assert.ok(html.includes('id="cv-bottomnav"'), 'labelled bottom nav remains');
});

test('Home follows Studio Split: composer, sources, More options, preview stage', () => {
  for (const frag of ['id="vod-dropzone"', 'id="vod-url"', 'id="start-btn"', 'id="vod-more-options"',
    'id="home-preview-col"', 'id="home-stage"', 'id="home-stage-styles"', 'id="home-recent-list"',
    'id="home-ctx"', 'cv3SelectClip', 'cv3RenderRecent']) {
    assert.ok(html.includes(frag), `home fragment ${frag}`);
  }
  assert.ok(html.includes('>Create clips</span>'), 'primary action says what happens');
  assert.ok(css.includes('@media (max-width:1279.98px)'), 'mobile stacking puts the stage under the composer');
  assert.ok(css.includes('.cv3-prevcol.is-sheet'), 'clip tap opens the preview as a bottom sheet on phones');
});

test('no internal engine labels in user-facing Home copy', () => {
  for (const bad of ['Local Whisper', 'Local Scorer', 'local transcript scorer', 'Selected with', 'Groq Whisper', 'Gemini Flash']) {
    assert.ok(!html.includes(bad), `internal label leaked: ${bad}`);
  }
  assert.ok(html.includes('Transcribing the speech and finding the best moments'), 'plain-language progress copy');
});

test('design tokens: both themes defined in the compiled-CSS source', () => {
  for (const frag of ['--bg:#171310', '--bg:#F3EAD9', '--accent-strong:#7C551F', '--btn-primary:#D3B078', "family=Sora".replace('family=Sora', 'Sora')]) {
    assert.ok(css.includes(frag) || html.includes(frag), `token ${frag}`);
  }
  assert.ok(html.includes('family=Sora:wght@600;700;800'), 'Sora is loaded for display type');
});
