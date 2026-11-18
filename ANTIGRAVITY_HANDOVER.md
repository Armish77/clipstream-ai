# ClipStream AI — handover prompt for Antigravity

Paste everything below the line into Antigravity, opened on this project folder
(`C:\Users\armis\.gemini\antigravity\scratch\clipstream-ai`).

---

You are taking over development of **ClipStream AI**, my personal clipping app.
It turns long videos/VODs and LIVE streams into 9:16 vertical clips with
Whisper transcription, story-aware moment selection, face-aware framing, and
burned-in English / Roman Hinglish karaoke captions. It runs locally on my PC:
`node server/index.js` from the project folder, then http://localhost:3001.
Keep the server window open; "EADDRINUSE :::3001" means it is already running.

## How it is built

- `server/index.js` — Node raw-HTTP ESM monolith: VOD pipeline (yt-dlp
  download → downloadable captions or local faster-whisper via
  `server/asr_worker.py`, model large-v3, fallback small/base → AI/local
  moment selection → face framing via `server/face_worker.py` (needs
  opencv 4.x; OpenCV 5 removed cv2.CascadeClassifier) → ffmpeg 1080x1920
  export with karaoke ASS captions → the app's own Google Drive OAuth
  upload), plus Studio features (scheduler with real YouTube upload, brand
  kit, workspaces, MCP server in `server/mcp.js`, smart storage cleanup).
- `server/live.js` — the live engine (PeakCut's stream engine, ported):
  yt-dlp resolves the stream; ffmpeg writes 10-second rolling buffer
  segments (per-session buffer, default 20 min) AND pipes raw 16 kHz audio
  out; Node computes per-second loudness from the pipe and transcribes the
  pending audio in ~7-second steps cut at the quietest second (per-segment
  analysis is the fallback if a source has no audio pipe). Loudness spike
  watcher (Peak Sensitivity slider, default 60 ≈ +62% jump over the
  trailing ~3-minute level), Twitch chat surges, scheduled AI check every
  3 minutes, two AI judges (words judge scores 0–100; "both" mode needs a
  reaction too, "either" mode lets a words score of 90+ clip alone),
  must-clip guarantee, custom trigger phrases (default "clip it, clip
  that") that clip instantly, Auto-Watch every minute, restart recovery
  with a true segment-duration time map, judge-verdicts panel, Stream
  Recap (montage of a session's best clips — the product differentiator).
- `server/chatspikes.js` — Chat Spike Finder for VODs (Twitch chat replay /
  YouTube live-chat replay → spikes become clips) and heat-map chat data.
- `public/index.html` — the whole UI, single file. Dark "Studio Violet"
  identity (near-black, violet #7C3AED/#8B5CF6, Sora headings). Do NOT make
  it look like PeakCut (orange) or like generic neon "vibe coding".
- Live page extras: **Creators** (save a creator once in data/creators.json
  with all their YouTube/Twitch/Kick channels, a Record-from choice,
  per-creator settings, Record now, per-creator auto-record) and an
  **Automatic clipping** panel directly under the live preview (one link,
  no settings, smart defaults, must-clip 30 min, hands off to Auto-Watch if
  the stream is not live yet). Sessions started automatically carry
  `autoMode: true`.
- VOD extras: heat map with clickable peaks + HEAT badges, emoji stickers
  burned into exports, "Your Reaction" picture-in-picture recording,
  copyright-free music beds synthesised by ffmpeg at export (Chill/Upbeat/
  Cinematic), layouts Full Frame (default) / Blur Fill / Gameplay Split,
  framing styles Face Follow / Smooth Follow / Center Lock, 7 caption
  styles (incl. Two Words Pop, White Card, Podcast Bold), caption template
  cards, up to 10 clips per video scaled by duration, silence removal that
  does not drift captions.
- Caption rules that matter: Roman Hinglish conversion is syllable-based
  with schwa deletion + an English loanword restoration map (spoken "gym"
  must stay GYM, never JIM); bracketed sound tags like [हंसी] are stripped;
  Whisper word timings must stay in sync (caption lead is 0). Do not break
  these.

## The YouTube bot wall (read this before touching yt-dlp code)

YouTube intermittently blocks yt-dlp with "Sign in to confirm you're not a
bot". All yt-dlp calls in live.js / index.js (chatspikes.js: cookies only)
walk a workaround chain and remember the winner: (1) `data/cookies.txt` if
present, (2) `--cookies-from-browser` chrome, (3) player clients
android_vr, ios, tv, web_safari, android, (4) edge/firefox cookies. On this
PC, browser-cookie extraction is IMPOSSIBLE: Chrome running →
"Could not copy Chrome cookie database" (yt-dlp #7271); Chrome closed →
"Failed to decrypt with DPAPI" (App-Bound Encryption, yt-dlp #10927). Do
not waste time on --cookies-from-browser here. A real `data/cookies.txt`
(2,993 bytes, exported 2026-11-18 via the "Get cookies.txt LOCALLY" Chrome
extension, verified Netscape format) is already in place and is route #1.
The chain rebuilds its candidate list on every failure, so the file is
picked up without a restart. When every route fails, the error lists the
routes tried + the last raw yt-dlp error — read it before changing code.
Also note: yt-dlp -g returns one URL per format (YouTube: separate
video-only + audio-only); start() probes every resolved URL with ffprobe,
feeds ALL of them to ffmpeg, and uses NO -map (a fixed map killed
recording on 2026-11-18). A no-video resolution is refused up front.

## Current state (2026-11-18 evening)

- GitHub repo (private): Armish77/clipstream-ai, branch main. The repo is
  the shared desk between you, me, Muse (cloud) and Codex: pull before
  editing, one editor at a time, descriptive commit messages, never
  force-push. CODEX_HANDOVER.md in the repo has the full history.
- Everything is installed on this PC up to the Creators + Automatic
  clipping build; the bot-wall round-3 build (more player clients +
  diagnostics) may still need a `git pull` + restart.
- NOT yet proven on this PC: a completed live clip end-to-end, and a VOD
  processed with Whisper large-v3 (first process downloads ~3.1 GB once —
  let it finish; the processing summary should say "local Whisper
  large-v3 (hi)" and "gym" must stay "gym").
- Big test: Thursday 2026-11-19, 24-hour GTA VI livestream on YouTube's
  channel (@YouTube), pre-show 9:30 AM IST, main stream 10:30 AM IST.
  Prep: add youtube.com/@YouTube as a Creator with auto-record ON, Peak
  Sensitivity 40–50, Must-clip 30 min — or paste the link into the
  Automatic clipping box that morning.
- Immediate next step: with data/cookies.txt in place, press Start on a
  live YouTube stream and confirm Session Time counts and clips appear.

## My working rules (non-negotiable)

1. Test before you deliver: run the changed app/flows yourself, fix what
   breaks, then hand it over. Never ship untested.
2. I hate manual steps. Anything I must do on this PC should be ONE
   paste-and-done PowerShell block.
3. Secrets (Google OAuth secret, Gemini API key) live only in the local
   `.env`. Never ask me to paste secret values into chat.
4. Framing: exports fill the whole 9:16 frame following the main speaker.
   No blurred-fill default, no split panels, and NO export zoom-in (I had
   it removed on purpose — never re-add).
5. Keep the app simple on the surface, features maximal underneath.
6. Be honest about what you verified vs what you could not.

Start by running `git pull`, restarting the server, and pressing Start on
a live stream to confirm the cookies.txt route records. Then tell me the
result before building anything new.
