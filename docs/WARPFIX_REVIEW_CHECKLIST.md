# WarpFix review checklist for the release-candidate pull request

Configuration reviewed: `.warpfix.yaml` (version 1). No remote repository
setting was changed and no pull request was created; this is the checklist a
reviewer runs on the PR.

## Configuration posture (verified in the file)

- [x] `repair.auto_fix: false` — automatic repairs stay disabled.
- [x] `repair.skip_branches` covers `main`, `master`, `release/*`,
      `production-*`, `production`, `v3`, `v3/*`, `v3/**`, `editor-studio`,
      `feature/editor-studio`.
- [x] `analysis.security_scan: true` and `predictive_ci: true`.
- [x] `review.auto_review: true` (review only, never writes).
- [x] `server/**` instruction names wallet/credit integrity, webhook
      verification, replay resistance, transactions and TLS, SSRF, media
      ownership, safe paths and command arguments.
- [x] `tests/**` instruction requires preserving existing assertions.
- [x] `Dockerfile` and `.github/workflows/**` are in review scope; the workflow
      instruction flags CI permissions, secret handling and new recurring cost.
- [x] `dist/**`, `node_modules/**` and minified bundles are ignored.

## Per-file review focus for this PR

1. **Wallet mode and durability** — `server/wallet-mode.js`, `server/persist.js`,
   `server/billing.js`, `server/index.js`
   - No path enables transactional wallets without `DATABASE_URL`.
   - No path silently falls back to `wallets.json` while the database is
     authoritative.
   - Read-only containment is unchanged and still rejects writes before any
     transaction starts.
   - `render.yaml` keeps `READ_ONLY=1` / `TRANSACTIONAL=0`.
2. **Recovery tooling** — `server/wallet-recovery.js`, `scripts/wallet-recovery.mjs`
   - `push-local` cannot replace a valid diverged database snapshot.
   - Tokens expire, are bound to state, and cannot be replayed.
   - Audit files are written for refusals as well as successes.
   - Marker removal happens only after read-back verification.
3. **Egress** — `server/egress-guard.js`, `server/live.js`, `server/index.js`
   - yt-dlp, ffmpeg and ffprobe children all receive guard egress
     (`childEgressEnv`), and `NO_PROXY` is stripped.
   - No code path passes `--proxy ''` or an unguarded `fetch(` for a
     user-influenced URL.
   - A guard that failed to start results in fail-closed egress, not direct.
4. **Tests** — new files listed in `docs/RELEASE_HANDOFF_v2.md`
   - No assertion weakened or deleted; recovery expectations were tightened
     (push-local now refuses where it previously overwrote).
   - Opt-in suites skip cleanly without their environment (`REAL_PG_DATABASE_URL`,
     network for `scripts/egress-live-check.mjs`).
5. **CI** — `.github/workflows/ci.yml`
   - `permissions: contents: read` only; no secrets, no deploy job, no paid
     service.
   - Node 22 and 24 matrix, `npm ci`, web build, full suite, security subset,
     real-PostgreSQL job and Dockerfile pin job.
6. **Image** — `Dockerfile`
   - Pins resolve for the image's Python 3.11 (numpy 2.4.0, OpenCV abi3 wheel,
     yt-dlp 2026.11.23, yt-dlp-ejs 0.8.0).
   - No secrets, no `wallets.json`/`data/` copied into the image.

## Questions a reviewer should answer "yes" to

- Can a customer's credits be changed without a committed database write while
  transactional mode is on? (**must be no**)
- Can a local file overwrite newer committed balances through the recovery
  tooling? (**must be no**)
- Can a resolved media URL reach `169.254.169.254`, loopback or a private range
  through yt-dlp, ffmpeg, ffprobe or a channel probe? (**must be no**)
- Does the production manifest still refuse wallet writes? (**must be yes**)
- Does any workflow job require a paid runner, a secret or deployment access?
  (**must be no**)
