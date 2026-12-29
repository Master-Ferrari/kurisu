package main

import (
	"context"
	"errors"
	"net"
	"net/rpc"
	"net/rpc/jsonrpc"
	"os"
	"os/exec"
	"sync"
	"syscall"
	"time"

	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"
)

func init() {
	dialDesktop = connectDesktop
	runDesktopHost = serveDesktop
}

func desktopPipe() (string, string, error) {
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return "", "", err
	}
	sid := user.User.Sid.String()
	return `\\.\pipe\Amadeus.Workspace.v1.` + sid + getProfileSuffix(), sid, nil
}

func connectDesktop() (net.Conn, error) {
	path, sid, err := desktopPipe()
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for attempt := 0; ; attempt++ {
		conn, err := dialDesktopPipe(ctx, path, sid)
		if err == nil {
			return conn, nil
		}
		if ctx.Err() != nil || !errors.Is(err, windows.ERROR_FILE_NOT_FOUND) {
			return nil, err
		}
		if attempt == 0 || attempt == 25 {
			exe, e := os.Executable()
			if e != nil {
				return nil, e
			}
			cmd := exec.Command(exe, "--workspace-host")
			if os.Getenv("AMADEUS_PUBLIC_URL") != "" {
				cmd.Env = append(os.Environ(), "AMADEUS_PUBLIC_URL="+getCoreOrigin())
			}
			cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: winDetachedProcess | winCreateNewProcessGroup}
			if e = cmd.Start(); e != nil {
				return nil, e
			}
			cmd.Process.Release()
		}
		time.Sleep(60 * time.Millisecond)
	}
}

type desktopHost struct {
	mu       sync.Mutex
	app      *App
	windows  map[int]*desktopWindow
	current  *desktopWindow
	started  bool
	idle     *time.Timer
	listener net.Listener
	stopping bool
	prompts  map[string]*desktopPrompt
}
type desktopWindow struct {
	host   *desktopHost
	slot   int
	invite string
	ready  bool
}
type desktopPrompt struct {
	owner  *desktopWindow
	data   map[string]string
	answer chan string
}

func serveDesktop() error {
	path, sid, err := desktopPipe()
	if err != nil {
		return err
	}
	// ListenPipe creates the first instance exclusively. Losing simultaneous
	// launches exit before touching config.json or opening a relay connection.
	ln, err := winio.ListenPipe(path, desktopPipeConfig(sid))
	if err != nil {
		return err
	}
	defer ln.Close()
	cfg, err := loadOrCreateConfig()
	if err != nil {
		return err
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	h := &desktopHost{windows: make(map[int]*desktopWindow), listener: ln, prompts: make(map[string]*desktopPrompt)}
	a := &App{ctx: ctx, cfg: cfg, mcp: newMcpManager(""), headless: true}
	h.app = a
	a.ws = newWorkspaceManager(nil, h.approve)
	a.ws.SetMcpManager(a.mcp)
	defer a.ws.Disconnect()
	h.idle = time.AfterFunc(10*time.Second, h.stopIfIdle)
	go h.watchMcp(ctx)
	for {
		c, err := ln.Accept()
		if err != nil {
			return err
		}
		w := h.attach()
		if w == nil {
			c.Close()
			return nil
		}
		go w.serve(c)
	}
}

func (h *desktopHost) watchMcp(ctx context.Context) {
	t := time.NewTicker(1500 * time.Millisecond)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			h.mu.Lock()
			if changed, list := h.app.mcp.ReloadIfChanged(); changed && h.started {
				h.app.afterMcpChange(list)
			}
			h.mu.Unlock()
		}
	}
}

func (h *desktopHost) stopIfIdle() {
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.windows) == 0 {
		h.stopping = true
		h.listener.Close()
	}
}

func (h *desktopHost) attach() *desktopWindow {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.stopping {
		return nil
	}
	if h.idle != nil {
		h.idle.Stop()
	}
	slot := 0
	for h.windows[slot] != nil {
		slot++
	}
	w := &desktopWindow{host: h, slot: slot, invite: h.app.cfg.Invite}
	h.windows[slot] = w
	return w
}

func (w *desktopWindow) serve(conn net.Conn) {
	defer w.detach()
	defer conn.Close()
	server := rpc.NewServer()
	if err := server.RegisterName("Desktop", w); err != nil {
		return
	}
	server.ServeCodec(jsonrpc.NewServerCodec(conn))
}

func (w *desktopWindow) detach() {
	h := w.host
	h.mu.Lock()
	defer h.mu.Unlock()
	delete(h.windows, w.slot)
	if h.current == w {
		h.current = nil
		for _, other := range h.windows {
			if other.ready {
				h.current = other
				break
			}
		}
	}
	for _, p := range h.prompts {
		if p.owner == w {
			p.owner = h.current
		}
	}
	if len(h.windows) == 0 {
		h.idle = time.AfterFunc(400*time.Millisecond, h.stopIfIdle)
	}
}

