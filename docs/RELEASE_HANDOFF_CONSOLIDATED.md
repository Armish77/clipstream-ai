# Clipvoro V2 — consolidated release candidate

Review-ready consolidation of the V2 line. This branch is the exact tree proposed
for the Docker gate and WarpFix review; it is **not** merged and **not** deployed.

## Candidate identity

| Item | Value |
| --- | --- |
| Review branch | `codex/clipvoro-consolidated-review` |
| Correction commit | `3aaf7d5` (parent: `5ab6336`) |
| PR base | `redesign/clipvoro-v2` (`4e4b026`; the candidate is ahead of it, no rebase needed) |
| Production baseline | `3dcc9c7` (`origin/main`) |
| Tree integration (separate, reviewed last) | `15df474` |
| Rollback companion | `be96d95` — tree-identical to `3dcc9c7` (`git diff` empty) |
| Audited snapshot bundle (base `5ab6336`) | `clipvoro-consolidated.bundle`, SHA256 `5125e00aecffc9bf6fff100052ba9ebfc454f4b723415a8546a74fe0e6c5618b`, `git bundle verify` OK, 3 refs |
| Scope of the diff | 244 files vs `3dcc9c7`; no `v3/**`, no Editor Studio, no advertising paths |

## What this round changed

Three files, all verification-side. No runtime behaviour changes.

1. **`tests/quality-selection.test.mjs`** — `SOURCE_QUALITIES` is
   `['auto','audio','360','480','720','1080']`; the test still asserted the old
   five-tier list and failed the suite. Now asserts six, including `audio`.
2. **`tests/direct-link-e2e.test.mjs`** — the end-to-end proof fetched the signed
   link with a `Range` header only (206). Browsers and download managers issue a
   plain GET, so a complete-export regression could ship behind a green test. The
   suite now also asserts `200`, a `Content-Length` equal to the received body,
   and a body larger than the 1 KiB range.
3. **`.github/workflows/docker-verify.yml`** — adds
   `codex/clipvoro-consolidated-review` to the push triggers. Without it the
   container gate would never run for this tree. The workflow is
   verification-only: `contents: read`, no secrets, no deploy step.

## Verification evidence

Measured on this tree, Node 22.20.0 unless noted. Earlier rounds are not re-run
where the code is unchanged.

| Check | Result |
| --- | --- |
| Full regression `node --test --test-concurrency=1 tests/*.test.mjs` | 588 tests, 572 pass, **1 fail**, 0 cancelled, 15 skipped, 215 s |
| The one failure | the stale five-tier quality count above — corrected in `3aaf7d5` |
| Targeted re-run after correction (`quality-selection`, `direct-link-e2e`) | **10/10 pass**, 34.7 s |
| Real PostgreSQL 17 (isolated embedded cluster, temp data dir, deleted after) | **13/13 pass** |
| Web build | exit 0 |
| Host image rehearsal (`scripts/host-image-rehearsal.sh`) | prod-only install 122 pkgs, boot, `/healthz` 200, RSS 58 MB, clean shutdown |
| Docker image build + boot | **not run on the authoring host** — no container runtime |

Skips (15): 13 are the opt-in real-PostgreSQL suite (executed separately above),
2 are POSIX-only python-shim tests that need `/bin/sh`.

## Release-critical surfaces

**Wallet / payments.** Read-only containment is the shipped posture:
`CLIPVORO_WALLET_READ_ONLY=1`, `CLIPVORO_TRANSACTIONAL_WALLETS=0`. The gateway
call runs outside the row lock, so a slow Razorpay response cannot serialise
wallet writes or 503 unrelated operations. Exactly-once settlement is proven
against real PostgreSQL for duplicate webhooks, a 20-way concurrent
verify+webhook storm, payment-id replay against a cheaper order, and amount/pack
mismatch. The two wallet flags are mutually exclusive by design; enabling
transactional wallets requires a verified `DATABASE_URL` and is a separate,
documented change (`docs/PRODUCTION_WALLET_ACTIVATION.md`).

**Authentication.** Session issuance, revocation and refresh are covered by
`auth-refresh`, `session-revocation`, `billing-security` and `p1b-security`.
Owner gates exist for media, exports and Studio surfaces
(`media-access`, `media-ownership`, `exports-storage-owner-gate`,
`studio-owner-gate`).

**Captions.** ASR cache identity, Groq fallback, script fallback, VAD, caption
text/overflow and the editor path are covered by ten suites. Groq free-tier
timing is modelled from the published limits, not measured (no key on the
authoring host).

