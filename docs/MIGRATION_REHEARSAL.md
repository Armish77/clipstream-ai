# Wallet migration rehearsal and rollback (before enabling transactional wallets)

Production runs **read-only containment** (`CLIPVORO_WALLET_READ_ONLY=1`,
`CLIPVORO_TRANSACTIONAL_WALLETS=0`). This document is the exact sequence to move
to database-authoritative wallets, and how to get back. Do not enable
transactional wallets until every check below passes against the real
production database.

## 0. Rehearse first, for free, locally

The rehearsal suite is permanent and needs no paid service and no Docker:

```bash
npm i --prefix /tmp/cv2-pg embedded-postgres@17.12.0-beta.19   # once, outside the repo
EMBEDDED_PG_MODULE=/tmp/cv2-pg/node_modules/embedded-postgres \
  node scripts/real-pg-rehearsal.mjs
```

It starts a throwaway PostgreSQL 17 on loopback, runs
`tests/wallet-real-postgres.test.mjs`, and deletes the data directory. CI runs
the same file against a `postgres:17` service (job `Real PostgreSQL wallet
rehearsal`).

Covered by that suite:

| Scenario | Evidence |
|---|---|
| Fresh database bootstraps (V-5) | starter credits granted, no fail-closed |
| Starter credits across restarts | granted once, one bonus history entry |
| Concurrent grants, one idempotency id | exactly one application |
| Concurrent settlements | exactly the funded count succeeds, balance never negative |
| Competing row lock | 5 s `lock_timeout`, `BILLING_STORE_UNAVAILABLE`, no partial write |
| Legacy `wallets.json` migration | whole snapshot (wallets, `usedPayments`, `adminTx`, `reservations`) |
| Rollback hydration | committed balance and payment records come back to the file |

## 1. Pre-flight (production, read-only posture still on)

1. Confirm the deployed image is the release candidate (commit SHA in
   `docs/RELEASE_HANDOFF_v2.md`).
2. Confirm `DATABASE_URL` exists as a dashboard secret and points at the
   production Neon database with TLS. Never paste it into `render.yaml`, chat or
   logs. `postgresOptions()` requires TLS for non-loopback hosts.
3. Capture the current wallet state **without writing**:
   ```bash
   # runs against whatever DATABASE_URL is configured in the shell you use
   node -e "import('./server/wallet-recovery.mjs').then(async m => {
     const pg = (await import('pg')).default;
     const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
     console.log(JSON.stringify(await m.inspectWalletRecovery({ pool, dataDir: process.env.VIRACUT_DATA_DIR || 'data' }), null, 2));
     await pool.end();
   })"
   ```
   Record `local.sha`, `database.sha`, credit totals and wallet counts. No
   writes are performed by inspection.
4. Confirm there is no `data/wallets.pending-sync` marker. If there is one, stop
   and reconcile it (section 4) before any migration.

## 2. Rehearsal against a copy (never production data)

Restore a database dump or a copy of `wallets.json` into the local rehearsal
database, then run the migration test's three steps by hand:

```bash
# 1) import the file once (local mode, database present)
DATABASE_URL="postgres://postgres:postgres@127.0.0.1:55432/postgres?sslmode=disable" \
CLIPVORO_TRANSACTIONAL_WALLETS=0 node -e "
  import('./server/persist.js').then(async ({ createPersister }) => {
    const p = createPersister('data'); console.log('init', await p.init(['wallets.json'])); await p.close();
  })"

# 2) read it back in transactional mode and compare balances/payment ids
DATABASE_URL="postgres://...&sslmode=disable" CLIPVORO_TRANSACTIONAL_WALLETS=1 \
  node -e "import('./server/billing.js').then(async ({ createBillingManager }) => { /* compare */ })"
```

Compare, and only proceed on an exact match:

- every wallet id and credit balance;
- `usedPayments` keys (payment idempotency: a lost key can double-credit);
- `adminTx` keys (admin grant idempotency);
- pending reservations;
- no wallet received a second starter-credit history entry.

## 3. Switch-over (one change, same deploy)

1. Ensure the migration import (step 2, step 1) has already run against the
   production database **while still in read-only/local mode** — the import is
   `INSERT … ON CONFLICT DO NOTHING`, so it can never overwrite an existing row.
2. In the Render dashboard, in this order:
   - set `CLIPVORO_TRANSACTIONAL_WALLETS=1`;
   - **remove** `CLIPVORO_WALLET_READ_ONLY` (or set it to `0`);
   - leave `DATABASE_URL` in place.
   Setting both flags makes the mode `invalid` and the process exits at startup
   with `WALLET_MODE_CONFLICT` — that is the guard working, not a crash.
3. Deploy. Watch the boot log for:
   - `Postgres persistence active (viracut_state hydrated)`;
   - `🛡️  Egress guard active on http://127.0.0.1:<port>`;
   - no `Wallet mirror has an unconfirmed local write`.
   Any of `WALLET_MODE_CONFLICT` / `WALLET_MODE_INCOMPLETE` means the deployment
   is refusing to serve wallets: fix the variables, do not work around them.
4. Post-deploy verification (read-only inspection again, then one real
   micro-transaction in a test account only if the operator authorises it).

## 4. Rollback

Rollback is safe in either direction because the database row is the same
snapshot format the file store uses.

**Fast rollback (no data movement):** set `CLIPVORO_TRANSACTIONAL_WALLETS=0` and
`CLIPVORO_WALLET_READ_ONLY=1` in one change and redeploy. Reads keep working from
the local file mirrored from the last committed database snapshot; writes are
contained (503) rather than lost.

**Data rollback (file must be rehydrated):** with `DATABASE_URL` still set and
transactional mode off, start the app once with local mode: `persister.init`
writes `wallets.json` from the database row (verified by the rehearsal suite,
"legacy wallets.json migrates whole and rollback hydrates it back"). Then set
read-only containment.

**Pending-sync marker rollback:** if the process died between the local write
and the mirror write, `data/wallets.pending-sync` exists and wallet operations
fail closed. Reconcile with the CLI — never delete the marker by hand:

```bash
node scripts/wallet-recovery.mjs                  # inspect: prints both SHAs, credits, blockers, tokens
node scripts/wallet-recovery.mjs --pull-db --confirm <token>   # database authoritative (preferred)
node scripts/wallet-recovery.mjs --push-local --confirm <token> # only when the database has NO wallet row
```

Rules the tool now enforces:

- tokens expire after 10 minutes and are bound to the inspected state; replay
  against a different incident is refused;
- in `transactional` mode `--push-local` is refused outright (database is
  authoritative);
- `--push-local` is refused whenever the database holds a **different valid**
  snapshot, regardless of timestamps — committed balances are never replaced by
  a local file;
- the marker is removed only after a read-back verification, and every attempt
  (including refusals) writes an audit file `data/wallet-recovery-<ts>.json`.

## 5. What is still required before production wallet writes

- A verified production `DATABASE_URL` (dashboard secret) and one successful
  rehearsal import against a **copy** of production wallet state.
- One real acquisition run on the deployed image (it proves the Python stack and
  the egress guard work on the host, not only locally).
- A successful `docker build` + container start on a machine with a container
  runtime (see `docs/RELEASE_HANDOFF_v2.md`, "Outstanding gates").
