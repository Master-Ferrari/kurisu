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
)

var (
	user32DLL             = syscall.NewLazyDLL("user32.dll")
	procEnumWindows       = user32DLL.NewProc("EnumWindows")
	procGetWindowPID      = user32DLL.NewProc("GetWindowThreadProcessId")
	procIsWindowVisible   = user32DLL.NewProc("IsWindowVisible")
	procGetWindowRect     = user32DLL.NewProc("GetWindowRect")
	procSetWindowPos      = user32DLL.NewProc("SetWindowPos")
	procGetCursorPos      = user32DLL.NewProc("GetCursorPos")
	procMonitorFromWindow = user32DLL.NewProc("MonitorFromWindow")
	procGetMonitorInfoW   = user32DLL.NewProc("GetMonitorInfoW")
	procGetDpiForWindow   = user32DLL.NewProc("GetDpiForWindow")
)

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
		scale := w.dpiScale(hwnd)
		reqW := int32(float64(width) * scale)
		reqH := int32(float64(height) * scale)
		var cur winRect
		procGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&cur)))
		curW := cur.Right - cur.Left
		curH := cur.Bottom - cur.Top
		if curW < reqW || curH < reqH {
			if curW < reqW {
				curW = reqW
			}
			if curH < reqH {
				curH = reqH
			}
			left := cur.Left
			top := cur.Top
			mon, _, _ := procMonitorFromWindow.Call(hwnd, monitorDefaultToNearest)
			if mon != 0 {
				var mi monitorInfo
				mi.CbSize = uint32(unsafe.Sizeof(mi))
				if r1, _, _ := procGetMonitorInfoW.Call(mon, uintptr(unsafe.Pointer(&mi))); r1 != 0 {
					wrk := mi.RcWork
					maxW := wrk.Right - wrk.Left
					maxH := wrk.Bottom - wrk.Top
					if curW > maxW {
						curW = maxW
					}
					if curH > maxH {
						curH = maxH
					}
					if left+curW > wrk.Right {
						left = wrk.Right - curW
					}
					if top+curH > wrk.Bottom {
						top = wrk.Bottom - curH
					}
					if left < wrk.Left {
						left = wrk.Left
					}
					if top < wrk.Top {
						top = wrk.Top
					}
				}
			}
			procSetWindowPos.Call(
				hwnd, 0,
				uintptr(left), uintptr(top),
				uintptr(curW), uintptr(curH),
				swpNoZOrder|swpNoActivate,
			)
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
	var cur winRect
	procGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&cur)))
	mon, _, _ := procMonitorFromWindow.Call(hwnd, monitorDefaultToNearest)
	var wrk winRect
	hasWrk := false
	if mon != 0 {
		var mi monitorInfo
		mi.CbSize = uint32(unsafe.Sizeof(mi))
		if r1, _, _ := procGetMonitorInfoW.Call(mon, uintptr(unsafe.Pointer(&mi))); r1 != 0 {
			wrk = mi.RcWork
			hasWrk = true
		}
	}
	ratio := toScale / fromScale
	scale := w.dpiScale(hwnd)
	minW := int32(float64(maxInt32(w.minWidth, 420)) * scale)
	minH := int32(float64(maxInt32(w.minHeight, 460)) * scale)
	newW := int32(float64(cur.Right-cur.Left) * ratio)
	newH := int32(float64(cur.Bottom-cur.Top) * ratio)
	if newW < minW {
		newW = minW
	}
	if newH < minH {
		newH = minH
	}
	left := cur.Left
	top := cur.Top
	if hasWrk {
		maxW := wrk.Right - wrk.Left
		maxH := wrk.Bottom - wrk.Top
		if newW > maxW {
			newW = maxW
		}
		if newH > maxH {
			newH = maxH
		}
		if left+newW > wrk.Right {
			left = wrk.Right - newW
		}
		if top+newH > wrk.Bottom {
			top = wrk.Bottom - newH
		}
		if left < wrk.Left {
			left = wrk.Left
		}
		if top < wrk.Top {
			top = wrk.Top
		}
	}
	procSetWindowPos.Call(
		hwnd, 0,
		uintptr(left), uintptr(top),
		uintptr(newW), uintptr(newH),
		swpNoZOrder|swpFrameChanged,
	)
}

func maxInt32(a, b int32) int32 {
	if a > b {
		return a
	}
	return b
}

func (w *winWindowCtrl) cleanup() {
	w.mu.Lock()
	hwnd := w.hwnd
	w.mu.Unlock()
	cleanupWindowsNotifyIcon(hwnd)
}

func (w *winWindowCtrl) findHWND() uintptr {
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
	if procGetDpiForWindow.Find() == nil {
		dpi, _, _ := procGetDpiForWindow.Call(hwnd)
		if dpi >= 96 && dpi <= 480 {
			return float64(dpi) / 96.0
		}
	}
	return 1.0
}

