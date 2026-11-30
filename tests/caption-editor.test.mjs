// Manual caption editor (V2 completion) guards:
//  - every cue row exposes editable start/end/text plus delete and a
//    preview-from-line seek
//  - saving validates timings against the (possibly re-trimmed) clip,
//    treats cleared text as removal, drops stale karaoke presentation only
//    for lines whose text actually changed, and never silently restores
//    deleted text the way the legacy editor did
//  - the editor and the auth modal render on the V2 token system (no legacy
//    Latte/Violet hardcoded surfaces left in either modal)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';

const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');

test('caption editor rows expose timing, text, delete and seek controls', () => {
  assert.ok(html.includes('function ceCueRow(cue, origIdx)'), 'row builder exists');
  assert.ok(html.includes('data-cue-start'), 'editable start');
  assert.ok(html.includes('data-cue-end'), 'editable end');
  assert.ok(html.includes('data-cue-text'), 'editable text');
  assert.ok(html.includes('data-orig-idx'), 'rows track their original cue');
  assert.ok(html.includes('function ceAddCue()'), 'add-line exists');
  assert.ok(html.includes('function ceSeekCue(btn)'), 'preview-from-line exists');
  assert.ok(html.includes("this.closest('.ce-cue').remove()"), 'per-line delete exists');
});

test('save validates cue timings and treats cleared text as removal', () => {
  assert.ok(html.includes('end > duration + 0.05'), 'cues bounded by the clip duration');
  assert.ok(html.includes('if (!text) continue; // cleared text = the line is removed'), 'cleared text removes the line');
  assert.ok(!html.includes("inp.value.trim() || c.timedCaptions[i].text"), 'legacy silent-restore behaviour is gone');
  assert.ok(html.includes("if (orig && orig.text !== text) delete cue.presentation;"), 'stale karaoke dropped only when text changed');
  assert.ok(html.includes("confirm('Remove ALL caption lines from this clip?')"), 'full caption wipe asks first');
  assert.ok(html.includes('next.sort((a, b) => a.start - b.start)'), 'cues saved in time order');
});

test('editor and auth modals use the V2 token system, not legacy theme colours', () => {
  assert.ok(html.includes('.auth-tab-active{background:var(--surface)'), 'auth tabs defined on tokens');
  assert.ok(html.includes('id="clip-editor-modal"'), 'editor exists');
  const editorStart = html.indexOf('id="clip-editor-modal"');
  const editorBlock = html.slice(editorStart, html.indexOf('Save Edits', editorStart) + 200);
  assert.ok(!editorBlock.includes('bg-white'), 'editor card is not the legacy white card');
  assert.ok(!editorBlock.includes('#7C3AED'), 'editor save button is not legacy violet');
  assert.ok(!editorBlock.includes('#DDD8E8'), 'editor has no legacy lavender borders');
  assert.ok(html.includes('#auth-modal label,#auth-modal .auth-field-label{color:var(--text)}'), 'auth labels readable in dark theme');
  assert.ok(html.includes('#auth-submit-btn{background:var(--accent)'), 'auth submit uses the V2 accent');
});
