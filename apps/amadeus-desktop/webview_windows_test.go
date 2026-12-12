package main

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

func TestWindowsViewIntegration(t *testing.T) {
	if os.Getenv("AMADEUS_WEBVIEW_TEST") != "1" {
		t.Skip("requires interactive Windows WebView2 runtime")
	}
	events := make(chan string, 32)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/favicon.ico" {
			w.WriteHeader(404)
			return
		}
		events <- r.URL.Path
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprint(w, `<html><body>Amadeus<script>
   if (window.go || window.runtime) fetch('/unexpected-bridge')
   else fetch('/ready'+location.pathname)
  </script></body></html>`)
	}))
	defer server.Close()
	wait := func(path string) {
		t.Helper()
		deadline := time.After(12 * time.Second)
		for {
			select {
			case got := <-events:
				t.Log(got)
				if strings.Contains(got, "unexpected") {
					t.Fatal(got)
				}
				if path == got {
					return
				}
			case <-deadline:
				t.Fatalf("no response from %s", path)
			}
		}
	}
	a := &App{}
	command := func(key, op, address string) {
		t.Helper()
		if err := a.WebviewCommand(key, op, address, 24, 30, 530, 360); err != nil {
			t.Fatal(op, err)
		}
	}
	// The standalone window provides a real parent for the embedded view.
	window, err := a.WebviewCreate("demo", "window", server.URL+"/window")
	if err != nil {
		t.Fatal(err)
	}
	defer command(window, "destroy", "")
	wait("/ready/window")
	child, err := a.WebviewCreate("demo", "embedded", server.URL+"/child")
	if err != nil {
		t.Fatal(err)
	}
	defer command(child, "destroy", "")
	command(child, "bounds", "")
	command(child, "show", "")
	wait("/ready/child")
	command(child, "navigate", server.URL+"/second")
	wait("/ready/second")
	command(child, "back", "")
	command(child, "forward", "")
	command(child, "reload", "")
	command(child, "hide", "")
	command(child, "destroy", "")
}
