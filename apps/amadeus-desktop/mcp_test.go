package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestMcpValidationAndImport(t *testing.T) {
	if _, err := normalizeAndValidateMcpConfig(McpServerConfig{Name: "amadeus", Command: "node"}); err == nil {
		t.Fatal("expected reserved name amadeus to fail")
	}
	if _, err := normalizeAndValidateMcpConfig(McpServerConfig{Name: "pc", Command: "node"}); err == nil {
		t.Fatal("expected reserved name pc to fail")
	}
	if _, err := normalizeAndValidateMcpConfig(McpServerConfig{Name: "bad/name", Command: "node"}); err == nil {
		t.Fatal("expected invalid chars to fail")
	}
	if _, err := normalizeAndValidateMcpConfig(McpServerConfig{Name: "demo", Transport: "stdio"}); err == nil {
		t.Fatal("expected empty command to fail")
	}
	if _, err := normalizeAndValidateMcpConfig(McpServerConfig{Name: "demo", Transport: "http", URL: "ftp://127.0.0.1"}); err == nil {
		t.Fatal("expected non-http url to fail")
	}

	cfg, err := normalizeAndValidateMcpConfig(McpServerConfig{
		Name:      "Blender",
		Transport: "sse",
		URL:       "http://127.0.0.1:9876/sse",
		Enabled:   true,
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if cfg.Name != "blender" || cfg.Transport != "http" {
		t.Fatalf("unexpected normalized config: %+v", cfg)
	}

	parsed, err := parseMcpImportJSON(`{
		"mcpServers": {
			"blender": { "command": "uvx", "args": ["blender-mcp"] },
			"local-api": { "url": "http://127.0.0.1:8080/mcp", "headers": { "X-Key": "secret" } }
		}
	}`)
	if err != nil {
		t.Fatalf("parseMcpImportJSON failed: %v", err)
	}
	if len(parsed) != 2 {
		t.Fatalf("expected 2 servers, got %d", len(parsed))
	}
	if parsed[0].Name != "blender" || parsed[0].Transport != "stdio" || !parsed[0].Enabled {
		t.Fatalf("unexpected first parsed server: %+v", parsed[0])
	}
	if parsed[1].Name != "local-api" || parsed[1].Transport != "http" || parsed[1].Headers["X-Key"] != "secret" {
		t.Fatalf("unexpected second parsed server: %+v", parsed[1])
	}
}

func TestMcpManagerPersistence(t *testing.T) {
	p := filepath.Join(t.TempDir(), "mcp.json")
	mgr := newMcpManager(p)

	list, err := mgr.Save(McpServerConfig{
		Name:    "blender",
		Command: "uvx",
		Args:    []string{"blender-mcp"},
		Enabled: true,
	}, "")
	if err != nil || len(list) != 1 {
		t.Fatalf("Save failed: err=%v list=%+v", err, list)
	}
	if !mgr.HasEnabled() || len(mgr.EnabledSummaries()) != 1 {
		t.Fatalf("expected 1 available summary")
	}

	// Reload from disk and verify server persisted
	reloaded := newMcpManager(p)
	items := reloaded.List()
	if len(items) != 1 || items[0].Name != "blender" || !items[0].Enabled {
		t.Fatalf("expected 1 available server after reload, got %+v", items)
	}

	if _, err := reloaded.Delete("blender"); err != nil {
		t.Fatalf("Delete failed: %v", err)
	}
	if len(reloaded.List()) != 0 {
		t.Fatalf("expected empty list after delete")
	}
}

func TestMcpManagerReloadsExternalFileEdits(t *testing.T) {
	p := filepath.Join(t.TempDir(), "mcp.json")
	mgr := newMcpManager(p)

	if changed, list := mgr.ReloadIfChanged(); changed || len(list) != 0 {
		t.Fatalf("expected no change on missing file, got changed=%v len=%d", changed, len(list))
	}

	initial := `{"mcpServers":{"cinema4d":{"command":"python","args":["c4d.py"]}}}`
	if err := os.WriteFile(p, []byte(initial), 0600); err != nil {
		t.Fatalf("write initial failed: %v", err)
	}
	changed, list := mgr.ReloadIfChanged()
	if !changed || len(list) != 1 || list[0].Name != "cinema4d" {
		t.Fatalf("expected external add detected, got changed=%v list=%+v", changed, list)
	}
	if changed2, _ := mgr.ReloadIfChanged(); changed2 {
		t.Fatalf("expected second reload with same content to report changed=false")
	}

	// Temporarily broken JSON must not wipe in-memory list
	if err := os.WriteFile(p, []byte(`{"mcpServers": {`), 0600); err != nil {
		t.Fatalf("write broken json failed: %v", err)
	}
	if changed3, list3 := mgr.ReloadIfChanged(); changed3 || len(list3) != 1 {
		t.Fatalf("expected broken json to keep previous valid list, got changed=%v list=%+v", changed3, list3)
	}

	// Valid external edit adds second server
	updated := `{"mcpServers":{"cinema4d":{"command":"python","args":["c4d.py"]},"blender":{"url":"http://127.0.0.1:9000/mcp"}}}`
	if err := os.WriteFile(p, []byte(updated), 0600); err != nil {
		t.Fatalf("write updated failed: %v", err)
	}
	changed4, list4 := mgr.ReloadIfChanged()
	if !changed4 || len(list4) != 2 {
		t.Fatalf("expected 2 servers after external edit, got changed=%v list=%+v", changed4, list4)
	}
	if len(mgr.EnabledSummaries()) != 2 {
		t.Fatalf("expected 2 summaries after external edit")
	}
}

func TestMcpHttpStreamableAndSseProbe(t *testing.T) {
	// 1. Streamable HTTP server with Mcp-Session-Id + SSE response on tools/list
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			ID     any    `json:"id"`
			Method string `json:"method"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "bad json", 400)
			return
		}
		switch req.Method {
		case "initialize":
			w.Header().Set("Content-Type", "text/event-stream")
			w.Header().Set("Mcp-Session-Id", "sess-42")
			w.WriteHeader(http.StatusOK)
			if fl, ok := w.(http.Flusher); ok {
				fl.Flush()
			}
			// Simulate uvicorn/FastMCP flushing SSE headers before writing the body chunk
			time.Sleep(40 * time.Millisecond)
			payload := `{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2024-11-05","capabilities":{"tools":{}},"serverInfo":{"name":"mock-http-mcp","version":"1.2.3"}}}`
			_, _ = fmt.Fprintf(w, "event: message\ndata: %s\n\n", payload)
		case "notifications/initialized":
			w.WriteHeader(http.StatusAccepted)
		case "tools/list":
			if r.Header.Get("Mcp-Session-Id") != "sess-42" {
				http.Error(w, "missing session id", 400)
				return
			}
			w.Header().Set("Content-Type", "text/event-stream")
			payload := `{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"render_scene"},{"name":"list_objects"}]}}`
			_, _ = fmt.Fprintf(w, "event: message\ndata: %s\n\n", payload)
		default:
			http.Error(w, "unknown method", 404)
		}
	}))
	defer srv.Close()

	mgr := newMcpManager(filepath.Join(t.TempDir(), "mcp.json"))
	res := mgr.TestServer(context.Background(), McpServerConfig{
		Name:      "mock",
		Transport: "http",
		URL:       srv.URL,
		Enabled:   true,
	}, "")
	if !res.Ok {
		t.Fatalf("expected HTTP probe ok, got %+v", res)
	}
	if res.ServerName != "mock-http-mcp" || res.ServerVersion != "1.2.3" {
		t.Fatalf("unexpected serverInfo: %+v", res)
	}
	if res.ToolCount != 2 || strings.Join(res.Tools, ",") != "render_scene,list_objects" {
		t.Fatalf("unexpected tools: %+v", res)
	}
}
