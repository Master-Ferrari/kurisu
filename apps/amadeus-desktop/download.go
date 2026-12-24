package main

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	goruntime "runtime"
	"strings"
	"time"

	"github.com/wailsapp/wails/v2/pkg/runtime"
)

const (
	maxConcurrentBlobSaves = 16
	maxBlobSaveBytes       = 512 * 1024 * 1024 // 512 MiB
)

var (
	safeExtRe     = regexp.MustCompile(`^[A-Za-z0-9]{1,12}$`)
	winReservedRe = regexp.MustCompile(`^(?i)(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$`)
)

type SaveDownloadResult struct {
	Saved     bool   `json:"saved"`
	Cancelled bool   `json:"cancelled,omitempty"`
	Path      string `json:"path,omitempty"`
	Name      string `json:"name,omitempty"`
	Size      int64  `json:"size,omitempty"`
}

type BeginSaveBlobResult struct {
	ID        string `json:"id,omitempty"`
	Name      string `json:"name,omitempty"`
	Path      string `json:"path,omitempty"`
	Cancelled bool   `json:"cancelled,omitempty"`
}

type DownloadProgress struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	Stage      string `json:"stage"`
	Downloaded int64  `json:"downloaded"`
	Total      int64  `json:"total"`
	Percent    int    `json:"percent"`
	Path       string `json:"path,omitempty"`
	Error      string `json:"error,omitempty"`
}

type pendingSaveBlob struct {
	destPath string
	tmpPath  string
	file     *os.File
	written  int64
}

var errDownloadUnauthorized = errors.New("download unauthorized")

type sameOriginCookieJar struct {
	jar        http.CookieJar
	coreOrigin string
}

func (j sameOriginCookieJar) SetCookies(u *url.URL, cookies []*http.Cookie) {
	if j.jar != nil && isSameOriginURL(u, j.coreOrigin) {
		j.jar.SetCookies(u, cookies)
	}
}

func (j sameOriginCookieJar) Cookies(u *url.URL) []*http.Cookie {
	if j.jar == nil || !isSameOriginURL(u, j.coreOrigin) {
		return nil
	}
	return j.jar.Cookies(u)
}

func newDownloadID() string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

func effectiveURLPort(u *url.URL) string {
	if p := u.Port(); p != "" {
		return p
	}
	switch strings.ToLower(u.Scheme) {
	case "https":
		return "443"
	case "http":
		return "80"
	default:
		return ""
	}
}

func isSameOriginURL(u *url.URL, coreOrigin string) bool {
	if u == nil {
		return false
	}
	co, err := url.Parse(coreOrigin)
	if err != nil || co.Hostname() == "" {
		return false
	}
	return strings.EqualFold(u.Scheme, co.Scheme) &&
		strings.EqualFold(u.Hostname(), co.Hostname()) &&
		effectiveURLPort(u) == effectiveURLPort(co)
}

func resolveDownloadTarget(rawURL, coreOrigin string) (string, bool, error) {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" || strings.ContainsAny(trimmed, "\r\n\x00") {
		return "", false, errors.New("некорректный адрес загрузки")
	}
	if strings.HasPrefix(trimmed, "/") && !strings.HasPrefix(trimmed, "//") {
		resolved := strings.TrimRight(coreOrigin, "/") + trimmed
		u, err := url.Parse(resolved)
		if err != nil || !isSameOriginURL(u, coreOrigin) {
			return "", false, errors.New("некорректный адрес загрузки")
		}
		return u.String(), true, nil
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Hostname() == "" || u.User != nil {
		return "", false, errors.New("некорректный адрес загрузки")
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "https" && scheme != "http" {
		return "", false, errors.New("поддерживаются только HTTP и HTTPS адреса")
	}
	return u.String(), isSameOriginURL(u, coreOrigin), nil
}

func sanitizeFilenameSegment(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	// Take the last path component if separators are present.
	parts := strings.FieldsFunc(s, func(r rune) bool { return r == '/' || r == '\\' })
	if len(parts) > 0 {
		s = parts[len(parts)-1]
	}
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		if r < 0x20 || r == 0x7f {
			continue
		}
		switch r {
		case '<', '>', ':', '"', '|', '?', '*':
			b.WriteByte('_')
		default:
			b.WriteRune(r)
		}
	}
	clean := strings.TrimRight(strings.TrimSpace(b.String()), ". ")
	if clean == "" || clean == "." || clean == ".." {
		return ""
	}
	if winReservedRe.MatchString(clean) {
		clean = "_" + clean
	}
	runes := []rune(clean)
	if len(runes) > 180 {
		ext := filepath.Ext(clean)
		extRunes := []rune(ext)
		if len(extRunes) > 0 && len(extRunes) <= 16 {
			clean = string(runes[:180-len(extRunes)]) + ext
		} else {
			clean = string(runes[:180])
		}
	}
	return clean
}

