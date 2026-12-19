// Bounded, owner-scoped framing analysis cache.
//
// A cached crop is valid only for the exact source bytes, clip interval,
// framing settings, analysis worker/model build and owner scope. Including
// all of these in the key prevents stale crops after a source is replaced,
// cross-user reuse, and reuse across incompatible framing styles or model
// versions. Templates that ask for the same framing style share the entry,
// because buildVerticalFilter's output depends on the style, not the template.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
export const FRAMING_CACHE_VERSION = 'framing-cache-v2';
export const FRAMING_CACHE_MAX_ENTRIES = 500;
export const FRAMING_MODEL_FILES = Object.freeze([
  'face_worker.py',
  'camera_worker.py',
  'camera-director.js',
  'models/face_detection_yunet_2023mar.onnx',
]);

// Hash the analysis scripts and bundled model so a worker/model update
// invalidates every cached crop automatically.
export function framingModelIdentity(rootDir = SERVER_DIR, extra = '') {
  const hash = createHash('sha256');
  hash.update(FRAMING_CACHE_VERSION);
  hash.update('\0');
  for (const rel of FRAMING_MODEL_FILES) {
    hash.update(rel);
    hash.update('\0');
    try {
      const bytes = fs.readFileSync(path.join(rootDir, rel));
      hash.update(String(bytes.length));
      hash.update('\0');
      hash.update(bytes);
    } catch {
      hash.update('missing');
    }
    hash.update('\0');
  }
  const override = extra || process.env.CLIPSTREAM_FRAMING_MODEL_VERSION || '';
  hash.update(String(override));
  return hash.digest('hex').slice(0, 16);
}

// 'face' is an alias for the 'shot' analysis path used by buildVerticalFilter.
export function normalizeFramingStyle(framingStyle) {
  const style = String(framingStyle || 'auto').trim().toLowerCase();
  return style === 'face' ? 'shot' : style;
}

// Every cache caller must name an owner scope. Anonymous callers get a shared
// 'anonymous' bucket only for their own unauthenticated local posture; signed-in
// users are isolated by user id and guests by wallet id.
export function framingOwnerScope({ userId = null, walletId = null, loopback = false } = {}) {
  const uid = String(userId || '').trim();
  if (uid && uid !== 'anon') return `user:${uid}`;
  const wid = String(walletId || '').trim();
  if (wid) return `wallet:${wid}`;
  return loopback ? 'local-owner' : 'anonymous';
}

export function sourceIdentity(videoPath) {
  const resolved = path.resolve(String(videoPath || ''));
  try {
    const stat = fs.statSync(resolved);
    return `${resolved}|${stat.size}|${Math.round(stat.mtimeMs * 1000)}|${Math.round(stat.ctimeMs * 1000)}`;
  } catch {
    return `${resolved}|missing`;
  }
}

function canonicalSettings(settings) {
  if (settings == null) return '';
  const sort = (value) => {
    if (Array.isArray(value)) return value.map(sort);
    if (value && typeof value === 'object') {
      const out = {};
      for (const key of Object.keys(value).sort()) out[key] = sort(value[key]);
      return out;
    }
    return value;
  };
  try { return JSON.stringify(sort(settings)); } catch { return String(settings); }
}

const fixed = (n) => Number(Number(n || 0).toFixed(3));

export function buildFramingCacheKey({
  videoPath, start, duration, framingStyle,
  ownerScope, settings = null, modelIdentity,
}) {
  if (!ownerScope || typeof ownerScope !== 'string') {
    throw new Error('Framing cache requires an explicit owner scope.');
  }
  if (!modelIdentity) throw new Error('Framing cache requires a model identity.');
  return JSON.stringify([
    FRAMING_CACHE_VERSION,
    ownerScope,
    sourceIdentity(videoPath),
    fixed(start),
    fixed(duration),
    normalizeFramingStyle(framingStyle),
    canonicalSettings(settings),
    modelIdentity,
  ]);
}

function clone(value) {
  if (value === undefined) return undefined;
  try { return structuredClone(value); } catch { return JSON.parse(JSON.stringify(value)); }
}

export function createFramingCache({
  maxEntries = FRAMING_CACHE_MAX_ENTRIES,
  model = framingModelIdentity(),
} = {}) {
  const entries = new Map();
  const limit = Math.max(1, Number(maxEntries) || FRAMING_CACHE_MAX_ENTRIES);
  const keyFor = (options) => buildFramingCacheKey({ ...options, modelIdentity: model });

  return {
    keyFor,
    modelIdentity: model,
    get(options) {
      const key = keyFor(options);
      if (!entries.has(key)) return undefined;
      const value = entries.get(key);
      // Refresh recency for bounded LRU eviction.
      entries.delete(key);
      entries.set(key, value);
      return clone(value);
    },
    set(options, value) {
      const key = keyFor(options);
      if (entries.has(key)) entries.delete(key);
      while (entries.size >= limit) entries.delete(entries.keys().next().value);
      entries.set(key, clone(value));
      return key;
    },
    delete(options) {
      return entries.delete(keyFor(options));
    },
    clear() { entries.clear(); },
    get size() { return entries.size; },
    get maxEntries() { return limit; },
  };
}
