//go:build windows

package main

import (
	"context"
	"os"
	"strings"
	"sync"
	"syscall"
	"unsafe"
)

type winRect struct {
	Left, Top, Right, Bottom int32
}

type winPoint struct {
	X, Y int32
}

type monitorInfo struct {
	CbSize    uint32
	RcMonitor winRect
	RcWork    winRect
	DwFlags   uint32
}

const (
	monitorDefaultToNearest = 2
	swpNoZOrder             = 0x0004
	swpNoActivate           = 0x0010
	swpFrameChanged         = 0x0020
	swShowNormal            = 1
	swMaximize              = 3
	swRestore               = 9
	wmSize                  = 0x0005
	wmSysCommand            = 0x0112
	scRestore               = 0xF120
	sizeRestored            = 0
	sizeMaximized           = 2
)

var (
	user32DLL             = syscall.NewLazyDLL("user32.dll")
	procEnumWindows       = user32DLL.NewProc("EnumWindows")
	procGetWindowPID      = user32DLL.NewProc("GetWindowThreadProcessId")
	procIsWindowVisible   = user32DLL.NewProc("IsWindowVisible")
	procIsZoomed          = user32DLL.NewProc("IsZoomed")
	procShowWindow        = user32DLL.NewProc("ShowWindow")
	procGetWindowRect     = user32DLL.NewProc("GetWindowRect")
	procGetClientRect     = user32DLL.NewProc("GetClientRect")
	procSetWindowPos      = user32DLL.NewProc("SetWindowPos")
	procPostMessageW      = user32DLL.NewProc("PostMessageW")
	procGetCursorPos      = user32DLL.NewProc("GetCursorPos")
	procMonitorFromWindow = user32DLL.NewProc("MonitorFromWindow")
	procGetMonitorInfoW   = user32DLL.NewProc("GetMonitorInfoW")
	procGetDpiForWindow   = user32DLL.NewProc("GetDpiForWindow")
)

type win32WindowOps struct {
	isZoomed        func(hwnd uintptr) bool
	showWindow      func(hwnd uintptr, cmd uintptr)
	sendSysRestore  func(hwnd uintptr)
	getWindowRect   func(hwnd uintptr) winRect
	getClientRect   func(hwnd uintptr) winRect
	setWindowPos    func(hwnd uintptr, r winRect, flags uintptr)
	postSize        func(hwnd uintptr, sizeType uintptr, w, h int32)
	monitorWorkArea func(hwnd uintptr) (winRect, bool)
	dpiScale        func(hwnd uintptr) float64
}

var defaultWin32WindowOps = win32WindowOps{
	isZoomed: func(hwnd uintptr) bool {
		if hwnd == 0 {
			return false
		}
		z, _, _ := procIsZoomed.Call(hwnd)
		return z != 0
	},
	showWindow: func(hwnd uintptr, cmd uintptr) {
		procShowWindow.Call(hwnd, cmd)
	},
	sendSysRestore: func(hwnd uintptr) {
		procSendMessageW.Call(hwnd, wmSysCommand, scRestore, 0)
	},
	getWindowRect: func(hwnd uintptr) winRect {
		var r winRect
		procGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&r)))
		return r
	},
	getClientRect: func(hwnd uintptr) winRect {
		var r winRect
		procGetClientRect.Call(hwnd, uintptr(unsafe.Pointer(&r)))
		return r
	},
	setWindowPos: func(hwnd uintptr, r winRect, flags uintptr) {
		procSetWindowPos.Call(
			hwnd, 0,
			uintptr(r.Left), uintptr(r.Top),
			uintptr(r.Right-r.Left), uintptr(r.Bottom-r.Top),
			flags,
		)
	},
	postSize: func(hwnd uintptr, sizeType uintptr, w, h int32) {
		procPostMessageW.Call(hwnd, wmSize, sizeType, makeSizeLParam(w, h))
	},
	monitorWorkArea: func(hwnd uintptr) (winRect, bool) {
		mon, _, _ := procMonitorFromWindow.Call(hwnd, monitorDefaultToNearest)
		if mon == 0 {
			return winRect{}, false
		}
		var mi monitorInfo
		mi.CbSize = uint32(unsafe.Sizeof(mi))
		if r1, _, _ := procGetMonitorInfoW.Call(mon, uintptr(unsafe.Pointer(&mi))); r1 != 0 {
			return mi.RcWork, true
		}
		return winRect{}, false
	},
	dpiScale: func(hwnd uintptr) float64 {
		if procGetDpiForWindow.Find() == nil {
			dpi, _, _ := procGetDpiForWindow.Call(hwnd)
			if dpi >= 96 && dpi <= 480 {
				return float64(dpi) / 96.0
			}
		}
		return 1.0
	},
}

