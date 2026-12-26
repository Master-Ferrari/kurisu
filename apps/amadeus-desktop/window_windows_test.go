//go:build windows

package main

import (
	"context"
	"errors"
	"testing"
	"time"
)

func TestDefaultRestoredRectFitsWorkAreaAcrossDPI(t *testing.T) {
	cases := []struct {
		name  string
		wrk   winRect
		scale float64
		minW  int32
		minH  int32
	}{
		{"1080p_100pct", winRect{0, 0, 1920, 1032}, 1.0, 420, 460},
		{"1080p_125pct", winRect{0, 0, 1920, 1020}, 1.25, 525, 575},
		{"1080p_150pct", winRect{0, 0, 1920, 1008}, 1.5, 630, 690},
		{"laptop_1366x768", winRect{0, 0, 1366, 728}, 1.0, 420, 460},
		{"secondary_left_monitor", winRect{-1920, 0, 0, 1040}, 1.25, 525, 575},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r := defaultRestoredRect(tc.wrk, tc.scale, tc.minW, tc.minH)
			if r.Left < tc.wrk.Left || r.Top < tc.wrk.Top || r.Right > tc.wrk.Right || r.Bottom > tc.wrk.Bottom {
				t.Fatalf("rect %+v escapes work area %+v", r, tc.wrk)
			}
			if r.Right-r.Left < tc.minW || r.Bottom-r.Top < tc.minH {
				t.Fatalf("rect %+v smaller than min %dx%d", r, tc.minW, tc.minH)
			}
			if rectMatchesWorkArea(r, tc.wrk) {
				t.Fatalf("restored rect %+v should be visibly smaller than work area %+v", r, tc.wrk)
			}
		})
	}
}

func TestToggleMaximizeClearsZoomBeforeResizeAndNudgesWebView(t *testing.T) {
	wrk := winRect{Left: 0, Top: 0, Right: 1920, Bottom: 1032}
	zoomed := true
	winR := wrk
	clientR := winRect{Left: 0, Top: 0, Right: 1920, Bottom: 1032}
	var events []string
	var lastPostedW, lastPostedH int32
	var lastPostedType uintptr

	ops := &win32WindowOps{
		isZoomed: func(uintptr) bool { return zoomed },
		showWindow: func(_ uintptr, cmd uintptr) {
			switch cmd {
			case swMaximize:
				events = append(events, "show:maximize")
				zoomed = true
				winR = wrk
				clientR = winRect{Right: wrk.Right - wrk.Left, Bottom: wrk.Bottom - wrk.Top}
			case swRestore, swShowNormal:
				events = append(events, "show:restore")
				zoomed = false
			}
		},
		sendSysRestore: func(uintptr) {
			events = append(events, "sys:restore")
			zoomed = false
			winR = winRect{Left: 100, Top: 80, Right: 1380, Bottom: 920}
			clientR = winRect{Right: 1280, Bottom: 841}
		},
		getWindowRect: func(uintptr) winRect { return winR },
		getClientRect: func(uintptr) winRect { return clientR },
		setWindowPos: func(_ uintptr, r winRect, _ uintptr) {
			if zoomed {
				t.Errorf("SetWindowPos called while WS_MAXIMIZE is still active; Wails WM_NCCALCSIZE would pin client rect to work area")
			}
			events = append(events, "setWindowPos")
			winR = r
			// Matches Wails frameless non-maximized WM_NCCALCSIZE (+1px bottom).
			clientR = winRect{Right: r.Right - r.Left, Bottom: (r.Bottom - r.Top) + 1}
		},
		postSize: func(_ uintptr, sizeType uintptr, w, h int32) {
			events = append(events, "postSize")
			lastPostedType = sizeType
			lastPostedW = w
			lastPostedH = h
		},
		monitorWorkArea: func(uintptr) (winRect, bool) { return wrk, true },
		dpiScale:        func(uintptr) float64 { return 1.0 },
	}

	ctrl := &winWindowCtrl{hwnd: 1, ops: ops}

	// Simulate startup maximize (WindowStartState: options.Maximised + domReady).
	if !ctrl.maximize(context.Background()) {
		t.Fatalf("expected maximize() to report true")
	}

	// Press (❐) to unmaximize.
	events = nil
	if ctrl.toggleMaximize(context.Background()) {
		t.Fatalf("expected toggleMaximize() from maximized to return false")
	}
	if zoomed {
		t.Fatalf("expected WS_MAXIMIZE to be cleared")
	}
	if len(events) < 3 || events[0] != "sys:restore" || events[1] != "setWindowPos" || events[2] != "postSize" {
		t.Fatalf("unexpected unmaximize call sequence: %v", events)
	}
	wantW := winR.Right - winR.Left
	wantH := (winR.Bottom - winR.Top) + 1
	if lastPostedType != sizeRestored || lastPostedW != wantW || lastPostedH != wantH {
		t.Fatalf("postSize got (%d, %dx%d), want (%d, %dx%d)", lastPostedType, lastPostedW, lastPostedH, sizeRestored, wantW, wantH)
	}

	// User resizes window manually to 900x640, then maximizes (□), then restores (❐).
	winR = winRect{Left: 50, Top: 40, Right: 950, Bottom: 680}
	clientR = winRect{Right: 900, Bottom: 641}
	events = nil
	if !ctrl.toggleMaximize(context.Background()) {
		t.Fatalf("expected toggleMaximize() to maximize")
	}
	if !zoomed || lastPostedType != sizeMaximized || lastPostedW != 1920 || lastPostedH != 1032 {
		t.Fatalf("maximize state mismatch: zoomed=%v post=(%d,%dx%d)", zoomed, lastPostedType, lastPostedW, lastPostedH)
	}

	events = nil
	if ctrl.toggleMaximize(context.Background()) {
		t.Fatalf("expected second unmaximize to return false")
	}
	if winR != (winRect{Left: 50, Top: 40, Right: 950, Bottom: 680}) {
		t.Fatalf("expected saved manual rect to be restored, got %+v", winR)
	}
	if lastPostedType != sizeRestored || lastPostedW != 900 || lastPostedH != 641 {
		t.Fatalf("expected WebView size sync to 900x641, got (%d,%dx%d)", lastPostedType, lastPostedW, lastPostedH)
	}
}

