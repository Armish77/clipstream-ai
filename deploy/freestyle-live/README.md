# Bounded live worker — Freestyle staging validation

Staging-only tooling for the bounded live worker (`VIRACUT_LIVE_MODE=worker`).
Production stays on Render, `main` is untouched, and the production
acquisition worker (`viracut-acquisition`, `deploy/freestyle/`) is a
different VM that nothing here modifies.

## Budget discipline (hard)

- **₹0 recurring.** Free plan only, no card, `freestyle/ubuntu-sm`
  (2 vCPU / 4 GiB), 60 s idle timeout so the VM pauses between steps.
- **Total staging budget: 2 awake VM hours and 1 GB transfer, including the
  earlier interrupted tests.** Every step below is sized against that:
  a full validation session at the 1500 kbps cap with a 1-minute buffer
  runs ~3 minutes and moves ~35 MB. Check meters before and after with
  `inspect.mjs` (`totalRunSeconds` is the awake-time meter; there is no
  provider transfer counter, so session bytes come from the app ledger and
  the interface counters `measure.sh` samples).

## Tools

| Tool | What it does |
| --- | --- |
| `inspect.mjs` | Read-only account audit: every VM, its state and meters, TLS rules. Classifies `viracut-acquisition` (production — preserve), `viracut-live*` (staging) and anything else as an **orphan candidate — reported, never deleted**. |
| `reconcile.mjs` | Quota reconciliation gate. Reads the worker VM's provider meters and the local ledger; verifies period and budgets; `--write-seed` writes a fresh ledger for a new period (refuses to overwrite a same-period ledger). The provider exposes **no transfer counter**, so the ledger stays the only byte record — reservations are never refunded. |
| `deploy-live.mjs` | Provisions the staging VM. Refuses to run without a reconciled ledger; applies isolation and **will not start the worker if isolation does not verify**; attempts the rate cap; writes the worker env (0600, token never printed); installs the systemd unit (`KillMode=control-group`, so a service stop kills node + ffmpeg + python together); routes `viracut-live.style.dev`. |
| `bootstrap-live.sh` | On-VM setup: node, ffmpeg, yt-dlp, `npm ci`, ASR python deps (best effort), the systemd unit. |
| `isolate.sh` | nftables egress isolation: loopback + established + DNS allowed; private / link-local / CGNAT / metadata (169.254.169.254) dropped; all remaining IPv6 egress dropped; public IPv4 allowed. `check` probes metadata + private (must fail) and DNS + public HTTPS (must pass). If the kernel refuses the rules it exits 3 — the `VIRACUT_LIVE_NETWORK_ISOLATED=1` assertion must not be made. |
| `rate-limit.sh` | The rate-and-time fallback for transfer enforcement: the combined byte-quota kernel rule was rejected in earlier staging, so the interface is rate-capped with tc/tbf and the byte ceiling is enforced by the app (deadline timer + interface-counter stop at kbps × seconds × 1.25 in `server/live.js`). Ingress via ifb is attempted and its result printed honestly. |
| `measure.sh` | Resource sampler: JSON lines with load, memory, app-disk use, interface rx/tx and the worker process tree's RSS — the CPU/RAM/disk evidence the rollout decision needs. |

## Sequence

```bash
npm i --prefix deploy/freestyle-live
export FREESTYLE_API_KEY=...   # token value from `freestyle tokens create`, never the key id

# 1. Orphan inspection first — know what exists before creating anything.
node deploy/freestyle-live/inspect.mjs

# 2. Reconcile + seed the quota ledger for the current provider period.
node deploy/freestyle-live/reconcile.mjs --vm viracut-live \
  --ledger deploy/freestyle-live/live-usage.json \
  --period <provider period> --budget-seconds 3600 --budget-bytes 1000000000 \
  --write-seed

# 3. Provision (isolation-gated).
node deploy/freestyle-live/deploy-live.mjs \
  --period <provider period> --budget-seconds 3600 --budget-bytes 1000000000

# 4. Validate with a PERMITTED controlled stream only (your own stream or a
#    replay you have rights to). Token from deploy/freestyle-live/.token-live.
TOKEN=$(cat deploy/freestyle-live/.token-live)
curl -X POST https://viracut-live.style.dev/api/live/start \
  -H "Authorization: Bearer $TOKEN" -H 'X-Live-Owner: staging' \
  -H 'Content-Type: application/json' \
  -d '{"url":"<controlled live URL>"}'
#    While it records, sample resources on the VM:
#      bash /root/bundle/measure.sh eth0 /opt/viracut-live /var/log/measure.jsonl 10 30
#    With the 1-minute staging buffer, segments older than a minute must
#    disappear from /opt/viracut-live/public/downloads/live-<id>/ while the
#    session keeps recording (rollover).
#    Then: clip, cancel a render, stop the session, and confirm the segment
#    directory is removed and no ffmpeg process survives.

# 5. Reconcile again and record the numbers in docs/BOUNDED_LIVE_STATUS.md.
node deploy/freestyle-live/reconcile.mjs --vm viracut-live \
  --ledger deploy/freestyle-live/live-usage.json \
  --period <provider period> --budget-seconds 3600 --budget-bytes 1000000000

# 6. End of staging: delete the VM (the TLS rule goes with it).
npx --prefix deploy/freestyle-live freestyle vm delete viracut-live
```

## Rollback

Staging only: delete the `viracut-live` VM. Nothing in production references
it — the control-plane env on Render is set by hand, separately, and only
after validation is recorded in `docs/BOUNDED_LIVE_STATUS.md`.

## Honest limits

- Freestyle exposes no transfer counter and `cpuTimeSeconds` may read null;
  byte accounting is the app ledger + interface counters, nothing else.
- Isolation and rate caps depend on kernel features the platform may refuse
  (a combined byte-quota rule was already rejected once). The scripts fail
  loudly in that case; an unverified control is reported as unverified.
- Server fonts are not copied to the staging VM (binary files); the OS
  DejaVu fallback covers caption rendering for validation purposes.
