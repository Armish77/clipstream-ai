# ClipStream AI — Handover Prompt (paste this into Codex to take over)

You are taking over development of **ClipStream AI**, a working local web app owned by Juned. It turns long videos, podcast episodes and live streams into 9:16 vertical clips (1080×1920) with word-by-word karaoke captions in English or Roman Hinglish. Read this whole brief before changing anything — the app is real, in daily use, and every feature below already works. Your job is to continue it, not rewrite it.

## Where the code lives and how it runs

- Project folder on the owner's Windows PC: `C:\Users\armis\.gemini\antigravity\scratch\clipstream-ai`
- GitHub (private, source of truth): `github.com/Armish77/clipstream-ai`, branch `main`
- Run it: double-click `start.bat`, or `node server/index.js` from the project folder → http://localhost:3001 (keep the server window open; `EADDRINUSE :::3001` means it is already running)
- Updates reach the PC by `git pull` + restart. Always deliver changes as commits to this repo.
- Secrets live ONLY in the project's local `.env` (Google OAuth client id/secret, optionally `GEMINI_API_KEY`). Never print, commit, or ask the owner to paste a secret into chat.

## Architecture (no framework, no build step)

- `server/index.js` — the whole backend: a Node raw-HTTP ESM monolith. VOD and podcast processing, gameplay uploads, exports, Drive OAuth/upload, scheduler, cleanup, storage APIs, brand kit, heat map, caption engine.
- `server/live.js` — live clipping engine (PeakCut's stream engine ported 2026-11-18: ffmpeg writes 10-second buffer segments AND pipes raw 16 kHz audio out — ingest note: yt-dlp -g returns one URL per format, YouTube usually a separate video-only + audio-only pair, so start() probes every resolved URL with ffprobe, feeds ALL of them to ffmpeg as inputs and uses NO -map (ffmpeg auto-selects; a fixed map to a URL without that stream killed recording on 2026-11-18); a resolution with no video track is refused up front); per-second loudness is computed in Node from the pipe and the pending audio is transcribed in ~7-second steps cut at the quietest second, with a per-segment analysis fallback if a source gives no audio pipe; buffer length is per-session, 20 min default, 5–120; loudness peak watcher, Twitch chat surge detection, two AI judges with a "both / either (words 90+ alone)" mode and a 0–100 words score, a must-clip guarantee that can force the best moment, custom trigger phrases that clip instantly — default "clip it, clip that" — Auto-Watch, restart recovery with a true segment-duration time map).
- `server/chatspikes.js` — Chat Spike Finder for VODs: pulls Twitch VOD chat replay / YouTube livestream chat replay via yt-dlp, buckets messages per 10s, finds spikes ≥ ~2.2× the median, and also returns the raw buckets for the heat map.
- `server/asr_worker.py` — faster-whisper worker (Python). Default model **large-v3**, fallback chain large-v3 → small → base, CUDA float16 first then CPU int8, `local_files_only` preferred, beam_size 5, VAD on, word timestamps, automatic language detection for mixed Hindi and English speech, and an ffprobe audio/video `start_time` offset correction so captions land on the video clock. It returns `{language, model, segments}` — the model name is shown in the UI summary so a silent fallback is visible.
- `server/face_worker.py` — face-aware framing analysis (runs once per clip during processing, cached in `framingCache`, reused identically by preview and export).
- `server/render-remote.js` + `scripts/render-service.mjs` — remote HD rendering: when `RENDER_REMOTE_URL`/`RENDER_REMOTE_TOKEN`/`RENDER_PROVIDER=remote` are set, the export handler ships its assembled ffmpeg argument array and inputs to the render worker on the Freestyle VM (`https://viracut-render.style.dev`, systemd `viracut-render.service`), which executes it under a persistent monthly quota ledger (20 vCPU-h, 40 GiB-h, 5 GB transfer, 1 concurrent, ≤10 min and ≤500 MB per job; ledger at `/var/lib/viracut-render/ledger.json` on the VM). Unset = local rendering. Runbook: `deploy/freestyle-render/README.md`.
- `server/mcp.js` — standalone MCP server exposing the app (10 tools, stdio, no dependencies).
- `public/index.html` — the entire UI in one file (Tailwind via CDN + custom CSS variables). The navigation lists Clip a VOD, Live Clipping, Podcast Clipping, Campaigns & Projects and Studio.
- `data/` — JSON state (brand kit, schedule, workspaces, cleanup settings, live sessions, Google token, reactions). Excluded from git; never hard-delete it.
- `src/` is a leftover Vite scaffold — ignore it. The real app is `server/` + `public/`.

## The VOD pipeline (all real, end-to-end)

1. Input: YouTube/Twitch/Kick/Drive/Dropbox/Loom/Rumble/direct video links, or an uploaded MP4/MOV/WebM (up to 2 GB).
2. Download with yt-dlp (≤720p in the acquisition service, ≤1080p on the legacy path), **asking for H.264/AVC1 first** (`vcodec^=avc1`) so the file arrives in the codec the preview and export need — a plain `[ext=mp4]` selector silently downloads YouTube's AV1 rendition and forces an 8 Mbps AV1→H.264 re-encode of the whole file. Prefer the video's own caption track; otherwise local Whisper via `asr_worker.py`. Duration comes from the acquisition probe / ffprobe when yt-dlp prints none (direct links), because clip count and heat-map buckets are derived from it.
3. Moment selection: Gemini (`GEMINI_API_KEY`, model `gemini-2.5-flash`) if configured, else a local transcript + loudness scorer. Clip count scales with duration: `targetClipCount = clamp(round(duration/360), 3, 10)`. Picker windows anchor on sentence boundaries; laughter/reaction-only windows are down-scored so clips don't all start on a laugh; each clip's start extends back to the previous sentence (≤8s) for context.
4. Chat-spike moments (from `chatspikes.js`) merge in as extra clips starting 20s before the spike, badged CHAT SPIKE.
5. Per clip: karaoke captions, face-aware framing, Viral Score (Hook 40% / Pacing 35% / Engagement 25%), best-frame thumbnail (plus 16:9 and 1:1 versions), and a **Heat score**.

## Caption engine (this was rebuilt carefully — respect its rules)

- Styles (ASS): hormozi, mrbeast, neon, clean, twowords (max 2 words per cue), whitecard, podcast — plus 6 one-tap Templates in the caption popup that set style + layout + silence removal together.
- Karaoke cues: whole-line conversion first, then word timing is restored (1:1 word mapping or char-weighted split). Cue groups capped (≤4 words / ≤26 chars), every cue's end capped at the next cue's start so two lines never overlap, long lines wrap into two balanced lines by estimated pixel width with per-event font shrink as backstop.
- Hinglish conversion order: clean the text (strip `[...]` sound tags like [हंसी], ♪ spans) → AI conversion if an API key exists (`aiToHinglish`, context-aware) → syllable-based Devanagari→Roman engine (`devanagariToHinglish` with schwa deletion and Hinglish spelling conventions) → **`restoreEnglishLoanwords`**: ~85 common English words restored to real English spelling (JIM→GYM, TEEM→TEAM, GEM→GAME, KAIMRA→CAMERA…). Words that are also real Hindi are deliberately excluded (बस = BAS "enough" not BUS, बीच = BEECH "middle" not BEACH). If you extend the map, measure the engine's actual output form first — it deletes schwas, so dictionary keys must match what the engine really produces.
- **Caption lead** (2026-11-23): cues are placed 0.20s earlier than their transcript timestamps — `CAPTION_LEAD_SECONDS`, override with `CLIPSTREAM_CAPTION_LEAD` (seconds, 0–0.5; 0 = exact timestamps). Reason: Juned reported exported captions reading late against the voice, and the renderer was measured sample-accurate, so the offset is in the transcript — local Whisper's word onsets land after the word is actually spoken, and faster-whisper's `vad_filter` path is known to stretch word times (SYSTRAN/faster-whisper #125, #230). A 0.22s lead was tried once before and overshot into "words before speech"; do not go near that without tuning. Juned then reported the 0.15s build still reading slightly late (2026-11-23), so the default is 0.20s — that is the practical ceiling; if it reads late again, move in 0.01–0.02 steps, not jumps. Verification on 2026-11-23: a synthetic click test through the real export chain (full-frame and 40/60) burned every cue on its timestamp frame with the audio onset on the same frame, and the 40/60 graph adds ~1 frame (0.04s) of video delay.
- Silence removal is a **single-pass** `select`/`aselect` filter (per-keep trim+concat drifted captions ~11ms per join — do not revert to it). Exports are loudnormed to I=-14. **No export zoom** — the owner asked for it removed; do not re-add.

## Export

- ffmpeg 1080×1920, H.264, faststart. **2026-11-27: delivery settings are now one profile object**
  (`server/export-profiles.js`, `quality` on `/api/export-high-res`): `high` = 1080×1920 CRF 20 medium
  (NVENC 10 Mbps), `standard` = 1080×1920 CRF 23 veryfast (NVENC 8 Mbps), `low` = 720×1280 CRF 25,
  all capped at **30 fps**; free hosting defaults to `standard`. Measured on the authorised NASA clip:
  7.90 MB / 2872 kbps / 14.4 s versus 25 MB / 8946 kbps / 59.6 s before, captions and framing intact.
  Peak RSS is 293 MB (standard) vs **618 MB (high)** — the high profile does not fit a 512 MB box.
  Benchmark with `npm run bench:export <video> 8 23`.
  Earlier quality note (2026-11-23, after Juned said clips looked poor): NVENC now p6/hq at **12 Mbps (maxrate 16M, bufsize 24M)** instead of p4 at 6.5 Mbps, CPU fallback is x264 **CRF 17 preset fast** (was CRF 19 veryfast), every upscaling chain uses **lanczos** (portrait-fill, 40/60 seam, gameplay top/bottom), the reaction second pass re-encodes at the same 12 Mbps, and live window clips use the same rates (their intermediate trim is 12 Mbps too, so the final encode no longer inherits a 4 Mbps generation). Old 6.5 Mbps exports were soft and blocky on upscaled crops and caption text; do not drop back below ~10 Mbps; hook title box (brand colour) for the first ~3.2s unless the Clean Minimal template is chosen; brand logo overlay (top-right) if a logo is set in the Studio brand kit.
- Templates: full-frame speaker crop (default — the owner explicitly wants the whole frame filled by a crop following the speaker; NO blurred-fill bands, NO stacked panels as default) and an opt-in gameplay split (speaker top, looping filler bottom; the filler input MUST stay bounded with `-t` on input and output or the render runs forever).
- **Stickers**: the browser renders the chosen emoji to a PNG with its own colour emoji font and POSTs a data URL; the server overlays it in the export filter chain (all branches route through a `preLogo` label). Do not switch this to ffmpeg drawtext — colour emoji fonts don't render through drawtext.
- **Your Reaction**: browser records camera+mic (MediaRecorder) while the clip plays → `POST /api/reaction-upload` stores `data/reactions/reac-<ts>.webm|mp4` → export runs a second pass (`applyReaction`) compositing it as a white-bordered 320px PiP at the top-left with the voice mixed in (amix weights 1 : 0.85), looped/trimmed to the export's real duration. If the composite fails, the plain export is kept and `reactionApplied:false` is reported.
- Finished exports upload to the owner's Google Drive via the app's own OAuth and get anyone-with-link share URLs.
- **Copyright-free music (2026-11-18)**: per-card select in the extras panel (None / Chill / Upbeat / Cinematic). The beds are **synthesised at export time** by `applyMusicBed` using ffmpeg `aevalsrc` chord expressions (`MUSIC_BEDS` in server/index.js) and mixed under the original audio as a post-export pass (like the reaction pass) — there are no audio files and nothing licensed, which is the entire point. If the mix fails, the plain export is kept and `musicApplied:false` is reported.
- VOD defaults to the full-frame speaker crop. Speed framing uses a 40/60 webcam and gameplay split. The gameplay template adds a separate filler input. Silence removal applies to single-panel full-frame exports.
- **Framing styles (2026-11-18)**: chosen in the caption popup, applied at processing time and stored per clip (`clip.framingStyle`), cache key includes the style. `face` = Shot Cut (default VOD layout), `smooth` = Smooth Follow (time-based travel limit with shot-cut resets in `buildVerticalFilter`), `center` = Center Lock (fixed centre crop; probes dimensions with ffprobe and never calls the face worker, so it works even when face analysis is unavailable). Note: `face_worker.py` requires **opencv 4.x** — OpenCV 5 removed `cv2.CascadeClassifier`.

VOD Shot Cut checks source frames for edits and uses sampled face positions to choose one fixed crop per shot. Shots without detections use a centered composition. The preview and export use the same timed crop positions, including after seeking. Face selection for VOD uses face size and available crop width. The download selector ranks resolution first up to 1080p and checks the cached height before reusing a source. A higher-resolution download replaces the cached source only after it finishes.

## Podcast Clipping

Open **Podcast Clipping** beside **Live Clipping** and paste an episode link or upload a video. Choose English or Roman Hinglish and a caption style. Podcast Bold is selected initially. Each resulting card has a poster and exports its own clip.

Each 1080×1920 frame has two 1080×960 panels. The upper panel crops around a persistent face or the midpoint of two recurring speakers who share the shot. When face detection is unavailable it uses a centered crop. The lower panel loops the selected gameplay. The export keeps the episode audio and places karaoke captions just below the split at y=960. Posters use the same composition.

The page uses the VOD processing endpoints with `framingStyle: 'podcast'` and sends `template: 'podcast'` to the export endpoint. The template sets its own framing even when another layout was previously cached for that clip.

`/api/podcast/gameplay` accepts a raw MP4 upload up to 400 MiB. A successful upload replaces `public/assets/gameplay.mp4` after FFprobe finds a video track and a positive duration. GET reports the selected source. DELETE restores Sky Parkour, the bundled 24-second silent first-person block-jumping course in `public/assets/sky-parkour.mp4`. Podcast posters and exports use it automatically when no custom gameplay is selected. The custom file is shared with the existing gameplay template. Source audio from that file is muted in the podcast export.

On the RTX 3050, Chrome processed a 34-second upload with local Whisper large-v3 and played the resulting 22.64-second export. FFprobe measured 1080×1920 H.264 video at 11.89 Mbps. Podcast NVENC uses constant bitrate with a 12 Mbps target. CPU encoding uses the existing x264 CRF 17 fallback. Wrapped captions grow down from the seam so both lines stay over the gameplay panel.

## Heat Map

- Server `computeHeatMap`: one ffmpeg `astats` pass (RMS per 10s bucket, 30s for >3h videos) + chat-replay density + speech density from cues. Heat = 0.45·loudness + 0.35·chat + 0.20·speech (0.70/0.30 without chat). Peaks: local maxima ≥ 0.5, ≥45s apart, top 12, ranked.
- UI: canvas graph on the results page (heat curve + Chat/Loudness/Speech rows + numbered peak markers). Clicking a peak scrolls to and plays the containing clip, or says no clip was picked there. Clip cards show a HEAT badge; a "🔥 Hottest first" toggle re-sorts the grid.

## Live clipping

- Paste a live link (YouTube incl. channel/@handle → /live, Twitch, Kick; TikTok/IG/Facebook/X are rejected by design). Real recording into a rolling buffer (10-second segments, 20 minutes kept by default), per-second loudness with a Peak Sensitivity slider (default 60 ≈ +62% jump over the trailing ~3-minute level; 100 ≈ +30%, 0 ≈ +110%), Twitch chat surges, scheduled AI check every 3 minutes, auto-clips capped at 4/hour with a 2-minute minimum gap, manual "Clip last 45s", Auto-Watch that polls watched channels every minute and auto-starts when they go live, judge-verdicts panel, and **Stream Recap** (montages a session's best clips into one vertical video — this is the product's differentiator). Sessions persist and resume after a server restart. Live start form also sets: Judges mode (Both must agree / Either — words judge at 90+ clips alone), Must-clip (force the best moment if no clip for 15 min–2 h; still needs a words score of 40+), Buffer kept (10/20/30/60 min), and Trigger phrases (comma-separated, said out loud = instant 32s clip, no AI check). **Creators** (PeakCut's model, added 2026-11-18): save a creator once in `data/creators.json` with all their channels (YouTube/Twitch/Kick), a "Record from" choice, per-creator settings (language, style, clip length, clips/hour, gap, sensitivity, judges, must-clip, buffer, trigger phrases), a Record now button enabled when any channel is live, and per-creator auto-record inside the same 1-minute watch loop; sessions started from a creator carry creatorId/creatorName and run on the creator's settings. **Automatic clipping panel** (added 2026-11-18, sits directly under the live preview): one link + one button, no settings — starts with smart defaults (sensitivity 60, 6 clips/hour, must-clip 30 min, trigger phrases on, `autoMode: true` on the session); if the stream is not live yet it hands the link to Auto-Watch so recording starts by itself when it goes live. Sessions started by Auto-Watch, creator auto-record, creator Record now, or this panel all carry `autoMode: true`; the manual start form does not. **YouTube bot wall**: yt-dlp calls in live.js and index.js (chatspikes.js: cookies only) walk a workaround list when YouTube answers "Sign in to confirm you're not a bot" — a `data/cookies.txt` if present (or `CLIPSTREAM_COOKIES_FILE`), `--cookies-from-browser` chrome, alternate player clients (`android_vr`, `ios`, `tv`, `web_safari`, `android` — these often dodge the wall with no sign-in; needed on Juned's PC, where Chrome's App-Bound Encryption makes `--cookies-from-browser` fail with "Failed to decrypt with DPAPI", yt-dlp issue #10927), then edge/firefox cookies — remember the route that worked; when every route fails the error lists what was tried plus the last raw yt-dlp error, and points at the cookies.txt fix (export from inside Chrome with the "Get cookies.txt LOCALLY" extension — the only cookie route that works on his PC). `CLIPSTREAM_YT_COOKIES` can force a browser or `none`.

Live split exports use the 40/60 layout. The webcam worker samples the clip, finds a persistent left or right inset, and verifies a face in the candidate region with the bundled OpenCV YuNet model (MIT license in `server/models/`). The upper panel fits the complete inset. If detection is uncertain the upper panel shows the entire source frame. Live captions reveal words on their timestamps with zero lead. The final video encode reads the original assembled buffer. The browser fits the complete 9:16 picture in the card and in fullscreen.

## Studio page

- Brand kit (name, colour, logo — drives hook box colour + export overlay), Scheduler (YouTube posting is real via resumable upload; requires YouTube Data API v3 enabled in the owner's Google Cloud project + reconnecting Google in-app for the `youtube.upload` scope; Instagram/TikTok can only be "manual" reminders — platform app reviews block local apps), Workspaces (organisation only), MCP server, and **Smart Auto Cleanup** (auto-deletes old sources/exports/buffers on thresholds in `data/cleanup.json`; never touches recording sessions or schedule-queued clips).
- While processing, the progress card shows rotating pro tips and a "Hook Judge" mini-game.
- Payment gateway and team accounts are intentionally NOT built — deferred until publish time. Do not add them unasked.

## Design identity (do not drift)

- **Redesigned 2026-11-18 to a dark "Studio Violet" theme** (owner asked for a full redesign): near-black frame (#08080B sidebar, #0C0C11 content), dark cards (#15151D), violet brand (#7C3AED / #8B5CF6), Sora headings + Inter body. The theme is driven by the `brand`/`frame` tokens in the Tailwind config inside `public/index.html` plus a utility-class sweep — change tokens first, not individual classes. The white elements that remain in the caption-modal template cards are deliberate: they are mini previews of how captions look in the export. Live nav + Start Live are red by design. The owner explicitly rejected copying PeakCut's orange palette and rejects the generic neon "vibe coding" look. Keep the UI simple — he is not a developer.

## Working alongside Muse (the other AI)

This project is co-developed with **Muse** (Meta's assistant), who works on it from the cloud through this same GitHub repo — Muse researched and built most of what is described above, and Juned may ask either of you for changes. There is no live link between you; **the repo is the shared desk**. Protocol:

1. **Pull before you touch anything.** `git pull` first, every session — Muse may have pushed since you last looked. Read the latest commit messages; they are the changelog.
2. **One editor at a time per task.** If Juned says Muse is working on something, don't start the same thing. If a merge conflict appears, stop and tell Juned — don't force-push or rewrite history.
3. **Push when a piece of work is done**, with a commit message that says what changed and why, in the style of the existing history. Muse reads your commits to know what you did; leave the same courtesy.
4. **Keep this file true.** If you change architecture, add a feature, or fix a notable bug, update the relevant section of `CODEX_HANDOVER.md` in the same commit, so both AIs and Juned share one picture of the app.
5. Your advantage is being on the PC: you can run the app, watch the UI, and use the GPU. Muse's advantage is research and the project history in its memory. Juned routes work between you — follow his routing.

## Owner's working rules (important)

1. **Test before you deliver.** Run the changed code yourself (start the server, hit the endpoints, render a test export, check frames/audio) and fix what breaks *before* saying it's done. Never ship untested.
2. **Verify honestly.** A pasted terminal output proves commands ran, not that a feature works. Only a screenshot of the running UI or a real exported clip proves it on his PC.
3. **One-paste updates.** He hates manual steps. Every delivery = commit to the repo + one PowerShell paste for him (`git pull`, kill port 3001, `node server/index.js`). Build Windows paths from `$env:USERPROFILE` (his profile folder is `C:\Users\armis` — no "h").
4. **Secrets stay local.** API keys and OAuth secrets go in his `.env` by his hand only.
5. Keep explanations plain and short, with the actual numbers. He asks what controls mean — answer with what to set them to.

## Current state and what's pending (as of 17 Nov 2026)

- Latest commits on `main`: `fa077f6` initial repo snapshot → `85595ddf` caption engine rebuild → `80ce2c9a` Whisper large-v3 → `51687bd1` heat map + stickers + reaction → `fc343596` modal scroll fix → `f9740014` loanword restoration + beam 5 + model name in summary → `f5c10970` + `01103be1` this handover → `e39a07e` Codex's deferred-CUDA CPU-retry fix (pushed from the PC) → `0d1501b9` dark Studio Violet redesign + copyright-free music + Blur Fill layout + framing styles (VM-verified: music bed −23.9 dB mean in a silent window vs −91 dB control; blur band sharp vs blurred zones; center lock / face tracking / smooth follow modes all returned by real exports).
- Owner still needs to: run the pull, process a video, and confirm (a) the results page shows the Heat graph, (b) the summary line reads "local Whisper large-v3", (c) Hinglish captions keep English words in English.
- `GEMINI_API_KEY` in his `.env`: obtained by him but the setup step was never confirmed. If it's absent, moment selection uses the local scorer and Hinglish uses the rules engine — both work, AI is just better.
- Big test planned: Thursday 19 Nov 2026, a 24-hour GTA VI livestream on YouTube's channel — prep is adding `youtube.com/youtube` to Auto-Watch and setting Peak Sensitivity to 40–50.
- Known limits: very noisy audio (crowd + music) still produces some wrong words even with large-v3; the app runs only on his PC (no remote access to it — all changes go through git); Google Drive for Desktop on his PC had a paused sync with 77 errors (unrelated to the app's own Drive upload, which works).


### Podcast gameplay and VOD timing (2026-11-24)

Podcast posters and exports choose the same silent gameplay recording using the source filename and clip start time. The optional custom upload takes priority. The local library lives in `public/assets/gameplay/`. The supported MP4 basenames are minecraft, subway-surfers, gta-v, cs2-surf, going-balls, trackmania and roblox. Only installed games participate. A new checkout uses the bundled sky parkour until recordings are installed.

For VODs, the first word preceding an inline YouTube VTT timestamp begins at the cue start. Segment-only subtitles trigger local speech transcription when available. Hinglish conversions preserve measured word times when the converted phrase changes length. Shot Cut rejects smaller image changes and very short successive cut detections.

VOD, podcast and live sources now resolve anonymously. Cookie upload and challenge retries were removed. YouTube VODs with a usable cached MP4 reuse that file before network lookup. New restricted sources require an accessible media source.

Podcast processing returns a playable 360×640 MP4 preview with the same game and shot composition used for export. Local VOD and podcast URL processing share cached Whisper transcripts per source version and language. Live exports use the same trimmed source that Whisper transcribes.

### Acquisition codec, duration and Whisper dependencies (2026-11-27)

The acquisition service now requests **AVC1 (H.264) first** at 720p and in the 480p/360p low-memory leg; the MP4 / merged / single-file falls back are unchanged so sources without an AVC1 stream still download. Measured with yt-dlp 2026.11.23 on two videos: the old selector picked `av01.0.05M.08` (AV1) where available, the new one picks `avc1.4D401F`; on the NASA test video both select the same AVC1 stream, so nothing regressed. This removes the 8 Mbps AV1→H.264 re-encode that ran on every AV1 source (the heaviest step on a 512 MB Render instance).

`videoInfo.duration` no longer falls back to 0 for direct links: the acquisition service's probed `durationSec` is used, then ffprobe on the cached file. Before this, an archive.org/direct MP4 produced `totalDuration: 0`, one clip and an empty heat map; after it, a 76.8 s source reports 76.8 s, one 23.04 s clip with 83 karaoke cues, a 1080×1920 H.264/AAC export at 8.9 Mbps validated by ffprobe.

`server/asr-requirements.txt` pins `av<19` and `opencv-python-headless<5`. faster-whisper calls `av.open(..., metadata_errors="ignore")`, which PyAV 19 removed, so a fresh install made every transcription fail with `open() got an unexpected keyword argument 'metadata_errors'`; OpenCV 5 removed `cv2.CascadeClassifier`, which `face_worker.py` needs.

`npm test` runs `node --test tests/` (24 tests; the two E2E tests download a real YouTube video and render a real 1080×1920 clip). Full evidence and open items: `docs/VIRACUT_ENGINEERING_STATUS.md`; working rules for agents: `AGENTS.md`.
