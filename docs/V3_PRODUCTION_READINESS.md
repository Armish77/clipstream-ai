# Clipvoro V3 readiness · 15 December 2026

**GO for isolated staging. HOLD public rollout.** The local candidate passes the applicable suite and a real upload-to-download test. Hosted direct-link processing and recovery after storage replacement remain unverified. No push, deployment, paid service or production data access was used for this verification.

## Scope and changes

The comparison used stabilized production `d93a883750a2a37fa020ea0f8476429bf467be0c` for feature parity and the approved V3 parent `a1988f953838c5f97758fc131b0437c8d71ab1b0` for performance. The production sidebar markup is unchanged. Four desktop sidebar captures from the V3 comparison were byte-identical. The approved black-and-gold design remains in place.

- Editor and player share the server caption presentation rules. Editing a phrase now invalidates stale word highlights. The editor preserves clip-specific changes, responds to scrubbing and undo, and releases detached controls. Low-resolution square and wide exports keep their aspect ratios.
- Signed-in users can recover completed local exports through `GET /api/library/exports`. The app indexes them after credit settlement, checks ownership, excludes unfinished files and limits the list to 50 recent entries. It uses private, non-cacheable responses for protected media and job status.
- Account and workspace transitions discard stale data. Sign-out, recovery, referrals, disabled purchases, saved drafts, mobile navigation, policies and keyboard dismissal have browser coverage.
- The browser avoids fetching the hidden sample at startup and stops animation work for paused results. The sample still plays on selection.

## Measured evidence

| Check | Result |
| --- | --- |
| Repository tests | 596 pass in 87 files plus 23 pass in two disposable PostgreSQL suites. 619 pass, 0 fail, 0 skipped by the runner, 0 cancelled. Three additional external-source cases were explicitly excluded. |
| Recovery and accounting | On an authorized NASA upload, a fresh local account went from 3 credits to 2. Reload, forced server restart on retained storage and a second download preserved exactly one spend and the same MP4 digest. |
| Access | The owner received HTTP 206 for 1,024 bytes. A guest got 401. A second registered user got 403 and an empty export list. |
| Real video | Offline local Whisper produced two clips, 81 cues in the first. The final run took 36.427 s through processing, then 8.053 s from export request to download with three status polls. FFprobe confirmed 28.8 s, 1080×1920 H.264, AAC 48 kHz, 31,931,732 bytes. FFmpeg decoded the complete file without error. |
| Caption comparison | The tester edited a generated cue to “Orbit check”. At 8.16 s the white lettering spanned 53.988% of the original preview width, 30.675% after correction and 30.278% of the MP4 frame. Vertical center was 78.448% versus 78.281%. Bounds stayed stable across 13 decoded frames from 8.0 through 8.4 s. This measures one edited English cue. |
| Browser | Chrome passed at 320, 390, 768, 1024 and 1440 CSS px, including both themes, keyboard, editing, seeking, SRT, mobile recovery and navigation checks. The editor covered three ratios and 19 style choices including off. The control inventory found 226 interactive candidates, no duplicate IDs or unresolved handlers. 65 simulated control checks passed. |
| Accounts | Local browser tests covered sign-up, session restoration, logout, starter allocation, recovery, referral grants of five per party with replay rejected, ad preferences and blocked purchases. Alternate eligibility states, delayed responses, provider actions and workspace failures used fixtures. |

The final and preceding HD exports had the same SHA-256 digest. The two preview captures also matched each other, as did the two extracted frames.

`c2d6a456aa17aa283e7754a48c1bb7cd0c6cb9370c3795b483e6b5aa070ec8c6`

### Local player measurements

Two runs per version in headless Chrome at 1440×940, local assets and external traffic blocked. These are local comparisons only.

| Metric | Approved V3 | Candidate |
| --- | ---: | ---: |
| Initial bytes observed by DevTools | 3,199,059 | 1,716,958 (−46.3%) |
| Animation frame requests over 1.5 s while paused | 848–868 | 0 |
| Caption inputs retained after five editor saves | 54 | 0 |
| DOM nodes after five saves | 9,793–9,804 | 8,906 |
| JavaScript heap after collection, KiB | 3,007–3,011 | 3,076–3,077 |

The heap grew by roughly 68 KiB. Lower request counts and fewer retained elements do not establish a reduction in total process memory or hosted peak RAM.

## Remaining release checks

1. Test an authorized direct link through the intended hosted acquisition worker, Groq and remote render path in an isolated environment. Confirm a complete signed download, failure recovery, accounting and resource headroom. The three excluded cases require authorization for their hardcoded YouTube source.
2. Test retention across instance replacement. Local restart recovery requires the same files and ownership index. It cannot reconstruct removed media, in-progress jobs or historical exports without completion markers. Verify remote storage behavior before promising durable library access.
3. Check the target image's Devanagari fonts, real multilingual captions, crop and split-layout outputs. Some preview effects are source-only. The measured English case does not guarantee pixel parity across every template.
4. Before enabling connected features, verify OAuth, third-party ad delivery, live ingest, publishing and payment settlement in an approved environment. Keep unverified integrations disabled. No live charge or ad impression was requested.

The local test commands and isolation rules are in `docs/VIRACUT_ENGINEERING_STATUS.md`. Evidence artifacts are kept outside the development tree. To reverse this local change after review, revert the single candidate commit on a separate development branch. Keep the media and ownership files together. No database migration was introduced.
