//go:build windows

package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
)

func runExplorerRaw(cmdLine string) error {
	exe, err := exec.LookPath("explorer.exe")
	if err != nil {
		exe = `C:\Windows\explorer.exe`
	}
	cmd := exec.Command(exe)
	// Pass raw Win32 command line directly so Go does NOT wrap "/select,<path>" in quotes
	// (Windows explorer.exe breaks and falls back to Documents if quotes precede /select,).
	cmd.SysProcAttr = &syscall.SysProcAttr{
		CmdLine: cmdLine,
	}
	return cmd.Start()
}

func openPathInFileManager(absPath string) error {
	clean := filepath.Clean(absPath)
	// Never allow embedded double-quotes or control chars into CmdLine
	clean = strings.NewReplacer(`"`, "", "\r", "", "\n", "", "\x00", "").Replace(clean)
	info, err := os.Stat(clean)
	if err != nil {
		// If file doesn't exist yet, fall back to opening its parent directory if it exists
		parent := filepath.Dir(clean)
		if pInfo, pErr := os.Stat(parent); pErr == nil && pInfo.IsDir() {
			return runExplorerRaw(fmt.Sprintf(`explorer.exe "%s"`, parent))
		}
		return err
	}
	if info.IsDir() {
		return runExplorerRaw(fmt.Sprintf(`explorer.exe "%s"`, clean))
	}
	// Highlight the exact file inside Windows Explorer without executing it
	return runExplorerRaw(fmt.Sprintf(`explorer.exe /select,"%s"`, clean))
}
