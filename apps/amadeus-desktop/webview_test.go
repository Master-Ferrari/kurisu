package main

import "testing"

func TestPluginWebviewBoundary(t *testing.T) {
	a := &App{}
	for _, address := range []string{"file:///tmp/demo", "javascript:void(0)", "https://", "//example.org", "https://a:b@example.org", "https://example.org\x00", "data:text/plain,hello"} {
		if _, err := a.WebviewCreate("demo", "window", address); err != errViewURL {
			t.Fatalf("accepted %q", address)
		}
		if err := a.WebviewCommand("invalid", "navigate", address, 0, 0, 0, 0); err != errViewURL {
			t.Fatal(address)
		}
	}
	if !validViewURL("https://example.org/doc?q=go#test") {
		t.Fatal("valid https address rejected")
	}
	if err := a.WebviewCommand("invalid", "destroy", "", 0, 0, 0, 0); err != nil {
		t.Fatal(err)
	}
	if err := a.WebviewCommand("invalid", "reload", "", 0, 0, 0, 0); err != errViewClosed {
		t.Fatal("unknown handle accepted")
	}
}
