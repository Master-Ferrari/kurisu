package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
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

func TestMacDmgAttachArgsNoVerifyRemoved(t *testing.T) {
	args := macDmgAttachArgs("/tmp/mnt", "/tmp/update.dmg")
	if slices.Contains(args, "-noverify") {
		t.Fatalf("macDmgAttachArgs must not disable DMG checksum verification (-noverify): %v", args)
	}
	for _, want := range []string{"attach", "-nobrowse", "-readonly", "-plist", "-mountpoint", "/tmp/mnt", "/tmp/update.dmg"} {
		if !slices.Contains(args, want) {
			t.Fatalf("macDmgAttachArgs missing %q in %v", want, args)
		}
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
		case "/redir-same":
			http.Redirect(w, r, "/ok", http.StatusFound)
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
	n, err := downloadInstallerToFile(context.Background(), srv.Client(), srv.URL+"/redir-same", dest, 1024, func(d, tot int64) {
		lastDown = d
		lastTot = tot
	})
	if err != nil {
		t.Fatalf("expected successful same-origin redirect download, got %v", err)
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

func TestParseOfficialHubPublicKeyAndCompareSemver(t *testing.T) {
	pub, err := parseHubPublicKeySPKI(officialHubPublicKeySPKI)
	if err != nil || len(pub) != ed25519.PublicKeySize {
		t.Fatalf("failed to parse officialHubPublicKeySPKI: len=%d err=%v", len(pub), err)
	}

	cases := []struct {
		a, b string
		want int
		ok   bool
	}{
		{"3.14.11", "3.14.10", 1, true},
		{"v3.14.11", "3.14.10", 1, true},
		{"3.15.0", "3.14.99", 1, true},
		{"4.0.0", "3.99.99", 1, true},
		{"3.14.10", "3.14.10", 0, true},
		{"3.14.9", "3.14.10", -1, true},
		{"3.14.10-beta.1", "3.14.10", -1, true},
		{"3.14.10-beta.2", "3.14.10-beta.1", 1, true},
		{"", "3.14.10", 0, false},
		{"3.14", "3.14.10", 0, false},
		{"03.14.11", "3.14.10", 0, false},
		{"invalid", "3.14.10", 0, false},
	}
	for _, tc := range cases {
		got, err := compareSemver(tc.a, tc.b)
		if tc.ok && err != nil {
			t.Errorf("compareSemver(%q, %q) unexpected error: %v", tc.a, tc.b, err)
			continue
		}
		if !tc.ok && err == nil {
			t.Errorf("compareSemver(%q, %q) succeeded with %d, want error", tc.a, tc.b, got)
			continue
		}
		if tc.ok && got != tc.want {
			t.Errorf("compareSemver(%q, %q) = %d, want %d", tc.a, tc.b, got, tc.want)
		}
	}
}

func generateTestEd25519KeyPair(t *testing.T) (ed25519.PrivateKey, string) {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		t.Fatal(err)
	}
	return priv, base64.StdEncoding.EncodeToString(der)
}

func buildSignedTestManifest(t *testing.T, priv ed25519.PrivateKey, desktopVer, artifactName string, payload []byte) (string, string, hubArtifactSpec) {
	t.Helper()
	sum := sha256.Sum256(payload)
	spec := hubArtifactSpec{
		SHA256: hex.EncodeToString(sum[:]),
		Size:   int64(len(payload)),
	}
	manifestObj := map[string]any{
		"schema":   1,
		"channel":  "beta",
		"sequence": 1700000001,
		"desktop":  desktopVer,
		"native": map[string]any{
			artifactName: map[string]any{
				"sha256": spec.SHA256,
				"size":   spec.Size,
			},
		},
	}
	rawBytes, err := json.Marshal(manifestObj)
	if err != nil {
		t.Fatal(err)
	}
	sig := ed25519.Sign(priv, rawBytes)
	return string(rawBytes), base64.StdEncoding.EncodeToString(sig), spec
}

func TestInstallerCrossOriginAndDowngradeSchemeRedirectBlocked(t *testing.T) {
	var evilHits atomic.Int32
	evil := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		evilHits.Add(1)
		_, _ = w.Write([]byte("MZ-malware"))
	}))
	defer evil.Close()

	// HTTPS server redirecting either to external host or downgrading https -> http
	tlsSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("meta") == "1" {
			if r.URL.Query().Get("platform") == "windows" {
				http.Redirect(w, r, evil.URL+"/meta.json", http.StatusFound)
				return
			}
		}
		http.Redirect(w, r, evil.URL+"/installer.exe", http.StatusFound)
	}))
	defer tlsSrv.Close()

	dir := t.TempDir()
	dest := filepath.Join(dir, "upd.exe")

	_, err := downloadInstallerToFile(context.Background(), tlsSrv.Client(), tlsSrv.URL+"/dl", dest, 4, nil)
	if !errors.Is(err, errInstallerRedirectBlocked) {
		t.Fatalf("expected errInstallerRedirectBlocked on https->http/cross-origin redirect, got %v", err)
	}
	_, err = fetchInstallerMetadata(context.Background(), tlsSrv.Client(), tlsSrv.URL, "windows")
	if !errors.Is(err, errInstallerRedirectBlocked) {
		t.Fatalf("expected errInstallerRedirectBlocked on metadata redirect, got %v", err)
	}
	if evilHits.Load() != 0 {
		t.Fatalf("expected 0 requests sent to cross-origin redirect target, got %d", evilHits.Load())
	}
}