type fakeHWND uintptr

type fakeChromiumController struct {
	events       []string
	controller   *int
	shuttingDown bool
	hideErr      error
	showErr      error
	onShow       func()
	onResize     func()
}

func (f *fakeChromiumController) Hide() error {
	f.events = append(f.events, "hide")
	return f.hideErr
}

func (f *fakeChromiumController) Show() error {
	f.events = append(f.events, "show")
	if f.showErr != nil {
		return f.showErr
	}
	if f.onShow != nil {
		f.onShow()
	}
	return nil
}

func (f *fakeChromiumController) Resize() {
	f.events = append(f.events, "resize")
	if f.onResize != nil {
		f.onResize()
	}
}

func (f *fakeChromiumController) GetController() *int {
	return f.controller
}

type fakeMainWindow struct {
	hwnd    fakeHWND
	invoked int
}

func (f *fakeMainWindow) Handle() fakeHWND { return f.hwnd }
func (f *fakeMainWindow) Invoke(fn func()) {
	f.invoked++
	fn()
}

type fakeWailsFrontend struct {
	chromium   *fakeChromiumController
	mainWindow *fakeMainWindow
}

func TestExtractWailsWindowsHostAndReadiness(t *testing.T) {
	if c, inv, h := extractWailsWindowsHost(nil); c != nil || inv != nil || h != 0 {
		t.Fatalf("expected nil host for nil ctx")
	}
	if c, inv, h := extractWailsWindowsHost(context.Background()); c != nil || inv != nil || h != 0 {
		t.Fatalf("expected nil host for empty ctx")
	}

	token := 1
	ch := &fakeChromiumController{controller: &token}
	mw := &fakeMainWindow{hwnd: 0x1234}
	fe := &fakeWailsFrontend{chromium: ch, mainWindow: mw}
	ctx := context.WithValue(context.Background(), "frontend", fe)

	gotChromium, gotInvoker, gotHWND := extractWailsWindowsHost(ctx)
	if gotChromium != ch || gotInvoker != mw || gotHWND != 0x1234 {
		t.Fatalf("unexpected extracted host: chromium=%v invoker=%v hwnd=%#x", gotChromium, gotInvoker, gotHWND)
	}
	if !isChromiumControllerReady(gotChromium) {
		t.Fatalf("expected controller to be ready")
	}
	ch.controller = nil
	if isChromiumControllerReady(gotChromium) {
		t.Fatalf("expected nil controller to be not ready")
	}
	ch.controller = &token
	ch.shuttingDown = true
	if isChromiumControllerReady(gotChromium) {
		t.Fatalf("expected shuttingDown controller to be not ready")
	}
}

