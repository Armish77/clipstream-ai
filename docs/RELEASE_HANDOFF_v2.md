# Clipvoro V2 — release-candidate handoff

Status: **release candidate ready for review; production wallet writes remain
NO-GO.** Nothing is pushed, merged or deployed. No production database was
contacted, no secret was read, no paid service or system-level package was
installed.

## 1. Commits

| What | Value |
|---|---|
| Release-candidate code commit (this document is the only later addition) | `b75de49e3f826ba30710a8ae964ab606ff5929d0` |
| Branch | `freebuff/v2-release-fixes` (isolated worktree `scratch/clipvoro-v2-fixes`) |
| Base commit | `f8d3d884fc245825a5212276662fed09f721985c` |
| Previous candidate (kept) | `b2e4e50bc80de05209109b609f8f0ac0b92b805d` |
| Worktree state at handoff | clean (`git status --porcelain` empty) |

Note on the original checkout: `scratch/clipstream-ai` is no longer at the base
commit — it is on branch `codex/hd-export-reliability` at `8f210c4` with
pre-existing uncommitted changes (`server/acquisition.js`, `server/index.js`,
`tests/acquisition.test.mjs`, `tests/regression.test.mjs`). This mission did not
create or touch those changes; all work lives in the isolated worktree.

## 2. Files changed in this round

| File | Change |
|---|---|
| `server/egress-guard.js` | `resolveProxyUrl`, `childEgressEnv`, `fetchGuarded`, fail-closed guard start |
| `server/live.js` | removed `--proxy ''`, shared proxy resolution, guarded children and probes, retried segment cleanup |
| `server/index.js` | publishes `YTDLP_PROXY_URL` + `YTDLP_PROXY` + `VIRACUT_EGRESS_URL`, fails closed when the guard cannot start |
| `server/wallet-recovery.js` | database-authoritative `push-local`, token expiry, identical-snapshot no-op |
| `scripts/wallet-recovery.mjs` | passes the resolved wallet mode, prints expiry |
| `scripts/real-pg-rehearsal.mjs` | new: throwaway embedded PostgreSQL 17 runner |
| `scripts/egress-live-check.mjs` | new: 9 live egress checks against real sockets |
| `tests/wallet-real-postgres.test.mjs` | new: 6 real-PostgreSQL scenarios |
| `tests/egress-guard.test.mjs` | +5 tests (child env, guarded fetch, redirect rejection, bypass regression) |
| `tests/wallet-recovery.test.mjs` | +4 tests, 2 tightened from "overwrites" to "refuses" |
| `Dockerfile` | numpy 2.4.0 (was 2.5.4, which needs Python ≥3.12) |
| `.github/workflows/ci.yml` | real-PostgreSQL job, Dockerfile pin job, numpy pin |
| `.warpfix.yaml` | added bare `v3`, `production`, `editor-studio` repair exclusions |
| `docs/RELEASE_FIXES_wallet_ssrf.md` | sections 5–8 |
| `docs/MIGRATION_REHEARSAL.md` | new: rehearsal, switch-over, rollback runbook |
| `docs/WARPFIX_REVIEW_CHECKLIST.md` | new: PR review checklist |

## 3. Technical changes and rationale

1. **Egress containment covered only one provider.** The guard proxy itself was
   correct, but `server/live.js` ran yt-dlp with `--proxy ''` and read a
   different variable (`YTDLP_PROXY`) than the guard published
   (`YTDLP_PROXY_URL`); the live ingest handed yt-dlp-resolved URLs to ffmpeg and
   ffprobe, each with its own unguarded socket; channel probes used global
   `fetch`, which follows redirects internally and ignores proxy variables.
   Now one resolver feeds `--proxy`, and `childEgressEnv()` supplies
   `HTTP(S)_PROXY`/`ALL_PROXY` (both cases) to every media child, stripping
   `NO_PROXY`. `fetchGuarded` validates each redirect hop and dials the judged
   address. Guard failure sets `VIRACUT_EGRESS_BLOCKED=1`, which points children
   at a closed port: acquisition fails rather than going direct.
2. **Recovery could still rewrite committed balances.** `push-local` was allowed
   whenever the local file was not older than the row. It is now refused in
   transactional mode and whenever a valid database snapshot differs, whatever
   the timestamps; identical snapshots only drop the stale marker. Confirmation
   tokens are bucketed into 10-minute windows bound to the inspected SHAs and
   marker version, so they expire and cannot be replayed against a new incident.
