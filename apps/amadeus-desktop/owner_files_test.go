package main

import (
	"context"
	"os"
	"path/filepath"
	"testing"
)

func TestOwnerFiles(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "тест.md")
	if err := os.WriteFile(p, []byte("hello"), 0600); err != nil {
		t.Fatal(err)
	}
	list, err := ownerFile(OwnerFileRequest{Op: "list", Path: dir})
	if err != nil || len(list["items"].([]map[string]any)) != 1 {
		t.Fatal(list, err)
	}
	result, err := ownerFile(OwnerFileRequest{Op: "read", Path: p, Offset: 2})
	if err != nil || string(result["data"].([]byte)) != "llo" {
		t.Fatal(result, err)
	}
	for _, bad := range []OwnerFileRequest{
		{Op: "write", Path: p}, {Op: "read", Path: "../test"}, {Op: "read", Path: dir},
		{Op: "read", Path: p, Offset: -1}, {Op: "read", Path: p, Offset: 10},
		{Op: "read", Path: `\\server\folder\test`},
	} {
		if _, err := ownerFile(bad); err == nil {
			t.Fatal(bad)
		}
	}
}

func TestRemoveOneShare(t *testing.T) {
	m := newWorkspaceManager(nil, nil)
	defer m.Disconnect()
	one, _, err := m.ensureShareLocked(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	two, _, err := m.ensureShareLocked(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := m.removeFolder(context.Background(), localConfig{}, two.ID); err != nil {
		t.Fatal(err)
	}
	if m.getShareRoot(two.ID) != nil || m.primaryShareID() != one.ID || len(m.Status().Folders) != 1 {
		t.Fatal(m.Status())
	}
}