func TestWindowVisibilityOnMinimizeRestoreAndReentrancy(t *testing.T) {
	token := 1
	ch := &fakeChromiumController{controller: &token}
	iconic := false
	visible := true
	var pluginStates []bool

	ctrl := &winWindowCtrl{
		hwnd:     0xBEEF,
		chromium: ch,
		ops: &win32WindowOps{
			isIconic:        func(uintptr) bool { return iconic },
			isWindowVisible: func(uintptr) bool { return visible },
		},
		onVisibilityChange: func(_ uintptr, hidden bool) {
			pluginStates = append(pluginStates, hidden)
		},
	}

	// Simulate re-entrant WM_SIZE during Show()/Resize() to ensure no deadlock or duplicate call.
	ch.onShow = func() {
		ctrl.handleWindowMessage(0xBEEF, wmSize, sizeRestored, 0)
	}

	// Minimize -> Hide WebView2 and notify embedded views.
	iconic = true
	ctrl.handleWindowMessage(0xBEEF, wmSize, sizeMinimized, 0)
	// Duplicate minimize is a no-op.
	ctrl.handleWindowMessage(0xBEEF, wmSize, sizeMinimized, 0)
	if !ctrl.isMinimizedHidden() {
		t.Fatalf("expected windowHidden=true after SIZE_MINIMIZED")
	}
	if len(ch.events) != 1 || ch.events[0] != "hide" {
		t.Fatalf("unexpected chromium events after minimize: %v", ch.events)
	}
	if len(pluginStates) != 1 || !pluginStates[0] {
		t.Fatalf("unexpected plugin visibility states: %v", pluginStates)
	}

	// SIZE_RESTORED while still iconic must not prematurely show.
	ctrl.handleWindowMessage(0xBEEF, wmSize, sizeRestored, 0)
	if !ctrl.isMinimizedHidden() || len(ch.events) != 1 {
		t.Fatalf("should stay hidden while iconic, events=%v", ch.events)
	}

	// Restore -> Show + Resize WebView2 once (re-entrant WM_SIZE ignored).
	iconic = false
	ctrl.handleWindowMessage(0xBEEF, wmSize, sizeRestored, 0)
	if ctrl.isMinimizedHidden() {
		t.Fatalf("expected windowHidden=false after SIZE_RESTORED")
	}
	if len(ch.events) != 3 || ch.events[1] != "show" || ch.events[2] != "resize" {
		t.Fatalf("unexpected chromium events after restore: %v", ch.events)
	}
	if len(pluginStates) != 2 || pluginStates[1] {
		t.Fatalf("unexpected plugin visibility states after restore: %v", pluginStates)
	}

	// WM_SHOWWINDOW hide (e.g. tray) -> Hide; WM_ACTIVATE safety net -> Show + Resize.
	visible = false
	ctrl.handleWindowMessage(0xBEEF, wmShowWindow, 0, 0)
	if !ctrl.isMinimizedHidden() || len(ch.events) != 4 || ch.events[3] != "hide" {
		t.Fatalf("expected hide on WM_SHOWWINDOW(FALSE), events=%v", ch.events)
	}
	visible = true
	ctrl.handleWindowMessage(0xBEEF, wmActivate, 1, 0)
	if ctrl.isMinimizedHidden() || len(ch.events) != 6 || ch.events[4] != "show" || ch.events[5] != "resize" {
		t.Fatalf("expected WM_ACTIVATE safety net to restore visibility, events=%v", ch.events)
	}

	// Error rollback allows subsequent retry.
	ch.hideErr = errors.New("busy")
	iconic = true
	ctrl.handleWindowMessage(0xBEEF, wmSize, sizeMinimized, 0)
	if ctrl.isMinimizedHidden() {
		t.Fatalf("expected windowHidden to roll back on Hide error")
	}
	ch.hideErr = nil
	ctrl.handleWindowMessage(0xBEEF, wmSize, sizeMinimized, 0)
	if !ctrl.isMinimizedHidden() {
		t.Fatalf("expected retry Hide to succeed")
	}

	// After cleanup(), further messages must not touch chromium.
	before := len(ch.events)
	ctrl.cleanup()
	iconic = false
	ctrl.handleWindowMessage(0xBEEF, wmSize, sizeRestored, 0)
	if len(ch.events) != before {
		t.Fatalf("expected no chromium calls after cleanup(), got %v", ch.events[before:])
	}
}

