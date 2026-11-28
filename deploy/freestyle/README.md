# Acquisition worker on Freestyle Free (₹0, cardless)

This folder deploys **only** `scripts/acquisition-service.mjs` — the existing remote acquisition
microservice — to your own Freestyle Free account, and routes a free `<name>.style.dev` HTTPS domain
to it. Nothing in the ViraCut app changes: you point Render at the new URL with three environment
variables.

Chosen because Freestyle's egress is the **one cloud ASN measured to accept cookieless YouTube
acquisition**, and because its free tier has no per-response size cap and 25× Leapcell's monthly
transfer. Evidence and arithmetic: `docs/CLOUD_ARCHITECTURE.md` §2a.

---

## 1. What the Free plan actually gives (verified 2026-11-27)

| Item | Free allowance | Source |
| --- | --- | --- |
| Price | **$0 forever**, "Free never bills for usage" | `freestyle.sh/pricing`, `docs/vms/pricing-and-limits` |
| Card | **Not required to start.** Adding one later charges $1 and is auto-refunded | `docs/vms/pricing-and-limits` |
| Compute | **200 vCPU-hours + 400 GiB-memory-hours** per month, hard cap (no overage billing) | same |
| Per VM | max 4 vCPU / 8 GiB / 32 GB (smaller allowed). **This kit deploys `freestyle/ubuntu-sm`: 2 vCPU / 4 GiB / 16 GB**, half the meter of the 4 vCPU default, which is all a downloader needs | `pricing-and-limits#plan-limits` |
| Saved VMs | 10 (40 vCPU / 80 GiB / 320 GB aggregate) | same |
| **Transfer** | **50 GB/month**, "bytes crossing the datacenter boundary in either direction" | same |
| Public HTTPS | free `<label>.style.dev` name via a TLS ingress rule, no DNS, no certificate | `docs/vms/domains` |
| Response size | **No documented cap.** Measured: a complete **161 MB** MP4 through the edge | this document §3 |
| Idle behaviour | `idleTimeoutSeconds` pauses the VM after no network activity; **next request to its domain resumes it**, process and memory intact | `docs/vms/lifecycle` |
| Meter when paused | CPU and memory stop accruing; the VM keeps its disk | `docs/vms/lifecycle`, Terms §4 |
| Quota exhaustion | VM pauses until the monthly allowance resets; upgrade required to continue | `pricing-and-limits` |
| Uptime promise | **None** — "as available"; maintenance can restart VMs; free-tier resources may be reclaimed after inactivity | Terms §5/§8 |

### Capacity arithmetic (measured inputs, not guesses)

Measured on this class of host (AS36320): a 51 MB source takes **4.9 s**; a 161 MB YouTube source
takes **8.8 s**, both including yt-dlp's full fetch and ffprobe validation.

- **Compute.** The default 4 vCPU / 8 GiB VM burns 4 vCPU-hours per awake hour → **50 awake hours a
  month**. At ~15 s awake per acquisition (fetch + wake + validate) that is thousands of jobs/month.
- **Transfer binds first.** One acquisition crosses the boundary twice (source in, MP4 out), so
  ≈ 2 × source size. At 50 GB/month: **≈ 490 jobs** of a 51 MB source, or **≈ 160 jobs** of a
  161 MB source. That is the real ceiling, and it is the number to watch.
- Because the VM pauses on idle, a clipper that runs a handful of jobs a day sits at a few awake
  minutes per week. Do **not** set `idleTimeoutSeconds` to `null`/`-1`: that is the one setting that
  would burn the allowance while nothing is happening.

---

## 2. One-time account steps (yours to do; ~5 minutes)

