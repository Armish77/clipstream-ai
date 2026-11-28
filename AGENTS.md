# AGENTS.md — ViraCut (clipstream-ai)

Instructions for any coding agent (Codex, Antigravity, Muse, Buffy) picking up this repo.
Read this file, then `docs/VIRACUT_ENGINEERING_STATUS.md`, then `CODEX_HANDOVER.md`.
`CODEX_HANDOVER.md` is the long product/feature brief; this file is how to work on the code.

## What this is

ViraCut (repo name `clipstream-ai`) turns long videos, podcast episodes and live streams into
9:16 (1080×1920) clips with word-by-word karaoke captions, English or Roman Hinglish.

- GitHub (private): `github.com/Armish77/clipstream-ai`
- Production: `https://viracut.dpdns.org/` (Render, Docker, free plan)
- Owner PC path: `C:\Users\armis\.gemini\antigravity\scratch\clipstream-ai`
- Python env on the PC: `C:\clipper\.venv` (set via `CLIPSTREAM_PYTHON`)

## Run it

```bash
npm ci                # package-lock.json is the source of truth; do not upgrade deps
node server/index.js  # http://localhost:3001  (PORT env overrides)
npm test              # node --test tests/  (35 tests incl. 2 live E2E that download YouTube)
npm run probe         # scripts/cloud-probe.mjs: is THIS host allowed to download YouTube?
npm run bench:export <video> 8 23   # real size/time/peak-RSS per export profile
npm run acq-service   # scripts/acquisition-service.mjs: remote acquisition microservice
```

Read `docs/CLOUD_ARCHITECTURE.md` before changing anything about hosting or acquisition:
the YouTube block is per-ASN (measured 2026-11-27), not a code path, and the free-tier facts
(Render 512 MB/0.1 CPU/5 GB egress, Leapcell 3 GB-hours, HF Docker Spaces now paid) are recorded there
with sources and dates.

External binaries the server shells out to: `ffmpeg`, `ffprobe`, `yt-dlp`, and a Python with
`faster-whisper` + `opencv-python-headless` 4.x (see `server/asr-requirements.txt`).
Without ffmpeg/yt-dlp the tests that cover acquisition fail; nothing else in the repo needs
network access.

Useful env vars (all optional, never commit values):

| Var | Meaning |
| --- | --- |
| `PORT` | HTTP port (3001 locally, 7860 in the container) |
| `USE_ACQUISITION_SERVICE` | `0` disables `server/acquisition.js` and falls back to the legacy inline yt-dlp path |
| `LOW_MEMORY` | `1` on the free Render instance: registers the 480p/360p provider and a failed ≤720p download retries low-res |
| `YTDLP_PATH` | path to the yt-dlp binary |
| `YTDLP_PROXY` / `YTDLP_PROXY_URL` | optional egress proxy (paid; not part of the zero-cost plan) |
| `CLIPSTREAM_PYTHON` | Python that has faster-whisper installed |
| `CLIPSTREAM_ASR_MODEL` | Whisper model, default `large-v3` (on the PC); `base`/`small` for CPU-only test boxes |
| `ACQUISITION_*` | max concurrent jobs, max duration, max file bytes, monthly bytes, timeout |
| `GEMINI_API_KEY`, `GROQ_API_KEY` | optional AI engines; without them the local scorer + rules engine run |
| `ACQUISITION_REMOTE_URL` / `ACQUISITION_REMOTE_TOKEN` | split acquisition: fetch media through `scripts/acquisition-service.mjs` on a host whose egress YouTube accepts |
| `ACQUISITION_PROVIDER` | `remote` makes the remote leg the default **and disables every local yt-dlp call** (metadata probe, subtitles, cookies, `YTDLP_PROXY`); unset keeps local yt-dlp first |
| `ACQUISITION_SERVICE_TOKEN` | required by the microservice (it refuses to start without one) |

## Layout

- `server/index.js` — the whole backend (raw Node HTTP, ESM, no framework). VOD/podcast pipeline,
  exports, Drive OAuth/upload, live engine wiring, health, billing/auth/campaigns.
- `server/export-profiles.js` — export delivery profiles (high/standard/low): resolution, CRF,
  preset, 30 fps cap, audio. `POST /api/export-high-res` takes `quality`. Measure with
  `benchmark/export-profiles.mjs`; do not hand-tune encoder flags at call sites.
- `server/clip-planning.js` — pure clip-count / heat-map maths (feasible clip slots, start
  separation, signal renormalisation, peak threshold).
