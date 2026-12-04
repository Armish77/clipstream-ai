// Wallet operating modes (release-blocker V-1/V-2).
//
// Production previously shipped CLIPVORO_TRANSACTIONAL_WALLETS=1 together with
// CLIPVORO_WALLET_READ_ONLY=1. The read-only gate short-circuits saveStore()
// before the transactional branch, so every wallet write returned 503 while the
// deployment looked like it had durable settlement enabled. Silent,
// self-contradicting configuration is the defect; this module makes the mode
// explicit and refuses combinations that cannot work.
//
// Modes:
//   local         no durability flag: file-backed store plus the asynchronous
//                 PostgreSQL mirror. Correct for a single always-on host with
//                 durable disk. On ephemeral hosting this is the legacy,
//                 at-risk mode and is never selected implicitly by this module.
//   read-only     containment: reads are served, every mutation fails closed
//                 with BILLING_STORE_UNAVAILABLE. This is the shipping posture
//                 until real-database verification passes.
//   transactional database-authoritative: one row lock, one COMMIT, no local
//                 wallets.json fallback and no mirror writes.
//   invalid       a contradictory or incomplete configuration; callers must
//                 refuse to serve wallet traffic (startup fails).

export const WALLET_MODES = Object.freeze(['local', 'read-only', 'transactional', 'invalid']);

function flag(env, name) {
  return String(env?.[name] ?? '').trim() === '1';
}

export function resolveWalletMode(env = process.env) {
  const transactional = flag(env, 'CLIPVORO_TRANSACTIONAL_WALLETS');
  const readOnly = flag(env, 'CLIPVORO_WALLET_READ_ONLY');
  const databaseUrl = String(env?.DATABASE_URL ?? '').trim();
  const hasDatabaseUrl = databaseUrl.length > 0;
  const errors = [];

  if (transactional && readOnly) {
    errors.push({
      code: 'WALLET_MODE_CONFLICT',
      message: 'CLIPVORO_TRANSACTIONAL_WALLETS=1 and CLIPVORO_WALLET_READ_ONLY=1 are mutually exclusive: '
        + 'read-only containment rejects every wallet write before the transactional path runs.',
    });
  }
  if (transactional && !hasDatabaseUrl) {
    errors.push({
      code: 'WALLET_MODE_INCOMPLETE',
      message: 'CLIPVORO_TRANSACTIONAL_WALLETS=1 requires DATABASE_URL; without it wallets would silently '
        + 'fall back to ephemeral local storage.',
    });
  }

  let mode;
  if (errors.length) mode = 'invalid';
  else if (transactional) mode = 'transactional';
  else if (readOnly) mode = 'read-only';
  else mode = 'local';

  return Object.freeze({
    mode,
    transactional,
    readOnly,
    hasDatabaseUrl,
    errors,
    // True only when the database is authoritative for wallet state.
    durable: mode === 'transactional',
    // True when wallet mutations are refused outright.
    writeBlocked: mode === 'read-only' || mode === 'invalid',
  });
}

export class WalletModeError extends Error {
  constructor(errors) {
    const list = Array.isArray(errors) ? errors : [errors];
    super(`Invalid wallet configuration: ${list.map(e => `${e.code} (${e.message})`).join('; ')}`);
    this.name = 'WalletModeError';
    this.code = list[0]?.code || 'WALLET_MODE_INVALID';
    this.status = 503;
    this.errors = list;
  }
}

export function assertWalletMode(env = process.env) {
  const resolved = resolveWalletMode(env);
  if (resolved.mode === 'invalid') throw new WalletModeError(resolved.errors);
  return resolved;
}
