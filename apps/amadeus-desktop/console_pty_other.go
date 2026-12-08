//go:build !windows

package main

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	pty "github.com/aymanbagabas/go-pty"
)

func normalizeTTYMatches(ttyPath string) map[string]struct{} {
	res := map[string]struct{}{}
	ttyPath = strings.TrimSpace(ttyPath)
	if ttyPath == "" {
		return res
	}
	noDev := strings.TrimPrefix(ttyPath, "/dev/")
	if noDev != "" && noDev != "?" && noDev != "??" {
		res[noDev] = struct{}{}
	}
	base := filepath.Base(ttyPath)
	if base != "" && base != "." && base != "/" && base != "?" && base != "??" {
		res[base] = struct{}{}
		if short := strings.TrimPrefix(base, "tty"); short != "" && short != base {
			res[short] = struct{}{}
		}
	}
	return res
}

func killUnixProcessTree(rootPID int, ttyPath string) {
	if rootPID <= 0 {
		return
	}
	selfPID := os.Getpid()
	selfPGID, _ := syscall.Getpgid(selfPID)
	ttyMatches := normalizeTTYMatches(ttyPath)

	pids := map[int]struct{}{rootPID: {}}
	pgids := map[int]struct{}{}
	if pgid, err := syscall.Getpgid(rootPID); err == nil && pgid > 0 && pgid != selfPGID {
		pgids[pgid] = struct{}{}
	}

	if out, err := exec.Command("ps", "-axo", "pid=,ppid=,pgid=,tty=").Output(); err == nil {
		children := map[int][]int{}
		pgidByPID := map[int]int{}
		ttyByPID := map[int]string{}
		for _, line := range strings.Split(string(out), "\n") {
			fields := strings.Fields(line)
			if len(fields) < 4 {
				continue
			}
			pid, err1 := strconv.Atoi(fields[0])
			ppid, err2 := strconv.Atoi(fields[1])
			pgid, err3 := strconv.Atoi(fields[2])
			tty := fields[3]
			if err1 != nil || err2 != nil || err3 != nil || pid <= 0 {
				continue
			}
			children[ppid] = append(children[ppid], pid)
			pgidByPID[pid] = pgid
			ttyByPID[pid] = tty
		}
		// Never match processes on our own controlling terminal.
		if selfTTY := ttyByPID[selfPID]; selfTTY != "" {
			delete(ttyMatches, selfTTY)
		}
		if rootTTY := ttyByPID[rootPID]; rootTTY != "" && rootTTY != "?" && rootTTY != "??" && rootTTY != ttyByPID[selfPID] {
			ttyMatches[rootTTY] = struct{}{}
		}
		queue := []int{rootPID}
		for pid, tty := range ttyByPID {
			if pid == selfPID {
				continue
			}
			if _, ok := ttyMatches[tty]; ok {
				if _, seen := pids[pid]; !seen {
					pids[pid] = struct{}{}
					queue = append(queue, pid)
				}
				if pg := pgidByPID[pid]; pg > 0 && pg != selfPGID {
					pgids[pg] = struct{}{}
				}
			}
		}
		for len(queue) > 0 {
			cur := queue[0]
			queue = queue[1:]
			for _, ch := range children[cur] {
				if ch == selfPID {
					continue
				}
				if _, seen := pids[ch]; !seen {
					pids[ch] = struct{}{}
					queue = append(queue, ch)
				}
				if pg := pgidByPID[ch]; pg > 0 && pg != selfPGID {
					pgids[pg] = struct{}{}
				}
			}
		}
	}

	for pgid := range pgids {
		_ = syscall.Kill(-pgid, syscall.SIGKILL)
	}
	for pid := range pids {
		if pid != selfPID {
			_ = syscall.Kill(pid, syscall.SIGKILL)
		}
	}
}

func waitProcessExited(pid int, timeout time.Duration) bool {
	if pid <= 0 {
		return true
	}
	deadline := time.Now().Add(timeout)
	for {
		err := syscall.Kill(pid, 0)
		if errors.Is(err, syscall.ESRCH) {
			return true
		}
		if time.Now().After(deadline) {
			return false
		}
		time.Sleep(25 * time.Millisecond)
	}
}

type unixConsolePty struct {
	terminal  pty.Pty
	cmd       *pty.Cmd
	ttyName   string
	done      chan struct{}
	doneOnce  sync.Once
	closeOnce sync.Once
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
	err := p.cmd.Wait()
	p.doneOnce.Do(func() { close(p.done) })
	return err
}

func (p *unixConsolePty) Close() error {
	p.closeOnce.Do(func() {
		if p.cmd != nil && p.cmd.Process != nil {
			killUnixProcessTree(p.cmd.Process.Pid, p.ttyName)
			_ = p.cmd.Process.Kill()
		}
		_ = p.terminal.Close()
	})
	return nil
}

func startConsolePty(ctx context.Context, dir string, cols, rows int) (consolePty, error) {
	terminal, err := pty.New()
	if err != nil {
		return nil, errors.New("не удалось запустить терминал")
	}
	if cols >= 2 && cols <= 500 && rows >= 1 && rows <= 300 {
		_ = terminal.Resize(cols, rows)
	}
	ttyName := ""
	if named, ok := any(terminal).(interface{ Name() string }); ok {
		ttyName = named.Name()
	}
	// Use Command (not CommandContext) so ctx cancellation always tears down
	// the entire descendant process tree via p.Close() before the shell exits.
	cmd := terminal.Command(consoleShell())
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "TERM=xterm-256color", "COLORTERM=truecolor")
	if err := cmd.Start(); err != nil {
		_ = terminal.Close()
		return nil, errors.New("не удалось запустить терминал")
	}
	p := &unixConsolePty{
		terminal: terminal,
		cmd:      cmd,
		ttyName:  ttyName,
		done:     make(chan struct{}),
	}
	go func() {
		select {
		case <-ctx.Done():
			_ = p.Close()
		case <-p.done:
		}
	}()
	return p, nil
}