- `scripts/cloud-probe.mjs` — one-command host verdict (egress ASN, acquisition, encode, peak RSS).
- `deploy/freestyle/` — moves **only** the acquisition microservice to a Freestyle Free VM (on-demand,
  pauses on idle, free `*.style.dev` HTTPS domain). `deploy.mjs` provisions, `verify.mjs` is the
  acceptance test to run from outside the VM. Read its `README.md` before changing hosting.
- `scripts/acquisition-service.mjs` — remote acquisition microservice (`/healthz`, `/identity`, `/acquire`).
- `server/acquisition.js` — modular acquisition service: `SourceValidator` (SSRF/DNS-rebinding),
  `ErrorClassifier`, `ResourceBudgetManager` (concurrency + monthly quota), `TemporaryStorageManager`,
  `MediaValidator` (ffprobe), `YtdlpProvider`, `ProviderRegistry`, `VideoAcquisitionService`.
- `server/live.js` — live clipping engine. `server/chatspikes.js`, `server/peakcut-live-brain.js`,
  `server/asr_worker.py`, `server/face_worker.py`, `server/mcp.js`, `server/{auth,billing,campaigns,persist,adskip,captions}.js`.
- `public/index.html` — the entire UI in one file (Tailwind CDN + CSS variables, "Studio Violet" theme).
- `tests/` — `node:test` suites. `scripts/` — build + Windows helpers. `src/` — dead Vite scaffold, ignore.
- `data/` — runtime JSON state; git-ignored, never hard-delete.

## Rules (non-negotiable)

1. **Never print, commit or paste secrets.** `.env`, `data/`, cookies and tokens stay local.
2. **Do not touch production** (merge to `main`, DNS, paid services) without the owner's explicit approval.
   Work on a branch; `staging/acquisition-v2` is the current work branch.
3. **No paid APIs/proxies/hosting** in the pipeline; the free path must keep working.
4. **Preserve the design identity** ("Studio Violet" tokens) and existing features.
5. **Verify before claiming.** A command that ran is not a feature that works. State clearly what was
   and was not verified, with real numbers.
6. **Keep `CODEX_HANDOVER.md` and `docs/VIRACUT_ENGINEERING_STATUS.md` true in the same commit** as the change.
7. Caption engine rules (cue grouping, single-pass silence removal, `CAPTION_LEAD_SECONDS`,
   no export zoom) are documented in `CODEX_HANDOVER.md` — respect them.

## Current known failure modes

- YouTube blocks the Render free instance's IP ("Sign in to confirm you're not a bot"). The supported
  answer is the **split acquisition** worker on a host whose egress is accepted — Freestyle Free is the
  measured one (`deploy/freestyle/`, `docs/CLOUD_ARCHITECTURE.md` §2a). In `ACQUISITION_PROVIDER=remote`
  the app must issue **no** local yt-dlp request: a leftover metadata/subtitle probe there failed
  production on 2026-11-28 as `ProxyError: Tunnel connection failed: 403 Forbidden` before the worker
  was reached. `tests/remote-mode-integration.test.mjs` enforces that (no `-m yt_dlp` invocation, one
  `POST /acquire` per job, delivered MP4 as the source). Do **not** add cookie, PO-token,
  proxy or CAPTCHA evasion; a `BOTWALL` (429) is a stop signal, not a bug to route around.
  Enforced since 2026-11-28: `ErrorClassifier` marks `BOTWALL` **non-retryable**, the job runner's
  timed bot-wall retries default to **empty** (`BOTWALL_RETRY_DELAYS_MS`), and every access-avoidance
  leg has been **deleted outright** — Piped mirrors, the GitHub fetch worker and its workflow, the
  bgutil PO-token provider plus its `--extractor-args`, the WARP SOCKS egress auto-wired into
  `YTDLP_PROXY`, `server/fetch_pytube.py`, `fetchViaPytubeFix()`, and the `ALLOW_ACCESS_WORKAROUNDS`
  flag that used to gate them. `tests/regression.test.mjs` asserts that a `BOTWALL` produces exactly
  one acquisition attempt and no fallback. Keep it that way: a refusal is reported, not worked around.
- Fresh Python installs break transcription when PyAV 19 is installed — `av<19` is pinned in
  `server/asr-requirements.txt` for this reason.
- `server/face_worker.py` needs OpenCV 4.x (`cv2.CascadeClassifier` was removed in 5).
