//go:build darwin && cgo

package main

import "testing"

func TestDarwinMediaCaptureDecision(t *testing.T) {
	cases := []struct {
		scheme      string
		host        string
		captureType int
		want        bool
	}{
		{"wails", "wails", 1, true},
		{"WAILS", "wails.localhost", 1, true},
		{"http", "localhost", 1, true},
		{"http", "127.0.0.1", 1, true},
		{"wails", "wails", 0, false},
		{"wails", "wails", 2, false},
		{"https", "example.com", 1, false},
		{"http", "192.168.1.10", 1, false},
		{"", "localhost", 1, false},
	}
	for _, tc := range cases {
		if got := darwinAllowMediaCapture(tc.scheme, tc.host, tc.captureType); got != tc.want {
			t.Errorf("darwinAllowMediaCapture(%q, %q, %d) = %v, want %v", tc.scheme, tc.host, tc.captureType, got, tc.want)
		}
	}
}

func TestDarwinMediaPermissionInstallMechanism(t *testing.T) {
	if !darwinTestInstallMediaPermissionOnDummy() {
		t.Fatal("failed to install WKUIDelegate media capture method onto ObjC target class")
	}
}

func TestDarwinWailsContextMediaPermissionInstalled(t *testing.T) {
	if !darwinWailsContextPresent() {
		t.Skip("WailsContext is only linked in desktop/production Wails builds")
	}
	if !darwinInstallMediaPermissions() {
		t.Fatal("darwinInstallMediaPermissions() returned false")
	}
	if !darwinWailsContextHandlesMediaPermission() {
		t.Fatal("WailsContext does not respond to requestMediaCapturePermissionForOrigin:")
	}
}