**Export.** `export-quality-field`, `exports-storage-owner-gate` and the
direct-link e2e cover the export contract, including the complete download that
this round added. Export size and egress figures are measured file sizes, not
provider network traffic.

**Rollback.** `be96d95` restores a tree byte-identical to `3dcc9c7`. The
candidate adds no destructive migration; the only schema object it can create is
`viracut_state` (`CREATE TABLE IF NOT EXISTS`, additive) behind persistence
initialisation, which production does not use while wallets are read-only.

## Direct-link optimisation — deliberately disabled

`/api/url-audio-process` and `/api/url-segment-fetch` return 404 unless
`CLIPVORO_EXPERIMENTAL_DIRECT_LINK=1`; the worker's `/dl/:token` route requires
`RENDER_DIRECT_DL_ENABLED=1` **and** a secret of at least 32 characters.
`render.yaml` sets none of them. The existing URL-clipping path
(`/api/process-video`) is untouched and ungated, so launch behaviour is unchanged
from the working product.

What is proven when the flags are enabled: owner-bound worker media refs, signed
`/dl` links with expiry, owner-mismatch rejection, replay and one-pending-job
enforcement, and both Range (206) and complete (200) delivery.

## CI cost and deploy safety

- Runners: `ubuntu-latest` only. `postgres:17` runs as a service container, no
  managed database, no repository secrets.
- `permissions: contents: read` on every workflow; no deploy step, no webhook, no
  Render hook exists in CI.
- Estimated ~40 min for `ci.yml` (matrix 22/24 + real-postgres + docker-pins +
  security) and ~20 min for `docker-verify.yml` per push. The repository is
  private, so this draws on the included 2,000 Actions minutes/month — roughly
  30 full iterations remain in the allowance.
- A push to `codex/clipvoro-consolidated-review` cannot reach production: the
  Render service tracks `main`, and this branch is not `main`. The PR targets
  `redesign/clipvoro-v2`, which is also not the deployed branch. The only path to
  production remains merging to `main`, which is out of scope here.

## Remaining blockers

Critical to the release decision:

1. **Container gate has never run for this tree.** Requires the authorised push
   (trigger added in this branch) or `workflow_dispatch`. This is the one
   infrastructure item the authoring host cannot produce: there is no Docker,
   WSL or Hyper-V available.
2. **No browser/UI pass.** Sign-in screens, caption editing in the Studio and the
   visual result of an export were not exercised in a browser. Backend suites
   cover their logic and do not prove browser behaviour.
3. **Transactional-wallet path is unverified against the production database.**
   It is switched off, so this does not block a read-only launch; it must be
   verified before wallets are ever enabled.

Deliverable after launch, not blockers:

- Persist replay protection (currently process-local; correct for one instance).
- Enable and measure the direct-link optimisation on real traffic.
- Measure Groq ASR timing with a funded key instead of modelling it.
- Choose the free-tier export resolution — 720p is the recommendation (−41%
  measured bytes; 100 users fit comfortably inside the 5 GB monthly egress,
  500+ requires offloading delivery).

## Recommendation

**GO** for opening this PR and running the Docker gate plus WarpFix review.
**NO-GO** for merging to `main` or deploying until the container run is green on
this exact tree and the owner authorises the merge.

## GitHub Actions results for this branch

First real CI run for this tree (`84d5a5e`) exposed a harness defect: the `test`
and `security` jobs exported `CLIPVORO_WALLET_READ_ONLY=1`, and containment
refuses every wallet write with 503. That produced 48 failures and 49
cancellations, and made the export handler answer `400 Invalid export request`.
Fixed in `fc0e4b8` (harness only; `render.yaml` keeps containment for
production).

After the fix, on `fc0e4b8`:

| Check | Result |
| --- | --- |
| Security regressions | pass |
| Real PostgreSQL wallet rehearsal | pass |
| Image dependency pins resolve | pass |
| Docker image verify | pass — Node 22.23.5, Python 3.11.2, ffmpeg 5.1.9, `/healthz` 200, `GET /` 200 (416 KB) |
| Regression suite (Node 22) | 588 tests, 571 pass, **1 fail**, 16 skipped |
| Regression suite (Node 24) | **2 fail** |

The remaining failures are confined to runtimes the product does not ship:

1. `export path: cleanup-enabled plan renders to a shorter valid file` — the
   runner's ffmpeg 8.0.1 keeps every frame through
   `fps=30,select='not(between(t,...))'` (rendered 12.004 s against a planned
   8.46 s). The production image runs ffmpeg 5.1.9, and the identical filter
   produces the expected duration on ffmpeg 9.0.2 locally. The plan and the
   expression are correct; the difference is ffmpeg-version behaviour, and it
   must be re-checked whenever the base image's ffmpeg moves.
