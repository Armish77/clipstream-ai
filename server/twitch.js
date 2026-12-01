// Official Twitch integration (Helix) — the one public-platform route
// Twitch itself supports for clipping: the creator connects their own
// channel with OAuth (scopes clips:edit + channel:manage:clips), and clips
// are created, listed and downloaded through the Helix API with that
// authorization. No scraping, no stream ripping, and no automatic
// highlight detection is claimed: clip creation is an explicit action
// while the channel is live.
//
// NOTE (P8 fix): clip *downloads* use GET /helix/clips/downloads, which
// requires channel:manage:clips (or editor:manage:clips) — the previous
// code called a non-existent /clips/download path under clips:edit only,
// so downloads could never succeed. Adding the scope means every already
// connected user must RE-CONSENT (reconnect) before downloads work for
// them; clip creation under the existing grant is unaffected.
import fs from 'fs';
import path from 'path';
import { liveTierFor } from './live-entitlements.js';

export const TWITCH_SCOPES = ['clips:edit', 'channel:manage:clips'];
export const TWITCH_DOWNLOAD_SCOPE = 'channel:manage:clips';

// True when a stored token record was granted the scope clip downloads
// need. Records connected before the P8 fix carry only clips:edit: clip
// creation keeps working for them, downloads fail with 403 until they
// reconnect (re-consent) — see hasDownloadScope callers for the UX path.
export function hasDownloadScope(rec) {
  return Array.isArray(rec?.scope) && rec.scope.includes(TWITCH_DOWNLOAD_SCOPE);
}
const ID_BASE = 'https://id.twitch.tv/oauth2';
const HELIX_BASE = 'https://api.twitch.tv/helix';

export function twitchConfig(env = process.env) {
  const clientId = String(env.TWITCH_CLIENT_ID || '').trim();
  const clientSecret = String(env.TWITCH_CLIENT_SECRET || '').trim();
  const redirectUri = String(env.TWITCH_REDIRECT_URI || '').trim();
  return { clientId, clientSecret, redirectUri, configured: Boolean(clientId && clientSecret) };
}

// Paid-plan restriction, shared with live clipping: creating clips through
// Twitch is a paid capability. Founder/admin are uncapped; free accounts
// connect for free but cannot create clips.
export function twitchClipGate({ isAdmin = false, isPaid = false, planName = null } = {}) {
  const tier = liveTierFor({ isAdmin, isPaid, planName });
  return tier ? { allowed: true, tier } : { allowed: false, tier: null };
}

// Per-user Twitch token store. Tokens never leave the server: API routes
// expose only the channel login/name and connection state. Persisted like
// the app's other state files (data dir + Neon sync via the persister).
export function createTwitchStore({ file, persister = null }) {
  let store = { users: {} };
  try {
    if (file && fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.users) store = parsed;
    }
  } catch { /* a corrupt store starts empty rather than crashing boot */ }

  function save() {
    try {
      if (file) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(store, null, 2), 'utf8');
      }
      persister?.sync('twitch-tokens.json', store);
    } catch { /* persistence is best-effort; the in-memory copy stays valid */ }
  }

  return {
    get(userId) { return store.users[userId] || null; },
    set(userId, record) { store.users[userId] = record; save(); },
    update(userId, patch) {
      if (!store.users[userId]) return null;
      Object.assign(store.users[userId], patch);
      save();
      return store.users[userId];
    },
    delete(userId) { delete store.users[userId]; save(); },
    addClipId(userId, clipId) {
      const rec = store.users[userId];
      if (!rec) return;
      rec.clipIds = [clipId, ...(rec.clipIds || []).filter(id => id !== clipId)].slice(0, 50);
      save();
    },
  };
}

async function readJson(res) {
  const text = await res.text().catch(() => '');
  try { return { json: JSON.parse(text), text }; }
  catch { return { json: null, text }; }
}

function twitchError(prefix, status, body) {
  const detail = body?.json?.message || body?.json?.error || body?.text?.slice(0, 160) || '';
  const err = new Error(`${prefix}${detail ? `: ${detail}` : ''} (HTTP ${status})`);
  err.status = status;
  return err;
}

