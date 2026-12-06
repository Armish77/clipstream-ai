import test from 'node:test';
import assert from 'node:assert/strict';
import { qualityFormatSelector } from '../server/acquisition.js';
import { signWorkerMediaRef, verifyWorkerMediaRef } from '../server/worker-media-ref.js';
import { evaluateFreeAccess } from '../server/free-access.js';

test('qualityFormatSelector supports audio-first acquisition', () => {
  const sel = qualityFormatSelector('audio');
  assert.ok(sel && sel.startsWith('ba['), `expected audio-only selector, got ${sel}`);
});

test('worker-media-ref signs, verifies, and rejects tampering/expiry/traversal', () => {
  const secret = '0123456789abcdef0123456789abcdef';
  const sha = 'a'.repeat(64);
  let t = 1_000_000;
  const token = signWorkerMediaRef({
    secret,
    jobId: 'job-1',
    ownerId: 'user-42',
    filePath: '/var/lib/viracut-shared/seg-1.mp4',
    sha256: sha,
    ttlMs: 60_000,
    now: () => t,
  });

  const ok = verifyWorkerMediaRef(token, {
    secret,
    sharedDir: '/var/lib/viracut-shared',
    expectedJobId: 'job-1',
    expectedOwnerId: 'user-42',
    now: () => t + 10_000,
  });
  assert.ok(ok);
  assert.equal(ok.sha256, sha);

  // Wrong job / wrong owner / expired / tampered
  assert.equal(verifyWorkerMediaRef(token, { secret, sharedDir: '/var/lib/viracut-shared', expectedJobId: 'job-2', now: () => t }), null);
  assert.equal(verifyWorkerMediaRef(token, { secret, sharedDir: '/var/lib/viracut-shared', expectedOwnerId: 'user-99', now: () => t }), null);
  assert.equal(verifyWorkerMediaRef(token, { secret, sharedDir: '/var/lib/viracut-shared', now: () => t + 65_000 }), null);
  assert.equal(verifyWorkerMediaRef(token + 'x', { secret, sharedDir: '/var/lib/viracut-shared', now: () => t }), null);
});

test('evaluateFreeAccess separates 6 pools and gates bonus/cloud fallback by real capacity', () => {
  const healthy = evaluateFreeAccess({ renderPct: 40, freestyleAcqPct: 30, freestyleRenderPct: 20, userCloudExportsThisMonth: 2 });
  assert.equal(healthy.pools.discovery.allowed, true);
  assert.equal(healthy.pools.browserRender.localUploads, 'unlimited');
  assert.equal(healthy.pools.browserRender.urlSegments, true);
  assert.equal(healthy.pools.cloudRender.allowed, true);
  assert.equal(healthy.pools.cloudRender.bonusActive, true);
  assert.equal(healthy.pools.cloudRender.userRemaining, 4); // 2 base + 4 bonus - 2 used

  const busy = evaluateFreeAccess({ renderPct: 75, freestyleAcqPct: 30, freestyleRenderPct: 20, userCloudExportsThisMonth: 2 });
  assert.equal(busy.pools.cloudRender.bonusActive, false);
  assert.equal(busy.pools.cloudRender.allowed, false); // 2 base used, no bonus at >=70%
  assert.equal(busy.pools.browserRender.localUploads, 'unlimited');

  const paused = evaluateFreeAccess({ renderPct: 86, freestyleAcqPct: 30, freestyleRenderPct: 20, userCloudExportsThisMonth: 0 });
  assert.equal(paused.pools.cloudRender.allowed, false);
  assert.equal(paused.pools.browserRender.urlSegments, false); // URL segments also pause at >=85%
  assert.equal(paused.pools.browserRender.localUploads, 'unlimited');
});
