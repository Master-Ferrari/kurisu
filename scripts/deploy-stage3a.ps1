param(
    [string]$HostAlias = "minebot"
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$remoteStage = "/tmp/kurisu-stage3a"
$localArchive = Join-Path $env:TEMP ("kurisu-stage3a-" + [Guid]::NewGuid().ToString("N") + ".tar.gz")
$remoteArchive = "/tmp/kurisu-stage3a.tar.gz"

Push-Location $RepoRoot
try {
    & tar.exe -czf $localArchive services/amadeus-chat-api services/kurisu-relay/relay.mjs services/kurisu-relay/device-sessions.mjs services/kurisu-relay/enrollment.mjs plugins/amadeus-bridge/core.mjs plugins/amadeus-bridge/index.mjs plugins/amadeus-bridge/openclaw.plugin.json scripts/apply-stage3a-remote.py scripts/patch-openclaw-ram.py
    if ($LASTEXITCODE -ne 0) { throw "tar.exe failed ($LASTEXITCODE)" }
    & scp.exe -q -o BatchMode=yes $localArchive "${HostAlias}:${remoteArchive}"
    if ($LASTEXITCODE -ne 0) { throw "scp.exe failed ($LASTEXITCODE)" }
    & ssh.exe -o BatchMode=yes $HostAlias "rm -rf $remoteStage && mkdir -p $remoteStage && tar -xzf $remoteArchive -C $remoteStage && rm -f $remoteArchive && sudo python3 $remoteStage/scripts/apply-stage3a-remote.py $remoteStage && rm -rf $remoteStage"
    if ($LASTEXITCODE -ne 0) { throw "Stage 3A deploy failed ($LASTEXITCODE)" }
} finally {
    Remove-Item -Force -ErrorAction SilentlyContinue $localArchive
    Pop-Location
}
Write-Host "Stage 3A deploy completed cleanly."
