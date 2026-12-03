param(
    [string]$HostAlias = "minebot",
    [string]$Rollback = ""
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot

if ($Rollback -ne "") {
    Write-Host "Rolling back on $HostAlias from $Rollback..."
    $py = Get-Content -Raw -Encoding UTF8 (Join-Path $RepoRoot "scripts\apply-stage1-remote.py")
    $py | ssh -o BatchMode=yes $HostAlias "tr -d '\r' > /tmp/apply-stage1-remote.py && sudo python3 /tmp/apply-stage1-remote.py --rollback '$Rollback' && rm -f /tmp/apply-stage1-remote.py"
    exit $LASTEXITCODE
}

Write-Host "Packaging config/ and scripts/apply-stage1-remote.py for $HostAlias..."
$tarExe = "tar.exe"
$remoteStage = "/tmp/kurisu-stage1"
$localArchive = Join-Path $env:TEMP ("kurisu-stage1-" + [Guid]::NewGuid().ToString("N") + ".tar.gz")
$remoteArchive = "/tmp/kurisu-stage1.tar.gz"

Push-Location $RepoRoot
try {
    & $tarExe -czf $localArchive config plugins/amadeus-bridge scripts/apply-stage1-remote.py scripts/omit-agent-timezone.py
    if ($LASTEXITCODE -ne 0) {
        throw "tar.exe failed with exit code $LASTEXITCODE"
    }
    & scp.exe -q -o BatchMode=yes $localArchive "${HostAlias}:${remoteArchive}"
    if ($LASTEXITCODE -ne 0) {
        throw "scp.exe failed with exit code $LASTEXITCODE"
    }
    & ssh.exe -o BatchMode=yes $HostAlias "rm -rf $remoteStage && mkdir -p $remoteStage && tar -xzf $remoteArchive -C $remoteStage && rm -f $remoteArchive && sudo python3 $remoteStage/scripts/apply-stage1-remote.py --apply $remoteStage && rm -rf $remoteStage"
    if ($LASTEXITCODE -ne 0) {
        throw "Remote Stage 1 deploy failed with exit code $LASTEXITCODE"
    }
} finally {
    Remove-Item -Force -ErrorAction SilentlyContinue $localArchive
    Pop-Location
}
Write-Host "Stage 1 deploy completed cleanly."
