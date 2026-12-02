# Review PR — Clipvoro V2 release candidate

Do not push or open this PR without owner approval. The branch names below are
local; the base is the isolated V2 branch, never `main` and never `v3/*`.

## Title

```
Clipvoro V2: release-candidate hardening (wallets, egress, container gate)
```

## Base / head

- Base: `redesign/clipvoro-v2` (isolated V2 line)
- Head: `freebuff/v2-final-release`
- Production integration (separate, reviewed last): `codex/clipvoro-final-integration`
  on top of `main` (`3dcc9c7`) — tree integration, because the production and V2
  histories are unrelated.
- Rollback companion: `codex/clipvoro-final-rollback` (tree identical to
  `3dcc9c7`, no data changes).

## Description

> This PR hardens the V2 release candidate without changing product behaviour.
>
> **Financial integrity.** Payment entry points (`createOrder`,
> `verifyAndCredit`, `handleWebhook`) previously ran the Razorpay round trip
> while holding the `wallets.json` row lock. A slow gateway therefore serialised
> every wallet write in the deployment and, past `lock_timeout`, returned 503 to
> unrelated operations. The gateway call now happens outside the transaction and
> only the credit/idempotency write is transactional; a rejected order clears the
> dirty flag so no partially mutated snapshot can commit. Settlement is proven
> exactly-once under duplicate delivery, 20-way concurrent verify+webhook storm,
> payment-id replay against a cheaper order, and amount/pack mismatch — all
> against a real PostgreSQL 17 instance.
>
> **Egress containment.** The guard now refuses IPv6 transition prefixes that
> embed an IPv4 address (6to4 `2002::/16`, NAT64 `64:ff9b::/96`, Teredo
> `2001::/32`, `2001:db8::/32`, `100::/64`), in addition to the existing
> loopback/ULA/link-local/rebinding/redirect/metadata coverage. Child processes
> (ffmpeg, ffprobe, yt-dlp) receive the guard for both proxy variable cases and
> have `NO_PROXY` removed; an unavailable guard yields a closed-port proxy
> rather than direct egress.
>
> **Container gate.** `docker-verify.yml` builds the real image on free
> GitHub-hosted runners, checks node/ffmpeg/ffprobe/yt-dlp/numpy/cv2, boots the
> container, polls `/healthz` and asserts the static page is served. It has run
> green on this repository before (5/5 runs on the previous release line); this
> PR adds the release branches to its trigger so the same gate covers this image.
>
> **Supply chain.** numpy is pinned to `2.4.0`, the newest release with a cp311
> wheel for the image's Python 3.11 base (`2.5.x` needs Python >= 3.12). The full
> pinned set was resolved jointly for `cp311`/manylinux, including yt-dlp's
> default extra.
>
> **Not in this PR:** V3, Editor Studio, advertising, paid-wallet activation,
> deployment changes. `render.yaml` still ships read-only wallet containment.

## Review focus (in order)

1. `server/billing.js` — transaction boundary around the gateway calls; the
   `tx.dirty = false` abort on a rejected order.
2. `server/persist.js` + `server/wallet-mode.js` — mode resolution, fail-closed
   paths, no local fallback.
3. `server/egress-guard.js` — transition-prefix rules and `childEgressEnv`.
4. `tests/wallet-real-postgres.test.mjs` — the seven settlement/outage cases.
5. `tests/egress-ssrf-adversarial.test.mjs` — bypass classes.
6. `.github/workflows/ci.yml` — four jobs, `permissions: contents: read`, no
   secrets, no deploy steps, no paid runners.

## WarpFix Pro

Configuration: `.warpfix.yaml` in this tree.

- `skip_branches` includes `v3`, `production`, `editor-studio` — automatic
  repairs must never touch those.
- Automatic repairs stay **disabled**; reviews are advisory only.
- The review must not push, merge, deploy or edit `render.yaml` wallet flags.

Before requesting the review, confirm:

- [ ] `git diff --stat redesign/clipvoro-v2..freebuff/v2-final-release` contains
      no V3 or Editor Studio paths.
- [ ] `render.yaml` still has `CLIPVORO_WALLET_READ_ONLY=1` and
      `CLIPVORO_TRANSACTIONAL_WALLETS=0`.
- [ ] `ci.yml` has no `secrets.*`, no `deploy`, no `pull_request_target`.
- [ ] The branch's `docker-verify` run is green (or explicitly marked pending).

## Merge checklist (owner)

- [ ] CI green on Node 22 and Node 24 jobs.
- [ ] `real-postgres` job green.
- [ ] `docker-verify` dispatched on the release branch and green.
- [ ] No production wallet flags changed in this PR.
- [ ] Rollback commit reviewed alongside.
