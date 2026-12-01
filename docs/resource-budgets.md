# Resource budgets & provider protection (infra mission P3)

Why this exists: on 2026-11-30 the site was suspended when Render's
5 GB monthly outbound allowance ran out, invisibly. Every provider in
the stack has a finite free allowance and none of them offers a usable
usage API, so the app keeps its own ledgers — a brake on every flow,
with conservative margins under every documented allowance. No ledger
is a meter: provider-side truth (where it exists at all) lives only in
each provider's dashboard.

## The allowances and our caps

| Provider | Documented free allowance | Our operating caps | Enforced by |
|---|---|---|---|
| Render (workspace) | 5 GB outbound/mo, 750 instance-h/mo (calendar month, per Render docs) | 5 GB budget, ladder at 50/70/85/95% | `server/bandwidth.js` |
| Freestyle (account) | 50 GB transfer/mo (both directions), 200 vCPU-h, 400 GiB-h — hard stop on Free | **22 GB envelope** = acquisition 15 GB + render 3 GB + live 4 GB; live also ≤ 25,200 s | worker ledgers (below) |
| Backblaze B2 (future) | 10 GB storage free; egress free ≤ 3× avg storage, then $0.01/GB | retention keeps resident media ≤ 10 GB; delivery metered by the app before the ratio is crossed | migration phase (not yet built) |

The remaining ~28 GB of Freestyle's documented allowance is deliberate
unallocated reserve: control polling, OS traffic, TLS and estimation
error cross the same boundary and no ledger can see them.

## Periods

No ledger rolls because the calendar month changed. Every worker
ledger period is a **fixed-length window anchored at a configured
start date**:

- acquisition worker: `ACQUISITION_PERIOD_START` / `ACQUISITION_PERIOD_DAYS` (default 30)
- render worker: `RENDER_PERIOD_START` / `RENDER_PERIOD_DAYS` (default 30)
- app acquisition budget: `ACQUISITION_PERIOD_START` / `ACQUISITION_PERIOD_DAYS`; the anchor persists in `acquisition-quota.json`
- live budget: `VIRACUT_LIVE_BILLING_PERIOD` (explicit period id, operator-reconciled; `requireExisting` means live refuses to start without a seeded ledger)

Freestyle's docs say included amounts "reset monthly" (the pricing FAQ
says "at the start of the next month") but no account-specific renewal
day is documented or API-visible, so the anchored 30-day windows are
**conservative self-imposed periods**, not a claim about Freestyle's
renewal. Re-anchor a worker's period only after verifying the
provider's actual renewal (dashboard), never by routine.

## The ledgers

- **Acquisition** (`scripts/acquisition-service.mjs` +
  `server/usage-ledger.js`): each job reserves its worst case (the
  per-job byte cap) before downloading; settles measured bytes after.
  Provider-basis accounting: a delivered file of S bytes settles 2·S —
  the platform→worker download and the worker→app transfer both cross
  Freestyle's boundary. Failures settle the partial bytes on disk;
  pre-download refusals release in full. Exhaustion → HTTP 503
  `ACQUISITION_BUDGET_EXHAUSTED` before any byte moves; the app maps it
  to a graceful, non-retryable user message. Cap:
  `ACQUISITION_CAP_BYTES`, default/maximum 15 GB (env may lower, never
  raise). Ledger path: `ACQUISITION_LEDGER_PATH` (default
  `/var/lib/viracut-acquisition/ledger.json`).
- **Render worker** (`scripts/render-service.mjs`): worst-case
  reservation per job, settle-to-actual (uploaded bytes + output;
  content-cache hits settle 0 uploaded bytes). Transfer cap
  `RENDER_CAP_TRANSFER_BYTES`, default/maximum 3 GB. CPU/memory caps
  unchanged (20 vCPU-h / 40 GiB-h per period).
- **Live** (`server/live-budget.js`): whole-session worst-case
  reservation, never refunded (deliberate: a crashed session may have
  streamed). Env caps clamp in `server/index.js` to ≤ 25,200 s and
  ≤ 4 GB.
- **App acquisition budget** (`ResourceBudgetManager`): second brake
  behind the worker ledger; counts remote bytes at provider basis
  (2×), refuses a job whose worst case cannot fit *before* the download
  starts. `ACQUISITION_MAX_MONTHLY_BYTES` clamps to 15 GB.
- **Render outbound** (`server/bandwidth.js`): unchanged P0c meter +
  ladder; at 85% new live sessions, remote renders and large source
  streams pause; at 95% media delivery pauses; the site itself never
  blocks.

Crash discipline everywhere: reservations are persisted; a reservation
orphaned by a dead process settles at its full amount on next load
(acquisition ledger) or is never refunded (live). A crash can
over-count a budget; it can never under-count one.

## ASR egress accounting (MM-306, 2026-12-01)

