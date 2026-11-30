package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/cookiejar"
	goruntime "runtime"
	"strings"
	"sync"
	"time"

	"github.com/wailsapp/wails/v2/pkg/runtime"
)

type App struct {
	ctx        context.Context
	cfg        localConfig
	httpClient *http.Client
	ws         *workspaceManager
	winCtrl    winWindowCtrl

	approvalMu sync.Mutex
	approvals  map[string]chan string
}

func NewApp() *App {
	jar, _ := cookiejar.New(nil)
	cfg, _ := loadOrCreateConfig()
	app := &App{
		cfg: cfg,
		httpClient: &http.Client{
			Jar:     jar,
			Timeout: 0, // allow long-lived SSE streams
		},
		approvals: make(map[string]chan string),
	}
	app.ws = newWorkspaceManager(
		func(st FolderStatus) {
			if app.ctx != nil {
				runtime.EventsEmit(app.ctx, "amadeus:folder", st)
			}
		},
		func(root, command string) string {
			return app.requestUserApproval(root, command)
		},
	)
	return app
}

func (a *App) startup(ctx context.Context) {
	a.ctx = ctx
	_ = a.EnsureAuth()
}

func (a *App) domReady(ctx context.Context) {
	a.winCtrl.maximize(ctx)
}

func (a *App) shutdown(ctx context.Context) {
	a.ws.Disconnect()
}

func (a *App) EnsureAuth() error {
	if err := validateInvite(a.cfg.Invite); err != nil {
		return err
	}
	payload, _ := json.Marshal(map[string]string{"invite": a.cfg.Invite})
	req, err := http.NewRequestWithContext(context.Background(), http.MethodPost, relayOrigin+"/app/login", bytes.NewReader(payload))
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
	return nil
}

func (a *App) PickFolder() (FolderStatus, error) {
	dir, err := runtime.OpenDirectoryDialog(a.ctx, runtime.OpenDialogOptions{
		Title:            "Выбери рабочую папку проекта для Amadeus",
		DefaultDirectory: a.cfg.LastFolder,
	})
	if err != nil {
		return a.ws.Status(), err
	}
	if dir == "" {
		return a.ws.Status(), nil
	}
	a.cfg.LastFolder = dir
	_ = saveConfig(a.cfg)
	if err := a.ws.Connect(a.ctx, a.cfg, dir); err != nil {
		return a.ws.Status(), err
	}
	return a.ws.Status(), nil
}

func (a *App) ConnectFolder(dir string) (FolderStatus, error) {
	if strings.TrimSpace(dir) == "" {
		return a.ws.Status(), nil
	}
	a.cfg.LastFolder = dir
	_ = saveConfig(a.cfg)
	if err := a.ws.Connect(a.ctx, a.cfg, dir); err != nil {
		return a.ws.Status(), err
	}
	return a.ws.Status(), nil
}

func (a *App) DisconnectFolder() FolderStatus {
	a.ws.Disconnect()
	return a.ws.Status()
}

func (a *App) GetFolderStatus() FolderStatus {
	return a.ws.Status()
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

func (a *App) requestUserApproval(root, command string) string {
	if a.ctx == nil {
		return "deny"
	}
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	id := hex.EncodeToString(b)
	ch := make(chan string, 1)

	a.approvalMu.Lock()
	a.approvals[id] = ch
	a.approvalMu.Unlock()
	defer func() {
		a.approvalMu.Lock()
		delete(a.approvals, id)
		a.approvalMu.Unlock()
	}()

	runtime.EventsEmit(a.ctx, "amadeus:approval", map[string]string{
		"id":      id,
		"root":    root,
		"command": command,
	})

	select {
	case dec := <-ch:
		return dec
	case <-time.After(90 * time.Second):
		return "deny"
	case <-a.ctx.Done():
		return "deny"
	}
}

func (a *App) RespondApproval(id, decision string) {
	a.approvalMu.Lock()
	ch := a.approvals[id]
	a.approvalMu.Unlock()
	if ch != nil {
		select {
		case ch <- decision:
		default:
		}
	}
}

// ProxyHandler forwards /, /app, and /app/* from Wails WebView to https://amadeus.master-ferrari.com
// using Go's authenticated CookieJar so there are zero CORS or SameSite cookie issues.
func (a *App) ProxyHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		targetPath := r.URL.Path
		if targetPath == "/" || targetPath == "" {
			targetPath = "/app/"
		}
		if !strings.HasPrefix(targetPath, "/app") {
			http.NotFound(w, r)
			return
		}
		targetURL := relayOrigin + targetPath
		if r.URL.RawQuery != "" {
			targetURL += "?" + r.URL.RawQuery
		}

		upReq, err := http.NewRequestWithContext(r.Context(), r.Method, targetURL, r.Body)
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
		upReq.Header.Set("User-Agent", "Amadeus/2.0")

		upRes, err := a.httpClient.Do(upReq)
		if err != nil {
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
