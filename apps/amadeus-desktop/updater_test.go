package main

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"
)

func TestInstallerPlatformForRuntime(t *testing.T) {
	if got, err := installerPlatformForRuntime("windows", "amd64"); err != nil || got != "windows" {
		t.Fatalf("expected windows, got %q err=%v", got, err)
	}
	if got, err := installerPlatformForRuntime("darwin", "arm64"); err != nil || got != "darwin-arm64" {
		t.Fatalf("expected darwin-arm64, got %q err=%v", got, err)
	}
	if got, err := installerPlatformForRuntime("darwin", "amd64"); err != nil || got != "darwin-x64" {
		t.Fatalf("expected darwin-x64, got %q err=%v", got, err)
	}
	if _, err := installerPlatformForRuntime("linux", "amd64"); err == nil {
		t.Fatal("expected unsupported platform error on linux")
	}
}

func TestMacBundlePathHelpers(t *testing.T) {
	p1 := "/Applications/Amadeus.app/Contents/MacOS/Amadeus"
	if got := findMacAppBundle(p1); got != "/Applications/Amadeus.app" {
		t.Fatalf("expected /Applications/Amadeus.app, got %q", got)
	}
	if got := resolveMacInstallTarget("/Applications/Amadeus.app"); got != "/Applications/Amadeus.app" {
		t.Fatalf("expected in-place target, got %q", got)
	}
	if got := resolveMacInstallTarget("/Users/test/Desktop/Amadeus.app"); got != "/Users/test/Desktop/Amadeus.app" {
		t.Fatalf("expected Desktop in-place target, got %q", got)
	}
	if got := resolveMacInstallTarget("/Volumes/Amadeus/Amadeus.app"); got != "/Applications/Amadeus.app" {
		t.Fatalf("expected /Volumes mount to redirect to /Applications/Amadeus.app, got %q", got)
	}
	transloc := "/private/var/folders/ab/cd/T/AppTranslocation/1234-5678/d/Amadeus-" + sampleInvite + ".app"
	if got := resolveMacInstallTarget(transloc); got != "/Applications/Amadeus-"+sampleInvite+".app" {
		t.Fatalf("expected AppTranslocation to redirect to /Applications preserving bundle name, got %q", got)
	}
	if got := findMacAppBundle("/usr/local/bin/amadeus"); got != "" {
		t.Fatalf("expected empty bundle for plain binary, got %q", got)
	}
}

func TestValidatePEHeaderAndTrailerPreservation(t *testing.T) {
	dir := t.TempDir()
	badPath := filepath.Join(dir, "bad.exe")
	if err := os.WriteFile(badPath, []byte("<html>error</html>"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := validatePEHeader(badPath); err == nil {
		t.Fatal("expected non-PE file to fail validation")
	}

	goodPath := filepath.Join(dir, "good.exe")
	payload := append([]byte{'M', 'Z'}, bytes.Repeat([]byte{0x90}, 256)...)
	if err := os.WriteFile(goodPath, payload, 0755); err != nil {
		t.Fatal(err)
	}
	if err := validatePEHeader(goodPath); err != nil {
		t.Fatalf("expected valid MZ header to pass: %v", err)
	}

	if err := appendInviteTrailerIfMissing(goodPath, sampleInvite); err != nil {
		t.Fatalf("appendInviteTrailerIfMissing failed: %v", err)
	}
	if got := extractInviteFromTrailer(goodPath); got != sampleInvite {
		t.Fatalf("expected preserved invite %q, got %q", sampleInvite, got)
	}
	st1, err := os.Stat(goodPath)
	if err != nil {
		t.Fatal(err)
	}
	// Second call must be idempotent and not duplicate trailer
	if err := appendInviteTrailerIfMissing(goodPath, sampleInvite); err != nil {
		t.Fatal(err)
	}
	st2, err := os.Stat(goodPath)
	if err != nil {
		t.Fatal(err)
	}
	if st1.Size() != st2.Size() {
		t.Fatalf("expected idempotent trailer size %d, got %d", st1.Size(), st2.Size())
	}
}

func TestReplaceFileWithRetry(t *testing.T) {
	dir := t.TempDir()
	src := filepath.Join(dir, "new.update.exe")
	dst := filepath.Join(dir, "Amadeus.exe")
	if err := os.WriteFile(src, []byte("MZ-version-2"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(dst, []byte("MZ-version-1"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := replaceFileWithRetry(src, dst, 3, 10*time.Millisecond); err != nil {
		t.Fatalf("replaceFileWithRetry failed: %v", err)
	}
	got, err := os.ReadFile(dst)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != "MZ-version-2" {
		t.Fatalf("expected updated contents, got %q", string(got))
	}
	if _, err := os.Stat(dst + ".old"); !os.IsNotExist(err) {
		t.Fatalf("expected .old backup to be cleaned up, err=%v", err)
	}
	if _, err := os.Stat(dst + ".stage"); !os.IsNotExist(err) {
		t.Fatalf("expected .stage file to be gone, err=%v", err)
	}
}

func TestDownloadInstallerToFile(t *testing.T) {
	body := append([]byte{'M', 'Z'}, bytes.Repeat([]byte("A"), 128*1024)...)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/unauth":
			w.WriteHeader(http.StatusUnauthorized)
		case "/ok":
			w.Header().Set("Content-Length", strconv.Itoa(len(body)))
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(body)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	dir := t.TempDir()
	dest := filepath.Join(dir, "dl.bin")

	_, err := downloadInstallerToFile(context.Background(), srv.Client(), srv.URL+"/unauth", dest, 1024, nil)
	if !errors.Is(err, errInstallerUnauthorized) {
		t.Fatalf("expected errInstallerUnauthorized, got %v", err)
	}

	var lastDown, lastTot int64
	n, err := downloadInstallerToFile(context.Background(), srv.Client(), srv.URL+"/ok", dest, 1024, func(d, tot int64) {
		lastDown = d
		lastTot = tot
	})
	if err != nil {
		t.Fatalf("expected successful download, got %v", err)
	}
	if n != int64(len(body)) || lastDown != int64(len(body)) || lastTot != int64(len(body)) {
		t.Fatalf("unexpected progress counts: n=%d lastDown=%d lastTot=%d want=%d", n, lastDown, lastTot, len(body))
	}
	disk, err := os.ReadFile(dest)
	if err != nil || !bytes.Equal(disk, body) {
		t.Fatalf("downloaded file mismatch: err=%v len=%d", err, len(disk))
	}

	// Reject when minBytes exceeds actual payload
	if _, err := downloadInstallerToFile(context.Background(), srv.Client(), srv.URL+"/ok", dest, int64(len(body)+10), nil); err == nil {
		t.Fatal("expected minBytes check to reject too-small payload")
	}
}
