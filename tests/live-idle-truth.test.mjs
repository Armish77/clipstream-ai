// Defects 8/9/10 + sibling S2 regression: the Live Studio's static HTML and
// idle render path must never assert a session that does not exist. Every
// live-state value is rendered from real session state; idle shows
// Standby / em-dash placeholders and a clips counter derived from the
// actual clips array.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';

const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const livePage = html.slice(html.indexOf('<main id="page-live"'), html.indexOf('</main>', html.indexOf('<main id="page-live"')));

test('static HTML ships no fabricated live state', () => {
  assert.ok(!livePage.includes('5 Ready'), 'no fabricated clips count');
  assert.ok(!livePage.includes('-18 dB'), 'no fabricated loudness measurement');
  assert.ok(!livePage.includes('id="live-chat-stat"'), 'orphan chat element removed');
  assert.ok(!livePage.includes('>Active<'), 'chat never ships as Active');
  assert.ok(livePage.includes('id="live-clips-count-badge"') && livePage.includes('>0 Ready<'), 'badge ships at 0 Ready');
  assert.ok(livePage.includes('id="live-loudness"') && livePage.includes('>—<'), 'loudness ships as em-dash placeholder');
});

test('chat state has exactly one writer element: #live-chat-chip, shipped as Standby', () => {
  assert.ok(livePage.includes('id="live-chat-chip"') && livePage.includes('>Standby<'), 'chip ships Standby');
  assert.ok(html.includes("chip.textContent = s.chatOn ?"), 'renderLiveInsight writes the chip from chatOn/chatTotal');
  assert.ok(html.includes('function renderLiveIdleState()'), 'single idle-state renderer exists');
});

test('no pulsing live badge while idle: feed badge ships hidden and is toggled from session status', () => {
  assert.ok(livePage.includes('id="live-feed-badge" class="hidden'), 'feed badge hidden in static HTML');
  assert.ok(html.includes("classList.toggle('hidden', liveSession.status !== 'recording')"), 'badge visibility derives from session status');
});

test('clips badge derives from the rendered clips array, with an authorized-list fallback', () => {
  assert.ok(html.includes('badge.textContent = `${readyCount} Ready`'), 'badge derived from clipsToShow');
  assert.ok(html.includes('allLiveClipsCache'), 'no-session renders derive from the /api/live/clips cache');
  assert.ok(html.includes("liveSession && liveSession.status === 'recording'") && html.includes('Recording Live Stream Buffer'), 'buffer/processing copy only renders while recording');
});

test('demo stays separated: own ids, DEMO MODE label, collapsible card below production controls', () => {
  assert.ok(livePage.includes('id="live-demo-card"') && livePage.includes('DEMO MODE'), 'demo labelled');
  assert.ok(livePage.includes('id="demo-video"') && livePage.includes('id="demo-wave"'), 'demo keeps its own element ids');
  assert.ok(livePage.indexOf('id="live-demo-card"') > -1 && livePage.includes('order-7'), 'demo ordered below production sections');
  const demoBlock = livePage.slice(livePage.indexOf('id="live-demo-card"'), livePage.indexOf('id="live-demo-card"') + 4000);
  assert.ok(!demoBlock.includes('live-loudness') && !demoBlock.includes('live-clips-count-badge'), 'demo never touches real live elements');
});

test('honest availability copy: no unconditional 24/7 auto-clipping promise on the live page', () => {
  assert.ok(!livePage.includes('24/7'), 'no 24/7 promise');
  assert.ok(!livePage.includes('PeakCut Engine'), 'internal reference-product label removed');
  assert.ok(livePage.includes('id="live-usage"'), 'live-minute usage line exists');
  assert.ok(html.includes('function renderLiveUsage()'), 'usage rendered from capabilities data');
  assert.ok(livePage.includes('id="live-advanced"'), 'advanced settings disclosure exists');
});
