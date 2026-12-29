package main

import (
	"context"
	"errors"
	"net"
	"net/rpc"
	"net/rpc/jsonrpc"
	"reflect"
	"sync"
	"time"

	"github.com/wailsapp/wails/v2/pkg/runtime"
)

// Only Windows installs a dialer. Other platforms continue to own their workspace.
var dialDesktop func() (net.Conn, error)
var runDesktopHost func() error

type DesktopRequest struct {
	Op      string
	Value   string
	ID      string
	Enabled bool
	Server  McpServerConfig
}
type DesktopReply struct {
	Config         localConfig
	Slot           int
	Status         FolderStatus
	Servers        []McpServerConfig
	OK             bool
	ChangedAccount bool
	Prompts        map[string]map[string]string
}

type desktopLink struct {
	mu     sync.Mutex
	client *rpc.Client
	closed bool
	slot   int
	invite string
	ready  bool
}

func (l *desktopLink) close() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.closed = true
	if l.client != nil {
		l.client.Close()
	}
}

func (l *desktopLink) switchCore(applyGlobals func()) (localConfig, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.client != nil {
		_ = l.client.Close()
		l.client = nil
	}
	l.ready = false
	l.slot = 0
	l.invite = ""
	if applyGlobals != nil {
		applyGlobals()
	}
	if !l.closed && dialDesktop != nil {
		if conn, err := dialDesktop(); err == nil {
			l.client = jsonrpc.NewClient(conn)
			if r, herr := l.callLocked(DesktopRequest{Op: "hello"}); herr == nil {
				l.slot = r.Slot
				l.invite = r.Config.Invite
				return r.Config, nil
			}
			if l.client != nil {
				_ = l.client.Close()
				l.client = nil
			}
		}
	}
	cfg, err := loadOrCreateConfig()
	l.invite = cfg.Invite
	return cfg, err
}

func (l *desktopLink) open() (DesktopReply, error) {
	conn, err := dialDesktop()
	if err != nil {
		return DesktopReply{}, err
	}
	l.client = jsonrpc.NewClient(conn)
	r, err := l.callLocked(DesktopRequest{Op: "hello"})
	if err != nil {
		return r, err
	}
	l.slot = r.Slot
	l.invite = r.Config.Invite
	return r, nil
}

// Never replay a mutation after a transport error. The next status poll
// reconnects and reattaches this window to a freshly started host.
func (l *desktopLink) callLocked(q DesktopRequest) (r DesktopReply, err error) {
	call := l.client.Go("Desktop.Do", q, &r, nil)
	select {
	case <-call.Done:
		err = call.Error
	case <-time.After(15 * time.Second):
		l.client.Close()
		<-call.Done
		err = errors.New("нет ответа от службы Amadeus")
	}
	var remote rpc.ServerError
	if err != nil && !errors.As(err, &remote) {
		l.client.Close()
		l.client = nil
	}
	return r, err
}

func (l *desktopLink) request(q DesktopRequest) (DesktopReply, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed {
		return DesktopReply{}, net.ErrClosed
	}
	if l.client == nil {
		conn, err := dialDesktop()
		if err != nil {
			return DesktopReply{}, err
		}
		l.client = jsonrpc.NewClient(conn)
		hello, err := l.callLocked(DesktopRequest{Op: "hello"})
		if err != nil {
			return DesktopReply{}, err
		}
		if hello.Config.Invite != l.invite {
			l.client.Close()
			l.client = nil
			return DesktopReply{ChangedAccount: true}, errors.New("аккаунт изменён")
		}
		if l.ready {
			if _, err = l.callLocked(DesktopRequest{Op: "start"}); err != nil {
				return DesktopReply{}, err
			}
		}
	}
	r, err := l.callLocked(q)
	if err == nil {
		switch q.Op {
		case "start":
			l.ready = true
		case "login", "logout":
			l.invite = q.Value
			l.ready = false
		}
	}
	return r, err
}

func (a *App) watchDesktop(ctx context.Context) {
	ticker := time.NewTicker(350 * time.Millisecond)
	defer ticker.Stop()
	var previous map[string]map[string]string
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		r, err := a.desktop.request(DesktopRequest{Op: "poll", Enabled: a.IsWindowFocused()})
		a.desktop.mu.Lock()
		closed := a.desktop.closed
		a.desktop.mu.Unlock()
		if ctx.Err() != nil || closed {
			return
		}
		if r.ChangedAccount {
			// Discard the old authenticated web session along with its native HTTP client.
			runtime.Quit(ctx)
			return
		}
		if err != nil {
			r.Status = FolderStatus{Status: "переподключение"}
		}
		if !reflect.DeepEqual(a.ws.Status(), r.Status) {
			a.ws.mu.Lock()
			a.ws.status = r.Status
			a.ws.mu.Unlock()
			runtime.EventsEmit(ctx, "amadeus:folder", r.Status)
		}
		if err != nil {
			continue
		}
		for id, p := range r.Prompts {
			if previous[id] == nil {
				runtime.EventsEmit(ctx, "amadeus:approval", p)
			}
		}
		for id := range previous {
			if r.Prompts[id] == nil {
				runtime.EventsEmit(ctx, "amadeus:approval-ended", id)
			}
		}
		previous = r.Prompts
	}
}

func (a *App) GetWindowSlot() int {
	if a.desktop == nil {
		return 0
	}
	a.desktop.mu.Lock()
	defer a.desktop.mu.Unlock()
	return a.desktop.slot
}

func (a *App) ShouldPlayEventSound() bool {
	return a.acceptDesktopNotification()
}

func (a *App) acceptDesktopNotification() bool {
	if a.desktop == nil {
		return true
	}
	r, err := a.desktop.request(DesktopRequest{Op: "notify", Enabled: a.IsWindowFocused()})
	return err == nil && r.OK
}

func (a *App) sharedMcpChange(q DesktopRequest) ([]McpServerConfig, error) {
	r, err := a.desktop.request(q)
	if err == nil {
		a.ListMcpServers()
	}
	return r.Servers, err
}
