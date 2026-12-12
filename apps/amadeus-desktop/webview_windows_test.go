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
   else {
     fetch('/ready'+location.pathname)
     function report() {
       if (document.hidden) fetch('/hidden'+location.pathname)
       else requestAnimationFrame(() => requestAnimationFrame(() => {
         if (!document.hidden) fetch('/paint'+location.pathname)
       }))
     }
     document.addEventListener('visibilitychange', report)
     report()
   }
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
	wait("/paint/window")
	child, err := a.WebviewCreate("demo", "embedded", server.URL+"/child")
	if err != nil {
		t.Fatal(err)
	}
	defer command(child, "destroy", "")
	command(child, "bounds", "")
	command(child, "show", "")
	wait("/paint/child")
	if err := a.WebviewSetInteractive(window, false); err == nil {
		t.Fatal("standalone window must not become passive")
	}
	var panel uintptr
	viewHosts.Range(func(key, value any) bool {
		if value.(*winView).parent != 0 {
			panel = key.(uintptr)
			return false
		}
		return true
	})
	for _, enabled := range []bool{false, true, false, true} {
		if err := a.WebviewSetInteractive(child, enabled); err != nil {
			t.Fatal(err)
		}
		visible, _, _ := procIsWindowVisible.Call(panel)
		input, _, _ := user32DLL.NewProc("IsWindowEnabled").Call(panel)
		if visible == 0 || (input != 0) != enabled {
			t.Fatalf("interactive=%t: visible=%d input=%d", enabled, visible, input)
		}
	}
	command(child, "hide", "")
	wait("/hidden/child")
	command(child, "show", "")
	wait("/paint/child")
	command(child, "navigate", server.URL+"/second")
	wait("/ready/second")
	command(child, "back", "")
	command(child, "forward", "")
	command(child, "reload", "")
	command(child, "hide", "")
	command(child, "destroy", "")
}

func TestWindowsViewIntegrationConnectionError(t *testing.T) {
	if os.Getenv("AMADEUS_WEBVIEW_TEST") != "1" {
		t.Skip("requires interactive Windows WebView2 runtime")
	}
	loaded := make(chan struct{}, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/ready" {
			loaded <- struct{}{}
		}
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprint(w, "<script>window.onload = () => fetch('/ready')</script>")
	}))
	defer server.Close()
	failures := make(chan int32, 1)
	v := &winView{
		address: server.URL, ready: make(chan error, 1), done: make(chan struct{}),
		cancel: make(chan struct{}), commands: make(chan viewRequest, 32),
		onFailure: func(code int32) {
			select {
			case failures <- code:
			default:
			}
		},
	}
	go v.loop("test-navigation-error", "demo")
	select {
	case err := <-v.ready:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(30 * time.Second):
		close(v.cancel)
		t.Fatal("WebView2 startup timed out")
	}
	defer v.send(viewCommand{op: "destroy"})
	select {
	case code := <-failures:
		t.Fatalf("unexpected error loading healthy page: %d", code)
	case <-loaded:
	case <-time.After(12 * time.Second):
		t.Fatal("no response from healthy page")
	}
	server.Close()
	if err := v.send(viewCommand{op: "navigate", url: server.URL + "/closed"}); err != nil {
		t.Fatal(err)
	}
	select {
	case code := <-failures:
		// WebView2 may report UNKNOWN or CANNOT_CONNECT for a refused connection.
		if code != 0 && code != 12 {
			t.Fatalf("unexpected navigation error %d", code)
		}
	case <-time.After(12 * time.Second):
		t.Fatal("no error for closed local port")
	}
}