type winWindowCtrl struct {
	mu          sync.Mutex
	hwnd        uintptr
	maximized   bool
	savedRect   winRect
	resizing    bool
	resizeEdge  string
	startCursor winPoint
	startRect   winRect
	minWidth    int32
	minHeight   int32
	ops         *win32WindowOps
}

func (w *winWindowCtrl) winOps() win32WindowOps {
	if w.ops != nil {
		return *w.ops
	}
	return defaultWin32WindowOps
}

func makeSizeLParam(width, height int32) uintptr {
	return uintptr(uint32(width)&0xffff | (uint32(height)&0xffff)<<16)
}

func maxInt32(a, b int32) int32 {
	if a > b {
		return a
	}
	return b
}

func abs32(v int32) int32 {
	if v < 0 {
		return -v
	}
	return v
}

func rectMatchesWorkArea(cur, wrk winRect) bool {
	curW := cur.Right - cur.Left
	curH := cur.Bottom - cur.Top
	wrkW := wrk.Right - wrk.Left
	wrkH := wrk.Bottom - wrk.Top
	return abs32(cur.Left-wrk.Left) <= 8 &&
		abs32(cur.Top-wrk.Top) <= 8 &&
		abs32(curW-wrkW) <= 16 &&
		abs32(curH-wrkH) <= 16
}

func defaultRestoredRect(wrk winRect, scale float64, minW, minH int32) winRect {
	if scale <= 0 {
		scale = 1.0
	}
	wrkW := wrk.Right - wrk.Left
	wrkH := wrk.Bottom - wrk.Top
	dw := maxInt32(int32(1280*scale), minW)
	dh := maxInt32(int32(840*scale), minH)
	if wrkW > 0 && dw >= wrkW-32 {
		capW := (wrkW * 85) / 100
		if capW < minW {
			capW = minW
		}
		if capW > wrkW {
			capW = wrkW
		}
		dw = capW
	}
	if wrkH > 0 && dh >= wrkH-32 {
		capH := (wrkH * 85) / 100
		if capH < minH {
			capH = minH
		}
		if capH > wrkH {
			capH = wrkH
		}
		dh = capH
	}
	cx := wrk.Left + (wrkW-dw)/2
	cy := wrk.Top + (wrkH-dh)/2
	if wrkW > 0 {
		if cx+dw > wrk.Right {
			cx = wrk.Right - dw
		}
		if cx < wrk.Left {
			cx = wrk.Left
		}
	}
	if wrkH > 0 {
		if cy+dh > wrk.Bottom {
			cy = wrk.Bottom - dh
		}
		if cy < wrk.Top {
			cy = wrk.Top
		}
	}
	return winRect{Left: cx, Top: cy, Right: cx + dw, Bottom: cy + dh}
}

func clampRectToWorkArea(r, wrk winRect, minW, minH int32) winRect {
	rw := maxInt32(r.Right-r.Left, minW)
	rh := maxInt32(r.Bottom-r.Top, minH)
	wrkW := wrk.Right - wrk.Left
	wrkH := wrk.Bottom - wrk.Top
	if wrkW > 0 && rw > wrkW {
		rw = wrkW
	}
	if wrkH > 0 && rh > wrkH {
		rh = wrkH
	}
	left := r.Left
	top := r.Top
	if wrkW > 0 {
		if left+rw > wrk.Right {
			left = wrk.Right - rw
		}
		if left < wrk.Left {
			left = wrk.Left
		}
	}
	if wrkH > 0 {
		if top+rh > wrk.Bottom {
			top = wrk.Bottom - rh
		}
		if top < wrk.Top {
			top = wrk.Top
		}
	}
	return winRect{Left: left, Top: top, Right: left + rw, Bottom: top + rh}
}

