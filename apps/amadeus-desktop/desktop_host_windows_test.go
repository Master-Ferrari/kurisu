package main

import (
	"context"
	"net/rpc/jsonrpc"
	"path/filepath"
	"testing"
	"time"

	"github.com/Microsoft/go-winio"
)

func TestDesktopTwoWindows(t *testing.T) {
	path, sid, err := desktopPipe()
	if err != nil {
		t.Fatal(err)
	}
	path += ".test." + generateDeviceKey()
	ln, err := winio.ListenPipe(path, desktopPipeConfig(sid))
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	if duplicate, err := winio.ListenPipe(path, desktopPipeConfig(sid)); err == nil {
		duplicate.Close()
		t.Fatal("second workspace host accepted")
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	a := &App{ctx: ctx, headless: true, cfg: localConfig{Invite: "123.0.abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG"}, mcp: newMcpManager(filepath.Join(t.TempDir(), "mcp.json"))}
	h := &desktopHost{app: a, windows: map[int]*desktopWindow{}, prompts: map[string]*desktopPrompt{}, listener: ln}
	a.ws = newWorkspaceManager(nil, h.approve)
	a.ws.SetMcpManager(a.mcp)
	a.ws.setStatus(FolderStatus{Connected: true, DeviceID: "fixture"})
	add := func() (*desktopLink, chan struct{}) {
		t.Helper()
		done := make(chan struct{})
		go func() {
			defer close(done)
			c, e := ln.Accept()
			if e == nil {
				h.attach().serve(c)
			}
		}()
		conn, err := dialDesktopPipe(ctx, path, sid)
		if err != nil {
			t.Fatal(err)
		}
		l := &desktopLink{client: jsonrpc.NewClient(conn)}
		t.Cleanup(l.close)
		return l, done
	}
	call := func(l *desktopLink, q DesktopRequest) DesktopReply {
		t.Helper()
		r, e := l.request(q)
		if e != nil {
			t.Fatal(e)
		}
		return r
	}
	first, done := add()
	second, last := add()
	if call(first, DesktopRequest{Op: "hello"}).Slot != 0 || call(second, DesktopRequest{Op: "hello"}).Slot != 1 {
		t.Fatal("shared layout slot")
	}
	for _, l := range []*desktopLink{first, second} {
		if call(l, DesktopRequest{Op: "start"}).Status.DeviceID != "fixture" {
			t.Fatal("workspace reset")
		}
	}
	if _, err := second.request(DesktopRequest{Op: "update"}); err == nil {
		t.Fatal("update with multiple windows")
	}
	if !call(first, DesktopRequest{Op: "notify"}).OK || call(second, DesktopRequest{Op: "notify"}).OK {
		t.Fatal("notification not unique")
	}
	call(second, DesktopRequest{Op: "poll", Enabled: true})
	if call(first, DesktopRequest{Op: "notify"}).OK || !call(second, DesktopRequest{Op: "notify"}).OK {
		t.Fatal("focus ignored")
	}
	call(first, DesktopRequest{Op: "poll", Enabled: true})
	answer := make(chan string, 1)
	go func() { answer <- h.approve("fixture", "folder", "test", "0123456789abcdef0123456789abcdef") }()
	waitPrompt := func(l *desktopLink) string {
		t.Helper()
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			for id := range call(l, DesktopRequest{Op: "poll"}).Prompts {
				return id
			}
			time.Sleep(time.Millisecond * 10)
		}
		t.Fatal("missing approval")
		return ""
	}
	id := waitPrompt(first)
	if id != "0123456789abcdef0123456789abcdef" {
		t.Fatal("operation ID lost")
	}
	if call(second, DesktopRequest{Op: "answer", ID: id, Value: "once"}).OK {
		t.Fatal("wrong window answered")
	}
	first.close()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("first window still attached")
	}
	if waitPrompt(second) != id || !call(second, DesktopRequest{Op: "notify"}).OK {
		t.Fatal("handover failed")
	}
	if !call(second, DesktopRequest{Op: "answer", ID: id, Value: "deny"}).OK {
		t.Fatal("approval lost")
	}
	select {
	case result := <-answer:
		if result != "deny" {
			t.Fatal(result)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("answer timeout")
	}
	if call(second, DesktopRequest{Op: "update"}).Status.DeviceID != "fixture" {
		t.Fatal("lost connection")
	}
	second.close()
	select {
	case <-last:
	case <-time.After(3 * time.Second):
		t.Fatal("last window still attached")
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		h.mu.Lock()
		stopped := h.stopping
		h.mu.Unlock()
		if stopped {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("host stayed open without windows")
}
