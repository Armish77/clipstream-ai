# Bounded live development checkpoint

Production baseline and local rollback branch point to cea74b3. The staging
engine accepts an explicit liveBounds dependency with seconds, kbps, diskBytes
and a synchronous reserve callback. Production callers do not supply it.

Use 1800 seconds, 1500 kbps and a storage cap with headroom for the 20-minute
buffer. The yt-dlp format filter checks advertised bitrate. It is not a
network-level throughput cap. Disk checks count recording segments every five
seconds. They are not filesystem quotas. The budget ledger must have one writer
and persistent storage. Reconcile its period and allowance against provider usage
before initializing a replacement ledger.

A 30-minute session at 1.5 Mbps receives about 338 MB before overhead. A 20-minute
buffer holds about 225 MB. Sharing a 2 vCPU and 4 GiB VM gives 50 awake hours per
month at the supplied limits. Reserving 5 GB for VOD and delivery leaves an
estimated 29 live hours before overhead or about 23 after a 25% transfer margin.
Provider measurements take precedence.

Do not enable remotely yet. The Freestyle authenticated control and clip
transport, network-level egress restrictions, provider quota reconciliation,
global render queue, cancellation cleanup and dashboard remain unimplemented.
Validate with a permitted controlled stream and measure process tree RAM,
network and filesystem usage before enabling. No production changes made.

## Transport and staging configuration

The authenticated worker/control-plane adapter exists and is disabled unless
VIRACUT_LIVE_MODE is set. Worker mode requires VIRACUT_LIVE_TOKEN (32+ chars),
VIRACUT_LIVE_NETWORK_ISOLATED=1, VIRACUT_LIVE_NETWORK_INTERFACE, a reconciled
data/live-usage.json, VIRACUT_LIVE_BILLING_PERIOD, VIRACUT_LIVE_BUDGET_SECONDS
and VIRACUT_LIVE_BUDGET_BYTES. Set VIRACUT_LIVE_MODE=control and
VIRACUT_LIVE_WORKER_URL to the fixed HTTPS worker origin on the staging control
plane with the same token. Keep token values in secret configuration. Worker
mode blocks normal app/static routes. The existing dashboard uses its polling
and clip routes, and remote downloads require account ownership.

The isolation flag is an explicit operator assertion, not a firewall. Before
setting it, enforce and test Linux outbound rules for loopback, private,
link-local, metadata and IPv6 ranges, including redirects and DNS resolution
changes. Worker admission rejects missing or invalid provider-period ledger
state. A staging operator must reconcile actual provider usage and outstanding
VOD reservations before seeding or rotating it. Linux interface counters cap
observed session bytes. The ledger debits estimated session time and transfer,
and charges downloads by file byte length before serving them. Automatic
provider API reconciliation is still absent.

Use a separate test instance with process-group termination on service stop.
Do not change the existing acquisition worker, production Render service, or
DNS. Roll back staging by clearing VIRACUT_LIVE_MODE and stopping the staging
worker; main remains cea74b3.

Local evidence: authenticated controlled NASA replay with real offline Whisper,
three stream-copy segments (3,006,308 bytes), 2,790,861 HTTP source bytes and a
19,040,924-byte, 20-second H.264 1080x1920 clip downloaded and fully decoded.
Start-to-ready was 9.78 seconds on Windows. Source resolution and framing were
fixture-injected; no cloud resource result, rollover, or automatic highlight
result is claimed. Render forwarding and fail-safe credits passed mocked
loopback tests. Remote live renders return HTTP 202 on both hops. Job status and cancellation
are owner-scoped. Render holds a credit until the worker confirms a ready clip.
Cancellation reaches the worker and aborts supported FFmpeg and Python calls.
Jobs and credit holds are process-local. Restart recovery, range playback,
automatic provider reconciliation and cloud resource enforcement still require
validation before rollout.

