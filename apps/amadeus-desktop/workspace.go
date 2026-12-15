package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
)

const relayOrigin = "https://amadeus.master-ferrari.com"
const relayWSURL = "wss://amadeus.master-ferrari.com/device/next"
const maxMountedShares = 16

type pairSession struct {
	Request string `json:"request"`
	Match   string `json:"match"`
	Device  string `json:"device"`
	Binding string `json:"binding"`
	Token   string `json:"token"`
	User    string `json:"user"`
	HostKey string `json:"hostKey"`
}

type MountedFolder struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	LocalPath string `json:"localPath"`
}

type FolderStatus struct {
	ConsoleActive bool            `json:"consoleActive,omitempty"`
	Connected     bool            `json:"connected"`
	MultiShare    bool            `json:"multiShare,omitempty"`
	Name          string          `json:"name,omitempty"`
	LocalPath     string          `json:"localPath,omitempty"`
	Status        string          `json:"status,omitempty"`
	Match         string          `json:"match,omitempty"`
	DeviceID      string          `json:"deviceId,omitempty"`
	BindingID     string          `json:"bindingId,omitempty"`
	DeviceLabel   string          `json:"deviceLabel,omitempty"`
	Folders       []MountedFolder `json:"folders,omitempty"`
}

type openShare struct {
	ID        string
	Name      string
	LocalPath string
	root      *os.Root
}

type workspaceManager struct {
	mu                sync.Mutex
	transition        sync.Mutex
	cancel            context.CancelFunc
	status            FolderStatus
	activeDevice      string
	activeBinding     string
	activeToken       string
	multiShare        bool
	shares            map[string]*openShare
	shareOrder        []string
	primaryShare      string
	shareBusy         map[string]chan struct{}
	sessionApprove    bool
	dialogAutoApprove bool
	consoleSlot       chan struct{}
	consoleCancel     context.CancelFunc
	mcp               *mcpManager
	onStatus          func(FolderStatus)
	onApprove         func(deviceId, root, command, operationID string) string // returns "once", "session", or "deny"
}

// The UI already echoes the native prompt ID. Keep 16 hex digits for legacy
// tunnels and use the server's 32-digit correlation ID for new requests.
func approvalPromptID(operationID, fallback string) string {
	if len(operationID) == 32 {
		if _, err := hex.DecodeString(operationID); err == nil {
			return operationID
		}
	}
	return fallback
}

func newWorkspaceManager(onStatus func(FolderStatus), onApprove func(deviceId, root, command, operationID string) string) *workspaceManager {
	return &workspaceManager{
		shares:      make(map[string]*openShare),
		shareBusy:   make(map[string]chan struct{}),
		onStatus:    onStatus,
		onApprove:   onApprove,
		consoleSlot: make(chan struct{}, 1),
	}
}

