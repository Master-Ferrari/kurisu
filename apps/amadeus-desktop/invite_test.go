package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const sampleInvite = "332387588.0.abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ"

func TestParseInviteTrailer(t *testing.T) {
	trailer := make([]byte, 128)
	copy(trailer, []byte("KURISU-CONNECT/1\n"+sampleInvite+"\n"))
	if got := parseInviteTrailer(trailer); got != sampleInvite {
		t.Fatalf("expected %q, got %q", sampleInvite, got)
	}
	if got := parseInviteTrailer([]byte("BAD-HEADER\n" + sampleInvite + "\n")); got != "" {
		t.Fatalf("expected empty on bad header, got %q", got)
	}
}

func TestExtractInviteFromMacPath(t *testing.T) {
	p := "/Applications/Amadeus-" + sampleInvite + ".app/Contents/MacOS/KurisuConnect"
	if got := extractInviteFromMacPath(p); got != sampleInvite {
		t.Fatalf("expected %q, got %q", sampleInvite, got)
	}
	if got := extractInviteFromMacPath("/Applications/KurisuConnect.app/Contents/MacOS/KurisuConnect"); got != "" {
		t.Fatalf("expected empty for unpersonalized bundle, got %q", got)
	}
}

func TestProjectFSConfinement(t *testing.T) {
	dir := t.TempDir()
	proj := filepath.Join(dir, "proj")
	if err := os.MkdirAll(proj, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(proj, "ok.txt"), []byte("hello"), 0600); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(dir, "secret.txt")
	if err := os.WriteFile(outside, []byte("secret"), 0600); err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(proj)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	pfs := projectFS{root: root}

	if _, err := cleanRel("../secret.txt"); err == nil {
		t.Fatal("expected traversal path to be rejected")
	}
	if _, err := cleanRel("C:\\Windows\\win.ini"); err == nil {
		t.Fatal("expected Windows absolute path to be rejected")
	}
	f, err := pfs.openFileSafe("ok.txt", os.O_RDONLY, false)
	if err != nil {
		t.Fatalf("expected ok.txt to open: %v", err)
	}
	f.Close()

	// Verify symlink escape rejection if symlinks are allowed in this OS environment
	linkPath := filepath.Join(proj, "escape.txt")
	if err := os.Symlink(outside, linkPath); err == nil {
		if _, err := pfs.openFileSafe("escape.txt", os.O_RDONLY, false); err == nil {
			t.Fatal("expected symlink escape to be rejected")
		}
	}
	if !strings.HasSuffix(sampleInvite, "MNOPQ") {
		t.Fatal("sanity check")
	}
}

func TestDeviceKeyFormatAndMigration(t *testing.T) {
	key := generateDeviceKey()
	if !deviceKeyRe.MatchString(key) {
		t.Fatalf("generated device key %q does not match 64 lowercase hex", key)
	}
	if owner := ownerFromInvite(sampleInvite); owner != "332387588" {
		t.Fatalf("expected owner 332387588, got %q", owner)
	}
	if owner := ownerFromInvite("invalid"); owner != "" {
		t.Fatalf("expected empty owner for invalid invite, got %q", owner)
	}
	// Old buggy 48-char key must be automatically replaced with a valid 64-char hex key
	shortOld := strings.Repeat("a", 48)
	upgraded := normalizeDeviceKey(shortOld, "")
	if !deviceKeyRe.MatchString(upgraded) || upgraded == shortOld {
		t.Fatalf("expected upgraded 64-char key, got %q", upgraded)
	}
	// Valid 64-char key must be preserved untouched
	valid := strings.Repeat("b", 64)
	if got := normalizeDeviceKey(valid, ""); got != valid {
		t.Fatalf("expected valid key to be preserved, got %q", got)
	}
}
