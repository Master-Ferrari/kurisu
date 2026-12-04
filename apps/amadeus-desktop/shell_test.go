package main

import (
	"context"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestShellWithInheritedOutput(t *testing.T) {
	script := "sleep 10 & echo ready"
	if runtime.GOOS == "windows" {
		script = `$p = New-Object System.Diagnostics.ProcessStartInfo
$p.FileName = 'powershell.exe'
$p.Arguments = '-NoProfile -Command Start-Sleep -Seconds 10'
$p.UseShellExecute = $false
$p.CreateNoWindow = $true
$p.WorkingDirectory = [System.IO.Path]::GetTempPath()
[System.Diagnostics.Process]::Start($p) | Out-Null
Write-Output ready`
	}
	start := time.Now()
	dir := t.TempDir()
	result := runProjectCommand(context.Background(), dir, script)
	if elapsed := time.Since(start); elapsed >= 9*time.Second {
		t.Fatalf("shell waited for the background child: %s", elapsed)
	}
	if stdout, _ := result["stdout"].(string); !strings.Contains(stdout, "ready") {
		t.Fatalf("lost shell output: %v", result)
	}
	next := runProjectCommand(context.Background(), dir, "echo next")
	if next["exitCode"] != 0 || strings.TrimSpace(next["stdout"].(string)) != "next" {
		t.Fatalf("subsequent command failed: %v", next)
	}
}
