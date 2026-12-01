// Twitch EventSub webhook pipeline: HMAC verification, challenge handling,
// replay protection, message-id dedup, stream online/offline state, the
// creator auto-clip toggle, and the (never auto-executed) subscription
// helper — all with synthetic fixtures; no real Twitch calls.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  eventsubConfig, verifyEventSubSignature, createDedupStore, createCreatorStateStore,
  createEventSubHandler, fetchAppAccessToken, subscribeStreamLifecycle,
} from '../server/eventsub.js';

const SECRET = 'test-eventsub-secret-0123456789';

function sign(secret, id, ts, body) {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(id + ts + body).digest('hex');
}

function delivery({ id = 'msg-1', type = 'notification', subType = 'stream.online', event = {}, ts = new Date().toISOString(), secret = SECRET } = {}) {
  const body = JSON.stringify({ subscription: { type: subType }, event, challenge: 'challenge-abc' });
  return {
    headers: {
      'twitch-eventsub-message-id': id,
      'twitch-eventsub-message-timestamp': ts,
      'twitch-eventsub-message-type': type,
      'twitch-eventsub-message-signature': sign(secret, id, ts, body),
    },
    rawBody: body,
  };
}

test('config: inert without a secret, enabled with one', () => {
  assert.equal(eventsubConfig({}).enabled, false);
  assert.equal(eventsubConfig({ TWITCH_EVENTSUB_SECRET: 'short' }).enabled, false);
  assert.equal(eventsubConfig({ TWITCH_EVENTSUB_SECRET: SECRET }).enabled, true);
});

test('signature: valid passes, tampered body / wrong secret / missing prefix fail', () => {
  const ts = new Date().toISOString();
  const body = '{"a":1}';
  const good = sign(SECRET, 'm1', ts, body);
  assert.equal(verifyEventSubSignature({ secret: SECRET, messageId: 'm1', timestamp: ts, rawBody: body, signature: good }), true);
  assert.equal(verifyEventSubSignature({ secret: SECRET, messageId: 'm1', timestamp: ts, rawBody: body + ' ', signature: good }), false);
  assert.equal(verifyEventSubSignature({ secret: 'other-secret-xxxxxxxx', messageId: 'm1', timestamp: ts, rawBody: body, signature: good }), false);
  assert.equal(verifyEventSubSignature({ secret: SECRET, messageId: 'm1', timestamp: ts, rawBody: body, signature: good.slice(7) }), false);
  assert.equal(verifyEventSubSignature({ secret: '', messageId: 'm1', timestamp: ts, rawBody: body, signature: good }), false);
});

test('handler: disabled (no secret) answers 404 and touches no state', () => {
  const events = [];
  const h = createEventSubHandler({ secret: '', stateStore: null, onEvent: e => events.push(e) });
  assert.equal(h.enabled, false);
  const out = h.handle(delivery({ secret: '' }));
  assert.equal(out.status, 404);
  assert.equal(events.length, 0);
});

test('handler: bad signature is 403, nothing is processed', () => {
  const store = createCreatorStateStore({});
  const h = createEventSubHandler({ secret: SECRET, stateStore: store });
  const d = delivery({ event: { broadcaster_user_id: 'b1' } });
  d.headers['twitch-eventsub-message-signature'] = 'sha256=' + '0'.repeat(64);
  assert.equal(h.handle(d).status, 403);
  assert.equal(store.get('b1'), null);
});

test('handler: challenge is echoed only with a valid signature', () => {
  const h = createEventSubHandler({ secret: SECRET, stateStore: createCreatorStateStore({}) });
  const ok = h.handle(delivery({ type: 'webhook_callback_verification' }));
  assert.equal(ok.status, 200);
  assert.equal(ok.body, 'challenge-abc');
  assert.equal(ok.contentType, 'text/plain');
  const bad = delivery({ type: 'webhook_callback_verification', secret: 'wrong-secret-zzzzzzzz' });
  assert.equal(h.handle(bad).status, 403);
});

test('replay protection: a stale timestamp is rejected even with a valid signature', () => {
  const h = createEventSubHandler({ secret: SECRET, stateStore: createCreatorStateStore({}), toleranceSec: 600 });
  const stale = delivery({ ts: new Date(Date.now() - 601_000).toISOString(), event: { broadcaster_user_id: 'b1' } });
  assert.equal(h.handle(stale).status, 403);
  const future = delivery({ id: 'msg-future', ts: new Date(Date.now() + 601_000).toISOString(), event: { broadcaster_user_id: 'b1' } });
  assert.equal(h.handle(future).status, 403);
});

test('dedup: the same message id is processed once, re-delivery acked as duplicate', () => {
  const events = [];
  const store = createCreatorStateStore({});
  const h = createEventSubHandler({ secret: SECRET, stateStore: store, onEvent: e => events.push(e) });
  const d = delivery({ id: 'dup-1', event: { broadcaster_user_id: 'b7', started_at: '2026-12-01T00:00:00Z' } });
  const first = h.handle(d);
  const second = h.handle(d);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(second.duplicate, true);
  assert.equal(events.filter(e => e.kind === 'online').length, 1);
  assert.equal(store.get('b7').online, true);
});

