package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"time"

	"github.com/wailsapp/wails/v2/pkg/runtime"
)

type SelfUpdateProgress struct {
	Stage      string `json:"stage"`
	Downloaded int64  `json:"downloaded"`
	Total      int64  `json:"total"`
	Percent    int    `json:"percent"`
	Message    string `json:"message"`
}

var errInstallerUnauthorized = errors.New("installer unauthorized")

func installerPlatformForRuntime(goos, goarch string) (string, error) {
	switch goos {
	case "windows":
		return "windows", nil
	case "darwin":
		switch goarch {
		case "arm64":
			return "darwin-arm64", nil
		case "amd64":
			return "darwin-x64", nil
		default:
			return "", fmt.Errorf("неподдерживаемая архитектура macos: %s", goarch)
		}
	default:
		return "", errors.New("автообновление недоступно для этой платформы")
	}
}

func (a *App) CanSelfUpdate() bool {
	_, err := installerPlatformForRuntime(goruntime.GOOS, goruntime.GOARCH)
	return err == nil
}

func (a *App) emitUpdateProgress(stage, message string, downloaded, total int64) {
	if a.ctx == nil {
		return
	}
	pct := 0
	if total > 0 {
		pct = int((downloaded * 100) / total)
		if pct < 0 {
			pct = 0
		}
		if pct > 100 {
			pct = 100
		}
	} else if stage == "verifying" || stage == "installing" || stage == "restarting" {
		pct = 100
	}
	runtime.EventsEmit(a.ctx, "amadeus:self-update", SelfUpdateProgress{
		Stage:      stage,
		Downloaded: downloaded,
		Total:      total,
		Percent:    pct,
		Message:    message,
	})
}

func (a *App) SelfUpdate() error {
	a.updateMu.Lock()
	if a.updating {
		a.updateMu.Unlock()
		return errors.New("обновление уже выполняется")
	}
	a.updating = true
	a.updateMu.Unlock()

	fail := func(err error) error {
		a.updateMu.Lock()
		a.updating = false
		a.updateMu.Unlock()
		a.emitUpdateProgress("error", err.Error(), 0, 0)
		return err
	}

	plat, err := installerPlatformForRuntime(goruntime.GOOS, goruntime.GOARCH)
	if err != nil {
		return fail(err)
	}

	baseCtx := a.ctx
	if baseCtx == nil {
		baseCtx = context.Background()
	}
	ctx, cancel := context.WithTimeout(baseCtx, 10*time.Minute)
	defer cancel()

	a.emitUpdateProgress("downloading", "подготовка загрузки…", 0, 0)
	if err := a.performPlatformSelfUpdate(ctx, plat); err != nil {
		return fail(err)
	}

	a.emitUpdateProgress("restarting", "перезапуск Amadeus…", 0, 0)
	a.quitForUpdate()
	return nil
}

func (a *App) quitForUpdate() {
	go func() {
		time.Sleep(150 * time.Millisecond)
		if a.ctx != nil {
			runtime.Quit(a.ctx)
		}
		time.Sleep(2 * time.Second)
		os.Exit(0)
	}()
}

func (a *App) downloadInstaller(ctx context.Context, plat, destPath string, minBytes int64) error {
	url := relayOrigin + "/app/api/desktop-installer?platform=" + plat
	onProgress := func(downloaded, total int64) {
		a.emitUpdateProgress("downloading", "скачивание обновления…", downloaded, total)
	}
	_, err := downloadInstallerToFile(ctx, a.httpClient, url, destPath, minBytes, onProgress)
	if errors.Is(err, errInstallerUnauthorized) {
		if authErr := a.EnsureAuth(); authErr == nil {
			_, err = downloadInstallerToFile(ctx, a.httpClient, url, destPath, minBytes, onProgress)
		}
	}
	return err
}

func downloadInstallerToFile(
	ctx context.Context,
	client *http.Client,
	url, destPath string,
	minBytes int64,
	onProgress func(downloaded, total int64),
) (int64, error) {
	if client == nil {
		client = http.DefaultClient
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return 0, err
	}
	req.Header.Set("User-Agent", "Amadeus/2.0")
	req.Header.Set("Cache-Control", "no-cache")

	res, err := client.Do(req)
	if err != nil {
		return 0, errors.New("не удалось скачать обновление: проверь соединение")
	}
	defer res.Body.Close()

	if res.StatusCode == http.StatusUnauthorized {
		return 0, errInstallerUnauthorized
	}
	if res.StatusCode != http.StatusOK {
		return 0, fmt.Errorf("сервер вернул ошибку %d при загрузке обновления", res.StatusCode)
	}

	total := res.ContentLength
	if total > 0 && minBytes > 0 && total < minBytes {
		return 0, errors.New("сервер вернул повреждённый файл обновления")
	}

	f, err := os.OpenFile(destPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0755)
	if err != nil {
		return 0, err
	}

	closed := false
	defer func() {
		if !closed {
			_ = f.Close()
		}
	}()

	if onProgress != nil {
		onProgress(0, total)
	}

	buf := make([]byte, 32*1024)
	var written int64
	var lastEmit time.Time
	for {
		n, rerr := res.Body.Read(buf)
		if n > 0 {
			wn, werr := f.Write(buf[:n])
			written += int64(wn)
			if werr != nil {
				return written, errors.New("ошибка записи файла обновления на диск")
			}
			if onProgress != nil && time.Since(lastEmit) >= 80*time.Millisecond {
				lastEmit = time.Now()
				onProgress(written, total)
			}
		}
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			return written, errors.New("загрузка обновления прервалась")
		}
	}

	if total > 0 && written != total {
		return written, errors.New("файл обновления скачался не полностью")
	}
	if minBytes > 0 && written < minBytes {
		return written, errors.New("файл обновления слишком мал или повреждён")
	}
	if err := f.Sync(); err != nil {
		return written, err
	}
	closed = true
	if err := f.Close(); err != nil {
		return written, err
	}
	if onProgress != nil {
		onProgress(written, total)
	}
	return written, nil
}