export function createTwitchClient({ clientId, clientSecret, redirectUri, fetcher = fetch }) {
  function authorizeUrl(state) {
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: TWITCH_SCOPES.join(' '),
      state,
    });
    return `${ID_BASE}/authorize?${params}`;
  }

  async function tokenRequest(form) {
    const res = await fetcher(`${ID_BASE}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, ...form }),
    });
    const body = await readJson(res);
    if (!res.ok || !body.json?.access_token) throw twitchError('Twitch token request failed', res.status, body);
    return body.json;
  }

  const exchangeCode = (code) => tokenRequest({ code, grant_type: 'authorization_code', redirect_uri: redirectUri });
  const refreshTokens = (refreshToken) => tokenRequest({ refresh_token: refreshToken, grant_type: 'refresh_token' });

  async function helix(accessToken, method, pathAndQuery, { retry = true } = {}) {
    const res = await fetcher(`${HELIX_BASE}${pathAndQuery}`, {
      method,
      headers: { 'Client-Id': clientId, Authorization: `Bearer ${accessToken}` },
    });
    const body = await readJson(res);
    if (!res.ok) throw twitchError('Twitch API request failed', res.status, body);
    return body.json;
  }

  return {
    authorizeUrl,
    exchangeCode,
    refreshTokens,
    async getOwnUser(accessToken) {
      const data = await helix(accessToken, 'GET', '/users');
      const u = data?.data?.[0];
      if (!u) throw new Error('Twitch did not return the connected account.');
      return { twitchId: u.id, login: u.login, displayName: u.display_name };
    },
    async createClip(accessToken, broadcasterId) {
      const data = await helix(accessToken, 'POST', `/clips?broadcaster_id=${encodeURIComponent(broadcasterId)}`);
      const clip = data?.data?.[0];
      if (!clip?.id) throw new Error('Twitch did not create a clip. The channel must be live.');
      return { clipId: clip.id, editUrl: clip.edit_url || null };
    },
    async getClip(accessToken, clipId) {
      const data = await helix(accessToken, 'GET', `/clips?id=${encodeURIComponent(clipId)}`);
      const c = data?.data?.[0];
      if (!c) return null;
      return {
        id: c.id, title: c.title || '', url: c.url, thumbnail: c.thumbnail_url || null,
        duration: c.duration || null, createdAt: c.created_at || null, viewCount: c.view_count ?? null,
      };
    },
    // Official download URLs for a clip on the connected user's own channel
    // (the requester is both broadcaster and editor in the self-clip case).
    // Endpoint: GET /helix/clips/downloads (plural), clip_id parameter,
    // requires the channel:manage:clips scope (see header note).
    async getClipDownload(accessToken, broadcasterId, clipId) {
      const q = new URLSearchParams({ broadcaster_id: broadcasterId, editor_id: broadcasterId, clip_id: clipId });
      let data;
      try {
        data = await helix(accessToken, 'GET', `/clips/downloads?${q}`);
      } catch (err) {
        // A token granted before channel:manage:clips existed in our OAuth
        // request gets a 401/403 here while every other call still works.
        // Tag it so callers can offer the re-consent path (disconnect →
        // connect) instead of treating it as a generic failure.
        if (err.status === 401 || err.status === 403) err.code = 'TWITCH_DOWNLOAD_SCOPE';
        throw err;
      }
      const d = data?.data?.[0];
      return d?.portrait_download_url || d?.landscape_download_url || null;
    },
  };
}

// Returns a record with a fresh access token, refreshing (and persisting)
// when the stored one has expired. Throws if Twitch rejects the refresh —
// the caller then asks the user to reconnect.
export async function freshRecord(client, store, userId) {
  const rec = store.get(userId);
  if (!rec) return null;
  if (rec.expiresAt && Date.now() < rec.expiresAt - 60_000) return rec;
  const tok = await client.refreshTokens(rec.refreshToken);
  return store.update(userId, {
    accessToken: tok.access_token,
    refreshToken: tok.refresh_token || rec.refreshToken,
    expiresAt: Date.now() + Number(tok.expires_in || 0) * 1000,
  });
}
