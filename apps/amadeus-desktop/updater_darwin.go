//go:build darwin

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
)

const minMacDmgBytes = 512 * 1024

const macApplyUpdateScript = `
OLD_PID="$1"
STAGED_APP="$2"
TARGET_APP="$3"
WORK_DIR="$4"
NEEDS_ADMIN="$5"
OWNER_SPEC="$6"

i=0
while kill -0 "$OLD_PID" 2>/dev/null && [ "$i" -lt 150 ]; do
  sleep 0.1
  i=$((i + 1))
done

if [ "$NEEDS_ADMIN" = "1" ]; then
  /usr/bin/osascript - "$STAGED_APP" "$TARGET_APP" "$OWNER_SPEC" <<'APPLESCRIPT'
on run argv
  set stagedApp to item 1 of argv
  set targetApp to item 2 of argv
  set ownerSpec to item 3 of argv
  set stageDest to targetApp & ".new"
  set backupApp to targetApp & ".old"
  set shCmd to "rm -rf " & quoted form of stageDest & " " & quoted form of backupApp
  set shCmd to shCmd & " && /usr/bin/ditto " & quoted form of stagedApp & " " & quoted form of stageDest
  set shCmd to shCmd & " && (/usr/bin/xattr -cr " & quoted form of stageDest & " 2>/dev/null || true)"
  set shCmd to shCmd & " && /usr/sbin/chown -R " & quoted form of ownerSpec & " " & quoted form of stageDest
  set shCmd to shCmd & " && if [ -e " & quoted form of targetApp & " ]; then mv " & quoted form of targetApp & " " & quoted form of backupApp & "; fi"
  set shCmd to shCmd & " && (mv " & quoted form of stageDest & " " & quoted form of targetApp & " || ( [ -e " & quoted form of backupApp & " ] && mv " & quoted form of backupApp & " " & quoted form of targetApp & "; exit 1 ))"
  set shCmd to shCmd & " && rm -rf " & quoted form of backupApp
  do shell script shCmd with administrator privileges
end run
APPLESCRIPT
  STATUS=$?
  rm -rf "$WORK_DIR"
  if [ "$STATUS" -eq 0 ] && [ -d "$TARGET_APP" ]; then
    /usr/bin/open -n "$TARGET_APP"
  fi
  exit "$STATUS"
fi

STAGE_DEST="${TARGET_APP}.new.$$"
BACKUP_APP="${TARGET_APP}.old.$$"
rm -rf "$STAGE_DEST" "$BACKUP_APP"
if /usr/bin/ditto "$STAGED_APP" "$STAGE_DEST"; then
  /usr/bin/xattr -cr "$STAGE_DEST" 2>/dev/null || true
  if [ -e "$TARGET_APP" ]; then
    mv "$TARGET_APP" "$BACKUP_APP" || { rm -rf "$STAGE_DEST" "$WORK_DIR"; exit 1; }
  fi
  if mv "$STAGE_DEST" "$TARGET_APP"; then
    rm -rf "$BACKUP_APP" "$WORK_DIR"
    /usr/bin/open -n "$TARGET_APP"
    exit 0
  else
    [ -e "$BACKUP_APP" ] && mv "$BACKUP_APP" "$TARGET_APP"
  fi
fi
rm -rf "$STAGE_DEST" "$WORK_DIR"
exit 1
`

