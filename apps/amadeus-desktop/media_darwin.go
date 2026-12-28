//go:build darwin && cgo

package main

/*
#cgo LDFLAGS: -framework Cocoa -framework WebKit
#include <stdlib.h>
int amaAllowMediaCapture(const char *scheme, const char *host, int captureType);
int amaInstallDarwinMediaPermissions(void);
int amaWailsContextHandlesMediaPermission(void);
*/
import "C"

import "unsafe"

func init() {
	C.amaInstallDarwinMediaPermissions()
}

func darwinAllowMediaCapture(scheme, host string, captureType int) bool {
	s := C.CString(scheme)
	h := C.CString(host)
	defer C.free(unsafe.Pointer(s))
	defer C.free(unsafe.Pointer(h))
	return C.amaAllowMediaCapture(s, h, C.int(captureType)) != 0
}

func darwinInstallMediaPermissions() bool {
	return C.amaInstallDarwinMediaPermissions() != 0
}

func darwinWailsContextHandlesMediaPermission() bool {
	return C.amaWailsContextHandlesMediaPermission() != 0
}
