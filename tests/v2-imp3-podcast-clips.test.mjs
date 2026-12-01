// IMP-3 (Podcast + Campaigns + Clips/Editor) contracts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';

const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const css = fs.readFileSync(new URL('../styles/app.src.css', import.meta.url), 'utf8');

test('podcast page keeps every behaviour hook', () => {
  for (const id of ['podcast-form','podcast-url','podcast-file','podcast-lang','podcast-style',
    'podcast-progress','podcast-status','podcast-episode-controls','podcast-gameplay-controls',
    'podcast-gameplay-file','podcast-gameplay-link','podcast-gameplay-reset','podcast-gameplay-status',
    'podcast-results','podcast-results-title','podcast-clips-grid']) {
    assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
  }
  assert.ok(html.includes('data-tab-record="podcast"'), 'record-tab entry point preserved');
});

test('podcast workspace: preview stage + drag-drop use the existing file flow', () => {
  assert.ok(html.includes('id="podcast-preview-video"'), 'preview stage exists');
  assert.ok(html.includes('URL.createObjectURL(file)'), 'preview plays the chosen file via object URL');
  assert.ok(html.includes('id="podcast-dropzone"'), 'dropzone exists');
  assert.ok(html.includes('podcastEpisode.files = dt.files'), 'drop assigns to the real input');
});

test('podcast proportions: presets only, honestly labelled (no fake slider)', () => {
  assert.ok(!html.includes('podcast-split-range') && !/podcast[^<]{0,80}type="range"/.test(html),
    'no proportions range control may be shipped');
  assert.ok(html.includes('data-podcast-layout="split5050"'), 'the 50/50 preset card exists');
  assert.ok(html.includes("Adjustable speaker/gameplay proportions aren't supported"),
    'the page says plainly why there is no slider');
  const submit = html.slice(html.indexOf("podcast-form').addEventListener('submit'"), html.indexOf('function renderPodcastCard'));
  assert.ok(!/splitRatio|speakerRatio|podcastRatio/.test(submit), 'submit payload invents no ratio parameter');
});

test('podcast caption-style previews are rendered samples synced to the select', () => {
  assert.ok(html.includes('id="podcast-style-cards"'));
  assert.ok(html.includes('initPodcastStyleCards'));
  assert.ok(html.includes('select.value = opt.value'), 'picking a card sets the real select');
});

test('campaigns: honest sort labels + payout attribution', () => {
  assert.ok(html.includes('<option value="popular">Default order</option>'), 'no fake popularity sort');
  assert.ok(html.includes('<option value="rate">Highest rate</option>'));
  assert.ok(html.includes('Clipvoro never handles campaign payouts'), 'brief states who pays');
  assert.ok(html.includes('Joining, submissions and payouts are handled by Content Rewards'));
  assert.ok(css.includes('.vc-campaign-art{aspect-ratio:16/9}'), 'one media ratio for campaign cards');
});

test('editor: framing, export quality and speech cleanup are wired to real export inputs', () => {
  for (const id of ['ce-ratio','ce-quality','ce-speech-cleanup','ce-undo','ce-redo']) {
    assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
  }
  assert.ok(html.includes('if (ratioSel && ceRatio) ratioSel.value = ceRatio'),
    'editor framing writes the per-card ratio select export reads');
  assert.ok(html.includes('if (speechOpt && ceSpeech) speechOpt.checked = ceSpeech.checked'),
    'editor speech cleanup writes the export option export reads');
  assert.ok(html.includes("quality: clip.exportQuality || 'high'"), 'export sends the chosen quality');
});

test('editor undo/redo history covers the new fields', () => {
  assert.ok(html.includes("ratio: document.getElementById('ce-ratio')?.value"));
  assert.ok(html.includes("quality: document.getElementById('ce-quality')?.value"));
  assert.ok(html.includes("speechCleanup: !!document.getElementById('ce-speech-cleanup')?.checked"));
});

test('clip cards show only data-backed indicators', () => {
  assert.ok(!html.includes('VIRAL SHORT'), 'decorative viral badge removed from live clip cards');
  assert.ok(html.includes("${c.downloadUrl ? 'Ready' : escapeHtml(c.status || 'Clip')}"),
    'status word derives from the clip itself');
  assert.ok(html.includes('class="cv4-myclip"'), 'My Clips uses the uniform card');
});
