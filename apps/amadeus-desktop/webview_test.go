package main

import (
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
)

func TestPluginWebviewBoundary(t *testing.T) {
	a := &App{}
	blocked := []string{
		"file:///tmp/demo",
		"javascript:void(0)",
		"https://",
		"//example.org",
		"https://a:b@example.org",
		"https://example.org\x00",
		"data:text/plain,hello",
		"http://169.254.169.254/latest/meta-data/",
		"https://169.254.169.254/",
		"http://169.254.0.1/",
		"http://0.0.0.0/",
		"http://0.1.2.3:8080/",
		"http://[fe80::1]/",
		"https://[febf::1234]/",
		"http://[fd00:ec2::254]/latest/meta-data/",
		"http://[fd00:0ec2:0:0:0:0:0:0254]/",
		"http://[::]/",
		"http://[::ffff:169.254.169.254]/",
		"http://[::ffff:a9fe:a9fe]/",
		"http://[::ffff:0.0.0.0]/",
		"http://[64:ff9b::169.254.169.254]/",
		"http://2852039166/",
		"http://2130706433/",
		"http://0xa9fea9fe/",
		"http://0x7f000001/",
		"http://0x7f.0.0.1/",
		"http://0xa9.0xfe.0xa9.0xfe/",
		"http://0177.0.0.1/",
		"http://0251.0376.0251.0376/",
		"http://127.1/",
		"http://169.254.43518/",
		"http://127.0.0.1./",
		"http://169.254.169.254./",
	}
	for _, address := range blocked {
		if _, err := a.WebviewCreate("demo", "window", address); err != errViewURL {
			t.Fatalf("WebviewCreate accepted blocked URL %q: err=%v", address, err)
		}
		if err := a.WebviewCommand("invalid", "navigate", address, 0, 0, 0, 0); err != errViewURL {
			t.Fatalf("WebviewCommand accepted blocked URL %q: err=%v", address, err)
		}
	}
	if !validViewURL("https://example.org/doc?q=go#test") {
		t.Fatal("valid https address rejected")
	}
	if !validViewURL("http://localhost:3000/dev") {
		t.Fatal("valid localhost address rejected")
	}
	if err := a.WebviewCommand("invalid", "destroy", "", 0, 0, 0, 0); err != nil {
		t.Fatal(err)
	}
	if err := a.WebviewCommand("invalid", "reload", "", 0, 0, 0, 0); err != errViewClosed {
		t.Fatal("unknown handle accepted")
	}
}

func TestWebviewHostClassificationAndPrivateNetworkIsolation(t *testing.T) {
	alwaysBlockedHosts := []string{
		"",
		"169.254.169.254",
		"169.254.1.1",
		"0.0.0.0",
		"0.255.255.255",
		"224.0.0.1",
		"255.255.255.255",
		"::",
		"[::]",
		"fe80::1",
		"[fe80::abcd]",
		"febf::1",
		"fd00:ec2::254",
		"[fd00:0ec2:0:0:0:0:0:0254]",
		"::ffff:169.254.169.254",
		"[::ffff:a9fe:a9fe]",
		"::ffff:0.0.0.0",
		"::169.254.169.254",
		"64:ff9b::169.254.169.254",
		"64:ff9b::a9fe:a9fe",
		"2852039166",
		"2130706433",
		"0",
		"0x7f000001",
		"0xa9fea9fe",
		"0x7f.0.0.1",
		"0177.0.0.1",
		"010.0.0.1",
		"127.1",
		"127.0.1",
		"169.254.43518",
		"127.0.0.1.",
		"fe80::1%eth0",
	}
	for _, h := range alwaysBlockedHosts {
		if got := classifyWebviewHost(h); got != webviewHostBlocked {
			t.Errorf("classifyWebviewHost(%q) = %v, want webviewHostBlocked", h, got)
		}
	}

	privateTargets := []string{
		"http://localhost:3000/",
		"http://127.0.0.1:8080/api",
		"https://127.255.0.1/",
		"http://[::1]:5173/",
		"http://[::ffff:127.0.0.1]:8080/",
		"http://[::ffff:7f00:1]/",
		"http://10.0.0.5/",
		"http://172.16.0.1/",
		"http://172.31.255.254/",
		"http://192.168.1.1/admin",
		"http://100.64.10.20/",
		"http://[fc00::1]/",
		"http://[fd12:3456::1]/",
		"http://nas.local/",
		"http://router.lan/",
		"http://service.internal/",
		"http://box.home.arpa/",
		"http://app.localhost/",
		"http://workstation:8080/",
	}

	publicTargets := []string{
		"https://example.org/path",
		"http://example.com/",
		"https://sub.domain.co.uk/a?b=1",
		"https://8.8.8.8/",
		"https://[2606:4700:4700::1111]/",
		"https://xn--80aswg.xn--p1ai/",
	}

	var guard webviewNavigationGuard

	// 1. Opened on a public URL -> allowPrivateTargets must be false
	if err := guard.setInitialURL("https://example.org/"); err != nil {
		t.Fatalf("setInitialURL(public) failed: %v", err)
	}
	if guard.allowPrivateTargets() {
		t.Fatal("expected allowPrivateTargets=false for public initial URL")
	}
	for _, pub := range publicTargets {
		if !guard.canNavigate(pub) {
			t.Errorf("public view should allow public navigation to %q", pub)
		}
	}
	for _, priv := range privateTargets {
		if guard.canNavigate(priv) {
			t.Errorf("public view MUST block public->private redirect/subframe to %q", priv)
		}
	}

	// 2. Explicit setUrl (navigate) to a local URL -> recalculates allowPrivateTargets=true
	if err := guard.setInitialURL("http://localhost:3000/"); err != nil {
		t.Fatalf("setInitialURL(localhost) failed: %v", err)
	}
	if !guard.allowPrivateTargets() {
		t.Fatal("expected allowPrivateTargets=true for private initial URL")
	}
	for _, priv := range privateTargets {
		if !guard.canNavigate(priv) {
			t.Errorf("private view should allow private navigation to %q", priv)
		}
	}
	for _, pub := range publicTargets {
		if !guard.canNavigate(pub) {
			t.Errorf("private view should allow loading public resource %q", pub)
		}
	}
	// Cloud metadata & non-standard IPs remain blocked even when allowPrivateTargets=true!
	for _, bad := range []string{
		"http://169.254.169.254/latest/meta-data/",
		"http://[fd00:ec2::254]/",
		"http://[fe80::1]/",
		"http://0.0.0.0/",
		"http://2852039166/",
		"http://0x7f.0.0.1/",
		"http://0177.0.0.1/",
	} {
		if guard.canNavigate(bad) {
			t.Errorf("private view MUST still block dangerous URL %q", bad)
		}
	}

	// 3. Explicit setUrl back to a public URL -> resets allowPrivateTargets=false
	if err := guard.setInitialURL("https://iana.org/"); err != nil {
		t.Fatalf("setInitialURL(public again) failed: %v", err)
	}
	if guard.allowPrivateTargets() {
		t.Fatal("expected allowPrivateTargets to reset to false after navigating to public URL")
	}
	if guard.canNavigate("http://127.0.0.1:8080/") {
		t.Fatal("expected 127.0.0.1 to be blocked again after setUrl to public site")
	}
}

