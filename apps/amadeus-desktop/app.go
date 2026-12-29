package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"os"
	goruntime "runtime"
	"strings"
	"sync"
	"time"

	"github.com/wailsapp/wails/v2/pkg/runtime"
)

type resettableCookieJar struct {
	mu  sync.RWMutex
	jar *cookiejar.Jar
}

func newResettableCookieJar() *resettableCookieJar {
	jar, _ := cookiejar.New(nil)
	return &resettableCookieJar{jar: jar}
}

func (j *resettableCookieJar) SetCookies(u *url.URL, cookies []*http.Cookie) {
	j.mu.RLock()
	jar := j.jar
	j.mu.RUnlock()
	if jar != nil {
		jar.SetCookies(u, cookies)
	}
}

func (j *resettableCookieJar) Cookies(u *url.URL) []*http.Cookie {
	j.mu.RLock()
	jar := j.jar
	j.mu.RUnlock()
	if jar == nil {
		return nil
	}
	return jar.Cookies(u)
}

func (j *resettableCookieJar) Reset() {
	jar, err := cookiejar.New(nil)
	if err != nil {
		return
	}
	j.mu.Lock()
	j.jar = jar
	j.mu.Unlock()
}

type pendingPcApproval struct {
	decision chan string
	done     chan struct{}
}

type App struct {
	desktop       *desktopLink
	headless      bool
	plugins       pluginSessions
	ctx           context.Context
	cfg           localConfig
	pendingInvite string
	httpClient    *http.Client
	ws            *workspaceManager
	localConsole  *localConsoleManager
	mcp           *mcpManager
	winCtrl       winWindowCtrl

	sseMu     sync.Mutex
	sseCancel context.CancelFunc

	mcpWatchMu     sync.Mutex
	mcpWatchCancel context.CancelFunc

	approvalMu sync.Mutex
	approvals  map[string]*pendingPcApproval

	updateMu sync.Mutex
	updating bool

	dlMu            sync.Mutex
	lastDownloadDir string
	saveBlobs       map[string]*pendingSaveBlob
}

func NewApp() (*App, error) {
	jar := newResettableCookieJar()
	var cfg localConfig
	var link *desktopLink
	if dialDesktop != nil {
		link = &desktopLink{}
		hello, err := link.open()
		if err != nil {
			return nil, err
		}
		cfg = hello.Config
	} else {
		cfg, _ = loadOrCreateConfig()
	}
	app := &App{
		desktop: link,
		cfg:     cfg,
		httpClient: &http.Client{
			Jar:     jar,
			Timeout: 0, // allow long-lived SSE streams
		},
		mcp:       newMcpManager(""),
		approvals: make(map[string]*pendingPcApproval),
		saveBlobs: make(map[string]*pendingSaveBlob),
	}
	app.ws = newWorkspaceManager(
		func(st FolderStatus) {
			if app.ctx != nil {
				runtime.EventsEmit(app.ctx, "amadeus:folder", st)
			}
		},
		func(deviceId, root, command, operationID string) string {
			return app.requestUserApproval(deviceId, root, command, operationID)
		},
	)
	app.localConsole = newLocalConsoleManager(
		func(id, data string) {
			if app.ctx != nil {
				runtime.EventsEmit(app.ctx, "amadeus:local-console-data", map[string]string{
					"id":   id,
					"data": data,
				})
			}
		},
		func(id, errMsg string) {
			if app.ctx != nil {
				runtime.EventsEmit(app.ctx, "amadeus:local-console-closed", map[string]string{
					"id":    id,
					"error": errMsg,
				})
			}
		},
	)
	app.ws.SetMcpManager(app.mcp)
	return app, nil
}

func (a *App) startup(ctx context.Context) {
	a.ctx = ctx
	a.startMcpWatcher()
	if a.desktop != nil {
		go a.watchDesktop(ctx)
	}
}

func (a *App) domReady(ctx context.Context) {
	a.winCtrl.attachVisibilityHook(ctx)
	a.winCtrl.maximize(ctx)
}

