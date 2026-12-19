import fs from 'fs';
import path from 'path';
import { randomBytes } from 'crypto';
import pg from 'pg';
import { validateWalletSnapshot } from './billing.js';
import { createExportArchive } from './export-archive.js';
import { resolveWalletMode } from './wallet-mode.js';

const { Pool } = pg;

export function postgresOptions(connectionString) {
  let url;
  try { url = new URL(connectionString); }
  catch { throw new Error('Invalid PostgreSQL configuration.'); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname) throw new Error('Invalid PostgreSQL configuration.');
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  // Certificate verification needs an identity a public CA can vouch for. A bare
  // hostname (no dot) is a private-network name: Render's internal Postgres URL
  // is `dpg-xxxxxxxx-a` with no `sslmode`, its TLS certificate is self-signed, and
  // Render documents that internal connections do not support verify-ca/verify-full.
  // Forcing verification there makes the service exit 1 at boot instead of
  // connecting, so the session is still encrypted but not chain-verified. Every
  // dotted host (Neon, an external Render URL) keeps full verification.
  const verifiableIdentity = url.hostname.includes('.');
  const ssl = loopback && url.searchParams.get('sslmode') === 'disable'
    ? false
    : { rejectUnauthorized: verifiableIdentity };
  // The pg URL parser otherwise replaces the supplied SSL object.
  for (const key of ['sslmode', 'ssl', 'sslcert', 'sslkey', 'sslrootcert', 'uselibpqcompat', 'channel_binding', 'host', 'hostaddr']) url.searchParams.delete(key);
  return { connectionString: url.href, ssl, enableChannelBinding: Boolean(ssl) };
}

