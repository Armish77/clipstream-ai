// HD export quality field (master mission MM-805): the export UI promises
// HD ("Export 1080×1920", endpoint /api/export-high-res), so every export
// payload must carry an explicit quality. Before this fix neither payload
// sent one, and on hosted deploys (RENDER set) resolveExportProfile then
// silently fell back to the `standard` profile — the user's HD export was
// not the profile the UI advertised.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import { resolveExportProfile, defaultExportProfile } from '../server/export-profiles.js';

const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

test('VOD export payload sends an explicit HD quality', () => {
  // IMP-3: the caption editor's Export quality selector stores the choice
  // on the clip (c.exportQuality); the payload sends it, defaulting to the
  // same explicit HD 'high' when the user never changed it.
  assert.ok(html.includes("quality: clip.exportQuality || 'high',\n      removeWatermark: wantsNoWatermark"),
    'exportClip payload must send the clip quality, defaulting to explicit high');
  assert.ok(html.includes("c.exportQuality = document.getElementById('ce-quality')?.value || 'high'"),
    'editor save must store the chosen export quality on the clip');
});

test('podcast export payload sends an explicit HD quality', () => {
  assert.ok(html.includes("template: 'podcast', quality: 'high'"),
    'exportPodcastClip payload must include quality: high');
});

test('absent quality keeps the hosted standard default (the pre-fix behaviour)', () => {
  assert.equal(defaultExportProfile({ RENDER: 'true' }), 'standard');
  assert.equal(resolveExportProfile(undefined, { RENDER: 'true' }).name, 'standard');
  assert.equal(resolveExportProfile('', { RENDER: 'true' }).name, 'standard');
});

test('explicit high wins even on hosted envs', () => {
  const p = resolveExportProfile('high', { RENDER: 'true' });
  assert.equal(p.name, 'high');
  assert.equal(p.crf, 21);
  assert.equal(p.preset, 'veryfast');
  assert.equal(p.width, 1080);
  assert.equal(p.height, 1920);
});

test('source-quality values are not export profiles (no silent cross-talk)', () => {
  // opt-quality sends 360/480/720/1080 to /api/process-video only; if one of
  // those ever reached the export route it must fall back to the env default,
  // never crash or invent a profile.
  assert.equal(resolveExportProfile('720', { RENDER: 'true' }).name, 'standard');
  assert.equal(resolveExportProfile('720', {}).name, 'high');
});
