// Twitch EventSub (webhook transport) — stream lifecycle for connected
// creators, so auto-clipping can start/stop with the broadcast instead of
// waiting for a human to open the Live page.
//
// INERT BY DEFAULT: the whole pipeline activates only when the owner sets
// TWITCH_EVENTSUB_SECRET (plus the existing TWITCH_CLIENT_ID/SECRET) in the
// server environment. With the secret unset, eventsubConfig().enabled is
// false and the HTTP handler answers 404 — merging this file changes no
// production behaviour. Subscription creation is helper code only: nothing
// in this module runs at boot and nothing calls Twitch until a future,
// owner-approved wiring step invokes subscribeStreamLifecycle() after a
// creator (re)connects with the current scopes.
//
// Security model (per Twitch's EventSub docs):
//  • Every delivery is HMAC-SHA256 signed with the subscription secret over
//    messageId + timestamp + rawBody; verified in constant time before any
//    payload is trusted.
//  • Replay protection: deliveries whose Twitch-Eventsub-Message-Timestamp
//    is more than `toleranceSec` (default 600 s, Twitch's own guidance)
//    from server time are rejected, and every accepted message id is kept
//    in a dedup store so a re-delivery inside the window is acknowledged
//    but never processed twice.
//  • The webhook_callback_verification challenge is answered only after
//    the signature checks out.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const HELIX_BASE = 'https://api.twitch.tv/helix';
const ID_BASE = 'https://id.twitch.tv/oauth2';

export function eventsubConfig(env = process.env) {
  const secret = String(env.TWITCH_EVENTSUB_SECRET || '').trim();
  return { secret, enabled: secret.length >= 10 };
}

export function verifyEventSubSignature({ secret, messageId, timestamp, rawBody, signature }) {
  if (!secret || !messageId || !timestamp || typeof signature !== 'string') return false;
  const expected = 'sha256=' + crypto.createHmac('sha256', secret)
    .update(String(messageId) + String(timestamp) + String(rawBody ?? '')).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Bounded in-memory dedup: message ids are remembered for ttlMs and the
// store never grows past maxEntries (oldest evicted first). Twitch retries
// deliveries for ~hours, far inside the default 24 h window.
export function createDedupStore({ maxEntries = 5000, ttlMs = 24 * 3600 * 1000, now = Date.now } = {}) {
  const seen = new Map(); // id -> first-seen ms
  function prune() {
    const cutoff = now() - ttlMs;
    for (const [id, at] of seen) if (at < cutoff) seen.delete(id);
    while (seen.size > maxEntries) seen.delete(seen.keys().next().value);
  }
  return {
    // Returns true the first time an id is presented, false for duplicates.
    claim(id) {
      if (!id) return false;
      prune();
      if (seen.has(id)) return false;
      seen.set(id, now());
      while (seen.size > maxEntries) seen.delete(seen.keys().next().value);
      return true;
    },
    has(id) { return seen.has(id); },
    get size() { return seen.size; },
  };
}

// Creator live-state, keyed by Twitch broadcaster id: whether the channel
// is live, when it started, and the creator's auto-clipping toggle. Same
// persistence shape as the Twitch token store (file + Neon persister);
// records never hold tokens.
export function createCreatorStateStore({ file, persister = null }) {
  let store = { creators: {} };
  try {
    if (file && fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.creators) store = parsed;
    }
  } catch { /* corrupt state starts empty */ }

  function save() {
    try {
      if (file) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(store, null, 2), 'utf8');
      }
      persister?.sync('twitch-creators.json', store);
    } catch { /* best-effort; in-memory copy stays valid */ }
  }
  const blank = () => ({ online: false, startedAt: null, title: null, autoClipEnabled: false, updatedAt: null });

  return {
    get(broadcasterId) { return store.creators[broadcasterId] || null; },
    setOnline(broadcasterId, { startedAt = null, title = null } = {}) {
      const rec = { ...(store.creators[broadcasterId] || blank()), online: true, startedAt, title, updatedAt: new Date().toISOString() };
      store.creators[broadcasterId] = rec; save(); return rec;
    },
    setOffline(broadcasterId) {
      const rec = { ...(store.creators[broadcasterId] || blank()), online: false, updatedAt: new Date().toISOString() };
      store.creators[broadcasterId] = rec; save(); return rec;
    },
    setAutoClip(broadcasterId, enabled) {
      const rec = { ...(store.creators[broadcasterId] || blank()), autoClipEnabled: Boolean(enabled), updatedAt: new Date().toISOString() };
      store.creators[broadcasterId] = rec; save(); return rec;
    },
  };
}

