//go:build darwin && cgo

package main

/*
#cgo LDFLAGS: -framework Cocoa -framework WebKit
int amaInstallDarwinMediaPermissions(void);
*/
import "C"

func init() {
	C.amaInstallDarwinMediaPermissions()
}
