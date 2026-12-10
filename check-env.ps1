# Verifies the OpenRouter key in .env works, without ever printing it.
# Usage: powershell -File .\check-env.ps1
$ErrorActionPreference = 'Stop'
$envFile = Join-Path $PSScriptRoot '.env'
if (-not (Test-Path $envFile)) { throw ".env not found. Copy .env.example to .env first." }

$cfg = @{}
Get-Content $envFile | ForEach-Object {
  if ($_ -match '^\s*([^#=\s]+)\s*=\s*(.*?)\s*$') { $cfg[$Matches[1]] = $Matches[2].Trim('"', "'") }
}
if (-not $cfg['OPENROUTER_API_KEY']) { throw "OPENROUTER_API_KEY is missing in .env" }
$base = if ($cfg['OPENROUTER_BASE_URL']) { $cfg['OPENROUTER_BASE_URL'] } else { 'https://openrouter.ai/api/v1' }

try {
  $r = Invoke-RestMethod -Uri "$base/key" -Headers @{ Authorization = "Bearer $($cfg['OPENROUTER_API_KEY'])" }
  Write-Host "OK: key is valid."
  $r.data | Select-Object label, usage, limit, is_free_tier | Format-List
} catch {
  Write-Host "FAILED: $($_.Exception.Response.StatusCode) - key invalid or network problem."
  exit 1
}
