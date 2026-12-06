# Production wallet activation — transactional mode

The release ships with **read-only containment**: `CLIPVORO_WALLET_READ_ONLY=1`,
`CLIPVORO_TRANSACTIONAL_WALLETS=0` (see `render.yaml`). Wallet mutations fail
closed with `503 BILLING_STORE_UNAVAILABLE`. Nothing below is done by this
release; this is the checklist the owner executes, in order, once the
verification in §2 passes. Do not partially apply it: the two flags are
mutually exclusive by design (`server/wallet-mode.js` reports `WALLET_MODE_CONFLICT`
and startup refuses to serve wallet traffic).

## 0. Rules that must not be broken

- Never paste a `DATABASE_URL` (or any part of it) into chat, a commit, a log,
  an issue or a screenshot. Verify its presence, never its value.
- Production database access is not part of this release. Every rehearsal runs
  against synthetic data (`scripts/real-pg-rehearsal.mjs`, embedded PostgreSQL).
- Financial records are never rolled back. A code rollback restores the
  production tree only; `viracut_state` rows stay untouched.

## 1. Prove DATABASE_URL exists without exposing it

The variable is a Render dashboard secret, so the only safe check is presence
and reachability, run **inside** the Render shell:

```sh
# presence only: prints a boolean, never the value
node -e 'console.log("DATABASE_URL present:", Boolean((process.env.DATABASE_URL||"").trim()))'
# connectivity + TLS + encoding, no credentials printed
node -e '
const pg = require("pg");
const { postgresOptions } = require("./server/persist.js");
const c = new pg.Client(postgresOptions(process.env.DATABASE_URL));
c.connect().then(() => c.query("select current_database() as db, version() as v, current_setting(\x27ssl\x27) as ssl"))
 .then(r => { console.log("db ok:", r.rows[0].db); console.log("ssl:", r.rows[0].ssl); })
 .catch(e => { console.log("db refused:", e.code || e.message); process.exitCode = 1; })
 .finally(() => c.end().catch(() => {}));
'
```

Required outcome: `DATABASE_URL present: true`, `db ok: <name>`, `ssl: on`.
`postgresOptions()` enforces `rejectUnauthorized: true` for every non-loopback
host, so a server with an untrusted certificate fails here rather than silently
falling back to cleartext.

## 2. Verify TLS and the connection shape

- Managed providers (Neon, Supabase, RDS): the certificate chain must validate
  against the container's CA bundle (`ca-certificates` is installed in the
  image). If the provider requires a custom CA, it must be added to the image,
  not disabled with `sslmode=require`/`rejectUnauthorized:false`.
- `postgresOptions()` strips `sslmode`, `ssl`, `host`, `hostaddr` and channel
  binding parameters from the URL so `pg` cannot be talked out of the verified
  SSL object. Do not "fix" a connection problem by re-adding them.
- Loopback rehearsals need `?sslmode=disable`; production must not be loopback.

## 3. Validate the legacy snapshot before any cutover

Run the rehearsal against a **copy** of production wallet state (the owner
exports `wallets.json` from the Render disk; never the database, and never with
credentials attached):

```sh
node scripts/real-pg-rehearsal.mjs          # embedded PostgreSQL, synthetic data
node scripts/wallet-recovery.mjs --inspect  # read-only report of the live marker
```

`--inspect` is read-only by contract (asserted in `tests/wallet-recovery.test.mjs`).
It prints the local/database credit totals, wallet counts and whether the
`wallets.pending-sync` marker is present. Confirm:

- [ ] `wallets.pending-sync` is **absent**. If present, reconcile first
      (`--push-local` only when the database has no wallet row; `--pull-db` when
      the database row is authoritative) — the CLI refuses the unsafe cases and
      requires a confirmation token derived from the inspected state.
- [ ] Local and database credit totals agree, or the difference is explained.
- [ ] `usedPayments` (payment idempotency), `adminTx`, `reservations`,
      `webhookEvents`, `refunds`/`refundTx` are all present in the snapshot.

## 4. Migrate the snapshot once, in local mode

