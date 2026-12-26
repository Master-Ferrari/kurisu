//go:build windows

package main

import (
	"context"
	"os"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"unsafe"

	"github.com/wailsapp/go-webview2/pkg/edge"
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
	wmActivate              = 0x0006
	wmSetFocus              = 0x0007
	wmShowWindow            = 0x0018
	wmNcDestroy             = 0x0082
	wmSysCommand            = 0x0112
	wmDeferredFocus         = 0x8000 + 73
	scRestore               = 0xF120
	sizeRestored            = 0
	sizeMinimized           = 1
	sizeMaximized           = 2
	waInactive              = 0
	winSubclassID           = 0x414D4144 // "AMAD"
)

var (
	user32DLL                = syscall.NewLazyDLL("user32.dll")
	procEnumWindows          = user32DLL.NewProc("EnumWindows")
	procGetWindowPID         = user32DLL.NewProc("GetWindowThreadProcessId")
	procIsWindowVisible      = user32DLL.NewProc("IsWindowVisible")
	procIsZoomed             = user32DLL.NewProc("IsZoomed")
	procShowWindow           = user32DLL.NewProc("ShowWindow")
	procGetWindowRect        = user32DLL.NewProc("GetWindowRect")
	procGetClientRect        = user32DLL.NewProc("GetClientRect")
	procSetWindowPos         = user32DLL.NewProc("SetWindowPos")
	procPostMessageW         = user32DLL.NewProc("PostMessageW")
	procDefWindowProcW       = user32DLL.NewProc("DefWindowProcW")
	procGetFocus             = user32DLL.NewProc("GetFocus")
	procGetCursorPos         = user32DLL.NewProc("GetCursorPos")
	procMonitorFromWindow    = user32DLL.NewProc("MonitorFromWindow")
	procGetMonitorInfoW      = user32DLL.NewProc("GetMonitorInfoW")
	procGetDpiForWindow      = user32DLL.NewProc("GetDpiForWindow")
	comctl32DLL              = syscall.NewLazyDLL("comctl32.dll")
	procSetWindowSubclass    = comctl32DLL.NewProc("SetWindowSubclass")
	procDefSubclassProc      = comctl32DLL.NewProc("DefSubclassProc")
	procRemoveWindowSubclass = comctl32DLL.NewProc("RemoveWindowSubclass")

	mainWindowSubclasses sync.Map // hwnd (uintptr) -> *winWindowCtrl
	mainSubclassProcOnce sync.Once
	mainSubclassProcPtr  uintptr
)

type webviewVisibilityController interface {
	Hide() error
	Show() error
	Resize()
}

type winUIInvoker interface {
	Invoke(func())
}