3. **Bounded live stop leaked an unhandled rejection.** Cleanup ran in a floating
   promise and hit `EBUSY` on Windows (ffmpeg still holding the just-closed
   segment), which is a process-killing unhandled rejection in production.
   Cleanup now retries briefly and never rejects.
4. **The image could not install its own pins.** `numpy==2.5.4` requires Python
   ≥3.12 but `node:22-bookworm-slim` ships 3.11 (no cp311 wheel). Pinned 2.4.0
   (cp311 manylinux wheel, ABI-compatible with the abi3 OpenCV wheel) and added a
   CI job that installs the Dockerfile `ARG` pins on Python 3.11.
5. **The rehearsal was a one-off script.** It is now
   `tests/wallet-real-postgres.test.mjs` + `scripts/real-pg-rehearsal.mjs`, and
   runs in CI against `postgres:17`.

## 4. Full regression results

Both runtimes, complete suite, `node --test --test-concurrency=1 tests/*.test.mjs`:

| Runtime | Tests | Pass | Fail | Skipped |
|---|---|---|---|---|
| Node 24.21.0 | 562 | 554 | 0 | 8 |
| Node 22.20.0 | 562 | 554 | 0 | 8 |

Logs: `logs/suite-node24.log`, `logs/suite-node22.log`.

Skipped (8, all expected and reported):

- 6 × `tests/wallet-real-postgres.test.mjs` — needs `REAL_PG_DATABASE_URL`
  (runs in the dedicated CI job and locally via the rehearsal script; results
  below).
- 2 × `tests/acquisition-service.test.mjs` — POSIX-only python shim, cannot run
  on Windows; these run in CI on Ubuntu.

Web build: `npm run build` exit 0 (`logs/build-web.log`).

## 5. Real PostgreSQL integration results

`EMBEDDED_PG_MODULE=<install>/embedded-postgres node scripts/real-pg-rehearsal.mjs`
→ **6/6 passed** against PostgreSQL 17.12 (npm-bundled binaries, temp data dir,
loopback, no Docker, no cost):

1. fresh database bootstraps instead of failing closed (V-5 regression);
2. starter credits granted once across restarts;
3. concurrent grants with one idempotency id apply exactly once;
4. concurrent settlements never overdraw the balance;
5. a competing row lock hits the 5 s `lock_timeout`, returns
   `BILLING_STORE_UNAVAILABLE`, leaves no partial write;
6. legacy `wallets.json` migrates whole (balances, `usedPayments`, `adminTx`,
   reservations) and rollback hydrates it back.

Log: `logs/real-postgres.log`. Duplicate Razorpay webhook settlement and
refund idempotency are covered by the mocked suites
(`tests/payment-webhook.test.mjs`, `tests/refunds.test.mjs`); they are not
re-run against a live gateway (would require credentials and real money).

## 6. SSRF and live acquisition evidence

`CLIPSTREAM_PYTHON=<venv python> node scripts/egress-live-check.mjs` → **9/9**:

| Check | Observed |
|---|---|
| CONNECT to `169.254.169.254:80` | 403 |
| CONNECT to `127.0.0.1:7860` | 403 |
| plain-HTTP proxy request to `10.0.0.1` | 403 |
| public redirect (httpbin) to metadata | 403 at the redirect hop |
| yt-dlp downloads Big Buck Bunny through the guard | success, 991,017 bytes |
| ffmpeg fetch of a public URL with `childEgressEnv` | success through the guard |
| ffmpeg fetch of the metadata URL with `childEgressEnv` | refused |
| unavailable guard (closed port) | nothing fetched |

Coverage of every acquisition entry point: local yt-dlp provider (proxy flag +
child env), live `-g` resolution and live ingest (proxy flag + child env),
ffprobe probes, channel-liveness probes (`fetchGuarded`), fragmented/segmented
downloads (yt-dlp routes fragments through the proxy; ffmpeg muxing is local).
The remote provider (`ACQUISITION_REMOTE_URL`) downloads on another host: that
host's egress is out of reach of this guard and must be configured there.

## 7. Deployment compatibility

