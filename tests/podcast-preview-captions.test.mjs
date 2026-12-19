import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildPeakCutAss } from '../server/captions.js';

const ROOT = process.cwd();
const serverSrc = fs.readFileSync(path.join(ROOT, 'server', 'index.js'), 'utf8');
const htmlSrc = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');

const SAMPLE_CUES = [
  {
    start: 0.2,
    end: 2.0,
    text: 'hello podcast world',
    words: [
      { text: 'hello', start: 0.2, end: 0.7 },
      { text: 'podcast', start: 0.7, end: 1.3 },
      { text: 'world', start: 1.3, end: 2.0 },
    ],
  },
];

function extractDialogueLines(assText) {
  return assText.split(/\r?\n/).filter((line) => line.startsWith('Dialogue:'));
}

test('podcast preview respects captionsOff consistently with export path', () => {
  // Both /api/podcast/preview and /api/export-high-res share the same captionsOff gate.
  assert.match(
    serverSrc,
    /const captionsOff = String\(p\.captionStyle \|\| ''\)\.toLowerCase\(\) === 'none' \|\| p\.captionsEnabled === false;/,
  );
  assert.match(
    serverSrc,
    /if \(!captionsOff && \(!Array\.isArray\(timedCaptions\) \|\| !timedCaptions\.length\)\)/,
  );

  // Extract the previewOnly block and confirm it uses captionsOff for both cues and hookTitle.
  const previewMatch = serverSrc.match(/if \(previewOnly\) \{([\s\S]*?)return;\s*\}/);
  assert.ok(previewMatch, 'previewOnly block must exist');
  const previewBlock = previewMatch[1];

  assert.match(previewBlock, /const previewCaps = captionsOff \? \[\] : timedCaptions;/);
  assert.match(previewBlock, /const previewHook = captionsOff \? '' : \(p\.hookTitle \|\| ''\);/);
  assert.match(
    previewBlock,
    /buildKaraokeAss\(previewCaps, false, p\.captionStyle \|\| 'podcast', previewHook,/,
  );
  assert.doesNotMatch(
    previewBlock,
    /buildKaraokeAss\(timedCaptions,/,
    'previewOnly must never pass unfiltered timedCaptions to buildKaraokeAss',
  );

  // Export path also gates rawCaps and hookTitle on the same captionsOff flag.
  assert.match(serverSrc, /const rawCaps = captionsOff \? \[\] : \(silencePlan \? silencePlan\.captions : timedCaptions\);/);
  assert.match(serverSrc, /buildKaraokeAss\(captionsForAss, [^,]+, [^,]+, captionsOff \? '' : \(p\.hookTitle \|\| ''\),/);
});

test('captions enabled produces Dialogue events; disabled via none or captionsEnabled=false produces none', () => {
  const onAss = buildPeakCutAss(SAMPLE_CUES, false, 'podcast', 'BIG HOOK', '&H00FFFFFF&', 'podcast-heading');
  const onDialogues = extractDialogueLines(onAss);
  assert.ok(onDialogues.length >= 1, 'captions enabled must emit cue dialogue events');
  assert.ok(onAss.includes('hello') && onAss.includes('podcast') && onAss.includes('world'), 'captions enabled must include cue text');

  // Simulated previewOnly captionsOff via captionStyle: 'none'
  const offByStyle = buildPeakCutAss([], false, 'none', '', '&H00FFFFFF&', 'podcast-heading');
  assert.equal(extractDialogueLines(offByStyle).length, 0, 'captionStyle=none must emit zero Dialogue events');
  assert.ok(!offByStyle.includes('BIG HOOK'), 'captionStyle=none must omit hook title');

  // Simulated previewOnly captionsOff via captionsEnabled: false even when style is 'podcast'
  const offByFlag = buildPeakCutAss([], false, 'podcast', '', '&H00FFFFFF&', 'podcast-heading');
  assert.equal(extractDialogueLines(offByFlag).length, 0, 'captionsEnabled=false must emit zero Dialogue events');
  assert.ok(!offByFlag.includes('BIG HOOK'), 'captionsEnabled=false must omit hook title');
});

test('podcast preview cache identity: each request uses a unique exportId and framingCache stores only crop data', () => {
  assert.match(serverSrc, /const exportId = Date\.now\(\) \+ '-' \+ randomBytes\(4\)\.toString\('hex'\);/);
  assert.match(serverSrc, /const filename = `\$\{previewOnly \? "podcast-preview" : "clipvoro"\}-\$\{exportId\}\.mp4`;/);
  assert.match(serverSrc, /const assPath = path\.join\(EXPORTS_DIR, `sub-\$\{exportId\}\.ass`\);/);
  // framingCache is strictly framing-only (video crop), never keyed/serving caption renders.
  // Its key carries source identity, interval, style and owner scope through the cache module.
  assert.match(serverSrc, /const framingCacheKey = \{[\s\S]*?videoPath: inputVideo, start: startTime, duration, framingStyle,[\s\S]*?ownerScope: framingOwnerScope\(/);
  assert.match(serverSrc, /framingCache\.get\(framingCacheKey\)/);
  assert.match(serverSrc, /framingCache\.set\(framingCacheKey, framing\)/);
});

test('exportPodcastClip sends identical captionStyle and captionsEnabled fields for preview and export', () => {
  const fnMatch = htmlSrc.match(/async function exportPodcastClip\([\s\S]*?\n\}/);
  assert.ok(fnMatch, 'exportPodcastClip must exist');
  const fnBody = fnMatch[0];
  assert.match(fnBody, /captionStyle:\s*clip\.captionStyle \|\| 'podcast'/);
  assert.match(
    fnBody,
    /captionsEnabled:\s*clip\.captionsEnabled !== false && String\(clip\.captionStyle \|\| ''\)\.toLowerCase\(\) !== 'none'/,
  );
  assert.match(fnBody, /previewOnly \? '\/api\/podcast\/preview' : undefined/);
});
