package main

import (
	"context"
	"encoding/base64"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestResolveDownloadTarget(t *testing.T) {
	origin := "https://amadeus.example.com"

	got, same, err := resolveDownloadTarget("/app/api/media/abc?download=1", origin)
	if err != nil || !same || got != "https://amadeus.example.com/app/api/media/abc?download=1" {
		t.Fatalf("relative path failed: got=%q same=%v err=%v", got, same, err)
	}

	got, same, err = resolveDownloadTarget("https://amadeus.example.com:443/app/api/file", origin)
	if err != nil || !same {
		t.Fatalf("same-origin default port failed: got=%q same=%v err=%v", got, same, err)
	}

	got, same, err = resolveDownloadTarget("https://cdn.example.org/pic.png", origin)
	if err != nil || same || got != "https://cdn.example.org/pic.png" {
		t.Fatalf("external https failed: got=%q same=%v err=%v", got, same, err)
	}

	for _, bad := range []string{"", "//evil.example/a", "javascript:alert(1)", "file:///etc/passwd", "https://user:pass@example.com/a", "https://example.com/a\r\nb"} {
		if _, _, err := resolveDownloadTarget(bad, origin); err == nil {
			t.Fatalf("expected error for %q", bad)
		}
	}
}

func TestSanitizeDownloadFilename(t *testing.T) {
	cases := []struct {
		suggested string
		rawURL    string
		want      string
	}{
		{"report.pdf", "", "report.pdf"},
		{"nested/dir\\photo:1?.png", "", "photo_1_.png"},
		{"схема", "https://example.com/files/diagram.png?v=1", "схема.png"},
		{"CON.txt", "", "_CON.txt"},
		{"   ", "https://example.com/a/b/%D1%82%D0%B5%D1%81%D1%82.zip", "тест.zip"},
		{"...", "", "file"},
	}
	for _, tc := range cases {
		if got := sanitizeDownloadFilename(tc.suggested, tc.rawURL); got != tc.want {
			t.Fatalf("sanitizeDownloadFilename(%q, %q) = %q, want %q", tc.suggested, tc.rawURL, got, tc.want)
		}
	}
}

func TestBuildSaveFileFilters(t *testing.T) {
	win := buildSaveFileFilters("archive.zip", "windows")
	if len(win) != 2 || win[0].Pattern != "*.zip" || win[1].Pattern != "*.*" {
		t.Fatalf("unexpected windows filters: %+v", win)
	}
	noExt := buildSaveFileFilters("README", "windows")
	if len(noExt) != 1 || noExt[0].Pattern != "*.*" {
		t.Fatalf("unexpected windows no-ext filters: %+v", noExt)
	}
	mac := buildSaveFileFilters("archive.zip", "darwin")
	if len(mac) != 0 {
		t.Fatalf("expected nil filters on darwin, got %+v", mac)
	}
}

func TestDownloadURLToPathAndCookieIsolation(t *testing.T) {
	var externalCookie string
	extSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		externalCookie = r.Header.Get("Cookie")
		_, _ = w.Write([]byte("external-payload"))
	}))
	defer extSrv.Close()

	var coreCookie string
	coreSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		coreCookie = r.Header.Get("Cookie")
		switch r.URL.Path {
		case "/app/api/media/ok":
			w.Header().Set("Content-Length", "11")
			_, _ = w.Write([]byte("hello world"))
		case "/app/api/media/redirect":
			http.Redirect(w, r, extSrv.URL+"/target", http.StatusFound)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer coreSrv.Close()

	jar, _ := cookiejar.New(nil)
	u, _ := url.Parse(coreSrv.URL)
	jar.SetCookies(u, []*http.Cookie{{Name: "amadeus_sid", Value: "secret"}})
	client := &http.Client{Jar: jar}

	dir := t.TempDir()
	dest := filepath.Join(dir, "hello.txt")
	var progressCalls int
	n, err := downloadURLToPath(context.Background(), client, coreSrv.URL+"/app/api/media/ok", coreSrv.URL, true, "dev-1", dest, func(downloaded, total int64) {
		progressCalls++
	})
	if err != nil {
		t.Fatalf("download failed: %v", err)
	}
	if n != 11 || progressCalls < 2 {
		t.Fatalf("unexpected size=%d progressCalls=%d", n, progressCalls)
	}
	if coreCookie != "amadeus_sid=secret" {
		t.Fatalf("expected core cookie, got %q", coreCookie)
	}
	disk, err := os.ReadFile(dest)
	if err != nil || string(disk) != "hello world" {
		t.Fatalf("saved file mismatch: %q err=%v", string(disk), err)
	}

	// Cross-origin redirect must not leak core cookie.
	dest2 := filepath.Join(dir, "ext.txt")
	n2, err := downloadURLToPath(context.Background(), client, coreSrv.URL+"/app/api/media/redirect", coreSrv.URL, true, "dev-1", dest2, nil)
	if err != nil || n2 != int64(len("external-payload")) {
		t.Fatalf("redirect download failed: n=%d err=%v", n2, err)
	}
	if strings.Contains(externalCookie, "amadeus_sid") {
		t.Fatalf("core cookie leaked to external server: %q", externalCookie)
	}
}

func TestSaveBlobLifecycle(t *testing.T) {
	app := &App{}
	dir := t.TempDir()
	dest := filepath.Join(dir, "blob.bin")

	started, err := app.beginSaveBlobAtPath(dest)
	if err != nil || started.ID == "" {
		t.Fatalf("beginSaveBlobAtPath failed: %+v err=%v", started, err)
	}
	if err := app.WriteSaveBlobChunk(started.ID, base64.StdEncoding.EncodeToString([]byte("hello "))); err != nil {
		t.Fatalf("chunk 1 failed: %v", err)
	}
	if err := app.WriteSaveBlobChunk(started.ID, base64.StdEncoding.EncodeToString([]byte("amadeus"))); err != nil {
		t.Fatalf("chunk 2 failed: %v", err)
	}
	res, err := app.FinishSaveBlob(started.ID)
	if err != nil || !res.Saved || res.Size != 13 {
		t.Fatalf("FinishSaveBlob failed: %+v err=%v", res, err)
	}
	data, err := os.ReadFile(dest)
	if err != nil || string(data) != "hello amadeus" {
		t.Fatalf("saved blob mismatch: %q err=%v", string(data), err)
	}

	// Abort cleans up temp file and does not create destination.
	abortedDest := filepath.Join(dir, "aborted.bin")
	started2, err := app.beginSaveBlobAtPath(abortedDest)
	if err != nil {
		t.Fatalf("second begin failed: %v", err)
	}
	_ = app.WriteSaveBlobChunk(started2.ID, base64.StdEncoding.EncodeToString([]byte("partial")))
	app.AbortSaveBlob(started2.ID)
	if _, err := os.Stat(abortedDest); !os.IsNotExist(err) {
		t.Fatalf("aborted file should not exist")
	}
	entries, _ := os.ReadDir(dir)
	for _, e := range entries {
		if strings.HasSuffix(e.Name(), ".part") {
			t.Fatalf("stale .part file left behind: %s", e.Name())
		}
	}
}
