package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestResolveExplorerTargetAllowsOutsideMountedFolder(t *testing.T) {
	base := t.TempDir()
	mounted := filepath.Join(base, "Kurisu")
	outside := filepath.Join(base, "OtherFolder")
	if err := os.MkdirAll(mounted, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outside, 0700); err != nil {
		t.Fatal(err)
	}
	outsideFile := filepath.Join(outside, "notes.txt")
	if err := os.WriteFile(outsideFile, []byte("hi"), 0600); err != nil {
		t.Fatal(err)
	}

	// Absolute path outside the mounted folder must resolve without confinement error.
	got, err := resolveExplorerTarget(outsideFile, []string{mounted})
	if err != nil {
		t.Fatalf("unexpected error for absolute path outside root: %v", err)
	}
	if got != outsideFile {
		t.Fatalf("expected %q, got %q", outsideFile, got)
	}

	// Absolute path must also work when no folder is mounted at all.
	got, err = resolveExplorerTarget(outside, nil)
	if err != nil {
		t.Fatalf("unexpected error without mounted root: %v", err)
	}
	if got != outside {
		t.Fatalf("expected %q, got %q", outside, got)
	}

	// Relative parent traversal must resolve cleanly instead of failing confinement.
	got, err = resolveExplorerTarget("../OtherFolder/notes.txt", []string{mounted})
	if err != nil {
		t.Fatalf("unexpected error for relative traversal: %v", err)
	}
	if got != outsideFile {
		t.Fatalf("expected %q, got %q", outsideFile, got)
	}
}

func TestResolveExplorerTargetMultiFolderAndCrossPC(t *testing.T) {
	base := t.TempDir()
	first := filepath.Join(base, "Alpha")
	second := filepath.Join(base, "Beta")
	if err := os.MkdirAll(filepath.Join(first, "src"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(second, "docs"), 0700); err != nil {
		t.Fatal(err)
	}
	betaDoc := filepath.Join(second, "docs", "guide.md")
	if err := os.WriteFile(betaDoc, []byte("# guide"), 0600); err != nil {
		t.Fatal(err)
	}

	// Relative path belonging to a secondary mounted folder (with and without folder prefix).
	got, err := resolveExplorerTarget("Beta/docs/guide.md", []string{first, second})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got != betaDoc {
		t.Fatalf("expected %q, got %q", betaDoc, got)
	}

	got, err = resolveExplorerTarget("docs/guide.md", []string{first, second})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got != betaDoc {
		t.Fatalf("expected %q, got %q", betaDoc, got)
	}

	// Cross-PC absolute path that doesn't exist locally falls back to matching mounted root.
	fakeRemote := filepath.Join(base, "nonexistent-pc-path", "Beta", "docs", "guide.md")
	got, err = resolveExplorerTarget(fakeRemote, []string{first, second})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got != betaDoc {
		t.Fatalf("expected cross-PC fallback %q, got %q", betaDoc, got)
	}

	// Existing absolute path whose path happens to contain a mounted folder name is NOT redirected.
	realOther := filepath.Join(base, "Backup", "Beta", "docs", "guide.md")
	if err := os.MkdirAll(filepath.Dir(realOther), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(realOther, []byte("backup"), 0600); err != nil {
		t.Fatal(err)
	}
	got, err = resolveExplorerTarget(realOther, []string{first, second})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got != realOther {
		t.Fatalf("expected existing path %q to stay intact, got %q", realOther, got)
	}
}

func TestResolveExplorerTargetSchemesAndErrors(t *testing.T) {
	base := t.TempDir()
	target := filepath.Join(base, "my folder")
	if err := os.MkdirAll(target, 0700); err != nil {
		t.Fatal(err)
	}

	got, err := resolveExplorerTarget("explorer://"+filepath.ToSlash(base)+"/my%20folder", nil)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got != target {
		t.Fatalf("expected %q, got %q", target, got)
	}

	if _, err := resolveExplorerTarget("   ", nil); err == nil {
		t.Fatal("expected error for empty target")
	}
	if _, err := resolveExplorerTarget("relative/file.txt", nil); err == nil {
		t.Fatal("expected error for relative path without mounted roots")
	}
}