The async controlled replay produced the same 20-second HD clip in 7.37 seconds.
This was a local Windows test with offline Whisper. Transport tests verify
owner-only cancellation, pending-job polling and release of failed-render
credit holds. Peak cloud CPU/RAM, network isolation and rollover were not tested.
Staging provisioning requires an available Freestyle account credential and a
verified remaining account allowance and staging budget enforcement mechanism.

## Addendum — 2026-11-28 (development taken over from Codex at fa4b16f)

Locally verified this session (`tests/live-bounds.test.mjs`, 8 tests, run
against a controlled fixture dripped over HTTP — no external stream):

- Quota ledger: reservations accumulate and persist; over-capacity,
  period-mismatch (reconciliation required), missing-ledger and invalid
  reservations are all refused.
- Disk cap: a bounded session stops with "Rolling buffer disk limit
  reached." and its segment directory is removed.
- Transfer cap: a bounded session stops with "Recorded media byte limit
  reached." when the interface counters pass kbps x seconds x 1.25.
- **Buffer rollover is now proven**: with a shortened buffer, segments older
  than the buffer are deleted while the session keeps recording, and stop
  removes the segment directory. To make that proof affordable in the cloud,
  worker mode accepts `VIRACUT_LIVE_BUFFER_MIN` (1-120, default 20) so a
  staging run can use a 1-minute buffer inside a small transfer budget.
  Production defaults are unchanged; the unbounded path is untouched.

Staging tooling added under `deploy/freestyle-live/` (syntax-checked and
reviewed; not yet executed against the account):

- `inspect.mjs` — read-only account audit / orphan inspection. Classifies
  `viracut-acquisition` as production (preserve), `viracut-live*` as
  staging, everything else as an orphan candidate that is reported, never
  deleted.
- `reconcile.mjs` — provider quota reconciliation gate and ledger seeding.
  Freestyle exposes no transfer counter (and `cpuTimeSeconds` may read
  null), so bytes reconcile against the ledger only; awake time reconciles
  against the VM's `totalRunSeconds`.
- `isolate.sh` — nftables egress isolation (private/link-local/CGNAT/
  metadata ranges dropped, remaining IPv6 egress dropped, DNS + public
  IPv4 allowed) with a probe-based `check`. This is the enforcement behind
  the `VIRACUT_LIVE_NETWORK_ISOLATED=1` assertion; if the kernel refuses
  the rules it exits non-zero and the flag must not be set.
- `rate-limit.sh` — the rate-and-time fallback for transfer enforcement
  (the combined byte-quota kernel rule was rejected during earlier
  staging): tc/tbf rate cap, with the byte ceiling enforced by the app's
  deadline + interface-counter stop. Ingress via ifb is attempted and its
  result reported, not assumed.
- `measure.sh` — CPU/RAM/disk/interface sampler producing the resource
  evidence rollout requires.
- `deploy-live.mjs` + `bootstrap-live.sh` — isolation-gated provisioning
  of the staging VM (`viracut-live`, ubuntu-sm, 60 s idle) with a systemd
  unit using `KillMode=control-group`, so a service stop terminates the
  whole process group (node, ffmpeg, python).

Still outstanding, all blocked on the same single input — a Freestyle
account credential (the token value, not the key id) supplied through the
secure credential flow: the orphan inspection against the live account,
the on-VM isolation and rate-cap verification, cloud CPU/RAM/disk
measurements, and the cloud rollover run. Budget for that run: at most 2
awake VM hours and 1 GB transfer in total, including earlier tests; the
planned validation session is ~3 minutes and ~35 MB. No production
changes; main remains cea74b3.

## Addendum 2 — 2026-11-28 evening: cloud staging run completed

