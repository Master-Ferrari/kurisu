//go:build windows

package main

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	winDetachedProcess       = 0x00000008
	winCreateNewProcessGroup = syscall.CREATE_NEW_PROCESS_GROUP
	minWindowsExeBytes       = 1024 * 1024
)

func (a *App) performPlatformSelfUpdate(ctx context.Context, plat string) error {
	if a.desktop != nil {
		if _, err := a.desktop.request(DesktopRequest{Op: "update"}); err != nil {
			return err
		}
	}
	exePath, err := resolveCurrentExecutable()
	if err != nil {
		return errors.New("не удалось определить путь к текущему .exe")
	}
	exeDir := filepath.Dir(exePath)

	tmpFile, err := os.CreateTemp(exeDir, ".amadeus-upd-*.tmp")
	if err != nil {
		return errors.New("нет прав записи в папку приложения — перенеси .exe в обычную папку или запусти от администратора")
	}
	tmpPath := tmpFile.Name()
	_ = tmpFile.Close()
	cleanupTmp := true
	defer func() {
		if cleanupTmp {
			_ = os.Remove(tmpPath)
		}
	}()

	if err := a.downloadInstaller(ctx, plat, tmpPath, minWindowsExeBytes); err != nil {
		return err
	}

	a.emitUpdateProgress("verifying", "проверка файла…", 0, 0)
	if err := validatePEHeader(tmpPath); err != nil {
		return err
	}
	if inv := extractInviteFromTrailer(exePath); inv != "" {
		_ = appendInviteTrailerIfMissing(tmpPath, inv)
	}

	a.emitUpdateProgress("installing", "установка обновления…", 0, 0)
	helperExe := exePath + ".update.exe"
	_ = os.Remove(helperExe)
	if err := os.Rename(tmpPath, helperExe); err != nil {
		return errors.New("не удалось подготовить временный файл обновления")
	}
	cleanupTmp = false

	cmd := exec.Command(helperExe, "--apply-update", strconv.Itoa(os.Getpid()), exePath)
	cmd.Dir = exeDir
	cmd.SysProcAttr = &syscall.SysProcAttr{
		CreationFlags: winDetachedProcess | winCreateNewProcessGroup,
		HideWindow:    true,
	}
	if err := cmd.Start(); err != nil {
		_ = os.Remove(helperExe)
		return errors.New("не удалось запустить процесс обновления: " + err.Error())
	}
	_ = cmd.Process.Release()
	return nil
}

func waitProcessExitWindows(pid int, timeout time.Duration) {
	if pid <= 0 {
		return
	}
	h, err := syscall.OpenProcess(syscall.SYNCHRONIZE, false, uint32(pid))
	if err != nil {
		return
	}
	defer syscall.CloseHandle(h)
	_, _ = syscall.WaitForSingleObject(h, uint32(timeout.Milliseconds()))
}

func maybeRunApplyUpdate(args []string) bool {
	if len(args) < 3 || args[0] != "--apply-update" {
		return false
	}
	oldPid, _ := strconv.Atoi(args[1])
	targetExe := filepath.Clean(strings.TrimSpace(args[2]))
	if targetExe == "" || targetExe == "." {
		return true
	}

	waitProcessExitWindows(oldPid, 15*time.Second)
	time.Sleep(180 * time.Millisecond)

	selfExe, err := resolveCurrentExecutable()
	if err != nil {
		return true
	}
	if strings.EqualFold(selfExe, targetExe) {
		return true
	}

	if err := replaceFileWithRetry(selfExe, targetExe, 45, 150*time.Millisecond); err != nil {
		return true
	}

	relaunch := exec.Command(targetExe)
	relaunch.Dir = filepath.Dir(targetExe)
	relaunch.SysProcAttr = &syscall.SysProcAttr{
		CreationFlags: winDetachedProcess | winCreateNewProcessGroup,
	}
	if err := relaunch.Start(); err == nil {
		_ = relaunch.Process.Release()
	}
	return true
}

func cleanupStaleUpdateFiles() {
	exePath, err := resolveCurrentExecutable()
	if err != nil {
		return
	}
	lower := strings.ToLower(exePath)
	if strings.HasSuffix(lower, ".update.exe") {
		return
	}
	go func() {
		time.Sleep(600 * time.Millisecond)
		targets := []string{
			exePath + ".update.exe",
			exePath + ".old",
			exePath + ".stage",
		}
		for attempt := 0; attempt < 6; attempt++ {
			remaining := 0
			for _, p := range targets {
				if _, err := os.Stat(p); err == nil {
					if rerr := os.Remove(p); rerr != nil {
						remaining++
					}
				}
			}
			if remaining == 0 {
				return
			}
			time.Sleep(350 * time.Millisecond)
		}
	}()
}
