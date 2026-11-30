# Clipvoro V2 — Deployment & Rollback Plan (for owner approval)
Date: 2026-11-30. Nothing deploys without the owner's explicit go-ahead.

## What ships
- `public/index.html` (redesigned presentation layer; same ids, handlers, API calls) and the new `public/landing.html`.
- No server changes are required for the redesign itself. (Optional, separately approved: serve landing.html at `/` for signed-out visitors — a small routing change in server/index.js; NOT included by default.)

## Pre-deploy checklist
1. Full suite green on the final branch (currently 121 tests, 0 fail).
2. Owner reviews the live preview (https://cv2-preview.style.dev) incl. one phone-width look.
3. Owner confirms the light/dark default (V2 defaults to dark; the toggle persists per browser).

## Deploy (when approved)
1. Push branch `redesign/clipvoro-v2` to GitHub (history squashed clean; runtime data gitignored).
2. Merge to `main` (or fast-forward) — Render auto-deploys from main as today.
3. Watch the first production load: verify `/`, `/landing.html`, `/api/live/capabilities`, sign-in, and one demo play.

## Rollback
- Code: revert the merge commit (or redeploy the previous main head `657ba7e3` in Render) — the redesign is presentation-only, so rollback restores the exact current UI with no data effects.
- No database, env-var, or worker changes are involved; accounts, credits, clips and entitlements are untouched either way.
- The preview environment (cv2-preview.style.dev on the Freestyle VM, port 8083) is independent of production and can be deleted at any time; it holds no user data (live mode off, fresh local state).

## Cost
₹0 recurring — same Render service, same VM, no new dependencies (fonts/Tailwind CDN unchanged).
