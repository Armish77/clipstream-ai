param(
  [string]$File = "$env:USERPROFILE\Downloads\cookies.txt",
  [string]$TargetUrl = "https://viracut.dpdns.org/api/admin/cookies",
  [string]$Secret = $env:VIRACUT_SYNC_SECRET
)

if (-not (Test-Path $File)) {
  $fallback = Join-Path $PSScriptRoot "..\data\cookies.txt"
  if (Test-Path $fallback) { $File = $fallback }
  else {
    Write-Error "cookies.txt not found at $File or $fallback"
    exit 1
  }
}

if (-not $Secret) {
  $Secret = Read-Host "Enter your Render ADMIN_SYNC_SECRET (or RAZORPAY_KEY_SECRET)"
}

$raw = Get-Content -Path $File -Raw -Encoding UTF8
$body = @{ cookiesText = $raw } | ConvertTo-Json -Compress
$res = Invoke-RestMethod -Uri $TargetUrl -Method POST -Headers @{ "x-admin-secret" = $Secret } -ContentType "application/json" -Body $body
Write-Host "Synced cookies.txt ($($res.bytes) bytes) to $TargetUrl" -ForegroundColor Green