func (w *winWindowCtrl) minPixelsLocked(scale float64) (int32, int32) {
	if scale <= 0 {
		scale = 1.0
	}
	return int32(float64(maxInt32(w.minWidth, 420)) * scale),
		int32(float64(maxInt32(w.minHeight, 460)) * scale)
}

func (w *winWindowCtrl) syncWebViewBoundsLocked(hwnd uintptr, sizeType uintptr) {
	if hwnd == 0 {
		return
	}
	ops := w.winOps()
	cr := ops.getClientRect(hwnd)
	cw := cr.Right - cr.Left
	ch := cr.Bottom - cr.Top
	if cw > 0 && ch > 0 {
		ops.postSize(hwnd, sizeType, cw, ch)
	}
}

func (w *winWindowCtrl) setMinSize(width, height int) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if width < 380 {
		width = 380
	}
	if height < 360 {
		height = 360
	}
	w.minWidth = int32(width)
	w.minHeight = int32(height)
	hwnd := w.findHWND()
	if hwnd != 0 && !w.syncMaximizedLocked(hwnd) {
		ops := w.winOps()
		scale := ops.dpiScale(hwnd)
		reqW := int32(float64(width) * scale)
		reqH := int32(float64(height) * scale)
		cur := ops.getWindowRect(hwnd)
		curW := cur.Right - cur.Left
		curH := cur.Bottom - cur.Top
		if curW < reqW || curH < reqH {
			if curW < reqW {
				curW = reqW
			}
			if curH < reqH {
				curH = reqH
			}
			next := winRect{Left: cur.Left, Top: cur.Top, Right: cur.Left + curW, Bottom: cur.Top + curH}
			if wrk, ok := ops.monitorWorkArea(hwnd); ok {
				next = clampRectToWorkArea(next, wrk, reqW, reqH)
			}
			ops.setWindowPos(hwnd, next, swpNoZOrder|swpNoActivate)
			w.syncWebViewBoundsLocked(hwnd, sizeRestored)
		}
	}
}

func (w *winWindowCtrl) scaleWindow(fromScale, toScale float64) {
	if fromScale <= 0 || toScale <= 0 || fromScale == toScale {
		return
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	hwnd := w.findHWND()
	if hwnd == 0 || w.syncMaximizedLocked(hwnd) {
		return
	}
	ops := w.winOps()
	cur := ops.getWindowRect(hwnd)
	ratio := toScale / fromScale
	scale := ops.dpiScale(hwnd)
	minW, minH := w.minPixelsLocked(scale)
	newW := maxInt32(int32(float64(cur.Right-cur.Left)*ratio), minW)
	newH := maxInt32(int32(float64(cur.Bottom-cur.Top)*ratio), minH)
	next := winRect{Left: cur.Left, Top: cur.Top, Right: cur.Left + newW, Bottom: cur.Top + newH}
	if wrk, ok := ops.monitorWorkArea(hwnd); ok {
		next = clampRectToWorkArea(next, wrk, minW, minH)
	}
	ops.setWindowPos(hwnd, next, swpNoZOrder|swpFrameChanged)
	w.syncWebViewBoundsLocked(hwnd, sizeRestored)
}

func (w *winWindowCtrl) cleanup() {
	w.mu.Lock()
	hwnd := w.hwnd
	w.mu.Unlock()
	cleanupWindowsNotifyIcon(hwnd)
}

func (w *winWindowCtrl) findHWND() uintptr {
	if w.ops != nil && w.hwnd != 0 {
		return w.hwnd
	}
	if w.hwnd != 0 {
		vis, _, _ := procIsWindowVisible.Call(w.hwnd)
		if vis != 0 {
			return w.hwnd
		}
	}
	myPID := uint32(os.Getpid())
	var found uintptr
	cb := syscall.NewCallback(func(hwnd uintptr, _ uintptr) uintptr {
		var pid uint32
		procGetWindowPID.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
		if pid != myPID {
			return 1
		}
		vis, _, _ := procIsWindowVisible.Call(hwnd)
		if vis == 0 {
			return 1
		}
		var r winRect
		procGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&r)))
		if r.Right-r.Left >= 300 && r.Bottom-r.Top >= 200 {
			found = hwnd
			return 0
		}
		return 1
	})
	procEnumWindows.Call(cb, 0)
	if found != 0 {
		w.hwnd = found
	}
	return w.hwnd
}

