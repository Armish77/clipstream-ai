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

## 5. Downstream SSRF: every child socket, not just the first one

The guard proxy was correct, but two real acquisition paths did not use it, so
`--proxy` on the acquisition provider was not containment:

- `server/live.js` resolved stream URLs with `--proxy ''` (proxy explicitly
  disabled) and read `YTDLP_PROXY` while the guard published `YTDLP_PROXY_URL`;
- the live ingest fed yt-dlp-resolved stream URLs straight to ffmpeg, and
  ffprobe probed those URLs itself — separate processes with their own sockets;
- `channelIsLive` used the global `fetch()`, which follows redirects internally
  and ignores proxy environment variables.

Fixes:

- `resolveProxyUrl(env)` is the single resolver (`YTDLP_PROXY_URL`,
  `YTDLP_PROXY`, `VIRACUT_EGRESS_URL`, or fail-closed sentinel). A generic
  ambient `HTTPS_PROXY` is host config, not the guard (D3): children inherit
  it with its `NO_PROXY` pair unchanged.
- When a Clipvoro proxy is configured, `childEgressEnv()` gives children
  `HTTP(S)_PROXY`/`ALL_PROXY` (both cases) and **removes `NO_PROXY`**,
  because a `NO_PROXY` entry is a direct-egress hole around the guard.
  It is passed to every yt-dlp, ffmpeg and ffprobe invocation that can touch a
  URL.
- `fetchGuarded()` resolves and judges every redirect hop, then dials the exact
  address it judged (SNI/certificate checks still use the hostname). Channel
  probes use it instead of `fetch`.
- If the guard cannot start and no operator proxy is configured, the process
  sets `VIRACUT_EGRESS_BLOCKED=1`; children are pointed at a closed loopback
  port, so acquisition fails instead of silently going direct.
- `server/index.js` publishes both proxy variable names.

Live evidence (`node scripts/egress-live-check.mjs`, real sockets, 9/9 passed):

| Check | Result |
|---|---|
| CONNECT to 169.254.169.254 | 403 |
| CONNECT to 127.0.0.1 | 403 |
| plain-HTTP proxy request to 10.0.0.1 | 403 |
| public redirect to metadata (httpbin) | 403 at the redirect hop |
| yt-dlp downloads Big Buck Bunny through the guard | 991,017 bytes |
| ffmpeg fetches a public URL with `childEgressEnv` | succeeds through the guard |
| ffmpeg fetches metadata URL with `childEgressEnv` | refused |
| unavailable guard (closed port) | nothing fetched |

The remote (`ACQUISITION_REMOTE_URL`) provider downloads on another host; its
egress is that host's responsibility and the guard here cannot cover it. This is
documented rather than assumed.

## 6. Wallet recovery hardening

`push-local` used to be allowed whenever the local file was not older than the
database row, which still let a token replace committed balances. Now:

- `push-local` is refused outright in `transactional` mode (database
  authoritative);
- `push-local` is refused whenever the database holds a different **valid**
  snapshot, whatever the timestamps (use `pull-db`);
- `push-local` is only a write when the database has no wallet row; if the
  snapshots are already identical it just verifies and drops the stale marker;
- confirmation tokens are bucketed into 10-minute windows (`CONFIRM_TTL_MS`),
  bound to the inspected local SHA, database SHA and marker version, so they
  expire and cannot be replayed against a later incident;
- every refusal still writes an audit file.

`tests/wallet-recovery.test.mjs` grew from 11 to 15 tests, and the two tests
that asserted the old overwrite behaviour were tightened to assert the refusal.
No assertion was weakened.

## 7. Image dependency compatibility

Static review of the pins against PyPI metadata found a genuine build blocker:
`numpy==2.5.4` requires Python >= 3.12, while `node:22-bookworm-slim` ships
Python 3.11 — `pip install numpy==2.5.4` cannot succeed in that image (no cp311
wheel; a source build needs a compiler the image does not have). `numpy==2.4.0`
is the newest release with a cp311 manylinux wheel and is ABI-compatible with
the `opencv-python-headless==4.14.0.94` abi3 wheel. CI now pins 2.4.0 and adds a
`docker-pins` job that reads the `ARG` values from the Dockerfile and installs
them on Python 3.11, so this class of drift fails a check instead of a deploy.

The Docker image build and container start remain an outstanding gate: no
container runtime is available on this machine and installing one needs
approval. Static pin verification is not equivalent to a successful build.

## 8. Reproducible real-PostgreSQL tests

`tests/wallet-real-postgres.test.mjs` (6 tests) and
`scripts/real-pg-rehearsal.mjs` make the earlier one-off rehearsal permanent.
The suite skips cleanly without `REAL_PG_DATABASE_URL`, runs locally with the
npm-bundled PostgreSQL 17 binaries, and runs in CI against a `postgres:17`
service. Results and the migration/rollback runbook are in
`docs/MIGRATION_REHEARSAL.md`.