func (a *App) shutdown(ctx context.Context) {
	if a.desktop != nil {
		a.desktop.close()
	}
	closePluginViews()
	a.plugins.shutdown()
	a.mcpWatchMu.Lock()
	if a.mcpWatchCancel != nil {
		a.mcpWatchCancel()
		a.mcpWatchCancel = nil
	}
	a.mcpWatchMu.Unlock()
	a.sseMu.Lock()
	if a.sseCancel != nil {
		a.sseCancel()
		a.sseCancel = nil
	}
	a.sseMu.Unlock()
	if a.localConsole != nil {
		a.localConsole.CloseAll()
	}
	a.cleanupSaveBlobs()
	a.winCtrl.cleanup()
	a.ws.Disconnect()
}

func (a *App) mcpMgr() *mcpManager {
	a.mcpWatchMu.Lock()
	defer a.mcpWatchMu.Unlock()
	return a.mcp
}

func (a *App) startMcpWatcher() {
	a.mcpWatchMu.Lock()
	mgr := a.mcp
	if a.ctx == nil || mgr == nil || a.mcpWatchCancel != nil {
		a.mcpWatchMu.Unlock()
		return
	}
	ctx, cancel := context.WithCancel(a.ctx)
	a.mcpWatchCancel = cancel
	a.mcpWatchMu.Unlock()

	go func(m *mcpManager) {
		ticker := time.NewTicker(1500 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				if changed, list := m.ReloadIfChanged(); changed {
					a.afterMcpChange(list)
				}
			}
		}
	}(mgr)
}

// startEventStream opens a direct streaming SSE connection to /app/api/events
// from Go and forwards every event immediately via Wails runtime.EventsEmit,
// bypassing Wails AssetServer's buffered HTTP ResponseWriter.
func (a *App) startEventStream() {
	if a.ctx == nil {
		return
	}
	a.sseMu.Lock()
	if a.sseCancel != nil {
		a.sseMu.Unlock()
		return
	}
	ctx, cancel := context.WithCancel(a.ctx)
	a.sseCancel = cancel
	a.sseMu.Unlock()

	go func() {
		for {
			if ctx.Err() != nil {
				return
			}
			_ = a.consumeSSEOnce(ctx)
			select {
			case <-ctx.Done():
				return
			case <-time.After(2 * time.Second):
			}
		}
	}()
}

func (a *App) consumeSSEOnce(ctx context.Context) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, getCoreOrigin()+"/app/api/events", nil)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "text/event-stream")
	req.Header.Set("Cache-Control", "no-cache")
	req.Header.Set("User-Agent", "Amadeus/2.0")

	res, err := a.httpClient.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusUnauthorized {
		_ = a.EnsureAuth()
		return errors.New("sse unauthorized")
	}
	if res.StatusCode != http.StatusOK {
		return errors.New("sse non-200")
	}

	scanner := bufio.NewScanner(res.Body)
	scanner.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
	eventName := ""
	var dataLines []string
	flush := func() {
		if len(dataLines) == 0 {
			eventName = ""
			return
		}
		ev := eventName
		if ev == "" {
			ev = "message"
		}
		payload := strings.Join(dataLines, "\n")
		eventName = ""
		dataLines = dataLines[:0]
		if a.ctx != nil {
			runtime.EventsEmit(a.ctx, "amadeus:sse", map[string]string{
				"event": ev,
				"data":  payload,
			})
		}
	}

	for scanner.Scan() {
		line := strings.TrimSuffix(scanner.Text(), "\r")
		if line == "" {
			flush()
			continue
		}
		if strings.HasPrefix(line, ":") {
			continue
		}
		if strings.HasPrefix(line, "event:") {
			eventName = strings.TrimSpace(line[len("event:"):])
		} else if strings.HasPrefix(line, "data:") {
			d := line[len("data:"):]
			if strings.HasPrefix(d, " ") {
				d = d[1:]
			}
			dataLines = append(dataLines, d)
		}
	}
	flush()
	return scanner.Err()
}

const appVersion = "3.14.11"