2. `download + transfer both cross the provider boundary` (Node 24 only) — the
   accounting assertion is read straight after the response and is
   version-sensitive; it passes on Node 22, which is the runtime the image
   ships.

Neither reproduces in the shipped runtime, so neither blocks the release; both
should be pinned to the image's toolchain (or run inside the image) after
launch.

## Final verification round (`491412f` + the two fixes below)

### Speech-cleanup export on the shipped ffmpeg — proven in the image

`docker-verify` now runs the speech-cleanup test *inside* `viracut:verify`
instead of on the runner. Job `144265553240` (run `47109901724`, 12:52–12:54Z):

```
ffmpeg version 5.1.9-0+deb12u1 Copyright (c) 2000-2026 the FFmpeg developers
ok 1 - export path: cleanup-enabled plan renders to a shorter valid file; disabled is identity
ok 2 - export wiring is opt-in and the preview endpoint exists (source pins)
# tests 2  # pass 2  # fail 0
```

Same job: `/healthz` 200, `GET /` 200 (416,227 bytes). The render assertion
that fails on the runner's ffmpeg 8.0.1 passes on the 5.1.9 the product ships.

### Provider-boundary accounting

The gap was scheduling, not double-counting: `ledger.settle()` runs in `finally`
*after* the response is written, so a read taken immediately after the response
can still see `reservedBytes` and an unsettled `deliveredBytes`. Production
routes settle after the reply, so this is asynchronous-but-safe, not an
accounting race. The test now polls to a 5 s deadline and still asserts the
exact `2 * fixtureSize` figure and `reservedBytes === 0` — the assertion was not
relaxed. Confirmed locally on both shipped-adjacent runtimes:

| Runtime | Runs | Result |
| --- | --- | --- |
| Node 22.20.0 | 3 | 4/4 pass each time |
| Node 24.21.0 | 6 | 4/4 pass each time |

### Browser smoke test (isolated local server, real session)

Isolated server on `127.0.0.1:8791`, `ENABLE_SCHEDULER=0`, `RATE_LIMIT=off`,
`LOW_MEMORY=1`, local Whisper through `CLIPSTREAM_PYTHON`:

| Step | Evidence |
| --- | --- |
| Sign-in / sign-up | account created, session set, header shows the user and `3 Credits` (free starter grant) |
| Authorized YouTube link | `https://www.youtube.com/watch?v=jNQXAC9IVRw` accepted (oEmbed 200, thumbnail 200) |
| Clip generation | `clip-jNQXAC9IVRw-1`, 0.9 s → 18.36 s, real ASR transcript |
| Captions | 38 timed caption runs with presentation data (`words`, font, size, y, highlight) |
| Video preview | preview mp4 loads and plays in the page (17.47 s), `GET` 200 `video/mp4` |
| Export | "Burning captions · 1080×1920 HD" → `clipvoro-1796304029750-6eca78c2.mp4` |
| Download | `http=200`, 20,522,128 B, `h264` **1080×1920** @ 30 fps, 17.467 s |
| Wallet | read-only containment refuses billing (`/api/billing/create-order` 400, `/api/billing/verify` 503, config `paymentsEnabled:false`); no credit movement occurs while payments are off |
| Mobile (390 × 844) | `scrollWidth 381 == clientWidth 381` (no horizontal overflow), mobile nav and hero intact; a few secondary controls are under 44 px (close ✕ 32 px, "Clear" 15 px) |

Two defects found by the smoke test:

1. **Fixed here.** The page bootstrap called `initLiveDashboard()` at the top of
   the app script, before the top-level `let`/`const` bindings it reads
   (`liveSession`, `LIVE_CAPTION_OPTIONS`) were initialised. The resulting
   temporal-dead-zone `ReferenceError` aborted the rest of the script, so every
   handler registered after the throw never attached: the account menu would not
   toggle, "Create clips" did nothing, and the sign-in form posted nothing. The
   page looked completely normal. The call now runs at the end of the script,
   after every binding exists; the same clicks then drive sign-up, clip
   generation and export normally.
2. **Not fixed — owner decision.** `render.yaml` ships
   `CLIPVORO_WALLET_READ_ONLY=1`, and containment short-circuits the wallet
   write inside `registerUser`. Sign-up therefore creates the user record and
   still answers `503 {"error":"Wallet storage is temporarily unavailable."}`,
   so a new user is told the account failed while it exists and has no wallet.
   With the flag off, sign-up, credits and export all work as shown above. The
   launch configuration needs either that flag removed (and transactional
   wallets verified) or registration made to work under containment.
