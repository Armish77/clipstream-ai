import { randomBytes } from 'node:crypto';

// Rewards are short-lived, process-local capabilities. Restarting invalidates
// unspent tokens and their challenges together, without a shared signing key.
export function createAdRewards({ now = Date.now, random = randomBytes, waitMs = 15_000 } = {}) {
  const entries = new Map();
  function prune() {
    const time = now();
    for (const [id, entry] of entries) if (entry.expires <= time) entries.delete(id);
  }
  function issue(type, lifetime) {
    prune();
    if (entries.size >= 5000) throw new Error('Ad rewards are temporarily unavailable.');
    const entropy = random(32);
    if (!Buffer.isBuffer(entropy) || entropy.length !== 32) throw new Error('Ad rewards are temporarily unavailable.');
    const id = entropy.toString('base64url');
    if (!id || entries.has(id)) throw new Error('Ad rewards are temporarily unavailable.');
    entries.set(id, { type, started: now(), expires: now() + lifetime });
    return id;
  }
  function valid(id) {
    const entry = entries.get(id);
    return entry?.type === 'reward' && entry.expires > now();
  }
  return {
    start: () => issue('challenge', 10 * 60_000),
    unlock(id) {
      const entry = entries.get(id);
      if (entry?.type !== 'challenge' || entry.expires <= now()) throw new Error('Ad session expired. Please watch the ad again.');
      if (now() - entry.started < waitMs) throw new Error('Please finish watching the 15s ad before unlocking.');
      entries.delete(id);
      return issue('reward', 30 * 60_000);
    },
    valid,
    consume(id) { return valid(id) && entries.delete(id); },
  };
}
