//go:build windows

package main

import (
	"os"
	"os/exec"
	"path/filepath"
)

func openPathInFileManager(absPath string) error {
	clean := filepath.Clean(absPath)
	info, err := os.Stat(clean)
	if err != nil {
		// If file doesn't exist yet, fall back to opening its parent directory if it exists
		parent := filepath.Dir(clean)
		if pInfo, pErr := os.Stat(parent); pErr == nil && pInfo.IsDir() {
			return exec.Command("explorer.exe", parent).Start()
		}
		return err
	}
	if info.IsDir() {
		return exec.Command("explorer.exe", clean).Start()
	}
	// Highlight the exact file inside Windows Explorer without executing it
	return exec.Command("explorer.exe", "/select,"+clean).Start()
}
