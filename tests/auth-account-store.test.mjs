// P0-1 (Codex): durable account identity.
//
// The account store used to answer `{}` for any read failure, so a corrupt file,
// a half-written mirror or an unreachable database read as "no accounts exist":
// registration for an existing email succeeded and the wallet id derived from
// that email was re-provisioned. These tests pin the fail-closed behaviour, the
// database-authoritative write path, unique normalized identities, and that a
// failed commit leaves both stores untouched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAuthManager } from '../server/auth.js';
import { createPersister } from '../server/persist.js';

process.env.AUTH_SECRET = 'account-store-test-secret-value';

function tempDir(t, label = 'accounts') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `vc-${label}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Minimal pg-pool stand-in. `init()` only needs CREATE TABLE + SELECT; the
// account transaction needs BEGIN / INSERT seed / SELECT FOR UPDATE / UPDATE /
// COMMIT on a connected client.
function stubPool({ failOn = null, row = undefined } = {}) {
  const state = { row, writes: 0, rollbacks: 0 };
  // jsonb round-trips through text, so callers never receive the stored object
  // itself; a rejected transaction must not mutate the stored snapshot.
  const clone = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
  const handle = async (sql, args = []) => {
    const text = String(sql).trim();
    if (failOn && text.startsWith(failOn)) throw new Error(`injected failure: ${failOn}`);
    if (text.startsWith('CREATE TABLE')) return { rows: [] };
    if (text.startsWith('SELECT k, v FROM viracut_state')) return { rows: state.row === undefined ? [] : [{ k: 'users.json', v: clone(state.row) }] };
    if (text.startsWith('INSERT INTO viracut_state')) {
      if (state.row === undefined && args[1]) state.row = JSON.parse(args[1]);
      return { rows: [] };
    }
    if (text.startsWith('SELECT v FROM viracut_state')) return { rows: state.row === undefined ? [] : [{ v: clone(state.row) }] };
    if (text.startsWith('UPDATE viracut_state')) {
      state.writes += 1;
      if (args[1]) state.row = JSON.parse(args[1]);
      return { rows: [] };
    }
    if (text === 'ROLLBACK') { state.rollbacks += 1; return { rows: [] }; }
    return { rows: [] };
  };
  const client = {
    async query(sql, args) { return handle(sql, args); },
    release() {},
  };
  const pool = {
    async connect() {
      if (failOn === 'BEGIN') throw new Error('connect failed');
      return client;
    },
    async query(sql, args) { return handle(sql, args); },
    async end() {},
  };
  return { pool, state };
}

async function managerWithDb(t, options = {}) {
  const dir = tempDir(t);
  const { pool, state } = stubPool(options);
  const persister = createPersister(dir, { pool });
  const ready = await persister.init(['users.json']);
  assert.equal(ready, true);
  return { dir, persister, state, auth: createAuthManager(dir, persister) };
}

test('a corrupt account file fails closed instead of reading as empty', async t => {
  const dir = tempDir(t);
  const file = path.join(dir, 'users.json');
  fs.writeFileSync(file, '{"a@b.test": {broken');
  const auth = createAuthManager(dir);
  await assert.rejects(() => auth.registerUser('new@b.test', 'password-1'), { code: 'ACCOUNT_STORE_UNAVAILABLE' });
  await assert.rejects(() => auth.loginUser('a@b.test', 'password-1'), { code: 'ACCOUNT_STORE_UNAVAILABLE' });
  assert.equal(fs.readFileSync(file, 'utf8'), '{"a@b.test": {broken', 'the damaged store is never overwritten');
});

test('an unreadable account file fails closed', async t => {
  const dir = tempDir(t);
  // A directory where the store file belongs makes readFileSync throw EISDIR,
  // i.e. "unavailable" rather than "empty".
  fs.mkdirSync(path.join(dir, 'users.json'));
  const auth = createAuthManager(dir);
  await assert.rejects(() => auth.registerUser('new@b.test', 'password-1'), { code: 'ACCOUNT_STORE_UNAVAILABLE' });
});

test('a configured database that never initialised fails closed rather than using the file', async t => {
  const dir = tempDir(t);
  const { pool } = stubPool({ failOn: 'CREATE TABLE' });
  const persister = createPersister(dir, { pool });
  assert.equal(await persister.init(['users.json']), false);
  const auth = createAuthManager(dir, persister);
  await assert.rejects(() => auth.registerUser('new@b.test', 'password-1'), { code: 'ACCOUNT_STORE_UNAVAILABLE' });
  assert.equal(fs.existsSync(path.join(dir, 'users.json')), false);
});

test('a failed commit creates nothing and issues no session material', async t => {
  const { dir, auth, state } = await managerWithDb(t, { failOn: 'UPDATE viracut_state', row: {} });
  await assert.rejects(() => auth.registerUser('commit@b.test', 'password-1'), { code: 'ACCOUNT_STORE_UNAVAILABLE' });
  assert.equal(state.writes, 0, 'no write reached the database');
  const file = path.join(dir, 'users.json');
  const onDisk = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '{}';
  assert.equal(onDisk.includes('commit@b.test'), false, 'the account was never recorded locally either');
  assert.equal(state.row['commit@b.test'], undefined, 'the row was never updated');
  assert.equal(auth.getSessionUser({ headers: { cookie: '' } }), null);
});

test('duplicate and differently-cased registrations are refused with one account kept', async t => {
  const { dir, auth, state } = await managerWithDb(t, { row: {} });
  const created = await auth.registerUser('Mixed.Case@B.Test', 'password-1', 'First');
  assert.equal(created.email, 'mixed.case@b.test', 'identity is normalized');
  assert.equal(state.writes, 1, 'the account was committed once');
  await assert.rejects(() => auth.registerUser('mixed.case@b.test', 'password-2'), /already exists/);
  await assert.rejects(() => auth.registerUser('MIXED.CASE@b.test', 'password-2'), /already exists/);
  assert.equal(state.writes, 1, 'a refused duplicate commits nothing');
  assert.ok(fs.existsSync(path.join(dir, 'users.json')));
});

test('sessions are only issued for an account that exists in the store', async t => {
  const { auth } = await managerWithDb(t, { row: {} });
  const user = await auth.registerUser('session@b.test', 'password-1', 'Session');
  const payload = Buffer.from(JSON.stringify({ email: 'session@b.test', iat: Date.now(), exp: Date.now() + 60000 })).toString('base64url');
  const { createHmac } = await import('node:crypto');
  const sig = createHmac('sha256', process.env.AUTH_SECRET).update(payload).digest('base64url').slice(0, 32);
  const cookie = `vc_session=${encodeURIComponent(`${payload}.${sig}`)}`;
  assert.equal(auth.getSessionUser({ headers: { cookie } })?.id, user.id);
  // Same signature, address with no durable record: no session (the old code
  // minted one from the cookie alone).
  const ghost = Buffer.from(JSON.stringify({ email: 'ghost@b.test', iat: Date.now(), exp: Date.now() + 60000 })).toString('base64url');
  const ghostSig = createHmac('sha256', process.env.AUTH_SECRET).update(ghost).digest('base64url').slice(0, 32);
  assert.equal(auth.getSessionUser({ headers: { cookie: `vc_session=${encodeURIComponent(`${ghost}.${ghostSig}`)}` } }), null);
});

test('missing or null authoritative account snapshot refuses registration', async t => {
  for (const missing of [undefined, null]) {
    const { auth, state } = await managerWithDb(t, {row: {}});
    state.row = missing;
    await assert.rejects(() => auth.registerUser('absent@example.invalid', 'password-1'), {status: 503});
    assert.equal(state.writes, 0);
  }
});
