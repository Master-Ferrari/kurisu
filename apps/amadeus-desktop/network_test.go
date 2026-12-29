package main

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"testing"
)

func TestIsPrivateOrLocalHost(t *testing.T) {
	allowed := []string{
		"localhost",
		"LOCALHOST",
		"core.localhost",
		"127.0.0.1",
		"127.1.2.3",
		"10.0.0.1",
		"10.255.255.254",
		"172.16.0.1",
		"172.31.255.254",
		"192.168.0.1",
		"192.168.1.50",
		"169.254.1.10",
		"100.64.0.1",
		"100.127.255.254",
		"::1",
		"[::1]",
		"0:0:0:0:0:0:0:1",
		"fc00::1",
		"fd12:3456::1",
		"fe80::1",
		"::ffff:192.168.1.1",
		"[::ffff:192.168.1.1]",
		"::ffff:127.0.0.1",
		"::ffff:10.0.0.5",
		"::ffff:c0a8:0101",
		"my-pc.local",
		"server.lan",
		"nas.home.arpa",
		"host.docker.internal",
		"workstation",
		"amadeus-core",
	}
	for _, host := range allowed {
		if !isPrivateOrLocalHost(host) {
			t.Errorf("isPrivateOrLocalHost(%q) = false, want true", host)
		}
	}

	rejected := []string{
		"",
		"   ",
		"example.org",
		"amadeus.master-ferrari.com",
		"8.8.8.8",
		"1.1.1.1",
		"0.0.0.0",
		"172.15.255.255",
		"172.32.0.1",
		"100.63.255.255",
		"100.128.0.1",
		"192.169.0.1",
		"::",
		"::ffff:8.8.8.8",
		"[::ffff:8.8.8.8]",
		"::ffff:0.0.0.0",
		"2001:4860:4860::8888",
		"123456",
		"2130706433",
		"0x08080808",
		"0x7f000001",
		"010.010.010.010",
		"010.0.0.1",
		"::ffff:010.010.010.010",
		"::ffff:010.0.0.1",
		"bad host",
		"foo/bar",
		"a@localhost",
		"fe80::1%eth0",
	}
	for _, host := range rejected {
		if isPrivateOrLocalHost(host) {
			t.Errorf("isPrivateOrLocalHost(%q) = true, want false", host)
		}
	}
}

