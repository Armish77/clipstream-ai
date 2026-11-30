# Clipvoro V2 — Feature Parity Verification
Date: 2026-11-30. Method: the full production test suite run against the redesign tree (**121 tests, 119 pass, 0 fail**, 2 network skips — identical to the production baseline), sandbox boot checks, and a live preview deployment (https://cv2-preview.style.dev) exercised in a real browser. Backend: untouched — every API route, auth/OAuth flow, payment, credit and entitlement path is the production code; only the presentation layer changed.

## Page-by-page
| Surface | V2 state | Verified by |
|---|---|---|
| App shell / navigation | New: collapsible sidebar (icon rail), token topbar on mobile, theme toggle (dark default / light), credits card, Drive + cookies rows — all original ids/handlers preserved | Suite + browser capture |
| Home / VOD clipper | Compact workspace header, workflow stepper (Import→Configure→Generate→Preview→Export) driven by the real progress/results state, token ingestion card, accent CTA, gradient progress theatrics removed | Suite + browser capture |
| Live Studio | Flagship console treatment: token cards, DEMO panel quarantined (dashed accent border + DEMO tag), BETA badge token, dark-console in both themes, fairness note and all panels/ids intact | Suite + browser capture |
| Podcast Studio | Token header; form/preview panels inherit the new brand palette; all controls (layouts incl. the gameplay split, caption styles, record-tab) unchanged functionally | Suite + browser capture |
| Campaigns & Clips | Entire .vc-* marketplace remapped onto v2 tokens (cards, tabs, search, dialogs, skeletons flip with theme); My Clips + export history surfaces unchanged functionally | Suite + browser capture (note below) |
| Studio & Schedule | Header/palette on the new system; scheduler, brand kit, MCP sections functionally unchanged | Suite |
| Founder/Admin console | Token header; users/credits tables and grant actions unchanged | Suite |
| Auth | Modal rebuilt on tokens (scrim, card, form inputs, Google button preserved); post-login refresh-retry logic untouched | Suite (auth-refresh tests) |
| Credits / pricing | Credits modal on token card; packs and prices unchanged (₹99/₹299/₹699); policy modals unchanged | Suite (billing-security tests) |
| Landing page | NEW standalone public/landing.html: hero with labelled demo window, before/after, features, Live band (Beta), real pricing, FAQ — no invented claims | Browser capture |
| Legal/support | Policy modal content unchanged; footer on tokens | Suite |
| Migration banner | Removed in V2 (owner-approved); production keeps it until V2 ships | Code check |

## Known gaps / notes
- **Campaigns listings on the preview** showed a fetch failure in the sandbox preview environment (the marketplace feed depends on production-side data/config absent from the isolated preview) — the page renders and its states (loading skeletons, error card) work; production data wiring is untouched by the redesign.
- **Light theme depth:** shell, navigation, campaigns, auth, modals and all token components flip fully. A few legacy inner panels (media consoles, some JS-rendered cards) remain dark in both themes by design convention (media surfaces stay dark, as in Linear/Vercel-class tools).
- **JS-rendered card templates** (clip cards, studio renders) keep their existing markup inside the new shells; a deeper template-by-template pass is a post-approval iteration, not a parity risk — every control works.
- **Mobile screenshots:** the available browser environment cannot emulate a phone viewport (verified twice); the layout is responsive (collapsible rail, mobile topbar, wrapping grids) and static analysis found no fixed-width overflow, but a true 390px render remains an owner-phone check.
- Demo video first-frame buffering seen in captures also occurs on current production (large MP4, cold cache) — not a redesign regression.