func (a *App) GetAppVersion() string {
	return appVersion
}

func (a *App) resetCookies() {
	if a.httpClient == nil {
		return
	}
	if rj, ok := a.httpClient.Jar.(*resettableCookieJar); ok {
		rj.Reset()
		return
	}
	if jar, err := cookiejar.New(nil); err == nil {
		a.httpClient.Jar = jar
	}
}

func (a *App) GetCoreOrigin() string {
	return getCoreOrigin()
}

func (a *App) ConsumePendingInvite() string {
	persist := strings.TrimSpace(os.Getenv("AMADEUS_PUBLIC_URL")) == ""
	selPath, _ := selectedCoreConfigPath()
	return a.consumePendingInviteWithSelectionPath(selPath, persist)
}

func (a *App) consumePendingInviteWithSelectionPath(selPath string, persistSelection bool) string {
	coreMu.Lock()
	defer coreMu.Unlock()
	tok := strings.TrimSpace(a.pendingInvite)
	a.pendingInvite = ""
	if persistSelection && selPath != "" {
		if sel, err := readCoreSelectionFile(selPath); err == nil && sel.PendingInvite != "" {
			if tok == "" {
				tok = strings.TrimSpace(sel.PendingInvite)
			}
			sel.PendingInvite = ""
			if strings.TrimSpace(sel.CoreOrigin) == "" {
				sel.CoreOrigin = relayOrigin
			}
			_ = writeCoreSelectionFile(selPath, sel)
		}
	}
	if !inviteTokenRe.MatchString(tok) {
		return ""
	}
	return tok
}

func (a *App) SetCoreOrigin(raw string) (map[string]string, error) {
	persist := strings.TrimSpace(os.Getenv("AMADEUS_PUBLIC_URL")) == ""
	selPath, _ := selectedCoreConfigPath()
	return a.setCoreOriginWithSelectionPath(raw, selPath, persist)
}

func (a *App) setCoreOriginWithSelectionPath(raw, selPath string, persistSelection bool) (map[string]string, error) {
	origin, wsURL, suffix, inviteToken, err := parseCoreInput(raw)
	if err != nil {
		return nil, err
	}
	a.updateMu.Lock()
	updating := a.updating
	a.updateMu.Unlock()
	if updating {
		return nil, errors.New("дождитесь завершения обновления")
	}

	coreMu.Lock()
	a.pendingInvite = inviteToken
	prevOrigin := relayOrigin
	if persistSelection && selPath != "" {
		_ = writeCoreSelectionFile(selPath, coreSelectionConfig{
			CoreOrigin:    origin,
			PendingInvite: inviteToken,
		})
	}
	coreMu.Unlock()

	if origin != prevOrigin {
		a.sseMu.Lock()
		if a.sseCancel != nil {
			a.sseCancel()
			a.sseCancel = nil
		}
		a.sseMu.Unlock()

		if a.ws != nil {
			a.ws.Disconnect()
		}

		a.mcpWatchMu.Lock()
		if a.mcpWatchCancel != nil {
			a.mcpWatchCancel()
			a.mcpWatchCancel = nil
		}
		a.mcpWatchMu.Unlock()

		if a.desktop != nil {
			cfg, _ := a.desktop.switchCore(func() {
				setCoreGlobals(origin, wsURL, suffix)
			})
			a.cfg = cfg
		} else {
			setCoreGlobals(origin, wsURL, suffix)
			a.cfg, _ = loadOrCreateConfig()
		}

		a.resetCookies()
		if a.ws != nil {
			a.ws.setStatus(FolderStatus{})
		}
		if a.mcpMgr() != nil {
			nextMcp := newMcpManager("")
			a.mcpWatchMu.Lock()
			a.mcp = nextMcp
			a.mcpWatchMu.Unlock()
			if a.ws != nil {
				a.ws.SetMcpManager(nextMcp)
			}
			a.startMcpWatcher()
		}
	}

	targetPath := "/app/"
	if inviteToken != "" {
		targetPath = "/app/#" + inviteToken
	}
	return map[string]string{
		"origin":      origin,
		"inviteToken": inviteToken,
		"targetPath":  targetPath,
	}, nil
}