func filenameFromURL(rawURL string) string {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return ""
	}
	base := path.Base(u.Path)
	if base == "" || base == "." || base == "/" {
		return ""
	}
	if unesc, uerr := url.PathUnescape(base); uerr == nil {
		base = unesc
	}
	return sanitizeFilenameSegment(base)
}

func sanitizeDownloadFilename(suggested, rawURL string) string {
	name := sanitizeFilenameSegment(suggested)
	urlName := filenameFromURL(rawURL)
	if name == "" {
		name = urlName
	} else if filepath.Ext(name) == "" && urlName != "" {
		if ext := strings.TrimPrefix(filepath.Ext(urlName), "."); safeExtRe.MatchString(ext) {
			name += "." + ext
		}
	}
	if name == "" {
		return "file"
	}
	return name
}

func buildSaveFileFilters(filename, goos string) []runtime.FileFilter {
	if goos != "windows" {
		return nil
	}
	ext := strings.TrimPrefix(filepath.Ext(filename), ".")
	allFilter := runtime.FileFilter{
		DisplayName: "Все файлы (*.*)",
		Pattern:     "*.*",
	}
	if safeExtRe.MatchString(ext) {
		return []runtime.FileFilter{
			{
				DisplayName: fmt.Sprintf("%s (*.%s)", strings.ToUpper(ext), ext),
				Pattern:     "*." + ext,
			},
			allFilter,
		}
	}
	return []runtime.FileFilter{allFilter}
}

func (a *App) defaultDownloadDir() string {
	a.dlMu.Lock()
	last := a.lastDownloadDir
	a.dlMu.Unlock()
	if last != "" {
		if st, err := os.Stat(last); err == nil && st.IsDir() {
			return last
		}
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		dl := filepath.Join(home, "Downloads")
		if st, serr := os.Stat(dl); serr == nil && st.IsDir() {
			return dl
		}
		return home
	}
	return ""
}

func (a *App) rememberDownloadDir(destPath string) {
	dir := filepath.Dir(destPath)
	if dir == "" || dir == "." {
		return
	}
	a.dlMu.Lock()
	a.lastDownloadDir = dir
	a.dlMu.Unlock()
}

func (a *App) emitDownloadProgress(ev DownloadProgress) {
	if a.ctx == nil || a.headless {
		return
	}
	if ev.Total > 0 {
		pct := int((ev.Downloaded * 100) / ev.Total)
		if pct < 0 {
			pct = 0
		}
		if pct > 100 {
			pct = 100
		}
		ev.Percent = pct
	} else if ev.Stage == "done" {
		ev.Percent = 100
	}
	runtime.EventsEmit(a.ctx, "amadeus:download", ev)
}

func (a *App) openSaveDialog(suggestedName string) (string, error) {
	if a.ctx == nil {
		return "", errors.New("окно приложения ещё не готово")
	}
	safeName := sanitizeDownloadFilename(suggestedName, "")
	destPath, err := runtime.SaveFileDialog(a.ctx, runtime.SaveDialogOptions{
		Title:                "Сохранить файл",
		DefaultDirectory:     a.defaultDownloadDir(),
		DefaultFilename:      safeName,
		Filters:              buildSaveFileFilters(safeName, goruntime.GOOS),
		CanCreateDirectories: true,
	})
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(destPath), nil
}

