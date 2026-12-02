# Release fixes: wallet modes, recovery, SSRF, reproducibility

Branch `freebuff/v2-release-fixes`, based on `f8d3d88` (`codex/clipvoro-billing-security`).
Nothing here is pushed or deployed; the Codex branch is untouched.

## 1. Wallet operating modes (V-1, V-2)

The blocker: `render.yaml` set `CLIPVORO_TRANSACTIONAL_WALLETS=1` **and**
`CLIPVORO_WALLET_READ_ONLY=1`. The read-only gate rejects every write in
`saveStore()` before the transaction branch runs, so the durable implementation
was never reached and every money path returned 503.

`server/wallet-mode.js` now resolves exactly one mode and refuses contradictions:

| Mode | Required | Behaviour |
|---|---|---|
| `read-only` | `CLIPVORO_WALLET_READ_ONLY=1` | reads served; every mutation 503 (containment) |
| `transactional` | `CLIPVORO_TRANSACTIONAL_WALLETS=1` + `DATABASE_URL` | row lock + single COMMIT; no `wallets.json`; no mirror |
| `local` | neither flag | file store + async mirror (single durable host) |
| `invalid` | both flags, or transactional without `DATABASE_URL` | startup refuses |

Enforcement points:
- `server/index.js` validates the mode before creating the persister and exits
  non-zero on an invalid combination.
- After `persister.init(...)`, a transactional deployment whose pool failed to
  initialise also exits instead of silently writing to ephemeral disk.
- `billing.loadStore()` refuses to read the local file outside a transaction when
  the database is authoritative.
- `render.yaml` keeps `CLIPVORO_WALLET_READ_ONLY=1`, sets
  `CLIPVORO_TRANSACTIONAL_WALLETS=0`, and documents the switch-over procedure.
- `DATABASE_URL` remains a dashboard secret, never a manifest value.

**Read-only containment stays on.** Nothing in this branch weakens it; the
transactional path is verified but not enabled in production configuration.

### V-5 (found only against real PostgreSQL)

`walletTransaction` rejected the missing `viracut_state` row, so a brand-new
database could never seed a wallet: every operation failed closed forever. The
mock always pre-seeded a row, which hid it. Fixed by inserting the empty
snapshot with `ON CONFLICT (k) DO NOTHING` before taking the row lock.

## 2. Wallet recovery (`wallets.pending-sync`, P3)

`server/wallet-recovery.js` + `scripts/wallet-recovery.mjs`. Rules:

- Never deletes the marker blindly: `--confirm <token>` must match the token
  printed by the inspection, and the token changes if state changes.
- Never overwrites newer database state: `push-local` refuses when the row's
  `updated_at` is newer than the local file, and the write itself is guarded by
  exact `v = $3::jsonb` content equality (timestamp equality is unusable at
  microsecond precision and a content guard is stricter anyway).
- Preserves idempotency: the whole snapshot (wallets, `usedPayments`,
  `adminTx`, ledger) moves as one unit; balances are never re-derived.
- Auditable: every attempt — including refusals — writes
  `data/wallet-recovery-<timestamp>.json` (gitignored; contains balances).
- Idempotent: a second run with no marker is a no-op.

Operator flow:

```sh
node scripts/wallet-recovery.mjs                      # inspect, prints decisions
node scripts/wallet-recovery.mjs --push-local --confirm <token>
node scripts/wallet-recovery.mjs --pull-db    --confirm <token>
```

## 3. Downstream SSRF (P4)

`server/egress-guard.js` is a loopback HTTP proxy that every acquisition
connection goes through (`--proxy` for yt-dlp, wired at startup unless
`YTDLP_PROXY_URL` is already set or `VIRACUT_EGRESS_GUARD=off`). On **every**
connection — redirects and fragment fetches included — it resolves the name
itself, refuses if any resolved address is private/loopback/CGNAT/link-local/
multicast/reserved (IPv4 and IPv6, including IPv4-mapped forms), and dials the
address it validated rather than re-resolving, which closes the rebinding gap.
Disabling the guard is explicit and logged.

## 4. Reproducibility (P2)

- The tracked 50-byte `node_modules` file (a broken symlink pointing at
  `/home/hatch/...`) is removed; `node_modules/`, `dist/`, Python caches and
  venvs are ignored. That artifact broke every scratch-copy suite.
- `server/python-runtime.js` replaces the hard-coded
  `C:\clipper\.venv\Scripts\python.exe`: `CLIPSTREAM_PYTHON`, then a repo
  `.venv`, then `python3`/`python`. The Docker image sets `CLIPSTREAM_PYTHON`.
- Dockerfile: removed the duplicate `python3-opencv` apt package, dropped the
  `--pre` nightly acquisition stack, and pinned `yt-dlp==2026.11.23`,
  `yt-dlp-ejs==0.8.0`, `numpy==2.5.4`, `opencv-python-headless==4.14.0.94`.
- `package.json` declares `engines.node: >=22 <25`.
- `.github/workflows/ci.yml`: Node 22 + 24 regression matrix, web build, and a
  security job. Hosted-runner only; no paid services, no database, no deploy.

## 5. Verification

| Check | Result |
|---|---|
| Full suite, Node 24 | 547 tests: 545 pass, 0 fail, 2 skipped (POSIX-only shim) |
| Full suite, Node 22.20.0 (image runtime) | 547 tests: 545 pass, 0 fail, 2 skipped |
| Baseline f8d3d88, same machine | 514 tests: 512 pass, 0 fail, 2 skipped |
| New wallet-mode / recovery / SSRF / bootstrap tests | 33 added, all passing |
| Real PostgreSQL 17 (throwaway, user-space) | 9/9 scenarios |
| `npm run build` | passes |
| Conflicting wallet config | process exits 1 with `WALLET_MODE_CONFLICT` (verified) |
| Transactional without `DATABASE_URL` | process exits 1 with `WALLET_MODE_INCOMPLETE` (verified) |
| Docker image build | NOT run — Docker is unavailable on the verification host |

Real-database evidence: `initdb`/`postgres` from the `@embedded-postgres`
npm package, data directory under the temp folder, no service, no admin, no
production credentials, deleted afterwards.

## 6. Rollback

```sh
# 1. Return to the verified Codex baseline without touching it
git checkout codex/clipvoro-billing-security     # branch is unchanged
# or, from this branch:
git reset --hard f8d3d884fc245825a5212276662fed09f721985c

# 2. Discard this branch entirely
git checkout codex/clipvoro-billing-security
git branch -D freebuff/v2-release-fixes

# 3. Remove the worktree
git worktree remove ../clipvoro-v2-fixes --force
```

Per-change rollback: revert `render.yaml` to the previous pair only if you also
accept the original defect; the database columns are unaffected by every change
here (`viracut_state` is unchanged), so no migration rollback is needed.