func validatePEHeader(filePath string) error {
	f, err := os.Open(filePath)
	if err != nil {
		return err
	}
	defer f.Close()
	var magic [2]byte
	if _, err := io.ReadFull(f, magic[:]); err != nil {
		return errors.New("не удалось прочитать заголовок обновления")
	}
	if magic[0] != 'M' || magic[1] != 'Z' {
		return errors.New("скачанный файл не является исполняемым файлом windows")
	}
	return nil
}

func buildInviteTrailer(invite string) []byte {
	trimmed := strings.TrimSpace(invite)
	if validateInvite(trimmed) != nil {
		return nil
	}
	buf := make([]byte, 128)
	copy(buf, []byte(inviteTrailerHeader+trimmed+"\n"))
	return buf
}

func appendInviteTrailerIfMissing(exePath, invite string) error {
	trailer := buildInviteTrailer(invite)
	if len(trailer) == 0 {
		return nil
	}
	if existing := extractInviteFromTrailer(exePath); existing != "" {
		return nil
	}
	f, err := os.OpenFile(exePath, os.O_WRONLY|os.O_APPEND, 0755)
	if err != nil {
		return err
	}
	defer f.Close()
	if _, err := f.Write(trailer); err != nil {
		return err
	}
	return f.Sync()
}

func findMacAppBundle(exePath string) string {
	slashed := filepath.ToSlash(strings.TrimSpace(exePath))
	if slashed == "" {
		return ""
	}
	parts := strings.Split(slashed, "/")
	for i, p := range parts {
		if strings.HasSuffix(strings.ToLower(p), ".app") && len(p) > 4 {
			bundle := strings.Join(parts[:i+1], "/")
			if strings.HasPrefix(slashed, "/") && !strings.HasPrefix(bundle, "/") {
				bundle = "/" + bundle
			}
			return bundle
		}
	}
	return ""
}

func resolveMacInstallTarget(appBundle string) string {
	slashed := strings.TrimRight(filepath.ToSlash(strings.TrimSpace(appBundle)), "/")
	if slashed == "" {
		return ""
	}
	if strings.HasPrefix(slashed, "/Volumes/") || strings.Contains(slashed, "/AppTranslocation/") {
		base := path.Base(slashed)
		if base == "" || base == "." || base == "/" {
			base = "Amadeus.app"
		}
		return "/Applications/" + base
	}
	return slashed
}

func isDirWritable(dir string) bool {
	f, err := os.CreateTemp(dir, ".amadeus-writecheck-*")
	if err != nil {
		return false
	}
	name := f.Name()
	_ = f.Close()
	_ = os.Remove(name)
	return true
}

func copyFileAtomicStage(srcPath, stagePath string, mode os.FileMode) error {
	in, err := os.Open(srcPath)
	if err != nil {
		return err
	}
	defer in.Close()

	_ = os.Remove(stagePath)
	out, err := os.OpenFile(stagePath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		_ = os.Remove(stagePath)
		return err
	}
	if err := out.Sync(); err != nil {
		_ = out.Close()
		_ = os.Remove(stagePath)
		return err
	}
	return out.Close()
}

func replaceFileWithRetry(srcPath, targetPath string, attempts int, delay time.Duration) error {
	if attempts < 1 {
		attempts = 1
	}
	stagePath := targetPath + ".stage"
	backupPath := targetPath + ".old"
	if err := copyFileAtomicStage(srcPath, stagePath, 0755); err != nil {
		return err
	}

	var lastErr error
	for i := 0; i < attempts; i++ {
		_ = os.Remove(backupPath)
		hadTarget := false
		if _, statErr := os.Stat(targetPath); statErr == nil {
			if err := os.Rename(targetPath, backupPath); err != nil {
				lastErr = err
				time.Sleep(delay)
				continue
			}
			hadTarget = true
		}
		if err := os.Rename(stagePath, targetPath); err != nil {
			if hadTarget {
				_ = os.Rename(backupPath, targetPath)
			}
			lastErr = err
			time.Sleep(delay)
			continue
		}
		if hadTarget {
			_ = os.Remove(backupPath)
		}
		return nil
	}
	_ = os.Remove(stagePath)
	if lastErr != nil {
		return lastErr
	}
	return errors.New("не удалось заменить исполняемый файл")
}

func resolveCurrentExecutable() (string, error) {
	exe, err := os.Executable()
	if err != nil {
		return "", err
	}
	if resolved, lerr := filepath.EvalSymlinks(exe); lerr == nil && resolved != "" {
		return resolved, nil
	}
	return filepath.Clean(exe), nil
}