func (a *App) AcceptAuth(invite string) error {
	trimmed := strings.TrimSpace(invite)
	if err := validateInvite(trimmed); err != nil {
		return err
	}
	payload, _ := json.Marshal(map[string]string{"invite": trimmed})
	req, err := http.NewRequestWithContext(context.Background(), http.MethodPost, getCoreOrigin()+"/app/login", bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "Amadeus/2.0")
	var jar http.CookieJar
	if a.httpClient != nil {
		jar = a.httpClient.Jar
	}
	c := &http.Client{Jar: jar, Timeout: 12 * time.Second}
	res, err := c.Do(req)
	if err != nil {
		return errors.New("не удалось подключиться к серверу Amadeus")
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return errors.New("не удалось авторизоваться по инвайту Amadeus")
	}

	_ = a.ConsumePendingInvite()
	if a.desktop != nil {
		if _, err := a.desktop.request(DesktopRequest{Op: "login", Value: trimmed}); err != nil {
			return err
		}
	} else {
		a.cfg.DeviceKey = normalizeDeviceKey(a.cfg.DeviceKey, trimmed)
	}
	a.cfg.Invite = trimmed
	if a.desktop == nil {
		_ = saveConfig(a.cfg)
	}
	a.startEventStream()
	if a.desktop != nil {
		_, err := a.desktop.request(DesktopRequest{Op: "start"})
		return err
	}
	if a.ws != nil {
		a.autoConnectStartup()
	}
	return nil
}

func (a *App) HasAuth() bool {
	return validateInvite(a.cfg.Invite) == nil
}

func (a *App) Logout() error {
	a.sseMu.Lock()
	if a.sseCancel != nil {
		a.sseCancel()
		a.sseCancel = nil
	}
	a.sseMu.Unlock()
	if a.ws != nil {
		a.ws.Disconnect()
	}
	if a.desktop != nil {
		if _, err := a.desktop.request(DesktopRequest{Op: "logout"}); err != nil {
			return err
		}
	}
	a.cfg.Invite = ""
	if a.desktop == nil {
		_ = saveConfig(a.cfg)
	}
	a.resetCookies()
	return nil
}

func (a *App) LoginWithCode(code string) error {
	trimmed := strings.TrimSpace(code)
	if trimmed == "" {
		return errors.New("Вставь код из Telegram")
	}
	payload, _ := json.Marshal(map[string]string{"code": trimmed})
	req, err := http.NewRequestWithContext(context.Background(), http.MethodPost, getCoreOrigin()+"/app/login-code", bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "Amadeus/2.0")
	c := &http.Client{Jar: a.httpClient.Jar, Timeout: 12 * time.Second}
	res, err := c.Do(req)
	if err != nil {
		return errors.New("Не удалось подключиться к серверу Amadeus")
	}
	defer res.Body.Close()

	var parsed struct {
		Ok     bool   `json:"ok"`
		Owner  string `json:"owner"`
		Invite string `json:"invite"`
		Error  string `json:"error"`
	}
	_ = json.NewDecoder(res.Body).Decode(&parsed)
	if res.StatusCode != http.StatusOK || !parsed.Ok {
		if parsed.Error != "" {
			return errors.New(parsed.Error)
		}
		if res.StatusCode == http.StatusGone {
			return errors.New("Код просрочился — нажми «Перегенерировать код» в Telegram")
		}
		return errors.New("Неверный код")
	}
	if err := validateInvite(parsed.Invite); err != nil {
		return errors.New("Сервер вернул некорректный инвайт")
	}
	_ = a.ConsumePendingInvite()
	if a.desktop != nil {
		if _, err := a.desktop.request(DesktopRequest{Op: "login", Value: parsed.Invite}); err != nil {
			return err
		}
	} else {
		a.cfg.DeviceKey = normalizeDeviceKey(a.cfg.DeviceKey, parsed.Invite)
	}
	a.cfg.Invite = parsed.Invite
	if a.desktop == nil {
		_ = saveConfig(a.cfg)
	}
	a.startEventStream()
	if a.desktop != nil {
		_, err := a.desktop.request(DesktopRequest{Op: "start"})
		return err
	}
	a.autoConnectStartup()
	return nil
}