func TestParseCoreOrigin(t *testing.T) {
	t.Run("default empty", func(t *testing.T) {
		origin, wsURL, suffix, err := parseCoreOrigin("")
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if origin != "https://amadeus.master-ferrari.com" {
			t.Fatalf("origin = %q", origin)
		}
		if wsURL != "wss://amadeus.master-ferrari.com/device/next" {
			t.Fatalf("wsURL = %q", wsURL)
		}
		if suffix != "" {
			t.Fatalf("suffix = %q, want empty", suffix)
		}
	})

	t.Run("https custom domain and backward-compatible suffix", func(t *testing.T) {
		origin, wsURL, suffix, err := parseCoreOrigin("HTTPS://Core.Example.Org/")
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if origin != "https://core.example.org" {
			t.Fatalf("origin = %q", origin)
		}
		if wsURL != "wss://core.example.org/device/next" {
			t.Fatalf("wsURL = %q", wsURL)
		}
		wantSuffix := fmt.Sprintf("-%x", sha256.Sum256([]byte("core.example.org")))[:25]
		if suffix != wantSuffix {
			t.Fatalf("suffix = %q, want %q", suffix, wantSuffix)
		}
	})

	t.Run("https custom port", func(t *testing.T) {
		origin, wsURL, suffix, err := parseCoreOrigin("https://core.example.org:8443")
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if origin != "https://core.example.org:8443" {
			t.Fatalf("origin = %q", origin)
		}
		if wsURL != "wss://core.example.org:8443/device/next" {
			t.Fatalf("wsURL = %q", wsURL)
		}
		wantSuffix := fmt.Sprintf("-%x", sha256.Sum256([]byte("core.example.org:8443")))[:25]
		if suffix != wantSuffix {
			t.Fatalf("suffix = %q, want %q", suffix, wantSuffix)
		}
	})

	t.Run("https default port normalized", func(t *testing.T) {
		origin, wsURL, suffix, err := parseCoreOrigin("https://amadeus.master-ferrari.com:443")
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if origin != "https://amadeus.master-ferrari.com" || wsURL != "wss://amadeus.master-ferrari.com/device/next" || suffix != "" {
			t.Fatalf("got (%q, %q, %q)", origin, wsURL, suffix)
		}
	})

	t.Run("private and local HTTP origins", func(t *testing.T) {
		cases := []struct {
			raw        string
			wantOrigin string
			wantWS     string
		}{
			{"http://127.0.0.1:24881", "http://127.0.0.1:24881", "ws://127.0.0.1:24881/device/next"},
			{"http://localhost:24881/", "http://localhost:24881", "ws://localhost:24881/device/next"},
			{"http://192.168.1.50:24881", "http://192.168.1.50:24881", "ws://192.168.1.50:24881/device/next"},
			{"http://10.0.0.12:80", "http://10.0.0.12", "ws://10.0.0.12/device/next"},
			{"http://172.16.4.2:24881", "http://172.16.4.2:24881", "ws://172.16.4.2:24881/device/next"},
			{"http://100.64.10.20:24881", "http://100.64.10.20:24881", "ws://100.64.10.20:24881/device/next"},
			{"http://[::1]:24881", "http://[::1]:24881", "ws://[::1]:24881/device/next"},
			{"http://[::ffff:192.168.1.1]:24881", "http://[::ffff:192.168.1.1]:24881", "ws://[::ffff:192.168.1.1]:24881/device/next"},
			{"http://my-pc.local:24881", "http://my-pc.local:24881", "ws://my-pc.local:24881/device/next"},
			{"http://host.docker.internal:24881", "http://host.docker.internal:24881", "ws://host.docker.internal:24881/device/next"},
		}
		for _, tc := range cases {
			origin, wsURL, suffix, err := parseCoreOrigin(tc.raw)
			if err != nil {
				t.Errorf("parseCoreOrigin(%q) unexpected error: %v", tc.raw, err)
				continue
			}
			if origin != tc.wantOrigin {
				t.Errorf("parseCoreOrigin(%q) origin = %q, want %q", tc.raw, origin, tc.wantOrigin)
			}
			if wsURL != tc.wantWS {
				t.Errorf("parseCoreOrigin(%q) wsURL = %q, want %q", tc.raw, wsURL, tc.wantWS)
			}
			wantSuffix := fmt.Sprintf("-%x", sha256.Sum256([]byte(tc.wantOrigin)))[:25]
			if suffix != wantSuffix {
				t.Errorf("parseCoreOrigin(%q) suffix = %q, want %q", tc.raw, suffix, wantSuffix)
			}
		}
	})

	t.Run("http and https profiles for same local host differ", func(t *testing.T) {
		_, _, httpSuffix, err := parseCoreOrigin("http://my-pc.local:24881")
		if err != nil {
			t.Fatal(err)
		}
		_, _, httpsSuffix, err := parseCoreOrigin("https://my-pc.local:24881")
		if err != nil {
			t.Fatal(err)
		}
		if httpSuffix == httpsSuffix {
			t.Fatalf("expected distinct profile suffixes for http and https, both %q", httpSuffix)
		}
	})

	t.Run("reject public HTTP and malformed URLs", func(t *testing.T) {
		rejected := []string{
			"http://example.org",
			"http://example.org:24881",
			"http://8.8.8.8",
			"http://8.8.8.8:24881",
			"http://0.0.0.0",
			"http://0.0.0.0:24881",
			"http://[::ffff:8.8.8.8]:24881",
			"http://172.32.0.1:24881",
			"http://100.128.0.1:24881",
			"http://0x08080808:24881",
			"http://0x7f000001:24881",
			"http://010.010.010.010:24881",
			"http://010.0.0.1:24881",
			"http://[::ffff:010.010.010.010]:24881",
			"http://[::]:24881",
			"https://0.0.0.0",
			"https://[::]",
			"ftp://localhost:24881",
			"ws://127.0.0.1:24881",
			"http://user:pass@localhost:24881",
			"https://user@example.org",
			"http://localhost:24881/app",
			"https://example.org/app/",
			"http://localhost:24881?a=1",
			"http://localhost:24881?",
			"http://localhost:24881#frag",
			"http://localhost:24881#",
			"http://localhost:",
			"http://localhost:0",
			"http://localhost:65536",
			"http://localhost:080",
			"localhost:24881",
		}
		for _, raw := range rejected {
			if origin, wsURL, _, err := parseCoreOrigin(raw); err == nil {
				t.Errorf("parseCoreOrigin(%q) succeeded with (%q, %q), want error", raw, origin, wsURL)
			}
		}
	})
}