The credential arrived and the cloud run was executed against the live
Freestyle account within the original cumulative budget (2 awake hours,
1 GB transfer, including Codex's earlier tests). The staging VM
(`viracut-live`, ubuntu-sm 2 vCPU / 4 GiB, idle 60 s) was provisioned,
validated and deleted in the same run. The production acquisition VM was
not touched and remains paused.

Verified on the cloud worker:

- Orphan inspection: before provisioning, the account held exactly one
  VM — the production `viracut-acquisition` (paused). Codex's first
  staging VM is gone; no orphans existed.
- Worker boot gates: the worker started under systemd only with the
  isolation flag set, a reconciled ledger (`requireExisting`) and a
  bearer token; unauthenticated and unknown routes are refused.
- Network isolation: the nftables ruleset was ACCEPTED by this kernel
  (6.1.102). Probes: cloud metadata 169.254.169.254 blocked, private
  192.168.1.1 and 10.0.0.1 blocked, DNS and public HTTPS pass.
  `VIRACUT_LIVE_NETWORK_ISOLATED=1` is therefore backed by enforcement,
  not assertion, on this image.
- Kernel rate cap: tc/tbf is REFUSED by this kernel ("Specified qdisc
  kind is unknown"), the same class of refusal Codex hit with the
  combined byte-quota rule. Transfer enforcement is therefore the
  rate-and-time fallback as designed: the yt-dlp format ceiling
  (`tbr <= kbps`), the session deadline, and the interface-counter byte
  ceiling (`kbps x 125 x seconds x 1.25`, rx+tx combined) enforced by
  the app's 5-second poll, all accounted up front in the ledger.
- Quota reconciliation: three session starts each reserved exactly
  600 s and 18,750,000 bytes (300 s session + 300 s allowance at
  400 kbps) in `data/live-usage.json`; reservations are never refunded,
  including for failed starts. Freestyle exposes no transfer counter,
  so provider-side reconciliation is awake time only: this VM's
  `totalRunSeconds` at deletion was 715 s. Its eth0 counters read
  rx 289,758,732 + tx 3,413,075 bytes (~293 MB, almost entirely
  provisioning downloads). Codex's deleted first VM recorded no
  provider-visible totals; even a generous allowance for it keeps the
  cumulative staging spend far inside 2 hours / 1 GB.
- Cancellation and process cleanup: `systemctl stop` on the worker
  (KillMode=control-group) left the service inactive with zero orphan
  node/ffmpeg processes, and failed session starts left no segment
  directories behind. Render-job cancellation and bounded stop cleanup
  remain as proven locally (transport tests + live-bounds tests).
- Resources: guest 2 vCPU / 4 GiB (3,915 MB total, ~3.5 GB available
  with the worker up), 16 GB disk with 9.6 GB free after provisioning.

Not verified — source-platform refusal, reported not worked around:
a real cloud recording session could not be started. YouTube live
extraction from the Freestyle egress did not complete within 150 s
(the worker's bounded resolve cap is 90 s), and Twitch extraction was
refused immediately. This is the documented datacenter-egress source
restriction, not an app defect: every pre-recording gate (auth,
isolation, validation, reservation) fired correctly, and the failure
surfaced as the bounded mode's sanitised source error. Cloud HD clip
render therefore remains unproven; the authenticated 1080x1920 HD
clip stands as proven locally by Codex. No access-avoidance mechanism
was added or attempted.

Fixes shipped from this run (same commit): bootstrap-live.sh now
points the systemd unit at the node that exists on the guest
(/usr/local/bin on this image; /usr/bin/node failed 203/EXEC), and
deploy-live.mjs validates the ledger's seconds/bytes fields at
provision time, mirroring createLiveBudget, instead of letting a
malformed seed fail every session start on the worker.

## Controlled cloud HLS result

On the refreshed staging allowance, the first bounded FFmpeg setup timed out.
The second succeeded. A local HLS replay inside the isolated Freestyle VM
recorded and rolled over a one-minute buffer, deleting seg-00000.ts while six
segments remained. No highlight was emitted during the fixture. The render
worker received no usable ASR output, but returned a captionless clip. The
bounded path now rejects missing caption cues before encoding or credit
commit. Captioned cloud export and full decode therefore remain unverified.
Across the two attempts, eth0 counters totalled 198,635,615 bytes. The final
VM reported 9.64 GB free disk. No reliable provider CPU/awake readings or peak
RSS were captured. Both staging instances were deleted; production untouched.
