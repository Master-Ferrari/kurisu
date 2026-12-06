package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
)

const relayOrigin = "https://amadeus.master-ferrari.com"
const relayWSURL = "wss://amadeus.master-ferrari.com/device/next"

type pairSession struct {
	Request string `json:"request"`
	Match   string `json:"match"`
	Device  string `json:"device"`
	Token   string `json:"token"`
	User    string `json:"user"`
	HostKey string `json:"hostKey"`
}

type FolderStatus struct {
	ConsoleActive bool   `json:"consoleActive,omitempty"`
	Connected     bool   `json:"connected"`
	Name          string `json:"name,omitempty"`
	LocalPath     string `json:"localPath,omitempty"`
	Status        string `json:"status,omitempty"`
	Match         string `json:"match,omitempty"`
	DeviceID      string `json:"deviceId,omitempty"`
	DeviceLabel   string `json:"deviceLabel,omitempty"`
}

type workspaceManager struct {
	mu                sync.Mutex
	transition        sync.Mutex
	cancel            context.CancelFunc
	status            FolderStatus
	activeDevice      string
	activeToken       string
	sessionApprove    bool
	dialogAutoApprove bool
	consoleSlot       chan struct{}
	consoleCancel     context.CancelFunc
	mcp               *mcpManager
	onStatus          func(FolderStatus)
	onApprove         func(deviceId, root, command string) string // returns "once", "session", or "deny"
}

func (m *workspaceManager) SetMcpManager(mgr *mcpManager) {
	m.mu.Lock()
	m.mcp = mgr
	m.mu.Unlock()
}

func (m *workspaceManager) mcpSummaries() []McpSummary {
	m.mu.Lock()
	mgr := m.mcp
	m.mu.Unlock()
	if mgr == nil {
		return []McpSummary{}
	}
	return mgr.EnabledSummaries()
}

func (m *workspaceManager) IsTunnelActive() bool {
	m.mu.Lock()
	active := m.cancel != nil
	m.mu.Unlock()
	return active
}

func (m *workspaceManager) SyncMcps(parentCtx context.Context) error {
	m.mu.Lock()
	devID := m.activeDevice
	token := m.activeToken
	mgr := m.mcp
	m.mu.Unlock()
	if devID == "" || token == "" {
		return nil
	}
	var summaries []McpSummary
	if mgr != nil {
		summaries = mgr.EnabledSummaries()
	} else {
		summaries = []McpSummary{}
	}
	if parentCtx == nil {
		parentCtx = context.Background()
	}
	ctx, cancel := context.WithTimeout(parentCtx, 8*time.Second)
	defer cancel()
	client := &http.Client{
		Timeout: 8 * time.Second,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	return m.postRelay(ctx, client, "/app/device/mcps", map[string]any{
		"device": devID,
		"mcps":   summaries,
	}, token, nil)
}

func (m *workspaceManager) SetAutoApprove(enabled bool) {
	m.mu.Lock()
	m.dialogAutoApprove = enabled
	m.mu.Unlock()
}

func newWorkspaceManager(onStatus func(FolderStatus), onApprove func(deviceId, root, command string) string) *workspaceManager {
	return &workspaceManager{onStatus: onStatus, onApprove: onApprove, consoleSlot: make(chan struct{}, 1)}
}

func localDeviceLabel() string {
	h, _ := os.Hostname()
	if h == "" {
		return "Amadeus-PC"
	}
	if len(h) > 96 {
		return h[:96]
	}
	return h
}

func (m *workspaceManager) Status() FolderStatus {
	m.mu.Lock()
	s := m.status
	m.mu.Unlock()
	if s.DeviceLabel == "" {
		s.DeviceLabel = localDeviceLabel()
	}
	return s
}

func (m *workspaceManager) setStatus(s FolderStatus) {
	if s.DeviceLabel == "" {
		s.DeviceLabel = localDeviceLabel()
	}
	m.mu.Lock()
	s.ConsoleActive = m.consoleCancel != nil
	m.status = s
	m.mu.Unlock()
	if m.onStatus != nil {
		m.onStatus(s)
	}
}

func (m *workspaceManager) Disconnect() {
	m.transition.Lock()
	defer m.transition.Unlock()
	m.disconnect()
}

func (m *workspaceManager) disconnect() {
	m.mu.Lock()
	cancel := m.cancel
	m.cancel = nil
	m.sessionApprove = false
	m.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	m.setStatus(FolderStatus{Connected: false})
}

func (m *workspaceManager) Connect(parentCtx context.Context, cfg localConfig, rootPath string) error {
	return m.connect(parentCtx, cfg, rootPath, false)
}

// Empty-root tunnels expose only the explicitly approved interactive terminal.
func (m *workspaceManager) connect(parentCtx context.Context, cfg localConfig, rootPath string, knownOnly bool) error {
	m.transition.Lock()
	defer m.transition.Unlock()
	if err := validateInvite(cfg.Invite); err != nil {
		return err
	}
	folderName := ""
	if rootPath != "" {
		info, err := os.Stat(rootPath)
		if err != nil || !info.IsDir() {
			return errors.New("выбранный путь не является папкой")
		}
		folderName = filepath.Base(rootPath)
	} else {
		m.mu.Lock()
		live := m.cancel != nil && (m.status.LocalPath != "" || knownOnly || m.status.DeviceID != "")
		m.mu.Unlock()
		if live {
			return nil
		}
	}
	m.disconnect()
	ctx, cancel := context.WithCancel(parentCtx)
	m.mu.Lock()
	m.cancel = cancel
	m.sessionApprove = false
	m.mu.Unlock()

	m.setStatus(FolderStatus{Connected: false, Name: folderName, LocalPath: rootPath, Status: "Подключение…"})

	go m.runLoop(ctx, cfg, rootPath, folderName, knownOnly)
	return nil
}

func (m *workspaceManager) runLoop(ctx context.Context, cfg localConfig, rootPath, folderName string, knownOnly bool) {
	httpClient := &http.Client{
		Timeout: 12 * time.Second,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}

	for {
		if ctx.Err() != nil {
			return
		}
		err := m.runOnce(ctx, httpClient, cfg, rootPath, folderName, knownOnly)
		if ctx.Err() != nil {
			return
		}
		statusMsg := "Переподключение…"
		if err != nil {
			statusMsg = fmt.Sprintf("Переподключение (%v)…", err)
		}
		m.setStatus(FolderStatus{Connected: false, Name: folderName, LocalPath: rootPath, Status: statusMsg})
		select {
		case <-ctx.Done():
			return
		case <-time.After(3 * time.Second):
		}
	}
}

func (m *workspaceManager) postRelay(ctx context.Context, client *http.Client, route string, body any, token string, out any) error {
	data, err := json.Marshal(body)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, relayOrigin+route, bytes.NewReader(data))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "Amadeus/2.0")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	res, err := client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		bodySnippet, _ := io.ReadAll(io.LimitReader(res.Body, 256))
		msg := string(bytes.TrimSpace(bodySnippet))
		if msg != "" {
			return fmt.Errorf("relay HTTP %d: %s", res.StatusCode, msg)
		}
		return fmt.Errorf("relay HTTP %d", res.StatusCode)
	}
	if out != nil {
		return json.NewDecoder(io.LimitReader(res.Body, 16384)).Decode(out)
	}
	return nil
}

