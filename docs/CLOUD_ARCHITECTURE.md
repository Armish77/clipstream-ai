# ViraCut — Cloud Architecture Decision (2026-11-27)

Scope: can ViraCut run **automatic URL → vertical clip** in the cloud at **zero additional cost**,
without a card, without a laptop, without cookie rotation? This document answers that with measured
evidence, names the exact constraint that fails, and ships the best architecture that does not.

Everything marked **measured** was run in this session on the machine described in
`docs/VIRACUT_ENGINEERING_STATUS.md`. Everything marked **unverified** needs an account or a deploy
the agent did not have; nothing here claims otherwise.

---

## 1. The finding that reframes the problem

The previous blocker was "YouTube blocks Render". This session measured the actual mechanism.

**Measured.** A cookieless yt-dlp 2026.11.23 download from this VM's egress:

```
egress      208.72.218.131  AS36320 Freestyle Cloud, Inc.  (San Francisco, datacenter)
cookies     none      PO token  none      proxy  none
command     yt-dlp -f 'bv*[height<=720][vcodec^=avc1]+ba[ext=m4a]/…' <youtube watch URL>
result      exit 0 in 2.69 s, format 133+140 avc1.4D400C + mp4a.40.2, 744 412 bytes
```

So YouTube's wall is **not** "datacenter IPs are blocked" and **not** the code path. It is
**per-ASN/IP reputation**: YouTube accepts this datacenter ASN and rejects Render's AWS range.
That has three consequences:

1. No amount of code work inside ViraCut fixes Render. The failure is decided before the request
   reaches the extractor.
2. A host can be verified in **one command** before committing to a migration — `scripts/cloud-probe.mjs`.
3. If a *free* host with accepted egress exists, splitting acquisition from rendering becomes a
   legitimate zero-cost architecture instead of a paid-proxy workaround.

**Reproduce / verify any candidate host:**

```bash
# needs: node 18+, yt-dlp, ffmpeg on PATH
node scripts/cloud-probe.mjs            # YouTube test
node scripts/cloud-probe.mjs --url <any authorised URL>
```

It prints one JSON report: host identity, CPU/RAM/disk, egress ASN, acquisition result with the
classified failure (`BOTWALL`, `RATE_LIMITED`, `TIMEOUT`, …), the format actually downloaded, and a
6-second 1080×1920 encode with wall time and **peak RSS**. `verdict.usableForViraCut` is the
one-line answer. This report was produced here:

```
host       2 vCPU AMD EPYC 7003, 3915 MB RAM, 6.9 GB free disk
acquisition WORKS (2.69 s, 0.7 MB, h264+aac, no cookies/proxy)
encode      WORKS (6 s clip in 2.95 s = 2.03× realtime, peak RSS 299 MB)
verdict.usableForViraCut = yes
```

---

## 2. What free hosting actually gives, as of November 2026

Checked this session against the providers' own pages (URLs below). "Card" is the owner's
hard constraint: **no credit card**.

| Host | Free compute | Egress / transfer | Long-job model | Card | Verdict for ViraCut |
| --- | --- | --- | --- | --- | --- |
| **Render** (current) | **512 MB RAM, 0.1 CPU**, 750 instance-h/month, spins down after 15 min idle | **5 GB/month** (cut from 100 GB in Apr 2026), then $0.15/GB | Long HTTP request, process kept while traffic arrives | No | Egress ASN blocked by YouTube; 0.1 CPU cannot encode; 5 GB/month caps jobs at single digits |
| **Leapcell** (Hobby) | 2 vCPU / **4 GB** per worker, **3 GB-hours/month** total compute, 100k invocations | **2 GB/month** | Serverless: **15 min** request cap, only `/tmp` writable, **CPU suspended when idle**, no background work | No | Cannot host the app (no background CPU, 3 GB-hours ≈ 45 min of 4 GB runtime/month). **Usable only as an acquisition microservice** |
| **Freestyle (Free)** | **4 vCPU / 8 GiB** per VM (smaller allowed), **200 vCPU-h + 400 GiB-h/month**, 10 VMs, pauses on idle and **wakes on the next request**, no card to start | **50 GB/month**, both directions | Real Linux VM + systemd; systemd services survive pause/resume; free `<label>.style.dev` HTTPS domain; **no documented response cap** | No | **Selected.** Egress is the one cloud ASN measured to accept cookieless YouTube, and 50 GB covers ~490 51 MB / ~160 161 MB acquisitions a month |
| **Hugging Face Spaces** | CPU Basic 2 vCPU / 16 GB advertised | — | Docker Spaces | — | **Disqualified**: since the 2026 change, Gradio/Docker Spaces *require a paid plan*; only Static Spaces (and 2 ZeroGPU Gradio) are free |
| **Oracle Cloud Always Free** | **2 OCPU / 12 GB** Ampere A1 (halved from 4/24 in Jun 2026), 200 GB block storage, **10 TB/month egress**, no expiry | 10 TB/month | A real VM: systemd/Docker, always on | **Yes — card for identity verification, never charged** | **The only zero-recurring-cost host that meets ViraCut's compute needs.** Blocked by the "no credit card" constraint, plus idle-reclaim (<20% CPU/network/memory over 7 days) can delete a low-traffic instance |