func shareIDForPath(localPath string) string {
	norm := filepath.ToSlash(normFolderKey(localPath))
	sum := sha256.Sum256([]byte(norm))
	return "s_" + hex.EncodeToString(sum[:6])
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

func (m *workspaceManager) ensureShareLocked(dir string) (*openShare, bool, error) {
	clean := filepath.Clean(strings.TrimSpace(dir))
	if clean == "" || clean == "." {
		return nil, false, errors.New("выбранный путь не является папкой")
	}
	info, err := os.Stat(clean)
	if err != nil || !info.IsDir() {
		return nil, false, errors.New("выбранный путь не является папкой")
	}
	id := shareIDForPath(clean)
	if existing, ok := m.shares[id]; ok {
		m.primaryShare = id
		return existing, false, nil
	}
	if len(m.shares) >= maxMountedShares {
		return nil, false, errors.New("подключено 16 папок, сначала отключи одну из них")
	}
	root, err := os.OpenRoot(clean)
	if err != nil {
		return nil, false, err
	}
	name := filepath.Base(clean)
	if name == "" || name == "." || name == string(filepath.Separator) {
		name = "project"
	}
	sh := &openShare{
		ID:        id,
		Name:      name,
		LocalPath: clean,
		root:      root,
	}
	m.shares[id] = sh
	m.shareOrder = append(m.shareOrder, id)
	m.primaryShare = id
	return sh, true, nil
}

func (m *workspaceManager) closeAllSharesLocked() {
	for _, sh := range m.shares {
		if sh != nil && sh.root != nil {
			_ = sh.root.Close()
		}
	}
	m.shares = make(map[string]*openShare)
	m.shareOrder = nil
	m.primaryShare = ""
	m.shareBusy = make(map[string]chan struct{})
}

func (m *workspaceManager) getShareRoot(shareID string) *os.Root {
	m.mu.Lock()
	defer m.mu.Unlock()
	if sh := m.shares[shareID]; sh != nil {
		return sh.root
	}
	return nil
}

func (m *workspaceManager) getSharePath(shareID string) string {
	m.mu.Lock()
	defer m.mu.Unlock()
	if shareID == "" {
		if sh := m.primaryShareLocked(); sh != nil {
			return sh.LocalPath
		}
		return ""
	}
	if sh := m.shares[shareID]; sh != nil {
		return sh.LocalPath
	}
	return ""
}

func (m *workspaceManager) primaryShareLocked() *openShare {
	if m.primaryShare != "" {
		if sh := m.shares[m.primaryShare]; sh != nil {
			return sh
		}
	}
	for i := len(m.shareOrder) - 1; i >= 0; i-- {
		if sh := m.shares[m.shareOrder[i]]; sh != nil {
			return sh
		}
	}
	return nil
}

func (m *workspaceManager) primaryRootPath() string {
	m.mu.Lock()
	defer m.mu.Unlock()
	if sh := m.primaryShareLocked(); sh != nil {
		return sh.LocalPath
	}
	return ""
}

func (m *workspaceManager) primaryShareID() string {
	m.mu.Lock()
	defer m.mu.Unlock()
	if sh := m.primaryShareLocked(); sh != nil {
		return sh.ID
	}
	return ""
}

func (m *workspaceManager) listShareIDs() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]string, 0, len(m.shareOrder))
	for _, id := range m.shareOrder {
		if m.shares[id] != nil {
			out = append(out, id)
		}
	}
	return out
}

func (m *workspaceManager) mountedFoldersLocked() []MountedFolder {
	out := make([]MountedFolder, 0, len(m.shareOrder))
	for _, id := range m.shareOrder {
		if sh := m.shares[id]; sh != nil {
			out = append(out, MountedFolder{
				ID:        sh.ID,
				Name:      sh.Name,
				LocalPath: sh.LocalPath,
			})
		}
	}
	return out
}

func (m *workspaceManager) sharePayloadLocked() []map[string]any {
	out := make([]map[string]any, 0, len(m.shareOrder))
	for _, id := range m.shareOrder {
		if sh := m.shares[id]; sh != nil {
			out = append(out, map[string]any{
				"id":        sh.ID,
				"name":      sh.Name,
				"localPath": sh.LocalPath,
				"write":     true,
			})
		}
	}
	return out
}

func (m *workspaceManager) sharePayload() []map[string]any {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.sharePayloadLocked()
}

func (m *workspaceManager) hasShares() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.shares) > 0
}

func (m *workspaceManager) acquireShareBusy(shareID string) (chan struct{}, bool) {
	if shareID == "" {
		shareID = "_default"
	}
	m.mu.Lock()
	ch := m.shareBusy[shareID]
	if ch == nil {
		ch = make(chan struct{}, 1)
		m.shareBusy[shareID] = ch
	}
	m.mu.Unlock()
	select {
	case ch <- struct{}{}:
		return ch, true
	default:
		return nil, false
	}
}

