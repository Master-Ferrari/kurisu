package main

import (
	"context"
	"encoding/base64"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	pty "github.com/aymanbagabas/go-pty"
	"golang.org/x/crypto/ssh"
)

func consoleShell() string {
	if runtime.GOOS == "windows" {
		return filepath.Join(os.Getenv("SystemRoot"), "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
	}
	return "/bin/zsh"
}

type localConsoleSession struct {
	terminal pty.Pty
	cancel   context.CancelFunc
	writeMu  sync.Mutex
}

type localConsoleManager struct {
	mu       sync.Mutex
	sessions map[string]*localConsoleSession
	onData   func(id string, dataBase64 string)
	onClosed func(id string, errMsg string)
}

func newLocalConsoleManager(onData func(id, dataBase64 string), onClosed func(id, errMsg string)) *localConsoleManager {
	return &localConsoleManager{
		sessions: make(map[string]*localConsoleSession),
		onData:   onData,
		onClosed: onClosed,
	}
}

func (m *localConsoleManager) remove(id string, expected *localConsoleSession) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	cur, ok := m.sessions[id]
	if !ok || (expected != nil && cur != expected) {
		return false
	}
	delete(m.sessions, id)
	return true
}

func (m *localConsoleManager) Start(parent context.Context, id, target, project string, cols, rows int) error {
	id = strings.TrimSpace(id)
	if id == "" || len(id) > 128 {
		return errors.New("некорректный идентификатор консоли")
	}
	dir, err := consoleDirectory(target, project)
	if err != nil {
		return err
	}
	if parent == nil {
		parent = context.Background()
	}
	terminal, err := pty.New()
	if err != nil {
		return errors.New("не удалось запустить терминал")
	}
	if cols >= 2 && cols <= 500 && rows >= 1 && rows <= 300 {
		_ = terminal.Resize(cols, rows)
	}
	ctx, cancel := context.WithCancel(parent)
	cmd := terminal.CommandContext(ctx, consoleShell())
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "TERM=xterm-256color")
	if err := cmd.Start(); err != nil {
		cancel()
		_ = terminal.Close()
		return errors.New("не удалось запустить терминал")
	}

	sess := &localConsoleSession{
		terminal: terminal,
		cancel:   cancel,
	}

	m.mu.Lock()
	prev := m.sessions[id]
	m.sessions[id] = sess
	m.mu.Unlock()
	if prev != nil {
		prev.cancel()
		_ = prev.terminal.Close()
	}

	outputDone := make(chan struct{})
	go func() {
		defer close(outputDone)
		buf := make([]byte, 16384)
		for {
			n, rerr := terminal.Read(buf)
			if n > 0 && m.onData != nil {
				m.onData(id, base64.StdEncoding.EncodeToString(buf[:n]))
			}
			if rerr != nil {
				return
			}
		}
	}()

	go func() {
		_ = cmd.Wait()
		select {
		case <-outputDone:
		case <-ctx.Done():
		case <-time.After(200 * time.Millisecond):
		}
		cancel()
		_ = terminal.Close()
		if m.remove(id, sess) && m.onClosed != nil {
			m.onClosed(id, "")
		}
	}()

	return nil
}

func (m *localConsoleManager) Write(id, dataBase64 string) error {
	m.mu.Lock()
	sess := m.sessions[id]
	m.mu.Unlock()
	if sess == nil {
		return errors.New("сессия консоли закрыта")
	}
	raw, err := base64.StdEncoding.DecodeString(dataBase64)
	if err != nil || len(raw) == 0 || len(raw) > 65536 {
		return errors.New("некорректный ввод")
	}
	sess.writeMu.Lock()
	defer sess.writeMu.Unlock()
	_, err = sess.terminal.Write(raw)
	return err
}

func (m *localConsoleManager) Resize(id string, cols, rows int) error {
	if cols < 2 || cols > 500 || rows < 1 || rows > 300 {
		return errors.New("некорректный размер терминала")
	}
	m.mu.Lock()
	sess := m.sessions[id]
	m.mu.Unlock()
	if sess == nil {
		return errors.New("сессия консоли закрыта")
	}
	return sess.terminal.Resize(cols, rows)
}

func (m *localConsoleManager) Close(id string) {
	m.mu.Lock()
	sess := m.sessions[id]
	delete(m.sessions, id)
	m.mu.Unlock()
	if sess != nil {
		sess.cancel()
		_ = sess.terminal.Close()
	}
}

func (m *localConsoleManager) CloseAll() {
	m.mu.Lock()
	all := make([]*localConsoleSession, 0, len(m.sessions))
	for _, sess := range m.sessions {
		all = append(all, sess)
	}
	m.sessions = make(map[string]*localConsoleSession)
	m.mu.Unlock()
	for _, sess := range all {
		sess.cancel()
		_ = sess.terminal.Close()
	}
}

func (a *App) StartLocalConsole(id, target string, cols, rows int) error {
	if a.localConsole == nil {
		return errors.New("локальная консоль недоступна")
	}
	ctx := a.ctx
	if ctx == nil {
		ctx = context.Background()
	}
	project := strings.TrimSpace(a.ws.Status().LocalPath)
	return a.localConsole.Start(ctx, id, target, project, cols, rows)
}

func (a *App) WriteLocalConsole(id, dataBase64 string) error {
	if a.localConsole == nil {
		return errors.New("локальная консоль недоступна")
	}
	return a.localConsole.Write(id, dataBase64)
}

func (a *App) ResizeLocalConsole(id string, cols, rows int) error {
	if a.localConsole == nil {
		return errors.New("локальная консоль недоступна")
	}
	return a.localConsole.Resize(id, cols, rows)
}

func (a *App) CloseLocalConsole(id string) {
	if a.localConsole != nil {
		a.localConsole.Close(id)
	}
}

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
	cmd := terminal.CommandContext(ctx, consoleShell())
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
