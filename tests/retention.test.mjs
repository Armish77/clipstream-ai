/**
 * Media retention policy planner (infra mission P3).
 *
 * Pins the documented rules of server/retention.js against the pure
 * planner: grace window, queued-post protection, sidecar/preview/
 * export TTLs (previews are bounded at 7 days, exports live 30), and
 * the oldest-first size cap.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planExportsRetention, RETENTION_DEFAULTS } from '../server/retention.js';

const NOW = Date.parse('2026-12-15T12:00:00Z');
const H = 3600 * 1000;
const D = 24 * H;
const entry = (name, ageMs, size = 1000) => ({ name, size, mtimeMs: NOW - ageMs });
const noKind = () => null;

test('grace window and queued-post protection beat every TTL', () => {
  const plan = planExportsRetention({
    entries: [
      entry('preview-v1-1.mp4', 5 * 60 * 1000), // 5 minutes old: R0 grace
      entry('clipvoro-old.mp4', 90 * D), // ancient but queued: R1
      entry('subs.ass', 90 * D), // ancient sidecar, not protected
    ],
    kindOf: noKind,
    protectedNames: new Set(['clipvoro-old.mp4']),
    now: NOW,
    settings: {},
  });
  assert.deepEqual(plan.delete, [{ name: 'subs.ass', reason: 'sidecar-ttl' }]);
});

test('preview renditions expire at previewDays; exports at exportDays', () => {
  const kinds = { 'preview-v1-2.mp4': 'clip-preview' };
  const plan = planExportsRetention({
    entries: [
      entry('preview-v1-2.mp4', 8 * D), // past 7d preview TTL
      entry('preview-v1-3.mp4', 6 * D), // inside preview TTL (name-based detection)
      entry('clipvoro-a.mp4', 8 * D), // inside 30d export TTL
      entry('clipvoro-b.mp4', 31 * D), // past export TTL
      entry('thumb-c.jpg', 31 * D), // thumbnails follow export TTL
    ],
    kindOf: (n) => kinds[n] || null,
    now: NOW,
    settings: {},
  });
  const names = plan.delete.map((d) => d.name).sort();
  assert.deepEqual(names, ['clipvoro-b.mp4', 'preview-v1-2.mp4', 'thumb-c.jpg']);
  assert.equal(plan.delete.find((d) => d.name === 'preview-v1-2.mp4').reason, 'preview-ttl');
});

test('size cap deletes oldest exports first and respects protection', () => {
  const MB = 1024 * 1024;
  const plan = planExportsRetention({
    entries: [
      entry('a.mp4', 3 * D, 1 * MB),
      entry('b.mp4', 2 * D, 1 * MB),
      entry('c.mp4', 1 * D, 1 * MB),
      entry('keep.mp4', 4 * D, 1 * MB), // oldest, but queued
    ],
    kindOf: noKind,
    protectedNames: new Set(['keep.mp4']),
    now: NOW,
    settings: { exportMaxMB: 2, exportDays: 0 }, // cap only, no age TTL
  });
  // 4 MB total, cap 2 MB: drop oldest unprotected (a, then b); c + keep survive.
  assert.deepEqual(plan.delete.map((d) => d.name), ['a.mp4', 'b.mp4']);
  assert.ok(plan.delete.every((d) => d.reason === 'export-size-cap'));
  assert.equal(plan.keptBytes, 2 * MB);
});

test('defaults are the documented policy values', () => {
  assert.equal(RETENTION_DEFAULTS.previewDays, 7);
  assert.equal(RETENTION_DEFAULTS.exportDays, 30);
  assert.equal(RETENTION_DEFAULTS.sourceHours, 48);
  assert.equal(RETENTION_DEFAULTS.liveHours, 12);
});
