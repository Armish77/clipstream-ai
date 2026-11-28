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
