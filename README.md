---
title: ViraCut — ClipStream AI
emoji: 🎬
colorFrom: purple
colorTo: indigo
sdk: docker
app_port: 7860
---

# ClipStream AI

ClipStream is your own web app for turning public YouTube, Twitch, and Kick videos into captioned vertical clips. It reads available timestamped captions, reviews transcript windows for story hooks and payoffs, previews clips in a 9:16 frame, and exports H.264 MP4s with synchronized captions.

## Run locally

```powershell
cd C:\Users\armis\.gemini\antigravity\scratch\clipstream-ai
node server/index.js
```

Open `http://localhost:3001`. The app uses `yt-dlp` and FFmpeg installed on the machine. The URL import is limited to public HTTPS URLs on YouTube, Twitch, and Kick.

## Clip selection

Copy `.env.example` to `.env`. Set `GEMINI_API_KEY` (recommended) or `OPENAI_API_KEY` to enable AI narrative review. A custom OpenAI-compatible endpoint can be set with `CLIPSTREAM_AI_BASE_URL` and `CLIPSTREAM_AI_MODEL`. The full transcript is sent in time-stamped sections so long videos are reviewed across the timeline. Without a key, ClipStream uses a local text-based fallback; it does not claim a guaranteed virality score or estimate earnings.

ClipStream prefers source captions when available. When none are available, it extracts audio and runs faster-whisper (`large-v3` by default, GPU float16 when available, CPU int8 fallback) for word timestamps. If the requested model cannot load, it falls back through `small` and `base`; model files are cached locally. English uses Whisper translation; Hinglish uses Hindi transcription and Roman-script transliteration. On this machine, the app automatically uses the existing `C:\clipper\.venv` Python environment. On another machine, create a Python 3.12 environment, install `server/asr-requirements.txt`, and set `CLIPSTREAM_PYTHON` in `.env` to that environment's Python executable.

Local MP4, MOV and WebM uploads up to 2 GB are transcribed locally and run through the same clip pipeline. Live capture **is** also wired — see below.

## Live Clipping (real)

Paste a link to a stream that is **currently live** on YouTube, Twitch, or Kick in the **Live Clipping** tab and press **Start Live Clipping**.

How it works:

1. The server resolves the stream's direct media URL with `yt-dlp` and checks `is_live`. If the link is not live, or `yt-dlp`/FFmpeg is missing, starting fails with that exact error — there is no simulated mode.
2. FFmpeg records the stream into 30-second segments in `public/downloads/live-<sessionId>/` — a rolling buffer. Segments older than ~10 minutes are deleted, except ones a clip export is currently using.
3. Each finished segment is measured with FFmpeg `astats` (RMS and peak dB). A segment whose RMS is well above the rolling baseline of recent segments (the gap required shrinks as you raise **Peak sensitivity**) becomes a detected peak, with its score and reason shown in the peaks feed, live over SSE (`/api/live/stream-events`) and by polling.
4. Peaks scoring above the auto-clip threshold, peaks you click **Make clip** on, and **Clip last 30/45/60s** are assembled from the buffer, transcribed with the same local faster-whisper worker as VODs, and exported through the same path as VOD exports: face-aware 9:16 speaker-follow crop, burned-in one-line karaoke captions with the active word highlighted, H.264 1080×1920 at the selected quality profile (`high` CRF 20, `standard` CRF 23, `low` 720×1280 CRF 25 — all capped at 30 fps; see `server/export-profiles.js`), saved to `public/exports/` and uploaded to the `ClipStream AI` Drive folder when Drive is connected. If transcription finds no speech in the window, the clip fails with an explanation — ClipStream never burns in fake captions.
5. Optionally tick **transcribe peak segments** to also score hook keywords in the speech of peak candidates. It is off by default: live transcription is CPU-heavy and competes with recording.

Sessions (metadata only: peaks and clips, not media) persist in `data/live-sessions.json`, so the lists survive a server restart; a session that was recording is marked `interrupted`.

### Live API

| Endpoint | What it does |
| --- | --- |
| `POST /api/live/start` | `{url, captionLang, captionStyle, sensitivity (0–100, default 60), clipSeconds (default 45), transcribePeaks}` → starts recording, returns the session |
| `POST /api/live/stop` | `{sessionId}` → stops recording, keeps peaks/clips listable |
| `GET /api/live/status?sessionId=…` | One session: status, elapsed, measured segment loudness, peaks, clips |
| `GET /api/live/sessions` | All sessions |
| `GET /api/live/clips?sessionId=…` | Live clips (all sessions when omitted) |
| `POST /api/live/clip` | `{sessionId, seconds}` → clip the last N seconds from the buffer |
| `POST /api/live/clip-peak` | `{sessionId, peakId}` → make a clip from a detected peak |
| `GET /api/live/stream-events` | SSE events: `live_status`, `peak_detected`, `clip_status`, `clip_ready`, `live_error` |

The old `POST /api/live/connect` was UI scaffolding (it only set a flag) and now returns `410` pointing at `/api/live/start`.

### Known limits

- Only clip streams you have the rights to clip; platform terms (YouTube/Twitch/Kick ToS) apply to the streams you record.
- Loudness is a blunt instrument: it finds shouts, laughs, and big reactions well, but a quiet, perfectly quotable moment will not trigger it (use **Clip last N seconds** for those).
- YouTube live runs on HLS with real latency, and the first peak cannot be scored until at least two 30-second segments exist (~1 minute in), because a baseline is needed.
- Live transcription (clip exports, and optional peak transcription) runs faster-whisper on CPU; on a modest machine, exports queue one at a time per session and can lag behind the stream.
- If the broadcaster (or yt-dlp's resolved URL) drops the connection, recording stops and the session is marked `error` with the FFmpeg message — restart it from the tab.

## Google Drive / Google One

The app can upload imported source videos and exported clips to a `ClipStream AI` folder in the connected Google Drive. The files count against the signed-in account's Drive storage, including its Google One quota.

1. In Google Cloud, enable the Google Drive API and create an OAuth client of type **Web application**.
2. Register `http://localhost:3001/drive/callback` as an authorized redirect URI.
3. Copy `.env.example` to `.env` and set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.
4. Restart the server and click **Connect Google Drive**.

The app requests only the `drive.file` scope. Its refresh token is kept in `data/google-drive-token.json`; `.gitignore` excludes `data/` and `.env`.

## Export behavior

Clips are reframed to 9:16 (1080×1920), use H.264 at the selected quality profile — `high` is CRF 20 medium on a GPU/dev box, `standard` is CRF 23 veryfast at 30 fps on free hosting, `low` is 720×1280 CRF 25 (`POST /api/export-high-res` takes `quality`; absent means the host default) — and burn one-line karaoke captions with the active word highlighted. Face tracking follows a speaker while the 9:16 crop fills the frame. Gameplay split is opt-in; normal exports use a single full-frame crop. If caption rendering fails, the export returns an error rather than silently returning a captionless file.