Sources: `render.com/pricing`, `render.com/docs/free`, `render.com/docs/compute-plans`,
`leapcell.io/pricing`, `docs.leapcell.io/limit/`, `docs.leapcell.io/serverless-vs-persistent/`,
`freestyle.sh/pricing`, `freestyle.sh/docs/vms/pricing-and-limits`, `freestyle.sh/docs/vms/lifecycle`,
`freestyle.sh/docs/vms/domains`, `dash.freestyle.sh/terms`,
`huggingface.co/docs/hub/spaces-overview` (warning block), `huggingface.co/pricing`,
`oracle.com/cloud/free/faq`, `docs.oracle.com/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm`.

---

## 2a. Freestyle Free — why it is the acquisition host, and what it costs

**Leapcell is disqualified for this job** by its own docs, not by preference: a **5–6 MB maximum HTTP
response** (`docs.leapcell.io/limit/`) makes a 51 MB or 161 MB MP4 undeliverable, and **2 GB/month**
outbound caps a clipper at ~20 sources. Streaming cannot fix a cap that is applied to the response.

**Freestyle Free is the replacement.** Same egress family that measured a clean cookieless download
(AS36320), and its limits fit *acquisition*:

| | Freestyle Free | Consequence for the worker |
| --- | --- | --- |
| Response size | no documented cap | **measured: a complete 161 192 090-byte MP4 arrived intact** |
| Transfer | 50 GB/month, both directions | ≈ **490** jobs @51 MB, ≈ **160** @161 MB (each job crosses twice) |
| Compute | 200 vCPU-h + 400 GiB-h/month, hard cap | **deployed as 2 vCPU** (`freestyle/ubuntu-sm`, half the default) = **~100 awake hours**/month; ~15 s per job ⇒ thousands of jobs |
| Idle | `idleTimeoutSeconds` pauses; **next request to the domain resumes it** with the process intact | on-demand worker, ~0 compute while idle |
| Public ingress | free `<label>.style.dev` TLS rule → VM port, managed cert, no DNS | the microservice needs no code change |
| Card | none to start ($1 refunded only if you *add* one) | satisfies the ₹0/cardless constraint |

**Measured on the real thing (this session, AS36320, no cookies/proxy/PO token):**

```
/healthz   ok, provider=ytdlp
/identity  208.72.218.131  AS36320 Freestyle Cloud, Inc.
unauth /acquire                    401
/acquire http://127.0.0.1:8080/…   400  SSRF_BLOCKED
archive.org 51 MB source           200  51 040 074 bytes  4.9 s  9.9 MB/s  1280x720 h264 76.76 s
YouTube 161 MB source              200 161 192 090 bytes 8.8 s 18.4 MB/s  1280x720 h264 634.6 s  fmt 298+140
through the public HTTPS edge      200  51 040 074 bytes  4.8 s  sha256:b6e5e4d0… (identical to local)
through the public HTTPS edge      200 161 192 090 bytes 8.8 s  sha256:9157c69c… (identical to local)
```

The last two rows are an **external client** (a cloud browser on another machine) fetching from the
worker across the public `*.style.dev` HTTPS edge, byte-for-byte identical to the in-VM result — so the
edge streams large bodies without truncation or buffering. `deploy/freestyle/` is the deploy kit;
`deploy/freestyle/verify.mjs` is that acceptance test, reusable on the owner's own VM.

**Deployed on the owner's own Free account, 2026-11-28 (verified, not projected):**

