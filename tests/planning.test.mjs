import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  heatPeakThreshold,
  heatWeights,
  minimumStartSeparation,
  PREFERRED_CLIP_SECONDS,
  targetClipCount,
} from '../server/clip-planning.js';
import {
  buildVideoEncodeArgs,
  defaultExportProfile,
  EXPORT_PROFILES,
  outputSizeArgs,
  resolveExportProfile,
} from '../server/export-profiles.js';

describe('Clip planning: clip count is bounded by real timeline space', () => {
  it('keeps the one-per-six-minutes rate for long sources', () => {
    assert.equal(targetClipCount(3600), 10); // capped at 10
    assert.equal(targetClipCount(2160), 6);  // 36 min -> 6
    assert.equal(targetClipCount(1080), 3);  // 18 min -> 3
  });

  it('never asks for more non-overlapping clips than the duration can hold', () => {
    // 77s used to ask for 3 clips of ~20s that cannot avoid overlapping.
    assert.equal(targetClipCount(76.8), Math.floor(76.8 / PREFERRED_CLIP_SECONDS));
    assert.equal(targetClipCount(76.8), 2);
    assert.equal(targetClipCount(45), 1);
    assert.ok(targetClipCount(90) >= 3, '90s can hold three preferred-length clips');
  });

  it('degrades to a single clip for missing or invalid durations instead of NaN', () => {
    assert.equal(targetClipCount(0), 1);
    assert.equal(targetClipCount(undefined), 1);
    assert.equal(targetClipCount('nonsense'), 1);
    assert.equal(targetClipCount(-30), 1);
  });
});

describe('Clip planning: start separation scales with window length', () => {
  it('shrinks the flat 30s guard on short windows so a second moment survives', () => {
    assert.equal(minimumStartSeparation(20), 16);
    assert.equal(minimumStartSeparation(15), 12);
    assert.equal(minimumStartSeparation(45), 30);
    assert.equal(minimumStartSeparation(0), 12);
  });
});

describe('Clip planning: heat map renormalises over available signals', () => {
  it('uses the documented multi-signal weights when everything is present', () => {
    assert.deepEqual(heatWeights({ hasChat: true, hasLoudness: true, hasSpeech: true }), {
      loud: 0.45, chat: 0.35, speech: 0.20,
    });
  });

  it('gives missing signals’ weight to speech so a free-tier short source can reach a peak', () => {
    // The 2026-11-27 bug: no loudness series + no chat meant heat maxed at
    // 0.30 under a 0.50 threshold, so the graph came back empty.
    const w = heatWeights({ hasChat: false, hasLoudness: false, hasSpeech: true });
    assert.equal(w.speech, 1);
    assert.equal(w.loud + w.chat + w.speech, 1);
    assert.ok(w.speech * 1.0 >= 0.5, 'a normalised speech bucket can exceed the peak threshold');
  });

  it('drops loudness weight when only chat exists, and returns an empty weighting otherwise', () => {
    assert.deepEqual(heatWeights({ hasChat: true, hasLoudness: false }), { loud: 0, chat: 0.6, speech: 0.4 });
    assert.deepEqual(heatWeights({ hasChat: false, hasLoudness: false, hasSpeech: false }), { loud: 0, chat: 0, speech: 0 });
  });

  it('keeps 0.50 for a strong graph and lowers it only for a sparse one', () => {
    assert.equal(heatPeakThreshold(1), 0.5);
    assert.equal(heatPeakThreshold(2), 0.5);
    assert.equal(heatPeakThreshold(0.3), 0.18);
    assert.equal(heatPeakThreshold(0), 0.5);
  });
});

describe('Export profiles: delivery settings are one decision', () => {
  it('resolves names, rejects junk, and defaults by host class', () => {
    assert.equal(resolveExportProfile('low').name, 'low');
    assert.equal(resolveExportProfile('HIGH').name, 'high');
    assert.equal(resolveExportProfile('nonsense').name, defaultExportProfile(process.env));
    assert.equal(resolveExportProfile(undefined, { RENDER: 'true' }).name, 'standard');
    assert.equal(resolveExportProfile(undefined, {}).name, 'high');
    assert.equal(resolveExportProfile('auto', { LOW_MEMORY: '1' }).name, 'standard');
  });

  it('caps output at 30 fps and uses CRF on the CPU path', () => {
    const args = buildVideoEncodeArgs(EXPORT_PROFILES.standard, { nvenc: false });
    assert.equal(args[args.indexOf('-crf') + 1], '23');
    assert.equal(args[args.indexOf('-r') + 1], '30');
    assert.ok(!args.includes('-b:v'), 'CPU path is CRF-based, not bitrate-based');
  });

  it('keeps NVENC on a bitrate ladder and honours the low-res profile', () => {
    const nvencArgs = buildVideoEncodeArgs(EXPORT_PROFILES.high, { nvenc: true });
    assert.equal(nvencArgs[nvencArgs.indexOf('-c:v') + 1], 'h264_nvenc');
    assert.equal(nvencArgs[nvencArgs.indexOf('-r') + 1], '30');
    assert.deepEqual(outputSizeArgs(EXPORT_PROFILES.low), ['-s', '720x1280']);
    assert.deepEqual(outputSizeArgs(EXPORT_PROFILES.standard), []);
  });
});