func TestResizeAndMaximizeDoNotDeadlockWithSubclassMessages(t *testing.T) {
	token := 1
	ch := &fakeChromiumController{controller: &token}
	wrk := winRect{Left: 0, Top: 0, Right: 1920, Bottom: 1032}
	winR := winRect{Left: 100, Top: 80, Right: 1380, Bottom: 920}
	zoomed := false
	iconic := false

	var ctrl *winWindowCtrl
	dispatchSyncOnUIThread := func(hwnd, msg, wp, lp uintptr) {
		done := make(chan struct{})
		go func() {
			ctrl.handleWindowMessage(hwnd, msg, wp, lp)
			close(done)
		}()
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Fatalf("deadlock: subclass message (%#x, wp=%d) blocked while winWindowCtrl.mu was held", msg, wp)
		}
	}

	ctrl = &winWindowCtrl{
		hwnd:     0xCAFE,
		chromium: ch,
		ops: &win32WindowOps{
			isZoomed:        func(uintptr) bool { return zoomed },
			isIconic:        func(uintptr) bool { return iconic },
			isWindowVisible: func(uintptr) bool { return true },
			showWindow: func(hwnd uintptr, cmd uintptr) {
				switch cmd {
				case swMaximize:
					zoomed = true
					iconic = false
					winR = wrk
					dispatchSyncOnUIThread(hwnd, wmSize, sizeMaximized, 0)
				case swRestore, swShowNormal:
					zoomed = false
					iconic = false
					dispatchSyncOnUIThread(hwnd, wmSize, sizeRestored, 0)
				}
			},
			sendSysRestore: func(hwnd uintptr) {
				zoomed = false
				iconic = false
				dispatchSyncOnUIThread(hwnd, wmSize, sizeRestored, 0)
			},
			getWindowRect: func(uintptr) winRect { return winR },
			getClientRect: func(uintptr) winRect {
				return winRect{Right: winR.Right - winR.Left, Bottom: winR.Bottom - winR.Top}
			},
			setWindowPos: func(hwnd uintptr, r winRect, _ uintptr) {
				winR = r
				dispatchSyncOnUIThread(hwnd, wmSize, sizeRestored, 0)
			},
			postSize:        func(uintptr, uintptr, int32, int32) {},
			monitorWorkArea: func(uintptr) (winRect, bool) { return wrk, true },
			dpiScale:        func(uintptr) float64 { return 1.0 },
		},
	}

	// Grow (windowed -> maximized) and shrink (maximized -> windowed).
	if !ctrl.toggleMaximize(context.Background()) {
		t.Fatalf("expected toggleMaximize to maximize without deadlock")
	}
	if ctrl.toggleMaximize(context.Background()) {
		t.Fatalf("expected toggleMaximize to restore without deadlock")
	}

	// Manual resize path (beginResize + updateResize -> SetWindowPos -> synchronous WM_SIZE).
	ctrl.beginResize("e")
	ctrl.updateResize()
	ctrl.endResize()

	// Scale and min-size paths.
	ctrl.setMinSize(700, 500)
	ctrl.scaleWindow(1.0, 1.1)

	// Minimize, then maximize while windowHidden==true to exercise visMu + Show/Resize while mu is held.
	iconic = true
	ctrl.handleWindowMessage(0xCAFE, wmSize, sizeMinimized, 0)
	if !ctrl.isMinimizedHidden() {
		t.Fatalf("expected windowHidden=true after minimize")
	}
	if !ctrl.toggleMaximize(context.Background()) {
		t.Fatalf("expected toggleMaximize from minimized to succeed without deadlock")
	}
	if ctrl.isMinimizedHidden() {
		t.Fatalf("expected windowHidden=false after maximize from minimized")
	}
}