func (a *App) autoConnectStartup() {
	if a.ctx == nil {
		return
	}
	saved := mergeSavedFolders(a.cfg.Folders, a.cfg.LastFolder, maxMountedShares)
	if len(saved) > 0 {
		_ = a.ws.ConnectFolders(a.ctx, a.cfg, saved, true)
		return
	}
	// A second window must reuse the active device, including file-only sessions.
	if a.ws.Status().DeviceID != "" || a.ws.IsTunnelActive() {
		return
	}
	// Restore paired devices even without a mounted project.
	_ = a.ws.connect(a.ctx, a.cfg, "", true)
}

func (a *App) EnsureAuth() error {
	if err := validateInvite(a.cfg.Invite); err != nil {
		return err
	}
	payload, _ := json.Marshal(map[string]string{"invite": a.cfg.Invite})
	req, err := http.NewRequestWithContext(context.Background(), http.MethodPost, getCoreOrigin()+"/app/login", bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "Amadeus/2.0")
	c := &http.Client{Jar: a.httpClient.Jar, Timeout: 12 * time.Second}
	res, err := c.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return errors.New("не удалось авторизоваться по инвайту Amadeus")
	}
	a.startEventStream()
	if a.desktop != nil {
		_, err := a.desktop.request(DesktopRequest{Op: "start"})
		return err
	}
	a.autoConnectStartup()
	return nil
}

func (a *App) PickFolder() (FolderStatus, error) {
	dir, err := runtime.OpenDirectoryDialog(a.ctx, runtime.OpenDialogOptions{
		Title: "Выбери рабочую папку проекта для Amadeus",
	})
	if err != nil {
		return a.ws.Status(), err
	}
	if dir == "" {
		return a.ws.Status(), nil
	}
	return a.ConnectFolder(dir)
}

func (a *App) ConnectFolder(dir string) (FolderStatus, error) {
	if strings.TrimSpace(dir) == "" {
		return a.ws.Status(), nil
	}
	if a.desktop != nil {
		r, err := a.desktop.request(DesktopRequest{Op: "connect", Value: dir})
		return r.Status, err
	}
	if err := a.ws.Connect(a.ctx, a.cfg, dir); err != nil {
		return a.ws.Status(), err
	}
	a.cfg.LastFolder = dir
	a.cfg.Folders = mergeSavedFolders(a.cfg.Folders, dir, maxMountedShares)
	return a.ws.Status(), saveConfig(a.cfg)
}

func (a *App) RemoveFolder(id string) (FolderStatus, error) {
	if a.desktop != nil {
		r, err := a.desktop.request(DesktopRequest{Op: "remove-folder", Value: id})
		return r.Status, err
	}
	if err := a.ws.removeFolder(a.ctx, a.cfg, id); err != nil {
		return a.ws.Status(), err
	}
	saved := mergeSavedFolders(a.cfg.Folders, a.cfg.LastFolder, maxMountedShares)
	a.cfg.Folders = nil
	for _, dir := range saved {
		if shareIDForPath(dir) != id {
			a.cfg.Folders = append(a.cfg.Folders, dir)
		}
	}
	a.cfg.LastFolder = a.ws.primaryRootPath()
	return a.ws.Status(), saveConfig(a.cfg)
}

func (a *App) EnableConsole() (FolderStatus, error) {
	if a.desktop != nil {
		r, err := a.desktop.request(DesktopRequest{Op: "console"})
		return r.Status, err
	}
	if err := a.ws.connect(a.ctx, a.cfg, "", false); err != nil {
		return a.ws.Status(), err
	}
	a.cfg.ConsolePresence = true
	_ = saveConfig(a.cfg)
	return a.ws.Status(), nil
}

