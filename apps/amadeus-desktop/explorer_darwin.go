//go:build darwin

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
		parent := filepath.Dir(clean)
		if pInfo, pErr := os.Stat(parent); pErr == nil && pInfo.IsDir() {
			return exec.Command("open", parent).Start()
		}
		return err
	}
	if info.IsDir() {
		return exec.Command("open", clean).Start()
	}
	// Reveal the exact file inside macOS Finder without executing it
	return exec.Command("open", "-R", clean).Start()
}
