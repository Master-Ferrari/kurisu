//go:build darwin && cgo

package main

/*
#cgo LDFLAGS: -framework Cocoa -framework WebKit
#include <stdlib.h>
int amaView(const char *key, const char *op, const char *value, const char *id, int x, int y, int w, int h);
double amaViewZoom(const char *key);
*/
import "C"

import (
	"errors"
	"fmt"
	"unsafe"
)

//export amadeusViewClosed
func amadeusViewClosed(token *C.char) {
	forgetView(C.GoString(token))
}

func (a *App) openPluginView(key, id, mode, address string) (viewDriver, error) {
	invoke := func(cmd viewCommand) error {
		switch cmd.op {
		case "cdp", "cdpSubscribe":
			return errors.New("CDP поддерживается только в WebView2 (Windows)")
		case "getZoom":
			token := C.CString(key)
			defer C.free(unsafe.Pointer(token))
			z := float64(C.amaViewZoom(token))
			if z <= 0 {
				return errViewClosed
			}
			if cmd.outZoom != nil {
				*cmd.outZoom = z
			}
			return nil
		case "setZoom":
			cmd.url = fmt.Sprintf("%.4f", cmd.zoom)
		}
		token, op, value, name := C.CString(key), C.CString(cmd.op), C.CString(cmd.url), C.CString(id)
		defer C.free(unsafe.Pointer(token))
		defer C.free(unsafe.Pointer(op))
		defer C.free(unsafe.Pointer(value))
		defer C.free(unsafe.Pointer(name))
		switch C.amaView(token, op, value, name, C.int(cmd.x), C.int(cmd.y), C.int(cmd.width), C.int(cmd.height)) {
		case 0:
			return nil
		case 1:
			return errViewClosed
		default:
			return errors.New("не удалось выполнить команду WKWebView")
		}
	}
	return invoke, invoke(viewCommand{op: mode, url: address})
}
