package main

import (
	"bufio"
	"context"
	"encoding/base64"
	"io"
	"net"
	"os"
	"regexp"
	"runtime"
	"strconv"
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

func TestLocalConsoleLifecycle(t *testing.T) {
	if runtime.GOOS != "windows" && runtime.GOOS != "darwin" {
		t.Skip("native desktop platforms")
	}
	dir := t.TempDir()
	var mu sync.Mutex
	var output strings.Builder
	gotMarker := make(chan struct{}, 1)
	closedCh := make(chan string, 1)

	var mgr *localConsoleManager
	var dsrOnce sync.Once
	mgr = newLocalConsoleManager(
		func(id, dataBase64 string) {
			if id != "sess-1" {
				return
			}
			raw, err := base64.StdEncoding.DecodeString(dataBase64)
			if err != nil {
				return
			}
			if strings.Contains(string(raw), "\x1b[6n") {
				dsrOnce.Do(func() {
					_ = mgr.Write("sess-1", base64.StdEncoding.EncodeToString([]byte("\x1b[1;1R")))
				})
			}
			mu.Lock()
			output.Write(raw)
			found := strings.Contains(output.String(), "AMADEUS_LOCAL_OK")
			mu.Unlock()
			if found {
				select {
				case gotMarker <- struct{}{}:
				default:
				}
			}
		},
		func(id, errMsg string) {
			select {
			case closedCh <- id:
			default:
			}
		},
	)
	defer mgr.CloseAll()

	if err := mgr.Start(context.Background(), "sess-1", "project", dir, 80, 24); err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	if err := mgr.Resize("sess-1", 100, 30); err != nil {
		t.Fatalf("Resize failed: %v", err)
	}
	cmd := "echo AMADEUS_LOCAL_OK\r"
	if err := mgr.Write("sess-1", base64.StdEncoding.EncodeToString([]byte(cmd))); err != nil {
		t.Fatalf("Write failed: %v", err)
	}
	select {
	case <-gotMarker:
	case <-time.After(15 * time.Second):
		mu.Lock()
		got := output.String()
		mu.Unlock()
		t.Fatalf("timed out waiting for local console output; got %q", got)
	}
	if err := mgr.Write("sess-1", base64.StdEncoding.EncodeToString([]byte("exit\r"))); err != nil {
		t.Fatalf("Write exit failed: %v", err)
	}
	select {
	case id := <-closedCh:
		if id != "sess-1" {
			t.Fatalf("unexpected closed id %q", id)
		}
	case <-time.After(15 * time.Second):
		t.Fatal("timed out waiting for local console close event")
	}
	if err := mgr.Write("sess-1", base64.StdEncoding.EncodeToString([]byte("x"))); err == nil {
		t.Fatal("expected error writing to closed local console")
	}
}

func TestLocalConsoleCloseKillsProcessTree(t *testing.T) {
	if runtime.GOOS != "windows" && runtime.GOOS != "darwin" {
		t.Skip("native desktop platforms")
	}
	dir := t.TempDir()
	pidRe := regexp.MustCompile(`CHILD_PID=([0-9]+)`)

	var mu sync.Mutex
	var killOut, keepOut strings.Builder
	dsrSent := map[string]bool{}
	childPIDCh := make(chan int, 1)
	keepOKCh := make(chan struct{}, 1)

	var mgr *localConsoleManager
	mgr = newLocalConsoleManager(
		func(id, dataBase64 string) {
			raw, err := base64.StdEncoding.DecodeString(dataBase64)
			if err != nil {
				return
			}
			chunk := string(raw)
			if strings.Contains(chunk, "\x1b[6n") {
				mu.Lock()
				already := dsrSent[id]
				dsrSent[id] = true
				mu.Unlock()
				if !already {
					_ = mgr.Write(id, base64.StdEncoding.EncodeToString([]byte("\x1b[1;1R")))
				}
			}
			mu.Lock()
			switch id {
			case "sess-kill":
				killOut.Write(raw)
				if m := pidRe.FindStringSubmatch(killOut.String()); len(m) == 2 {
					if pid, perr := strconv.Atoi(m[1]); perr == nil && pid > 0 {
						select {
						case childPIDCh <- pid:
						default:
						}
					}
				}
			case "sess-keep":
				keepOut.Write(raw)
				if strings.Contains(keepOut.String(), "SIBLING_OK") {
					select {
					case keepOKCh <- struct{}{}:
					default:
					}
				}
			}
			mu.Unlock()
		},
		nil,
	)
	defer mgr.CloseAll()

	if err := mgr.Start(context.Background(), "sess-kill", "project", dir, 120, 30); err != nil {
		t.Fatalf("Start sess-kill failed: %v", err)
	}
	if err := mgr.Start(context.Background(), "sess-keep", "project", dir, 120, 30); err != nil {
		t.Fatalf("Start sess-keep failed: %v", err)
	}

	spawnCmd := "sleep 60 & printf 'CHILD_PID=%s\\n' $!\r"
	keepCmd := "printf '%s%s\\n' SIBLING _OK\r"
	if runtime.GOOS == "windows" {
		spawnCmd = "$p = Start-Process powershell.exe -ArgumentList '-NoProfile','-Command','Start-Sleep -Seconds 60' -NoNewWindow -PassThru; Write-Output ('CHILD_PID=' + $p.Id)\r"
		keepCmd = "Write-Output ('SIBLING' + '_OK')\r"
	}

	if err := mgr.Write("sess-kill", base64.StdEncoding.EncodeToString([]byte(spawnCmd))); err != nil {
		t.Fatalf("Write spawnCmd failed: %v", err)
	}

	var childPID int
	select {
	case childPID = <-childPIDCh:
	case <-time.After(15 * time.Second):
		mu.Lock()
		got := killOut.String()
		mu.Unlock()
		t.Fatalf("timed out waiting for child PID; got %q", got)
	}

	mgr.Close("sess-kill")
	if !waitProcessExited(childPID, 5*time.Second) {
		t.Fatalf("child process %d survived console Close()", childPID)
	}

	if err := mgr.Write("sess-keep", base64.StdEncoding.EncodeToString([]byte(keepCmd))); err != nil {
		t.Fatalf("Write keepCmd failed: %v", err)
	}
	select {
	case <-keepOKCh:
	case <-time.After(15 * time.Second):
		mu.Lock()
		got := keepOut.String()
		mu.Unlock()
		t.Fatalf("sibling console did not respond after closing sess-kill; got %q", got)
	}
}