func downloadURLToPath(
	ctx context.Context,
	client *http.Client,
	targetURL, coreOrigin string,
	sameOrigin bool,
	deviceID, destPath string,
	onProgress func(downloaded, total int64),
) (int64, error) {
	var httpClient *http.Client
	if sameOrigin && client != nil {
		cloned := *client
		cloned.Timeout = 0
		if client.Jar != nil {
			cloned.Jar = sameOriginCookieJar{jar: client.Jar, coreOrigin: coreOrigin}
		}
		cloned.CheckRedirect = func(req *http.Request, via []*http.Request) error {
			if len(via) >= 10 {
				return errors.New("слишком много перенаправлений")
			}
			if !isSameOriginURL(req.URL, coreOrigin) {
				req.Header.Del("Cookie")
				req.Header.Del("Authorization")
				req.Header.Del("X-Amadeus-Client-Device")
			}
			return nil
		}
		httpClient = &cloned
	} else {
		httpClient = &http.Client{Timeout: 0}
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		return 0, err
	}
	req.Header.Set("User-Agent", "Amadeus/2.0")
	if sameOrigin && deviceID != "" {
		req.Header.Set("X-Amadeus-Client-Device", deviceID)
	}

	res, err := httpClient.Do(req)
	if err != nil {
		return 0, errors.New("не удалось скачать файл: проверь соединение")
	}
	defer res.Body.Close()

	if res.StatusCode == http.StatusUnauthorized && sameOrigin {
		return 0, errDownloadUnauthorized
	}
	if res.StatusCode != http.StatusOK {
		return 0, fmt.Errorf("сервер вернул ошибку %d", res.StatusCode)
	}

	dir := filepath.Dir(destPath)
	if err := os.MkdirAll(dir, 0755); err != nil {
		return 0, errors.New("не удалось создать папку для сохранения")
	}
	tmp, err := os.CreateTemp(dir, ".amadeus-dl-*.part")
	if err != nil {
		return 0, errors.New("нет доступа для записи в выбранную папку")
	}
	tmpPath := tmp.Name()
	closed := false
	committed := false
	defer func() {
		if !closed {
			_ = tmp.Close()
		}
		if !committed {
			_ = os.Remove(tmpPath)
		}
	}()

	total := res.ContentLength
	if onProgress != nil {
		onProgress(0, total)
	}

	buf := make([]byte, 64*1024)
	var written int64
	var lastEmit time.Time
	for {
		n, rerr := res.Body.Read(buf)
		if n > 0 {
			wn, werr := tmp.Write(buf[:n])
			written += int64(wn)
			if werr != nil {
				return written, errors.New("ошибка записи файла на диск")
			}
			if onProgress != nil && time.Since(lastEmit) >= 100*time.Millisecond {
				lastEmit = time.Now()
				onProgress(written, total)
			}
		}
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			return written, errors.New("загрузка файла прервалась")
		}
	}
	if total > 0 && written != total {
		return written, errors.New("файл скачался не полностью")
	}
	if err := tmp.Close(); err != nil {
		closed = true
		return written, errors.New("ошибка завершения записи файла")
	}
	closed = true

	if err := os.Rename(tmpPath, destPath); err != nil {
		return written, errors.New("не удалось сохранить файл — возможно, он открыт в другой программе")
	}
	committed = true
	if onProgress != nil {
		onProgress(written, total)
	}
	return written, nil
}

// SaveDownloadURL prompts for a destination via the native Save As dialog and streams the URL directly to disk.
func (a *App) SaveDownloadURL(rawURL, suggestedName string) (SaveDownloadResult, error) {
	targetURL, sameOrigin, err := resolveDownloadTarget(rawURL, relayOrigin)
	if err != nil {
		return SaveDownloadResult{}, err
	}
	safeName := sanitizeDownloadFilename(suggestedName, rawURL)
	destPath, err := a.openSaveDialog(safeName)
	if err != nil {
		return SaveDownloadResult{}, err
	}
	if destPath == "" {
		return SaveDownloadResult{Cancelled: true}, nil
	}
	a.rememberDownloadDir(destPath)

	id := newDownloadID()
	finalName := filepath.Base(destPath)
	baseCtx := a.ctx
	if baseCtx == nil {
		baseCtx = context.Background()
	}
	deviceID := ""
	if a.ws != nil {
		deviceID = a.ws.Status().DeviceID
	}

	onProgress := func(downloaded, total int64) {
		a.emitDownloadProgress(DownloadProgress{
			ID:         id,
			Name:       finalName,
			Stage:      "downloading",
			Downloaded: downloaded,
			Total:      total,
		})
	}

	written, err := downloadURLToPath(baseCtx, a.httpClient, targetURL, relayOrigin, sameOrigin, deviceID, destPath, onProgress)
	if errors.Is(err, errDownloadUnauthorized) && sameOrigin {
		if authErr := a.EnsureAuth(); authErr == nil {
			written, err = downloadURLToPath(baseCtx, a.httpClient, targetURL, relayOrigin, sameOrigin, deviceID, destPath, onProgress)
		}
	}
	if err != nil {
		a.emitDownloadProgress(DownloadProgress{
			ID:    id,
			Name:  finalName,
			Stage: "error",
			Error: err.Error(),
		})
		return SaveDownloadResult{}, err
	}

	a.emitDownloadProgress(DownloadProgress{
		ID:         id,
		Name:       finalName,
		Stage:      "done",
		Downloaded: written,
		Total:      written,
		Percent:    100,
		Path:       destPath,
	})
	return SaveDownloadResult{
		Saved: true,
		Path:  destPath,
		Name:  finalName,
		Size:  written,
	}, nil
}