1. Open <https://dash.freestyle.sh/> and sign in with GitHub or Google (email link works too).
2. **Stay on the Free plan.** Do not add a payment card — nothing here needs one. If the dashboard
   ever demands a card before running VMs, stop: that is the ✋ point at which the ₹0 constraint
   fails, and the fallback is leaving `ACQUISITION_PROVIDER` unset (today's local-yt-dlp behaviour).
3. Dashboard → API keys → **Create key**. Copy it once.
4. Give the key to the deploy script **without pasting it into a chat or a shell argument**:
   - Freebuff: Settings → **Project settings → Secrets** → add `FREESTYLE_API_KEY`. It reaches the
     agent's commands as an environment variable on your next message. That is the recommended path.
   - Or, on your own machine, put it in an untracked `.env` (mode 600) and `set -a; . ./.env; set +a`.
   - `deploy/freestyle/.gitignore` already excludes `.env` and `.token`, so neither can be committed.
5. Accept the Terms (`dash.freestyle.sh/terms`). Read §3 "Other people's services" first — see §6 below.

## 3. Deploy

```bash
npm i --prefix deploy/freestyle            # installs the Freestyle SDK in this folder only
export FREESTYLE_API_KEY=...               # or rely on your .env loader

node deploy/freestyle/deploy.mjs \
  --domain viracut-acq.style.dev \         # any unused single-label style.dev name
  --idle 60                                # seconds of no traffic before the VM pauses
```

The script, in order: prints your account's current VMs and their meters (a free allowance audit);
creates one `freestyle/ubuntu-sm` VM with a 60 s idle timeout and public egress, and **refuses to
continue unless the idle timeout actually applied**; runs an `id` probe so the log shows which user
`exec` runs as; copies `scripts/acquisition-service.mjs`, `server/acquisition.js`, `bootstrap.sh` and
a fresh random bearer token into it; runs `bootstrap.sh` detached (apt + binary downloads exceed the
5-minute exec cap) and waits for its `ready` marker; creates the TLS rule `https://<domain> →
vm:<port>`; then calls `/healthz` through the public edge with retries.

The bearer token is written to `deploy/freestyle/.token` (mode 0600, git-ignored) and to
`/etc/viracut-acquisition.env` in the VM. It is deliberately **not printed**, so it cannot land in your
shell history, a CI log or a chat transcript. Read it when you need it with
`cat deploy/freestyle/.token`.

It exits rather than reusing a VM that already holds the slug: a redeploy must replace the token and
the sources, not silently leave the old ones running. Delete first with
`npx --prefix deploy/freestyle freestyle vm delete viracut-acquisition`.

`bootstrap.sh` installs node ≥ 18, `ffmpeg` and the standalone `yt-dlp` binary, writes
`/opt/viracut-acquisition/package.json` (`{"type":"module"}` — without it Node parses
`server/acquisition.js` as CommonJS and the service dies on `Named export 'ERROR_CODES' not found`),
smoke-tests that import before touching systemd, writes `/etc/viracut-acquisition.env` (mode 0600), and
registers two systemd units:

- `viracut-acquisition.service` — `Restart=always`; pause/resume preserves the process, so a restart
  only matters after platform maintenance.
- `viracut-ytdlp-update.timer` — weekly `yt-dlp -U` plus a service restart if the version changed.
  A stale extractor is the most common reason a worker "worked last month"; `Persistent=true` catches
  up a run missed while the VM was paused.

## 4. Point Render at it and prove it

On the Render service, set and redeploy:

```
ACQUISITION_REMOTE_URL=https://<domain>
ACQUISITION_REMOTE_TOKEN=<contents of deploy/freestyle/.token>
ACQUISITION_PROVIDER=remote
```

Then run the acceptance test **from outside the worker** (your PC, or any other machine) so the bytes
really cross the edge:

```bash
ACQUISITION_REMOTE_URL=https://<domain> \
ACQUISITION_REMOTE_TOKEN="$(cat deploy/freestyle/.token)" \
  node deploy/freestyle/verify.mjs

# optionally also a YouTube source you are authorised to use:
ACQ_TEST_YOUTUBE=https://www.youtube.com/watch?v=... \
ACQUISITION_REMOTE_URL=https://<domain> ACQUISITION_REMOTE_TOKEN=... \
  node deploy/freestyle/verify.mjs
```

`verify.mjs` checks `/healthz`, `/identity` (the egress ASN the worker downloads from), that a
token-less `/acquire` is 401, that a loopback URL is 400 (SSRF gate armed), and that an authorised
source arrives as a **complete, ffprobe-able MP4** with byte count, throughput and SHA-256 printed.
Exit code 0 means all checks passed.

## 5. Day-2 operations

| Task | Command |
| --- | --- |
| Is it alive / which ASN? | `curl https://<domain>/healthz`, `curl https://<domain>/identity` |
| Logs | `freestyle vm ssh <slug>` → `journalctl -u viracut-acquisition -n 100` |
| Change idle timeout | `freestyle vm update <slug> --idle-timeout-seconds 120` |
| Force a yt-dlp update now | `freestyle vm ssh <slug>` → `systemctl start viracut-ytdlp-update` |
| Rotate the token | edit `/etc/viracut-acquisition.env` on the VM, `systemctl restart viracut-acquisition`, update Render |
| Redeploy after a service code change | re-run `deploy.mjs` with `--slug` pointing at the same VM (or delete and recreate) |
| Take it offline for good | `freestyle vm delete <slug>` (the TLS rule is deleted with it) |

**Rollback is one env var:** unset `ACQUISITION_PROVIDER` on Render and restart. The app returns to
its local yt-dlp legs; no data migration, no state.

## 6. Limits and honest risks

1. **ToS, read this.** Freestyle Terms §3 "Other people's services": *"Do not use the Service to
   access anything in a way that breaks that service's terms of use, its robots directives, or a
   technical limit it put in your way."* YouTube's own terms do not permit downloading. That risk
   belongs to the source, not to Freestyle, and it exists identically on the current Render host —
   but it is real, and the honest mitigation is to use sources you actually have rights to (your own
   uploads, licensed material, CC-BY, archive.org). The worker has **no** cookie, PO-token, proxy or
   CAPTCHA path: if YouTube answers with a bot wall the service returns `429 / BOTWALL` and stops.
   Do not add evasion.
2. **"Not production application hosting."** Freestyle's docs position VMs as workbenches
   (`api.freestyle.sh`, "Sole Application Hosting"). Treat this worker as a best-effort, on-demand
   job runner with no SLA, not as an SLA'd service. The app classifies remote failures
   (`PROVIDER_UNAVAILABLE`, `PROXY_ERROR`, `BOTWALL`, `TIMEOUT`) and reports them; it does **not**
   silently rerun the job on the local leg. If the worker dies, delete `ACQUISITION_PROVIDER` on
   Render (§5 rollback) and local yt-dlp is the default leg again.
   In remote mode the app makes **no local yt-dlp call whatsoever** — no metadata probe, no subtitle
   pass, no cookie jar, and `YTDLP_PROXY` is neither read nor sent to the worker. Title comes from the
   worker's `x-source-title` header, duration/height from ffprobe on the delivered MP4, and captions
   from the normal Whisper pipeline. (Before 2026-11-28 the metadata probe still ran locally and
   production failed with `ProxyError: Tunnel connection failed: 403 Forbidden` before the worker was
   ever called.)
3. **Free quotas are hard.** Exceeding 200 vCPU-h / 50 GB pauses the VM until the month resets, and
   Terms §5 allows reclaiming free-tier resources after inactivity. The deploy is fully reproducible
   from this folder, so the recovery path is re-running `deploy.mjs`.
4. **Per-ASN reputation moves.** A range accepted today can be challenged later; that is exactly what
   `/identity` + `verify.mjs` are for. `npm run probe` on the VM answers the deeper host question.
5. **The token is the only gate.** Keep the worker single-purpose and never expose it anonymously.

---

## 7. Deployed and verified on the owner's Free account (2026-11-28)

Everything below is measured on the live deployment, not projected.

```
VM          viracut-acquisition · 2 vCPU / 4 GiB (freestyle/ubuntu-sm) · idle 60 s
egress      208.72.218.131  AS36320 Freestyle Cloud, Inc.
toolchain   node v26.13.1 · yt-dlp 2026.11.23 · ffmpeg 6.1.1
systemd     viracut-acquisition.service active · viracut-ytdlp-update.timer enabled (next run within 7 days)
edge        https://viracut-acq.style.dev/healthz -> ok, provider=ytdlp, maxBytes=524288000

idle        paused, runSeconds frozen at 116 over 95 s of zero traffic
wake        one public GET -> 200 ok in 1871 ms, state running, service process intact

acceptance  6/6 (verify.mjs, from outside the VM)
  /healthz, /identity, 401 without token, 400 on a loopback URL,
  51 040 074 B archive.org  -> 48.7 MiB in 5909 ms (8.2 MB/s) 1280x720 h264 76.8 s sha256:b6e5e4d0…
  161 192 090 B YouTube     -> 153.7 MiB in 17279 ms (8.9 MB/s) 1280x720 h264 634.6 s fmt 298+140
```

Two operational facts worth knowing:

- **The Free plan sets `autoDeleteSeconds` to 2592000 (30 days) by itself.** Read from the live VM:
  `autoDeleteSeconds 2592000`, `autoDeleteFromPlan true`, and **`ttlSeconds` is `never`**. The SDK
defines `autoDeleteSeconds` as "delete the VM once it has gone this long **without running**; every
start resets the clock, and a running VM is never deleted for this" — and `ttlSeconds` is the fixed
lifetime field. So this is an **inactivity window, not a 30-day lifespan**: any acquisition (or even
one `/healthz` GET) restarts the 30-day clock, and `totalRunSeconds` keeps counting across resumes
(300 s after two pauses) because pause is not stop.

  **Recovery.** Two legitimate, ₹0 options:
  1. **Keep it warm cheaply** — one request a month resets the clock. A monthly scheduler (GitHub
     Actions `schedule`, any uptime pinger) doing `curl -fsS https://viracut-acq.style.dev/healthz`
     costs ~1 s of VM time per month out of ~100 awake hours, and keeps the 30-day window open
     without breaking the on-demand model.
  2. **Recreate it automatically** — a monthly `node deploy/freestyle/deploy.mjs` wrapped in
     `if ! curl -fsS .../healthz; then deploy; fi`. To keep Render's config valid, pass a **fixed**
     `ACQUISITION_SERVICE_TOKEN` (the script uses the value from the environment when set), so a
     recreated VM accepts the token Render already holds. Without that, a redeploy mints a new token
     and Render must be updated by hand.

  Either way the disk holds nothing that matters; `/healthz` failing is the signal.
- **`cpuTimeSeconds` reads `null` and `totalRunSeconds` updates coarsely**, and there is no usage
  endpoint, so remaining monthly transfer cannot be read back. Track your own byte totals against the
  50 GB documented cap.
- **The API key is the one-time `token` from `freestyle tokens create`**, not the key id in the
  dashboard's token list. A key id authenticates as `401 INVALID_API_KEY`.

### Automatic recovery (`ensure.mjs`)

`deploy/freestyle/ensure.mjs` is the upkeep path, and the reason no laptop is involved:

```
healthy             -> one health check (which also resets the 30-day clock), exit 0
paused / cold       -> starts the VM once, re-checks, exit 0
VM, still broken    -> exit 2 with the ssh/journalctl commands; it never deletes
VM deleted by plan  -> runs deploy.mjs with the SAME bearer token, then re-checks
no token in env     -> exit 2 without touching anything
```

`.github/workflows/acquisition-recovery.yml` runs it monthly (and on demand). Add two repository
secrets first, or the job refuses at the guard rather than minting a token Render doesn't have:

| Secret | Value |
| --- | --- |
| `FREESTYLE_API_KEY` | your Freestyle account key |
| `ACQUISITION_SERVICE_TOKEN` | **the same token Render holds** — `cat deploy/freestyle/.token` |

Run it by hand any time: `node deploy/freestyle/ensure.mjs` with those two in the environment.

### Complete rollback

1. Render → delete `ACQUISITION_PROVIDER` (and optionally `ACQUISITION_REMOTE_URL`/`_TOKEN`) → redeploy.
   The app returns to its local yt-dlp legs; no data migration, no state.
2. Optional, to stop the last of the compute: `npx --prefix deploy/freestyle freestyle vm delete viracut-acquisition`
   (the `*.style.dev` TLS rule is deleted with it).
3. Disable the recovery workflow (Actions → Acquisition worker recovery → Disable workflow), so it does
   not recreate the VM you just deleted.
4. Rotate the bearer token if it was ever exposed: create a new one, update `/etc/viracut-acquisition.env`
   and Render together.