// App access token (client-credentials) — required to create EventSub
// subscriptions. App tokens are short-lived and scoped to the app, so they
// are fetched on demand and never stored; user-token refresh continues to
// live in twitch.js freshRecord().
export async function fetchAppAccessToken({ clientId, clientSecret, fetcher = fetch }) {
  const res = await fetcher(`${ID_BASE}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, grant_type: 'client_credentials' }),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json?.access_token) throw new Error(`Twitch app token request failed (HTTP ${res.status})`);
  return json.access_token;
}

// Subscription-creation helper — NOT called anywhere yet. At deploy time
// (after the owner sets TWITCH_EVENTSUB_SECRET and creators re-consent),
// the connect flow calls this once per creator for stream.online and
// stream.offline. Transport is webhook to the public callback below.
export async function subscribeStreamLifecycle({ clientId, appToken, broadcasterId, callbackUrl, secret, fetcher = fetch }) {
  const made = [];
  for (const type of ['stream.online', 'stream.offline']) {
    const res = await fetcher(`${HELIX_BASE}/eventsub/subscriptions`, {
      method: 'POST',
      headers: { 'Client-Id': clientId, Authorization: `Bearer ${appToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type, version: '1',
        condition: { broadcaster_user_id: String(broadcasterId) },
        transport: { method: 'webhook', callback: callbackUrl, secret },
      }),
    });
    const json = await res.json().catch(() => null);
    // 409 = an identical subscription already exists; that is success for
    // an idempotent subscribe-on-connect step.
    if (!res.ok && res.status !== 409) {
      throw new Error(`EventSub subscribe ${type} failed (HTTP ${res.status}): ${json?.message || ''}`.trim());
    }
    made.push({ type, id: json?.data?.[0]?.id || null, status: json?.data?.[0]?.status || (res.status === 409 ? 'already_exists' : null) });
  }
  return made;
}

// Pure request handler: ({ headers, rawBody }) -> { status, body,
// contentType }. Mounting in server/index.js is a three-line step for the
// deploy that enables EventSub:
//   if (url.pathname === '/api/twitch/eventsub' && req.method === 'POST') {
//     const raw = await readRawBody(req);
//     const out = eventsub.handle({ headers: req.headers, rawBody: raw });
//     res.writeHead(out.status, { 'Content-Type': out.contentType });
//     res.end(out.body); return;
//   }
// Until then nothing routes here, and with no secret it 404s anyway.
export function createEventSubHandler({ secret, stateStore, dedup = createDedupStore(), toleranceSec = 600, now = Date.now, onEvent = null } = {}) {
  const enabled = Boolean(secret && secret.length >= 10);
  function handle({ headers = {}, rawBody = '' } = {}) {
    if (!enabled) return { status: 404, body: 'Not found.', contentType: 'text/plain' };
    const messageId = headers['twitch-eventsub-message-id'];
    const timestamp = headers['twitch-eventsub-message-timestamp'];
    const signature = headers['twitch-eventsub-message-signature'];
    const messageType = headers['twitch-eventsub-message-type'];
    if (!verifyEventSubSignature({ secret, messageId, timestamp, rawBody, signature })) {
      return { status: 403, body: 'Invalid signature.', contentType: 'text/plain' };
    }
    const ts = Date.parse(timestamp);
    if (!Number.isFinite(ts) || Math.abs(now() - ts) > toleranceSec * 1000) {
      return { status: 403, body: 'Stale message.', contentType: 'text/plain' };
    }
    let payload;
    try { payload = JSON.parse(rawBody); } catch { return { status: 400, body: 'Invalid JSON.', contentType: 'text/plain' }; }

    if (messageType === 'webhook_callback_verification') {
      // Echo the challenge verbatim, as plain text, only post-verification.
      return { status: 200, body: String(payload.challenge || ''), contentType: 'text/plain' };
    }
    if (messageType === 'revocation') {
      onEvent?.({ kind: 'revocation', subscription: payload.subscription || null });
      return { status: 200, body: '', contentType: 'text/plain' };
    }
    if (messageType !== 'notification') return { status: 200, body: '', contentType: 'text/plain' };

    // Dedup AFTER the challenge path (challenges must always be answerable)
    // and only for notifications: a re-delivery is acknowledged with 200 so
    // Twitch stops retrying, but handlers never run twice for one message.
    if (!dedup.claim(messageId)) return { status: 200, body: '', contentType: 'text/plain', duplicate: true };

    const type = payload.subscription?.type;
    const ev = payload.event || {};
    const broadcasterId = String(ev.broadcaster_user_id || '');
    if (type === 'stream.online' && broadcasterId) {
      stateStore?.setOnline(broadcasterId, { startedAt: ev.started_at || null });
      onEvent?.({ kind: 'online', broadcasterId });
    } else if (type === 'stream.offline' && broadcasterId) {
      stateStore?.setOffline(broadcasterId);
      onEvent?.({ kind: 'offline', broadcasterId });
    } else {
      onEvent?.({ kind: 'ignored', type: type || null });
    }
    return { status: 200, body: '', contentType: 'text/plain' };
  }
  return { handle, enabled };
}
