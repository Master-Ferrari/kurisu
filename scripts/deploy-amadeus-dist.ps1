param(
    [string]$RunId = "",
    [string]$HostAlias = "minebot"
)

$ErrorActionPreference = "Stop"
$env:PATH = "$env:LOCALAPPDATA\Programs\Git\cmd;$env:LOCALAPPDATA\Programs\gh\bin;$env:PATH"
$tmp = Join-Path $env:TEMP ("amadeus-dist-" + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $tmp | Out-Null

try {
    if ($RunId -eq "") {
        $RunId = (gh run list --workflow build-amadeus.yml --status success --limit 1 --json databaseId --jq ".[0].databaseId").Trim()
        if (-not $RunId) { throw "No successful build-amadeus.yml run found yet." }
    }
    Write-Host "Downloading Amadeus v2 artifacts from GitHub Actions run $RunId..."
    gh run download $RunId --dir $tmp
    $win = Join-Path $tmp "amadeus-windows-amd64\KurisuConnect.exe"
    $macArm = Join-Path $tmp "amadeus-macos-arm64\Amadeus-macOS-arm64.zip"
    $macX64 = Join-Path $tmp "amadeus-macos-x86_64\Amadeus-macOS-x86_64.zip"
    foreach ($f in @($win, $macArm, $macX64)) {
        if (-not (Test-Path $f)) { throw "Missing expected artifact: $f" }
    }

    Write-Host "Uploading new builds to ${HostAlias}:/opt/kurisu-connect/dist/ (backing up previous dist)..."
    & scp.exe -o BatchMode=yes $win $macArm $macX64 "${HostAlias}:/tmp/"
    & ssh.exe -o BatchMode=yes $HostAlias "sudo mkdir -p /opt/kurisu-connect/dist.bak && sudo cp -a /opt/kurisu-connect/dist/. /opt/kurisu-connect/dist.bak/ && sudo mv /tmp/KurisuConnect.exe /tmp/Amadeus-macOS-arm64.zip /tmp/Amadeus-macOS-x86_64.zip /opt/kurisu-connect/dist/ && sudo chown root:root /opt/kurisu-connect/dist/* && sudo chmod 644 /opt/kurisu-connect/dist/* && sudo ls -lh /opt/kurisu-connect/dist/"
    if ($LASTEXITCODE -ne 0) { throw "Remote install failed" }
    Write-Host "Amadeus v2 binaries deployed to /opt/kurisu-connect/dist/!"
} finally {
    Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $tmp
}