func (a *App) performPlatformSelfUpdate(ctx context.Context, plat string) error {
	exePath, err := resolveCurrentExecutable()
	if err != nil {
		return errors.New("не удалось определить путь к приложению")
	}
	currentBundle := findMacAppBundle(exePath)
	if currentBundle == "" {
		return errors.New("автообновление доступно только для пакета Amadeus.app")
	}
	targetBundle := resolveMacInstallTarget(currentBundle)

	workDir, err := os.MkdirTemp("", "amadeus-update-*")
	if err != nil {
		return errors.New("не удалось создать временную папку для обновления")
	}
	keepWorkDir := false
	defer func() {
		if !keepWorkDir {
			_ = os.RemoveAll(workDir)
		}
	}()

	dmgPath := filepath.Join(workDir, "update.dmg")
	if err := a.downloadInstaller(ctx, plat, dmgPath, minMacDmgBytes); err != nil {
		return err
	}

	a.emitUpdateProgress("verifying", "распаковка образа…", 0, 0)
	mountDir := filepath.Join(workDir, "mnt")
	if err := os.MkdirAll(mountDir, 0700); err != nil {
		return errors.New("не удалось подготовить точку монтирования образа")
	}

	attachCmd := exec.CommandContext(
		ctx,
		"/usr/bin/hdiutil",
		"attach",
		"-nobrowse",
		"-readonly",
		"-noverify",
		"-noautoopen",
		"-mountpoint",
		mountDir,
		dmgPath,
	)
	if out, err := attachCmd.CombinedOutput(); err != nil {
		msg := strings.TrimSpace(string(out))
		if msg != "" {
			return errors.New("не удалось открыть образ .dmg: " + msg)
		}
		return errors.New("не удалось открыть образ .dmg")
	}
	mounted := true
	detachDmg := func() {
		if !mounted {
			return
		}
		mounted = false
		_ = exec.Command("/usr/bin/hdiutil", "detach", "-force", mountDir).Run()
	}
	defer detachDmg()

	entries, err := os.ReadDir(mountDir)
	if err != nil {
		return errors.New("не удалось прочитать содержимое образа .dmg")
	}
	mountedApp := ""
	for _, entry := range entries {
		name := entry.Name()
		if strings.HasSuffix(strings.ToLower(name), ".app") {
			mountedApp = filepath.Join(mountDir, name)
			if name == "Amadeus.app" {
				break
			}
		}
	}
	if mountedApp == "" {
		return errors.New("в образе .dmg не найден пакет Amadeus.app")
	}

	stagedApp := filepath.Join(workDir, "Amadeus.app")
	if out, err := exec.CommandContext(ctx, "/usr/bin/ditto", mountedApp, stagedApp).CombinedOutput(); err != nil {
		msg := strings.TrimSpace(string(out))
		if msg != "" {
			return errors.New("не удалось распаковать Amadeus.app: " + msg)
		}
		return errors.New("не удалось распаковать Amadeus.app")
	}
	detachDmg()
	_ = os.Remove(dmgPath)
	_ = exec.Command("/usr/bin/xattr", "-cr", stagedApp).Run()

	macOSBinDir := filepath.Join(stagedApp, "Contents", "MacOS")
	binEntries, err := os.ReadDir(macOSBinDir)
	if err != nil || len(binEntries) == 0 {
		return errors.New("распакованный пакет Amadeus.app повреждён")
	}

	a.emitUpdateProgress("installing", "установка обновления…", 0, 0)
	parentDir := filepath.Dir(targetBundle)
	needsAdmin := "0"
	if !isDirWritable(parentDir) {
		needsAdmin = "1"
	}
	ownerSpec := strconv.Itoa(os.Getuid()) + ":" + strconv.Itoa(os.Getgid())

	devNull, _ := os.OpenFile(os.DevNull, os.O_RDWR, 0)
	if devNull != nil {
		defer devNull.Close()
	}
	helper := exec.Command(
		"/bin/sh",
		"-c",
		macApplyUpdateScript,
		"amadeus-updater",
		strconv.Itoa(os.Getpid()),
		stagedApp,
		targetBundle,
		workDir,
		needsAdmin,
		ownerSpec,
	)
	helper.Dir = "/"
	helper.Stdin = devNull
	helper.Stdout = devNull
	helper.Stderr = devNull
	helper.SysProcAttr = &syscall.SysProcAttr{
		Setsid: true,
	}
	if err := helper.Start(); err != nil {
		return errors.New("не удалось запустить процесс обновления: " + err.Error())
	}
	_ = helper.Process.Release()
	keepWorkDir = true
	return nil
}

func maybeRunApplyUpdate(args []string) bool {
	return false
}

func cleanupStaleUpdateFiles() {}
