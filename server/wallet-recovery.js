// Authoritative recovery for the `wallets.pending-sync` marker.
//
// Why a marker exists: the file-backed store writes wallets.json (fsync + atomic
// rename) and only then pushes the mirror asynchronously. The marker records
// "a local write exists that the database may not have". If the process dies
// between the two, the marker survives and the persister refuses wallet
// operations (fail closed) until a human resolves it.
//
// The rules this module enforces:
//   * the marker is NEVER deleted blindly — only after a reconciliation has
//     been read back from the database and matched;
//   * newer database state is NEVER overwritten — the update is conditional on
//     the row's `updated_at` not having moved past the value we inspected;
//   * payment/credit idempotency survives — we copy the snapshot WHOLE
//     (wallets, usedPayments, adminTx), never re-derive balances;
//   * recovery is idempotent — a second run with no marker is a no-op;
//   * every attempt writes an audit record, including refusals.
//
// Two decisions:
//   push-local  the local file is the source of truth (legacy mirror mode lost
//               its final write) -> write it to the database, verify, drop marker.
//   pull-db     the database is authoritative (transactional mode, or a newer
//               committed row) -> adopt it locally, verify, drop marker.

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { validateWalletSnapshot } from './billing.js';

export const RECOVERY_DECISIONS = Object.freeze(['push-local', 'pull-db']);
export const MARKER_NAME = 'wallets.pending-sync';
const WALLET_KEY = 'wallets.json';
// Clock tolerance between file mtime and database timestamps (different hosts).
const CLOCK_TOLERANCE_MS = 2000;
// A confirmation token authorizes exactly one reconciliation decision, computed
// over the state that was inspected. It is bucketed into fixed time windows so
// it cannot be hoarded and replayed hours later against a different incident.
export const CONFIRM_TTL_MS = 10 * 60_000;

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

function digest(value) {
  return createHash('sha256').update(typeof value === 'string' ? value : stableStringify(value)).digest('hex');
}

function walletCount(snapshot) {
  return snapshot && typeof snapshot.wallets === 'object' && snapshot.wallets ? Object.keys(snapshot.wallets).length : 0;
}

function totalCredits(snapshot) {
  if (!snapshot || !snapshot.wallets) return 0;
  return Object.values(snapshot.wallets).reduce((sum, w) => sum + (Number(w?.credits) || 0), 0);
}

function readLocalState(dataDir, fsImpl = fs) {
  const file = path.join(dataDir, WALLET_KEY);
  let raw = null;
  let mtimeMs = 0;
  try {
    raw = fsImpl.readFileSync(file, 'utf8');
    mtimeMs = fsImpl.statSync(file).mtimeMs;
  } catch (error) {
    if (error.code === 'ENOENT') return { present: false, valid: false, snapshot: null, raw: null, mtimeMs: 0, file };
    return { present: false, valid: false, snapshot: null, raw: null, mtimeMs: 0, file, error: error.message };
  }
  try {
    const snapshot = validateWalletSnapshot(JSON.parse(raw));
    return { present: true, valid: true, snapshot, raw, mtimeMs, file };
  } catch (error) {
    return { present: true, valid: false, snapshot: null, raw, mtimeMs, file, error: error.message };
  }
}

function readMarker(dataDir, fsImpl = fs) {
  const file = path.join(dataDir, MARKER_NAME);
  try {
    const version = fsImpl.readFileSync(file, 'utf8').trim();
    return { present: true, version, file };
  } catch (error) {
    if (error.code === 'ENOENT') return { present: false, version: null, file };
    throw error;
  }
}

async function readDatabaseState(pool) {
  const result = await pool.query('SELECT v, updated_at FROM viracut_state WHERE k = $1', [WALLET_KEY]);
  const row = result.rows?.[0] || null;
  if (!row) return { present: false, valid: false, snapshot: null, updatedAt: null };
  let snapshot;
  try { snapshot = validateWalletSnapshot(row.v); }
  catch (error) { return { present: true, valid: false, snapshot: null, updatedAt: row.updated_at ?? null, error: error.message }; }
  return { present: true, valid: true, snapshot, updatedAt: row.updated_at ?? null };
}