func TestParseCoreInput(t *testing.T) {
	const validTok = "inv_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG"

	t.Run("empty returns default", func(t *testing.T) {
		origin, wsURL, suffix, tok, err := parseCoreInput("   ")
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if origin != defaultCoreOrigin || wsURL != "wss://amadeus.master-ferrari.com/device/next" || suffix != "" || tok != "" {
			t.Fatalf("got (%q, %q, %q, %q)", origin, wsURL, suffix, tok)
		}
	})

	t.Run("public domain without scheme and full HTTPS invite URLs", func(t *testing.T) {
		cases := []struct {
			raw        string
			wantOrigin string
			wantWS     string
			wantTok    string
		}{
			{"core.example.com", "https://core.example.com", "wss://core.example.com/device/next", ""},
			{"Core.Example.Org:8443/app/", "https://core.example.org:8443", "wss://core.example.org:8443/device/next", ""},
			{"https://core.example.com/app/#" + validTok, "https://core.example.com", "wss://core.example.com/device/next", validTok},
			{"https://core.example.com/app#" + validTok, "https://core.example.com", "wss://core.example.com/device/next", validTok},
			{"https://core.example.com/#" + validTok, "https://core.example.com", "wss://core.example.com/device/next", validTok},
			{"https://core.example.com#" + validTok, "https://core.example.com", "wss://core.example.com/device/next", validTok},
			{"https://amadeus.master-ferrari.com/app/#" + validTok, defaultCoreOrigin, "wss://amadeus.master-ferrari.com/device/next", validTok},
			{"https://core.example.com/app/#", "https://core.example.com", "wss://core.example.com/device/next", ""},
		}
		for _, tc := range cases {
			origin, wsURL, _, tok, err := parseCoreInput(tc.raw)
			if err != nil {
				t.Errorf("parseCoreInput(%q) unexpected error: %v", tc.raw, err)
				continue
			}
			if origin != tc.wantOrigin || wsURL != tc.wantWS || tok != tc.wantTok {
				t.Errorf("parseCoreInput(%q) = (%q, %q, %q), want (%q, %q, %q)", tc.raw, origin, wsURL, tok, tc.wantOrigin, tc.wantWS, tc.wantTok)
			}
		}
	})

	t.Run("LAN and Tailscale HTTP origins and invite links", func(t *testing.T) {
		cases := []struct {
			raw        string
			wantOrigin string
			wantWS     string
			wantTok    string
		}{
			{"100.64.1.2:24881/app/#" + validTok, "http://100.64.1.2:24881", "ws://100.64.1.2:24881/device/next", validTok},
			{"http://100.64.0.10:24881/app/#" + validTok, "http://100.64.0.10:24881", "ws://100.64.0.10:24881/device/next", validTok},
			{"192.168.1.50:24881", "http://192.168.1.50:24881", "ws://192.168.1.50:24881/device/next", ""},
			{"http://192.168.1.50:24881/app", "http://192.168.1.50:24881", "ws://192.168.1.50:24881/device/next", ""},
			{"localhost:24881/app/", "http://localhost:24881", "ws://localhost:24881/device/next", ""},
			{"[::1]:24881/app/#" + validTok, "http://[::1]:24881", "ws://[::1]:24881/device/next", validTok},
			{"::1/app/", "http://[::1]", "ws://[::1]/device/next", ""},
			{"my-pc.local:24881/app/#" + validTok, "http://my-pc.local:24881", "ws://my-pc.local:24881/device/next", validTok},
		}
		for _, tc := range cases {
			origin, wsURL, suffix, tok, err := parseCoreInput(tc.raw)
			if err != nil {
				t.Errorf("parseCoreInput(%q) unexpected error: %v", tc.raw, err)
				continue
			}
			if origin != tc.wantOrigin || wsURL != tc.wantWS || tok != tc.wantTok {
				t.Errorf("parseCoreInput(%q) = (%q, %q, %q), want (%q, %q, %q)", tc.raw, origin, wsURL, tok, tc.wantOrigin, tc.wantWS, tc.wantTok)
			}
			if suffix == "" {
				t.Errorf("parseCoreInput(%q) expected non-empty profile suffix", tc.raw)
			}
		}
	})

	t.Run("reject public HTTP, credentials, extra paths, query, and malformed fragments", func(t *testing.T) {
		rejected := []string{
			"http://example.com/app/#" + validTok,
			"http://example.com",
			"http://8.8.8.8:24881/app/#" + validTok,
			"https://user:pass@example.com/app/#" + validTok,
			"https://user@example.com",
			"http://admin:secret@192.168.1.50:24881/app/",
			"https://example.com/other",
			"https://example.com/app/chat",
			"http://192.168.1.50:24881/api",
			"https://example.com/app/?x=1",
			"https://example.com/app/?#" + validTok,
			"https://example.com/app/#not_an_invite",
			"https://example.com/app/#inv_short",
			"#" + validTok,
			"ftp://example.com/app/",
			"http://::1/app/",
		}
		for _, raw := range rejected {
			if origin, _, _, tok, err := parseCoreInput(raw); err == nil {
				t.Errorf("parseCoreInput(%q) succeeded with (%q, %q), want error", raw, origin, tok)
			}
		}
	})
}

