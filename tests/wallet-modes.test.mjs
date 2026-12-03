// V-1/V-2 regression: wallet operating modes.
//
// The release blocker was a manifest that enabled transactional wallets AND
// read-only wallets at once. Read-only short-circuits every write before the
// transaction runs, so the deployment looked durable while all money paths
// returned 503. These tests pin the mode table, the refusal to boot an invalid
// combination, and the absence of an ephemeral-storage fallback.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveWalletMode, assertWalletMode, WalletModeError } from '../server/wallet-mode.js';
import { createPersister } from '../server/persist.js';
import { createBillingManager } from '../server/billing.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const base = { DATABASE_URL: '' };

// getOrCreateWallet may be synchronous (unwrapped manager) or async (it returns
// a promise once wrapped in walletTransaction), so capture either form.
async function captureError(fn) {
  try { await fn(); } catch (error) { return error; }
  throw new Error('expected the wallet operation to fail closed, but it succeeded');
}

test('no flags: local file store, writes allowed', () => {
  const mode = resolveWalletMode({ ...base });
  assert.equal(mode.mode, 'local');
  assert.equal(mode.durable, false);
  assert.equal(mode.writeBlocked, false);
  assert.deepEqual(mode.errors, []);
});

test('read-only alone: containment without any database', () => {
  const mode = resolveWalletMode({ ...base, CLIPVORO_WALLET_READ_ONLY: '1' });
  assert.equal(mode.mode, 'read-only');
  assert.equal(mode.writeBlocked, true);
  assert.equal(mode.durable, false);
});

test('transactional with a database: database-authoritative', () => {
  const mode = resolveWalletMode({ ...base, DATABASE_URL: 'postgres://user@example.test/db', CLIPVORO_TRANSACTIONAL_WALLETS: '1' });
  assert.equal(mode.mode, 'transactional');
  assert.equal(mode.durable, true);
  assert.equal(mode.writeBlocked, false);
});

test('CLIPVORO_TRANSACTIONAL_WALLETS=1 + CLIPVORO_WALLET_READ_ONLY=1 is a conflict (V-1)', () => {
  const mode = resolveWalletMode({ ...base, DATABASE_URL: 'postgres://user@example.test/db', CLIPVORO_TRANSACTIONAL_WALLETS: '1', CLIPVORO_WALLET_READ_ONLY: '1' });
  assert.equal(mode.mode, 'invalid');
  assert.equal(mode.errors[0].code, 'WALLET_MODE_CONFLICT');
  assert.equal(mode.writeBlocked, true);
  assert.throws(() => assertWalletMode({ ...base, DATABASE_URL: 'postgres://user@example.test/db', CLIPVORO_TRANSACTIONAL_WALLETS: '1', CLIPVORO_WALLET_READ_ONLY: '1' }), WalletModeError);
});

test('transactional without DATABASE_URL is incomplete (V-2)', () => {
  const mode = resolveWalletMode({ ...base, CLIPVORO_TRANSACTIONAL_WALLETS: '1' });
  assert.equal(mode.mode, 'invalid');
  assert.equal(mode.errors[0].code, 'WALLET_MODE_INCOMPLETE');
});

test('whitespace-only DATABASE_URL counts as absent', () => {
  const mode = resolveWalletMode({ DATABASE_URL: '   ', CLIPVORO_TRANSACTIONAL_WALLETS: '1' });
  assert.equal(mode.mode, 'invalid');
});

test('flags must be exactly "1": "true"/"yes" do not silently enable durability', () => {
  for (const value of ['true', 'yes', 'on', '0', '']) {
    assert.equal(resolveWalletMode({ ...base, CLIPVORO_TRANSACTIONAL_WALLETS: value }).mode, 'local');
    assert.equal(resolveWalletMode({ ...base, CLIPVORO_WALLET_READ_ONLY: value }).mode, 'local');
  }
});