function confirmToken({ decision, localSha, dbSha, markerVersion, window }) {
  return digest([decision, localSha || 'none', dbSha || 'none', markerVersion || 'none', String(window)].join('|')).slice(0, 16);
}

function tokenWindow(nowMs) {
  return Math.floor(nowMs / CONFIRM_TTL_MS);
}

export async function inspectWalletRecovery({ pool, dataDir, fsImpl = fs, now = () => new Date() }) {
  const nowMs = now().getTime();
  const window = tokenWindow(nowMs);
  const windowMs = window * CONFIRM_TTL_MS;
  const confirmationExpiresAt = new Date(windowMs + CONFIRM_TTL_MS).toISOString();
  const marker = readMarker(dataDir, fsImpl);
  const local = readLocalState(dataDir, fsImpl);
  const db = await readDatabaseState(pool);
  const localSha = local.valid ? digest(local.snapshot) : null;
  const dbSha = db.valid ? digest(db.snapshot) : null;
  const same = Boolean(localSha && dbSha && localSha === dbSha);

  const blockers = [];
  if (!marker.present) blockers.push('no pending-sync marker: nothing is awaiting reconciliation');
  if (marker.present && !local.present) blockers.push('local wallets.json is missing');
  if (marker.present && local.present && !local.valid) blockers.push(`local wallet snapshot is invalid (${local.error})`);
  if (marker.present && db.present && !db.valid) blockers.push(`database wallet snapshot is invalid (${db.error})`);
  if (marker.present && db.present && db.updatedAt && CLOCK_TOLERANCE_MS) {
    const dbMs = Date.parse(db.updatedAt);
    if (Number.isFinite(dbMs) && local.present && dbMs > local.mtimeMs + CLOCK_TOLERANCE_MS) {
      blockers.push('database row is newer than the local file: push-local would overwrite newer state');
    }
  }

  return {
    at: new Date().toISOString(),
    dataDir,
    markerPresent: marker.present,
    markerVersion: marker.version,
    local: {
      present: local.present, valid: local.valid, credits: totalCredits(local.snapshot),
      wallets: walletCount(local.snapshot), sha: localSha, mtimeMs: local.mtimeMs, error: local.error || null,
    },
    database: {
      present: db.present, valid: db.valid, credits: totalCredits(db.snapshot),
      wallets: walletCount(db.snapshot), sha: dbSha, updatedAt: db.updatedAt, error: db.error || null,
    },
    identical: same,
    diverged: Boolean(localSha && dbSha && !same),
    blockers,
    // Tokens are valid until this instant; re-inspect to get a fresh one.
    confirmationExpiresAt,
    decisions: {
      'push-local': confirmToken({ decision: 'push-local', localSha, dbSha, markerVersion: marker.version, window }),
      'pull-db': confirmToken({ decision: 'pull-db', localSha, dbSha, markerVersion: marker.version, window }),
    },
  };
}

function writeAudit(dataDir, record, fsImpl = fs) {
  const file = path.join(dataDir, `wallet-recovery-${record.at.replace(/[:.]/g, '-')}.json`);
  fsImpl.writeFileSync(file, JSON.stringify(record, null, 2), { encoding: 'utf8', mode: 0o600 });
  return file;
}

function removeMarkerIfUnchanged(dataDir, expectedVersion, fsImpl = fs) {
  const current = readMarker(dataDir, fsImpl);
  if (!current.present) return 'absent';
  if (expectedVersion && current.version !== expectedVersion) return 'changed';
  fsImpl.rmSync(current.file, { force: true });
  return 'removed';
}

/**
 * Run a reconciliation. Returns an audit record; refuses (rather than guessing)
 * whenever the state is ambiguous.
 */