test('online/offline notifications update creator state; unknown types are ignored safely', () => {
  const store = createCreatorStateStore({});
  const h = createEventSubHandler({ secret: SECRET, stateStore: store });
  h.handle(delivery({ id: 'n1', subType: 'stream.online', event: { broadcaster_user_id: 'b9', started_at: '2026-12-01T10:00:00Z' } }));
  assert.deepEqual(
    { online: store.get('b9').online, startedAt: store.get('b9').startedAt },
    { online: true, startedAt: '2026-12-01T10:00:00Z' });
  h.handle(delivery({ id: 'n2', subType: 'stream.offline', event: { broadcaster_user_id: 'b9' } }));
  assert.equal(store.get('b9').online, false);
  const other = h.handle(delivery({ id: 'n3', subType: 'channel.update', event: { broadcaster_user_id: 'b9' } }));
  assert.equal(other.status, 200);
  assert.equal(store.get('b9').online, false);
});

test('creator state store: auto-clip toggle persists alongside live state', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'es-'));
  const file = path.join(dir, 'creators.json');
  const synced = [];
  const store = createCreatorStateStore({ file, persister: { sync: (k, v) => synced.push(k) } });
  store.setAutoClip('b1', true);
  store.setOnline('b1', { startedAt: '2026-12-01T10:00:00Z' });
  const rec = store.get('b1');
  assert.equal(rec.autoClipEnabled, true); // toggle survives an online update
  assert.equal(rec.online, true);
  const reloaded = createCreatorStateStore({ file });
  assert.equal(reloaded.get('b1').autoClipEnabled, true);
  assert.ok(synced.every(k => k === 'twitch-creators.json'));
});

test('dedup store: bounded size and TTL expiry', () => {
  let t = 1_000_000;
  const d = createDedupStore({ maxEntries: 3, ttlMs: 1000, now: () => t });
  assert.equal(d.claim('a'), true);
  assert.equal(d.claim('a'), false);
  d.claim('b'); d.claim('c'); d.claim('d'); // evicts oldest beyond cap
  assert.ok(d.size <= 3);
  t += 2000; // everything expires
  assert.equal(d.claim('b'), true);
});

test('app token + subscription helper: correct Helix calls, 409 treated as already-subscribed', async () => {
  const calls = [];
  const fetcher = async (url, opts = {}) => {
    calls.push({ url: String(url), opts });
    if (String(url).includes('/oauth2/token')) {
      return { ok: true, status: 200, json: async () => ({ access_token: 'app-tok' }) };
    }
    const type = JSON.parse(opts.body).type;
    if (type === 'stream.offline') return { ok: false, status: 409, json: async () => ({ message: 'subscription already exists' }) };
    return { ok: true, status: 202, json: async () => ({ data: [{ id: 'sub-1', status: 'webhook_callback_verification_pending' }] }) };
  };
  const tok = await fetchAppAccessToken({ clientId: 'cid', clientSecret: 'sec', fetcher });
  assert.equal(tok, 'app-tok');
  assert.equal(new URLSearchParams(calls[0].opts.body).get('grant_type'), 'client_credentials');
  const made = await subscribeStreamLifecycle({
    clientId: 'cid', appToken: tok, broadcasterId: 'b42',
    callbackUrl: 'https://clipvoro.net/api/twitch/eventsub', secret: SECRET, fetcher,
  });
  assert.deepEqual(made.map(m => m.type), ['stream.online', 'stream.offline']);
  assert.equal(made[1].status, 'already_exists');
  const subCall = calls[1];
  assert.equal(subCall.url, 'https://api.twitch.tv/helix/eventsub/subscriptions');
  const sentBody = JSON.parse(subCall.opts.body);
  assert.equal(sentBody.condition.broadcaster_user_id, 'b42');
  assert.equal(sentBody.transport.method, 'webhook');
  assert.equal(sentBody.transport.secret, SECRET);
  assert.equal(subCall.opts.headers.Authorization, 'Bearer app-tok');
});

test('revocation is acknowledged and reported, malformed JSON is a 400', () => {
  const events = [];
  const h = createEventSubHandler({ secret: SECRET, stateStore: createCreatorStateStore({}), onEvent: e => events.push(e) });
  const rev = delivery({ type: 'revocation', subType: 'stream.online' });
  assert.equal(h.handle(rev).status, 200);
  assert.equal(events[0].kind, 'revocation');
  const ts = new Date().toISOString();
  const badBody = 'not-json';
  const out = h.handle({
    headers: {
      'twitch-eventsub-message-id': 'bad-1',
      'twitch-eventsub-message-timestamp': ts,
      'twitch-eventsub-message-type': 'notification',
      'twitch-eventsub-message-signature': sign(SECRET, 'bad-1', ts, badBody),
    },
    rawBody: badBody,
  });
  assert.equal(out.status, 400);
});
