# Clipvoro V2 — final release handoff

Release candidate branch: `freebuff/v2-final-release`
Production baseline: `3dcc9c7` (`origin/main`, verified live 2026-12-02)
Integration: `codex/clipvoro-final-integration` (tree integration on `3dcc9c7`)
Rollback: `codex/clipvoro-final-rollback` (tree identical to `3dcc9c7`)

Exact commit hashes, logs and checksums live in the evidence pack
(`cv2-delivery/final/`); this document explains them.

## 1. What changed in this round

| Area | Change |
| --- | --- |
| Wallet lock scope | `createOrder`, `verifyAndCredit` and `handleWebhook` made the Razorpay call **while holding the `wallets.json` row lock**. Every wallet write in the deployment queued behind gateway latency, and past `lock_timeout` (5 s) unrelated writes failed with 503. The gateway call now runs outside the transaction; only the credit + idempotency write is transactional. A rejected order clears `tx.dirty`, so no partially mutated snapshot can commit. |
| IPv6 egress | The guard now refuses transition prefixes that embed an IPv4 address: `2002::/16` (6to4), `64:ff9b::/96` (NAT64), `2001::/32` (Teredo), `2001:db8::/32` (documentation), `100::/64` (discard). Public IPv6 stays reachable (regression-checked). |
| Payment tests | Seven new real-PostgreSQL cases: duplicate webhook deliveries, 20-way concurrent verify+webhook storm, payment-id replay against a cheaper order, amount/pack mismatch, gateway-call lock scope, database outage, read-only containment. |
| Egress tests | New `tests/egress-ssrf-adversarial.test.mjs` (11 tests): transition prefixes, IPv4-mapped/loopback/ULA/link-local, numeric IPv4 normalisation, mixed public+private DNS answers, absolute-form proxy request to metadata, CONNECT to private, redirect into metadata, non-HTTP schemes, child proxy environment, closed-port fallback. |
| Container gate | `docker-verify.yml` added to the release branch (builds the real image on a free runner, checks node/ffmpeg/ffprobe/yt-dlp/numpy/cv2, boots the container, polls `/healthz`, asserts the page). |
| Release docs | Transactional-wallet activation checklist, monetization roadmap (documentation only), review-PR plan. |

Unchanged by design: no V3 change, no Editor Studio change, no advertising, no
`render.yaml` activation (wallets remain read-only), no dependency added to the
Node runtime.

## 2. Verification actually executed

All of the following ran on this host against this tree.

| Check | Command | Result |
| --- | --- | --- |
| Full regression, Node 22.20.0 | `node --test --test-concurrency=1 tests/*.test.mjs` | **579 tests, 564 pass, 0 fail, 0 cancelled, 15 skipped** |
| Targeted suite, Node 24.21.0 | 10 files: wallet, egress, acquisition, live, regression | **127 pass, 0 fail** |
| Real PostgreSQL 17 | `scripts/real-pg-rehearsal.mjs` (embedded server) | **13/13 pass** |
| Live egress through the guard | `scripts/egress-live-check.mjs` | **9/9**, yt-dlp pulled **991,017 bytes** of real media; ffmpeg contained; metadata refused |
| Web build | `npm run build` | exit 0 |
| Image step rehearsal | `scripts/host-image-rehearsal.sh` | `npm ci --omit=dev` **122 packages**, build 0, start, `/healthz` **200**, `/` 422,833 bytes, RSS **58 MB**, clean shutdown |
| Pinned Python set on cp311/manylinux | `pip download` joint resolution | **13 wheels** resolved (yt-dlp + default extra, yt-dlp-ejs, numpy 2.4.0, opencv-headless 4.14.0.94, brotli, websockets, pycryptodomex, requests, urllib3, certifi, idna, charset-normalizer) |

### Skips (15), and why each remains

- **13** — the real-PostgreSQL suite is opt-in (`REAL_PG_DATABASE_URL`). It is run
  separately above (13/13) and in CI's `real-postgres` job.
- **2** — `tests/acquisition-service.test.mjs` POSIX-only python shim tests. They
  need `/bin/sh`; this host is Windows.

### Not verified (stated plainly)

- **No Docker image was built on this host.** There is no container runtime,
  WSL, Hyper-V or alternate engine, and installing one is a system-level change
  that needs owner approval. The rehearsal above reproduces the Dockerfile's
  steps natively (prod-only install, build, start, health, shutdown) but it is
  **not** an image build and is not claimed as one.
- **No browser/UI pass.** Authentication screens, mobile responsiveness, caption
  editing in the Studio and the visual result of an export were not exercised in
  a browser. Backend suites cover their logic; they do not prove browser
  behaviour, and no claim is made about video quality or mobile layout.
- **No new acquisition on the deployed image.** Acquisition was proven locally
  through the guard (991,017 bytes) on 2026-12-02, not on Render.
- **CI has not run on GitHub for this branch** (no push was authorised). The four
  jobs are validated locally by running the same commands.

## 3. Container gate — the one remaining infrastructure item

`docker-verify.yml` has already executed **5/5 successful runs** on this
repository (latest 2026-11-28, run `46133277257`), building the production image
and verifying the runtime stack, boot, `/healthz` and `/`. It is free
(`ubuntu-latest`, no secrets, verification only).

