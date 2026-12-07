//go:build !windows

package main

import (
	"context"
	"errors"
	"os"

	pty "github.com/aymanbagabas/go-pty"
)

type unixConsolePty struct {
	terminal pty.Pty
	cmd      *pty.Cmd
}

func (p *unixConsolePty) Read(b []byte) (int, error) {
	return p.terminal.Read(b)
}

func (p *unixConsolePty) Write(b []byte) (int, error) {
	return p.terminal.Write(b)
}

func (p *unixConsolePty) Resize(width, height int) error {
	return p.terminal.Resize(width, height)
}

func (p *unixConsolePty) Wait() error {
	return p.cmd.Wait()
}

func (p *unixConsolePty) Close() error {
	return p.terminal.Close()
}

func startConsolePty(ctx context.Context, dir string, cols, rows int) (consolePty, error) {
	terminal, err := pty.New()
	if err != nil {
		return nil, errors.New("не удалось запустить терминал")
	}
	if cols >= 2 && cols <= 500 && rows >= 1 && rows <= 300 {
		_ = terminal.Resize(cols, rows)
	}
	cmd := terminal.CommandContext(ctx, consoleShell())
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "TERM=xterm-256color", "COLORTERM=truecolor")
	if err := cmd.Start(); err != nil {
		_ = terminal.Close()
		return nil, errors.New("не удалось запустить терминал")
	}
	return &unixConsolePty{terminal: terminal, cmd: cmd}, nil
}
