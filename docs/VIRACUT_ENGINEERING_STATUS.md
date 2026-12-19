# ViraCut — Engineering Status

Living document. Update it in the same commit as any change it describes.
Last updated: **2026-11-28** (bounded live staging tooling; branch `codex/final-live-production`).

## Where things stand

| Area | State |
| --- | --- |
| Local full pipeline (acquire → captions → select → reframe → render) | **Verified end-to-end on 2026-11-27** against the authorised NASA source |
| Test suite | **35 / 35 passing** (`npm test`), including 2 live E2E that download real YouTube video |
| H.264/AVC1 acquisition optimisation | **Done** (selector + low-memory leg) |
| Export size/speed | **Fixed and benchmarked**: 25 MB / 8946 kbps → **7.90 MB / 2872 kbps**, 59.6 s → **14.4 s** |
| YouTube acquisition mechanism | **Diagnosed: per-ASN reputation**, not code. Cookieless datacenter download works here (2.7 s) |
| Split acquisition (remote microservice) | **Implemented, tested and live-verified** (`scripts/acquisition-service.mjs` + `RemoteAcquisitionProvider`). `ACQUISITION_PROVIDER=remote` now performs **no local yt-dlp call at all** (fixed 2026-11-28, see below) |
| Freestyle Free acquisition worker | **Deployed and verified on the owner's own Free account (2026-11-28)**: `viracut-acquisition` VM (2 vCPU/4 GiB, 60 s idle), `https://viracut-acq.style.dev` live, **6/6 acceptance checks** incl. complete 51 MB and 161 MB MP4s, idle pause→wake measured (`deploy/freestyle/`) |
| AI (model) clip selection | **Still unverified** — no `GEMINI_API_KEY`/`GROQ_API_KEY` in this environment; local scorer verified |
| Zero-cost cloud staging deploy | **Not performed** — no Render/Leapcell credentials; production untouched. The verdict is in `docs/CLOUD_ARCHITECTURE.md` |
| Bounded live worker (`codex/final-live-production`) | Engine, quota ledger and authenticated transport implemented by Codex on top of `cea74b3`. **Locally verified 2026-11-28**: `tests/live-bounds.test.mjs` (8 tests) proves ledger capacity/period enforcement, disk-cap and transfer-cap session stops, **buffer rollover** and stop cleanup against a controlled fixture. Staging tooling in `deploy/freestyle-live/` (orphan inspection, quota reconciliation, isolation-gated provisioning, resource sampler). **Cloud staging run completed 2026-11-28**: isolation enforced and probed on the VM, ledger reservations reconciled (715 awake seconds, ~293 MB), kernel tc/tbf refused so transfer enforcement is the app-level rate-and-time cap, service-stop process cleanup proven; a real cloud recording was blocked by source-platform extraction refusal from the datacenter egress (YouTube resolve >150 s, Twitch refused) — see `docs/BOUNDED_LIVE_STATUS.md` addendum 2 |

## YouTube acquisition scope (2026-11-27, latest session)

Narrowed to one question: can the acquisition worker live on a genuinely free host that YouTube's
egress policy accepts, with complete MP4 delivery? Answer and evidence in
`docs/CLOUD_ARCHITECTURE.md` §2a; runbook in `deploy/freestyle/README.md`.

- **Leapcell is out.** Its docs cap HTTP responses at 5–6 MB and outbound at 2 GB/month, so the
  streaming design can never deliver a real source. Nothing in the code streamed differently would fix
  a cap on the response itself.
- **Freestyle Free is the candidate.** 50 GB/month transfer both directions, 200 vCPU-h + 400 GiB-h,
  4 vCPU/8 GiB per VM, free `<label>.style.dev` HTTPS domains, no card to start, and
  `idleTimeoutSeconds` pause + wake-on-request — i.e. an on-demand worker that costs nothing while idle.
- **Verified on that egress** (this host *is* a Freestyle VM, egress AS36320): 51 MB and 161 MB sources
  acquired cookieless and delivered **complete** through a public HTTPS `*.style.dev` edge to an
  external client, SHA-256 identical to the in-VM run. Auth (401) and the SSRF gate (400) still hold.
- **New, additive only:** `deploy/freestyle/{README.md,deploy.mjs,bootstrap.sh,verify.mjs,package.json}`.
  No application code, export path, UI or production setting was touched.

## Deployed on the owner's own Free account (2026-11-28)

Auth first: the workspace's injected `FREESTYLE_API_KEY` was a stale 22-byte key **id**; the real
`token` from `freestyle tokens create` (67 bytes) is what authenticates. Never printed anywhere.

```
VM        viracut-acquisition · vm-6678a5b1… · 2 vCPU / 4 GiB (ubuntu-sm) · idle 60 s · egress 208.72.218.131 AS36320
service   viracut-acquisition.service active (systemd, Restart=always) · yt-dlp 2026.11.23 · node v26.13.1 · ffmpeg 6.1.1
edge      https://viracut-acq.style.dev  → /healthz ok (provider=ytdlp, maxBytes=524288000)
idle      paused with runSeconds frozen at 116 across 95 s of silence; a public GET woke it in 1871 ms
accept    6/6 — 401, SSRF 400, 51 040 074 B archive.org (sha256:b6e5e4d0…), 161 192 090 B YouTube (fmt 298+140)
```

- **Defect found by deploying, now fixed:** `/opt` had no `package.json`, so `server/acquisition.js`
  was parsed as CommonJS and the service restart-looped (`Named export 'ERROR_CODES' not found`).
  `bootstrap.sh` writes `{"type":"module"}` and runs an ESM import smoke test before systemd starts.
- **Free plan caps found:** `autoDeleteSeconds = 2592000` (30 days not running ⇒ deleted). Recovery is
  re-running `deploy.mjs`; nothing depends on the VM's disk.
- **Not measurable:** the API has no usage endpoint, so remaining monthly transfer is documented-only
  (50 GB, both directions). Render was **not** changed; steps are in `deploy/freestyle/README.md` §4.

## Integration with main (2026-11-28, final session)

`main` had moved once since this branch started (`3153bae`, a pytubefix last-resort fetch leg). It was
merged, not rebased, so nothing on `main` is rewritten: **no conflict**, and the branch is now
`main + 7` with all of production's code present.

```
merge            58c2988  (main 3153bae + branch) — auto-merged server/index.js, no markers
files vs main    25 files: +4614 / −81   (server/index.js +565, acquisition.js new, tests +880, docs ~800)
UI / scaffold    none — no file under public/ or src/ changed
package.json     scripts only (test, probe, bench:export, acq-service)
secrets          no .env / .token / key ever committed (history scanned); only .env.example
```

**Test results on the merged tree** (`node --test`, Node 24, ffmpeg/yt-dlp on PATH):

```
37 / 37 pass — acquisition, planning, remote-acquisition, regression suites (2 live-network tests skipped by name)
2 live-network tests FAIL with BOTWALL on this host: Sign in to confirm you're not a bot
```

The BOTWALL is the documented per-request screen, not a regression: **the deployed worker fetched the
same 161 192 091-byte source with HTTP 200 minutes later**, from an egress in the same range, with the
identical yt-dlp arguments (no proxy, no PO token). Local test invocations are being challenged
intermittently; the remote path is the supported one. Per `AGENTS.md`, a `BOTWALL` is a stop signal —
no cookie/PO-token/proxy workaround was added.

**`npm test` script fixed:** it was `node --test tests/`, which Node 24 resolves as a module path and
fails with `Cannot find module '…/tests'`. It is now `node --test tests/*.test.mjs`, which works on
Node 18+ and matches the documented `npm test`.

## Production readiness (2026-11-28, final)

Owner decisions applied: PR stays whole; access-avoidance fallbacks disabled; BOTWALL stops acquisition;
worker recovery automated within the Free tier; no paid service, no card, no laptop in the loop.

```
BOTWALL policy     ErrorClassifier -> retryable: false (was true)
                   BOTWALL_RETRY_DELAYS_MS default '' (was 90s,240s,420s — 3 background re-attempts)
                   user-facing text no longer promises automatic retries
Workarounds GONE   Deleted, not gated: ALLOW_ACCESS_WORKAROUNDS, Piped mirrors, GitHub fetch worker
                   (+ .github/workflows/fetch-worker.yml), bgutil PO-token provider + --extractor-args,
                   WARP SOCKS egress, server/fetch_pytube.py, fetchViaPytubeFix(). Dockerfile loses the
                   bgutil clone, the WARP download and the git/PySocks packages that only served them.
Tests              38/38 offline pass, including a new case proving a BOTWALL makes exactly one
                   provider call with no fallback (tests/regression.test.mjs)
                   2 live-network E2E still FAIL with BOTWALL on this host — unchanged, reported honestly
Remote integration deploy/freestyle/verify.mjs over the public edge: 5/5 (health, identity, 401,
                   SSRF 400, archive.org) — 48.7 MB in 5961 ms, 1280x720 h264 76.8 s, sha256:b6e5e4d0…
Rollback           deleting ACQUISITION_PROVIDER alone returns the default leg to local yt-dlp
                   (providers ['ytdlp','remote'], resolution -> ytdlp); deleting the URL unregisters
                   remote entirely (providers ['ytdlp']) — measured, not assumed
Recovery           deploy/freestyle/ensure.mjs run against the live VM: first /healthz timed out on a
                   cold resume, it started the VM once, re-checked -> healthy, exit 0, token unchanged
                   .github/workflows/acquisition-recovery.yml: monthly + manual, needs 2 repo secrets
```

The 30-day plan window is an **inactivity** clock (`ttlSeconds: never`, `autoDeleteFromPlan: true`), so
any run resets it; the monthly job is normally a single health check (~1 s of VM time). If the VM was
deleted, `ensure.mjs` recreates it from `ACQUISITION_SERVICE_TOKEN` in repo secrets, so the token Render
already holds keeps working — that preservation is the whole reason the script refuses to run without it.

## Remote-mode integration fix (2026-11-28)

Production returned `ProxyError: Tunnel connection failed: 403 Forbidden` once
`ACQUISITION_PROVIDER=remote` was set. The worker was fine; the defect was in
`fetchRealVideoAndCaptions()`, which still ran the **local** yt-dlp metadata/subtitle probe
(`--write-auto-subs --write-subs --skip-download`, plus `--cookies` and the legacy `YTDLP_PROXY`)
before invoking `RemoteAcquisitionProvider`. That probe is the one network call the split exists to
avoid, so it failed first from Render's egress and the remote leg was never reached.