The Groq ASR worker POSTs the whole 48 kbps mono MP3 (≈6,000 B/s of
source) on **every** attempt of its fallback chain: English mode up to
3 endpoints, other modes 1 endpoint plus an optional flag-gated
script-fallback retry (≤2). The previous estimate counted a single
upload — a lower bound that undercounted every retry/fallback.
`estimateAsrEgressBytes()` / `recordAsrUpload()` in
`server/bandwidth.js` now count per-attempt bytes (audio + 1,024 B
multipart framing allowance) × the attempt count when known (clamped
to [1, 4]), else the worst case for the caption mode. Still estimated,
honestly: the Python worker's result JSON carries no attempt count, so
the mode worst case is used until that is plumbed through; the 48 kbps
encoder target is absorbed by the per-attempt overhead and by counting
failed attempts (a failed POST still sent the bytes). Call-site wiring
(`noteAsrEgress` in `server/index.js` → `recordAsrUploadEstimate`) is a
one-function hunk, ready to apply with the V2 deploy.

## Per-user soft limits (MM-311, 2026-12-01)

Per-user attribution existed but no per-user cap: one user could burn
the shared ladder for everyone. `guardForUser(userId, action)` in
`server/bandwidth.js` layers a soft cap on top of the ladder:
`BANDWIDTH_PER_USER_SOFT_CAP_BYTES` (default **0 = disabled**; set a
generous value, e.g. 1 GB, to enable). An over-cap user is paused only
for `expensive`/`media` actions; `protected` routes (homepage, auth,
account, pricing, SEO, founder) are never blocked for anyone, other
users are unaffected, and — like the ladder — the check runs **before**
any credit hold, so a paused user is never charged. Founder visibility:
`status()` (behind `/api/admin/bandwidth`) reports
`perUserSoftCap {enabled, capBytes}` and `usersOverSoftCap`.

## Shared view

`GET /api/admin/resources` (founder-only) returns the rollup from
`server/resource-accounting.js`: Render usage vs its 5 GB, each
Freestyle worker vs its cap, the summed accounted bytes vs the 22 GB
envelope and the 50 GB documented allowance, the unallocated reserve,
and ladder alerts. Workers that cannot be reached report `null` —
`accountingComplete: false` — never a fabricated zero.

## Media delivery design (B2 phase, designed — not yet built)

Current state: media lives on the app's local disk, delivered through
the app with per-owner authorization and HMAC signed URLs
(`server/media-ownership.js`, 1 h TTL). The B2 phase changes *where
bytes live*, not *who may have them*:

1. Workers upload finished media (exports, previews, posters) directly
   to a **private** B2 bucket over the S3 API; the control plane stores
   only the object key in the existing ownership registry (key layout:
   `u/<ownerId>/<kind>/<contentHash>.<ext>` — content-addressed inside
   an owner prefix, so dedupe never crosses owners at delivery time).
2. Delivery: after the same per-owner check as today, the control
   plane mints a **presigned GET URL (≤ 1 h)** — local HMAC signing,
   zero network bytes, zero upstream calls — and the browser fetches
   bytes directly from B2 (Range supported). B2's protocol maximum for
   a presigned URL is 7 days; our policy stays at ≤ 1 h.
3. Secure cross-user dedupe: identical content uploaded twice is stored
   once per owner prefix by default. A future global dedupe may share
   the *stored object* between owners, but authorization stays
   per-owner: a presigned URL is minted only for a user whose registry
   record owns that key. Dedupe is a storage optimization, never an
   access grant.
4. Uploads: presigned PUT browser → B2 directly, then a completion call
   registers the object to its owner. Nothing media-shaped transits
   Render (its free terms separately restrict high-volume
   service-initiated object-storage traffic; presigning is local and
   exempt by construction).
5. B2 guardrails at migration: set a Backblaze **data cap** on the
   account as a second brake, keep the retention policy (below) as the
   storage bound, and meter delivered bytes in the rollup before the
   3× free-egress ratio is approached.

## Retention (local disk today; same policy binds B2 later)

Full rules in `server/retention.js`: 10-minute grace on everything;
queued-post files are never deleted; sources 48 h; live buffers 12 h
by segment freshness; caption sidecars 24 h; preview renditions 7 days
(regenerable); exports 30 days; /exports size cap 2 GB oldest-first.
Ownership records for deleted files are pruned at startup backfill.

## Deploy-time checklist for the worker caps (VM, owner-approved)

1. Acquisition worker: update the service + set in its env
   `ACQUISITION_LEDGER_PATH=/var/lib/viracut-acquisition/ledger.json`
   (create the dir), optionally `ACQUISITION_PERIOD_START` to the
   verified renewal anchor. Restart `viracut-acquisition`; check
   `/healthz` shows `caps.monthlyBytes = 15000000000` and a ledger.
2. Render worker: update the service (cap default is now 3 GB; a stale
   `RENDER_CAP_TRANSFER_BYTES=5000000000` env would be clamped to
   3 GB with a warning). Its ledger migrates automatically: a legacy
   `2026-11` period anchors at 2026-11-01 and archives through the
   normal roll.
3. Live worker: per the P6 reconciliation steps — seed the new
   period's ledger with `--budget-bytes 4000000000` and
   `--budget-seconds 25200`; set the matching
   `VIRACUT_LIVE_BILLING_PERIOD` on the control plane.
4. Control plane: nothing required (defaults are the caps); optionally
   pin `ACQUISITION_PERIOD_START` to the same verified anchor.
