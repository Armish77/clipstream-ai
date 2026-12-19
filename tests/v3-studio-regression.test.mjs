import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createMediaOwnership } from '../server/media-ownership.js';
import { EXPORT_PROFILES, outputSizeArgs } from '../server/export-profiles.js';
import { captionPresentation, buildPeakCutAss } from '../server/captions.js';

test('browser formatter matches ASS presentation across scripts, positions and progressive cues', () => {
  const box = { window:{} };
  vm.runInNewContext(fs.readFileSync(new URL('../public/vendor/caption-presentation.min.js', import.meta.url), 'utf8'), box);
  for (const style of ['hormozi','minimal','viral','modern','gaming','dynamic','hinglish','podcast','premium']) {
    for (const cue of [
      {text:'ONE TWO',layoutText:'ONE TWO THREE',activeIndex:1},
      {text:'एक छोटी कहानी',activeIndex:-1},
      {text:'Next flight kab hai?',activeIndex:-1}
    ]) {
      const placement = style === 'podcast' ? 'podcast-heading' : 'bottom';
      const p = box.window.studioCaptionPresentation(cue, style, placement);
      assert.deepEqual(JSON.parse(JSON.stringify(p)), captionPresentation(cue, style, placement));
      const ass = buildPeakCutAss([{...cue,start:1,end:3}], false, style, '', '', placement);
      assert.ok(ass.includes('\\pos(540,' + p.y + ')'));
      assert.ok(ass.includes('\\fn' + p.font + '\\fs' + p.size));
    }
  }
});

test('downscaling preserves square and wide composition, HD uses native framing graph dimensions', () => {
  assert.deepEqual(outputSizeArgs(EXPORT_PROFILES.low,'1:1'), ['-s','720x720']);
  assert.deepEqual(outputSizeArgs(EXPORT_PROFILES.low,'16:9'), ['-s','1280x720']);
  for (const aspect of ['9:16','1:1','16:9']) assert.deepEqual(outputSizeArgs(EXPORT_PROFILES.high,aspect), []);
});

test('recover only settled, available, owned exports after restart', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v3-gallery-'));
  t.after(() => fs.rmSync(dir, {recursive:true,force:true}));
  const registry = () => createMediaOwnership({dataDir:dir, exportsDir:dir});
  const store = registry();
  const file = 'clipvoro-1000000000001-deadbeef.mp4';
  const rel = '/exports/' + file;
  fs.writeFileSync(path.join(dir,file),'synthetic');
  store.register(rel, {ownerId:'a', kind:'export'});
  store.finishExport(rel,'b');
  assert.deepEqual(store.finishedExports('a'), []);
  store.finishExport(rel,'a');
  const fresh = registry();
  assert.deepEqual(fresh.finishedExports('b'), []);
  assert.deepEqual(fresh.finishedExports(null), []);
  assert.deepEqual(fresh.finishedExports('a').map(i => i.name), [file]);
  assert.equal(fresh.canAccess(rel, {id:'b'}),false);
  fs.unlinkSync(path.join(dir,file));
  assert.deepEqual(fresh.finishedExports('a'), []);
  fresh.backfill();
  const restarted=registry();
  assert.equal((await restarted.history('a'))[0].available,false);
  assert.deepEqual(await restarted.history('b'),[]);
  assert.equal(restarted.record(rel).ownerId,'a');
  fs.writeFileSync(path.join(dir,file),'unverified replacement');
  restarted.backfill();
  assert.equal(restarted.canAccess(rel,{id:'a'}),false);
  assert.equal(restarted.canMint(rel,{id:'a'}),false);
  assert.equal((await restarted.history('a'))[0].available,false);
});