func TestDeferredSetFocusSafetyAndCoalescing(t *testing.T) {
	token := 1
	ch := &fakeChromiumController{controller: &token}
	const mainHWND uintptr = 0x1001
	const childHWND uintptr = 0x2002

	var posted []uintptr
	focusedHWND := mainHWND
	iconic := false
	visible := true
	focusCalls := 0
	var focusErr error

	ctrl := &winWindowCtrl{
		hwnd:     mainHWND,
		chromium: ch,
		ops: &win32WindowOps{
			isIconic:        func(uintptr) bool { return iconic },
			isWindowVisible: func(uintptr) bool { return visible },
			postMessage: func(hwnd, msg, _, _ uintptr) bool {
				if hwnd == mainHWND {
					posted = append(posted, msg)
				}
				return true
			},
			getFocus: func() uintptr { return focusedHWND },
		},
		focusWebView: func(webviewVisibilityController) error {
			focusCalls++
			return focusErr
		},
	}

	// Multiple WM_SETFOCUS bursts coalesce into a single deferred focus post.
	if !ctrl.handleSetFocus(mainHWND) {
		t.Fatalf("expected handleSetFocus to intercept WM_SETFOCUS when chromium is attached")
	}
	if !ctrl.handleSetFocus(mainHWND) {
		t.Fatalf("expected second handleSetFocus to intercept WM_SETFOCUS")
	}
	if len(posted) != 1 || posted[0] != wmDeferredFocus {
		t.Fatalf("expected single wmDeferredFocus post, got %v", posted)
	}
	if focusCalls != 0 {
		t.Fatalf("expected MoveFocus not to run synchronously inside WM_SETFOCUS")
	}

	// When focus has already moved to an embedded plugin WebView2 child HWND
	// (e.g. after a file picker closes), do not steal focus back to host WebView2.
	focusedHWND = childHWND
	ctrl.runDeferredFocus(mainHWND)
	if focusCalls != 0 {
		t.Fatalf("expected deferred focus to skip when child HWND owns focus, got %d calls", focusCalls)
	}

	// When focus rests on mainHWND, deferred focus transfers to WebView2 and
	// swallows transient COM errors instead of crashing.
	focusedHWND = mainHWND
	focusErr = errors.New("RPC_E_CANTCALLOUT_ININPUTSYNCCALL")
	if !ctrl.handleSetFocus(mainHWND) {
		t.Fatalf("expected handleSetFocus to re-arm after runDeferredFocus")
	}
	if len(posted) != 2 {
		t.Fatalf("expected second wmDeferredFocus post after reset, got %d", len(posted))
	}
	ctrl.runDeferredFocus(mainHWND)
	if focusCalls != 1 {
		t.Fatalf("expected deferred focus to invoke MoveFocus once, got %d", focusCalls)
	}

	// Hidden/minimized or shutting down must skip MoveFocus.
	iconic = true
	ctrl.runDeferredFocus(mainHWND)
	if focusCalls != 1 {
		t.Fatalf("expected iconic window to skip MoveFocus, got %d", focusCalls)
	}
	iconic = false
	ctrl.cleanup()
	if ctrl.handleSetFocus(mainHWND) {
		t.Fatalf("expected handleSetFocus to stop intercepting after cleanup()")
	}
	ctrl.runDeferredFocus(mainHWND)
	if focusCalls != 1 {
		t.Fatalf("expected cleanup() to prevent further MoveFocus calls, got %d", focusCalls)
	}
}

func TestWindowCtrlUIInvokerLifecycle(t *testing.T) {
	mw := &fakeMainWindow{hwnd: 0x4242}
	ctrl := &winWindowCtrl{invoker: mw}
	if ctrl.uiInvoker() != mw {
		t.Fatalf("expected uiInvoker to return attached invoker")
	}
	ctrl.cleanup()
	if ctrl.uiInvoker() != nil {
		t.Fatalf("expected uiInvoker to be nil after cleanup()")
	}
}
