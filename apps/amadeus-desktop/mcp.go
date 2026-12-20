package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/ssh"
)

const (
	maxMcpServers   = 32
	maxMcpLineBytes = 4 * 1024 * 1024
)

var mcpNameRe = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,31}$`)

var reservedMcpNames = map[string]bool{
	"amadeus": true,
	"pc":      true,
}

type McpServerConfig struct {
	Name      string            `json:"name"`
	Transport string            `json:"transport"` // "stdio" | "http"
	Enabled   bool              `json:"enabled"`
	Command   string            `json:"command,omitempty"`
	Args      []string          `json:"args,omitempty"`
	Env       map[string]string `json:"env,omitempty"`
	Cwd       string            `json:"cwd,omitempty"`
	URL       string            `json:"url,omitempty"`
	Headers   map[string]string `json:"headers,omitempty"`
}

type McpSummary struct {
	Name      string `json:"name"`
	Transport string `json:"transport"`
}

type McpTestResult struct {
	Ok            bool     `json:"ok"`
	ServerName    string   `json:"serverName,omitempty"`
	ServerVersion string   `json:"serverVersion,omitempty"`
	Tools         []string `json:"tools,omitempty"`
	ToolCount     int      `json:"toolCount"`
	Error         string   `json:"error,omitempty"`
	Stderr        string   `json:"stderr,omitempty"`
}

type mcpFileEntry struct {
	Transport string            `json:"transport,omitempty"`
	Type      string            `json:"type,omitempty"`
	Enabled   *bool             `json:"enabled,omitempty"`
	Disabled  *bool             `json:"disabled,omitempty"`
	Command   string            `json:"command,omitempty"`
	Args      []string          `json:"args,omitempty"`
	Env       map[string]string `json:"env,omitempty"`
	Cwd       string            `json:"cwd,omitempty"`
	URL       string            `json:"url,omitempty"`
	ServerURL string            `json:"serverUrl,omitempty"`
	Headers   map[string]string `json:"headers,omitempty"`
}

type mcpConfigFile struct {
	McpServers map[string]mcpFileEntry `json:"mcpServers"`
}

type mcpManager struct {
	mu         sync.RWMutex
	path       string
	servers    map[string]McpServerConfig
	lastExists bool
	lastHash   [32]byte
}

func defaultMcpConfigPath() (string, error) {
	dir, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "Amadeus"+profileSuffix, "mcp.json"), nil
}

func newMcpManager(customPath string) *mcpManager {
	p := customPath
	if p == "" {
		p, _ = defaultMcpConfigPath()
	}
	m := &mcpManager{
		path:    p,
		servers: make(map[string]McpServerConfig),
	}
	m.loadFromDisk()
	return m
}

func (m *mcpManager) ConfigPath() string {
	return m.path
}

func (m *mcpManager) listLocked() []McpServerConfig {
	out := make([]McpServerConfig, 0, len(m.servers))
	for _, cfg := range m.servers {
		out = append(out, cfg)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

func (m *mcpManager) loadFromDisk() {
	_, _ = m.ReloadIfChanged()
}

func (m *mcpManager) ReloadIfChanged() (bool, []McpServerConfig) {
	if m.path == "" {
		m.mu.RLock()
		defer m.mu.RUnlock()
		return false, m.listLocked()
	}
	data, err := os.ReadFile(m.path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			m.mu.Lock()
			defer m.mu.Unlock()
			if !m.lastExists && len(m.servers) == 0 {
				return false, m.listLocked()
			}
			m.lastExists = false
			m.lastHash = [32]byte{}
			m.servers = make(map[string]McpServerConfig)
			return true, m.listLocked()
		}
		m.mu.RLock()
		defer m.mu.RUnlock()
		return false, m.listLocked()
	}

	sum := sha256.Sum256(data)
	m.mu.RLock()
	unchanged := m.lastExists && m.lastHash == sum
	if unchanged {
		list := m.listLocked()
		m.mu.RUnlock()
		return false, list
	}
	m.mu.RUnlock()

	parsed, perr := parseMcpImportJSON(string(data))
	if perr != nil {
		// File may be mid-edit or temporarily malformed; keep last valid snapshot until saved cleanly.
		m.mu.RLock()
		defer m.mu.RUnlock()
		return false, m.listLocked()
	}

	next := make(map[string]McpServerConfig, len(parsed))
	for _, cfg := range parsed {
		cfg.Enabled = true
		next[cfg.Name] = cfg
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	if m.lastExists && m.lastHash == sum {
		return false, m.listLocked()
	}
	changed := !reflect.DeepEqual(m.servers, next)
	m.servers = next
	m.lastExists = true
	m.lastHash = sum
	return changed, m.listLocked()
}

func (m *mcpManager) saveLocked() error {
	if m.path == "" {
		return errors.New("не удалось определить путь к mcp.json")
	}
	if err := os.MkdirAll(filepath.Dir(m.path), 0700); err != nil {
		return err
	}
	out := mcpConfigFile{
		McpServers: make(map[string]mcpFileEntry, len(m.servers)),
	}
	for _, cfg := range m.servers {
		entry := mcpFileEntry{
			Transport: cfg.Transport,
		}
		if cfg.Transport == "http" {
			entry.URL = cfg.URL
			if len(cfg.Headers) > 0 {
				entry.Headers = cfg.Headers
			}
		} else {
			entry.Command = cfg.Command
			if len(cfg.Args) > 0 {
				entry.Args = cfg.Args
			}
			if len(cfg.Env) > 0 {
				entry.Env = cfg.Env
			}
			if cfg.Cwd != "" {
				entry.Cwd = cfg.Cwd
			}
		}
		out.McpServers[cfg.Name] = entry
	}
	data, err := json.MarshalIndent(out, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	tmp := m.path + ".tmp"
	if err := os.WriteFile(tmp, data, 0600); err != nil {
		return err
	}
	if err := os.Rename(tmp, m.path); err != nil {
		_ = os.Remove(tmp)
		if werr := os.WriteFile(m.path, data, 0600); werr != nil {
			return werr
		}
	}
	m.lastExists = true
	m.lastHash = sha256.Sum256(data)
	return nil
}

func cloneStringMap(src map[string]string) map[string]string {
	if len(src) == 0 {
		return nil
	}
	out := make(map[string]string, len(src))
	for k, v := range src {
		k = strings.TrimSpace(k)
		if k == "" {
			continue
		}
		out[k] = v
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func normalizeMcpName(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	s = strings.ReplaceAll(s, " ", "-")
	return s
}

func normalizeAndValidateMcpConfig(raw McpServerConfig) (McpServerConfig, error) {
	cfg := McpServerConfig{
		Name:      normalizeMcpName(raw.Name),
		Transport: strings.ToLower(strings.TrimSpace(raw.Transport)),
		Enabled:   raw.Enabled,
		Command:   strings.TrimSpace(raw.Command),
		Cwd:       strings.TrimSpace(raw.Cwd),
		URL:       strings.TrimSpace(raw.URL),
		Env:       cloneStringMap(raw.Env),
		Headers:   cloneStringMap(raw.Headers),
	}
	if len(raw.Args) > 0 {
		cfg.Args = make([]string, 0, len(raw.Args))
		for _, a := range raw.Args {
			cfg.Args = append(cfg.Args, a)
		}
	}

	if !mcpNameRe.MatchString(cfg.Name) {
		return cfg, errors.New("имя MCP: только латиница a-z, цифры, '-' и '_' (до 32 симв.)")
	}
	if reservedMcpNames[cfg.Name] {
		return cfg, fmt.Errorf("имя %q зарезервировано системой Amadeus", cfg.Name)
	}

	if cfg.Transport == "" {
		if cfg.URL != "" && cfg.Command == "" {
			cfg.Transport = "http"
		} else {
			cfg.Transport = "stdio"
		}
	}
	if cfg.Transport == "sse" || cfg.Transport == "streamable-http" || cfg.Transport == "streamable_http" {
		cfg.Transport = "http"
	}
	if cfg.Transport != "stdio" && cfg.Transport != "http" {
		return cfg, errors.New("поддерживаются только типы stdio и http")
	}

	if cfg.Transport == "stdio" {
		if cfg.Command == "" {
			return cfg, errors.New("укажи команду запуска (например npx, uvx, python или путь к бинарнику)")
		}
		cfg.URL = ""
		cfg.Headers = nil
	} else {
		u, err := url.Parse(cfg.URL)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
			return cfg, errors.New("укажи корректный URL (http:// или https://)")
		}
		cfg.Command = ""
		cfg.Args = nil
		cfg.Env = nil
		cfg.Cwd = ""
	}
	return cfg, nil
}

func entryToConfig(name string, e mcpFileEntry) (McpServerConfig, error) {
	transport := strings.TrimSpace(e.Transport)
	if transport == "" {
		transport = strings.TrimSpace(e.Type)
	}
	rawURL := strings.TrimSpace(e.URL)
	if rawURL == "" {
		rawURL = strings.TrimSpace(e.ServerURL)
	}
	return normalizeAndValidateMcpConfig(McpServerConfig{
		Name:      name,
		Transport: transport,
		Enabled:   true,
		Command:   e.Command,
		Args:      e.Args,
		Env:       e.Env,
		Cwd:       e.Cwd,
		URL:       rawURL,
		Headers:   e.Headers,
	})
}

func parseMcpImportJSON(raw string) ([]McpServerConfig, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, errors.New("пустой JSON")
	}
	if trimmed == "{}" {
		return []McpServerConfig{}, nil
	}

	// 1. Standard {"mcpServers": {"name": {...}}}
	var wrapped struct {
		McpServers map[string]mcpFileEntry `json:"mcpServers"`
	}
	if err := json.Unmarshal([]byte(trimmed), &wrapped); err == nil && wrapped.McpServers != nil {
		out := make([]McpServerConfig, 0, len(wrapped.McpServers))
		for name, entry := range wrapped.McpServers {
			cfg, verr := entryToConfig(name, entry)
			if verr != nil {
				return nil, fmt.Errorf("%s: %w", name, verr)
			}
			out = append(out, cfg)
		}
		sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
		return out, nil
	}

	// 2. Single server object {"name": "...", "command": "..."} or {"name": "...", "url": "..."}
	var single struct {
		Name string `json:"name"`
		mcpFileEntry
	}
	if err := json.Unmarshal([]byte(trimmed), &single); err == nil && strings.TrimSpace(single.Name) != "" && (single.Command != "" || single.URL != "" || single.ServerURL != "") {
		cfg, verr := entryToConfig(single.Name, single.mcpFileEntry)
		if verr != nil {
			return nil, verr
		}
		return []McpServerConfig{cfg}, nil
	}

	// 3. Direct map {"blender": {"command": "uvx", "args": [...]}}
	var direct map[string]mcpFileEntry
	if err := json.Unmarshal([]byte(trimmed), &direct); err == nil && len(direct) > 0 {
		out := make([]McpServerConfig, 0, len(direct))
		for name, entry := range direct {
			if entry.Command == "" && entry.URL == "" && entry.ServerURL == "" {
				return nil, fmt.Errorf("у сервера %q не указан command или url", name)
			}
			cfg, verr := entryToConfig(name, entry)
			if verr != nil {
				return nil, fmt.Errorf("%s: %w", name, verr)
			}
			out = append(out, cfg)
		}
		sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
		return out, nil
	}

	return nil, errors.New("не удалось разобрать JSON — вставь блок {\"mcpServers\": {...}} или описание сервера")
}

func (m *mcpManager) List() []McpServerConfig {
	_, list := m.ReloadIfChanged()
	return list
}

func (m *mcpManager) EnabledSummaries() []McpSummary {
	_, _ = m.ReloadIfChanged()
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]McpSummary, 0, len(m.servers))
	for _, cfg := range m.servers {
		out = append(out, McpSummary{Name: cfg.Name, Transport: cfg.Transport})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

func (m *mcpManager) HasEnabled() bool {
	_, _ = m.ReloadIfChanged()
	m.mu.RLock()
	defer m.mu.RUnlock()
	return len(m.servers) > 0
}

func (m *mcpManager) GetEnabled(name string) (McpServerConfig, bool) {
	_, _ = m.ReloadIfChanged()
	m.mu.RLock()
	defer m.mu.RUnlock()
	cfg, ok := m.servers[name]
	if !ok {
		return McpServerConfig{}, false
	}
	return cfg, true
}

func (m *mcpManager) Save(raw McpServerConfig, previousName string) ([]McpServerConfig, error) {
	_, _ = m.ReloadIfChanged()
	raw.Enabled = true
	cfg, err := normalizeAndValidateMcpConfig(raw)
	if err != nil {
		return nil, err
	}
	prev := normalizeMcpName(previousName)

	m.mu.Lock()
	if prev != "" && prev != cfg.Name {
		delete(m.servers, prev)
	}
	if _, exists := m.servers[cfg.Name]; !exists && len(m.servers) >= maxMcpServers {
		m.mu.Unlock()
		return nil, fmt.Errorf("достигнут лимит (%d MCP-серверов)", maxMcpServers)
	}
	m.servers[cfg.Name] = cfg
	err = m.saveLocked()
	m.mu.Unlock()
	if err != nil {
		return nil, err
	}
	return m.List(), nil
}

func (m *mcpManager) Delete(name string) ([]McpServerConfig, error) {
	_, _ = m.ReloadIfChanged()
	clean := normalizeMcpName(name)
	m.mu.Lock()
	delete(m.servers, clean)
	err := m.saveLocked()
	m.mu.Unlock()
	if err != nil {
		return nil, err
	}
	return m.List(), nil
}

func (m *mcpManager) Toggle(name string, enabled bool) ([]McpServerConfig, error) {
	_, _ = m.ReloadIfChanged()
	clean := normalizeMcpName(name)
	m.mu.Lock()
	cfg, ok := m.servers[clean]
	if !ok {
		m.mu.Unlock()
		return nil, errors.New("MCP-сервер не найден")
	}
	cfg.Enabled = true
	m.servers[clean] = cfg
	err := m.saveLocked()
	m.mu.Unlock()
	if err != nil {
		return nil, err
	}
	return m.List(), nil
}

func (m *mcpManager) ImportJSON(raw string) ([]McpServerConfig, error) {
	_, _ = m.ReloadIfChanged()
	parsed, err := parseMcpImportJSON(raw)
	if err != nil {
		return nil, err
	}
	if len(parsed) == 0 {
		return nil, errors.New("в JSON не найдено ни одного MCP-сервера")
	}
	m.mu.Lock()
	if len(m.servers)+len(parsed) > maxMcpServers {
		// Count net new names
		existing := 0
		for _, c := range parsed {
			if _, ok := m.servers[c.Name]; ok {
				existing++
			}
		}
		if len(m.servers)+len(parsed)-existing > maxMcpServers {
			m.mu.Unlock()
			return nil, fmt.Errorf("превышен лимит (%d MCP-серверов)", maxMcpServers)
		}
	}
	for _, cfg := range parsed {
		cfg.Enabled = true
		m.servers[cfg.Name] = cfg
	}
	err = m.saveLocked()
	m.mu.Unlock()
	if err != nil {
		return nil, err
	}
	return m.List(), nil
}

func (m *mcpManager) ExportJSON() (string, error) {
	_, _ = m.ReloadIfChanged()
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := mcpConfigFile{
		McpServers: make(map[string]mcpFileEntry, len(m.servers)),
	}
	for _, cfg := range m.servers {
		entry := mcpFileEntry{
			Transport: cfg.Transport,
		}
		if cfg.Transport == "http" {
			entry.URL = cfg.URL
			if len(cfg.Headers) > 0 {
				entry.Headers = cfg.Headers
			}
		} else {
			entry.Command = cfg.Command
			if len(cfg.Args) > 0 {
				entry.Args = cfg.Args
			}
			if len(cfg.Env) > 0 {
				entry.Env = cfg.Env
			}
			if cfg.Cwd != "" {
				entry.Cwd = cfg.Cwd
			}
		}
		out.McpServers[cfg.Name] = entry
	}
	data, err := json.MarshalIndent(out, "", "  ")
	if err != nil {
		return "", err
	}
	return string(data), nil
}

func (m *mcpManager) EnsureConfigFile() (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.path == "" {
		return "", errors.New("путь к mcp.json недоступен")
	}
	if _, err := os.Stat(m.path); os.IsNotExist(err) {
		if err := m.saveLocked(); err != nil {
			return "", err
		}
	}
	return m.path, nil
}

func buildStdioMcpCmd(ctx context.Context, cfg McpServerConfig, defaultCwd string) (*exec.Cmd, io.WriteCloser, io.ReadCloser, *limitedBuffer, error) {
	cmd := exec.CommandContext(ctx, cfg.Command, cfg.Args...)
	prepareMcpCommand(cmd)
	cmd.WaitDelay = 3 * time.Second

	cwd := strings.TrimSpace(cfg.Cwd)
	if cwd == "" {
		cwd = strings.TrimSpace(defaultCwd)
	}
	if cwd == "" {
		if home, err := os.UserHomeDir(); err == nil {
			cwd = home
		}
	}
	if cwd != "" {
		if st, err := os.Stat(cwd); err == nil && st.IsDir() {
			cmd.Dir = cwd
		}
	}

	if len(cfg.Env) > 0 {
		env := os.Environ()
		for k, v := range cfg.Env {
			env = append(env, k+"="+v)
		}
		cmd.Env = env
	}

	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, nil, nil, nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		return nil, nil, nil, nil, err
	}
	var errBuf limitedBuffer
	cmd.Stderr = &errBuf

	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		_ = stdout.Close()
		return nil, nil, nil, &errBuf, err
	}
	return cmd, stdin, stdout, &errBuf, nil
}

func (m *mcpManager) serveSSHChannel(ctx context.Context, newCh ssh.NewChannel, defaultCwd string) {
	name := strings.TrimSpace(string(newCh.ExtraData()))
	cfg, ok := m.GetEnabled(name)
	if !ok {
		_ = newCh.Reject(ssh.Prohibited, "MCP-сервер не найден или отключён")
		return
	}

	if cfg.Transport == "http" {
		ch, reqs, err := newCh.Accept()
		if err != nil {
			return
		}
		go ssh.DiscardRequests(reqs)
		go func() {
			defer ch.Close()
			bridgeHTTPMcpStream(ctx, cfg, ch, ch)
		}()
		return
	}

	cmdCtx, cancel := context.WithCancel(ctx)
	cmd, stdin, stdout, _, err := buildStdioMcpCmd(cmdCtx, cfg, defaultCwd)
	if err != nil {
		cancel()
		_ = newCh.Reject(ssh.Prohibited, "не удалось запустить MCP: "+err.Error())
		return
	}

	ch, reqs, err := newCh.Accept()
	if err != nil {
		cancel()
		killMcpCommandTree(cmd)
		_ = cmd.Wait()
		return
	}
	go ssh.DiscardRequests(reqs)

	go func() {
		defer cancel()
		defer ch.Close()

		var wg sync.WaitGroup
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer stdin.Close()
			_, _ = io.Copy(stdin, ch)
			// Peer closed input: cancel process if it does not exit promptly
			go func() {
				select {
				case <-cmdCtx.Done():
				case <-time.After(1500 * time.Millisecond):
					cancel()
					killMcpCommandTree(cmd)
				}
			}()
		}()

		_, _ = io.Copy(ch, stdout)
		_ = ch.CloseWrite()
		cancel()
		killMcpCommandTree(cmd)
		_ = cmd.Wait()
		wg.Wait()
	}()
}

// bridgeHTTPMcpStream adapts newline-delimited JSON-RPC 2.0 on in/out to an HTTP MCP server.
// Supports Streamable HTTP (JSON or text/event-stream responses + Mcp-Session-Id) and
// automatically falls back to legacy SSE (GET -> endpoint event) when the server requires it.
func bridgeHTTPMcpStream(ctx context.Context, cfg McpServerConfig, in io.Reader, out io.Writer) {
	client := &http.Client{Timeout: 0}
	var outMu sync.Mutex
	writeLine := func(line []byte) {
		trimmed := bytes.TrimSpace(line)
		if len(trimmed) == 0 {
			return
		}
		outMu.Lock()
		_, _ = out.Write(trimmed)
		_, _ = out.Write([]byte("\n"))
		outMu.Unlock()
	}
	writeRPCError := func(id json.RawMessage, code int, msg string) {
		if len(bytes.TrimSpace(id)) == 0 {
			return
		}
		payload, err := json.Marshal(map[string]any{
			"jsonrpc": "2.0",
			"id":      id,
			"error": map[string]any{
				"code":    code,
				"message": msg,
			},
		})
		if err == nil {
			writeLine(payload)
		}
	}

	var (
		sessionMu      sync.Mutex
		sessionID      string
		legacyEndpoint string
		sseCancel      context.CancelFunc
	)
	defer func() {
		sessionMu.Lock()
		if sseCancel != nil {
			sseCancel()
		}
		sessionMu.Unlock()
	}()

	applyHeaders := func(req *http.Request) {
		for k, v := range cfg.Headers {
			req.Header.Set(k, v)
		}
	}

	startLegacySSE := func() (string, error) {
		sessionMu.Lock()
		if legacyEndpoint != "" {
			ep := legacyEndpoint
			sessionMu.Unlock()
			return ep, nil
		}
		sessionMu.Unlock()

		sCtx, cancel := context.WithCancel(ctx)
		req, err := http.NewRequestWithContext(sCtx, http.MethodGet, cfg.URL, nil)
		if err != nil {
			cancel()
			return "", err
		}
		req.Header.Set("Accept", "text/event-stream")
		applyHeaders(req)

		resp, err := client.Do(req)
		if err != nil {
			cancel()
			return "", err
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 || !strings.Contains(strings.ToLower(resp.Header.Get("Content-Type")), "text/event-stream") {
			resp.Body.Close()
			cancel()
			return "", fmt.Errorf("SSE HTTP %d", resp.StatusCode)
		}

		endpointCh := make(chan string, 1)
		baseURL, _ := url.Parse(cfg.URL)
		go func() {
			defer resp.Body.Close()
			scanner := bufio.NewScanner(resp.Body)
			scanner.Buffer(make([]byte, 0, 64*1024), maxMcpLineBytes)
			eventType := ""
			var dataLines []string
			dispatch := func() {
				if len(dataLines) == 0 {
					eventType = ""
					return
				}
				data := strings.Join(dataLines, "\n")
				ev := eventType
				eventType = ""
				dataLines = dataLines[:0]
				if ev == "endpoint" {
					ep := strings.TrimSpace(data)
					if baseURL != nil {
						if rel, perr := url.Parse(ep); perr == nil {
							ep = baseURL.ResolveReference(rel).String()
						}
					}
					select {
					case endpointCh <- ep:
					default:
					}
				} else if ev == "" || ev == "message" {
					writeLine([]byte(data))
				}
			}
			for scanner.Scan() {
				line := strings.TrimSuffix(scanner.Text(), "\r")
				if line == "" {
					dispatch()
					continue
				}
				if strings.HasPrefix(line, ":") {
					continue
				}
				if strings.HasPrefix(line, "event:") {
					eventType = strings.TrimSpace(line[len("event:"):])
				} else if strings.HasPrefix(line, "data:") {
					dataLines = append(dataLines, strings.TrimSpace(line[len("data:"):]))
				}
			}
			dispatch()
		}()

		select {
		case ep := <-endpointCh:
			sessionMu.Lock()
			legacyEndpoint = ep
			sseCancel = cancel
			sessionMu.Unlock()
			return ep, nil
		case <-time.After(6 * time.Second):
			cancel()
			return "", errors.New("таймаут получения endpoint от SSE MCP-сервера")
		case <-ctx.Done():
			cancel()
			return "", ctx.Err()
		}
	}

	postMessage := func(rawLine []byte) {
		var envelope struct {
			ID json.RawMessage `json:"id"`
		}
		_ = json.Unmarshal(rawLine, &envelope)

		targetURL := cfg.URL
		sessionMu.Lock()
		sid := sessionID
		hasLegacy := legacyEndpoint != ""
		if hasLegacy {
			targetURL = legacyEndpoint
		}
		sessionMu.Unlock()

		// If URL ends in /sse and legacy endpoint isn't opened yet, open SSE first
		if !hasLegacy && strings.HasSuffix(strings.ToLower(strings.TrimRight(cfg.URL, "/")), "/sse") {
			if ep, err := startLegacySSE(); err == nil {
				targetURL = ep
				hasLegacy = true
			}
		}

		reqCtx, cancel := context.WithTimeout(ctx, 120*time.Second)
		defer cancel()

		doPost := func(u string) (*http.Response, error) {
			req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, u, bytes.NewReader(rawLine))
			if err != nil {
				return nil, err
			}
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Accept", "application/json, text/event-stream")
			if sid != "" {
				req.Header.Set("Mcp-Session-Id", sid)
			}
			applyHeaders(req)
			return client.Do(req)
		}

		resp, err := doPost(targetURL)
		if err != nil {
			writeRPCError(envelope.ID, -32000, "HTTP MCP недоступен: "+err.Error())
			return
		}
		// Automatic fallback to legacy SSE on 404/405
		if !hasLegacy && (resp.StatusCode == http.StatusMethodNotAllowed || resp.StatusCode == http.StatusNotFound) {
			resp.Body.Close()
			if ep, serr := startLegacySSE(); serr == nil {
				resp, err = doPost(ep)
				if err != nil {
					writeRPCError(envelope.ID, -32000, "HTTP MCP недоступен: "+err.Error())
					return
				}
			} else {
				writeRPCError(envelope.ID, -32000, fmt.Sprintf("HTTP MCP вернул %d", resp.StatusCode))
				return
			}
		}
		defer resp.Body.Close()

		if newSid := strings.TrimSpace(resp.Header.Get("Mcp-Session-Id")); newSid != "" {
			sessionMu.Lock()
			sessionID = newSid
			sessionMu.Unlock()
		}

		if resp.StatusCode == http.StatusAccepted || resp.StatusCode == http.StatusNoContent {
			return
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			snippet, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
			msg := strings.TrimSpace(string(snippet))
			if msg == "" {
				msg = fmt.Sprintf("HTTP %d", resp.StatusCode)
			} else {
				msg = fmt.Sprintf("HTTP %d: %s", resp.StatusCode, msg)
			}
			writeRPCError(envelope.ID, -32000, msg)
			return
		}

		ct := strings.ToLower(resp.Header.Get("Content-Type"))
		if strings.Contains(ct, "text/event-stream") {
			scanner := bufio.NewScanner(resp.Body)
			scanner.Buffer(make([]byte, 0, 64*1024), maxMcpLineBytes)
			var dataLines []string
			emitted := false
			flush := func() {
				if len(dataLines) == 0 {
					return
				}
				writeLine([]byte(strings.Join(dataLines, "\n")))
				dataLines = dataLines[:0]
				emitted = true
			}
			for scanner.Scan() {
				line := strings.TrimSuffix(scanner.Text(), "\r")
				if line == "" {
					flush()
					continue
				}
				if strings.HasPrefix(line, "data:") {
					dataLines = append(dataLines, strings.TrimSpace(line[len("data:"):]))
				}
			}
			flush()
			if !emitted && scanner.Err() != nil {
				writeRPCError(envelope.ID, -32000, "ошибка чтения SSE MCP: "+scanner.Err().Error())
			}
			return
		}

		bodyBytes, err := io.ReadAll(io.LimitReader(resp.Body, maxMcpLineBytes))
		if err != nil {
			writeRPCError(envelope.ID, -32000, "ошибка чтения ответа HTTP MCP: "+err.Error())
			return
		}
		if len(bytes.TrimSpace(bodyBytes)) == 0 {
			return
		}
		// Normalize to single-line JSON
		var compact bytes.Buffer
		if json.Compact(&compact, bodyBytes) == nil {
			writeLine(compact.Bytes())
		} else {
			writeLine(bodyBytes)
		}
	}

	scanner := bufio.NewScanner(in)
	scanner.Buffer(make([]byte, 0, 64*1024), maxMcpLineBytes)
	var wg sync.WaitGroup
	for scanner.Scan() {
		line := bytes.TrimSpace(scanner.Bytes())
		if len(line) == 0 {
			continue
		}
		copied := append([]byte(nil), line...)
		wg.Add(1)
		go func(payload []byte) {
			defer wg.Done()
			postMessage(payload)
		}(copied)
	}
	wg.Wait()
}

// TestServer runs an end-to-end local MCP handshake (initialize + tools/list) with a timeout.
func (m *mcpManager) TestServer(parentCtx context.Context, raw McpServerConfig, defaultCwd string) McpTestResult {
	cfg, err := normalizeAndValidateMcpConfig(raw)
	if err != nil {
		return McpTestResult{Ok: false, Error: err.Error()}
	}

	ctx, cancel := context.WithTimeout(parentCtx, 12*time.Second)
	defer cancel()

	var (
		rpcWrite io.WriteCloser
		rpcRead  io.ReadCloser
		errBuf   *limitedBuffer
		cleanup  func()
	)

	if cfg.Transport == "http" {
		inR, inW := io.Pipe()
		outR, outW := io.Pipe()
		go func() {
			defer outW.Close()
			bridgeHTTPMcpStream(ctx, cfg, inR, outW)
		}()
		rpcWrite = inW
		rpcRead = outR
		cleanup = func() {
			_ = inW.Close()
			_ = outR.Close()
		}
	} else {
		cmd, stdin, stdout, eb, serr := buildStdioMcpCmd(ctx, cfg, defaultCwd)
		if serr != nil {
			return McpTestResult{Ok: false, Error: "не удалось запустить: " + serr.Error()}
		}
		errBuf = eb
		rpcWrite = stdin
		rpcRead = stdout
		cleanup = func() {
			_ = stdin.Close()
			killMcpCommandTree(cmd)
			_ = cmd.Wait()
		}
	}
	defer cleanup()

	type rpcMsg struct {
		ID     json.RawMessage `json:"id"`
		Result json.RawMessage `json:"result"`
		Error  *struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}

	incoming := make(chan rpcMsg, 16)
	readErrCh := make(chan error, 1)
	go func() {
		scanner := bufio.NewScanner(rpcRead)
		scanner.Buffer(make([]byte, 0, 64*1024), maxMcpLineBytes)
		for scanner.Scan() {
			line := bytes.TrimSpace(scanner.Bytes())
			if len(line) == 0 || line[0] != '{' {
				continue
			}
			var msg rpcMsg
			if json.Unmarshal(line, &msg) == nil && len(bytes.TrimSpace(msg.ID)) > 0 {
				incoming <- msg
			}
		}
		readErrCh <- scanner.Err()
	}()

	sendObj := func(obj any) error {
		b, err := json.Marshal(obj)
		if err != nil {
			return err
		}
		_, err = rpcWrite.Write(append(b, '\n'))
		return err
	}

	waitReply := func(expectedID string) (rpcMsg, error) {
		for {
			select {
			case msg := <-incoming:
				if strings.TrimSpace(string(msg.ID)) == expectedID {
					if msg.Error != nil {
						return msg, errors.New(msg.Error.Message)
					}
					return msg, nil
				}
			case rerr := <-readErrCh:
				if rerr != nil {
					return rpcMsg{}, rerr
				}
				return rpcMsg{}, errors.New("сервер закрыл соединение до ответа")
			case <-ctx.Done():
				return rpcMsg{}, errors.New("таймаут ожидания ответа от MCP-сервера (12с)")
			}
		}
	}

	stderrTail := func() string {
		if errBuf == nil {
			return ""
		}
		s := strings.TrimSpace(errBuf.text())
		if len(s) > 400 {
			s = s[len(s)-400:]
		}
		return s
	}

	if err := sendObj(map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "initialize",
		"params": map[string]any{
			"protocolVersion": "2024-11-05",
			"capabilities":    map[string]any{},
			"clientInfo":      map[string]any{"name": "amadeus-desktop", "version": appVersion},
		},
	}); err != nil {
		return McpTestResult{Ok: false, Error: err.Error(), Stderr: stderrTail()}
	}

	initReply, err := waitReply("1")
	if err != nil {
		return McpTestResult{Ok: false, Error: err.Error(), Stderr: stderrTail()}
	}

	var initRes struct {
		ServerInfo struct {
			Name    string `json:"name"`
			Version string `json:"version"`
		} `json:"serverInfo"`
	}
	_ = json.Unmarshal(initReply.Result, &initRes)

	_ = sendObj(map[string]any{
		"jsonrpc": "2.0",
		"method":  "notifications/initialized",
	})

	if err := sendObj(map[string]any{
		"jsonrpc": "2.0",
		"id":      2,
		"method":  "tools/list",
		"params":  map[string]any{},
	}); err != nil {
		return McpTestResult{
			Ok:            true,
			ServerName:    initRes.ServerInfo.Name,
			ServerVersion: initRes.ServerInfo.Version,
		}
	}

	toolsReply, err := waitReply("2")
	if err != nil {
		// Some MCP servers expose only resources/prompts and return Method not found for tools/list
		return McpTestResult{
			Ok:            true,
			ServerName:    initRes.ServerInfo.Name,
			ServerVersion: initRes.ServerInfo.Version,
			Tools:         []string{},
			ToolCount:     0,
		}
	}

	var toolsRes struct {
		Tools []struct {
			Name string `json:"name"`
		} `json:"tools"`
	}
	_ = json.Unmarshal(toolsReply.Result, &toolsRes)
	names := make([]string, 0, len(toolsRes.Tools))
	for _, t := range toolsRes.Tools {
		if t.Name != "" {
			names = append(names, t.Name)
		}
	}
	return McpTestResult{
		Ok:            true,
		ServerName:    initRes.ServerInfo.Name,
		ServerVersion: initRes.ServerInfo.Version,
		Tools:         names,
		ToolCount:     len(names),
	}
}
