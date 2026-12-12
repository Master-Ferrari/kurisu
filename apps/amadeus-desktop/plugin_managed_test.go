package main

import (
	"context"
	"crypto/sha256"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
)

func TestPrepareHelper(t *testing.T) {
	payload := "first"
	served := payload
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Amadeus-SHA256", fmt.Sprintf("%x", sha256.Sum256([]byte(payload))))
		if r.Method == http.MethodGet {
			fmt.Fprint(w, served)
		}
	}))
	defer server.Close()
	dir := t.TempDir()
	calls := 0
	prepare := func(interactive, approve bool) (string, error) {
		return prepareHelper(context.Background(), server.Client(), server.URL, dir, interactive, func(string) bool {
			calls++
			return approve
		})
	}
	if path, err := prepare(false, true); path != "" || err != nil || calls != 0 {
		t.Fatal("prompt on first boot")
	}
	if path, err := prepare(true, false); path != "" || err == nil {
		t.Fatal("cancellation ignored")
	}
	path, err := prepare(true, true)
	if err != nil || path == "" {
		t.Fatal(err)
	}
	if other, err := prepare(false, false); other != path || err != nil || calls != 2 {
		t.Fatal("verified approval not restored")
	}
	if err := os.WriteFile(path, []byte("changed"), 0700); err != nil {
		t.Fatal(err)
	}
	if p, _ := prepare(false, true); p != "" {
		t.Fatal("altered file trusted")
	}
	payload = "second"
	if p, _ := prepare(false, true); p != "" {
		t.Fatal("new version trusted")
	}
	if p, err := prepare(true, true); p != "" || err == nil {
		t.Fatal("mismatched download trusted")
	}
	served = payload
	if p, err := prepare(true, true); p == "" || err != nil || p == path {
		t.Fatal("upgrade failed", err)
	}
}