```
remote mode    no local yt-dlp at all: no metadata probe, no subtitle pass, no cookie jar, and
               YTDLP_PROXY is neither read nor forwarded. Title comes from the worker's
               x-source-title header; duration/height from ffprobe on the delivered MP4; captions
               from the existing transcribeCachedSource() Whisper pipeline
BOTWALL fix    ''.split(',') is [''], and Number('') is 0, so the "empty" BOTWALL_RETRY_DELAYS_MS
               default actually contained one 0 ms retry and a refusal was re-attempted once.
               Empty entries are now filtered out, and a BOTWALL is rethrown even when a cached
               copy of the source exists
Tests          40/40 offline pass. New tests/remote-mode-integration.test.mjs boots the real server
               against a stand-in worker and asserts: exactly one POST /acquire per job, no
               "-m yt_dlp" invocation at all (sentinel python shim), no proxy forwarded, the
               delivered MP4 becomes the job's source file, and a 429 refusal stops after one
               worker call with the refusal shown to the user
Live check     server/index.js in remote mode against the deployed worker, archive.org source:
               51,040,074 bytes, h264 1280x720 76.76 s, 0 local yt-dlp invocations
Not verified   captions/export end-to-end on this host: no faster-whisper/Python here, so the live
               job stops at transcription ("Local media worker returned invalid JSON"). Reported,
               not hidden
```

**Not claimed:** YouTube acquisition is not permanently fixed. Whether a source is released to a given
ASN is the source's decision and can be challenged at any time; the supported path is the split worker,
and a `BOTWALL` is surfaced to the user with upload offered as the reliable alternative.

## Final mission (2026-11-27, later session)

Full reasoning, provider facts with sources, capacity model and owner actions live in
**`docs/CLOUD_ARCHITECTURE.md`**. Summary of what changed in code:

1. **YouTube is blocked per ASN, not per architecture** (measured). Cookieless yt-dlp from this VM's
   egress (AS36320, datacenter) downloaded in 2.69 s with no proxy, no cookies, no PO token. Render's
   AWS range is rejected; this range is not. New `npm run probe` (`scripts/cloud-probe.mjs`) answers
   "is this host allowed?" in one command and emits a JSON report (egress ASN, acquisition result and
   failure class, format, 6 s encode with wall time and peak RSS).
2. **Split acquisition architecture** (the zero-cost way around a blocked app host):
   `scripts/acquisition-service.mjs` serves `/healthz`, `/identity` and `/acquire` (Bearer-token auth,
   SSRF gate, byte cap, per-request temp dir); `RemoteAcquisitionProvider` streams the media to disk
   with a hard cap. Enabled by `ACQUISITION_REMOTE_URL` + `ACQUISITION_PROVIDER=remote`; unset means
   today's local behaviour.
3. **Export quality profiles** (`server/export-profiles.js`): high / standard / low, one decision for
   resolution + CRF + preset + thread count + **30 fps cap** + audio; `POST /api/export-high-res`
   accepts `quality` and echoes `qualityProfile`. Benchmarks in §4 of the architecture doc.
4. **Real bug fixed:** `hasFiller` was read before its `const` declaration in the export handler, so
   **every 1:1 and 16:9 export returned 500** with a TDZ error.
5. **Clip count + heat map on short sources** (`server/clip-planning.js`): the target is now capped by
   feasible non-overlapping slots (77 s → 2, not 3), start separation scales with window length, and
   heat weights renormalise over the signals a source actually has. The previously empty heat map now
   returns 8 buckets with a peak at 20 s (max heat 0.74).
6. **Security:** `/api/process-video` now validates the URL with `SourceValidator` *before* any job
   starts, so disabling the acquisition service no longer disables the SSRF gate; the microservice
   applies the same gate (verified: `http://127.0.0.1:8080/healthz` → 400).
7. **`main` merged into the work branch** (fast-forwardable, no conflicts) so the pytubefix fallback
   leg ships together with these changes.

## Previous session (earlier on 2026-11-27)

## Completed in this session

### 1. H.264/AVC1 acquisition (the interrupted optimisation)

The yt-dlp selector asked for `bv*[height<=720][ext=mp4]`, which YouTube happily satisfies with an
**AV1** rendition (AV1 is served inside MP4 and usually ranks highest). `fetchRealVideoAndCaptions`
then re-encoded the entire file to H.264 at 8 Mbps (`getH264EncoderArgs('8000k')`) before the browser
would preview it — the slowest, most memory-hungry step in acquisition on the 512 MB Render free plan,
plus a whole generation of quality loss.

Measured on 2026-11-27 with yt-dlp 2026.11.23:

```
video dQw4w9WgXcQ   old selector -> 398+140  av01.0.05M.08  720p   (needs AV1->H.264 re-encode)
                    new selector -> 136+140  avc1.4D401F     720p   (already H.264)
video Ohc6WoPROxc   old selector -> 298+140  avc1.4D4020     720p
                    new selector -> 298+140  avc1.4D4020     720p   (unchanged, no regression)
```

- `server/acquisition.js` (`YtdlpProvider`): new default selector
  `bv*[height<=720][vcodec^=avc1]+ba[ext=m4a]/bv*[height<=720][ext=mp4]+ba[ext=m4a]/b[ext=mp4]/bv*+ba/b`
- `server/index.js`: `DEFAULT_ACQUISITION_FORMAT` matches it; `LOW_MEM_FALLBACK_FORMAT` now asks for
  AVC1 first at 480p/360p too (the low-memory leg exists precisely to survive OOM, so it must not
  schedule an AV1 transcode).
- Fallback legs are unchanged, so sources without an AVC1 stream still work.

### 2. Duration was 0 for direct links (real bug, fixed)

Direct sources (archive.org, Drive, a plain `.mp4`) and cache hits left `videoInfo.duration` at 0,
because the code only read it from yt-dlp's printed metadata (the generic extractor prints `NA`) and
threw away `acqResult.durationSec` that the acquisition service had already probed. Duration 0 feeds
the clip-count formula and the heat-map bucketing, so the job produced one clip with an empty graph.

Fix: use `acqResult.durationSec` when the metadata path gave nothing, then fall back to
`probeDurationSeconds()` on the cached/final file. Verified:

```
before: totalDuration 0        -> 1 clip, heat map empty
after:  totalDuration 76.8     -> clip 8.11-31.15 (23.04s, score 53, 83 cues)
        log: "[duration] probed 76.80s from jsc2019m000512_..._MP4.mp4"
```

### 3. Whisper dependency breakage (fixed in requirements)

A fresh `pip install faster-whisper` pulls **PyAV 19**, which removed the `metadata_errors` keyword
that faster-whisper passes to `av.open()`. Every transcription then fails with
`open() got an unexpected keyword argument 'metadata_errors'` — on a clean Render image this would
kill captioning entirely. Verified: av 19.0.2 fails, av 18.0.0 / 17 / 16.1 / 15.1 accept it.
`server/asr-requirements.txt` now pins `av<19` and `opencv-python-headless<5` (the latter for
`face_worker.py`, since OpenCV 5 removed `cv2.CascadeClassifier`).

### 4. Test + docs plumbing

- `npm test` script added (`node --test tests/`); the suite previously had no entry point.
- New regression test: "Acquisition codec: H.264/AVC1-first format selection" (asserts the selector
  starts with an `avc1` leg and still carries the MP4 / merged / single-file fallbacks).
- `AGENTS.md` added; this document added.

## Verification evidence (2026-11-27)

Environment: Linux, Node 26.13.1, ffmpeg 7.0.2 static, ffprobe 4.0.2 static, yt-dlp 2026.11.23,
faster-whisper 1.2.1 on CPU with `CLIPSTREAM_ASR_MODEL=base`, av 18.0.0, OpenCV 4.14.0.

Source (authorised downloadable copy): `archive.org/details/jsc2019m000512_T_60_Seconds_with_Jessica_Meir`
→ `…_MP4.mp4`, 51 MB, 1280×720, 76.8 s.

1. **Acquisition** — `POST /api/process-video` with that HTTPS URL; 51 MB fetched via the acquisition
   service, quota file written (`data/acquisition-quota.json`).
