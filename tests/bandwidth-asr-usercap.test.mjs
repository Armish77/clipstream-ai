/**
 * MM-306 (ASR conservative accounting) + MM-311 (per-user soft limits).
 *
 * ASR: the Groq worker re-POSTs the whole 48 kbps MP3 on every fallback
 * attempt (English ≤3, other modes ≤2 incl. the flag-gated script
 * retry). The estimator must count attempts, not one upload.
 * Per-user: cap is off by default; when on, only the over-cap user's
 * expensive/media actions pause; protected actions never pause; other
 * users and the global ladder are unaffected.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createBandwidthMeter, estimateAsrEgressBytes, asrMaxAttempts,
  ASR_AUDIO_BYTES_PER_SEC, ASR_ATTEMPT_OVERHEAD_BYTES, ASR_MAX_ATTEMPTS,
} from '../server/bandwidth.js';

function tmpMeter(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-asr-'));
  return createBandwidthMeter({ storeFile: path.join(dir, 'bw.json'), saveDebounceMs: 0, budgetBytes: 10_000_000, enforce: true, ...opts });
}
const perAttempt = (sec) => Math.round(sec * ASR_AUDIO_BYTES_PER_SEC) + ASR_ATTEMPT_OVERHEAD_BYTES;

test('asrMaxAttempts matches the worker fallback chain', () => {
  assert.equal(asrMaxAttempts('english'), 3);
  assert.equal(asrMaxAttempts('hinglish'), 2);
  assert.equal(asrMaxAttempts(null), 2);
  assert.ok(ASR_MAX_ATTEMPTS >= 3);
});

test('ASR estimate: unknown attempts use the mode worst case, not one upload', () => {
  assert.equal(estimateAsrEgressBytes({ durationSec: 600, captionMode: 'english' }), perAttempt(600) * 3);
  assert.equal(estimateAsrEgressBytes({ durationSec: 600, captionMode: 'hinglish' }), perAttempt(600) * 2);
  assert.ok(estimateAsrEgressBytes({ durationSec: 600, captionMode: 'english' }) > 600 * ASR_AUDIO_BYTES_PER_SEC,
    'must exceed the old single-upload lower bound');
});

test('ASR estimate: known attempt counts are honoured and clamped', () => {
  assert.equal(estimateAsrEgressBytes({ durationSec: 60, attempts: 1 }), perAttempt(60));
  assert.equal(estimateAsrEgressBytes({ durationSec: 60, attempts: 2 }), perAttempt(60) * 2);
  assert.equal(estimateAsrEgressBytes({ durationSec: 60, attempts: 99 }), perAttempt(60) * ASR_MAX_ATTEMPTS);
  assert.equal(estimateAsrEgressBytes({ durationSec: 0, attempts: 3 }), 0);
  assert.equal(estimateAsrEgressBytes({ durationSec: -5 }), 0);
});

test('recordAsrUpload counts the conservative estimate as estimated asr-upload bytes', () => {
  const meter = tmpMeter();
  const counted = meter.recordAsrUpload({ durationSec: 600, captionMode: 'english', userId: 'u1' });
  assert.equal(counted, perAttempt(600) * 3);
  const s = meter.status();
  assert.equal(s.byClass['asr-upload'], counted);
  assert.equal(s.estimatedBytes, counted);
  assert.equal(s.topUsers[0].userId, 'u1');
});

test('per-user soft cap is disabled by default: guardForUser equals the global ladder', () => {
  const meter = tmpMeter();
  meter.record({ bytes: 4_000_000, cls: 'download', userId: 'heavy' }); // 40%: below every ladder threshold
  assert.equal(meter.status().perUserSoftCap.enabled, false);
  assert.equal(meter.guardForUser('heavy', 'expensive').allowed, true);
  assert.equal(meter.guardForUser('heavy', 'media').allowed, true);
});

test('per-user soft cap pauses only the over-cap user, only for expensive/media', () => {
  const meter = tmpMeter({ perUserSoftCapBytes: 1_000_000 });
  meter.record({ bytes: 1_500_000, cls: 'download', userId: 'heavy' });
  meter.record({ bytes: 100, cls: 'api', userId: 'light' });
  const blocked = meter.guardForUser('heavy', 'expensive');
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.scope, 'user');
  assert.equal(meter.guardForUser('heavy', 'media').allowed, false);
  assert.equal(meter.guardForUser('heavy', 'protected').allowed, true, 'protected routes are never blocked');
  assert.equal(meter.guardForUser('light', 'expensive').allowed, true, 'other users unaffected');
  assert.equal(meter.guardForUser(null, 'expensive').allowed, true, 'anonymous traffic governed by ladder only');
  const s = meter.status();
  assert.equal(s.perUserSoftCap.enabled, true);
  assert.deepEqual(s.usersOverSoftCap, [{ userId: 'heavy', bytes: 1_500_000 }], 'founder visibility');
});

test('per-user soft cap never blocks when enforcement is off', () => {
  const meter = tmpMeter({ perUserSoftCapBytes: 10, enforce: false });
  meter.record({ bytes: 5000, cls: 'download', userId: 'heavy' });
  assert.equal(meter.guardForUser('heavy', 'expensive').allowed, true);
  assert.equal(meter.guardForUser('heavy', 'media').allowed, true);
});

test('global ladder still wins: at 95% media pauses for everyone regardless of per-user state', () => {
  const meter = tmpMeter({ perUserSoftCapBytes: 1_000_000, budgetBytes: 1000 });
  meter.record({ bytes: 960, cls: 'api', userId: 'light' });
  const g = meter.guardForUser('light', 'media');
  assert.equal(g.allowed, false);
  assert.equal(g.scope, 'global');
  assert.equal(meter.guardForUser('light', 'protected').allowed, true);
});