func (w *winWindowCtrl) maximize(_ context.Context) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	hwnd := w.findHWND()
	if hwnd == 0 {
		return w.maximized
	}
	mon, _, _ := procMonitorFromWindow.Call(hwnd, monitorDefaultToNearest)
	var mi monitorInfo
	mi.CbSize = uint32(unsafe.Sizeof(mi))
	if mon != 0 {
		r1, _, _ := procGetMonitorInfoW.Call(mon, uintptr(unsafe.Pointer(&mi)))
		if r1 != 0 {
			wrk := mi.RcWork
			if w.savedRect.Right-w.savedRect.Left < 400 {
				scale := w.dpiScale(hwnd)
				dw := int32(1280 * scale)
				dh := int32(840 * scale)
				cx := wrk.Left + (wrk.Right-wrk.Left-dw)/2
				cy := wrk.Top + (wrk.Bottom-wrk.Top-dh)/2
				if cx < wrk.Left {
					cx = wrk.Left + 24
				}
				if cy < wrk.Top {
					cy = wrk.Top + 24
				}
				w.savedRect = winRect{Left: cx, Top: cy, Right: cx + dw, Bottom: cy + dh}
			}
			procSetWindowPos.Call(
				hwnd, 0,
				uintptr(wrk.Left), uintptr(wrk.Top),
				uintptr(wrk.Right-wrk.Left), uintptr(wrk.Bottom-wrk.Top),
				swpNoZOrder|swpFrameChanged,
			)
			w.maximized = true
			return true
		}
	}
	return w.maximized
}

func abs32(v int32) int32 {
	if v < 0 {
		return -v
	}
	return v
}

// syncMaximizedLocked checks the real Win32 window bounds against the monitor work area
// so dragging a maximized window by its titlebar immediately clears maximized state.
func (w *winWindowCtrl) syncMaximizedLocked(hwnd uintptr) bool {
	if hwnd == 0 {
		return w.maximized
	}
	var cur winRect
	procGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&cur)))
	mon, _, _ := procMonitorFromWindow.Call(hwnd, monitorDefaultToNearest)
	if mon == 0 {
		return w.maximized
	}
	var mi monitorInfo
	mi.CbSize = uint32(unsafe.Sizeof(mi))
	r1, _, _ := procGetMonitorInfoW.Call(mon, uintptr(unsafe.Pointer(&mi)))
	if r1 == 0 {
		return w.maximized
	}
	wrk := mi.RcWork
	curW := cur.Right - cur.Left
	curH := cur.Bottom - cur.Top
	wrkW := wrk.Right - wrk.Left
	wrkH := wrk.Bottom - wrk.Top
	actuallyMax := abs32(cur.Left-wrk.Left) <= 8 &&
		abs32(cur.Top-wrk.Top) <= 8 &&
		abs32(curW-wrkW) <= 16 &&
		abs32(curH-wrkH) <= 16
	w.maximized = actuallyMax
	return w.maximized
}

func (w *winWindowCtrl) toggleMaximize(_ context.Context) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	hwnd := w.findHWND()
	if hwnd == 0 {
		return w.maximized
	}
	w.syncMaximizedLocked(hwnd)
	if w.maximized {
		r := w.savedRect
		if r.Right-r.Left < 400 || r.Bottom-r.Top < 300 {
			scale := w.dpiScale(hwnd)
			r = winRect{Left: 80, Top: 60, Right: 80 + int32(1280*scale), Bottom: 60 + int32(840*scale)}
		}
		procSetWindowPos.Call(
			hwnd, 0,
			uintptr(r.Left), uintptr(r.Top),
			uintptr(r.Right-r.Left), uintptr(r.Bottom-r.Top),
			swpNoZOrder|swpFrameChanged,
		)
		w.maximized = false
		return false
	}

	var cur winRect
	procGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&cur)))
	w.savedRect = cur

	mon, _, _ := procMonitorFromWindow.Call(hwnd, monitorDefaultToNearest)
	var mi monitorInfo
	mi.CbSize = uint32(unsafe.Sizeof(mi))
	if mon != 0 {
		r1, _, _ := procGetMonitorInfoW.Call(mon, uintptr(unsafe.Pointer(&mi)))
		if r1 != 0 {
			wrk := mi.RcWork
			procSetWindowPos.Call(
				hwnd, 0,
				uintptr(wrk.Left), uintptr(wrk.Top),
				uintptr(wrk.Right-wrk.Left), uintptr(wrk.Bottom-wrk.Top),
				swpNoZOrder|swpFrameChanged,
			)
			w.maximized = true
			return true
		}
	}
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
	var r winRect
	procGetCursorPos.Call(uintptr(unsafe.Pointer(&pt)))
	procGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&r)))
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

	scale := w.dpiScale(hwnd)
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

	procSetWindowPos.Call(
		hwnd, 0,
		uintptr(r.Left), uintptr(r.Top),
		uintptr(r.Right-r.Left), uintptr(r.Bottom-r.Top),
		swpNoZOrder|swpNoActivate,
	)
}

func (w *winWindowCtrl) endResize() {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.resizing = false
	w.resizeEdge = ""
}