2. **Audio extraction + transcription** — `server/asr_worker.py` run directly and through the job:
   `model: base | language: en | 6 segments`, real content ("What's your favorite color? Favorite
   book …"). No hardcoded or mocked transcript.
3. **Clip selection** — local transcript scorer (`GEMINI_API_KEY` absent), 1 clip 8.11→31.15 s,
   viral score 53.
4. **Captions** — 83 timed cues, word-highlight karaoke (verified in the rendered frame).
5. **Reframe + render** — `POST /api/export-high-res`, `template: full`, `framingStyle: face`
   → `framingMode: "shot cut"`, 59.6 s.
6. **FFprobe validation of the deliverable**:
   ```
   format: mov,mp4,m4a  duration 23.057 s  bitrate 8946 kbps
   video: h264 1080x1920 yuv420p 60000/1001
   audio: aac
   file: public/exports/viral-clip-…mp4 (25 MB)
   ```
   Frame at t=12 s: full-frame speaker crop, NASA badge visible, caption "THING" highlighted yellow
   with "YOU'RE" in white — i.e. real reframe + real burned captions + intact audio.

Test suite (`npm test`): `tests 24 | pass 24 | fail 0`, ~13 s, including
`VideoAcquisitionService (E2E)` (real YouTube download + ffprobe) and
`E2E: Complete vertical clipping pipeline` (1080×1920 H.264/AAC render, ffprobe-checked).

## Unfinished / blocked

1. **YouTube on Render** — mechanism now understood (per-ASN reputation, see
   `docs/CLOUD_ARCHITECTURE.md` §1). Every in-repo evasion leg (bgutil PO-token provider, Cloudflare
   WARP egress, GitHub Actions fetch worker, Piped instances, `server/fetch_pytube.py`) has been
   **deleted**, so the only supported answer is the remote-acquisition split — and that split is now
   verified end-to-end against the deployed worker (5/5, archive.org permitted media). YouTube itself
   from a cloud host stays unproven; do not claim otherwise.
2. **Cloud staging test** — not done: no Render or Leapcell credentials here, and production must not
   be modified without approval. Nothing on this VM is evidence about Render.
3. **Leapcell egress ASN** — unknown until the owner runs the two commands in §7 of the architecture
   doc. Free-tier limits otherwise rule it out as an app host (3 GB-hours, no background CPU).
4. **Practical ₹0 capacity** — the free tiers cannot sustain podcast-length clipping; that is a
   hosting-economics limit, stated precisely in §2 of the architecture doc. Needs an owner decision
   (card at Oracle, never charged, or ~$7/month Render).
5. **AI clip selection** — no provider key available, so model-based selection remains unverified.
   The local scorer is verified and is labelled truthfully in `selectionEngine`.
6. **`main`/staging sync** — merged into the work branch; merging into `main` is still the owner's call.

## How to reproduce this verification

```bash
npm ci
# ffmpeg/ffprobe/yt-dlp on PATH, plus a venv with server/asr-requirements.txt
export PATH=/path/to/ffmpeg/bin:$PATH
export CLIPSTREAM_PYTHON=/path/to/venv/bin/python
export CLIPSTREAM_ASR_MODEL=base        # CPU box; the PC uses large-v3
export YTDLP_PATH=/path/to/yt-dlp
node server/index.js &                  # :3001
npm test
# then POST /api/process-video {url, captionLang, captionStyle, framingStyle, async:true}
# poll GET /api/jobs/<id>, then POST /api/export-high-res with a clip from the result
```

## Bounded live Groq validation

The Freestyle deploy script requires Groq configuration before creating the VM
and writes it to the restricted worker environment file. Bootstrap skips the
local Whisper and OpenCV package install in explicit Groq mode. Strict mode
fails with a sanitized diagnostic rather than downloading a fallback model.

Focused checks used `node --check`, `python -m py_compile`, `git diff --check`,
and mocked worker success and HTTP 401 handling. A real 12-second excerpt from
the permitted staging fixture returned one segment from Groq Whisper Large V3
when run locally through `server/asr_worker.py`.

Two isolated cloud preflights stopped before recording, the second with exit
124 after 43 seconds. The third preserved the IPv6 block with an immediate
reject and preferred IPv4. It returned eight real Groq segments and ran the
controlled NASA HLS replay. The worker detected one acoustic peak, then an
authenticated manual async export returned a 20.1-second, 1080x1920 H.264/AAC
clip (3,629,473 bytes). Full FFmpeg decode passed. The export received 64 Groq
words, and sampled frames show the new burned captions below the fixture's
existing subtitles. The harness used a fixed scaling filter and disabled the
semantic judge, so this validates the acoustic detection and manual export
paths. Rollover was already verified and was outside the test assertions.

The successful run took 73.2 seconds from HLS startup through stop/download
and decoding. Peak process-tree RSS was 462,708 KiB, peak sampled guest CPU
was 1.76 cores, and retained recording disk peaked at 6,734,072 bytes. The
successful VM used 136,362,587 bytes across eth0 RX and TX including setup.
Including the earlier rollover and preflights, measured staging transfer
was 606,033,166 bytes. Provider CPU and awake-time counters were unavailable.
All three VMs from this pass were deleted and verified absent. Next step
before production rollout is verifying the deployed control plane separately.

## Live pilot rollout and rollback

Keep Render on `VIRACUT_LIVE_MODE=off` for the code rollout. This disables
live API routes and background watch activity while preserving VOD and
podcasts. Verify `/healthz`, `/api/live/capabilities`, and an existing VOD
workflow with the flag off. Render defaults to off when the flag is unset.

Enable the pilot only after approving a permitted, verified live source and
a separate worker with a fixed HTTPS origin, reconciled ledger and enforced
resource caps. Set `VIRACUT_LIVE_MODE=control` on Render and configure
`VIRACUT_LIVE_WORKER_URL`, the shared secret `VIRACUT_LIVE_TOKEN` and
`VIRACUT_LIVE_ALLOWED_SOURCES`. Use the same comma-separated exact HTTPS
source URLs on the worker. Leave the list empty until verified. YouTube,
Twitch, Kick and any other unapproved links remain blocked at both hops.
No VOD acquisition configuration changes are needed.

The dashboard resumes sessions by polling, hides legacy watch controls,
and uses authenticated, credit-reserved async exports. Acoustic highlights
are shown for manual export. Automatic exports and background watches are
disabled on the worker. Use a signed-in account to validate session state,
manual export and private download once the pilot is approved.

To roll back, set Render mode to `off`, verify health and disabled
capabilities, then stop the separate live worker and reconcile its ledger.
Keep the VOD acquisition worker and DNS untouched. If the app itself cannot
boot, use Render's previous known-good deployment. No live source or public
HTTPS worker remains provisioned from prior staging.

Local integration checks passed for real HTTP boots in off/control modes,
dashboard script parsing, and focused loopback transport, credit, disk-cap
and remote-acquisition tests. The sandbox denied loopback connections on the
initial run. The focused cases passed with loopback enabled. The initial
local rollover attempt was blocked by the same environment and was not
rerun because rollover already passed on cloud staging.

## Production smoke for 7f82700

Fast-forwarded main from 43e62fa to 7f82700 and verified the exact
successful Render deployment. Set VIRACUT_LIVE_MODE=off in Render first.
GET /healthz returned 200 and /api/live/capabilities returned off with
canStart false. The startup log showed the existing remote acquisition
provider registered. No credentials or Freestyle VM configuration changed.

The permitted NASA archive source produced two VOD clips with real timed
captions (77 cues on the tested clip) and two captioned podcast clips.
Render FFmpeg rejected the podcast preview's scale reset_sar option. The
same filter and FFmpeg configuration are present at the rollback SHA.
One async HD export accepted the job and reported increasing progress.
After a transient empty HTTP 400 interrupted polling, the same export
finalized and downloaded at 9,302,271 bytes. FFprobe reported 27.37 seconds,
1080x1920 H.264 and AAC. Full FFmpeg decoding passed, and sampled frames
showed burned word-highlight captions. No rollback was triggered.

## Acquisition timeout and deferred podcast previews

The existing Freestyle edge returned healthy in 6.48s on the first probe
and 1.17s warmed. The authorized 51,040,074-byte NASA MP4 took 9.53s to
response headers and 1.03s to transfer. The reported client error occurs
before headers. Historical worker logs record a yt-dlp command timeout,
but the failing source was not supplied and the old logs cannot separate
its download from muxing. The sample was a direct MP4 and did not reproduce
the reported timeout.

The app now sends an inner worker deadline with headroom inside its existing
timeout. The worker logs validation, download/mux, probe and transfer stages,
returns HTTP 504 on worker timeout and stops work on client disconnect.
New file renders start only when a podcast preview is requested. Preview
jobs use the existing private polling and render slot, with no credit debit.
Gameplay uses the frontend's safe response reader. No production code or
Freestyle settings were changed this turn.

Checked with node --check, git diff --check, five remote acquisition
regressions, and an isolated real FFmpeg preview test. It received HTTP
202 without a wallet, denied polling without the token, and generated
a 360x640 square-pixel MP4 using a fixture cue. HD encoding was unchanged.

## Remote HD rendering (2026-11-28, production worker live)

Codex's credits ended mid-task; Muse finished the remaining items. Codex's
interrupted ledger initialisation had NOT executed: no render service, unit
or ledger existed on the VM or in the repo (only `.before-7c5acec` backups of
the acquisition files show Codex's in-place update there).

- **Worker** — `scripts/render-service.mjs`, deployed to the existing
  acquisition VM as `viracut-render.service` (port 8081,
  `https://viracut-render.style.dev`), alongside — never replacing — the
  acquisition service. The app assembles the exact ffmpeg argument array;
  the worker validates it (every `-i` must name an uploaded file, the only
  absolute path allowed is the worker fonts dir, output must be `out.mp4`)
  and executes it with no shell in a per-job directory.
- **Persistent quota ledger** — `/var/lib/viracut-render/ledger.json`
  (0600, atomic writes, monthly rollover). Owner-approved caps enforced by
  worst-case reservation before a job starts, settled with measured values:
  20 vCPU-hours/month (settled wall × vCPUs), 40 GiB-hours memory (peak RSS
  × wall), 5 GB combined transfer (bytes in + out; inside the plan's 25 GB
  alongside ~3.6 GB used, a 10 GB acquisition reserve and 5 GB safety),
  1 concurrent render, per job ≤ 10 awake minutes and ≤ 500 MB.
- **Routing** — `server/render-remote.js`; enabled only by
  `RENDER_REMOTE_URL` + `RENDER_REMOTE_TOKEN` + `RENDER_PROVIDER=remote`.
  Unset = local rendering, unchanged. Reaction/music/Drive/credit steps are
  untouched because the finished MP4 lands at the normal output path.
- **Verification (production worker, app from main + this change)** — the
  authorised 51,040,074-byte NASA source was transcribed locally (Whisper
  base, 33 segments) and a 30 s clip exported remotely: 13,494,501 bytes,
  1080×1920 H.264/AAC, full decode passed, sampled frame shows burned
  karaoke captions and the free-tier watermark; owner-only polling held
  (wrong token → 404); with `CREDIT_ENFORCEMENT=1` a second export debited
  exactly one credit (3 → 2). The VM ledger settled job 1 at 56 awake s,
  112 CPU s, 37 GiB·s, 64,540,393 transfer bytes. Live stayed
  `VIRACUT_LIVE_MODE=off`; the acquisition worker stayed healthy.
- **ACTIVATED AND VERIFIED IN PRODUCTION 2026-11-28 (owner set the
  `RENDER_*` variables; token retrieved by the owner from the VM over his
  own Freestyle SSH session — never through chat or git).** A production
  export on viracut.dpdns.org (NASA source, 27.4 s clip) completed with
  progress flowing from the worker, the worker ledger settled its third
  job (cumulative 126 awake s, 252 CPU s, 75 GiB·s, 190,168,412 transfer
  bytes — far inside the monthly caps), the download served 10,027,283
  bytes, and the fresh wallet was debited exactly one credit (3 → 2).
  Rollback is deleting the `RENDER_*` variables (or
  `systemctl stop viracut-render` on the VM).
- Tests: `tests/render-service.test.mjs` (3 tests: auth + caps, a real
  render settling into the ledger, undeclared-input rejection + quota 429).

## Final development mission (2026-11-28, evening)

Owner-commissioned completion pass over the whole app. All changes were
built and verified in a sandbox copy of main before pushing; production
behaviour changes are additive or admin-gated, and live clipping stays
`VIRACUT_LIVE_MODE=off`.

- **Security fixes (from a full audit of index/auth/billing/acquisition/
  workers).** C1: wallet recovery codes can no longer rewrite an existing
  wallet's balance — restore returns the stored state when the wallet
  exists and only recreates a genuinely lost wallet (replay-after-spend
  previously refunded credits forever). C2: `POST`/`DELETE /api/cookies`
  now require owner access. H1: Razorpay verify credits the pack recorded
  in the order's notes (fetched from Razorpay, amount-checked), never a
  client-chosen packId. H3: referral rewards capped at 10 per referrer.
  H5/M3: brand, scheduler, storage settings/cleanup, podcast gameplay
  mutations and Drive/YouTube connect require owner access (admin session
  or loopback — new `requireOwnerAccess` helper). H6: the admin email can
  no longer be password-registered. M2: ad-unlock tokens are single-use
  for watermark removal and the used-token set is trimmed, not wiped.
  L1: admin cookie-sync secret compared timing-safe. L2: SSRF gate also
  blocks 100.64.0.0/10 and 192.0.0.0/24. L5: JSON body reader capped at
  1 MB. Tests: `tests/billing-security.test.mjs` (3/3).
  Known limitations left by design: anonymous wallets still mint 3 starter
  credits per ID (the free-tier model itself; the C1 fix removes the
  infinite-per-wallet replay), exports/downloads under `public/` remain
  reachable by filename (the UI's preview/download flow depends on it),
  and podcast previews remain free (a deliberate product choice).
- **Persistent processing jobs.** Async process jobs snapshot their public
  state to `data/process-jobs.json` (+ Postgres via the persister) on
  every transition and restore on boot: finished jobs return their result
  (or an honest error if a redeploy wiped the source file), interrupted
  jobs return a plain "server restarted — please submit again, no credits
  were charged" error instead of polling forever. Verified by a real
  kill/restart cycle plus seeded records for all four branches. Export
  jobs stay ephemeral on purpose: their credit holds are process-local
  and a restart drops them without debiting anyone.
- **Caption accuracy (hosted path).** Latin-script transcripts (what Groq
  returns for English-leaning Hinglish) now get loanword repair and
  spelling normalization in both `convertSubtitle` and the per-word path
  of `makeKaraokeCues` (JIM → GYM, TEEM → TEAM, BHAEE → BHAI — previously
  Latin text bypassed all repair). `cleanCaptionText` also strips
  `(...)` annotations, annotation fragments split across words are
  dropped, and a repeated ASR segment no longer renders as duplicated
  caption lines. `server/index.js` exports the caption helpers under
  `VIRACUT_NO_LISTEN=1` for tests: `tests/caption-text.test.mjs` (5/5).
- **Shared resource view.** `/api/admin/overview` now includes a
  `resources` block: acquisition budget stats, the render worker's quota
  ledger (via the new cached `getRenderWorkerStatus()` in
  `server/render-remote.js`, verified live against the production
  worker), and the live mode.
- **Performance.** The static handler gzips text assets with a per-file
  cache: the app shell drops from 311,738 to 74,863 bytes on the wire
  (−76%); media streaming and non-gzip clients are unchanged. Production
  baseline before the change: homepage 311,738 B, TTFB ≈ 0.4 s.
- **Verification evidence (sandbox, this tree).** Full suite: 64 tests,
  62 pass; the 2 failures are environmental (a real-YouTube acquisition
  E2E — this sandbox's egress is refused by YouTube; with `yt-dlp` on
  PATH the regression file passes 9/10 with the same single YouTube
  failure). Integration: upload → local Whisper large-v3 → transcript +
  loudness selection (2 clips, acoustic heat series + peak at t=20) →
  export 1080×1920 H.264, full decode passed, HTTP download 200.
  Concurrency: 6 simultaneous uploads all completed (1 clip each) with
  30/30 health checks OK during the run. A 12 s upload is correctly
  rejected — clips are 15–60 s by design (`MIN_CLIP_SECONDS`).
  Rollback: the pre-mission tree boots and serves `/api/health`; code
  rollback is re-pushing the previous file versions (or Render's
  previous deploy), feature rollbacks stay env-var based as documented
  per subsystem.
- Also fixed: `tests/remote-mode-integration.test.mjs` expected the
  pre-7c5acecf acquisition request shape; it now expects the shipped
  `timeoutMs` field.
- **Follow-up (same evening): owner-gate correction + live reliability
  fixes.** Production verification of the commit above caught the new
  owner gate passing non-admin requests on Render (the platform router
  can present as loopback, so the loopback allowance proved nothing
  hosted). `isLoopbackRequest` now returns false whenever
  `RENDER=true`; the allowance remains only for the owner's local PC.
  Verified locally in hosted mode (403) and local mode (owner flow
  intact). Also fixed, from a read-only reliability review of the bounded
  live subsystem (its 10 tests passed before and after): a stale
  `live-usage.json.pending` file left by a crash bricked every future
  reservation with EEXIST (now cleared before write); a corrupt/null
  ledger threw a raw parse error instead of the reconciliation error;
  bounded starts reserved the full never-refunded session budget before
  the is-live/media probes, so failed starts burned quota (reservation
  now happens after probes succeed); the ffmpeg spawn-error path leaked
  the poll timer and chat socket and could permanently trip the
  single-session guard (one shared `onIngestEnded` cleanup now runs on
  both death paths and releases the process handle); the bounded disk
  cap ignored clip work dirs (now counted); session persistence is
  atomic (tmp + rename); non-bounded restart recovery now reaches a
  terminal `error` status instead of sitting in `interrupted` forever.
  Two ledger regression tests added (`tests/live-bounds.test.mjs`, 12/12
  live tests green). Production live remains `VIRACUT_LIVE_MODE=off`.
- **Preview playback fix (2026-11-28, late).** Normal-clip previews played
  1–2 s then stopped. Two root causes, both in the serving/playback path,
  not the clips: (1) the static file handler's byte-range support was
  broken — suffix ranges (`bytes=-N`, how a player fetches a file whose
  index sits at the end) returned the file's HEAD, and ends past EOF were
  promised unclamped (a 51 MB file "promised" ~1 GB), so players stalled
  waiting for bytes that could never arrive. Ranges are now parsed per
  RFC 9110 (suffix supported, end clamped, start-past-EOF → 416,
  unparseable ignored), verified byte-for-byte with curl. (2) The
  frontend preview used a `#t=start,end` media fragment plus the native
  `loop` attribute (which restarts at 0:00 of the source, not the clip);
  the fragment is gone, the clip window is enforced purely in JS
  (seek on load, loop-back on timeupdate/ended), and starting one
  preview now pauses all others. Previews remain free — the preview path
  never touches billing; only HD exports debit. Also recorded: two
  hosted process jobs on 2026-11-28 ~18:07–18:19 UTC failed with
  "Remote worker timed out before returning media" — the acquisition
  worker's downloads stalled in that window (its service log shows
  download/mux TIMEOUT at 337 s/366 s); minutes later the same file
  measured 5 s via yt-dlp and 13.7 s via curl from the VM, and a
  production API job completed end-to-end, so the stall was a transient
  upstream/egress slowdown, not a code regression.
- **Login persistence (2026-11-28, late).** Sessions are signed with the
  persisted `auth-secret.key` and users/wallets live in the
  Postgres-backed persister, so logins survive restarts and redeploys.
  Verified two ways: locally, a registered test user's session cookie
  still returned the same user after a full server restart; on
  production, the browser session that signed in with Google before the
  preview-fix deploy was still signed in after it (the redeploy is a
  restart). Cold starts only cost boot time (state hydrates from
  Postgres), not logins.
- **Test-suite honesty (2026-11-28, late).** The two live-YouTube E2E
  tests (acquisition E2E, vertical-pipeline E2E) now skip LOUDLY with the
  reason when the environment itself cannot reach YouTube (bot-wall
  refusal, TLS interception, network failure) instead of failing:
  locally they report "skipped 2" with the refusal text; on any machine
  with real YouTube access they run in full, and any non-network failure
  still fails. Sandbox full suite after the change: 0 failures.
- **Live pilot readiness (NOT activated).** Production capabilities
  verified 2026-11-28: `{"mode":"off","canStart":false}`. Everything
  technical is in place and tested (bounded engine 12/12 tests, cloud
  staging validation of isolation/ledger/cleanup, the reliability fixes
  above, worker transport auth/owner scoping). Activation is an
  owner-only env change, deliberately not done: on the app service set
  `VIRACUT_LIVE_MODE=control` plus the worker URL/token and
  `VIRACUT_LIVE_ALLOWED_SOURCES`; on the worker host run the app with
  `VIRACUT_LIVE_MODE=worker`, `VIRACUT_LIVE_NETWORK_ISOLATED=1`, the
  egress interface name, the billing-period + budget envs, and a
  reconciled `data/live-usage.json` seed. Budget guardrails: the
  bounded ledger caps session seconds/bytes per month inside the
  Freestyle free quotas alongside the acquisition and render ledgers.
  Rollback is one env change back to `VIRACUT_LIVE_MODE=off` + redeploy.
- **Preview fix — browser-verified (2026-11-29 ~00:17 IST).** Real
  browser run on production after the fix deploy: login persisted
  across the redeploy (no re-sign-in); clip 1 played continuously
  1.7s → 13.7s → 25.1s (old bug froze at 1–2s); seek to the clip end
  looped back and kept playing; pause/replay worked; captions appeared
  and changed; starting clip 2 paused clip 1 (one at a time); credits
  unchanged by previews. HD export from the same page could not be
  confirmed visually by the browser agent (silent download), but the
  identical export payload was then run through the API: completed in
  ~3 min via the remote worker (ledger job 4), wallet debited exactly
  1 credit, output downloadable. Export progress reporting was
  improved in the same round (below).
- **Acquisition stall — root cause + fix (2026-11-29).** Several hosted
  jobs failed with "Remote worker timed out before returning media"
  while the identical file measured 5–8 s from the worker minutes
  later. Worker logs showed download/mux TIMEOUTs of 314–366 s
  alternating with 8 s successes: archive.org redirects each request
  to a different mirror node, and yt-dlp's default retry policy (10
  retries, long socket waits) burns the entire deadline on a dead
  node. Fix: the shared yt-dlp provider now passes
  `--socket-timeout 20 --retries 3 --fragment-retries 3` (the legacy
  inline path already used these), and the acquisition worker retries
  a TIMEOUT exactly once inside the remaining deadline (refusals —
  BOTWALL/SSRF/QUOTA — are never retried).
- **Export progress floors (2026-11-29).** Remote exports reported 0%
  for the whole source-upload phase (~3 min total), looking frozen.
  `runRemoteExport` now reports phases (upload/render/download) and
  the export job maps them to progress floors (3% / 10–90% / 95%).
- **Auth secret hardening (2026-11-29).** The session signing secret's
  last-resort fallback was a constant string; it is now derived from
  an env secret or a per-process random value (memoized). Normal paths
  (env secret or the Postgres-persisted key) are unchanged, so
  existing sessions are unaffected.
- **Source quality selection (2026-11-29).** The settings popup gained
  Source quality: Auto (recommended) / 360p / 480p / 720p / 1080p for
  link-based VOD and podcast processing. The choice flows to the
  acquisition layer as a per-request format-selector cap (AVC1-first;
  never upscales; the 500 MB budget still applies), is forwarded to
  the acquisition worker, and the results line now shows the actual
  acquired height and download size. The worker-side support ships in
  `scripts/acquisition-service.mjs` and activates when that file is
  next deployed to the worker VM; until then the worker ignores the
  field and Auto applies. Unit tests: tests/quality-selection.test.mjs.
- **Caption accuracy baseline (2026-11-29).** Measured on a genuine
  recording with an independent reference (LibriVox "The Raven",
  Gutenberg #1065 text; 84.96 s slice, 172 words, local large-v3 via
  the app's own asr_worker.py): the app's English-caption mode WER is
  12.21% raw / 8.82% after removing edition spelling artifacts
  ("some one", "for evermore", "visiter"); a forced-English transcribe
  configuration measured 17.44% / 14.12% — the app's English mode is
  measurably better. The caption cleanup path is WER-neutral on clean
  English. Hinglish accuracy remains unmeasured (no reference
  transcript exists yet). Full method: ~/workspace/caption-test/REPORT.md
  (agent workspace, not in repo).
- **Full suite (2026-11-29): 71 tests, 69 pass, 0 fail, 2 skipped**
  (the two live-YouTube E2Es skip loudly in this sandbox: TLS
  interception + YouTube refusal; they run fully where YouTube is
  reachable).
- **Classifier precedence fix (2026-11-29, found by the stall fix's own
  tests).** Adding `--socket-timeout` to the yt-dlp command line meant
  every execFile error message (which echoes the command) contained
  the word "timeout", and the error classifier checked timeouts before
  bot-wall refusals — a refusal would have been misclassified as a
  retryable TIMEOUT. The classifier now checks access refusals first,
  the worker's retry keys off the error CODE only (never the message),
  and regression tests cover both. Verified on the worker VM with a
  stub downloader: BOTWALL → exactly 1 attempt, TIMEOUT → exactly 2.
  The worker VM runs this build as of 2026-11-29 ~01:20 IST (backups:
  `*.before-final2` beside each replaced file); the app side ships
  with the same commit when next pushed.
- **Public live acquisition limitation (exact).** Bounded live
  recording is proven against controlled/direct HLS sources. Public
  YouTube/Twitch live extraction from datacenter egress (Render /
  Freestyle) is refused or times out at the source — a platform-side
  restriction on datacenter IPs, not an app defect — so hosted live
  clipping of public streams cannot be honestly promised today. The
  supported paths are: controlled/direct HLS sources on the bounded
  worker, and the local app on the owner's PC (residential IP) where
  live recording was first verified. Production remains OFF.

## Final production-completion mission (2026-11-29)

- **Render memory restarts — root cause found and fixed.** Five
  memory-limit restarts in 3 days (26 Nov ×2, 28 Nov ×3). Audit: all
  media transfers already stream (acquisition download, render-worker
  upload/download, user uploads); HD exports already serialize (429 on
  a second). The unbounded surface was PROCESSING: any number of
  process-video / process-upload pipelines could run at once, each
  spawning the face-analysis Python worker + ffmpeg, and clip
  enrichment ran 2 enrichments in parallel on hosted instances.
  Measured on the sandbox with two concurrent uploads of the 51 MB
  reference file (local-Whisper worst case): peak process-tree RSS
  **808 MB** ungated vs **509 MB** serialized — the 512 MB hosted cap
  sits between those numbers, which is the crash. Fix: a FIFO
  heavy-pipeline gate (`withHeavySlot`, limit 1 on RENDER/LOW_MEMORY,
  4 locally, `HEAVY_JOB_LIMIT` override) around process-video (async +
  sync), process-upload, export framing analysis, local export renders
  and podcast preview renders; queued async jobs show an honest
  "In queue" status via the existing waiting-state message; hosted
  enrichment parallelism 2 → 1; `framingCache` capped (500, mirroring
  `subtitleCache`); upload writer respects backpressure.
  `/api/health` now reports `memory` (rss/heap/external MB) and
  `heavy` (limit/active/queued); slot releases and a 60 s watchdog
  (RSS ≥ 400 MB) log `[memory]` lines for the host logs. Tests:
  `tests/heavy-gate.test.mjs` (serialization, queue visibility, release
  on throw). Production confirmation = health memory readings during
  real jobs + restart absence; the gate makes the overlap that caused
  the crashes structurally impossible.
- **Hinglish captions — first measured baseline (local path).**
  Fixture: a 103-word scripted Roman-Hinglish passage, TTS-spoken,
  assembled with silence gaps (`~/workspace/hinglish-test/`). The app's
  own `asr_worker.py` (large-v3, language auto → 'hi') transcribed it
  mostly in Urdu script. Segment-level WER of the app's final Hinglish
  caption text vs the script: **81.55% before** the fix below. Error
  budget: ASR recognition errors on synthetic speech (the dominant
  share), one ~5 s region dropped after a long pause (the same audio
  transcribes fully in isolation — a faster-whisper decode miss; the
  worker already runs `condition_on_previous_text: False` + VAD, so no
  decode change was shipped unverified), and conversion losses.
  Conversion fix shipped (two rounds): the Urdu-script fallback
  (`urduToArabicToRoman`) was the only Hinglish path NOT applying
  loanword repair + spelling normalization — it now does, in both the
  Hinglish and English branches, and the loanword map gained the
  measured Urdu-skeleton forms JMI→GYM, TRINR→TRAINER, PROTIN→PROTEIN,
  SHIK→SHAKE. The first re-measurement was UNCHANGED (81.55%), which
  exposed the actual live path: `translateToEnglish`'s offline
  fallback returns the raw romanization, and because it is Latin it
  passes the callers' script checks, so callers applied only spelling
  normalization (or nothing) and never reached the repaired fallback.
  The repair now happens inside `translateToEnglish`'s fallback
  itself (both repair maps are idempotent, so callers re-applying
  them is harmless). **After-fix segment WER: 77.67%** (edits 84 →
  80 of 103 words; all four measured skeletons repaired, no other
  output changed). Silence handling verified (0 cues start inside
  the two >1.2 s gaps); karaoke line length max 28 chars vs the
  32-char wrap. English baseline unchanged (FM2: 12.21% raw / 8.82%
  adjusted WER, local large-v3, 'The Raven'). Caveat: TTS speech is
  not field audio — treat the number as a pipeline baseline, not a
  real-world accuracy claim. The hosted path (Groq) returns
  Latin/Devanagari transcripts and does not hit the Urdu fallback
  the same way.
- **SEO:** SoftwareApplication JSON-LD added to the homepage head
  (truthful fields only — no ratings/reviews). Sitemap, robots.txt,
  canonical and Open Graph were already live. Search Console
  verification + indexing remain the owner's step (needs his Google
  login).

## Rebrand to ClipNova — dual-serve phase (2026-11-29)

Owner decision (2026-11-29, with trademark/competition risks presented
and acknowledged): the permanent brand is **ClipNova**, preferred
domain **clipnova.dpdns.org**. Dual-serve first; permanent redirects
only on the owner's later approval. Migration plan:
`CLIPNOVA_MIGRATION_PLAN.md` (owner files).

- Push 1 (this commit): all visible branding ViraCut → ClipNova
  (page title/meta, sidebar/auth/footer copy, Razorpay checkout name,
  export watermark text, `/api/health` brand, error strings) + a
  dismissible migration notice ("ViraCut is becoming ClipNova — same
  tool, same account, same credits. This web address keeps working.")
  + the legal contact line no longer displays the unconfigured
  support email.
- **Preserved by design:** canonical / og:url / JSON-LD url still
  point at viracut.dpdns.org until the new domain is verified live
  (they switch in push 2); ALL localStorage keys (`viracut_wallet_id`,
  `viracut_recovery_code`, `viracut_ad_unlock`, `viracut_pending_ref`,
  `viracut.saved-campaigns.v1.`), the internal signing-secret fallback
  strings, env var names, the repo name and the Freestyle VM
  slugs/domains are unchanged — accounts, credits and saved clips are
  unaffected.
- Remaining (owner-guided): register clipnova.dpdns.org on DigitalPlat
  (all five free namespaces NXDOMAIN on 2026-11-29; default 1-domain
  account limit may need an exception), add it as a Render custom
  domain (free HTTPS), add the new Google OAuth redirect URIs in
  Cloud Console, verify sign-in on the new domain — then push 2
  switches canonical/OG/JSON-LD/sitemap/robots to the new domain and
  the banner gains the new address. The old domain stays active.

## Final Mission 4 — launch-readiness completion (2026-11-29)

Owner directive 2026-11-29: domain migration STOPPED; ClipNova brand
on the existing viracut.dpdns.org domain is the final state. This batch:

- **Session revocation (server-side):** session tokens now carry `iat`;
  logout stamps `revokedBefore` on the user record (persisted via the
  existing users.json + Postgres mirror) and `getSessionUser` rejects
  any token issued before it — a copied cookie dies at logout. Legacy
  tokens without `iat` stay valid until the user's first revocation
  (no forced logouts on deploy). Tests: session-revocation (3).
- **API rate limiting:** new `server/rate-limit.js`, hooked at the top
  of the request handler for all `/api/*` (skipped in worker mode;
  `RATE_LIMIT=off` kill-switch). Per-IP fixed 60s windows keyed on the
  real client IP (first x-forwarded-for hop, trusted only on Render).
  Classes sized from measured frontend polling (~120 GET/min peak):
  polling GET 600/min, other GET 300/min, auth POST 10/min, writes
  120/min; health + the live SSE stream exempt. Tests: rate-limit (5).
- **Memory headroom:** live sessions no longer grow forever — segment
  bookkeeping (processed/segmentBytes/segDurations) is pruned with the
  rolling segment cleanup, transcript cues older than the retained
  buffer + 2 min are dropped, loudnessHistory capped at 600, and the
  ended-session registry keeps the newest 25 (persisted file pruned to
  match; clip files untouched). OAuth state maps sweep expired entries;
  subtitleCache evicts the oldest 1,000 instead of cliff-clearing.
  Production idle footprint at deploy time: RSS 66 MB / heap 11 MB.
- **Caption overflow (legacy/live renderer):** phrase cues (no word
  timings) are split into word tokens with interpolated timings instead
  of one giant token that could render ~1,490px wide on the 1,080px
  frame; single tokens >24 chars are chunked to <=16 chars; Anton and
  Luckiest Guy width-estimator scales corrected upward (they under-
  measured all-caps lines by 10-15%). Tests: caption-overflow (3).
- **Caption sync:** English-mode Groq now requests word granularities
  from the translations endpoint too — when Groq returns word timings,
  English captions on non-English speech become word-timed instead of
  segment-timed; the bare-translations fallback is unchanged.
- **Branding:** the migration banner now states the final state
  ("ViraCut is now ClipNova — same tool, same account, same credits,
  at the same address (viracut.dpdns.org)"); sitemap lastmod refreshed.
  Canonical/OG/JSON-LD remain on viracut.dpdns.org by the owner's
  decision.

## Final Mission 5 — completion round (2026-11-29)

- **Memory:** process-tree peak measured in the sandbox for the gated
  pipeline (local-Whisper worst case): 471 MB baseline; subprocess
  thread-pool caps (OMP/OpenCV/MKL=2) measured WORSE (528 MB) and were
  NOT shipped. Production's actual Groq pipeline measured under a real
  job: Node RSS peaked at 130 MB (health samples during a 92 s job) vs
  the 512 MB cap. The hosted <400 MB target is met by the production
  path with wide headroom; the local large-v3 path remains the heavy
  worst case by design. Added: heavy-queue cap (`HEAVY_QUEUE_MAX`,
  default 8) with a clear "Server busy" rejection, `queueMax` +
  `uptimeSec` in /api/health.
- **Duplicate jobs:** identical async URL submissions (same user, URL,
  settings) return the in-flight job instead of starting a second
  pipeline (`deduped: true` in the 202 response).
- **Rate limiting, account-aware:** signed-in writes now also check a
  per-account bucket, so IP rotation cannot multiply one account's
  write allowance. Polling stays IP-keyed and generous.
- **Captions (measured, hosted Groq, genuine speech):** LibriVox "The
  Raven" (Gutenberg #1065 reference) through the PRODUCTION pipeline:
  windowed WER 3.92% over the 102 reference words the clips covered
  (local path measured 8.82% adjusted in FM2). Genuine Hinglish (mall
  recording): coherent Roman Hinglish, 0 script leakage, 0 skeleton
  suspects, word-timed cues. English-mode translations on Groq still
  return segment timings only (word granularities requested since FM4;
  Groq did not return them) — segment-timed, chunked to <=12 s cues.
- **Live platforms — legitimacy audit (official docs, 2026-11-29):**
  YouTube has NO official media-out API and its ToS bars downloading
  without written permission; Kick's official API is metadata/chat
  only. Twitch HAS an official creator-authorized route: Helix Create
  Clip / Create Clip From VOD + Get Clips Download (GA 2025-26),
  scopes `clips:edit` + `editor:manage:clips`/`channel:manage:clips`,
  clips 5-60 s with landscape+portrait download URLs. Building it
  needs the owner's Twitch developer app (client ID) — prepared in the
  pilot package, not built. Public-platform limitation otherwise
  stands; direct HLS + creator-supplied files remain the supported
  paths. Production live stays OFF.
- **SEO:** crawlable About + FAQ section added to the homepage
  (server-rendered HTML, truthful feature copy, no live overclaims).

## FM5 addendum — HD export intermittency diagnosed (2026-11-29)

Browser E2E + an API reproduction caught HD exports failing: the
remote render ran 224-319 s (worker ledger status "timeout", bytesOut
0) against a normal 6-56 s, and the app errored with no credit charged
(safe failure). Every component was then verified in isolation: worker
ffmpeg benchmark fast, direct worker jobs with app-shaped args + the
real NASA file + the exact production karaoke ASS all render in
6-25 s, and a repeat production export completed end-to-end (worker
awake 7 s, download 618,380 bytes, 1080x1920, exactly 1 credit
debited). Conclusion: intermittent worker-VM slowness on the free tier
during two windows on 2026-11-29 (13:57 and 14:16 IST), not an app or
args defect; failures are safe (no charge) and self-recover. The FM5
frontend batch adds the user-facing mitigations: an export-modal
"Cancel waiting" control and a ~60 s cap on silent gateway-failure
polling with a clear message. Also fixed from the same E2E: uploaded
videos now return sourceHeight/sourceSizeBytes so the results line
shows "Source: <height>p" for uploads as it already did for links.

## FM5 addendum 2 — repeat-URL crash fixed (found by production verification, 2026-11-29)

Production verification of the FM5 batch caught a live defect in the
FM4 build: submitting a URL that was already in the acquisition cache
failed with HTTP 500 "sourceHeight is not defined".
fetchRealVideoAndCaptions declared sourceHeight/sourceSizeBytes
inside the acquisition block, but its return statement uses them on
every path; the cache-hit path (and any no-acquisition-service
configuration) skipped the block and crashed. A first-time URL worked;
any repeat URL failed. Fix: both variables are declared at function
scope, and the cache-hit path now probes the cached file so the
result still reports its real height and size. Included in the FM5
batch.

## Corrected Clipvoro V2 independent audit

Imported the complete corrected December 2 bundle into an isolated local
clone. The named head is 1b2698af44ebf063a61af24c3704ce5912b301f2.
`git bundle verify` and `git fsck --strict --no-reflogs` passed. SHA-256
computed locally was
`7f80e39d9ad41581a8058f469c3260c37e86d099e7cac10d5fdb15e7a5c9fc54`.
No independently published checksum was found. GitHub V2 was 4e4b026
and the separate Editor Studio bundle declared 4b5da9e. Editor Studio was
inspected as metadata only. GitHub production/main was 334171b when fetched.
The imported V2 and exact production main have different root commits
and git merge-base found no common ancestor.

Billing recovery used a public constant when storage access failed.
The patch disables signing, reveal and restore when a valid key is
unavailable. Wallet balances, summaries and credit spending remain
available. Valid existing keys and VC1 signatures remain compatible.
Fresh local installs create a restricted, randomly generated key
atomically. Hosted installs require an existing hydrated or configured
key. Codes signed with the predictable key cannot be trusted or migrated
as ownership proof. No production credentials or wallet state were used.

Separate risks for follow-up are the ad token's predictable fallback
(server/index.js), the billing store treating read and parse errors as
empty state (server/billing.js), and unauthenticated database TLS when
rejectUnauthorized is false (server/persist.js). These paths were reviewed
statically. No exploit or production probe was run.

Preview plan: run the approved code from this isolated clone on a local
loopback preview or a separately approved free service with test-only
storage. Never copy production environment variables, databases or
worker credentials. Keep billing, scheduler, live and external worker
features off unless intentionally testing them. Render PR previews copy
base service settings, and full preview environments require Pro, so
do not use production as the preview template. If execution approval is
blocked, stop and request the supported approval instead of changing
the execution route. No preview was deployed.

Integration plan: keep both source histories untouched. After approval,
start a dedicated integration branch from exact production main and
reapply reviewed V2 changes with provenance (`git cherry-pick -x` where
clean, explicit reviewed ports elsewhere). Keep the imported V2 and
security refs available. Verify production owner gates, recovery with
the existing key, billing, acquisition, and the four V2 fixes in isolated
staging. Use a reviewed merge commit to integrate the resulting branch.
Never force-push, replace production history, or include Editor Studio
or V3. Rollback is a reviewed revert of that integration merge.

Verification: 42 distinct checks passed across billing and nonce recovery,
guest capabilities and owner-gated HTTP routes, quota accounting, podcast
filler rendering, live duration and loudness, automatic render-slot waiting,
accessibility labels/touch targets and contrast. The initial sandbox run could
not ingest the loopback fixture and could not set up the temp dependency
junction. The affected checks passed under normal approved localhost execution
with workspace dependencies. Accessibility checks were static. CodeRabbit CLI
was unavailable and its installer endpoint could not resolve in the shell.
No cloud preview, production deploy, or GitHub mutation was performed.

## V2 release hardening and final verification

**Ad rewards.** The predictable signing fallback affected both watermark
removal and the credit claim route. More importantly, the old challenge
and consumed-token stores were instantiated per HTTP request. They could
not enforce the earn flow or remember consumption across requests. The
replacement has one bounded process-local registry, random opaque values,
a 15-second wait, expiration and single-use consumption. Failure to obtain
entropy or fit another entry prevents issuance. A failed credit mutation
does not burn a reward. Tokens are lost on restart. The wait still does
not attest to ad playback. The HTTP wallet fixture now earns credits
through normal routes and verifies a repeat claim leaves credits unchanged.

**Billing persistence.** The wallet reader now separates a genuinely
missing first store from I/O, parse, structural validation and post-load
disappearance errors. Wallet maps are free of inherited prototype entries.
Storage errors cannot trigger starter-credit creation, payment deduplication
resets or replacement of the existing file. Atomic writes flush local
content first. Windows sharing violations retry within a bounded interval.
A configured database blocks wallet operations until hydration succeeds
and after a mirror failure. A durable local pending-write marker protects
retained local data from stale hydration after a restart. Invalid cloud
snapshots cannot overwrite the local ledger. Operator remediation is to
pause billing and reconcile the retained local and remote records before
clearing a marker. Never delete a marker merely to restore availability.
Local-only signed recovery retains its previous explicit restore path.

**TLS.** Remote PostgreSQL always verifies the certificate chain and server
identity and enables channel binding where supported by the server. URL
SSL overrides are removed so node-postgres cannot replace the strict TLS
configuration. Plaintext requires an explicit disable setting on a literal
loopback host. The default certificates used by Neon are compatible with
Node trust roots by design. A real node-postgres SSLRequest on loopback
accepted the test certificate with the correct name and rejected both an
untrusted certificate and the wrong name. No production database was used.
Confirm a test-only Neon connection before releasing.

**Other security review.** Auth/account-wallet guards, signed recovery
and nonce burning, referral limits, raw-body payment webhook verification
and payment deduplication were inspected, with isolated regression coverage.
Media HTTP tests revealed a confirmed Windows bug: native pathname
normalization changed slash semantics before the owner gate, skipping it.
Static URL normalization now uses POSIX semantics with case-insensitive
private namespaces and rejects Windows aliases with trailing dots/spaces
or colons. Authorization and range tests passed after the correction.
Path containment and process argument handling were inspected in media
and acquisition paths. Those subprocesses use fixed executables and
argument arrays. No command injection or traversal beyond the media
authorization bug was confirmed. DNS prevalidation alone does not prove
every downstream redirect or DNS response is pinned, so SSRF protection
still needs an egress-policy review. An empty auth signing-key file is an
additional fail-closed gap identified statically. Neither condition was
tested against production. No real credentials were opened or changed.

**Remaining accounting risk.** The database mirror is asynchronous. Losing
the whole local disk before the final mirror acknowledgement can lose
both wallet changes and the pending marker. The patch protects retained
local data and stops writes after a detected outage. It cannot provide
cross-instance transactions or durable synchronous settlement on an
ephemeral host. Keep one instance and require a durable transaction
design or a verified persistence guarantee before a paid public rollout.

**Evidence.** Final V2 suite: 486 passed, 10 failed, 13 skipped, 0 cancelled
(509 total). Failures cover acquisition fixture delivery, ASR identity
fixtures, Camera Director fixtures and VOD export quality wiring.
Two live YouTube download tests were excluded for lack of authorization;
the other skips were reported by existing harnesses. Podcast stack render,
live duration/audio/loudness, render-slot wait, authenticated media,
billing/ad authorization, accessibility and contrast checks passed.
Nine exact production security suites from 334171b passed 46/46.
The loopback preview served Clipvoro HTML and CSS (200), demo MP4 range
(206), and reported live startup disabled. It used isolated files with
empty database settings and no live, payment, worker or production
credentials. No cloud preview was attempted.

**Integration plan.** Preserve both disconnected histories using a local
commit with verified production main first parent and audited V2 second
parent, with the audited V2 tree exactly. The rollback is a child of the
integration with the exact production tree, preserving every existing
production patch. Exact-tree inspection found that V2 omits the current
production Dockerfile, Render manifest and workflows. An integration object
is a reproducible review artifact only. Resolve the deployment manifest,
test failures and database risks before approval to release.

## Release-blocker resolution after c053adc

Release verdict: NO-GO. The restored Render manifest sets
CLIPVORO_WALLET_READ_ONLY=1 and VIRACUT_LIVE_MODE=off. This is containment,
not durable PostgreSQL wallet settlement. Existing wallet reads work when
the store is available. New wallets, reserve-and-spend, grants, purchases,
and webhook settlement fail closed in read-only mode. No production change.

Durability gap: synchronous billing call sites still mutate the local store
with an asynchronous mirror when read-only mode is off. Configure a
database-authoritative transaction with an atomic ledger/balance update and
a unique operation key before allowing writes on ephemeral hosting. Verify
death before commit, death after commit before response, an empty-disk
restart, retries, network loss and concurrent mutations against an
isolated real database. Those tests were not claimed here. Local tests
proved malformed/stale stores are blocked, existing balances remain
readable in containment mode and local concurrent requests stay bounded.

Auth signing rejects empty, short, known public-default or otherwise
invalid key material. Existing valid configured and stored keys remain
compatible. Fresh local/no-database setups write a random restricted key
atomically. Configured database mode requires valid existing signing
material. A baseline reproduction of the new empty-key assertion failed
with "Missing expected exception"; the corrected tests passed.

Ad credits now return 503 until server-side playback attestation exists.
Timer-only tokens are still single-use and scoped to watermark removal,
with no wallet issuance through the ad-credit endpoint. No ad traffic was
generated. SSRF remains an open gate: prevalidation sanitizes entry URLs,
but downstream yt-dlp redirects and DNS/egress enforcement have not been
verified end-to-end. PostgreSQL TLS verification was retained. No authorized
isolated Neon URL was available. Validate with a separate test database and
no production credentials.

Deployment parity against 334171b:
- Dockerfile restored the Node 22 Debian runtime, Python, FFmpeg, fonts,
  yt-dlp, port 7860 and Node entrypoint. Lockfile install is strict and the
  V2 source build validator runs before image startup. Docker is unavailable
  here, so a real image build remains pending.
- .dockerignore excludes local secrets and mutable media/state, preserves
  the tracked demo media required by V2. .env.example has empty secrets
  and documents runtime/worker contracts.
- render.yaml keeps the existing service name/runtime/plan, port, health
  route, low-memory and Drive callback and adds live-off and wallet-read-only.
- scripts/build-web.mjs restored validation, treats JSON-LD as data. Node
  serves the canonical public directory, not the dist HTML-only artifact.
  npm run build and package/lockfile consistency passed.
- V2 acquisition and render workers, PostgreSQL persistence, V2 assets and
  runtime deps were retained. The old VM provisioning scripts, sync tools
  and GitHub workflows were not blindly restored. Reconcile their runtime
  contracts and reintroduce approved CI before a hosted rollout.
- Isolated startup using the manifest flags passed /healthz, live off,
  a read-only wallet read, disabled ad credits and demo video byte ranges.

Original ten regression failures, one line per case:
1. "healthz exposes the ledger; a delivered job settles at 2x the file size":
   502 != 200. Windows could not execute the fixture's POSIX shebang.
   Test-only native Node dispatch preserved the actual acquisition and
   transfer accounting path. Passed 4/4 worker tests.
2. "(a) fallback ON then OFF": spawn stub-python ENOENT. Windows fixture
   interpreter issue. Real Python now executes a stub worker inside the
   isolated server copy. Passed.
3. "(a-reverse) fallback OFF then ON": same ENOENT and same fix. Passed.
4. "(b) backend switch": same ENOENT and same fix. Passed.
5. "(c) pre-fix caption-v3 sidecar is never served": same ENOENT and fix. Passed.
6. "(d) cache still works": same ENOENT and fix. Passed. These six ASR
   identity cases, including the pre-existing resolver matrix, passed.
7. "auto: landscape two-subject footage engages the Camera Director":
   expected director mode, got center fallback. Out-of-tree genuine ISS
   video fixture is missing. Assertion retained and test still fails.
8. "default (no style argument) is auto: landscape multi engages the
   Director": same fallback and missing fixture. Assertion retained.
9. "explicit choices are untouched by the gate": explicit director must
   engage, got center fallback. Same missing fixture. Assertion retained.
   Obtain the original authorized fixtures and supported OpenCV runtime.
10. "VOD export payload sends an explicit HD quality": substring assertion
    failed on CRLF despite the correct fields. Normalize line endings in
    the test before its existing assertions. Passed.

Muse reported 499 total, 497 pass and 2 skip. That result has not been
reproduced on this checkout. The previous Codex 509-count run included
added security checks, Windows portability failures, missing out-of-tree
fixtures and additional environment-dependent skips. Two external YouTube
downloads remain excluded for lack of explicit authorization. No failing
Camera Director test was skipped or weakened.

NASA loopback verification used reference cues and the approved fixture.
Download/FFmpeg full decode passed at 360x640 preview and 1080x1920 HD.
Exactly one local fixture credit was spent across both requests. This
does not establish PostgreSQL durability or remote worker delivery.

Final blocker suite: 495 passed, 3 failed, 13 skipped and 0 cancelled
(511 total). Only the three missing Camera Director fixture cases failed.
The suite passed owner-gated media and wallet routes, podcast stack
rendering, live render length/audio, slot contention, ad-credit denial,
auth signing tests, billing containment, and accessibility validations.

## Consolidated V2 and direct-link checkpoint

- Verified every listed handoff SHA-256. Both bundles passed Git bundle verification.
  Freebuff f6c40ae descends from the prior Codex audit f8d3d88. Infrastructure
  26bd4c2 directly descends from Freebuff. The consolidated branch builds on both.
- New URL audio/segment endpoints require explicit opt-in and a session.
  New worker media references and direct downloads require separate opt-ins.
  References require the authenticated service plus explicit owner, job, digest
  and live replay checks. Invalid references never fall through to cached media.
  Direct links require an independent signing key, exact owner and completed
  job. One pending or running job is allowed. Unstarted jobs expire. The
  acquisition subprocess receives the egress guard proxy and environment.
  Payment verification requires a wallet ID in the gateway's order notes.
- Full local Node run (585): 565 passed, 1 failed, 4 cancelled, 15 skipped.
  The bandwidth suite hook failed because the clean checkout did not yet have
  media directories. Its four checks were cancelled. The fix creates both
  directories before seeding. Targeted rerun: 18 passed, 0 failed/cancelled/skipped
  across bandwidth and wallet suites. No second complete run was made.
- The 15 skips were two Windows-incompatible POSIX shims and 13 real PostgreSQL
  tests without REAL_PG_DATABASE_URL. The three live-media downloads were
  excluded by test-name filters because those sources were outside the
  authorized media scope. Inherited Freebuff logs record 564 passing
  regressions, 13 real PostgreSQL tests and nine egress checks on its candidate.
  Local consolidated real OpenCV Director and isolated render-worker tests
  passed. A source download was not involved in the isolated worker test.

### Direct-link capacity

Use the user's last verified 25 GB Freestyle allowance as the conservative
planning baseline until the account dashboard verifies any higher value.
750 exports implies 4 MB of combined render transfer per clip under the 3 GB
render envelope, or 3.4 MB at its 85% admission threshold. A 30-second output
averaging 8–12 Mbps would be 30–45 MB, allowing approximately 56–85 deliveries
at 85% even before upload or repeated download bytes. At a 3.5 MB Render
estimate, 750 exports would account for 2.625 GB of Render outbound, excluding
ordinary app traffic. Neither estimate is a measured forecast for the workload.

Single-token Range/download retries, failed transfers and discarded clips,
audio-first requests without exports, fragmented and sequential upstream
reads, ASR billed seconds and retries, database egress, cache/disk, VM idle time,
and shared quota lag must all be measured. The free-access status route does
not persist or reserve per-user entitlements. The control plane does not yet
use co-located worker references or direct downloads for normal exports.
Replay consumption is process-local. Rendering accounts for an output once,
not every direct delivery. Do not advertise six exports or enable this path.

### Release checklist

1. Obtain owner approval for the isolated review PR and check GitHub rulesets
   for main and V3 and WarpFix bypass rights in the authenticated settings.
   Keep automatic repair disabled.
2. Build the Docker image on an approved Linux runner. Re-run full regressions
   including the corrected bandwidth setup and real PostgreSQL tests using a
   disposable TLS database only. Check capture confirmation on the browser
   payment path and rehearsal of wallet snapshot reconciliation and rollback.
3. Use an approved isolated preview with live off. Verify worker firewall
   egress, permitted paste-only acquisition, provider meter deltas, direct
   delivery credit settlement and actual-range accounting, concurrency,
   restart/replay behavior and hosted browser playback before enabling flags.
4. Recheck production head before use. The prepared integration uses the
   recorded production head as first parent and the reviewed V2 head as second
   parent. Verify exact tree equality. The prepared rollback is a child of
   integration and restores the production tree. Only use that fast-forward
   rollback while integration is still the head. If a later commit landed,
   review a revert of the integration merge with mainline parent 1. Preserve
   current database state throughout and never restore a stale wallet snapshot.

### Clipvoro V3 · 14 December 2026 · local prototype

- Branch `codex/clipvoro-v3-studio` starts at `d93a883750a2a37fa020ea0f8476429bf467be0c`. The served clipvoro.net HTML and the baseline both produced Git blob `b05f01305ad5f3d3cf085d93e8fb6674f7cacc6e`. The existing sidebar markup matched. Headless Chrome captured identical sidebar PNGs from both HTML versions with matching fonts, local services and animations disabled.
- The server serves public/index.html. New workspace, editor, account and supporting page modules use the existing handlers and API contracts. No backend changes. The sample uses NASA’s T-60 Seconds with Jessica Meir, three curated excerpts and precomputed local Whisper captions. It offers the silent source MP4 and edited SRT separately. The caption catalogue uses illustrative artwork. Live Studio labels its recorded demo.
- From an isolated fresh copy without secrets, Node 22–24, run `npm ci --ignore-scripts --no-audit --no-fund`, then `node scripts/preview-v3.cjs`. Open http://127.0.0.1:4328 and choose Try a sample. For real local processing, install the app's FFmpeg and Python dependencies, cache the ASR model and set CLIPSTREAM_PYTHON to the interpreter path. The test server used the equivalent local launcher `node ../serve-v3.cjs`. The packaged launcher was syntax-checked. The upstream server may regenerate the sample demo MP4 from its existing seed on startup.
- Checks used an isolated VIRACUT_RUNTIME_ROOT, empty VIRACUT_ENV_FILE and DATABASE_URL, and ENABLE_SCHEDULER=0. `npm run build:icons`, `node scripts/build-web.mjs`, JS syntax checks and `git diff --check` passed. `node --test tests/v2-shell-home.test.mjs tests/mobile-pwa.test.mjs tests/imp4-billing-truth.test.mjs tests/auth-refresh.test.mjs tests/browser-qa-boundaries.test.mjs tests/caption-editor.test.mjs tests/a11y-fixes.test.mjs tests/v2-imp3-podcast-clips.test.mjs tests/v2-preview-fixes.test.mjs tests/export-quality-field.test.mjs tests/adult-ads-attestation.test.mjs` passed 73, failed 0, skipped 0.
- With Chrome and Playwright already available, `node scripts/qa-v3.cjs ../v3-evidence` passed at 320, 390, 768, 1024 and 1440 CSS pixels. The script checks invalid links, theme and rail controls, editing, keyboard input, undo/redo, SRT content, per-clip state retention, mobile review after saving, library, empty campaigns, navigation and disabled purchases. The account and live server settings stay in test mode.
- Separate real local test via `node ../v3-real.cjs` on the authorized NASA upload produced two clips with 81 timed cues in the first, one successful 28.8 s 1080×1920 H.264/AAC export, 31,965,886 bytes, and a synthetic wallet change from 3 to 2 with one spend. Full decode passed with `ffmpeg -v error -xerror -i ../v3-evidence/qa-export.mp4 -f null -`. Subsequent presentation and state-preservation tweaks were verified with browser fixtures and regression tests, without repeating ASR.
- No deployment, external account changes, live monitoring, payments, paid AI calls or production database use. Hosted acquisition, Groq, ad delivery, OAuth, remote render and publishing still require separate authorized integration verification. Use the new branch for review only.

### 2026-12-15 · V3 production-readiness candidate

- Review branch `codex/clipvoro-v3-studio` from `a1988f9`. See [readiness evidence and remaining gates](V3_PRODUCTION_READINESS.md). The staged 25 code/test files matched the isolated regression snapshot byte for byte. Generated demo media stays outside the change.
- Used Windows, Node 22.20, Chrome, FFmpeg, local offline ASR, a separate runtime root per test context, an empty `VIRACUT_ENV_FILE` and `DATABASE_URL`, and `ENABLE_SCHEDULER=0`. Test secrets and wallets were synthetic. Build and syntax checks included `node scripts/build-web.mjs`, `node --check` and `git diff --cached --check`.
- In a disposable copy, `node --test --test-concurrency=1 --test-reporter=tap --test-skip-pattern="acquires a real YouTube video|acquires video, burns ASS captions|E2E co-located URL-to-direct-export" <87 non-PostgreSQL .test.mjs files>` passed 596. These three excluded provider cases use media without explicit test permission. `node ../v3-pg.cjs` was a local harness for `account-security-real-pg.test.mjs` and `wallet-real-postgres.test.mjs` on disposable PostgreSQL 17.12, 23 passed. Total 619 passed, 0 failed, 0 runner skips. A fixed clock now tests expiry boundaries and incident replay. A Windows fixture enabled both remote-mode checks with a local worker stand-in.
- Against a disposable preview on 127.0.0.1:4328, ran `node scripts/qa-v3.cjs ../v3-release-shots/qa-v3`, `node scripts/qa-v3-editor.cjs`, `node scripts/qa-v3-account.cjs` and `node scripts/qa-v3-spaces.cjs`. All passed after explicitly selecting Discover when returning to a retained library tab. Local harnesses `node ../v3-control-audit.cjs` and `node ../v3-perf.cjs` covered 65 simulated checks and two old/new comparisons.
- `node scripts/qa-v3-restart.cjs ../clipvoro-release-evidence/nasa-source.webm ../v3-release-check` invokes `qa-v3-export.cjs` on port 4330. Final local test used the authorized Jessica Meir video, edited one recognized cue, decoded the full 28.8 s MP4 and re-downloaded it after restart. The bytes matched the earlier measured export in `../v3-final-proof`. Owner, guest and second-account status codes were 206, 401 and 403. One spend persisted. No production activity, cloud inference or paid requests. Hosted direct-link, remote durability, provider and multi-template checks remain open.

## V3 launch fixes — isolated verification, base 2025c410
- Isolate all test runtimes with an empty env-file setting, empty application database URL and disabled scheduler. Use only disposable loopback PostgreSQL for real database tests.
- Node 22 sequential node --test --test-concurrency=1 (excluding three non-authorized public source cases) passed 597/597. The separate wallet-real-postgres and account-security-real-pg runs passed 25/25. The four V3 Playwright checks passed in both themes across the tested breakpoints.
- Real authorized NASA upload to local staging used Groq Whisper Large V3 with CLIPSTREAM_AI_MODEL=openai/gpt-oss-120b for text. Two clips returned, local selection fallback. Manually edited cue, 1080x1920 H.264/AAC, 27.4 s, 31,506,862 bytes. The isolated real-restore.mjs test recovered identical bytes after process and directory replacement, decoded fully, verified owner-only access and two remaining credits. SHA-256 8cb5808b7957236c9ba2b0d02364935bfef7af7c07167c1f3c3696c40b9165e8.
- Receipts persist independently of media. CLIPVORO_PG_EXPORT_CACHE defaults off. Enable only after checking actual provider headroom. At most 24h restoration, file 48 MiB, owner 64 MiB, aggregate 128 MiB, database guard 256 MiB, write/read allowances 256/512 MiB per rolling 30 days. These are application limits. Preserve temporary notices.
- Hosted YouTube previously refused access. No retries. Validate the candidate on isolated CI, with a direct authorized Archive.org NASA asset, separate renderer and blank replacement volumes. Keep purchases, ad rewards, unapproved inventory and live disabled. No production changes.

## 2026-12-19 • Limited upload-first candidate based on 8093f85

**Conditional GO for a limited, free, upload-first pilot with temporary downloads. NO-GO for monetization or a durable-storage promise.** No public deployment or production configuration change. Use email authentication, transactional wallets, approved uploads and direct HTTPS video files. Present YouTube as best effort. Do not retry a denied source. A user can download an export immediately. A replacement instance can lose the file when neither cache is enabled. Keep the receipt even when bytes are unavailable.

### Operations and evidence

- Load the non-secret profile in `deploy/limited-staging.env.example` into the process before Node starts. Supply only staging secrets through the host. Do not point the profile at production. Use the previously verified Groq text override `openai/gpt-oss-120b` and Whisper Large V3. No new inference charges. Keep automatic publishing, rewarded watermark removal, ad credits, ad inventory, paid purchases and live off. Google OAuth, Drive sync and Drive sharing are disabled in the application, even for old saved grants. Re-enable only after per-user token isolation and verified consent, callback, revocation and sync with separate test accounts.
- Run `npm run build` and `node --test --test-concurrency=1` on the isolated snapshot with an empty application database URL, disabled scheduler, empty env-file setting and private runtime root. Exclude the three unapproved external YouTube cases and run both real PG suites separately against a disposable loopback cluster. One full run on Node 22.20 passed **601 + 26 = 627**, zero failures and zero skips within that selection. Final live placeholder correction and link revocation fix received a targeted owner/foreign-user test, previous-placeholder comparison and final HTML build. The build requires the pinned signing dependency from the lockfile.
- Local headless Chrome at 390 and 1440 px verified the file chooser after a simulated refusal, email sign-in and disabled Google controls. Zero page errors or ad network requests observed. No screenshots or external login. Local authenticated recovery used the PG module's pool injection seam, fresh storage, a prior authorized 31,506,862-byte NASA export and no production data. First and repeat owner GET 200, foreign 403, anonymous 401, balance 2. SHA-256 `8cb5808b7957236c9ba2b0d02364935bfef7af7c07167c1f3c3696c40b9165e8`.
- Reused [prior Docker verification](https://github.com/Armish77/clipstream-ai/actions/runs/50453946477) and [isolated hosted replacement, renderer and direct-file evidence](https://github.com/Armish77/clipstream-ai/actions/runs/50453946466) for the parent. The direct NASA MP4 returned 200. WebM, MP4 and MOV speech results are from the parent. No new GitHub Actions or container execution on this correction.

### Storage gate

- Read-only Neon metadata showed PG 18 in aws-us-east-2, one primary, zero buckets, 32,530,432 logical bytes and 23,779,066 reported transfer bytes. [Neon pricing](https://neon.com/pricing) lists 5 GB each of free object capacity and egress. These are shared ceilings. The connector refused creation of the isolated no-compute branch because it is read-only. No branch, bucket, secret or billable resource was created. No production rows were queried.
- New server-side adapter uses SigV4 on a constrained HTTPS endpoint. A disposable access probe precedes each backup. Opaque object names, owner checks, streaming length and SHA-256 verification, and atomic file publication protect downloads. Completed personal exports reject bearer links. A backend switch must not strand outstanding objects. Keep each original store reachable until pending cleanup is complete.
- Media backup stays off by default. When enabled, reserve the object in PG before upload and settle its receipt with the debit. The 24-hour recovery window is separate from temporary local retention. Application caps are 48 MiB per export, 64 MiB per owner, 128 MiB total, 256 MiB DB guard, 256 MiB written and 512 MiB read per rolling 30 days. Over-cap exports are temporary. Cleanup runs at startup and hourly while awake. Failed deletes keep their keys for retry. Expired receipts remain. Provider deletion and backup retention may differ.
- Real local PG plus simulated object storage tested privacy probes, cleanup retry after a simulated outage, corrupted recovery, integrity, expiration and owner isolation. For a real bucket check, authorize project-scoped write access or furnish an independent private staging bucket. Use a short-lived branch with no database compute, storage-only credentials and a disposable PG ledger. Verify unauthenticated denial, private PUT/GET, replacement, hash, expiry, removal and quota delta before enabling the flag. Never use the production bucket for a test.

### Revenue gate

The native, social and results placements load third-party code from bauval.org. No approved account/zone association, content classification, consent and withdrawal flow, or provider-verified rewarded completion was established. Old eligibility flags and an age assertion cannot authorize serving. Keep the loaders off, including on processing pages. Before activation, verify site and zone ownership, approved formats and audience restrictions directly with the publisher network, avoid incented traffic, implement regional consent and withdrawal with vendor disclosure, and isolate third-party code from sessions and media. Test with approved test inventory and verify zero calls for excluded accounts. Use a separate approved rewarded product with authenticated server-side verification and single-use settlement before offering rewards.
See [publisher requirements](https://adsterra.com/blog/set-up-publishers-dashboard/), [traffic integrity](https://adsterra.com/blog/adsterra-ad-fraud-prevention-methods/) and [UK advertising consent guidance](https://ico.org.uk/for-organisations/direct-marketing-and-privacy-and-electronic-communications/guidance-on-the-use-of-storage-and-access-technologies/how-do-the-rules-apply-to-online-advertising/). No policy approval is implied.