export async function runWalletRecovery({ pool, dataDir, decision, confirm, fsImpl = fs, now = () => new Date(), walletMode = 'local' }) {
  if (!RECOVERY_DECISIONS.includes(decision)) throw new Error(`Unknown decision "${decision}". Use one of: ${RECOVERY_DECISIONS.join(', ')}.`);
  const report = await inspectWalletRecovery({ pool, dataDir, fsImpl, now });
  const base = {
    at: now().toISOString(), decision, dataDir,
    markerVersion: report.markerVersion,
    walletMode,
    before: { local: report.local, database: report.database },
  };

  const refuse = (reason) => {
    const record = { ...base, result: 'refused', reason };
    record.auditFile = writeAudit(dataDir, record, fsImpl);
    return record;
  };

  if (!report.markerPresent) return refuse('no pending-sync marker: nothing to reconcile');
  if (confirm !== report.decisions[decision]) {
    // Distinguish a stale (expired-window) token from a wrong one so operators
    // know to re-inspect rather than to hunt for a typo.
    const nowMs = now().getTime();
    const window = tokenWindow(nowMs);
    const previous = confirmToken({
      decision,
      localSha: report.local.sha,
      dbSha: report.database.sha,
      markerVersion: report.markerVersion,
      window: window - 1,
    });
    if (confirm === previous) {
      return refuse(`confirmation token expired (valid for ${CONFIRM_TTL_MS / 60000} minutes): re-inspect and pass --confirm ${report.decisions[decision]}`);
    }
    return refuse(`confirmation token mismatch: re-inspect and pass --confirm ${report.decisions[decision]}`);
  }
  if (!report.local.valid) return refuse(`local wallet snapshot is invalid (${report.local.error})`);
  if (report.database.present && !report.database.valid) return refuse(`database wallet snapshot is invalid (${report.database.error})`);

  if (decision === 'push-local') {
    // The database is authoritative whenever transactional wallets are on: a
    // confirmation token must never license replacing committed balances with
    // a local file. Even outside transactional mode, a valid database row that
    // DIFFERS from the local file is a customer-funds decision this tool has no
    // standing to make — pull-db is the safe direction, and a human must
    // reconcile a divergence explicitly.
    if (walletMode === 'transactional') {
      return refuse('database is authoritative in transactional wallet mode; refusing push-local (use pull-db)');
    }
    if (report.database.present && report.database.valid && report.diverged) {
      return refuse('database holds a different valid wallet snapshot; refusing to overwrite committed balances (use pull-db)');
    }
    const dbMs = report.database.updatedAt ? Date.parse(report.database.updatedAt) : NaN;
    if (Number.isFinite(dbMs) && dbMs > report.local.mtimeMs + CLOCK_TOLERANCE_MS) {
      return refuse('database row is newer than the local file; refusing to overwrite newer state (use pull-db)');
    }
    if (report.database.present && report.identical) {
      // Nothing to write: the database already matches. Only the marker is
      // stale, so verify once more and drop it.
      const marker = removeMarkerIfUnchanged(dataDir, report.markerVersion, fsImpl);
      if (marker !== 'removed') return refuse(`snapshots already identical but the marker was ${marker}; manual review required`);
      const record = {
        ...base, result: 'applied',
        after: { local: report.local, database: report.database },
        marker: 'removed; snapshots were already identical',
        auditFile: null,
      };
      record.auditFile = writeAudit(dataDir, record, fsImpl);
      return record;
    }
    // Snapshot the row we are about to condition on (content guard, not clock).
    const guardState = await readDatabaseState(pool);
    if (guardState.present && !guardState.valid) {
      return refuse(`database wallet snapshot is invalid (${guardState.error})`);
    }
    const authoritativeForGuard = guardState.snapshot;

    let client;
    try { client = await pool.connect(); }
    catch (error) { return refuse(`database connection failed: ${error.message}`); }
    let committed = false;
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL lock_timeout = '5s'");
      await client.query('SELECT v FROM viracut_state WHERE k = $1 FOR UPDATE', [WALLET_KEY]);
      const localJson = fsImpl.readFileSync(path.join(dataDir, WALLET_KEY), 'utf8');
      // Conditional write only, guarded by EXACT CONTENT equality against the
      // snapshot this decision was based on. Timestamp equality is unusable
      // here (timestamptz is microsecond-precise, a JS Date is millisecond), and
      // a content guard is stricter anyway: if any writer — including one that
      // committed between inspection and this transaction — changed the row, the
      // WHERE clause matches nothing and we abort instead of clobbering it.
      const update = report.database.present
        ? await client.query(
          `UPDATE viracut_state SET v = $2::jsonb, updated_at = NOW()
             WHERE k = $1 AND v = $3::jsonb`,
          [WALLET_KEY, localJson, JSON.stringify(authoritativeForGuard)],
        )
        : await client.query(
          'INSERT INTO viracut_state (k, v, updated_at) VALUES ($1, $2::jsonb, NOW()) ON CONFLICT (k) DO NOTHING',
          [WALLET_KEY, localJson],
        );
      if (!update || update.rowCount === 0) {
        await client.query('ROLLBACK');
        return refuse('database row changed during recovery; aborting without overwriting');
      }
      await client.query('COMMIT');
      committed = true;
    } catch (error) {
      if (!committed) { try { await client.query('ROLLBACK'); } catch {} }
      return refuse(`recovery write failed: ${error.message}`);
    } finally {
      try { client.release(); } catch {}
    }

    const verify = await inspectWalletRecovery({ pool, dataDir, fsImpl });
    if (!verify.identical) return refuse('post-write verification failed: database does not match the local snapshot');
    const marker = removeMarkerIfUnchanged(dataDir, report.markerVersion, fsImpl);
    if (marker !== 'removed') return refuse(`verification passed but the marker was ${marker}; manual review required`);

    const record = {
      ...base, result: 'applied',
      after: { local: verify.local, database: verify.database },
      marker: 'removed after verified reconciliation',
      auditFile: null,
    };
    record.auditFile = writeAudit(dataDir, record, fsImpl);
    return record;
  }

  // pull-db: adopt the database snapshot locally, then drop the marker.
  if (!report.database.present) return refuse('database has no wallet row to adopt');
  const authoritative = await readDatabaseState(pool);
  if (!authoritative.present || !authoritative.valid) {
    return refuse(`database wallet snapshot became unavailable or invalid (${authoritative.error || 'missing row'})`);
  }
  const target = path.join(dataDir, WALLET_KEY);
  const tmp = `${target}.${digest(base.at).slice(0, 8)}.tmp`;
  try {
    fsImpl.writeFileSync(tmp, JSON.stringify(authoritative.snapshot, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fsImpl.renameSync(tmp, target);
  } catch (error) {
    try { fsImpl.rmSync(tmp, { force: true }); } catch {}
    return refuse(`could not adopt the database snapshot: ${error.message}`);
  }

  const verifyLocal = readLocalState(dataDir, fsImpl);
  if (!verifyLocal.valid || digest(verifyLocal.snapshot) !== digest(authoritative.snapshot)) {
    return refuse('post-write verification failed: local file does not match the database snapshot');
  }
  const marker = removeMarkerIfUnchanged(dataDir, report.markerVersion, fsImpl);
  if (marker !== 'removed') return refuse(`verification passed but the marker was ${marker}; manual review required`);

  const record = {
    ...base, result: 'applied',
    after: { local: { present: true, valid: true, credits: totalCredits(authoritative.snapshot), wallets: walletCount(authoritative.snapshot), sha: digest(authoritative.snapshot) }, database: report.database },
    marker: 'removed after verified reconciliation',
    auditFile: null,
  };
  record.auditFile = writeAudit(dataDir, record, fsImpl);
  return record;
}