func (a *App) DisconnectFolder() FolderStatus {
	if a.desktop != nil {
		r, _ := a.desktop.request(DesktopRequest{Op: "disconnect"})
		return r.Status
	}
	a.ws.Disconnect()
	if a.ctx != nil {
		_ = a.ws.connect(a.ctx, a.cfg, "", true)
	}
	return a.ws.Status()
}

func (a *App) afterMcpChange(list []McpServerConfig) {
	if a.ctx != nil && !a.headless {
		runtime.EventsEmit(a.ctx, "amadeus:mcps", list)
	}
	if a.desktop != nil {
		return
	}
	mgr := a.mcpMgr()
	if mgr != nil && mgr.HasEnabled() && !a.ws.IsTunnelActive() && a.ctx != nil && validateInvite(a.cfg.Invite) == nil {
		_ = a.ws.connect(a.ctx, a.cfg, "", false)
		return
	}
	go func() {
		_ = a.ws.SyncMcps(a.ctx)
	}()
}

func (a *App) ListMcpServers() []McpServerConfig {
	mgr := a.mcpMgr()
	if mgr == nil {
		return nil
	}
	changed, list := mgr.ReloadIfChanged()
	if changed {
		a.afterMcpChange(list)
	}
	return list
}

func (a *App) SaveMcpServer(cfg McpServerConfig, previousName string) ([]McpServerConfig, error) {
	if a.desktop != nil {
		return a.sharedMcpChange(DesktopRequest{Op: "mcp-save", Server: cfg, Value: previousName})
	}
	list, err := a.mcpMgr().Save(cfg, previousName)
	if err != nil {
		return nil, err
	}
	a.afterMcpChange(list)
	return list, nil
}

func (a *App) DeleteMcpServer(name string) ([]McpServerConfig, error) {
	if a.desktop != nil {
		return a.sharedMcpChange(DesktopRequest{Op: "mcp-delete", Value: name})
	}
	list, err := a.mcpMgr().Delete(name)
	if err != nil {
		return nil, err
	}
	a.afterMcpChange(list)
	return list, nil
}

func (a *App) ToggleMcpServer(name string, enabled bool) ([]McpServerConfig, error) {
	if a.desktop != nil {
		return a.sharedMcpChange(DesktopRequest{Op: "mcp-toggle", Value: name, Enabled: enabled})
	}
	list, err := a.mcpMgr().Toggle(name, enabled)
	if err != nil {
		return nil, err
	}
	a.afterMcpChange(list)
	return list, nil
}

func (a *App) ImportMcpJson(raw string) ([]McpServerConfig, error) {
	if a.desktop != nil {
		return a.sharedMcpChange(DesktopRequest{Op: "mcp-import", Value: raw})
	}
	list, err := a.mcpMgr().ImportJSON(raw)
	if err != nil {
		return nil, err
	}
	a.afterMcpChange(list)
	return list, nil
}

func (a *App) ExportMcpJson() (string, error) {
	return a.mcpMgr().ExportJSON()
}

func (a *App) TestMcpServer(cfg McpServerConfig) McpTestResult {
	ctx := a.ctx
	if ctx == nil {
		ctx = context.Background()
	}
	return a.mcpMgr().TestServer(ctx, cfg, a.ws.Status().LocalPath)
}

func (a *App) OpenMcpConfigFile() error {
	p, err := a.mcpMgr().EnsureConfigFile()
	if err != nil {
		return err
	}
	return openPathInFileManager(p)
}

func (a *App) GetFolderStatus() FolderStatus {
	return a.ws.Status()
}

func (a *App) SetAutoApprove(enabled bool) {
	if a.desktop != nil {
		_, _ = a.desktop.request(DesktopRequest{Op: "auto", Enabled: enabled})
		return
	}
	a.ws.SetAutoApprove(enabled)
}

func (a *App) GetPlatform() string {
	return goruntime.GOOS
}

func (a *App) WindowMinimize() {
	if a.ctx != nil {
		runtime.WindowMinimise(a.ctx)
	}
}

func (a *App) WindowToggleMaximize() bool {
	return a.winCtrl.toggleMaximize(a.ctx)
}

