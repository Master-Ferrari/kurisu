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

# Stream tar archive over SSH (no scp dependency, clean overwrite)
Push-Location $RepoRoot
try {
    & $tarExe -cf - config scripts/apply-stage1-remote.py | ssh -o BatchMode=yes $HostAlias "rm -rf $remoteStage && mkdir -p $remoteStage && tar -xf - -C $remoteStage && sudo python3 $remoteStage/scripts/apply-stage1-remote.py --apply $remoteStage && rm -rf $remoteStage"
    if ($LASTEXITCODE -ne 0) {
        throw "Remote Stage 1 deploy failed with exit code $LASTEXITCODE"
    }
} finally {
    Pop-Location
}
Write-Host "Stage 1 deploy completed cleanly."
