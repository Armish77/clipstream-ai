# ViraCut remote HD rendering (Freestyle worker)

Production HD exports can run on the owner's Freestyle Free VM — the same
`viracut-acquisition` VM that already hosts the acquisition worker — instead
of on Render's 512 MB instance. The app stays the brain; the worker is pure
muscle.

## How it works

- `server/render-remote.js` (app side) takes the exact ffmpeg argument array
  the export handler assembled, rewrites local paths to job-local names,
  uploads the inputs (source, filler, logo, sticker, caption `.ass`), and
  downloads the finished MP4 back to the normal output path. Reaction, music,
  Drive upload and the credit hold/commit are unchanged.
- `scripts/render-service.mjs` (worker) executes that array with the fixed
  ffmpeg binary, cwd = the job directory, no shell. It validates that every
  `-i` names an uploaded file and that the only absolute path anywhere is
  its own fonts directory.
- Routing: `https://viracut-render.style.dev` → VM port 8081
  (`viracut-render.service`). The acquisition service (port 8080) is
  untouched.

## Quota ledger (persistent)

`/var/lib/viracut-render/ledger.json` (mode 0600, atomic writes, monthly
period with rollover archive). A job is refused (HTTP 429) when its
worst-case reservation would exceed any monthly cap:

| Budget | Cap | Settled as |
| --- | --- | --- |
| CPU | 20 vCPU-hours (72,000 s) | wall time × VM vCPUs (conservative) |
| Memory | 40 GiB-hours (144,000 GiB·s) | sampled peak RSS × wall time |
| Transfer | 5 GB | uploaded bytes + output bytes |
| Concurrency | 1 render | second job → 429 |
| Per job | ≤ 10 awake minutes, ≤ 500 MB | hard kill / create-time refusal |

The 5 GB render transfer cap sits inside the plan's 25 GB: ~3.6 GB already
used, 10 GB reserved for acquisition, 5 GB safety margin.

## Activation (Render env, then redeploy)

```
RENDER_REMOTE_URL=https://viracut-render.style.dev
RENDER_REMOTE_TOKEN=<the value in the VM's /etc/viracut-render.env>
RENDER_PROVIDER=remote
```

Unset any one of them and exports render locally on Render exactly as
before — that is also the rollback. The worker can be stopped independently
with `systemctl stop viracut-render` on the VM; acquisition keeps running.

## Deploy / update the worker

Copy `scripts/render-service.mjs` to `/opt/viracut-render/scripts/` on the
VM, write `/opt/viracut-render/package.json` as `{"type":"module"}`, ensure
`/etc/viracut-render.env` exists (0600), then run `bootstrap.sh` on the VM.
First boot initialises the ledger; later runs never reset it.

## Verification (2026-11-28)

End-to-end against the production worker: the app (main + this change)
processed the authorised 51 MB NASA source, exported a 30 s clip remotely —
13,494,501 bytes, 1080×1920 H.264/AAC, full decode passed, burned karaoke
captions and the free-tier watermark visible in sampled frames, owner-only
polling (wrong token → 404), one credit debited with enforcement on, and
the VM ledger settled the job (56 awake s, 112 CPU s, 37 GiB·s, 64.5 MB
transfer). Live clipping stayed disabled throughout.
