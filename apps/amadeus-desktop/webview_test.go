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

func TestPluginWebviewZoomAndCDPValidation(t *testing.T) {
	a := &App{}
	for _, z := range []float64{0, -1, 0.1, 5.1, 100} {
		if err := a.WebviewSetZoom("invalid", z); err == nil {
			t.Fatalf("accepted invalid zoom %v", z)
		}
	}
	if err := a.WebviewSetZoom("invalid", 1.25); err != errViewClosed {
		t.Fatalf("expected errViewClosed, got %v", err)
	}
	if _, err := a.WebviewGetZoom("invalid"); err != errViewClosed {
		t.Fatalf("expected errViewClosed, got %v", err)
	}
	for _, m := range []string{"", "123", "Page.eval()", "a b", "bad/method"} {
		if _, err := a.WebviewCDP("invalid", m, "{}"); err == nil {
			t.Fatalf("accepted invalid cdp method %q", m)
		}
		if err := a.WebviewCDPSubscribe("invalid", m); err == nil {
			t.Fatalf("accepted invalid cdp event %q", m)
		}
	}
	if _, err := a.WebviewCDP("invalid", "Page.captureScreenshot", "{not-json"); err == nil {
		t.Fatal("accepted invalid cdp json")
	}
	if _, err := a.WebviewCDP("invalid", "Page.captureScreenshot", ""); err != errViewClosed {
		t.Fatalf("expected errViewClosed, got %v", err)
	}
	if err := a.WebviewCDPSubscribe("invalid", "Network.requestWillBeSent"); err != errViewClosed {
		t.Fatalf("expected errViewClosed, got %v", err)
	}
}