func (a *App) WindowIsMaximized() bool {
	return a.winCtrl.isMaximized(a.ctx)
}

func (a *App) WindowBeginResize(edge string) {
	a.winCtrl.beginResize(edge)
}

func (a *App) WindowUpdateResize() {
	a.winCtrl.updateResize()
}

func (a *App) WindowEndResize() {
	a.winCtrl.endResize()
}

func (a *App) WindowClose() {
	if a.ctx != nil {
		runtime.Quit(a.ctx)
	}
}

func (a *App) SetMinWindowSize(width, height int) {
	if width < 380 {
		width = 380
	}
	if height < 360 {
		height = 360
	}
	a.winCtrl.setMinSize(width, height)
	if a.ctx != nil {
		runtime.WindowSetMinSize(a.ctx, width, height)
		if !a.winCtrl.isMaximized(a.ctx) {
			curW, curH := runtime.WindowGetSize(a.ctx)
			if curW < width || curH < height {
				if curW < width {
					curW = width
				}
				if curH < height {
					curH = height
				}
				runtime.WindowSetSize(a.ctx, curW, curH)
			}
		}
	}
}

func (a *App) SetMinWindowWidth(width int) {
	a.SetMinWindowSize(width, 460)
}

func (a *App) ScaleWindow(fromScale, toScale float64) {
	if fromScale <= 0 || toScale <= 0 || fromScale == toScale {
		return
	}
	if goruntime.GOOS == "windows" {
		a.winCtrl.scaleWindow(fromScale, toScale)
		return
	}
	if a.ctx == nil || a.winCtrl.isMaximized(a.ctx) {
		return
	}
	curW, curH := runtime.WindowGetSize(a.ctx)
	ratio := toScale / fromScale
	newW := int(float64(curW) * ratio)
	newH := int(float64(curH) * ratio)
	if newW < 420 {
		newW = 420
	}
	if newH < 460 {
		newH = 460
	}
	runtime.WindowSetSize(a.ctx, newW, newH)
}

func (a *App) IsWindowFocused() bool {
	return a.winCtrl.isWindowFocused()
}

func (a *App) NotifyIfInactive(title, body string, force bool) bool {
	if !a.acceptDesktopNotification() {
		return false
	}
	return a.winCtrl.showNotification(title, body, force)
}

// OpenInExplorer reveals a folder or file on this PC using Windows Explorer or macOS Finder.
func (a *App) OpenInExplorer(rawTarget string) error {
	st := a.ws.Status()
	roots := make([]string, 0, len(st.Folders)+2)
	if st.LocalPath != "" {
		roots = append(roots, st.LocalPath)
	}
	for _, f := range st.Folders {
		if f.LocalPath != "" {
			roots = append(roots, f.LocalPath)
		}
	}
	if a.cfg.LastFolder != "" {
		roots = append(roots, a.cfg.LastFolder)
	}
	candidate, err := resolveExplorerTarget(rawTarget, roots)
	if err != nil {
		return err
	}
	return openPathInFileManager(candidate)
}

func (a *App) requestUserApproval(deviceId, root, command, operationID string) string {
	if a.ctx == nil {
		return "unavailable"
	}
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	id := approvalPromptID(operationID, hex.EncodeToString(b))
	prompt := &pendingPcApproval{decision: make(chan string), done: make(chan struct{})}

	a.approvalMu.Lock()
	a.approvals[id] = prompt
	a.approvalMu.Unlock()
	defer func() {
		a.approvalMu.Lock()
		delete(a.approvals, id)
		close(prompt.done)
		a.approvalMu.Unlock()
		runtime.EventsEmit(a.ctx, "amadeus:approval-ended", id)
	}()

	runtime.EventsEmit(a.ctx, "amadeus:approval", map[string]string{
		"id":       id,
		"deviceId": deviceId,
		"root":     root,
		"command":  command,
	})

	select {
	case dec := <-prompt.decision:
		return dec
	case <-time.After(90 * time.Second):
		return "expired"
	case <-a.ctx.Done():
		return "unavailable"
	}
}

