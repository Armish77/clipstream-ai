// Twitch (Helix) integration: OAuth URL + token exchange, clip creation and
// download URLs, token-store persistence, refresh, and the paid-plan gate —
// all against a fake fetcher; no real Twitch calls.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { twitchConfig, twitchClipGate, createTwitchStore, createTwitchClient, freshRecord, TWITCH_SCOPES, hasDownloadScope } from '../server/twitch.js';

const CFG = { clientId: 'cid123', clientSecret: 'sekret', redirectUri: 'https://clipvoro.net/api/twitch/callback' };

function fakeFetcher(routes) {
  const calls = [];
  const fetcher = async (url, opts = {}) => {
    calls.push({ url: String(url), opts });
    for (const [match, respond] of routes) {
      if (String(url).includes(match)) {
        const r = respond(String(url), opts);
        return { ok: r.ok ?? true, status: r.status ?? 200, text: async () => (typeof r.body === 'string' ? r.body : JSON.stringify(r.body)) };
      }
    }
    throw new Error('unexpected fetch: ' + url);
  };
  fetcher.calls = calls;
  return fetcher;
}

test('config: needs both client id and secret', () => {
  assert.equal(twitchConfig({}).configured, false);
  assert.equal(twitchConfig({ TWITCH_CLIENT_ID: 'x' }).configured, false);
  assert.equal(twitchConfig({ TWITCH_CLIENT_ID: 'x', TWITCH_CLIENT_SECRET: 'y' }).configured, true);
});

test('authorize URL carries client, redirect, code flow, clips:edit scope and state', () => {
  const client = createTwitchClient({ ...CFG, fetcher: async () => { throw new Error('no fetch expected'); } });
  const url = new URL(client.authorizeUrl('state42'));
  assert.equal(url.origin + url.pathname, 'https://id.twitch.tv/oauth2/authorize');
  assert.equal(url.searchParams.get('client_id'), 'cid123');
  assert.equal(url.searchParams.get('redirect_uri'), CFG.redirectUri);
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('scope'), TWITCH_SCOPES.join(' '));
  assert.equal(url.searchParams.get('state'), 'state42');
});

test('code exchange posts the authorization_code grant and returns tokens', async () => {
  const fetcher = fakeFetcher([['/oauth2/token', () => ({ body: { access_token: 'at1', refresh_token: 'rt1', expires_in: 14400, scope: ['clips:edit'] } })]]);
  const client = createTwitchClient({ ...CFG, fetcher });
  const tok = await client.exchangeCode('code99');
  assert.equal(tok.access_token, 'at1');
  const sent = new URLSearchParams(fetcher.calls[0].opts.body);
  assert.equal(sent.get('grant_type'), 'authorization_code');
  assert.equal(sent.get('code'), 'code99');
  assert.equal(sent.get('redirect_uri'), CFG.redirectUri);
  assert.equal(sent.get('client_secret'), 'sekret');
});

test('token failure surfaces Twitch’s message and status', async () => {
  const fetcher = fakeFetcher([['/oauth2/token', () => ({ ok: false, status: 400, body: { status: 400, message: 'Invalid authorization code' } })]]);
  const client = createTwitchClient({ ...CFG, fetcher });
  await assert.rejects(() => client.exchangeCode('bad'), /Invalid authorization code.*400/);
});

test('create clip posts to Helix with Client-Id + Bearer and parses id/edit_url', async () => {
  const fetcher = fakeFetcher([['/helix/clips?broadcaster_id=', () => ({ body: { data: [{ id: 'clip1', edit_url: 'https://clips.twitch.tv/clip1/edit' }] } })]]);
  const client = createTwitchClient({ ...CFG, fetcher });
  const made = await client.createClip('at1', 'broad42');
  assert.deepEqual(made, { clipId: 'clip1', editUrl: 'https://clips.twitch.tv/clip1/edit' });
  const call = fetcher.calls[0];
  assert.equal(call.opts.method, 'POST');
  assert.equal(call.opts.headers['Client-Id'], 'cid123');
  assert.equal(call.opts.headers.Authorization, 'Bearer at1');
  assert.ok(call.url.includes('broadcaster_id=broad42'));
});