func (w *winWindowCtrl) dpiScale(hwnd uintptr) float64 {
	return w.winOps().dpiScale(hwnd)
}

func (w *winWindowCtrl) maximize(_ context.Context) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	hwnd := w.findHWND()
	if hwnd == 0 {
		return w.maximized
	}
	ops := w.winOps()
	wrk, hasWrk := ops.monitorWorkArea(hwnd)
	scale := ops.dpiScale(hwnd)
	minW, minH := w.minPixelsLocked(scale)

	if !ops.isZoomed(hwnd) {
		cur := ops.getWindowRect(hwnd)
		if cur.Right-cur.Left >= 400 && cur.Bottom-cur.Top >= 300 && (!hasWrk || !rectMatchesWorkArea(cur, wrk)) {
			w.savedRect = cur
		} else if hasWrk && (w.savedRect.Right-w.savedRect.Left < 400 || w.savedRect.Bottom-w.savedRect.Top < 300) {
			w.savedRect = defaultRestoredRect(wrk, scale, minW, minH)
		}
		ops.showWindow(hwnd, swMaximize)
	} else if hasWrk && (w.savedRect.Right-w.savedRect.Left < 400 || w.savedRect.Bottom-w.savedRect.Top < 300) {
		w.savedRect = defaultRestoredRect(wrk, scale, minW, minH)
	}

	w.syncWebViewBoundsLocked(hwnd, sizeMaximized)
	w.maximized = ops.isZoomed(hwnd)
	return w.maximized
}

// syncMaximizedLocked tracks the real Win32 WS_MAXIMIZE state so both
// Wails' WM_NCCALCSIZE handler and titlebar drag-unmaximize stay in sync.
func (w *winWindowCtrl) syncMaximizedLocked(hwnd uintptr) bool {
	if hwnd == 0 {
		return w.maximized
	}
	w.maximized = w.winOps().isZoomed(hwnd)
	return w.maximized
}

