package main

import (
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/pkg/sftp"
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

func TestMultiProjectFSAndShareID(t *testing.T) {
	base := t.TempDir()
	projA := filepath.Join(base, "alpha")
	projB := filepath.Join(base, "beta")
	if err := os.MkdirAll(projA, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(projB, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(projA, "info.txt"), []byte("from-alpha"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(projB, "info.txt"), []byte("from-beta"), 0600); err != nil {
		t.Fatal(err)
	}

	wm := newWorkspaceManager(nil, nil)
	defer wm.Disconnect()
	wm.mu.Lock()
	shA, addedA, errA := wm.ensureShareLocked(projA)
	shB, addedB, errB := wm.ensureShareLocked(projB)
	wm.mu.Unlock()
	if errA != nil || errB != nil || !addedA || !addedB {
		t.Fatalf("failed to open shares: errA=%v errB=%v", errA, errB)
	}
	if shA.ID == shB.ID || !strings.HasPrefix(shA.ID, "s_") || len(shA.ID) != 14 {
		t.Fatalf("unexpected share IDs: %q vs %q", shA.ID, shB.ID)
	}

	mfs := multiProjectFS{resolve: wm.getShareRoot, list: wm.listShareIDs}

	// Root listing returns both share IDs
	lister, err := mfs.Filelist(&sftp.Request{Method: "List", Filepath: "/"})
	if err != nil {
		t.Fatalf("root list failed: %v", err)
	}
	buf := make([]os.FileInfo, 10)
	n, err := lister.ListAt(buf, 0)
	if err != nil && err != io.EOF {
		t.Fatalf("root ListAt failed: %v", err)
	}
	if n != 2 || buf[0].Name() != shA.ID || buf[1].Name() != shB.ID {
		t.Fatalf("expected [%s %s], got n=%d", shA.ID, shB.ID, n)
	}

	// Reading info.txt from each share returns its own isolated content
	readShareFile := func(shareID, rel string) string {
		ra, err := mfs.Fileread(&sftp.Request{Method: "Get", Filepath: "/" + shareID + "/" + rel})
		if err != nil {
			t.Fatalf("Fileread %s/%s failed: %v", shareID, rel, err)
		}
		if c, ok := ra.(io.Closer); ok {
			defer c.Close()
		}
		b := make([]byte, 32)
		k, _ := ra.ReadAt(b, 0)
		return string(b[:k])
	}
	if got := readShareFile(shA.ID, "info.txt"); got != "from-alpha" {
		t.Fatalf("expected from-alpha, got %q", got)
	}
	if got := readShareFile(shB.ID, "info.txt"); got != "from-beta" {
		t.Fatalf("expected from-beta, got %q", got)
	}

	// Cross-share rename must be rejected
	if err := mfs.Filecmd(&sftp.Request{
		Method:   "Rename",
		Filepath: "/" + shA.ID + "/info.txt",
		Target:   "/" + shB.ID + "/stolen.txt",
	}); err == nil {
		t.Fatal("expected cross-share rename to be rejected")
	}

	// Traversal out of a share must be rejected
	if _, err := mfs.Fileread(&sftp.Request{Method: "Get", Filepath: "/" + shA.ID + "/../beta/info.txt"}); err == nil {
		t.Fatal("expected path traversal out of share to be rejected")
	}
}
