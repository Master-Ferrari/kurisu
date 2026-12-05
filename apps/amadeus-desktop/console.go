package main

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	pty "github.com/aymanbagabas/go-pty"
	"golang.org/x/crypto/ssh"
)

func (a *App) StopConsole() {
	a.ws.mu.Lock()
	cancel := a.ws.consoleCancel
	a.ws.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

func (m *workspaceManager) setConsoleCancel(cancel context.CancelFunc) {
	m.mu.Lock()
	m.consoleCancel = cancel
	m.status.ConsoleActive = cancel != nil
	status := m.status
	m.mu.Unlock()
	if m.onStatus != nil {
		m.onStatus(status)
	}
}

// The only startup locations are selected locally. The peer cannot supply a command.
func consoleDirectory(target string, project string) (string, error) {
	switch target {
	case "project":
		if project != "" {
			return project, nil
		}
	case "home":
		return os.UserHomeDir()
	}
	return "", errors.New("неизвестная среда консоли")
}

func (m *workspaceManager) serveConsole(parent context.Context, request ssh.NewChannel, project string, claim func(context.Context, string, string) bool) {
	target, permit, ok := strings.Cut(string(request.ExtraData()), ":")
	dir, err := consoleDirectory(target, project)
	if err != nil || !ok || len(permit) != 64 || claim == nil {
		request.Reject(ssh.Prohibited, "консоль недоступна")
		return
	}
	ch, requests, err := request.Accept()
	if err != nil {
		return
	}
	defer ch.Close()
	ctx, cancel := context.WithTimeout(parent, time.Hour)
	defer cancel()
	sizes := make(chan struct{ Width, Height uint32 }, 1)
	go func() {
		defer cancel()
		for r := range requests {
			var size struct{ Width, Height uint32 }
			valid := r.Type == "window-change" && ssh.Unmarshal(r.Payload, &size) == nil &&
				size.Width >= 2 && size.Width <= 500 && size.Height >= 1 && size.Height <= 300
			if valid {
				select {
				case <-sizes:
				default:
				}
				sizes <- size
			}
			if r.WantReply {
				r.Reply(valid, nil)
			}
		}
	}()
	if !claim(ctx, target, permit) || ctx.Err() != nil {
		io.WriteString(ch, "denied\n")
		return
	}

	terminal, err := pty.New()
	if err != nil {
		io.WriteString(ch, "unavailable\n")
		return
	}
	defer terminal.Close()
	shell := "/bin/zsh"
	if runtime.GOOS == "windows" {
		shell = filepath.Join(os.Getenv("SystemRoot"), "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
	}
	cmd := terminal.CommandContext(ctx, shell)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "TERM=xterm-256color")
	if err := cmd.Start(); err != nil {
		io.WriteString(ch, "unavailable\n")
		return
	}
	m.setConsoleCancel(cancel)
	defer m.setConsoleCancel(nil)
	io.WriteString(ch, "ready\n")
	go func() { io.Copy(terminal, ch); cancel() }()
	outputDone := make(chan struct{})
	go func() {
		_, err := io.Copy(ch, terminal)
		close(outputDone)
		if err != nil {
			cancel()
			// ConPTY can emit a final screen update while its handle is closing.
			io.Copy(io.Discard, terminal)
		}
	}()
	go func() {
		for {
			select {
			case <-ctx.Done():
				return
			case size := <-sizes:
				terminal.Resize(int(size.Width), int(size.Height))
			}
		}
	}()
	cmd.Wait()
	select {
	case <-outputDone:
	case <-ctx.Done():
	case <-time.After(200 * time.Millisecond):
	}
	ch.Close()
}