```
VM                viracut-acquisition  2 vCPU / 4 GiB (freestyle/ubuntu-sm)  state running
idle timeout      60 s   (applied and read back before the script continues)
auto-delete       2592000 s — set by the Free plan, not by us (30 days without running)
egress IPv4       208.72.218.131  AS36320 Freestyle Cloud, Inc.
toolchain         node v26.13.1 · yt-dlp 2026.11.23 · ffmpeg 6.1.1
systemd           viracut-acquisition.service active; viracut-ytdlp-update.timer enabled
public HTTPS      https://viracut-acq.style.dev/healthz -> ok, provider=ytdlp, maxBytes=524288000

idle proof        just after deploy: paused, runSeconds 116
                  95 s of zero traffic: paused, runSeconds 116 (meter frozen)
                  one public GET -> 200 ok in 1871 ms, state running (process survived the pause)

ACCEPTANCE (6/6, from outside the VM, through the public edge)
  /healthz                        provider=ytdlp maxBytes=524288000
  /identity                       208.72.218.131 AS36320 Freestyle Cloud, Inc.
  unauth /acquire                 401
  loopback URL                    400 SSRF_BLOCKED
  archive.org 51 040 074 B        48.7 MiB in 5909 ms (8.2 MB/s) 1280x720 h264 76.8 s sha256:b6e5e4d0…
  YouTube  161 192 090 B          153.7 MiB in 17279 ms (8.9 MB/s) 1280x720 h264 634.6 s fmt 298+140
```

The archive.org digest is **byte-identical to the earlier in-VM run** (`b6e5e4d0`), so the public edge
delivers the same bytes the worker downloaded. The YouTube leg has the same length as before with a
different digest, which is expected: yt-dlp re-muxes on every fetch, so container metadata differs
while the stream content does not.

**One deployment defect found and fixed by running it:** `/opt/viracut-acquisition/` had no
`package.json`, so Node parsed `server/acquisition.js` as CommonJS and the service died in a restart
loop with `SyntaxError: Named export 'ERROR_CODES' not found` — the repo works only because its own
root `package.json` declares `"type": "module"`. `bootstrap.sh` now writes that file and does an
explicit ESM import smoke test before starting systemd, so this class of failure is caught in the
bootstrap log rather than in a restart loop.

**Operating rules that fall out of the terms** (`dash.freestyle.sh/terms`): keep `idleTimeoutSeconds`
positive (a never-sleeping VM is the only way to burn 200 vCPU-h), keep the worker single-purpose,
and treat it as best-effort — §8 promises no uptime, §5 allows reclaiming idle free-tier resources, and
the docs describe VMs as workbenches rather than production application hosting. The app already
degrades safely (`PROVIDER_UNAVAILABLE` / `PROXY_ERROR` / `BOTWALL` / `TIMEOUT` → local legs).

### The incompatibility, stated exactly

> **Constraint that cannot be satisfied:** "practical recurring free capacity for CPU video
> rendering, with no card", together with "automatic YouTube acquisition".

Free tiers give either **0.1 CPU / 512 MB** (Render), **3 GB-hours of metered serverless time**
(Leapcell), or require a **card** (Oracle, the only generous one). A single 30-minute podcast needs
≈ 8 min of 2-vCPU compute (measured: Whisper `base` at 0.134× realtime) and ≈ 300–800 MB peak RSS
per encode; a 60-minute one needs ≈ 15–20 min and several clips. On Leapcell that is
0.5–1.3 GB-hours — 20–40 % of the entire monthly free allowance for **one** job. On Render the
CPU budget (0.1) turns the measured 13.9 s encode into ≈ 280 s, and the 293 MB encode peak plus
Node plus Whisper does not fit the 512 MB limit.

**Therefore:** ViraCut can operate at ₹0 for a **small number of short sources per month**, and
cannot operate at ₹0 as a sustained podcast clipper. That is a hosting-economics limit, not a code
defect. The two ways past it are (a) a card on file at Oracle (never charged, 2 OCPU/12 GB,
10 TB egress) or (b) a ~$7/month Render instance. Both need the owner's decision.

---

## 3. Architecture selected for the zero-cost path

**Split acquisition**, because acquisition is cheap (seconds, ~50 MB) and rendering is expensive.

