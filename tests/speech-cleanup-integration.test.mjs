// D2 integration: the cleanup-enabled export path (planSpeechCleanup in
// server/index.js, the exact function the export handler calls) produces a
// valid, renderable plan on real media; disabled cleanup is an identity
// plan; and the export wiring stays opt-in in the source.
process.env.VIRACUT_NO_LISTEN = '1';
process.env.ENABLE_SCHEDULER = '0';

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCleanupPlan, buildRemovedExpr } from '../server/speech-cleanup.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const run = (bin, args, timeout = 120000) => new Promise((res, rej) => execFile(bin, args, { timeout }, (e, o, se) => e ? rej(new Error(se?.slice(-800) || e.message)) : res(o)));

// Karaoke cues (stepped, clip-relative) for: "um hello" [tone], 3s silence,
// "world" [tone], 1s silence, "again" [tone].
const CUES = [
  { start: 0.0, end: 0.3, text: 'um', activeIndex: 0, layoutText: 'um hello' },
  { start: 0.4, end: 1.9, text: 'um hello', activeIndex: 1, layoutText: 'um hello' },
  { start: 5.0, end: 8.9, text: 'world', activeIndex: 0, layoutText: 'world' },
  { start: 10.0, end: 11.9, text: 'again', activeIndex: 0, layoutText: 'again' },
];

async function makeFixture(dir) {
  const file = path.join(dir, 'fixture.mp4');
  // Tones where speech is, digital silence in the gaps.
  const audio = [
    'sine=frequency=440:duration=2', 'anullsrc=r=44100:cl=stereo', 'sine=frequency=440:duration=4',
    'anullsrc=r=44100:cl=stereo', 'sine=frequency=440:duration=2',
  ];
  await run('ffmpeg', ['-y',
    '-f', 'lavfi', '-i', 'testsrc=duration=12:size=320x240:rate=30',
    '-f', 'lavfi', '-i', audio[0], '-f', 'lavfi', '-i', audio[1], '-f', 'lavfi', '-i', audio[2],
    '-f', 'lavfi', '-i', audio[3], '-f', 'lavfi', '-i', audio[4],
    '-filter_complex', '[1:a]atrim=0:2[a1];[2:a]atrim=0:3[a2];[3:a]atrim=0:4[a3];[4:a]atrim=0:1[a4];[5:a]atrim=0:2[a5];[a1][a2][a3][a4][a5]concat=n=5:v=0:a=1[aout]',
    '-map', '0:v', '-map', '[aout]', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-shortest', file]);
  return file;
}

test('export path: cleanup-enabled plan renders to a shorter valid file; disabled is identity', { timeout: 180000 }, async () => {
  const { planSpeechCleanup } = await import('../server/index.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cleanup-it-'));
  try {
    const file = await makeFixture(dir);
    const plan = await planSpeechCleanup(file, 0, 12, CUES, {});
    assert.ok(plan.cleanup.enabled);
    assert.ok(plan.removed.length >= 2, `expected filler + silence removals, got ${JSON.stringify(plan.removed)}`);
    assert.ok(plan.cleanup.stats.fillersRemoved.some(f => f.text === 'um'), 'um excised');
    assert.ok(plan.cleanup.cleanedDuration < 11 && plan.cleanup.cleanedDuration > 8, `cleaned ${plan.cleanup.cleanedDuration}`);
    assert.ok(plan.captions.length >= 2, 'captions survive remapped');

    // Render exactly like the export's silence/cleanup branch: single-pass
    // select/aselect over the plan's removed intervals.
    const expr = buildRemovedExpr(plan.cleanup);
    const out = path.join(dir, 'cleaned.mp4');
    await run('ffmpeg', ['-y', '-i', file, '-filter_complex',
      `[0:v]fps=30,select='not(${expr})',setpts=N/30/TB[vout];[0:a]aselect='not(${expr})',asetpts=N/SR/TB[aout]`,
      '-map', '[vout]', '-map', '[aout]', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', out]);
    const probe = JSON.parse(await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-show_entries', 'stream=codec_type,width,height', '-of', 'json', out]));
    assert.ok(Math.abs(probe.format.duration - plan.cleanup.cleanedDuration) < 0.6,
      `rendered ${probe.format.duration} vs plan ${plan.cleanup.cleanedDuration}`);
    assert.equal(probe.streams.find(s => s.codec_type === 'video').width, 320);

    // Disabled: identity plan, nothing removed, durations equal.
    const off = buildCleanupPlan({ cues: CUES, windowEnd: 12, enabled: false });
    assert.equal(off.enabled, false);
    assert.deepEqual(off.removals, []);
    assert.equal(off.cleanedDuration, 12);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('export wiring is opt-in and the preview endpoint exists (source pins)', () => {
  const src = fs.readFileSync(path.join(ROOT, 'server', 'index.js'), 'utf8');
  assert.match(src, /p\.speechCleanup === true/);
  assert.match(src, /\/api\/speech-cleanup\/plan/);
  assert.match(src, /planSpeechCleanup\(inputVideo, startTime, duration, timedCaptions, speechCleanupOpt\)/);
  // cleanup supersedes but never replaces the legacy path when absent
  assert.match(src, /if \(!silencePlan && p\.removeSilence/);
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  assert.match(html, /id="opt-speech-cleanup"/);
  assert.match(html, /speechCleanup: !!document\.getElementById\('opt-speech-cleanup'\)/);
});
