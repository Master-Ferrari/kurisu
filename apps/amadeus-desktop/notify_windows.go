//go:build windows

package main

import (
	"sync"
	"syscall"
	"time"
	"unicode/utf16"
	"unsafe"
)

const (
	nimAdd       = 0x00000000
	nimModify    = 0x00000001
	nimDelete    = 0x00000002
	nifIcon      = 0x00000002
	nifTip       = 0x00000004
	nifInfo      = 0x00000010
	niifInfo     = 0x00000001
	niifNosound  = 0x00000010
	wmGetIcon    = 0x007F
	iconSmall    = 0
	iconBig      = 1
	idiApp       = 32512
	flashwTray   = 0x00000002
	flashwTimerN = 0x0000000C
)

// notifyIconDataW matches Windows NOTIFYICONDATAW (Vista+ / Windows 10/11 Toast-bridged balloon).
type notifyIconDataW struct {
	CbSize           uint32
	Hwnd             uintptr
	UID              uint32
	UFlags           uint32
	UCallbackMessage uint32
	HIcon            uintptr
	SzTip            [128]uint16
	DwState          uint32
	DwStateMask      uint32
	SzInfo           [256]uint16
	UVersion         uint32
	SzInfoTitle      [64]uint16
	DwInfoFlags      uint32
	GuidItem         [16]byte
	HBalloonIcon     uintptr
}

type flashwInfo struct {
	CbSize    uint32
	Hwnd      uintptr
	DwFlags   uint32
	UCount    uint32
	DwTimeout uint32
}

var (
	shell32DLL              = syscall.NewLazyDLL("shell32.dll")
	procShellNotifyIconW    = shell32DLL.NewProc("Shell_NotifyIconW")
	procGetForegroundWindow = user32DLL.NewProc("GetForegroundWindow")
	procIsIconic            = user32DLL.NewProc("IsIconic")
	procSendMessageW        = user32DLL.NewProc("SendMessageW")
	procLoadIconW           = user32DLL.NewProc("LoadIconW")
	procFlashWindowEx       = user32DLL.NewProc("FlashWindowEx")

	winNotifyMu      sync.Mutex
	winNotifyAdded   bool
	winNotifyCleanup *time.Timer
)

func copyUTF16Fixed(dst []uint16, s string) {
	if len(dst) == 0 {
		return
	}
	u := utf16.Encode([]rune(s))
	maxLen := len(dst) - 1
	if len(u) > maxLen {
		u = u[:maxLen]
	}
	copy(dst, u)
	dst[len(u)] = 0
}

func (w *winWindowCtrl) isWindowFocused() bool {
	w.mu.Lock()
	hwnd := w.findHWND()
	w.mu.Unlock()
	if hwnd == 0 {
		return false
	}
	iconic, _, _ := procIsIconic.Call(hwnd)
	if iconic != 0 {
		return false
	}
	fg, _, _ := procGetForegroundWindow.Call()
	return fg == hwnd
}

func (w *winWindowCtrl) showNotification(title, body string, force bool) bool {
	if !force && w.isWindowFocused() {
		return false
	}
	w.mu.Lock()
	hwnd := w.findHWND()
	w.mu.Unlock()
	if hwnd == 0 {
		return false
	}

	if title == "" {
		title = "Amadeus"
	}
	if body == "" {
		body = "Новое событие от Курису"
	}

	// Flash taskbar icon softly until user focuses Amadeus
	var fi flashwInfo
	fi.CbSize = uint32(unsafe.Sizeof(fi))
	fi.Hwnd = hwnd
	fi.DwFlags = flashwTray | flashwTimerN
	fi.UCount = 3
	procFlashWindowEx.Call(uintptr(unsafe.Pointer(&fi)))

	// Grab window icon (or fallback to standard app icon)
	hIcon, _, _ := procSendMessageW.Call(hwnd, wmGetIcon, iconBig, 0)
	if hIcon == 0 {
		hIcon, _, _ = procSendMessageW.Call(hwnd, wmGetIcon, iconSmall, 0)
	}
	if hIcon == 0 {
		hIcon, _, _ = procLoadIconW.Call(0, idiApp)
	}

	var nid notifyIconDataW
	nid.CbSize = uint32(unsafe.Sizeof(nid))
	nid.Hwnd = hwnd
	nid.UID = 0x414D4144 // "AMAD"
	nid.UFlags = nifIcon | nifTip | nifInfo
	nid.HIcon = hIcon
	nid.DwInfoFlags = niifInfo
	copyUTF16Fixed(nid.SzTip[:], "Amadeus")
	copyUTF16Fixed(nid.SzInfoTitle[:], title)
	copyUTF16Fixed(nid.SzInfo[:], body)

	winNotifyMu.Lock()
	if !winNotifyAdded {
		procShellNotifyIconW.Call(nimAdd, uintptr(unsafe.Pointer(&nid)))
		winNotifyAdded = true
	} else {
		procShellNotifyIconW.Call(nimModify, uintptr(unsafe.Pointer(&nid)))
	}
	if winNotifyCleanup != nil {
		winNotifyCleanup.Stop()
	}
	winNotifyCleanup = time.AfterFunc(12*time.Second, func() {
		winNotifyMu.Lock()
		defer winNotifyMu.Unlock()
		if winNotifyAdded {
			var del notifyIconDataW
			del.CbSize = uint32(unsafe.Sizeof(del))
			del.Hwnd = hwnd
			del.UID = 0x414D4144
			procShellNotifyIconW.Call(nimDelete, uintptr(unsafe.Pointer(&del)))
			winNotifyAdded = false
		}
	})
	winNotifyMu.Unlock()
	return true
}

func cleanupWindowsNotifyIcon(hwnd uintptr) {
	winNotifyMu.Lock()
	defer winNotifyMu.Unlock()
	if winNotifyCleanup != nil {
		winNotifyCleanup.Stop()
		winNotifyCleanup = nil
	}
	if winNotifyAdded && hwnd != 0 {
		var del notifyIconDataW
		del.CbSize = uint32(unsafe.Sizeof(del))
		del.Hwnd = hwnd
		del.UID = 0x414D4144
		procShellNotifyIconW.Call(nimDelete, uintptr(unsafe.Pointer(&del)))
		winNotifyAdded = false
	}
}