It is now present in the release tree and triggered by
`freebuff/v2-final-release` and `freebuff/v2-release-fixes`. It has **not** run
for this tree, because that requires a push.

**Smallest owner action:** push the release branch, then either let the push
trigger it or run *Actions → Docker image verify → Run workflow* on that branch.
That single run closes the container gate for this image (build, dependency
installation, startup, health, ffmpeg/ffprobe/python/OpenCV/yt-dlp, Node 22,
shutdown). Memory is measured by the app itself at `/healthz` (`rssMb`).

## 4. Production integration

The production and V2 histories are **unrelated** (no merge base), so a merge
commit is impossible without `--allow-unrelated-histories` add/add conflicts on
every file. The integration is therefore a **tree integration** on the verified
production head:

- Parent: `3dcc9c7` (`origin/main`, confirmed live).
- Tree: the release candidate exactly — `git diff --name-status` from the
  release branch reports **only additions**, never a modification.
- Preserved from production because the V2 tree never carried them:
  `docker-verify.yml`, `acquisition-recovery.yml`, `deploy/freestyle*`,
  licensing/notices, `server/asr-requirements.txt`, `scripts/sync-cookies.ps1`,
  `scripts/test-campaigns.mjs`, `benchmark/export-profits` (export profiles),
  `docs/CLOUD_ARCHITECTURE.md`, `docs/BOUNDED_LIVE_STATUS.md`.
- Deliberately dropped: production's legacy vite/tailwind scaffold
  (`src/`, `vite.config.ts`, `tsconfig.json`, `postcss.config.js`,
  `tailwind.config.js`, root `index.html`), scratch images, ad-hoc Python probe
  scripts and the superseded `fixes/*.patch` — the V2 build reads none of them.
- V3 (`0ff7d4d`) is untouched and absent from both trees.
- `render.yaml` still ships `CLIPVORO_WALLET_READ_ONLY=1` and
  `CLIPVORO_TRANSACTIONAL_WALLETS=0`; this integration activates nothing.

**Rollback** restores the exact production tree (`git diff --quiet origin/main`
is clean) and touches no data: `viracut_state`, wallets, `usedPayments` and
reservations are untouched, so committed payments and balances survive. Pair it
with the config rollback in `docs/PRODUCTION_WALLET_ACTIVATION.md` §8 if
transactional mode was ever enabled.

## 5. Remote heads verified (2026-12-02, read-only)

| Ref | SHA | Note |
| --- | --- | --- |
| `main` | `3dcc9c736631a3c26c5e00b7ebd02c75917f8e2a` | matches local `production/current` |
| `redesign/clipvoro-v2` | `4e4b0261f6b3a39920f977f08ad7ded712a594dc` | the local bundle still had `1b2698a` — stale |
| `v3/intelligence-engine` | `0ff7d4d1728bf9e58a8642372a6eccd7ff6c13b5` | not integrated |

## 6. CI review

`.github/workflows/ci.yml` (in the release tree): four jobs — `test` (Node 22 and
24 matrix), `real-postgres` (PostgreSQL 17 service, real suite), `docker-pins`
(resolves the Dockerfile's `ARG` pins on the image's Python version), `security`
(no secrets, no deploy steps). `permissions: contents: read` at workflow level.
No `secrets.*`, no `pull_request_target`, no deployment action, no paid runner.

Observed on GitHub (read-only): `main`'s `CI checks` run succeeded
(`46874868463`). The scheduled **`Acquisition worker recovery`** run failed
(`46740653323`) — a pre-existing production issue outside this release; it
depends on `FREESTYLE_API_KEY` / `ACQUISITION_SERVICE_TOKEN`, so the owner should
confirm both secrets and the worker's liveness.

## 7. Verdicts

1. **Code review readiness — GO.** Tree is clean, the suite is green on both
   supported runtimes, real-PostgreSQL settlement is proven under duplicate and
   concurrent attack, and the integration/rollback pair is verified.
2. **Isolated preview deployment readiness — GO.** Read-only wallets, egress
   containment, build and startup verified. Preview would show the read-only
   payment posture (503 on wallet writes) by design.
3. **Production deployment readiness — CONDITIONAL GO.** Blocked only on the
   container gate for this image (one free workflow run) and on repeating the
   image-step rehearsal inside the real container. No code blocker known.
4. **Production financial-write readiness — NO-GO.** Transactional settlement is
   not activated. It requires `docs/PRODUCTION_WALLET_ACTIVATION.md` §1–§5 to
   pass on production: verified `DATABASE_URL`, TLS, validated legacy snapshot,
   one local-mode migration boot, then a single flag change. Nothing in this
   release enables it.

## 8. Minimum owner actions

1. Approve the push of `freebuff/v2-final-release` (and optionally the
   integration/rollback branches) to `origin`.
2. Run *Docker image verify* on that branch — the only missing container
   evidence; it costs nothing.
3. Keep wallet writes read-only. Run the activation checklist when you are ready
   to open payments; it is written to be executed top to bottom in one sitting.
4. Confirm the Freestyle secrets behind the failing scheduled
   `Acquisition worker recovery` run.
5. Enable the WarpFix Pro review (advisory, automatic repairs off) using
   `docs/RELEASE_REVIEW_PR.md`; `skip_branches` already excludes `v3`,
   `production` and `editor-studio`.
