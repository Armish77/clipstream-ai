# Codex security review — final candidate

WarpFix never reviewed PR #1 and never answered the owner's mentions, and the owner
has declared it not a release requirement. This file is the review packet for
Codex's independent pass.

## Candidate

- PR #1, head branch `codex/clipvoro-consolidated-review` (targets `redesign/clipvoro-v2`).
- Base `redesign/clipvoro-v2` at `4e4b0261f6b3a39920f977f08ad7ded712a594dc`.
- Candidate commit: the tip of the branch that contains this file. The
  `docs/RELEASE_HANDOFF_CONSOLIDATED.md` section for the launch milestone already
  records the launch commit `063eabf`, the docs commit `c611f19`, and this
  audit follow-up.
- Do not review `be96d95`/`3dcc9c7` (the rollback companion); it is tree-identical
  to the earlier candidate and is not the launch candidate.

## Scope

Everything in the PR diff except the deliberately disabled features below. New in
this milestone:

- `render.yaml` launch posture: `CLIPVORO_TRANSACTIONAL_WALLETS=1`,
  `CREDIT_ENFORCEMENT=1`, no `CLIPVORO_WALLET_READ_ONLY`, no `RAZORPAY_*`.
- `server/wallet-mode.js` (explicit mode resolution, invalid combinations refuse
  to serve).
- `server/persist.js` (`walletTransaction`, row lock, `auth-secret.key` mirror,
  `postgresOptions` TLS policy).
- `server/auth.js` (session signing key generation and mirroring).
- `server/billing.js` (`getOrCreateWallet` grant, `reserveExport` hold and
  release, payment gating).
- `server/index.js` registration route (`WALLET_PROVISION_PENDING` response) and
  the startup failure when a transactional mode has no working database.
- `tests/wallet-modes.test.mjs`, `tests/wallet-real-postgres.test.mjs`,
  `tests/release-security.test.mjs`, `tests/acquisition-service.test.mjs`,
  `scripts/real-pg-rehearsal.mjs`.

## Reproduce

```bash
cd <repo>
node --test tests/wallet-modes.test.mjs                 # 11/11
node --test tests/release-security.test.mjs              # 13/13
node --test tests/acquisition-service.test.mjs            # provider-boundary accounting
EMBEDDED_PG_MODULE=<path to embedded-postgres> node scripts/real-pg-rehearsal.mjs  # 16/16
```

The real-PostgreSQL rehearsal needs a throwaway database; it never touches
production data. The launch HTTP evidence is reproduced by starting the server with
`CLIPVORO_TRANSACTIONAL_WALLETS=1`, `CREDIT_ENFORCEMENT=1` and an isolated
`DATABASE_URL`, with `data/users.json`, `data/wallets.json` and
`data/auth-secret.key` absent, and replaying the table in
`docs/RELEASE_HANDOFF_CONSOLIDATED.md` (register → clip → export → download).

## Review focus

1. **Starter credits exactly once.** Wallet id is `u_<sha256(email)[:16]>`; the
   grant is written only when the wallet is absent, inside the wallet row lock and
   the same transaction. Concurrency: ten parallel `getOrCreateWallet` calls across
   two manager instances produce one `bonus` entry.
2. **Failed jobs release reserved credits.** `reserveExport` holds a credit and
   `release()` refunds it without a commit; an empty wallet is refused rather than
   overdrawn; an export that completes spends exactly one credit.
3. **No credit duplication or theft.** Account wallets cannot be named anonymously
   (`WALLET_SIGNIN_REQUIRED`); guest exports need the signed capability bound to
   wallet, source, job and window; media ownership is checked for exports.
4. **Honest failure and no silent ephemeral fallback.** Missing `DATABASE_URL` with
   transactional wallets exits 1; an unreachable database after the account row is
   written answers `503 WALLET_PROVISION_PENDING` with `accountCreated: true`
   instead of a bare failure; an interrupted mirror write sets
   `wallets.pending-sync`, which pauses wallet operations.
5. **Payments disabled.** No gateway keys means `/api/billing/config` reports
   `paymentsEnabled:false` and both create-order and verify refuse; check for any
   path that could mint credits without payment or legitimately earned credit.
6. **TLS and secrets.** `postgresOptions` never disables TLS for a remote host and
   only skips chain verification for a bare private-network hostname; the generated
   session key is mirrored, `AUTH_SECRET` wins when set, and the key is never
   logged.
7. **Path and ownership boundaries** on the export/download routes: exports are
   resolved under the downloads directory, job tokens are compared in constant time,
   and an unowned export is `404` not `200`.

## Out of scope (deliberately disabled)

- Paid purchases (no Razorpay integration; purchases refused).
- Editor Studio.
- Experimental direct-link optimisation (`CLIPVORO_EXPERIMENTAL_DIRECT_LINK`,
  `RENDER_DIRECT_DL_*`).
- V3 work.

## Known and accepted

- Account-row creation and wallet provisioning are two stores: they are
  **recoverable** (idempotent wallet id, `WALLET_PROVISION_PENDING`, sign-in
  finishes provisioning), not a single atomic transaction.
- A hard crash can still roll back the last mirrored write; every store writes its
  local copy synchronously before the mirror, so the database is only needed when
  the ephemeral disk is lost.
- The guest capability key is not mirrored in the hydration list, so a restart
  invalidates outstanding guest capabilities after at most the 2-hour TTL; it can
  never be forged.
