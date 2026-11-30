//go:build !windows

package main

import (
	"bytes"
	"context"
	"errors"
	"os/exec"
	"strings"
	"time"
	"unicode"
)

type limitedBuffer struct {
	bytes.Buffer
	truncated bool
}

func (b *limitedBuffer) Write(p []byte) (int, error) {
	n := len(p)
	left := 16384 - b.Len()
	if left <= 0 {
		b.truncated = true
		return n, nil
	}
	if len(p) > left {
		p = p[:left]
		b.truncated = true
	}
	b.Buffer.Write(p)
	return n, nil
}

func (b *limitedBuffer) text() string {
	s := strings.ToValidUTF8(b.String(), "")
	if b.truncated {
		s += "\n[вывод сокращён]"
	}
	return s
}

func runProjectCommand(ctx context.Context, root, script string) map[string]any {
	if len(script) == 0 || len(script) > 4096 || strings.Count(script, "\n") > 32 ||
		strings.ContainsFunc(script, func(r rune) bool { return unicode.IsControl(r) && r != '\n' && r != '\r' && r != '\t' }) {
		return map[string]any{"error": "Недопустимая команда."}
	}
	runCtx, cancel := context.WithTimeout(ctx, 120*time.Second)
	defer cancel()

	shell := "/bin/zsh"
	args := []string{"-f", "-c", script}
	if _, err := exec.LookPath(shell); err != nil {
		shell = "/bin/sh"
		args = []string{"-c", script}
	}

	cmd := exec.CommandContext(runCtx, shell, args...)
	cmd.Dir = root
	var outBuf, errBuf limitedBuffer
	cmd.Stdout = &outBuf
	cmd.Stderr = &errBuf

	err := cmd.Run()
	exitCode := 0
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			exitCode = exitErr.ExitCode()
		} else {
			return map[string]any{"error": err.Error(), "stdout": outBuf.text(), "stderr": errBuf.text()}
		}
	}
	return map[string]any{
		"exitCode": exitCode,
		"stdout":   outBuf.text(),
		"stderr":   errBuf.text(),
	}
}
