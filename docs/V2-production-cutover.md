# Clipvoro V2 cutover and rollback

Operator runbook for the existing viracut Render web service. Review the immutable PR head named by all six successful checks. Hold until the final SHA passes independent delta review and the owner approves the exact production commit. No production command was run to prepare this plan.

## Before the window

- Record the current live Render deploy ID, commit, linked branch, deploy artifact availability, auto-deploy setting, service-specific environment and linked environment group revisions in the private operations record. Confirm the service ID in Settings. A Git SHA alone is insufficient for immediate artifact rollback.
- Keep the existing service, domain, region, free Docker plan, database, signing keys, OAuth and acquisition worker. Use PORT=7860, LOW_MEMORY=1, /healthz, VIRACUT_LIVE_MODE=off, CREDIT_ENFORCEMENT=1 and CLIPVORO_TRANSACTIONAL_WALLETS=1. Leave CLIPVORO_WALLET_READ_ONLY unset or 0. Set CLIPVORO_PURCHASES_ENABLED=0. Preserve existing gateway credentials for settlement of previously accepted orders. Require durable account storage using the final reviewed configuration. Keep experimental direct-link, media-reference and direct-download flags off. Preserve the existing HTTPS OAuth callback. Stage configuration using Save only to avoid an early deploy.
- Confirm DATABASE_URL points to the existing production database and verified TLS is required. Keep all secrets in their existing secret stores. Disable auto-deploy for the window. Verify the rollback artifact is selectable and that a free backup/restore path is available. Avoid introducing an extra worker, paid disk, or parallel paid instance. Check remaining build minutes, instance hours, PostgreSQL compute/storage, ASR and worker transfer before the single smoke export.
- Rehearse both directions on an isolated database using the exact old and new applications. Verify existing account IDs, password and OAuth login, roles, session revocation, wallet bindings, balances, recovery nonces and payment/transaction deduplication. Include accounts created and credits spent by V2 before reverting to the old application. An old application that cannot read these writes blocks release. Require an additive, restart-safe migration and an explicit reconciliation step if legacy local and database state diverge.
- Use an existing, tested maintenance gate to fence registration, wallet mutations, webhook settlement and new jobs across every writer. Drain active exports, reservations and pending database mirror writes. Keep existing reads available where safe. If no reliable fence exists, use a planned maintenance window. Avoid suspending or replacing the old ephemeral instance until all local-only state is accounted for.
- Capture a consistent database backup after draining. With standard PostgreSQL client tools and an existing private PGSERVICE/pgpass profile configured for verify-full, run the following from trusted storage outside the repository. Restrict backup directory ACLs to the operator. Confirm a restore in isolation before opening writes. Never point a rehearsal or restore at production.

~~~powershell
pg_dump --dbname=service=clipvoro-prod-read --format=custom --file="$env:PRIVATE_BACKUP_DIR/clipvoro-pre-v2.dump"
if ($LASTEXITCODE) { throw 'Database backup failed' }
pg_restore --list "$env:PRIVATE_BACKUP_DIR/clipvoro-pre-v2.dump" | Out-Null
if ($LASTEXITCODE) { throw 'Backup archive unreadable' }
~~~

Record account and wallet counts, aggregate balances, duplicate identities, orphaned funded wallets and deduplication counts. Compare stable IDs and per-wallet balances privately. A matching aggregate alone can hide misassigned credits. Stop for an unexplained mismatch, pending local sync marker, unavailable backup, or incompatible rollback reader.

## Approved cutover commands (PowerShell)

Set APPROVED_RELEASE_SHA to the exact reviewed production commit on the linked repository, RENDER_SERVICE_ID to the existing service, and PREVIOUS_DEPLOY_ID to the verified live deploy. Use an existing authorized Render token from the environment, or use Manual Deploy → Deploy a specific commit in the dashboard. Never print request headers.