func (h *desktopHost) approve(device, root, command, operationID string) string {
	h.mu.Lock()
	if h.current == nil {
		h.mu.Unlock()
		return "unavailable"
	}
	id := approvalPromptID(operationID, generateDeviceKey()[:16])
	p := &desktopPrompt{owner: h.current, answer: make(chan string, 1), data: map[string]string{
		"id": id, "deviceId": device, "root": root, "command": command,
	}}
	h.prompts[id] = p
	h.mu.Unlock()
	defer func() { h.mu.Lock(); delete(h.prompts, id); h.mu.Unlock() }()
	select {
	case result := <-p.answer:
		return result
	case <-time.After(90 * time.Second):
		return "expired"
	case <-h.app.ctx.Done():
		return "unavailable"
	}
}

func (w *desktopWindow) changeAccount(invite string) error {
	h := w.host
	a := h.app
	if invite != "" {
		if err := validateInvite(invite); err != nil {
			return err
		}
	}
	cfg := a.cfg
	cfg.Invite = invite
	cfg.DeviceKey = normalizeDeviceKey(cfg.DeviceKey, invite)
	if err := saveConfig(cfg); err != nil {
		return err
	}
	if a.cfg.Invite != invite {
		a.ws.Disconnect()
		h.current = nil
		h.started = false
		for _, other := range h.windows {
			other.ready = false
		}
		for id, p := range h.prompts {
			select {
			case p.answer <- "deny":
			default:
			}
			delete(h.prompts, id)
		}
	}
	a.cfg = cfg
	w.invite = invite
	return nil
}

// The RPC surface is deliberately limited to workspace actions. No raw shell,
// proxy, plugin, updater or WebView bindings are registered on the pipe.
func (w *desktopWindow) Do(q DesktopRequest, r *DesktopReply) (err error) {
	h := w.host
	h.mu.Lock()
	defer h.mu.Unlock()
	a := h.app
	if w.invite != a.cfg.Invite {
		r.ChangedAccount = true
		return nil
	}
	switch q.Op {
	case "hello":
		r.Config = a.cfg
		r.Slot = w.slot
	case "login":
		return w.changeAccount(q.Value)
	case "logout":
		return w.changeAccount("")
	case "start":
		if err := validateInvite(a.cfg.Invite); err != nil {
			return err
		}
		w.ready = true
		if h.current == nil {
			h.current = w
		}
		if !h.started {
			h.started = true
			a.autoConnectStartup()
		}
	case "poll", "notify":
		if w.ready && q.Enabled {
			h.current = w
		}
		r.OK = h.current == w
		if q.Op == "poll" && w.ready {
			for id, p := range h.prompts {
				if p.owner == nil {
					p.owner = h.current
				}
				if p.owner == w {
					if r.Prompts == nil {
						r.Prompts = make(map[string]map[string]string)
					}
					r.Prompts[id] = p.data
				}
			}
		}
	case "update":
		if len(h.windows) > 1 {
			return errors.New("закройте остальные окна Amadeus перед обновлением")
		}
	case "mcp-save":
		r.Servers, err = a.SaveMcpServer(q.Server, q.Value)
	case "mcp-delete":
		r.Servers, err = a.DeleteMcpServer(q.Value)
	case "mcp-toggle":
		r.Servers, err = a.ToggleMcpServer(q.Value, q.Enabled)
	case "mcp-import":
		r.Servers, err = a.ImportMcpJson(q.Value)
	default:
		if !w.ready {
			return errors.New("нет подключения к Amadeus")
		}
		switch q.Op {
		case "remove-folder":
			r.Status, err = a.RemoveFolder(q.Value)
		case "connect":
			r.Status, err = a.ConnectFolder(q.Value)
		case "console":
			r.Status, err = a.EnableConsole()
		case "disconnect":
			r.Status = a.DisconnectFolder()
		case "stop":
			a.StopConsole()
		case "auto":
			a.SetAutoApprove(q.Enabled)
		case "answer":
			if p := h.prompts[q.ID]; p != nil && p.owner == w {
				delete(h.prompts, q.ID)
				p.answer <- q.Value
				r.OK = true
			}
		default:
			return errors.New("неизвестное действие")
		}
		return err
	}
	r.Status = a.ws.Status()
	return err
}

func dialDesktopPipe(ctx context.Context, path, sid string) (net.Conn, error) {
	conn, err := winio.DialPipeContext(ctx, path)
	if err == nil {
		// Check the pipe owner before sending any window data.
		fd := conn.(interface{ Fd() uintptr }).Fd()
		sd, e := windows.GetSecurityInfo(windows.Handle(fd), windows.SE_KERNEL_OBJECT, windows.OWNER_SECURITY_INFORMATION)
		if e == nil {
			owner, _, e := sd.Owner()
			if e == nil && owner.String() == sid {
				return conn, nil
			}
		}
		conn.Close()
		return nil, errors.New("не удалось проверить владельца канала Amadeus")
	}
	return nil, err
}

func desktopPipeConfig(sid string) *winio.PipeConfig {
	return &winio.PipeConfig{SecurityDescriptor: "O:" + sid + "D:P(A;;GA;;;" + sid + ")"}
}
