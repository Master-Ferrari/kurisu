package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	wails "github.com/wailsapp/wails/v2/pkg/runtime"
)

// Amadeus downloads and verifies native helpers by SHA-256 from the relay origin.
// The webview cannot supply arbitrary executable paths or startup arguments.
const helperLimit = 32 << 20

func helperDir(id string) (string, error) {
	if !pluginName.MatchString(id) {
		return "", errors.New("неверный id плагина")
	}
	cfg, err := configPath()
	if err != nil {
		return "", err
	}
	return filepath.Join(filepath.Dir(cfg), "native", "plugin-"+id), nil
}

func normalizeNativeSource(source string) string {
	switch strings.ToLower(strings.TrimSpace(source)) {
	case "local":
		return "local"
	case "catalog":
		return "catalog"
	default:
		return "auto"
	}
}

func managedHelperURL(id, source string) string {
	u := relayOrigin + "/app/api/plugins/native/" + id + "-v1-" + runtime.GOOS + "-" + runtime.GOARCH + ".bin"
	if s := normalizeNativeSource(source); s != "auto" {
		u += "?source=" + s
	}
	return u
}

func (a *App) PluginInstallManaged(id string, version int, expectedHash string, source string) (string, error) {
	dir, err := helperDir(id)
	if err != nil || version != 1 {
		return "", errors.New("неподдерживаемый плагин или версия IPC")
	}
	cleanHash := strings.ToLower(strings.TrimSpace(expectedHash))
	if _, err := hex.DecodeString(cleanHash); err != nil || len(cleanHash) != 64 {
		return "", errors.New("некорректная контрольная сумма программы")
	}
	cleanSource := normalizeNativeSource(source)
	s := &a.plugins
	s.picking.Lock()
	defer s.picking.Unlock()
	ctx, cancel := context.WithTimeout(a.ctx, 90*time.Second)
	defer cancel()
	client := http.Client{Jar: a.httpClient.Jar, Transport: a.httpClient.Transport}
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	url := managedHelperURL(id, cleanSource)
	path, err := prepareHelper(ctx, &client, url, dir, true, func(hash string) bool {
		return strings.EqualFold(hash, cleanHash)
	})
	if err != nil || path == "" {
		return "", err
	}
	_ = os.WriteFile(filepath.Join(dir, "source"), []byte(cleanSource), 0600)
	return s.start(exec.Command(path))
}

func (a *App) PluginStartManaged(id string, version int, interactive bool) (string, error) {
	dir, err := helperDir(id)
	if err != nil || version != 1 {
		return "", errors.New("неподдерживаемый плагин или версия IPC")
	}
	s := &a.plugins
	if interactive {
		if !s.picking.TryLock() {
			return "", errors.New("уже идёт подключение программы")
		}
	} else {
		s.picking.Lock()
	}
	defer s.picking.Unlock()
	ctx, cancel := context.WithTimeout(a.ctx, 90*time.Second)
	defer cancel()
	client := http.Client{Jar: a.httpClient.Jar, Transport: a.httpClient.Transport}
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	savedSource, _ := os.ReadFile(filepath.Join(dir, "source"))
	url := managedHelperURL(id, string(savedSource))
	path, err := prepareHelper(ctx, &client, url, dir, interactive, func(hash string) bool {
		answer, err := wails.MessageDialog(a.ctx, wails.MessageDialogOptions{
			Type: wails.QuestionDialog, Title: "установка программы Amadeus",
			Message: "скачать и запустить программу для «" + id + "» из Amadeus?\n\nона работает с вашими правами. при включении плагина эта версия будет запускаться автоматически.\n\nSHA-256 " + hash,
			Buttons: []string{"разрешить", "отмена"}, DefaultButton: "отмена", CancelButton: "отмена",
		})
		return err == nil && (answer == "Yes" || answer == "разрешить")
	})
	if err != nil || path == "" {
		return "", err
	}
	return s.start(exec.Command(path))
}

func prepareHelper(ctx context.Context, client *http.Client, url, dir string, interactive bool, confirm func(string) bool) (string, error) {
	receipt := filepath.Join(dir, "approved")
	data, _ := os.ReadFile(receipt)
	if !interactive && len(data) != 64 {
		return "", nil
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodHead, url, nil)
	if err != nil {
		return "", err
	}
	res, err := client.Do(req)
	if err != nil {
		return "", errors.New("не удалось проверить версию программы")
	}
	res.Body.Close()
	hash := strings.ToLower(strings.TrimSpace(res.Header.Get("X-Amadeus-SHA256")))
	if _, err := hex.DecodeString(hash); err != nil || len(hash) != 64 || res.StatusCode != http.StatusOK {
		return "", errors.New("нет сборки программы для этого компьютера")
	}
	dest := filepath.Join(dir, hash+".exe")
	if string(data) == hash && helperMatches(dest, hash) {
		return dest, nil
	}
	if !interactive {
		return "", nil
	}
	if !confirm(hash) {
		return "", errors.New("установка отменена")
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return "", err
	}
	req.Method = http.MethodGet
	res, err = client.Do(req)
	if err != nil {
		return "", errors.New("не удалось скачать программу")
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return "", errors.New("не удалось скачать программу")
	}
	tmp, err := os.CreateTemp(dir, ".install-*")
	if err != nil {
		return "", err
	}
	defer os.Remove(tmp.Name())
	n, copyErr := io.Copy(tmp, io.LimitReader(res.Body, helperLimit+1))
	if err := tmp.Close(); err != nil || copyErr != nil || n > helperLimit || !helperMatches(tmp.Name(), hash) {
		return "", errors.New("не удалось проверить файл программы")
	}
	if err := os.Chmod(tmp.Name(), 0700); err != nil {
		return "", err
	}
	if err := os.Rename(tmp.Name(), dest); err != nil {
		return "", err
	}
	if err := os.WriteFile(receipt, []byte(hash), 0600); err != nil {
		return "", err
	}
	return dest, nil
}

func helperMatches(path, hash string) bool {
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() < 1 || info.Size() > helperLimit {
		return false
	}
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer f.Close()
	h := sha256.New()
	_, err = io.Copy(h, io.LimitReader(f, helperLimit+1))
	return err == nil && fmt.Sprintf("%x", h.Sum(nil)) == hash
}

func (a *App) PluginRunning(token string) bool {
	a.plugins.mu.Lock()
	defer a.plugins.mu.Unlock()
	return a.plugins.live[token] != nil
}

func (a *App) PluginForgetManaged(id string) error {
	dir, err := helperDir(id)
	if err != nil {
		return err
	}
	a.plugins.picking.Lock()
	defer a.plugins.picking.Unlock()
	for _, name := range []string{"approved", "source"} {
		if err := os.Remove(filepath.Join(dir, name)); err != nil && !os.IsNotExist(err) {
			return err
		}
	}
	entries, _ := os.ReadDir(dir)
	for _, entry := range entries {
		if strings.HasSuffix(entry.Name(), ".exe") && len(entry.Name()) == 68 {
			_ = os.Remove(filepath.Join(dir, entry.Name()))
		}
	}
	return nil
}
