//go:build windows

package main

import (
	"context"
	"testing"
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
