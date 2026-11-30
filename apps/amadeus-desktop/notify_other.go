//go:build !windows && !darwin

package main

func (w *winWindowCtrl) isWindowFocused() bool {
	return false
}

func (w *winWindowCtrl) showNotification(_, _ string, _ bool) bool {
	return false
}

func cleanupWindowsNotifyIcon(_ uintptr) {}