test('production manifest ships the verified launch posture', () => {
  const manifest = fs.readFileSync(path.join(ROOT, 'render.yaml'), 'utf8');
  const flagValue = key => {
    const match = manifest.match(new RegExp(`- key: ${key}\\s*\\n\\s*value: "?([^"\\n]+)"?`));
    assert.ok(match, `${key} must be declared in render.yaml`);
    return match[1].trim();
  };
  // Launch posture: database-authoritative wallets, no containment. Read-only
  // refuses every wallet write — including the starter grant inside
  // registration, which then created the account and still answered 503 — so
  // it is an emergency brake, never a launch configuration.
  assert.equal(flagValue('CLIPVORO_TRANSACTIONAL_WALLETS'), '1', 'wallets are database-authoritative at launch');
  assert.ok(!/- key: CLIPVORO_WALLET_READ_ONLY/.test(manifest), 'containment must not ship as the launch posture');
  // The posture is only valid WITH a database.
  const withDb = resolveWalletMode({ DATABASE_URL: 'postgres://user@example.test/db', CLIPVORO_TRANSACTIONAL_WALLETS: flagValue('CLIPVORO_TRANSACTIONAL_WALLETS') });
  assert.equal(withDb.mode, 'transactional');
  assert.equal(withDb.durable, true);
  const withoutDb = resolveWalletMode({ DATABASE_URL: '', CLIPVORO_TRANSACTIONAL_WALLETS: flagValue('CLIPVORO_TRANSACTIONAL_WALLETS') });
  assert.equal(withoutDb.mode, 'invalid');
  assert.equal(withoutDb.errors[0].code, 'WALLET_MODE_INCOMPLETE');
});

test('an invalid wallet mode aborts startup instead of serving ephemeral wallets', async () => {
  // resolveWalletMode can only DESCRIBE an invalid mode; the process
  // entrypoint has to refuse to serve one. Without that guard a deployment
  // with the flag but no DATABASE_URL would boot in local file mode and lose
  // every starter credit and purchase on the next restart.
  const { spawn } = await import('node:child_process');
  const env = { ...process.env, VIRACUT_NO_LISTEN: '1', PORT: '0' };
  delete env.DATABASE_URL;
  delete env.CLIPVORO_WALLET_READ_ONLY;
  env.CLIPVORO_TRANSACTIONAL_WALLETS = '1';
  const child = spawn(process.execPath, ['server/index.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += String(chunk); });
  const code = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`server did not exit: ${stderr.slice(-400)}`)); }, 30000);
    child.on('exit', exitCode => { clearTimeout(timer); resolve(exitCode); });
    child.on('error', reject);
  });
  assert.equal(code, 1, 'the process exits non-zero');
  assert.match(stderr, /WALLET_MODE_INCOMPLETE/);
});

test('transactional mode without a pool refuses to initialise and never writes locally', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wallet-mode-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const previous = { T: process.env.CLIPVORO_TRANSACTIONAL_WALLETS, R: process.env.CLIPVORO_WALLET_READ_ONLY, D: process.env.DATABASE_URL };
  process.env.CLIPVORO_TRANSACTIONAL_WALLETS = '1';
  delete process.env.CLIPVORO_WALLET_READ_ONLY;
  process.env.DATABASE_URL = 'postgres://user@example.test/db';
  t.after(() => {
    for (const [key, value] of [['CLIPVORO_TRANSACTIONAL_WALLETS', previous.T], ['CLIPVORO_WALLET_READ_ONLY', previous.R], ['DATABASE_URL', previous.D]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });

  // No pool supplied: the persister must report not-initialised, and the billing
  // manager must fail closed rather than fall back to the local file.
  const persister = createPersister(dir, { pool: null });
  assert.equal(await persister.init(['wallets.json']), false);
  assert.equal(persister.isEnabled(), false);
  assert.equal(persister.walletMode.mode, 'transactional');

  const billing = createBillingManager(dir, persister);
  assert.equal((await captureError(() => billing.getOrCreateWallet('mode-test')))?.code, 'BILLING_STORE_UNAVAILABLE');
  assert.equal(fs.existsSync(path.join(dir, 'wallets.json')), false, 'no ephemeral fallback file was created');
});

test('a transactional mode without the transaction seam refuses to read the local file', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wallet-mode-file-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'wallets.json'), JSON.stringify({ wallets: { 'seeded-wallet': { credits: 9 } } }));

  // Defence in depth: if a persister advertises transactional authority but does
  // not provide walletTransaction, reads must fail closed rather than serve the
  // file that the database is supposed to own.
  const stub = { walletMode: { mode: 'transactional' }, isEnabled: () => true, isConfigured: () => true, fileAvailable: () => true, hasSnapshot: () => false };
  const billing = createBillingManager(dir, stub);
  assert.equal((await captureError(() => billing.getOrCreateWallet('seeded-wallet')))?.code, 'BILLING_STORE_UNAVAILABLE');
});
