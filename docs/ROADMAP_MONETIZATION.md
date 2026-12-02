# Roadmap — monetization (documented, not implemented)

Status: **requirement recorded only.** None of this is implemented in the V2
release. No advertising SDK, script, API key, placement, reward mechanism or
network integration exists in this tree, and none may be added by a release
patch. V2 stability and financial integrity ship first.

## Objective

Maximum sustainable revenue with minimum disruption to creators using the
product. Every item below is additive and must be removable per placement
without touching the clip pipeline.

## Planned surfaces

| Surface | Intent | Constraint |
| --- | --- | --- |
| Gravity native advertising above the video processing bar | Native, layout-matched slot that does not shift the processing controls | Must not intercept clicks on the processing bar; no layout shift (reserve the slot's height) |
| Optional verified rewarded advertising for premium export benefits | Opt-in reward for a specific export benefit; never a paywall on core work | Server-side verification of the reward before any credit is granted; capped per day like `grantAdCredit` |
| Google AdSense on eligible content pages | Content pages only, never inside the editor or export flow | AdSense policy: no ads on non-content or gated pages; no auto-ads in the Studio |
| Compliant Adsterra banner placements | Secondary banner inventory | Must satisfy Adsterra compliance (no deceptive overlays, no pop-unders) and the same layout rules |
| Credit purchases | Existing packs (`starter`/`creator`/`pro`) via Razorpay | Unchanged settlement path; only after transactional wallets are activated and verified |
| Direct sponsorships | Manually placed sponsor content | Reviewed placement, no tracking beyond aggregate impressions |
| Affiliate partnerships | Referral links for tools creators already use | Disclosed as affiliate; never inside generated media or watermarks |

## Sequencing (each gate must pass before the next)

1. Transactional wallets active and monitored for 7 days
   (`docs/PRODUCTION_WALLET_ACTIVATION.md`).
2. Container gate green for the deployed image (`docker-verify.yml`).
3. Ad surface #1 (Gravity native, above the processing bar) behind a config
   flag, with layout-shift and interaction tests.
4. Rewarded advertising — **requires** server-side reward verification and a
   per-wallet daily cap before it can grant anything.
5. Content-page AdSense/Adsterra.
6. Sponsorships and affiliate disclosure.

## Rules

- No advertising code in the export/render path, in generated clips, or in the
  watermark pipeline.
- No new third-party script without a documented privacy review and a config
  flag that can disable it without a deploy of application code.
- Ad-derived credits are never treated as payment for premium tiers
  (`isPaid`/`planName` derive from purchases only — already enforced).
- Every reward path is idempotent and capped server-side; client claims are
  never trusted.
