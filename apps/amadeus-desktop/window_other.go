//go:build !windows

package main

import (
	"context"
	"sync"

	"github.com/wailsapp/wails/v2/pkg/runtime"
)

type winWindowCtrl struct {
	mu        sync.Mutex
	maximized bool
}

func (w *winWindowCtrl) maximize(ctx context.Context) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	if ctx != nil {
		runtime.WindowMaximise(ctx)
		w.maximized = true
	}
	return w.maximized
}

func (w *winWindowCtrl) toggleMaximize(ctx context.Context) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	if ctx == nil {
		return w.maximized
	}
	if w.maximized || runtime.WindowIsMaximised(ctx) {
		runtime.WindowUnmaximise(ctx)
		w.maximized = false
	} else {
		runtime.WindowMaximise(ctx)
		w.maximized = true
	}
	return w.maximized
}

func (w *winWindowCtrl) isMaximized(ctx context.Context) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	if ctx != nil {
		w.maximized = runtime.WindowIsMaximised(ctx)
	}
	return w.maximized
}

func (w *winWindowCtrl) beginResize(_ string)               {}
func (w *winWindowCtrl) updateResize()                      {}
func (w *winWindowCtrl) endResize()                         {}
func (w *winWindowCtrl) setMinSize(_, _ int)                {}
func (w *winWindowCtrl) scaleWindow(_, _ float64)           {}
func (w *winWindowCtrl) attachVisibilityHook(context.Context) {}
func (w *winWindowCtrl) cleanup()                           {}
