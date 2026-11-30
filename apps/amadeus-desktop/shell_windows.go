//go:build windows

package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"os/exec"
	"strings"
	"syscall"
	"time"
	"unicode"
	"unicode/utf16"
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

func encodePowerShell(script string) string {
	units := utf16.Encode([]rune(script))
	raw := make([]byte, len(units)*2)
	for i, v := range units {
		binary.LittleEndian.PutUint16(raw[i*2:], v)
	}
	return base64.StdEncoding.EncodeToString(raw)
}

func runProjectCommand(ctx context.Context, root, script string) map[string]any {
	if len(script) == 0 || len(script) > 4096 || strings.Count(script, "\n") > 32 ||
		strings.ContainsFunc(script, func(r rune) bool { return unicode.IsControl(r) && r != '\n' && r != '\r' && r != '\t' }) {
		return map[string]any{"error": "Недопустимая команда PowerShell."}
	}
	runCtx, cancel := context.WithTimeout(ctx, 120*time.Second)
	defer cancel()

	cmd := exec.CommandContext(runCtx, "powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", encodePowerShell(script))
	cmd.Dir = root
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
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
