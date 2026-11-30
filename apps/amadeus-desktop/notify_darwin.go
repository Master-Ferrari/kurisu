//go:build darwin

package main

import (
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"
)

func escapeAppleScript(s string) string {
	s = strings.ReplaceAll(s, "\\", "\\\\")
	s = strings.ReplaceAll(s, "\"", "\\\"")
	s = strings.ReplaceAll(s, "\r", " ")
	s = strings.ReplaceAll(s, "\n", " ")
	return strings.TrimSpace(s)
}

func (w *winWindowCtrl) isWindowFocused() bool {
	out, err := exec.Command(
		"osascript",
		"-e",
		`tell application "System Events" to get unix id of first application process whose frontmost is true`,
	).Output()
	if err != nil {
		return false
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(out)))
	if err != nil {
		return false
	}
	return pid == os.Getpid()
}

func (w *winWindowCtrl) showNotification(title, body string, force bool) bool {
	if !force && w.isWindowFocused() {
		return false
	}
	if title == "" {
		title = "Amadeus"
	}
	if body == "" {
		body = "Новое событие от Курису"
	}
	if len([]rune(body)) > 220 {
		body = string([]rune(body)[:219]) + "…"
	}
	script := fmt.Sprintf(
		`display notification "%s" with title "%s"`,
		escapeAppleScript(body),
		escapeAppleScript(title),
	)
	go func() {
		_ = exec.Command("osascript", "-e", script).Run()
	}()
	return true
}

func cleanupWindowsNotifyIcon(_ uintptr) {}
