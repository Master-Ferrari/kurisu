package main

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"testing"
)

func TestPluginPeer(t *testing.T) {
	if os.Getenv("AMADEUS_TEST_PEER") != "1" {
		return
	}
	in := bufio.NewScanner(os.Stdin)
	for in.Scan() {
		fmt.Println(in.Text()[:len(in.Text())-1] + `,"result":42}`)
	}
	os.Exit(0)
}

func TestPluginSession(t *testing.T) {
	a := &App{}
	defer a.plugins.shutdown()
	if _, err := a.PluginStartManaged("../bad", 1, false); err == nil {
		t.Fatal("invalid id")
	}
	if _, err := a.PluginStartManaged("demo", 2, false); err == nil {
		t.Fatal("unsupported version")
	}
	if _, err := a.PluginInstallManaged("demo", 1, "not-a-hash", "local"); err == nil {
		t.Fatal("invalid hash")
	}
	cmd := exec.Command(os.Args[0], "-test.run=^TestPluginPeer$")
	cmd.Env = append(os.Environ(), "AMADEUS_TEST_PEER=1")
	key, err := a.plugins.start(cmd)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		got, err := a.PluginCall(key, "ping", "{}")
		if err != nil || got != "42" {
			t.Fatalf("reply %q, error %v", got, err)
		}
	}
	a.PluginClose(key)
	if _, err := a.PluginCall(key, "ping", "{}"); err == nil {
		t.Fatal("stale session")
	}
}

func TestPrepareHelperDigestAndCache(t *testing.T) {
	payload := []byte("amadeus-native-helper-payload")
	sum := sha256.Sum256(payload)
	hash := hex.EncodeToString(sum[:])

	gets := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Amadeus-SHA256", hash)
		w.WriteHeader(http.StatusOK)
		if r.Method == http.MethodGet {
			gets++
			_, _ = w.Write(payload)
		}
	}))
	defer srv.Close()

	dir := t.TempDir()
	// Mismatched pre-approved hash must be rejected without downloading.
	if _, err := prepareHelper(context.Background(), srv.Client(), srv.URL, dir, true, func(h string) bool {
		return h == "0000000000000000000000000000000000000000000000000000000000000000"
	}); err == nil {
		t.Fatal("expected rejection on mismatched hash")
	}
	if gets != 0 {
		t.Fatalf("expected 0 downloads, got %d", gets)
	}

	// Matching hash installs and caches.
	p1, err := prepareHelper(context.Background(), srv.Client(), srv.URL, dir, true, func(h string) bool {
		return h == hash
	})
	if err != nil || p1 == "" {
		t.Fatalf("expected install success, got path=%q err=%v", p1, err)
	}
	if gets != 1 {
		t.Fatalf("expected 1 download, got %d", gets)
	}

	// Subsequent non-interactive launch reuses cached binary without re-downloading or prompting.
	prompted := false
	p2, err := prepareHelper(context.Background(), srv.Client(), srv.URL, dir, false, func(string) bool {
		prompted = true
		return false
	})
	if err != nil || p2 != p1 || prompted || gets != 1 {
		t.Fatalf("expected cached reuse: p2=%q err=%v prompted=%v gets=%d", p2, err, prompted, gets)
	}
}