~~~powershell
$ErrorActionPreference = 'Stop'
if ($env:APPROVED_RELEASE_SHA -notmatch '^[a-f0-9]{40}$' -or $env:RENDER_SERVICE_ID -notmatch '^srv-[a-z0-9]+$' -or $env:PREVIOUS_DEPLOY_ID -notmatch '^dep-[a-z0-9]+$' -or !$env:RENDER_API_KEY) { throw 'Missing or invalid release inputs' }
$api = "https://api.render.com/v1/services/$env:RENDER_SERVICE_ID"
$headers = @{ Authorization = "Bearer $env:RENDER_API_KEY" }
$previous = Invoke-RestMethod "$api/deploys/$env:PREVIOUS_DEPLOY_ID" -Headers $headers
if ($previous.status -ne 'live') { throw 'Rollback target is not the live deploy' }
$deployment = Invoke-RestMethod "$api/deploys" -Method Post -Headers $headers -ContentType 'application/json' -Body (@{commitId=$env:APPROVED_RELEASE_SHA} | ConvertTo-Json)
if (!$deployment.id) { throw 'Check Render Events before any retry' }
~~~

Poll the returned deploy ID. The old instance can still answer a health probe during rollout.

~~~powershell
function Wait-ClipvoroDeploy($id) {
  $deadline = (Get-Date).AddMinutes(20)
  do {
    $d = Invoke-RestMethod "$api/deploys/$id" -Headers $headers
    if ($d.status -eq 'live') { return $d }
    if ($d.status -match 'failed|canceled|deactivated') { throw "Deploy ended in $($d.status)" }
    Start-Sleep -Seconds 10
  } while ((Get-Date) -lt $deadline)
  throw 'Timed out. Inspect Render Events before retrying.'
}
$live = Wait-ClipvoroDeploy $deployment.id
if ($live.commit.id -ne $env:APPROVED_RELEASE_SHA) { throw 'Unexpected live commit' }
$site = 'https://viracut.dpdns.org'
if ((Invoke-WebRequest "$site/healthz").StatusCode -ne 200) { throw 'Health check failed' }
$config = Invoke-RestMethod "$site/api/billing/config"
if ($config.paymentsEnabled -ne $false -or $config.enforced -ne $true) { throw 'Billing posture mismatch' }
~~~

## Smoke and reopen

- Keep general writes fenced while admitting the designated smoke account. Confirm an existing login still opens its original wallet. Create one designated free account, verify exactly three credits, and sign in again to confirm the balance stays three. Verify purchase creation is refused without contacting a gateway.
- Use one authorized short source. Verify VOD/podcast preview, captions, asynchronous progress and authenticated HD download. Fully decode the downloaded file with ffmpeg -v error -xerror -i clip.mp4 -f null -. A successful HD export should leave two credits. An ordinary failed export must preserve two. Verify another signed-in account cannot download the private clip.
- Check Render Events and service logs for restarts, memory pressure, database errors, queue growth and repeated jobs. Confirm live is off, quota usage is within the existing allowance and all balance changes reconcile to the smoke activity. Reopen writes once. Record IDs, timings and counts without credentials.

## Immediate rollback

Trigger for a funded wallet mismatch, account ownership error, unintended payments, persistent registration failure, restart loop or failed export settlement. Fence writes and pause intake first. Preserve current database state and note any in-flight settlements. If the new build never became live and the old deploy is healthy, cancel the in-progress deploy through Render Events and verify the old service. Otherwise roll back to the recorded artifact. Confirm dashboard environment groups and secret versions are compatible with the old binary. Keep auto-deploy off.

~~~powershell
$revert = Invoke-RestMethod "$api/rollback" -Method Post -Headers $headers -ContentType 'application/json' -Body (@{deployId=$env:PREVIOUS_DEPLOY_ID} | ConvertTo-Json)
if (!$revert.id) { throw 'Inspect the rollback deploy in Render Events' }
$restored = Wait-ClipvoroDeploy $revert.id
if ($restored.commit.id -ne $previous.commit.id) { throw 'Rollback SHA mismatch' }
if ((Invoke-WebRequest "$site/healthz").StatusCode -ne 200) { throw 'Rollback health failed' }
~~~

If the artifact has expired, deploy the recorded previous commit using the pinned-commit command with its verified compatible environment. This requires a rebuild. Keep writes fenced until account login, post-cutover wallet balances, revocations and idempotency reconcile on the restored code. If reconciliation fails, keep maintenance active for targeted repair. Restoring the pre-cutover database would discard legitimate subsequent writes. Re-enable auto-deploy only after its tracked branch is safe.

[Render deploy API](https://api-docs.render.com/reference/create-deploy) · [Rollback API](https://api-docs.render.com/reference/rollback-deploy) · [Rollback configuration and retention](https://render.com/docs/rollbacks) · [Free service constraints](https://render.com/docs/free)