func TestCoreSelectionIsolationAndAcceptAuth(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("AppData", tmp)
	t.Setenv("HOME", tmp)
	t.Setenv("XDG_CONFIG_HOME", tmp)

	origOrigin, origWS, origSuffix := relayOrigin, relayWSURL, profileSuffix
	defer setCoreGlobals(origOrigin, origWS, origSuffix)

	selPath := filepath.Join(tmp, "Amadeus", "selected-core.json")
	if err := writeCoreSelectionFile(selPath, coreSelectionConfig{CoreOrigin: "https://self.example.org"}); err != nil {
		t.Fatalf("writeCoreSelectionFile failed: %v", err)
	}

	// AMADEUS_PUBLIC_URL takes priority when set
	envOrigin, _, _, err := resolveInitialCoreOrigin("https://override.example.org", selPath)
	if err != nil || envOrigin != "https://override.example.org" {
		t.Fatalf("expected env override, got (%q, %v)", envOrigin, err)
	}

	// Otherwise selected-core.json is used
	diskOrigin, _, diskSuffix, err := resolveInitialCoreOrigin("", selPath)
	if err != nil || diskOrigin != "https://self.example.org" || diskSuffix == "" {
		t.Fatalf("expected selected-core.json origin, got (%q, %q, %v)", diskOrigin, diskSuffix, err)
	}

	const inviteA = "101.0.abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ"
	const tokA = "inv_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG"

	newMockRelay := func(expectedInvite, cookieVal string) *httptest.Server {
		return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodPost || r.URL.Path != "/app/login" {
				http.NotFound(w, r)
				return
			}
			var body struct {
				Invite string `json:"invite"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			if body.Invite != expectedInvite {
				http.Error(w, "invalid invite", http.StatusUnauthorized)
				return
			}
			http.SetCookie(w, &http.Cookie{Name: "amadeus_app", Value: cookieVal, Path: "/"})
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true}`))
		}))
	}

	srvA := newMockRelay(inviteA, "sess_a")
	defer srvA.Close()
	srvB := newMockRelay(sampleInvite, "sess_b")
	defer srvB.Close()

	app := &App{
		httpClient: &http.Client{Jar: newResettableCookieJar()},
	}

	res, err := app.setCoreOriginWithSelectionPath(srvA.URL+"/app/#"+tokA, selPath, true)
	if err != nil {
		t.Fatalf("setCoreOrigin srvA failed: %v", err)
	}
	if res["origin"] != srvA.URL || res["inviteToken"] != tokA || res["targetPath"] != "/app/#"+tokA {
		t.Fatalf("unexpected setCoreOrigin result: %+v", res)
	}
	if got := app.consumePendingInviteWithSelectionPath(selPath, true); got != tokA {
		t.Fatalf("consumePendingInvite = %q, want %q", got, tokA)
	}
	if got := app.consumePendingInviteWithSelectionPath(selPath, true); got != "" {
		t.Fatalf("second consumePendingInvite = %q, want empty", got)
	}

	if err := app.AcceptAuth(inviteA); err != nil {
		t.Fatalf("AcceptAuth failed: %v", err)
	}
	if app.cfg.Invite != inviteA {
		t.Fatalf("cfg.Invite = %q, want %q", app.cfg.Invite, inviteA)
	}
	keyA := app.cfg.DeviceKey
	uA, _ := url.Parse(srvA.URL + "/app/")
	if cookies := app.httpClient.Jar.Cookies(uA); len(cookies) != 1 || cookies[0].Value != "sess_a" {
		t.Fatalf("expected sess_a cookie in jar, got %+v", cookies)
	}

	// Switch to Core B: profile and cookie jar must be isolated
	if _, err := app.setCoreOriginWithSelectionPath(srvB.URL, selPath, true); err != nil {
		t.Fatalf("setCoreOrigin srvB failed: %v", err)
	}
	if app.cfg.Invite != "" {
		t.Fatalf("expected empty invite on fresh Core B profile, got %q", app.cfg.Invite)
	}
	if cookies := app.httpClient.Jar.Cookies(uA); len(cookies) != 0 {
		t.Fatalf("expected cookie jar to be cleared on Core switch, got %+v", cookies)
	}

	// Switch back to Core A: saved invite and device key must be restored
	if _, err := app.setCoreOriginWithSelectionPath(srvA.URL, selPath, true); err != nil {
		t.Fatalf("setCoreOrigin back to srvA failed: %v", err)
	}
	if app.cfg.Invite != inviteA || app.cfg.DeviceKey != keyA {
		t.Fatalf("expected Core A config restored (%q, %q), got (%q, %q)", inviteA, keyA, app.cfg.Invite, app.cfg.DeviceKey)
	}
}