```
 user ──HTTPS──▶ App instance (Render free OR any host)
                   │  UI, jobs, Whisper, ffmpeg, exports      ← needs CPU + RAM, not YouTube egress
                   │
                   └─POST /acquire (Bearer token)──▶ Acquisition microservice (Freestyle Free VM,
                                                       or any host whose ASN YouTube accepts)
                                                       yt-dlp + ffprobe, streams video/mp4 back
```

- The app keeps its whole pipeline; it just asks another process for the bytes.
- Freestyle's limits fit *acquisition*: a 51 MB source takes **4.9 s** and a 161 MB one **8.8 s**, so
  50 GB/month of transfer is the binding limit (~490 / ~160 jobs), not compute; there is no response
  size cap (161 MB measured) and no request cap short of the 300 s provider timeout.
- If the remote host is dead or blocked, the app falls back to its local yt-dlp legs (unchanged), so
  nothing regresses for sources that already work.

**Implemented and tested in this session (local evidence, not cloud):**

- `scripts/acquisition-service.mjs` — dependency-free service: `GET /healthz`, `GET /identity`
  (egress ASN, so a blocked host is diagnosable in one request), `POST /acquire` → `video/mp4`.
  Bearer-token auth (refuses to start without a token unless explicitly allowed), SSRF/DNS-rebinding
  gate via the shared `SourceValidator`, byte cap, temp dir per request, cleans up on exit.
- `RemoteAcquisitionProvider` in `server/acquisition.js` — streams the response straight to disk
  with a hard byte cap (a hostile/oversized response cannot fill the disk), maps failures onto the
  existing `ERROR_CODES` taxonomy, decodes the source title, reports `viaRemote` in diagnostics.
- Wiring: `ACQUISITION_REMOTE_URL` registers the provider, `ACQUISITION_PROVIDER=remote` selects it
  as the default leg. Neither set → behaviour is exactly as before.

**Measured, end to end, with the app and the microservice as separate processes:**

```
unauth POST /acquire                       401
POST /acquire  NASA 51 MB source           200, 51 040 074 bytes, 1280x720, 76.76 s, 4.7 s wall
POST /acquire  http://127.0.0.1:8080/…     400 (SSRF blocked)
YouTube 19 s source via remote             fetched (320x240, 133+140) and streamed to the app
app job via remote provider                totalDuration 76.76, Whisper word timestamps,
                                           heat map 8 buckets / 1 peak, clip 8.11–31.15, 83 cues
export                                     h264 1080x1920 30 fps, 23.067 s, 7.90 MB, 2872 kbps,
                                           14.4 s wall, framingMode "shot cut"
```

**What is still unverified:** whether Leapcell's egress ASN is accepted by YouTube. That is one
click and one command for the owner — see §7.

---

## 4. Delivery quality: profiles, with measurements

Old behaviour: one hardcoded encoder call per host class, source frame rate preserved. A 60 fps
source produced **25 MB / 8946 kbps for a 23-second clip**, and took **59.6 s** to render.

New: `server/export-profiles.js` makes resolution, CRF, preset, thread count, **frame-rate cap** and
audio one decision. `POST /api/export-high-res` accepts `quality: "high" | "standard" | "low" | "auto"`
(default: `standard` on Render/low-memory, `high` elsewhere) and returns `qualityProfile` in the
response.

`node benchmark/export-profiles.mjs <video> 8 23` (measured on the authorised 720p NASA source,
same 23 s window, 2 vCPU):

| profile | resolution | CRF | preset | fps | size | bitrate | encode time | × realtime | **peak RSS** |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| high | 1080×1920 | 20 | medium | 30 | 9.95 MB | 3620 kbps | 39.1 s | 0.59× | **618 MB** |
| standard | 1080×1920 | 23 | veryfast | 30 | 5.73 MB | 2084 kbps | 13.9 s | 1.65× | 293 MB |
| low | 720×1280 | 25 | veryfast | 30 | 1.92 MB | 699 kbps | 12.2 s | 1.89× | 137 MB |

Real export (with burned karaoke captions and face reframing) at `standard`:
**7.90 MB / 2872 kbps / 30 fps / 14.4 s**, versus the old **25 MB / 8946 kbps / 60 fps / 59.6 s**
on the same clip — **−68 % file size, −68 % bitrate, 4.1× faster**, and a rendered frame confirms the
captions and the crop are intact.

Note the high profile's **618 MB peak**: it cannot run in a 512 MB container, which is exactly why
the free-tier default is `standard`/`low` rather than "copy the developer settings".