| Item | Result |
|---|---|
| Node 22 base (`node:22-bookworm-slim`), `engines: ">=22 <25"` | verified by running the suite on 22.20.0 and 24.21.0 |
| Python runtime | image ships 3.11; `CLIPSTREAM_PYTHON=/usr/bin/python3` |
| `yt-dlp==2026.11.23` | exists on PyPI, `requires_python >=3.11` |
| `yt-dlp-ejs==0.8.0` | exists, `requires_python >=3.10` |
| `numpy==2.4.0` | cp311 manylinux wheel; 2.5.4 was **uninstallable** here |
| `opencv-python-headless==4.14.0.94` | abi3 (cp37-abi3) manylinux_2_28 wheel |
| ffmpeg / fonts / ca-certificates | apt packages in the image, unchanged |
| startup + health check | `/healthz`; app boot verified locally, not in the image |
| Render free tier / env vars | `render.yaml` unchanged except documented pins; `DATABASE_URL` stays a secret |
| PostgreSQL TLS | `postgresOptions()` enforces TLS off-loopback; loopback needs `sslmode=disable` |

**Not verified:** `docker build`, container start and health check inside the
image. No container runtime is available on this machine and installing one
requires approval. Static pin verification is not equivalent to a successful
build; this remains a release gate.

## 8. Migration and recovery procedures

See `docs/MIGRATION_REHEARSAL.md` (pre-flight inspection, rehearsal against a
copy, single-change switch-over, and rollback). Operator commands:

```
node scripts/wallet-recovery.mjs                    # inspect only
node scripts/wallet-recovery.mjs --pull-db --confirm <token>
node scripts/wallet-recovery.mjs --push-local --confirm <token>   # only with no DB wallet row
```

`push-local` is refused in transactional mode and when a valid database snapshot
differs. Tokens expire after 10 minutes. The marker is removed only after a
read-back verification; every attempt writes `data/wallet-recovery-<ts>.json`.

## 9. Rollback

1. Immediate containment: set `CLIPVORO_TRANSACTIONAL_WALLETS=0` and
   `CLIPVORO_WALLET_READ_ONLY=1` in one change and redeploy (writes 503, reads
   keep working).
2. Data rollback: keep `DATABASE_URL`, start once in local mode so
   `persister.init` hydrates `wallets.json` from the committed row (verified by
   the rehearsal suite), then re-enable read-only.
3. Pending marker: reconcile with the CLI — never delete
   `data/wallets.pending-sync` by hand.
4. Code rollback: `git checkout b2e4e50` (previous candidate) or the base
   `f8d3d88`; no schema migration is involved, the `viracut_state` row keeps the
   same snapshot shape.

## 10. Remaining release blockers

1. **Docker image build + container start** on a machine with a container
   runtime (health check, `wallets.pending-sync` absence, Python stack import).
   Needs approval to install or an existing runtime.
2. **Production `DATABASE_URL`** is a dashboard secret and was never read;
   transactional mode cannot be enabled until it is confirmed and the migration
   rehearsal is run against a *copy* of production wallet state.
3. **Deployed-image acquisition run** (one small public-domain clip) to prove
   the Python/ffmpeg stack and the egress guard on the host, not only locally.
4. **WarpFix remote settings / GitHub branch protection** cannot be inspected
   locally; the checklist covers what a reviewer must confirm.
5. CI has never executed on GitHub (no push permitted). The workflow is
   validated as YAML with four jobs and `permissions: contents: read`, but its
   runtime result is unproven.

## 11. Verdicts

- **Release candidate: GO** for review and merge into the release branch. The
  full suite, the web build, the real-PostgreSQL suite and live egress checks
  all pass at `b75de49`; no assertion was weakened and no containment was
  reduced.
- **Enabling paid wallet writes in production: NO-GO.** Blockers 1–3 above must
  close first. `render.yaml` keeps `CLIPVORO_WALLET_READ_ONLY=1` and
  `CLIPVORO_TRANSACTIONAL_WALLETS=0`, and the app refuses contradictory
  configuration at startup.

## 12. Delivery artefacts

Produced next to this repository in `C:\Users\armis\tmp\cv2-delivery`:

- `clipvoro-v2-release-fixes.bundle` — `git bundle` of
  `refs/heads/freebuff/v2-release-fixes`, verified "records a complete history";
  clone with `git clone <bundle> repo` or fetch into an existing clone.
- `clipvoro-v2-release-fixes.patch` — `git diff f8d3d88..HEAD`.
- `logs/` — both suite logs, the build log and the real-PostgreSQL log.

Checksums (SHA-256) are in the handoff message and can be regenerated with
`sha256sum -c SHA256SUMS` in that directory.