func TestDownloadAndVerifyInstallerSecurityPolicies(t *testing.T) {
	priv, pubSPKI := generateTestEd25519KeyPair(t)
	otherPriv, _ := generateTestEd25519KeyPair(t)

	goodPayload := append([]byte{'M', 'Z'}, bytes.Repeat([]byte{0x42}, 4096)...)
	tamperedPayload := append([]byte{'M', 'Z'}, bytes.Repeat([]byte{0x99}, 4096)...)

	t.Run("HTTP LAN requires valid Hub Ed25519 signature, anti-downgrade, and exact SHA-256", func(t *testing.T) {
		manifestRaw, sig, spec := buildSignedTestManifest(t, priv, "3.14.11", "KurisuConnect.exe", goodPayload)
		var servePayload []byte = goodPayload
		var metaMode = "hub"
		var metaSig = sig
		var officialKey = true
		var binaryHits atomic.Int32

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/app/api/desktop-installer" {
				http.NotFound(w, r)
				return
			}
			if r.URL.Query().Get("meta") == "1" {
				if metaMode == "legacy-binary" {
					w.Header().Set("Content-Type", "application/octet-stream")
					w.WriteHeader(http.StatusOK)
					_, _ = w.Write(bytes.Repeat([]byte("X"), 64*1024))
					return
				}
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"ok":              true,
					"mode":            metaMode,
					"manifestRaw":     manifestRaw,
					"signature":       metaSig,
					"officialKeyUsed": officialKey,
					"desktopVersion":  "3.14.11",
					"artifactName":    "KurisuConnect.exe",
					"artifact":        spec,
				})
				return
			}
			binaryHits.Add(1)
			w.Header().Set("Content-Type", "application/octet-stream")
			w.Header().Set("Content-Length", strconv.Itoa(len(servePayload)))
			_, _ = w.Write(servePayload)
		}))
		defer srv.Close()

		dir := t.TempDir()
		dest := filepath.Join(dir, "win.exe")

		// 1. Valid signed Hub release over HTTP passes
		if err := downloadAndVerifyInstaller(context.Background(), srv.Client(), srv.URL, "windows", "3.14.10", dest, 1024, pubSPKI, nil, nil); err != nil {
			t.Fatalf("expected valid signed HTTP update to succeed, got: %v", err)
		}
		gotBytes, err := os.ReadFile(dest)
		if err != nil || !bytes.Equal(gotBytes, goodPayload) {
			t.Fatalf("unexpected verified payload len=%d err=%v", len(gotBytes), err)
		}

		// 2. Tampered binary (wrong SHA-256) must be rejected and deleted
		servePayload = tamperedPayload
		err = downloadAndVerifyInstaller(context.Background(), srv.Client(), srv.URL, "windows", "3.14.10", dest, 1024, pubSPKI, nil, nil)
		if err == nil || !strings.Contains(err.Error(), "sha-256") {
			t.Fatalf("expected SHA-256 mismatch error, got: %v", err)
		}
		if _, statErr := os.Stat(dest); !os.IsNotExist(statErr) {
			t.Fatalf("expected unverified temp file to be deleted, statErr=%v", statErr)
		}
		servePayload = goodPayload

		// 3. Anti-downgrade & same-version blocked before binary download
		binaryHits.Store(0)
		for _, curVer := range []string{"3.14.11", "3.14.12", "4.0.0"} {
			err := downloadAndVerifyInstaller(context.Background(), srv.Client(), srv.URL, "windows", curVer, dest, 1024, pubSPKI, nil, nil)
			if err == nil {
				t.Fatalf("expected downgrade/equal version (manifest=3.14.11 vs current=%s) to be blocked", curVer)
			}
		}
		if binaryHits.Load() != 0 {
			t.Fatalf("expected downgrade to abort before downloading binary, hits=%d", binaryHits.Load())
		}

		// 4. Invalid Ed25519 signature (signed by wrong key) blocked before binary download
		_, wrongSig, _ := buildSignedTestManifest(t, otherPriv, "3.14.11", "KurisuConnect.exe", goodPayload)
		metaSig = wrongSig
		err = downloadAndVerifyInstaller(context.Background(), srv.Client(), srv.URL, "windows", "3.14.10", dest, 1024, pubSPKI, nil, nil)
		if err == nil {
			t.Fatal("expected wrong Ed25519 signature to fail")
		}
		if binaryHits.Load() != 0 {
			t.Fatalf("expected invalid signature to abort before downloading binary, hits=%d", binaryHits.Load())
		}
		metaSig = sig

		// 5. HTTP with officialKeyUsed=false, mode="dist", or legacy non-JSON meta=1 MUST be rejected in lowercase Russian
		officialKey = false
		if err := downloadAndVerifyInstaller(context.Background(), srv.Client(), srv.URL, "windows", "3.14.10", dest, 1024, pubSPKI, nil, nil); err == nil || err.Error() != strings.ToLower(err.Error()) {
			t.Fatalf("expected lowercase error for HTTP with officialKeyUsed=false, got: %v", err)
		}
		officialKey = true

		metaMode = "dist"
		if err := downloadAndVerifyInstaller(context.Background(), srv.Client(), srv.URL, "windows", "3.14.10", dest, 1024, pubSPKI, nil, nil); err == nil || err.Error() != strings.ToLower(err.Error()) {
			t.Fatalf("expected lowercase error for unsigned HTTP dist mode, got: %v", err)
		}

		metaMode = "legacy-binary"
		if err := downloadAndVerifyInstaller(context.Background(), srv.Client(), srv.URL, "windows", "3.14.10", dest, 1024, pubSPKI, nil, nil); err == nil || err.Error() != strings.ToLower(err.Error()) {
			t.Fatalf("expected lowercase error for legacy unsigned HTTP server, got: %v", err)
		}
	})

	t.Run("HTTPS verifies Hub signature when mode=hub and allows dist/legacy fallback only over TLS", func(t *testing.T) {
		dmgPayload := bytes.Repeat([]byte("D"), 4096)
		manifestRaw, sig, spec := buildSignedTestManifest(t, priv, "3.15.0", "Amadeus-macOS-arm64.dmg", dmgPayload)
		metaMode := "hub"
		metaSig := sig

		tlsSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Query().Get("meta") == "1" {
				switch metaMode {
				case "dist":
					w.Header().Set("Content-Type", "application/json")
					_ = json.NewEncoder(w).Encode(map[string]any{
						"ok":           true,
						"mode":         "dist",
						"artifactName": "Amadeus-macOS-arm64.dmg",
					})
				case "legacy":
					w.Header().Set("Content-Type", "application/octet-stream")
					w.WriteHeader(http.StatusOK)
				default:
					w.Header().Set("Content-Type", "application/json")
					_ = json.NewEncoder(w).Encode(map[string]any{
						"ok":             true,
						"mode":           "hub",
						"manifestRaw":    manifestRaw,
						"signature":      metaSig,
						"desktopVersion": "3.15.0",
						"artifactName":   "Amadeus-macOS-arm64.dmg",
						"artifact":       spec,
					})
				}
				return
			}
			w.Header().Set("Content-Type", "application/octet-stream")
			w.Header().Set("Content-Length", strconv.Itoa(len(dmgPayload)))
			_, _ = w.Write(dmgPayload)
		}))
		defer tlsSrv.Close()

		dir := t.TempDir()
		dest := filepath.Join(dir, "update.dmg")

		// HTTPS + mode=hub with valid signature passes
		if err := downloadAndVerifyInstaller(context.Background(), tlsSrv.Client(), tlsSrv.URL, "darwin-arm64", "3.14.10", dest, 1024, pubSPKI, nil, nil); err != nil {
			t.Fatalf("expected HTTPS mode=hub to succeed, got: %v", err)
		}

		// HTTPS + mode=hub with invalid signature fails
		_, badSig, _ := buildSignedTestManifest(t, otherPriv, "3.15.0", "Amadeus-macOS-arm64.dmg", dmgPayload)
		metaSig = badSig
		if err := downloadAndVerifyInstaller(context.Background(), tlsSrv.Client(), tlsSrv.URL, "darwin-arm64", "3.14.10", dest, 1024, pubSPKI, nil, nil); err == nil {
			t.Fatal("expected HTTPS mode=hub with bad signature to fail")
		}
		metaSig = sig

		// HTTPS + mode=hub downgrade fails
		if err := downloadAndVerifyInstaller(context.Background(), tlsSrv.Client(), tlsSrv.URL, "darwin-arm64", "3.15.1", dest, 1024, pubSPKI, nil, nil); err == nil {
			t.Fatal("expected HTTPS mode=hub downgrade to fail")
		}

		// HTTPS + mode=dist fallback allowed over TLS
		metaMode = "dist"
		if err := downloadAndVerifyInstaller(context.Background(), tlsSrv.Client(), tlsSrv.URL, "darwin-arm64", "3.14.10", dest, 1024, pubSPKI, nil, nil); err != nil {
			t.Fatalf("expected HTTPS mode=dist fallback to succeed, got: %v", err)
		}

		// HTTPS + legacy Core (octet-stream on meta=1) fallback allowed over TLS
		metaMode = "legacy"
		if err := downloadAndVerifyInstaller(context.Background(), tlsSrv.Client(), tlsSrv.URL, "darwin-arm64", "3.14.10", dest, 1024, pubSPKI, nil, nil); err != nil {
			t.Fatalf("expected HTTPS legacy Core fallback to succeed, got: %v", err)
		}
	})
}
