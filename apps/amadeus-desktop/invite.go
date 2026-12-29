package main

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
)

const inviteTrailerHeader = "KURISU-CONNECT/1\n"

var inviteRe = regexp.MustCompile(`^[1-9][0-9]{0,18}\.(?:0|[1-9][0-9]{0,15})\.[A-Za-z0-9_-]{43}$`)
var deviceKeyRe = regexp.MustCompile(`^[a-f0-9]{64}$`)

type localConfig struct {
	Invite          string   `json:"invite"`
	DeviceKey       string   `json:"deviceKey"`
	ConsolePresence bool     `json:"consolePresence,omitempty"`
	LastFolder      string   `json:"lastFolder,omitempty"`
	Folders         []string `json:"folders,omitempty"`
}

func normFolderKey(p string) string {
	clean := filepath.Clean(strings.TrimSpace(p))
	clean = strings.TrimRight(clean, `/\`)
	if runtime.GOOS == "windows" {
		return strings.ToLower(clean)
	}
	return clean
}

func mergeSavedFolders(existing []string, dir string, limit int) []string {
	if limit <= 0 {
		limit = 16
	}
	seen := make(map[string]struct{})
	out := make([]string, 0, len(existing)+1)
	add := func(raw string) {
		p := strings.TrimSpace(raw)
		if p == "" {
			return
		}
		k := normFolderKey(p)
		if k == "" {
			return
		}
		if _, dup := seen[k]; dup {
			return
		}
		seen[k] = struct{}{}
		out = append(out, filepath.Clean(p))
	}
	add(dir)
	for _, f := range existing {
		if len(out) >= limit {
			break
		}
		add(f)
	}
	return out
}

func ownerFromInvite(inv string) string {
	inv = strings.TrimSpace(inv)
	if !inviteRe.MatchString(inv) {
		return ""
	}
	if i := strings.IndexByte(inv, '.'); i > 0 {
		return inv[:i]
	}
	return ""
}

func generateDeviceKey() string {
	b := make([]byte, 32)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func normalizeDeviceKey(current, invite string) string {
	if deviceKeyRe.MatchString(current) {
		return current
	}
	if legacy := loadLegacyDeviceKey(ownerFromInvite(invite)); getProfileSuffix() == "" && deviceKeyRe.MatchString(legacy) {
		return legacy
	}
	return generateDeviceKey()
}

func configPath() (string, error) {
	dir, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "Amadeus"+getProfileSuffix(), "config.json"), nil
}

func loadOrCreateConfig() (localConfig, error) {
	var cfg localConfig
	p, err := configPath()
	if err == nil {
		if data, rerr := os.ReadFile(p); rerr == nil {
			_ = json.Unmarshal(data, &cfg)
		}
	}

	if emb := detectEmbeddedInvite(); getProfileSuffix() == "" && emb != "" {
		cfg.Invite = emb
	}
	cfg.DeviceKey = normalizeDeviceKey(cfg.DeviceKey, cfg.Invite)
	_ = saveConfig(cfg)
	return cfg, nil
}

func saveConfig(cfg localConfig) error {
	p, err := configPath()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(p), 0700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(p, data, 0600)
}

func detectEmbeddedInvite() string {
	exe, err := os.Executable()
	if err != nil {
		return ""
	}
	if runtime.GOOS == "darwin" {
		if inv := extractInviteFromMacPath(exe); inv != "" {
			return inv
		}
	}
	return extractInviteFromTrailer(exe)
}

func extractInviteFromMacPath(exePath string) string {
	// Matches .../Amadeus-<invite>.app/Contents/MacOS/...
	parts := strings.Split(filepath.ToSlash(exePath), "/")
	for _, part := range parts {
		if strings.HasPrefix(part, "Amadeus-") && strings.HasSuffix(part, ".app") {
			candidate := strings.TrimSuffix(strings.TrimPrefix(part, "Amadeus-"), ".app")
			if inviteRe.MatchString(candidate) {
				return candidate
			}
		}
	}
	return ""
}

func extractInviteFromTrailer(exePath string) string {
	f, err := os.Open(exePath)
	if err != nil {
		return ""
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || st.Size() < 128 {
		return ""
	}
	buf := make([]byte, 128)
	if _, err := f.ReadAt(buf, st.Size()-128); err != nil {
		return ""
	}
	return parseInviteTrailer(buf)
}

func parseInviteTrailer(buf []byte) string {
	if !bytes.HasPrefix(buf, []byte(inviteTrailerHeader)) {
		return ""
	}
	rest := buf[len(inviteTrailerHeader):]
	nl := bytes.IndexByte(rest, '\n')
	if nl <= 0 {
		return ""
	}
	candidate := strings.TrimSpace(string(rest[:nl]))
	if !inviteRe.MatchString(candidate) {
		return ""
	}
	return candidate
}

func validateInvite(inv string) error {
	if !inviteRe.MatchString(strings.TrimSpace(inv)) {
		return errors.New("некорректный инвайт Amadeus")
	}
	return nil
}
