//go:build darwin && cgo

package main

/*
#include <stdlib.h>
int amaAllowMediaCapture(const char *scheme, const char *host, int captureType);
int amaInstallDarwinMediaPermissions(void);
int amaWailsContextHandlesMediaPermission(void);
*/
import "C"

import (
	"testing"
	"unsafe"
)

func TestDarwinMediaCaptureDecision(t *testing.T) {
	cases := []struct {
		scheme      string
		host        string
		captureType int
		want        int
	}{
		{"wails", "wails", 1, 1},
		{"WAILS", "wails.localhost", 1, 1},
		{"http", "localhost", 1, 1},
		{"http", "127.0.0.1", 1, 1},
		{"wails", "wails", 0, 0},
		{"wails", "wails", 2, 0},
		{"https", "example.com", 1, 0},
		{"http", "192.168.1.10", 1, 0},
		{"", "localhost", 1, 0},
	}
	for _, tc := range cases {
		s := C.CString(tc.scheme)
		h := C.CString(tc.host)
		got := int(C.amaAllowMediaCapture(s, h, C.int(tc.captureType)))
		C.free(unsafe.Pointer(s))
		C.free(unsafe.Pointer(h))
		if got != tc.want {
			t.Errorf("amaAllowMediaCapture(%q, %q, %d) = %d, want %d", tc.scheme, tc.host, tc.captureType, got, tc.want)
		}
	}
}

func TestDarwinWailsContextMediaPermissionInstalled(t *testing.T) {
	if C.amaInstallDarwinMediaPermissions() != 1 {
		t.Fatal("amaInstallDarwinMediaPermissions() returned 0")
	}
	if C.amaWailsContextHandlesMediaPermission() != 1 {
		t.Fatal("WailsContext does not respond to requestMediaCapturePermissionForOrigin:")
	}
}
