package main

import (
	"bufio"
	"context"
	"io"
	"net"
	"os"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

type consoleTestChannel struct{ net.Conn }

func (c consoleTestChannel) CloseWrite() error                              { return c.Close() }
func (c consoleTestChannel) SendRequest(string, bool, []byte) (bool, error) { return false, nil }
func (c consoleTestChannel) Stderr() io.ReadWriter                          { return c }

type consoleTestRequest struct {
	channel  consoleTestChannel
	requests chan *ssh.Request
}

func (r consoleTestRequest) ChannelType() string                      { return "amadeus-console-v2" }
func (r consoleTestRequest) ExtraData() []byte                        { return []byte("project:" + strings.Repeat("a", 64)) }
func (r consoleTestRequest) Reject(ssh.RejectionReason, string) error { return r.channel.Close() }
func (r consoleTestRequest) Accept() (ssh.Channel, <-chan *ssh.Request, error) {
	return r.channel, r.requests, nil
}

func TestConsoleConsentAndDisconnect(t *testing.T) {
	if runtime.GOOS != "windows" && runtime.GOOS != "darwin" {
		t.Skip("native desktop platforms")
	}
	for _, allow := range []bool{false, true} {
		dir := t.TempDir()
		local, peer := net.Pipe()
		req := consoleTestRequest{consoleTestChannel{local}, make(chan *ssh.Request)}
		m := newWorkspaceManager(nil, nil)
		m.SetAutoApprove(true)
		var called sync.WaitGroup
		called.Add(1)
		claim := func(ctx context.Context, target, permit string) bool {
			defer called.Done()
			if target != "project" || permit != strings.Repeat("a", 64) {
				t.Errorf("unexpected grant target %s", target)
			}
			return allow
		}
		done := make(chan struct{})
		go func() { defer close(done); m.serveConsole(context.Background(), req, dir, claim) }()
		peer.SetDeadline(time.Now().Add(15 * time.Second))
		line, err := bufio.NewReader(peer).ReadString('\n')
		called.Wait()
		want := "denied\n"
		if allow {
			want = "ready\n"
		}
		if err != nil || line != want {
			t.Fatalf("consent=%v: %q, %v", allow, line, err)
		}
		if m.Status().ConsoleActive != allow {
			t.Fatal("incorrect local console indicator")
		}
		close(req.requests)
		peer.Close()
		select {
		case <-done:
		case <-time.After(10 * time.Second):
			t.Fatal("terminal stayed open after disconnect")
		}
		if m.Status().ConsoleActive {
			t.Fatal("stale console after disconnect")
		}
	}
}

func TestConsoleDirectory(t *testing.T) {
	home, err := os.UserHomeDir()
	if err != nil {
		t.Fatal(err)
	}
	if got, err := consoleDirectory("home", ""); err != nil || got != home {
		t.Fatalf("%q, %v", got, err)
	}
	for _, selector := range []string{"project", "arbitrary directory"} {
		if _, err := consoleDirectory(selector, ""); err == nil {
			t.Errorf("accepted %q without a share", selector)
		}
	}
}