func (w *winWindowCtrl) toggleMaximize(_ context.Context) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	hwnd := w.findHWND()
	if hwnd == 0 {
		return w.maximized
	}
	ops := w.winOps()
	wrk, hasWrk := ops.monitorWorkArea(hwnd)
	scale := ops.dpiScale(hwnd)
	minW, minH := w.minPixelsLocked(scale)

	w.syncMaximizedLocked(hwnd)
	if w.maximized {
		// Clear Win32 WS_MAXIMIZE before resizing with SetWindowPos.
		// While WS_MAXIMIZE remains set on a frameless Wails window, Wails'
		// WM_NCCALCSIZE replaces the client rect with monitorInfo.RcWork,
		// shrinking the window frame while leaving WebView2 at full-screen size.
		if ops.isZoomed(hwnd) {
			ops.sendSysRestore(hwnd)
			if ops.isZoomed(hwnd) {
				ops.showWindow(hwnd, swRestore)
			}
			if ops.isZoomed(hwnd) {
				ops.showWindow(hwnd, swShowNormal)
			}
		}

		r := w.savedRect
		validSaved := r.Right-r.Left >= 400 && r.Bottom-r.Top >= 300 && (!hasWrk || !rectMatchesWorkArea(r, wrk))
		if !validSaved {
			cur := ops.getWindowRect(hwnd)
			if cur.Right-cur.Left >= 400 && cur.Bottom-cur.Top >= 300 && (!hasWrk || !rectMatchesWorkArea(cur, wrk)) {
				r = cur
			} else if hasWrk {
				r = defaultRestoredRect(wrk, scale, minW, minH)
			} else {
				r = winRect{Left: 80, Top: 60, Right: 80 + int32(1280*scale), Bottom: 60 + int32(840*scale)}
			}
		}
		if hasWrk {
			r = clampRectToWorkArea(r, wrk, minW, minH)
		}
		ops.setWindowPos(hwnd, r, swpNoZOrder|swpFrameChanged)
		w.syncWebViewBoundsLocked(hwnd, sizeRestored)
		w.savedRect = r
		w.maximized = false
		return false
	}

	cur := ops.getWindowRect(hwnd)
	if cur.Right-cur.Left >= 400 && cur.Bottom-cur.Top >= 300 && (!hasWrk || !rectMatchesWorkArea(cur, wrk)) {
		w.savedRect = cur
	} else if hasWrk && (w.savedRect.Right-w.savedRect.Left < 400 || w.savedRect.Bottom-w.savedRect.Top < 300) {
		w.savedRect = defaultRestoredRect(wrk, scale, minW, minH)
	}

	ops.showWindow(hwnd, swMaximize)
	w.syncWebViewBoundsLocked(hwnd, sizeMaximized)
	w.maximized = ops.isZoomed(hwnd)
	return w.maximized
}

func (w *winWindowCtrl) isMaximized(_ context.Context) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	hwnd := w.findHWND()
	return w.syncMaximizedLocked(hwnd)
}

func (w *winWindowCtrl) beginResize(edge string) {
	w.mu.Lock()
	defer w.mu.Unlock()
	hwnd := w.findHWND()
	if hwnd == 0 || w.syncMaximizedLocked(hwnd) {
		return
	}
	var pt winPoint
	procGetCursorPos.Call(uintptr(unsafe.Pointer(&pt)))
	r := w.winOps().getWindowRect(hwnd)
	w.resizing = true
	w.resizeEdge = edge
	w.startCursor = pt
	w.startRect = r
}

func (w *winWindowCtrl) updateResize() {
	w.mu.Lock()
	defer w.mu.Unlock()
	if !w.resizing || w.maximized {
		return
	}
	hwnd := w.findHWND()
	if hwnd == 0 {
		return
	}
	var pt winPoint
	procGetCursorPos.Call(uintptr(unsafe.Pointer(&pt)))
	dx := pt.X - w.startCursor.X
	dy := pt.Y - w.startCursor.Y

	ops := w.winOps()
	scale := ops.dpiScale(hwnd)
	baseMinW := w.minWidth
	if baseMinW <= 0 {
		baseMinW = 620
	}
	baseMinH := w.minHeight
	if baseMinH <= 0 {
		baseMinH = 460
	}
	minW := int32(float64(baseMinW) * scale)
	minH := int32(float64(baseMinH) * scale)

	r := w.startRect
	if strings.Contains(w.resizeEdge, "w") {
		newLeft := r.Left + dx
		if r.Right-newLeft < minW {
			newLeft = r.Right - minW
		}
		r.Left = newLeft
	}
	if strings.Contains(w.resizeEdge, "e") {
		newRight := r.Right + dx
		if newRight-r.Left < minW {
			newRight = r.Left + minW
		}
		r.Right = newRight
	}
	if strings.Contains(w.resizeEdge, "n") {
		newTop := r.Top + dy
		if r.Bottom-newTop < minH {
			newTop = r.Bottom - minH
		}
		r.Top = newTop
	}
	if strings.Contains(w.resizeEdge, "s") {
		newBottom := r.Bottom + dy
		if newBottom-r.Top < minH {
			newBottom = r.Top + minH
		}
		r.Bottom = newBottom
	}

	ops.setWindowPos(hwnd, r, swpNoZOrder|swpNoActivate)
}

func (w *winWindowCtrl) endResize() {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.resizing = false
	w.resizeEdge = ""
}