// BeginSaveBlob opens the native Save As dialog and reserves an opaque handle for streaming blob/data chunks.
func (a *App) BeginSaveBlob(suggestedName string) (BeginSaveBlobResult, error) {
	safeName := sanitizeDownloadFilename(suggestedName, "")
	destPath, err := a.openSaveDialog(safeName)
	if err != nil {
		return BeginSaveBlobResult{}, err
	}
	if destPath == "" {
		return BeginSaveBlobResult{Cancelled: true}, nil
	}
	a.rememberDownloadDir(destPath)
	return a.beginSaveBlobAtPath(destPath)
}

func (a *App) beginSaveBlobAtPath(destPath string) (BeginSaveBlobResult, error) {
	a.dlMu.Lock()
	if a.saveBlobs == nil {
		a.saveBlobs = make(map[string]*pendingSaveBlob)
	}
	if len(a.saveBlobs) >= maxConcurrentBlobSaves {
		a.dlMu.Unlock()
		return BeginSaveBlobResult{}, errors.New("слишком много активных сохранений")
	}
	a.dlMu.Unlock()

	dir := filepath.Dir(destPath)
	if err := os.MkdirAll(dir, 0755); err != nil {
		return BeginSaveBlobResult{}, errors.New("не удалось создать папку для сохранения")
	}
	tmp, err := os.CreateTemp(dir, ".amadeus-dl-*.part")
	if err != nil {
		return BeginSaveBlobResult{}, errors.New("нет доступа для записи в выбранную папку")
	}
	id := newDownloadID()
	a.dlMu.Lock()
	a.saveBlobs[id] = &pendingSaveBlob{
		destPath: destPath,
		tmpPath:  tmp.Name(),
		file:     tmp,
	}
	a.dlMu.Unlock()

	return BeginSaveBlobResult{
		ID:   id,
		Name: filepath.Base(destPath),
		Path: destPath,
	}, nil
}

func (a *App) WriteSaveBlobChunk(id, b64 string) error {
	if b64 == "" {
		return nil
	}
	data, err := base64.StdEncoding.DecodeString(b64)
	if err != nil {
		return errors.New("некорректный блок данных")
	}
	a.dlMu.Lock()
	sess := a.saveBlobs[id]
	if sess == nil {
		a.dlMu.Unlock()
		return errors.New("сессия сохранения не найдена")
	}
	if sess.written+int64(len(data)) > maxBlobSaveBytes {
		a.dlMu.Unlock()
		a.AbortSaveBlob(id)
		return errors.New("файл превышает допустимый размер")
	}
	n, werr := sess.file.Write(data)
	sess.written += int64(n)
	a.dlMu.Unlock()
	if werr != nil {
		a.AbortSaveBlob(id)
		return errors.New("ошибка записи файла на диск")
	}
	return nil
}

func (a *App) FinishSaveBlob(id string) (SaveDownloadResult, error) {
	a.dlMu.Lock()
	sess := a.saveBlobs[id]
	delete(a.saveBlobs, id)
	a.dlMu.Unlock()
	if sess == nil {
		return SaveDownloadResult{}, errors.New("сессия сохранения не найдена")
	}
	if err := sess.file.Close(); err != nil {
		_ = os.Remove(sess.tmpPath)
		return SaveDownloadResult{}, errors.New("ошибка завершения записи файла")
	}
	if err := os.Rename(sess.tmpPath, sess.destPath); err != nil {
		_ = os.Remove(sess.tmpPath)
		return SaveDownloadResult{}, errors.New("не удалось сохранить файл — возможно, он открыт в другой программе")
	}
	return SaveDownloadResult{
		Saved: true,
		Path:  sess.destPath,
		Name:  filepath.Base(sess.destPath),
		Size:  sess.written,
	}, nil
}

func (a *App) AbortSaveBlob(id string) {
	a.dlMu.Lock()
	sess := a.saveBlobs[id]
	delete(a.saveBlobs, id)
	a.dlMu.Unlock()
	if sess == nil {
		return
	}
	_ = sess.file.Close()
	_ = os.Remove(sess.tmpPath)
}

func (a *App) cleanupSaveBlobs() {
	a.dlMu.Lock()
	sessions := a.saveBlobs
	a.saveBlobs = nil
	a.dlMu.Unlock()
	for _, sess := range sessions {
		_ = sess.file.Close()
		_ = os.Remove(sess.tmpPath)
	}
}
