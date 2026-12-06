// Server-side session revocation (Final Mission 4, item 5):
//  - logout stamps revokedBefore on the user record; older tokens die
//  - a fresh login after revocation works
//  - pre-existing tokens without an iat claim stay valid until the
//    user's first revocation (deploying this forces no logouts)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHmac } from 'node:crypto';

process.env.AUTH_SECRET = 'test-secret-for-revocation';
const { createAuthManager } = await import('../server/auth.js');

const sleep = ms => new Promise(r => setTimeout(r, ms));

function makeAuth() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-auth-test-'));
  return createAuthManager(dir, null);
}
function issueToken(auth, user) {
  const res = { cookie: null, setHeader(k, v) { if (k === 'Set-Cookie') this.cookie = v; } };
  auth.setSessionHeader(res, user, { headers: {} });
  const raw = res.cookie.split(';')[0].split('=').slice(1).join('=');
  return decodeURIComponent(raw);
}
function reqWith(token) {
  return { headers: { cookie: `vc_session=${encodeURIComponent(token)}` } };
}
function legacyToken(email) {
  const payload = Buffer.from(JSON.stringify({ email, exp: Date.now() + 30 * 24 * 3600 * 1000 })).toString('base64url');
  const sig = createHmac('sha256', process.env.AUTH_SECRET).update(payload).digest('base64url').slice(0, 32);
  return `${payload}.${sig}`;
}

test('logout revokes earlier tokens; a fresh login works', async () => {
  const auth = makeAuth();
  const user = await auth.registerUser('revoke-me@example.com', 'password-1', 'Rev');
  const token1 = issueToken(auth, user);
  assert.equal(auth.getSessionUser(reqWith(token1))?.email, 'revoke-me@example.com');

  await sleep(5); // revocation must be strictly after the token's iat
  assert.equal(await auth.revokeSessions('revoke-me@example.com'), true);
  assert.equal(auth.getSessionUser(reqWith(token1)), null, 'pre-revocation token must be rejected');

  await sleep(5);
  const user2 = await auth.loginUser('revoke-me@example.com', 'password-1');
  const token2 = issueToken(auth, user2);
  assert.equal(auth.getSessionUser(reqWith(token2))?.email, 'revoke-me@example.com', 'post-revocation login must work');
});

test('legacy tokens (no iat) live until the first revocation, then die', async () => {
  const auth = makeAuth();
  await auth.registerUser('legacy@example.com', 'password-1', 'Leg');
  const old = legacyToken('legacy@example.com');
  assert.equal(auth.getSessionUser(reqWith(old))?.email, 'legacy@example.com', 'no forced logout on deploy');
  await sleep(5);
  await auth.revokeSessions('legacy@example.com');
  assert.equal(auth.getSessionUser(reqWith(old)), null, 'legacy token dies at first revocation');
});

test('revokeSessions on an unknown email is a no-op', async () => {
  const auth = makeAuth();
  assert.equal(await auth.revokeSessions('nobody@example.com'), false);
});
