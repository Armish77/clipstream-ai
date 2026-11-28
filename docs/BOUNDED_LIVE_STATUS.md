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