Also fixed while wiring this: `hasFiller` was read before its `const` declaration in the export
handler, so **every 1:1 and 16:9 export threw a TDZ error and returned 500**. It is now declared
before the aspect-ratio branch.

---

## 5. Clip selection and heat map on short sources

- **Clip count.** `targetClipCount` was `max(3, min(10, round(duration/360)))`, so a 77-second source
  asked for 3 clips of ~20 s that cannot be non-overlapping. It now caps the target by the number of
  preferred-length (30 s) slots the timeline holds: 77 s → 2. Overlap protection also scaled with
  window length instead of a flat 30 s guard, which on short sources discarded every second moment.
  Quality still wins over the number: the 77 s run returns **1 clip (8.11–31.15, score 53)** because
  the alternative windows overlap it — the target is a ceiling, not a quota.
- **Empty heat map.** On free-tier short sources there is no loudness series and no chat replay, but
  the fixed 0.70/0.30 weighting still applied, capping heat at 0.30 under a 0.50 peak threshold — so
  a valid source produced an empty graph. Weights now renormalise over the signals that exist, and
  the threshold scales to the graph's own maximum. Same source now: **8 buckets, peak at 20 s, max
  heat 0.74**.
- **AI selection.** No `GEMINI_API_KEY`/`GROQ_API_KEY` exists in this environment, so model-based
  selection could not be exercised; the run correctly reports
  `selectionEngine: "local transcript scorer"`. Nothing is hardcoded or mocked — the transcript came
  from real Whisper output. The model path is unchanged and activates when a key is set.

---

## 6. Capacity model for ₹0 (measured inputs, not bandwidth guesses)

Measured on 2 vCPU: Whisper `base` **0.134× realtime** (10.3 s for 76.8 s audio, model load
included); standard export **1.65× realtime**; acquisition ≈ 11 MB/s from a CDN, 0.7 MB YouTube
test in 2.7 s; encode peak RSS 293 MB (standard) / 137 MB (low).

| Source length | ASR (base) | Encode 4 clips | Job total (2 vCPU) | Peak RSS |
| --- | --- | --- | --- | --- |
| 5 min | ~40 s | ~70 s | **~2 min** | ~300 MB |
| 30 min | ~4 min | ~2 min | **~7 min** | ~350 MB |
| 60 min | ~8 min | ~4 min | **~15 min** | ~400 MB |
| 120 min | ~16 min | ~8 min | **~30 min** | ~450 MB |

Against each free tier:

- **Render free** (0.1 CPU, 512 MB, 5 GB egress): encode is ~20× slower → a 60-min podcast is hours,
  and 293 MB + Node + Python does not fit 512 MB. Egress allows ≈ **7–8 one-hour sources/month**.
  Practical: **short sources (≤5 min) only, a handful per month**.
- **Leapcell free** (4 GB, 3 GB-hours, 2 GB egress): a 30-min job ≈ 0.47 GB-hours → **~6 jobs/month**,
  and no background CPU between requests. Practical: **acquisition host only**.
- **Oracle Always Free** (2 OCPU/12 GB, 10 TB egress): the table above applies directly; ~100+
  podcast jobs/month is comfortable. **Requires a card for verification.**

Resource guards already in the code that keep a free tier from being consumed by abuse:
concurrency limit (`ACQUISITION_MAX_CONCURRENT`, default 2), max duration (7200 s), max file size
(500 MB), monthly byte quota persisted to `data/acquisition-quota.json`, per-job temp dirs swept on
failure, single-flight coalescing of identical URLs, job TTLs, and a 15–60 s export floor/ceiling.

---

## 7. The exact owner actions (nothing else is needed)

**A. Deploy the worker on your own Freestyle Free account (~10 minutes, no card). — DONE, verified**
1. Sign in at <https://dash.freestyle.sh/> (GitHub/Google/email), stay on **Free**, create an API key,
   put it in `.env` as `FREESTYLE_API_KEY`. The credential is the one-time `token` from
   `freestyle tokens create`, **not** the key id shown in the dashboard's token list.
2. `npm i --prefix deploy/freestyle` then
   `node deploy/freestyle/deploy.mjs --domain viracut-acq.style.dev --idle 60`.
   It creates one 2 vCPU VM, installs node/ffmpeg/yt-dlp, writes the ESM `package.json`, registers the
   systemd service and the weekly yt-dlp update timer, and routes the free HTTPS domain. It refuses to
   continue if the idle timeout did not apply, and writes the bearer token to
   `deploy/freestyle/.token` (0600, git-ignored) instead of printing it.
