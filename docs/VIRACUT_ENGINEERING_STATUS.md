# ViraCut — Engineering Status

Living document. Update it in the same commit as any change it describes.
Last updated: **2026-11-27** (branch `staging/acquisition-v2`, based on `d67392c`).

## Where things stand

| Area | State |
| --- | --- |
| Local full pipeline (acquire → captions → select → reframe → render) | **Verified end-to-end on 2026-11-27** against the authorised NASA source |
| Test suite | **24 / 24 passing** (`npm test`), including 2 live E2E that download real YouTube video |
| H.264/AVC1 acquisition optimisation | **Done** (selector + low-memory leg), see below |
| YouTube on Render free | **Still blocked** (IP-level bot wall) — mitigations exist, unverified from here |
| Zero-cost cloud staging test | **Not performed** — no Render/Leapcell credentials in this environment; production untouched |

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

1. **YouTube on Render** (the original blocker). From this environment YouTube acquisition *works*
   (both E2E tests downloaded `jNQXAC9IVRw`), which points at Render's egress IP, not the code.
   In-repo mitigations, none of them verifiable here:
   - bgutil PO-token provider (`ENABLE_POT_PROVIDER`), Cloudflare WARP egress (`ENABLE_WARP`),
   - GitHub Actions fetch worker (`GH_FETCH_TOKEN` + `.github/workflows/fetch-worker.yml`),
   - Piped instances, and on `main` a `server/fetch_pytube.py` leg.
   Each needs its own credential/hosted component; none is a paid service. **A deploy is required to
   prove any of them** — do not claim they work from local results.
2. **Cloud staging test** — not done. No Render or Leapcell credentials exist in this environment and
   production must not be modified without the owner's approval. This machine is not Render, so
   nothing here is evidence about Render.
3. **Leapcell** — still an unresolved alternative; no migration attempted (not verified beneficial).
4. **Clip count on short sources** — a 76.8 s source produced 1 clip while `targetClipCount` computes
   3. Worth a look, but it is picker behaviour for very short videos, not a regression.
5. **Heat map on very short sources** — empty for the 76.8 s clip run; needs a re-check once the
   bucket logic is reviewed (the graph is meaningful for VOD-length sources).
6. **`main` is one commit ahead of this branch** (`3153bae`, pytubefix fallback leg). Rebase before
   merging so the two YouTube fallbacks live together.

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