func (m *workspaceManager) SyncShares(parentCtx context.Context) error {
	m.mu.Lock()
	devID := m.activeDevice
	token := m.activeToken
	multi := m.multiShare
	shares := m.sharePayloadLocked()
	m.mu.Unlock()
	if devID == "" || token == "" || !multi || len(shares) == 0 {
		return nil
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
	return m.postRelay(ctx, client, "/app/device/shares", map[string]any{
		"device": devID,
		"shares": shares,
	}, token, nil)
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

func (m *workspaceManager) removeFolder(ctx context.Context, cfg localConfig, id string) error {
	m.transition.Lock()
	defer m.transition.Unlock()
	m.mu.Lock()
	sh := m.shares[id]
	if sh == nil || len(m.shareBusy[id]) != 0 {
		m.mu.Unlock()
		return errors.New("папка отключена или занята")
	}
	delete(m.shares, id)
	delete(m.shareBusy, id)
	for i, key := range m.shareOrder {
		if key == id {
			m.shareOrder = append(m.shareOrder[:i], m.shareOrder[i+1:]...)
			break
		}
	}
	primary := m.primaryShareLocked()
	st := m.status
	st.Folders = m.mountedFoldersLocked()
	if primary != nil {
		m.primaryShare = primary.ID
		st.Name, st.LocalPath = primary.Name, primary.LocalPath
	}
	m.mu.Unlock()
	sh.root.Close()
	if primary == nil {
		return m.startTunnelLocked(ctx, cfg, false, true)
	}
	m.setStatus(st)
	if err := m.SyncShares(ctx); err != nil {
		return m.startTunnelLocked(ctx, cfg, true, true)
	}
	return nil
}

func (m *workspaceManager) Disconnect() {
	m.transition.Lock()
	defer m.transition.Unlock()
	m.disconnect(true)
}

func (m *workspaceManager) disconnect(closeShares bool) {
	m.mu.Lock()
	cancel := m.cancel
	m.cancel = nil
	m.multiShare = false
	m.sessionApprove = false
	if closeShares {
		m.closeAllSharesLocked()
	}
	m.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	if closeShares {
		m.setStatus(FolderStatus{Connected: false})
	}
}

func (m *workspaceManager) Connect(parentCtx context.Context, cfg localConfig, rootPath string) error {
	return m.connect(parentCtx, cfg, rootPath, false)
}

func (m *workspaceManager) ConnectFolders(parentCtx context.Context, cfg localConfig, dirs []string, knownOnly bool) error {
	m.transition.Lock()
	defer m.transition.Unlock()
	if err := validateInvite(cfg.Invite); err != nil {
		return err
	}
	openedAny := false
	m.mu.Lock()
	for i := len(dirs) - 1; i >= 0; i-- {
		d := strings.TrimSpace(dirs[i])
		if d == "" {
			continue
		}
		if _, _, err := m.ensureShareLocked(d); err == nil {
			openedAny = true
		}
	}
	liveMulti := m.cancel != nil && m.multiShare
	activeDev := m.activeDevice
	activeBind := m.activeBinding
	folders := m.mountedFoldersLocked()
	primary := m.primaryShareLocked()
	m.mu.Unlock()

	if !openedAny && len(folders) == 0 {
		return m.connectUnlocked(parentCtx, cfg, "", knownOnly)
	}
	if liveMulti {
		pName, pPath := "", ""
		if primary != nil {
			pName, pPath = primary.Name, primary.LocalPath
		}
		m.setStatus(FolderStatus{
			Connected:   activeDev != "",
			MultiShare:  true,
			Name:        pName,
			LocalPath:   pPath,
			DeviceID:    activeDev,
			BindingID:   activeBind,
			Folders:     folders,
			Status:      "Подключено",
		})
		_ = m.SyncShares(parentCtx)
		return nil
	}
	return m.startTunnelLocked(parentCtx, cfg, true, knownOnly)
}

// Empty-root tunnels expose only the explicitly approved interactive terminal.
func (m *workspaceManager) connect(parentCtx context.Context, cfg localConfig, rootPath string, knownOnly bool) error {
	m.transition.Lock()
	defer m.transition.Unlock()
	return m.connectUnlocked(parentCtx, cfg, rootPath, knownOnly)
}

func (m *workspaceManager) connectUnlocked(parentCtx context.Context, cfg localConfig, rootPath string, knownOnly bool) error {
	if err := validateInvite(cfg.Invite); err != nil {
		return err
	}
	trimmed := strings.TrimSpace(rootPath)
	if trimmed != "" {
		m.mu.Lock()
		sh, _, err := m.ensureShareLocked(trimmed)
		if err != nil {
			m.mu.Unlock()
			return err
		}
		liveMulti := m.cancel != nil && m.multiShare
		activeDev := m.activeDevice
		activeBind := m.activeBinding
		folders := m.mountedFoldersLocked()
		m.mu.Unlock()

		if liveMulti {
			m.setStatus(FolderStatus{
				Connected:  activeDev != "",
				MultiShare: true,
				Name:       sh.Name,
				LocalPath:  sh.LocalPath,
				DeviceID:   activeDev,
				BindingID:  activeBind,
				Folders:    folders,
				Status:     "Подключено",
			})
			_ = m.SyncShares(parentCtx)
			return nil
		}
		return m.startTunnelLocked(parentCtx, cfg, true, knownOnly)
	}

	m.mu.Lock()
	live := m.cancel != nil && (len(m.shares) > 0 || m.status.LocalPath != "" || knownOnly || m.status.DeviceID != "")
	m.mu.Unlock()
	if live {
		return nil
	}
	return m.startTunnelLocked(parentCtx, cfg, false, knownOnly)
}

func (m *workspaceManager) startTunnelLocked(parentCtx context.Context, cfg localConfig, wantShares bool, knownOnly bool) error {
	m.disconnect(!wantShares)
	ctx, cancel := context.WithCancel(parentCtx)
	m.mu.Lock()
	m.cancel = cancel
	m.multiShare = wantShares
	m.sessionApprove = false
	folders := m.mountedFoldersLocked()
	primary := m.primaryShareLocked()
	m.mu.Unlock()

	pName, pPath := "", ""
	if primary != nil {
		pName, pPath = primary.Name, primary.LocalPath
	}
	m.setStatus(FolderStatus{
		Connected:  false,
		MultiShare: wantShares,
		Name:       pName,
		LocalPath:  pPath,
		Folders:    folders,
		Status:     "Подключение…",
	})

	go m.runLoop(ctx, cfg, wantShares, knownOnly)
	return nil
}

func (m *workspaceManager) runLoop(ctx context.Context, cfg localConfig, wantShares bool, knownOnly bool) {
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
		err := m.runOnce(ctx, httpClient, cfg, wantShares, knownOnly)
		if ctx.Err() != nil {
			return
		}
		if knownOnly && err != nil && strings.Contains(err.Error(), "Device is not paired") {
			m.mu.Lock()
			if ctx.Err() != nil {
				m.mu.Unlock()
				return
			}
			m.multiShare = false
			m.mu.Unlock()
			m.setStatus(FolderStatus{Status: "пк не привязан"})
			return
		}
		statusMsg := "Переподключение…"
		if err != nil {
			statusMsg = fmt.Sprintf("Переподключение (%v)…", err)
		}
		m.mu.Lock()
		folders := m.mountedFoldersLocked()
		primary := m.primaryShareLocked()
		m.mu.Unlock()
		pName, pPath := "", ""
		if primary != nil {
			pName, pPath = primary.Name, primary.LocalPath
		}
		m.setStatus(FolderStatus{
			Connected:  false,
			MultiShare: wantShares,
			Name:       pName,
			LocalPath:  pPath,
			Folders:    folders,
			Status:     statusMsg,
		})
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

func (m *workspaceManager) runOnce(ctx context.Context, client *http.Client, cfg localConfig, wantShares bool, knownOnly bool) error {
	hostname, _ := os.Hostname()
	if hostname == "" {
		hostname = "Amadeus-PC"
	}
	if len(hostname) > 96 {
		hostname = hostname[:96]
	}

	sharesPayload := m.sharePayload()
	useMulti := wantShares && len(sharesPayload) > 0
	payload := map[string]any{
		"mode":       "sshfs-powershell",
		"multiShare": true,
		"invite":     cfg.Invite,
		"key":        normalizeDeviceKey(cfg.DeviceKey, cfg.Invite),
		"label":      hostname,
		"shares":     sharesPayload,
		"mcps":       m.mcpSummaries(),
	}
	if knownOnly {
		payload["knownOnly"] = true
	}
	if !useMulti {
		payload["mode"] = "console-only"
		payload["multiShare"] = false
		payload["shares"] = []any{}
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
		m.mu.Lock()
		folders := m.mountedFoldersLocked()
		primary := m.primaryShareLocked()
		m.mu.Unlock()
		pName, pPath := "", ""
		if primary != nil {
			pName, pPath = primary.Name, primary.LocalPath
		}
		m.setStatus(FolderStatus{
			Connected:  false,
			MultiShare: useMulti,
			Name:       pName,
			LocalPath:  pPath,
			Folders:    folders,
			Status:     "Подтверди ПК (код: " + sess.Match + ")",
			Match:      sess.Match,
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
	m.activeBinding = sess.Binding
	m.activeToken = sess.Token
	m.mu.Unlock()

	defer func() {
		m.mu.Lock()
		if m.activeDevice == sess.Device {
			m.activeDevice = ""
			m.activeBinding = ""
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
				m.mu.Lock()
				folders := m.mountedFoldersLocked()
				primary := m.primaryShareLocked()
				m.mu.Unlock()
				pName, pPath := "", ""
				if primary != nil {
					pName, pPath = primary.Name, primary.LocalPath
				}
				m.setStatus(FolderStatus{
					Connected:  useMulti && len(folders) > 0,
					MultiShare: useMulti,
					DeviceID:   sess.Device,
					BindingID:  sess.Binding,
					Name:       pName,
					LocalPath:  pPath,
					Folders:    folders,
					Status:     "Подключено",
				})
				if useMulti {
					go func() { _ = m.SyncShares(ctx) }()
				}
			}
			if req.WantReply {
				_ = req.Reply(true, nil)
			}
		}
	}()

	fsHandler := multiProjectFS{
		resolve: m.getShareRoot,
		list:    m.listShareIDs,
	}

	execForShare := func(newCh ssh.NewChannel, shareID, script, operationID string) {
		ch, chReqs, err := newCh.Accept()
		if err != nil {
			return
		}
		go ssh.DiscardRequests(chReqs)

		targetDir := m.getSharePath(shareID)
		if targetDir == "" {
			go func() {
				defer ch.Close()
				_ = json.NewEncoder(ch).Encode(map[string]string{"error": "Папка не подключена на ПК."})
			}()
			return
		}
		lockKey := shareID
		if lockKey == "" {
			lockKey = m.primaryShareID()
		}
		busyCh, ok := m.acquireShareBusy(lockKey)
		if !ok {
			go func() {
				defer ch.Close()
				_ = json.NewEncoder(ch).Encode(map[string]string{"error": "Другая команда в этой папке ещё выполняется. Дождитесь её завершения."})
			}()
			return
		}
		go func() {
			defer ch.Close()
			defer func() { <-busyCh }()
			m.mu.Lock()
			autoOk := m.sessionApprove || m.dialogAutoApprove
			m.mu.Unlock()

			allowed := autoOk
			decision := "unavailable"
			if !allowed && m.onApprove != nil {
				decision = m.onApprove(sess.Device, targetDir, script, operationID)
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
				result = runProjectCommand(ctx, targetDir, script)
			}
			_ = json.NewEncoder(ch).Encode(result)
		}()
	}

	for newCh := range chans {
		if !useMulti && newCh.ChannelType() != "amadeus-console-v2" && newCh.ChannelType() != "amadeus-mcp" {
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
			go mgr.serveSSHChannel(ctx, newCh, m.primaryRootPath())

		case "amadeus-console-v2":
			select {
			case m.consoleSlot <- struct{}{}:
				go func(ch ssh.NewChannel) {
					defer func() { <-m.consoleSlot }()
					m.serveConsole(ctx, ch, m.primaryRootPath(), func(ctx context.Context, target, permit string) bool {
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

		case "amadeus-owner-files":
			go serveOwnerFile(newCh, func(target, permit string) bool {
				var result struct{ Ok bool }
				data := map[string]string{"device": sess.Device, "target": target, "permit": permit}
				return m.postRelay(ctx, client, "/app/device/file-claim", data, sess.Token, &result) == nil && result.Ok
			})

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
			execForShare(newCh, "", string(newCh.ExtraData()), "")

		case "amadeus-powershell-v2":
			var req struct {
				Share       string `json:"share"`
				Command     string `json:"command"`
				OperationID string `json:"operationId,omitempty"`
			}
			if err := json.Unmarshal(newCh.ExtraData(), &req); err != nil || strings.TrimSpace(req.Command) == "" {
				_ = newCh.Reject(ssh.Prohibited, "некорректная команда")
				continue
			}
			execForShare(newCh, strings.TrimSpace(req.Share), req.Command, req.OperationID)

		default:
			_ = newCh.Reject(ssh.UnknownChannelType, "unsupported")
		}
	}
	return errors.New("tunnel closed")
}