func (a *App) RespondApproval(id, decision string) bool {
	if a.desktop != nil {
		r, err := a.desktop.request(DesktopRequest{Op: "answer", ID: id, Value: decision})
		return err == nil && r.OK
	}
	a.approvalMu.Lock()
	prompt := a.approvals[id]
	a.approvalMu.Unlock()
	if prompt == nil {
		return false
	}
	select {
	case prompt.decision <- decision:
		return true
	case <-prompt.done:
		return false
	}
}

// The local launcher is available even when the relay cannot be reached.
func serveLauncher(w http.ResponseWriter, status int) {
	page, err := assets.ReadFile("frontend/dist/index.html")
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_, _ = w.Write(page)
}

// ProxyHandler forwards /app and /app/* from Wails WebView to the selected Core
// using Go's authenticated CookieJar so there are zero CORS or SameSite cookie issues.
func isAllowedProxyPath(targetPath string) bool {
	if targetPath != "/app" && !strings.HasPrefix(targetPath, "/app/") {
		return false
	}
	for _, seg := range strings.Split(targetPath, "/") {
		if seg == ".." {
			return false
		}
	}
	return true
}

func newNoRedirectProxyClient(base *http.Client) *http.Client {
	var c http.Client
	if base != nil {
		c = *base
	}
	c.CheckRedirect = func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}
	return &c
}

func (a *App) ProxyHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		targetPath := r.URL.Path
		if targetPath == "/" || targetPath == "" {
			serveLauncher(w, http.StatusOK)
			return
		}
		if !isAllowedProxyPath(targetPath) {
			http.NotFound(w, r)
			return
		}
		targetURL := getCoreOrigin() + targetPath
		if r.URL.RawQuery != "" {
			targetURL += "?" + r.URL.RawQuery
		}

		ctx := r.Context()
		entry := r.Method == http.MethodGet && (targetPath == "/app/" || targetPath == "/app")
		var deadline *time.Timer
		if entry {
			var cancel context.CancelFunc
			ctx, cancel = context.WithCancel(ctx)
			deadline = time.AfterFunc(3*time.Second, cancel)
			defer deadline.Stop()
			defer cancel()
		}
		upReq, err := http.NewRequestWithContext(ctx, r.Method, targetURL, r.Body)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadGateway)
			return
		}
		if ct := r.Header.Get("Content-Type"); ct != "" {
			upReq.Header.Set("Content-Type", ct)
		}
		if acc := r.Header.Get("Accept"); acc != "" {
			upReq.Header.Set("Accept", acc)
		}
		var devID string
		if a.ws != nil {
			devID = a.ws.Status().DeviceID
		}
		if devID != "" {
			upReq.Header.Set("X-Amadeus-Client-Device", devID)
		}
		upReq.Header.Set("User-Agent", "Amadeus/2.0")

		upRes, err := newNoRedirectProxyClient(a.httpClient).Do(upReq)
		if deadline != nil {
			deadline.Stop()
		}
		if err != nil {
			if entry {
				serveLauncher(w, http.StatusServiceUnavailable)
				return
			}
			http.Error(w, "Не удалось подключиться к серверу Amadeus: "+err.Error(), http.StatusBadGateway)
			return
		}
		defer upRes.Body.Close()

		for k, vals := range upRes.Header {
			kl := strings.ToLower(k)
			if kl == "set-cookie" || kl == "transfer-encoding" || kl == "connection" {
				continue
			}
			for _, v := range vals {
				w.Header().Add(k, v)
			}
		}
		w.WriteHeader(upRes.StatusCode)

		if flusher, ok := w.(http.Flusher); ok && strings.Contains(upRes.Header.Get("Content-Type"), "text/event-stream") {
			buf := make([]byte, 4096)
			for {
				n, rerr := upRes.Body.Read(buf)
				if n > 0 {
					_, _ = w.Write(buf[:n])
					flusher.Flush()
				}
				if rerr != nil {
					return
				}
			}
		}
		_, _ = io.Copy(w, upRes.Body)
	})
}