test('get clip + download URL: portrait preferred, fields mapped', async () => {
  const fetcher = fakeFetcher([
    ['/helix/clips/downloads', () => ({ body: { data: [{ clip_id: 'clip1', landscape_download_url: 'https://cdn/land.mp4', portrait_download_url: 'https://cdn/port.mp4' }] } })],
    ['/helix/clips?id=', () => ({ body: { data: [{ id: 'clip1', title: 'Big play', url: 'https://clips.twitch.tv/clip1', thumbnail_url: 'https://cdn/t.jpg', duration: 30, created_at: '2026-11-30T00:00:00Z', view_count: 7 }] } })],
  ]);
  const client = createTwitchClient({ ...CFG, fetcher });
  const clip = await client.getClip('at1', 'clip1');
  assert.equal(clip.title, 'Big play');
  assert.equal(clip.duration, 30);
  const dl = await client.getClipDownload('at1', 'broad42', 'clip1');
  assert.equal(dl, 'https://cdn/port.mp4');
  const q = new URL(fetcher.calls[1].url).searchParams;
  assert.equal(q.get('broadcaster_id'), 'broad42');
  assert.equal(q.get('editor_id'), 'broad42');
  // The downloads endpoint takes clip_id (not id) — regression pin for the
  // P8 fix (the old code called /clips/download?id=…, which Twitch rejects).
  assert.equal(q.get('clip_id'), 'clip1');
  assert.equal(q.get('id'), null);
  assert.ok(fetcher.calls[1].url.includes('/helix/clips/downloads?'));
});

test('scopes: clip creation plus the downloads scope (channel:manage:clips)', () => {
  // /helix/clips/downloads requires channel:manage:clips (or
  // editor:manage:clips); without it in the grant, downloads fail even
  // though creation works. Adding it forces existing users to re-consent.
  assert.deepEqual(TWITCH_SCOPES, ['clips:edit', 'channel:manage:clips']);
});

test('store persists records, dedupes clip ids and syncs via the persister', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-'));
  const file = path.join(dir, 'twitch-tokens.json');
  const synced = [];
  const store = createTwitchStore({ file, persister: { sync: (k, v) => synced.push([k, v]) } });
  store.set('u1', { twitchId: 'b1', login: 'chan', accessToken: 'a', refreshToken: 'r', expiresAt: Date.now() + 1e6, clipIds: [] });
  store.addClipId('u1', 'c1'); store.addClipId('u1', 'c2'); store.addClipId('u1', 'c1');
  assert.deepEqual(store.get('u1').clipIds, ['c1', 'c2']);
  const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(onDisk.users.u1.login, 'chan');
  assert.ok(synced.length >= 3 && synced.every(([k]) => k === 'twitch-tokens.json'));
  const reloaded = createTwitchStore({ file });
  assert.equal(reloaded.get('u1').twitchId, 'b1');
  store.delete('u1');
  assert.equal(store.get('u1'), null);
});

test('freshRecord: live token untouched, expired token refreshed and persisted', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-'));
  const store = createTwitchStore({ file: path.join(dir, 't.json') });
  store.set('u1', { twitchId: 'b1', accessToken: 'old', refreshToken: 'rt', expiresAt: Date.now() - 1000, clipIds: [] });
  const fetcher = fakeFetcher([['/oauth2/token', () => ({ body: { access_token: 'new', refresh_token: 'rt2', expires_in: 3600 } })]]);
  const client = createTwitchClient({ ...CFG, fetcher });
  const rec = await freshRecord(client, store, 'u1');
  assert.equal(rec.accessToken, 'new');
  assert.equal(store.get('u1').accessToken, 'new');
  assert.ok(rec.expiresAt > Date.now());
  const again = await freshRecord(client, store, 'u1');
  assert.equal(again.accessToken, 'new');
  assert.equal(fetcher.calls.length, 1); // no second refresh while fresh
});

test('pre-fix tokens: clips:edit-only record lacks the download scope; re-consented record has it', () => {
  assert.equal(hasDownloadScope({ scope: ['clips:edit'] }), false);
  assert.equal(hasDownloadScope({ scope: ['clips:edit', 'channel:manage:clips'] }), true);
  assert.equal(hasDownloadScope({}), false);
  assert.equal(hasDownloadScope(null), false);
});

test('download with a pre-fix token: Helix 403 is tagged TWITCH_DOWNLOAD_SCOPE for the re-consent path', async () => {
  const fetcher = fakeFetcher([['/helix/clips/downloads', () => ({ ok: false, status: 403, body: { status: 403, message: 'Missing scope' } })]]);
  const client = createTwitchClient({ ...CFG, fetcher });
  await assert.rejects(
    () => client.getClipDownload('old-token', 'broad42', 'clip1'),
    (err) => { assert.equal(err.code, 'TWITCH_DOWNLOAD_SCOPE'); assert.equal(err.status, 403); return true; },
  );
});

test('paid-plan gate: free denied, paid and founder allowed', () => {
  assert.equal(twitchClipGate({ isPaid: false }).allowed, false);
  assert.equal(twitchClipGate({ isPaid: true, planName: 'Creator' }).allowed, true);
  assert.equal(twitchClipGate({ isPaid: true, planName: 'Studio Pro' }).tier.name, 'STUDIO PRO');
  assert.equal(twitchClipGate({ isAdmin: true }).tier.name, 'FOUNDER');
});