type win32WindowOps struct {
	isZoomed        func(hwnd uintptr) bool
	isIconic        func(hwnd uintptr) bool
	isWindowVisible func(hwnd uintptr) bool
	showWindow      func(hwnd uintptr, cmd uintptr)
	sendSysRestore  func(hwnd uintptr)
	getWindowRect   func(hwnd uintptr) winRect
	getClientRect   func(hwnd uintptr) winRect
	setWindowPos    func(hwnd uintptr, r winRect, flags uintptr)
	postSize        func(hwnd uintptr, sizeType uintptr, w, h int32)
	postMessage     func(hwnd, msg, wParam, lParam uintptr) bool
	getFocus        func() uintptr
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
	isIconic: func(hwnd uintptr) bool {
		if hwnd == 0 {
			return false
		}
		ic, _, _ := procIsIconic.Call(hwnd)
		return ic != 0
	},
	isWindowVisible: func(hwnd uintptr) bool {
		if hwnd == 0 {
			return false
		}
		v, _, _ := procIsWindowVisible.Call(hwnd)
		return v != 0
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
	postMessage: func(hwnd, msg, wParam, lParam uintptr) bool {
		r, _, _ := procPostMessageW.Call(hwnd, msg, wParam, lParam)
		return r != 0
	},
	getFocus: func() uintptr {
		h, _, _ := procGetFocus.Call()
		return h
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

	// Visibility hook state is strictly decoupled from mu: mainWindowSubclassProc
	// runs on the Win32 UI thread while Wails binding goroutines may hold mu
	// across synchronous Win32 calls (SetWindowPos, ShowWindow, SendMessageW).
	visMu              sync.Mutex
	chromium           webviewVisibilityController
	invoker            winUIInvoker
	subclassInstalled  bool
	visShuttingDown    bool
	windowHidden       atomic.Bool
	focusPending       atomic.Bool
	onVisibilityChange func(hwnd uintptr, hidden bool)
	focusWebView       func(webviewVisibilityController) error
}

func (w *winWindowCtrl) winOps() win32WindowOps {
	if w.ops != nil {
		return *w.ops
	}
	return defaultWin32WindowOps
}

func (w *winWindowCtrl) isIconic(hwnd uintptr) bool {
	if w.ops != nil && w.ops.isIconic != nil {
		return w.ops.isIconic(hwnd)
	}
	return defaultWin32WindowOps.isIconic(hwnd)
}

func (w *winWindowCtrl) isWindowVisible(hwnd uintptr) bool {
	if w.ops != nil && w.ops.isWindowVisible != nil {
		return w.ops.isWindowVisible(hwnd)
	}
	return defaultWin32WindowOps.isWindowVisible(hwnd)
}

func (w *winWindowCtrl) postWindowMessage(hwnd, msg, wParam, lParam uintptr) bool {
	if w.ops != nil && w.ops.postMessage != nil {
		return w.ops.postMessage(hwnd, msg, wParam, lParam)
	}
	return defaultWin32WindowOps.postMessage(hwnd, msg, wParam, lParam)
}

func (w *winWindowCtrl) getFocus() uintptr {
	if w.ops != nil && w.ops.getFocus != nil {
		return w.ops.getFocus()
	}
	return defaultWin32WindowOps.getFocus()
}

func (w *winWindowCtrl) uiInvoker() winUIInvoker {
	w.visMu.Lock()
	defer w.visMu.Unlock()
	if w.visShuttingDown {
		return nil
	}
	return w.invoker
}

type chromiumControllerGetter interface {
	GetController() *edge.ICoreWebView2Controller
}

// moveChromiumFocusSafely calls MoveFocus directly on ICoreWebView2Controller
// instead of go-webview2's Chromium.Focus(), which terminates the entire
// process with os.Exit(1) on any transient COM error (such as
// RPC_E_CANTCALLOUT_ININPUTSYNCCALL when a modal file picker closes).
func moveChromiumFocusSafely(ctrl webviewVisibilityController) error {
	if !isChromiumControllerReady(ctrl) {
		return nil
	}
	getter, ok := ctrl.(chromiumControllerGetter)
	if !ok {
		return nil
	}
	inner := getter.GetController()
	if inner == nil {
		return nil
	}
	return inner.MoveFocus(edge.COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC)
}

func readUnexportedField(v reflect.Value, name string) (any, bool) {
	if !v.IsValid() || v.Kind() != reflect.Struct {
		return nil, false
	}
	field := v.FieldByName(name)
	if !field.IsValid() || !field.CanAddr() {
		return nil, false
	}
	if (field.Kind() == reflect.Ptr || field.Kind() == reflect.Interface) && field.IsNil() {
		return nil, false
	}
	return reflect.NewAt(field.Type(), unsafe.Pointer(field.UnsafeAddr())).Elem().Interface(), true
}

func extractWailsWindowsHost(ctx context.Context) (webviewVisibilityController, winUIInvoker, uintptr) {
	if ctx == nil {
		return nil, nil, 0
	}
	fe := ctx.Value("frontend")
	if fe == nil {
		return nil, nil, 0
	}
	v := reflect.ValueOf(fe)
	if v.Kind() != reflect.Ptr || v.IsNil() {
		return nil, nil, 0
	}
	elem := v.Elem()
	if elem.Kind() != reflect.Struct {
		return nil, nil, 0
	}
	rawChromium, ok := readUnexportedField(elem, "chromium")
	if !ok {
		return nil, nil, 0
	}
	chromium, ok := rawChromium.(webviewVisibilityController)
	if !ok {
		return nil, nil, 0
	}
	rawMainWindow, ok := readUnexportedField(elem, "mainWindow")
	if !ok {
		return nil, nil, 0
	}
	invoker, ok := rawMainWindow.(winUIInvoker)
	if !ok {
		return nil, nil, 0
	}
	var hwnd uintptr
	if handleMethod := reflect.ValueOf(rawMainWindow).MethodByName("Handle"); handleMethod.IsValid() && handleMethod.Type().NumIn() == 0 && handleMethod.Type().NumOut() == 1 {
		res := handleMethod.Call(nil)[0]
		if res.Kind() == reflect.Uintptr {
			hwnd = uintptr(res.Uint())
		}
	}
	return chromium, invoker, hwnd
}

func isChromiumControllerReady(ctrl webviewVisibilityController) bool {
	if ctrl == nil {
		return false
	}
	v := reflect.ValueOf(ctrl)
	if v.Kind() == reflect.Ptr {
		if v.IsNil() {
			return false
		}
		if elem := v.Elem(); elem.Kind() == reflect.Struct {
			if f := elem.FieldByName("shuttingDown"); f.IsValid() && f.Kind() == reflect.Bool && f.Bool() {
				return false
			}
		}
	}
	if m := v.MethodByName("GetController"); m.IsValid() && m.Type().NumIn() == 0 && m.Type().NumOut() == 1 {
		res := m.Call(nil)[0]
		if res.Kind() == reflect.Ptr || res.Kind() == reflect.Interface {
			return !res.IsNil()
		}
	}
	return true
}

func mainWindowSubclassProc(hwnd, msg, wParam, lParam, uIdSubclass, _ uintptr) uintptr {
	// Intercept WM_SETFOCUS before Wails' winc generalWndProc can run
	// Chromium.Focus() synchronously inside an input-synchronous SendMessage
	// (e.g. when a WebView2 modal file picker closes and returns focus to the
	// main window). Calling MoveFocus synchronously during an input-sync call
	// fails with RPC_E_CANTCALLOUT_ININPUTSYNCCALL and go-webview2 calls os.Exit(1).
	if msg == wmSetFocus {
		if val, ok := mainWindowSubclasses.Load(hwnd); ok {
			if val.(*winWindowCtrl).handleSetFocus(hwnd) {
				ret, _, _ := procDefWindowProcW.Call(hwnd, msg, wParam, lParam)
				return ret
			}
		}
	}
	if msg == wmDeferredFocus {
		if val, ok := mainWindowSubclasses.Load(hwnd); ok {
			val.(*winWindowCtrl).runDeferredFocus(hwnd)
		}
		return 0
	}
	ret, _, _ := procDefSubclassProc.Call(hwnd, msg, wParam, lParam)
	val, ok := mainWindowSubclasses.Load(hwnd)
	if msg == wmNcDestroy {
		procRemoveWindowSubclass.Call(hwnd, mainSubclassProcPtr, uIdSubclass)
		mainWindowSubclasses.Delete(hwnd)
		if ok {
			ctrl := val.(*winWindowCtrl)
			ctrl.visMu.Lock()
			ctrl.visShuttingDown = true
			ctrl.subclassInstalled = false
			ctrl.invoker = nil
			ctrl.visMu.Unlock()
		}
		return ret
	}
	if ok {
		val.(*winWindowCtrl).handleWindowMessage(hwnd, msg, wParam, lParam)
	}
	return ret
}

func (w *winWindowCtrl) handleSetFocus(hwnd uintptr) bool {
	w.visMu.Lock()
	active := !w.visShuttingDown && w.chromium != nil
	w.visMu.Unlock()
	if !active {
		return false
	}
	if w.focusPending.CompareAndSwap(false, true) {
		if !w.postWindowMessage(hwnd, wmDeferredFocus, 0, 0) {
			w.focusPending.Store(false)
		}
	}
	return true
}

func (w *winWindowCtrl) runDeferredFocus(hwnd uintptr) {
	w.focusPending.Store(false)
	if hwnd == 0 || w.windowHidden.Load() {
		return
	}
	w.visMu.Lock()
	if w.visShuttingDown || w.chromium == nil {
		w.visMu.Unlock()
		return
	}
	chromium := w.chromium
	focusFn := w.focusWebView
	w.visMu.Unlock()

	if w.isIconic(hwnd) || !w.isWindowVisible(hwnd) {
		return
	}
	// Only transfer focus into the main WebView2 if focus still rests on the
	// top-level frame itself; never steal focus back from an embedded plugin
	// WebView2 or a modal dialog.
	if w.getFocus() != hwnd {
		return
	}
	if !isChromiumControllerReady(chromium) {
		return
	}
	if focusFn == nil {
		focusFn = moveChromiumFocusSafely
	}
	_ = focusFn(chromium)
}

func (w *winWindowCtrl) attachVisibilityHook(ctx context.Context) {
	chromium, invoker, hwnd := extractWailsWindowsHost(ctx)
	if chromium == nil || invoker == nil {
		return
	}
	w.mu.Lock()
	if hwnd == 0 {
		hwnd = w.findHWND()
	} else {
		w.hwnd = hwnd
	}
	w.mu.Unlock()
	if hwnd == 0 {
		return
	}

	w.visMu.Lock()
	if w.visShuttingDown {
		w.visMu.Unlock()
		return
	}
	w.chromium = chromium
	w.invoker = invoker
	if w.onVisibilityChange == nil {
		w.onVisibilityChange = setEmbeddedViewsHostHidden
	}
	if w.subclassInstalled {
		w.visMu.Unlock()
		return
	}
	w.visMu.Unlock()

	invoker.Invoke(func() {
		w.installSubclassOnUIThread(hwnd)
	})
}

func (w *winWindowCtrl) installSubclassOnUIThread(hwnd uintptr) {
	if hwnd == 0 {
		return
	}
	w.visMu.Lock()
	if w.visShuttingDown || w.subclassInstalled {
		w.visMu.Unlock()
		return
	}
	if procSetWindowSubclass.Find() != nil || procDefSubclassProc.Find() != nil || procRemoveWindowSubclass.Find() != nil {
		w.visMu.Unlock()
		return
	}
	mainSubclassProcOnce.Do(func() {
		mainSubclassProcPtr = syscall.NewCallback(mainWindowSubclassProc)
	})
	mainWindowSubclasses.Store(hwnd, w)
	r, _, _ := procSetWindowSubclass.Call(hwnd, mainSubclassProcPtr, winSubclassID, 0)
	if r == 0 {
		mainWindowSubclasses.Delete(hwnd)
		w.visMu.Unlock()
		return
	}
	w.subclassInstalled = true
	w.visMu.Unlock()

	if w.isIconic(hwnd) || !w.isWindowVisible(hwnd) {
		w.applyWebViewHidden(hwnd, true)
	}
}

func (w *winWindowCtrl) handleWindowMessage(hwnd, msg, wParam, lParam uintptr) {
	switch msg {
	case wmSize:
		switch wParam {
		case sizeMinimized:
			w.applyWebViewHidden(hwnd, true)
		case sizeRestored, sizeMaximized:
			if w.windowHidden.Load() && !w.isIconic(hwnd) && w.isWindowVisible(hwnd) {
				w.applyWebViewHidden(hwnd, false)
			}
		}
	case wmShowWindow:
		if lParam == 0 {
			if wParam == 0 {
				w.applyWebViewHidden(hwnd, true)
			} else if w.windowHidden.Load() && !w.isIconic(hwnd) {
				w.applyWebViewHidden(hwnd, false)
			}
		}
	case wmActivate:
		if wParam&0xffff != waInactive && w.windowHidden.Load() && !w.isIconic(hwnd) && w.isWindowVisible(hwnd) {
			w.applyWebViewHidden(hwnd, false)
		}
	}
}

func (w *winWindowCtrl) applyWebViewHidden(hwnd uintptr, hidden bool) {
	if w.windowHidden.Load() == hidden {
		return
	}
	w.visMu.Lock()
	if w.visShuttingDown || w.windowHidden.Load() == hidden {
		w.visMu.Unlock()
		return
	}
	w.windowHidden.Store(hidden)
	chromium := w.chromium
	onChange := w.onVisibilityChange
	w.visMu.Unlock()

	if chromium != nil && isChromiumControllerReady(chromium) {
		if hidden {
			if err := chromium.Hide(); err != nil {
				w.visMu.Lock()
				if !w.visShuttingDown {
					w.windowHidden.Store(false)
				}
				w.visMu.Unlock()
				return
			}
		} else {
			if err := chromium.Show(); err != nil {
				w.visMu.Lock()
				if !w.visShuttingDown {
					w.windowHidden.Store(true)
				}
				w.visMu.Unlock()
				return
			}
			chromium.Resize()
		}
	}
	if onChange != nil {
		onChange(hwnd, hidden)
	}
}

func (w *winWindowCtrl) isMinimizedHidden() bool {
	return w.windowHidden.Load()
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
	w.visMu.Lock()
	w.visShuttingDown = true
	w.invoker = nil
	w.visMu.Unlock()

	w.mu.Lock()
	hwnd := w.hwnd
	w.mu.Unlock()
	if hwnd != 0 {
		mainWindowSubclasses.Delete(hwnd)
	}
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