Transactional mode never hydrates `wallets.json` from disk, so the database row
must exist **before** the flags flip. The supported path is one boot in the
current (read-only/local) mode with the real `DATABASE_URL` present:

1. Deploy the release with `CLIPVORO_WALLET_READ_ONLY=0`,
   `CLIPVORO_TRANSACTIONAL_WALLETS=0` (local mirror mode) and `DATABASE_URL`
   set. `init()` writes the local snapshot into `viracut_state`
   (`ON CONFLICT DO NOTHING`) and mirrors subsequent writes.
2. Confirm the row:

```sql
select k,
       jsonb_object_keys_count(v->'wallets') as wallets,
       (select sum((w->>'credits')::int) from jsonb_each(v->'wallets') w) as credits,
       jsonb_object_keys_count(v->'usedPayments') as payments,
       updated_at
from viracut_state where k = 'wallets.json';
```

(`jsonb_object_keys_count` is a helper expression; in plain SQL use
`(select count(*) from jsonb_object_keys(v->'wallets'))`.)

- [ ] `wallets` and `credits` match the validated snapshot exactly.
- [ ] `payments` matches the `usedPayments` count — every settled payment keeps
      its idempotency record, so a replayed webhook can never credit twice.
- [ ] `updated_at` is recent and advances after a test write.

## 5. Switch to transactional in one change

Single deploy, one env edit:

```
CLIPVORO_TRANSACTIONAL_WALLETS=1
CLIPVORO_WALLET_READ_ONLY=0        # or remove it entirely
DATABASE_URL=<unchanged dashboard secret>
```

Both edits must land together. `resolveWalletMode()` returns `invalid` for the
conflicting pair and startup refuses wallet traffic with
`WALLET_MODE_CONFLICT`; it also returns `invalid` when transactional is set
without `DATABASE_URL` (`WALLET_MODE_INCOMPLETE`), which is what prevents a
silent fall back to ephemeral disk.

## 6. Post-activation verification (first 15 minutes)

- [ ] `GET /healthz` is 200 and the deployment log shows
      `🗄️  Postgres persistence active`.
- [ ] One free-starter wallet resolves; balance equals the pre-cutover value.
- [ ] One ₹1 test purchase (owner's own payment) credits once; replaying the
      same webhook delivery credits nothing (`duplicate: true`).
- [ ] One export decrements by exactly 1 and the ledger entry appears.
- [ ] The database row's `updated_at` advances on each write and the local
      `wallets.json` is **not** rewritten (transactional mode keeps disk out of
      the path).
- [ ] Kill the app mid-write and confirm the row either shows the old or the new
      balance, never a partial one.

## 7. Monitoring (first 7 days)

- Alert on any `BILLING_STORE_UNAVAILABLE` (503) in the request log — under
  transactional mode it means the database is unreachable or the row lock timed
  out; both must page, not be retried silently.
- Alert on `Persist sync failed` / `Postgres pool connection error`.
- Watch `adminLedger` growth and `usedPayments` count against Razorpay's
  dashboard totals daily.
- Confirm `wallets.pending-sync` never appears (it is a legacy-mode artifact;
  its presence in transactional mode means someone ran a local-mode write).

## 8. Rollback

Two independent rollbacks; use the smallest one that fixes the problem.

**Config rollback (fastest, keeps the release):** set
`CLIPVORO_WALLET_READ_ONLY=1` and `CLIPVORO_TRANSACTIONAL_WALLETS=0`, deploy.
Writes fail closed again; balances are untouched and already-committed payments
remain in `usedPayments`, so nothing can be double-credited afterwards.

**Code rollback:** deploy `codex/clipvoro-final-rollback`, which restores the
exact production tree (`3dcc9c7`). It does **not** touch `viracut_state`, the
wallet snapshot, or any payment record: committed payments and balances stay
authoritative. Then apply the config rollback above if transactional mode was
active, because the restored production code does not run the transactional
path.

Never "roll back" by restoring a `wallets.json` from before the cutover — that
would discard committed purchases.
