// Framing cache correctness: source identity, interval, settings, model
// version and owner scope all participate in the key; stale/cross-user entries
// never serve; bounded LRU and defensive copies prevent cache poisoning.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildFramingCacheKey, createFramingCache, framingModelIdentity,
  framingOwnerScope, normalizeFramingStyle, sourceIdentity,
} from '../server/framing-cache.js';

const MODEL = 'model-test-v1';

test('cache key identity includes source, interval, style/settings, model and owner', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'framing-key-'));
  try {
    const a = path.join(dir, 'a.mp4');
    const b = path.join(dir, 'b.mp4');
    fs.writeFileSync(a, 'source-a-bytes');
    fs.writeFileSync(b, 'source-b-bytes');
    const base = {
      videoPath: a, start: 2, duration: 15, framingStyle: 'face',
      ownerScope: 'user:alice', settings: { analyzer: 'buildVerticalFilter' }, modelIdentity: MODEL,
    };
    const key = buildFramingCacheKey(base);
    assert.equal(key, buildFramingCacheKey({ ...base }));
    assert.equal(key, buildFramingCacheKey({ ...base, framingStyle: 'shot' }), 'face and shot share the same analysis path');
    assert.notEqual(key, buildFramingCacheKey({ ...base, ownerScope: 'user:bob' }), 'cross-user reuse must miss');
    assert.notEqual(key, buildFramingCacheKey({ ...base, start: 3 }), 'clip start is part of identity');
    assert.notEqual(key, buildFramingCacheKey({ ...base, duration: 30 }), 'clip duration is part of identity');
    assert.notEqual(key, buildFramingCacheKey({ ...base, framingStyle: 'center' }), 'framing style is part of identity');
    assert.notEqual(key, buildFramingCacheKey({ ...base, settings: { analyzer: 'other' } }), 'framing settings are part of identity');
    assert.notEqual(key, buildFramingCacheKey({ ...base, modelIdentity: 'model-test-v2' }), 'model version is part of identity');
    assert.notEqual(key, buildFramingCacheKey({ ...base, videoPath: b }), 'different source path is part of identity');
    assert.throws(() => buildFramingCacheKey({ ...base, ownerScope: '' }), /owner scope/i);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('source rewrite invalidates cached framing (stale protection)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'framing-stale-'));
  try {
    const file = path.join(dir, 'source.mp4');
    fs.writeFileSync(file, 'first-version');
    const opts = { videoPath: file, start: 0, duration: 15, framingStyle: 'auto', ownerScope: 'user:alice' };
    const cache = createFramingCache({ model: MODEL });
    const before = sourceIdentity(file);
    cache.set(opts, { graph: 'crop=first', mode: 'first' });
    assert.equal(cache.get(opts)?.graph, 'crop=first');
    fs.writeFileSync(file, 'second-version-with-different-size');
    assert.notEqual(sourceIdentity(file), before);
    assert.equal(cache.get(opts), undefined, 'rewritten source must not reuse old crop');
    cache.set(opts, { graph: 'crop=second' });
    assert.equal(cache.get(opts)?.graph, 'crop=second');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('templates with the same framing style share an entry; owner/style do not', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'framing-template-'));
  try {
    const file = path.join(dir, 'source.mp4');
    fs.writeFileSync(file, 'bytes');
    const cache = createFramingCache({ model: MODEL });
    // The key has no template component: full and gameplay both ask buildVerticalFilter
    // for the same style and therefore share the analysis result.
    const full = { videoPath: file, start: 1, duration: 20, framingStyle: 'face', ownerScope: 'user:alice' };
    const gameplay = { ...full, framingStyle: 'face' };
    assert.equal(cache.keyFor(full), cache.keyFor(gameplay));
    cache.set(full, { graph: 'crop=shared', mode: 'face tracking', previewPath: [{ t: 0, percent: 51 }] });
    assert.deepEqual(cache.get(gameplay), { graph: 'crop=shared', mode: 'face tracking', previewPath: [{ t: 0, percent: 51 }] });
    assert.equal(cache.get({ ...gameplay, ownerScope: 'user:bob' }), undefined);
    assert.equal(cache.get({ ...gameplay, framingStyle: 'center' }), undefined);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('cache returns defensive copies and evicts least-recently-used entries at the bound', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'framing-lru-'));
  try {
    const file = path.join(dir, 'source.mp4');
    fs.writeFileSync(file, 'bytes');
    const cache = createFramingCache({ maxEntries: 2, model: MODEL });
    const opts = (start) => ({ videoPath: file, start, duration: 15, framingStyle: 'center', ownerScope: 'user:a' });
    cache.set(opts(0), { graph: 'g0', previewPath: [{ percent: 10 }] });
    cache.set(opts(1), { graph: 'g1', previewPath: [{ percent: 20 }] });
    assert.equal(cache.size, 2);

    const copy = cache.get(opts(0));
    copy.graph = 'MUTATED';
    copy.previewPath[0].percent = 99;
    assert.equal(cache.get(opts(0)).graph, 'g0', 'caller mutation must not poison the cache');
    assert.equal(cache.get(opts(0)).previewPath[0].percent, 10);

    cache.set(opts(2), { graph: 'g2' }); // opts(1) is now least recently used
    assert.equal(cache.get(opts(1)), undefined);
    assert.equal(cache.get(opts(0))?.graph, 'g0');
    assert.equal(cache.get(opts(2))?.graph, 'g2');
    assert.equal(cache.size, 2);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('model identity hashes worker scripts and bundled detector model', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'framing-model-'));
  try {
    fs.mkdirSync(path.join(dir, 'models'), { recursive: true });
    for (const f of ['face_worker.py', 'camera_worker.py', 'camera-director.js', 'models/face_detection_yunet_2023mar.onnx']) {
      fs.writeFileSync(path.join(dir, f), 'v1-' + f);
    }
    const one = framingModelIdentity(dir);
    assert.match(one, /^[0-9a-f]{16}$/);
    assert.equal(one, framingModelIdentity(dir), 'same files => same identity');
    fs.writeFileSync(path.join(dir, 'models/face_detection_yunet_2023mar.onnx'), 'v2-model-bytes');
    const two = framingModelIdentity(dir);
    assert.notEqual(two, one, 'model change must change identity');
    fs.writeFileSync(path.join(dir, 'face_worker.py'), 'v2-worker');
    assert.notEqual(framingModelIdentity(dir), two, 'worker change must change identity');
    assert.notEqual(framingModelIdentity(dir, 'override-a'), framingModelIdentity(dir, 'override-b'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('owner scope prevents cross-user reuse while keeping local loopback separate', () => {
  assert.equal(framingOwnerScope({ userId: 'u1' }), 'user:u1');
  assert.equal(framingOwnerScope({ userId: 'anon', walletId: 'w1' }), 'wallet:w1');
  assert.equal(framingOwnerScope({ loopback: true }), 'local-owner');
  assert.equal(framingOwnerScope({}), 'anonymous');
  assert.notEqual(framingOwnerScope({ userId: 'u1' }), framingOwnerScope({ userId: 'u2' }));
  assert.equal(normalizeFramingStyle('face'), 'shot');
  assert.equal(normalizeFramingStyle('center'), 'center');
});