3. Prove it from outside the VM:
   `ACQUISITION_REMOTE_URL=https://viracut-acq.style.dev ACQUISITION_REMOTE_TOKEN="$(cat deploy/freestyle/.token)" node deploy/freestyle/verify.mjs`
   → 6/6 checks; the last one is a complete, ffprobe-able MP4 with its SHA-256 printed. A `429` with
   `code: BOTWALL` on the YouTube leg means that IP is challenged — stop, do not add evasion.
4. Full runbook, day-2 commands and rollback: `deploy/freestyle/README.md`.

**B. Point the app at it.** On Render: `ACQUISITION_REMOTE_URL=https://<project>`,
`ACQUISITION_REMOTE_TOKEN=<same string>`, `ACQUISITION_PROVIDER=remote`. No code change, no redeploy
of the acquisition service when the app updates.

**C. If practical podcast capacity is the goal**, the decision is the owner's:
either a card on file at Oracle (₹0 recurring, never charged, 2 OCPU/12 GB) or a ~$7/month Render
instance. The free-tier combination cannot sustain it — see §2.

---

## 8. Deployment, rollback, environment

**Environment variables (all optional; never commit values):**

| Var | Used by | Meaning |
| --- | --- | --- |
| `ACQUISITION_REMOTE_URL` | app | Base URL of the acquisition microservice; registers the `remote` provider |
| `ACQUISITION_REMOTE_TOKEN` | app | Bearer token sent to it |
| `ACQUISITION_PROVIDER` | app | `remote` to make it the default leg; unset keeps local yt-dlp first |
| `ACQUISITION_SERVICE_TOKEN` | microservice | Required, or the service refuses to start |
| `ACQUISITION_ALLOW_ANONYMOUS` | microservice | `1` only for local tests |
| `ACQUISITION_TMP_DIR` | microservice | Where per-request temp dirs live (default: OS temp) |
| `ACQUISITION_FORMAT` | microservice | yt-dlp selector (AVC1-first default) |
| `LOW_MEMORY`, `YTDLP_PATH`, `CLIPSTREAM_PYTHON`, `CLIPSTREAM_ASR_MODEL` | app | unchanged |

**Deploy:** `staging/acquisition-v2` → integration branch (below) → Render auto-deploys on the branch
you point it at. Nothing here touches `main`, DNS or production.

**Rollback:** unset `ACQUISITION_PROVIDER`/`ACQUISITION_REMOTE_URL` and restart — the app returns to
local yt-dlp with no data migration. Exports are written per-request, so no state depends on the new
profile: passing `quality: "high"` reproduces the old visual settings on any single request.

---

## 9. Remaining limitations (explicit)

1. **Deployed and verified on the owner's own Free account (2026-11-28).** `deploy.mjs` ran end to end
   (VM create → bootstrap → systemd → TLS rule → public `/healthz`) and `verify.mjs` passed **6/6**
   from outside the VM, including a complete 161 MB YouTube source. Idle pause and wake-on-request were
   measured, not assumed. What remains unmeasurable: **the API exposes no usage endpoint**, so the
   remaining GB of the 50 GB monthly transfer cannot be read back — only the documented cap and our own
   byte accounting are available. The Free plan also sets `autoDeleteSeconds` to 30 days, so a worker
   left unused for a month is deleted; recovery is re-running `deploy.mjs` (fully reproducible).
2. **Leapcell is out** — 5–6 MB response cap and 2 GB/month outbound (its own docs), regardless of
   ASN. Freestyle replaces it.
3. **Render free would still be blocked** for local downloads; only the split path helps.
7. **Freestyle is best-effort by its own terms** (no uptime promise, idle free-tier VMs may be
   reclaimed, docs position VMs as workbenches). The worker is reproducible from `deploy/freestyle/`,
   and the app falls back to local yt-dlp if it disappears.
4. **AI selection untested** (no API key). Local scorer verified.
5. **Oracle idle-reclaim**: a quiet instance can be deleted after 7 days under 20% utilisation —
   unsuitable for something that must never disappear without backups.
6. **`main` and staging still differ**; the integration branch merges them, but merging to `main`
   remains the owner's call.