func TestProxyHandlerBoundaryAndRedirectProtection(t *testing.T) {
	origOrigin, origWS, origSuffix := relayOrigin, relayWSURL, profileSuffix
	defer setCoreGlobals(origOrigin, origWS, origSuffix)

	var externalHits atomic.Int32
	externalSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		externalHits.Add(1)
		_, _ = w.Write([]byte("external-secret"))
	}))
	defer externalSrv.Close()

	var upstreamHits atomic.Int32
	var adminHits atomic.Int32
	coreSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		switch r.URL.Path {
		case "/app/api/ok":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("ok-from-core"))
		case "/app/api/redir-ext":
			http.Redirect(w, r, externalSrv.URL+"/steal", http.StatusFound)
		case "/app/api/redir-root":
			http.Redirect(w, r, "/admin/secret", http.StatusFound)
		case "/admin/secret":
			adminHits.Add(1)
			_, _ = w.Write([]byte("admin-secret"))
		default:
			http.NotFound(w, r)
		}
	}))
	defer coreSrv.Close()

	setCoreGlobals(coreSrv.URL, "ws://127.0.0.1/device/next", "-test")
	app := &App{httpClient: coreSrv.Client()}
	handler := app.ProxyHandler()

	// 1. Prefix confusion paths like /appfoo/bar MUST NOT be proxied
	for _, badPath := range []string{"/appfoo", "/appfoo/bar", "/app_evil", "/other", "/app/../admin/secret"} {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, "http://wails.localhost"+badPath, nil)
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusNotFound {
			t.Fatalf("expected 404 for %q, got %d", badPath, rec.Code)
		}
	}
	if upstreamHits.Load() != 0 {
		t.Fatalf("expected 0 upstream hits for non-/app/ paths, got %d", upstreamHits.Load())
	}

	// 2. Valid /app/ path is proxied
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "http://wails.localhost/app/api/ok", nil)
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || rec.Body.String() != "ok-from-core" {
		t.Fatalf("expected 200 ok-from-core, got %d %q", rec.Code, rec.Body.String())
	}

	// 3. Server 3xx redirects MUST NOT be followed automatically by ProxyHandler
	for _, redirPath := range []string{"/app/api/redir-ext", "/app/api/redir-root"} {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, "http://wails.localhost"+redirPath, nil)
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusFound {
			t.Fatalf("expected unfollowed 302 status for %q, got %d", redirPath, rec.Code)
		}
	}
	if externalHits.Load() != 0 || adminHits.Load() != 0 {
		t.Fatalf("ProxyHandler must not follow 3xx redirects: externalHits=%d adminHits=%d", externalHits.Load(), adminHits.Load())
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