// Durability notes (MM-1201/1202 audit):
// - Local JSON files are the primary store; Neon (viracut_state) is a
//   mirror that rehydrates the disk on boot. Hydration below writes
//   atomically (tmp + rename), so a crash mid-hydrate can no longer
//   leave a torn file that readers would treat as "empty".
// - sync() is fire-and-forget at every call site. Two hazards are fixed
//   here: (1) concurrent syncs of the SAME file could complete out of
//   order in Postgres, letting an older snapshot overwrite a newer one
//   (last-FINISHER-wins) — syncs are now serialized per file; (2) the
//   shutdown path used to close the pool without waiting for in-flight
//   syncs, silently dropping the most recent writes from the mirror —
//   close() now drains pending syncs first.
// - Residual risk, by design: a hard crash (SIGKILL / power loss) can
//   still lose the last in-flight mirror write. Every store writes its
//   local disk copy synchronously BEFORE calling sync(), so the mirror
//   only matters when the disk itself is lost (ephemeral-disk restart),
//   in which case at most the final moments of state can roll back.
// `options.pool` is a test seam: production passes nothing and gets a
// real pg Pool from DATABASE_URL.
export function createPersister(dataDir, options = {}) {
  const dbUrl = String(process.env.DATABASE_URL || '').trim();
  let pool = options.pool || null;
  let ready = false;
  const unavailable = new Set();
  const hydrated = new Set();
  const walletMarker = path.join(dataDir, 'wallets.pending-sync');

  // V-1: the mode is resolved once, explicitly. An invalid combination is not
  // "transactional but blocked" — it is a configuration error the caller must
  // surface and refuse to serve with.
  const walletMode = resolveWalletMode(process.env);
  const transactionalWallets = walletMode.mode === 'transactional';
  const walletUnavailable = () => Object.assign(new Error('Wallet storage is temporarily unavailable.'), {
    code: 'BILLING_STORE_UNAVAILABLE', status: 503,
  });

  const stateUnavailable = () => Object.assign(new Error('Persistent storage is temporarily unavailable.'), {
    code: 'PERSIST_STORE_UNAVAILABLE', status: 503,
  });

  // One locked row transaction, shared by the wallet ledger and the account
  // store. Both rely on the same guarantees: a seeded row, a row lock so two
  // writers cannot interleave, and a single COMMIT so a rejected mutation leaves
  // the stored snapshot untouched.
  async function stateTransaction(file, seed, operation) {
    if (!pool || !ready || unavailable.has(file)) throw stateUnavailable();
    let client;
    try { client = await pool.connect(); }
    catch { throw stateUnavailable(); }
    let committed = false;
    let discard = false;
    async function query(sql, parameters) {
      try { return await client.query(sql, parameters); }
      catch { discard = true; throw stateUnavailable(); }
    }
    try {
      await query('BEGIN');
      await query('SET LOCAL synchronous_commit = on');
      await query("SET LOCAL lock_timeout = '5s'");
      if (file !== 'users.json') await query(
        'INSERT INTO viracut_state (k, v) VALUES ($1, $2::jsonb) ON CONFLICT (k) DO NOTHING',
        [file, JSON.stringify(seed)],
      );
      const result = await query('SELECT v FROM viracut_state WHERE k = $1 FOR UPDATE', [file]);
      if (!result.rows.length) throw stateUnavailable();
      const transaction = { snapshot: result.rows[0]?.v, dirty: false, query };
      const value = await operation(transaction);
      if (transaction.dirty) {
        await query('UPDATE viracut_state SET v = $2::jsonb, updated_at = NOW() WHERE k = $1',
          [file, JSON.stringify(transaction.snapshot)]);
      }
      await query('COMMIT');
      committed = true;
      return value;
    } finally {
      if (!committed) {
        try { await client.query('ROLLBACK'); } catch { discard = true; }
      }
      client.release(discard);
    }
  }

  async function walletTransaction(operation) {
    try {
      // V-5 (found only against real PostgreSQL): a brand-new database has no
      // wallet row, and validateWalletSnapshot(undefined) used to make every
      // wallet operation fail closed forever. The seed never overwrites a row.
      return await stateTransaction('wallets.json', { wallets: {} }, async transaction => {
        let snapshot;
        try { snapshot = validateWalletSnapshot(transaction.snapshot); }
        catch { throw walletUnavailable(); }
        transaction.snapshot = snapshot;
        const value = await operation(transaction);
        if (transaction.dirty) {
          try { validateWalletSnapshot(transaction.snapshot); }
          catch { throw walletUnavailable(); }
        }
        return value;
      });
    } catch (err) {
      if (err?.code === 'PERSIST_STORE_UNAVAILABLE') throw walletUnavailable();
      throw err;
    }
  }

  function beginWalletWrite() {
    if (!pool) return null;
    const version = randomBytes(16).toString('hex');
    const temporary = walletMarker + '.' + version;
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(temporary, version, { mode: 0o600, flag: 'wx', flush: true });
      fs.renameSync(temporary, walletMarker);
      return version;
    } finally { fs.rmSync(temporary, { force: true }); }
  }

  if (!pool && dbUrl) {
    pool = new Pool({
      ...postgresOptions(dbUrl),
      max: 3,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 5000,
    });
    pool.on('error', () => console.warn('Postgres pool connection error.'));
  }

  async function init(files = []) {
    // V-2: a transactional deployment without a working pool must never look
    // initialised — otherwise billing would fall back to ephemeral storage.
    if (!pool) return false;
    try {
      if (files.includes('wallets.json')) {
        try {
          fs.lstatSync(walletMarker);
          unavailable.add('wallets.json');
          console.warn('Wallet mirror has an unconfirmed local write. Reconcile before enabling wallet operations.');
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      await pool.query(`
        CREATE TABLE IF NOT EXISTS viracut_state (
          k TEXT PRIMARY KEY,
          v JSONB NOT NULL,
          updated_at TIMESTAMPTZ DEFAULT NOW()
        )
      `);
      const res = await pool.query('SELECT k, v FROM viracut_state');
      const byKey = new Map(res.rows.map((r) => [r.k, r.v]));
      if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

      for (const file of files) {
        if (unavailable.has(file)) continue;
        if (transactionalWallets && file === 'wallets.json') continue;
        const target = path.join(dataDir, file);
        if (byKey.has(file)) {
          const val = byKey.get(file);
          if (file === 'wallets.json') {
            try { validateWalletSnapshot(val); }
            catch {
              unavailable.add(file);
              console.warn('Wallet mirror snapshot is invalid. Local wallet state was preserved.');
              continue;
            }
          }
          const content = file.endsWith('.key')
            ? String(val?.secret || '')
            : JSON.stringify(val, null, 2);
          if (content) {
            const tmp = `${target}.${randomBytes(4).toString('hex')}.tmp`;
            try {
              fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
              fs.renameSync(tmp, target);
            } finally { fs.rmSync(tmp, { force: true }); }
            hydrated.add(file);
          }
        } else if (fs.existsSync(target)) {
          try {
            const raw = fs.readFileSync(target, 'utf8');
            const payload = file.endsWith('.key') ? { secret: raw.trim() } : JSON.parse(raw);
            if (file === 'wallets.json') validateWalletSnapshot(payload);
            await pool.query(
              'INSERT INTO viracut_state (k, v) VALUES ($1, $2::jsonb) ON CONFLICT (k) DO NOTHING',
              [file, JSON.stringify(payload)]
            );
            hydrated.add(file);
          } catch (error) {
            if (file === 'wallets.json' || file === 'users.json') throw error;
          }
        } else if (file === 'users.json') {
          const wallets = byKey.get('wallets.json')?.wallets || {};
          if (Object.keys(wallets).some(id => id.startsWith('u_'))) throw stateUnavailable();
          await pool.query("INSERT INTO viracut_state (k,v) VALUES ($1,$2::jsonb) ON CONFLICT DO NOTHING", [file, "{}"]);
        }
      }
      ready = true;
      console.log('🗄️  Postgres persistence active (viracut_state hydrated)');
      return true;
    } catch (err) {
      console.warn('Postgres persistence unavailable. Configured wallet storage is paused.');
      return false;
    }
  }

  // Per-file promise chains: a later sync of the same file never starts
  // its query until the earlier one has settled, so the mirror can never
  // regress to an older snapshot of that file. Different files still
  // sync in parallel.
  const chains = new Map();
  const pending = new Set();

  function sync(file, value, walletVersion = null) {
    if (!pool || !ready || unavailable.has(file) || (transactionalWallets && file === 'wallets.json')) return;
    hydrated.add(file);
    const payload = file.endsWith('.key') ? { secret: String(value || '').trim() } : value;
    const prev = chains.get(file) || Promise.resolve();
    const run = prev.then(() => {
      if (unavailable.has(file)) return;
      return pool.query(
        'INSERT INTO viracut_state (k, v, updated_at) VALUES ($1, $2::jsonb, NOW()) ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v, updated_at = NOW()',
        [file, JSON.stringify(payload)]
      ).then(() => {
        if (file === 'wallets.json' && walletVersion && fs.readFileSync(walletMarker, 'utf8') === walletVersion) {
          fs.unlinkSync(walletMarker);
        }
      });
    }).catch(() => {
      if (file === 'wallets.json') unavailable.add(file);
      console.warn('Persist sync failed for', file);
    });
    chains.set(file, run);
    pending.add(run);
    run.finally(() => pending.delete(run));
  }

  async function close() {
    // Drain in-flight mirror writes before ending the pool, so a clean
    // shutdown never drops the most recent state from Neon.
    if (pending.size) await Promise.allSettled([...pending]);
    if (pool) await pool.end().catch(() => {});
  }

  return {
    exportArchive: createExportArchive(pool),
    init, sync, close, beginWalletWrite, walletMode, walletTransaction: transactionalWallets ? walletTransaction : null, isEnabled: () => Boolean(pool && ready),
    // Accounts are database-authoritative whenever a database is configured —
    // independent of the wallet mode, because a lost or truncated users.json
    // used to read as "no accounts" and let a re-registration claim an email.
    accountTransaction: pool ? (operation => stateTransaction('users.json', {}, operation)) : null,
    isConfigured: () => Boolean(pool),
    fileAvailable: file => !pool || (ready && !unavailable.has(file)),
    hasSnapshot: file => hydrated.has(file),
  };
}
