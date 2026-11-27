# ai-inspector launcher for Windows PowerShell.
#   .\inspector.ps1 start --on --open
#   .\inspector.ps1 off
# If scripts are blocked, run:  powershell -ExecutionPolicy Bypass -File .\inspector.ps1 start
# or use inspector.cmd, which needs no execution policy.

$ErrorActionPreference = 'Stop'

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Host 'Node.js 20 or newer is required and was not found on PATH. Install it from https://nodejs.org and try again.' -ForegroundColor Red
    exit 1
}

$major = [int](& node -p "process.versions.node.split('.')[0]")
if ($major -lt 20) {
    Write-Host "Node.js 20 or newer is required; found $(& node -v)." -ForegroundColor Red
    exit 1
}

& node (Join-Path $PSScriptRoot 'bin/inspector.mjs') @args
exit $LASTEXITCODE