func (m *workspaceManager) runOnce(ctx context.Context, client *http.Client, cfg localConfig, rootPath, folderName string, knownOnly bool) error {
	hostname, _ := os.Hostname()
	if hostname == "" {
		hostname = "Amadeus-PC"
	}
	if len(hostname) > 96 {
		hostname = hostname[:96]
	}
	payload := map[string]any{
		"mode":   "sshfs-powershell",
		"invite": cfg.Invite,
		"key":    normalizeDeviceKey(cfg.DeviceKey, cfg.Invite),
		"label":  hostname,
		"shares": []any{map[string]any{"id": "folder1", "name": folderName, "write": true}},
		"mcps":   m.mcpSummaries(),
	}

	if rootPath == "" {
		payload["mode"] = "console-only"
		payload["shares"] = []any{}
		payload["knownOnly"] = knownOnly
	}

	var sess pairSession
	for {
		if err := m.postRelay(ctx, client, "/device/pair", payload, "", &sess); err != nil {
			return err
		}
		if sess.Device != "" {
			break
		}
		if sess.Request == "" {
			return errors.New("некорректный ответ pairing")
		}
		m.setStatus(FolderStatus{
			Connected: false,
			Name:      folderName,
			LocalPath: rootPath,
			Status:    "Подтверди ПК (код: " + sess.Match + ")",
			Match:     sess.Match,
		})
		payload["request"] = sess.Request
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(1500 * time.Millisecond):
		}
	}

	m.mu.Lock()
	m.activeDevice = sess.Device
	m.activeToken = sess.Token
	m.mu.Unlock()

	defer func() {
		m.mu.Lock()
		if m.activeDevice == sess.Device {
			m.activeDevice = ""
			m.activeToken = ""
		}
		m.mu.Unlock()
		closeCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = m.postRelay(closeCtx, client, "/device/close", map[string]any{"device": sess.Device}, sess.Token, nil)
	}()

	hostPub, _, _, _, err := ssh.ParseAuthorizedKey([]byte(sess.HostKey))
	if err != nil {
		return errors.New("invalid host key")
	}

	var rootHandle *os.Root
	if rootPath != "" {
		rootHandle, err = os.OpenRoot(rootPath)
		if err != nil {
			return err
		}
		defer rootHandle.Close()
	}

	headers := http.Header{
		"Authorization":    {"Bearer " + sess.Token},
		"X-Amadeus-Device": {sess.Device},
		"User-Agent":       {"Amadeus/2.0"},
	}
	ws, _, err := websocket.Dial(ctx, relayWSURL, &websocket.DialOptions{HTTPHeader: headers, HTTPClient: client})
	if err != nil {
		return err
	}
	defer ws.CloseNow()

	netConn := websocket.NetConn(ctx, ws, websocket.MessageBinary)
	sshCfg := &ssh.ClientConfig{
		User:            sess.Device,
		Auth:            []ssh.AuthMethod{ssh.Password(sess.Token)},
		HostKeyCallback: ssh.FixedHostKey(hostPub),
		Timeout:         15 * time.Second,
	}
	c, chans, reqs, err := ssh.NewClientConn(netConn, "amadeus-workspace", sshCfg)
	if err != nil {
		return err
	}
	defer c.Close()

	stopClose := context.AfterFunc(ctx, func() { c.Close() })
	defer stopClose()

	go func() {
		for req := range reqs {
			if req.Type == "amadeus-ready" && ctx.Err() == nil {
				m.setStatus(FolderStatus{Connected: rootPath != "", DeviceID: sess.Device, Name: folderName, LocalPath: rootPath, Status: "Подключено"})
			}
			if req.WantReply {
				_ = req.Reply(true, nil)
			}
		}
	}()

	fsHandler := projectFS{root: rootHandle}
	busy := make(chan struct{}, 1)

	for newCh := range chans {
		if rootHandle == nil && newCh.ChannelType() != "amadeus-console-v2" && newCh.ChannelType() != "amadeus-mcp" {
			_ = newCh.Reject(ssh.Prohibited, "папка не подключена")
			continue
		}
		switch newCh.ChannelType() {
		case "amadeus-mcp":
			m.mu.Lock()
			mgr := m.mcp
			m.mu.Unlock()
			if mgr == nil {
				_ = newCh.Reject(ssh.Prohibited, "MCP не инициализирован")
				continue
			}
			go mgr.serveSSHChannel(ctx, newCh, rootPath)

		case "amadeus-console-v2":
			select {
			case m.consoleSlot <- struct{}{}:
				go func(ch ssh.NewChannel) {
					defer func() { <-m.consoleSlot }()
					m.serveConsole(ctx, ch, rootPath, func(ctx context.Context, target, permit string) bool {
						var result struct {
							Ok bool `json:"ok"`
						}
						data := map[string]string{"device": sess.Device, "target": target, "permit": permit}
						return m.postRelay(ctx, client, "/app/device/console-claim", data, sess.Token, &result) == nil && result.Ok
					})
				}(newCh)
			default:
				_ = newCh.Reject(ssh.ResourceShortage, "консоль уже открыта")
			}

		case "amadeus-sftp":
			ch, chReqs, err := newCh.Accept()
			if err != nil {
				continue
			}
			go ssh.DiscardRequests(chReqs)
			go func() {
				defer ch.Close()
				srv := sftp.NewRequestServer(ch, sftp.Handlers{
					FileGet:  fsHandler,
					FilePut:  fsHandler,
					FileCmd:  fsHandler,
					FileList: fsHandler,
				})
				_ = srv.Serve()
			}()

		case "amadeus-powershell":
			ch, chReqs, err := newCh.Accept()
			if err != nil {
				continue
			}
			go ssh.DiscardRequests(chReqs)
			select {
			case busy <- struct{}{}:
			default:
				go func() {
					defer ch.Close()
					_ = json.NewEncoder(ch).Encode(map[string]string{"error": "Другая команда ещё выполняется. Дождитесь её завершения."})
				}()
				continue
			}
			script := string(newCh.ExtraData())
			go func() {
				defer ch.Close()
				m.mu.Lock()
				autoOk := m.sessionApprove || m.dialogAutoApprove
				m.mu.Unlock()

				allowed := autoOk
				decision := "unavailable"
				if !allowed && m.onApprove != nil {
					decision = m.onApprove(sess.Device, rootPath, script)
					if decision == "session" {
						m.mu.Lock()
						m.sessionApprove = true
						m.mu.Unlock()
						allowed = true
					} else if decision == "once" {
						allowed = true
					}
				}
				var result map[string]any
				if !allowed {
					message := "Не удалось доставить запрос подтверждения команды."
					switch decision {
					case "deny":
						message = "Пользователь отклонил выполнение команды."
					case "expired":
						message = "Истекло время ожидания подтверждения команды."
					}
					result = map[string]any{"error": message}
				} else {
					result = runProjectCommand(ctx, rootPath, script)
				}
				<-busy
				_ = json.NewEncoder(ch).Encode(result)
			}()

		default:
			_ = newCh.Reject(ssh.UnknownChannelType, "unsupported")
		}
	}
	return errors.New("tunnel closed")
}
