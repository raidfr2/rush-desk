param([switch]$NoStart)
# Installs the staged RushDesk.exe after Rush Desk has been quit, then optionally starts it.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$new = Join-Path $PSScriptRoot 'RushDesk.exe'
$target = Join-Path $root 'RushDesk.exe'

if (-not (Test-Path -LiteralPath $new)) { throw "The staged build is missing: $new" }
$running = Get-Process -Name RushDesk -ErrorAction SilentlyContinue
if ($running) {
  Write-Host 'Rush Desk is still running.' -ForegroundColor Yellow
  Write-Host 'Quit it from Account > Quit Rush Desk, then run this again.' -ForegroundColor Yellow
  exit 1
}

Copy-Item -LiteralPath $new -Destination $target -Force
Remove-Item -LiteralPath $new -Force
Write-Host 'Updated RushDesk.exe.' -ForegroundColor Green
if (-not $NoStart) { Start-Process -FilePath $target }
