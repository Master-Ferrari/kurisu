package main

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
)

const defaultCoreOrigin = "https://amadeus.master-ferrari.com"

type coreSelectionConfig struct {
	CoreOrigin    string `json:"coreOrigin"`
	PendingInvite string `json:"pendingInvite,omitempty"`
}

var (
	singleLabelHostRe = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`)
	domainHostRe      = regexp.MustCompile(`^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,63}|xn--[a-z0-9-]{2,59})$`)
	digitsOnlyRe      = regexp.MustCompile(`^\d+$`)
	hexOnlyRe         = regexp.MustCompile(`^0x[0-9a-f]+$`)
	schemePrefixRe    = regexp.MustCompile(`^[a-zA-Z][a-zA-Z0-9+.-]*://`)
	inviteTokenRe     = regexp.MustCompile(`^inv_[A-Za-z0-9_-]{20,80}$`)
	localSuffixes     = []string{".local", ".lan", ".home.arpa", ".internal", ".localhost"}
)

var coreMu sync.RWMutex
var relayOrigin, relayWSURL, profileSuffix = mustCoreOrigin()

func getCoreOrigin() string {
	coreMu.RLock()
	defer coreMu.RUnlock()
	return relayOrigin
}

func getProfileSuffix() string {
	coreMu.RLock()
	defer coreMu.RUnlock()
	return profileSuffix
}

func setCoreGlobals(origin, wsURL, suffix string) {
	coreMu.Lock()
	relayOrigin = origin
	relayWSURL = wsURL
	profileSuffix = suffix
	coreMu.Unlock()
}

func selectedCoreConfigPath() (string, error) {
	dir, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "Amadeus", "selected-core.json"), nil
}

func readCoreSelectionFile(path string) (coreSelectionConfig, error) {
	var sel coreSelectionConfig
	data, err := os.ReadFile(path)
	if err != nil {
		return sel, err
	}
	if err := json.Unmarshal(data, &sel); err != nil {
		return coreSelectionConfig{}, err
	}
	return sel, nil
}

func writeCoreSelectionFile(path string, sel coreSelectionConfig) error {
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(sel, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0600); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return os.WriteFile(path, data, 0600)
	}
	return nil
}

func resolveInitialCoreOrigin(envURL, selectionPath string) (string, string, string, error) {
	if strings.TrimSpace(envURL) != "" {
		return parseCoreOrigin(envURL)
	}
	if selectionPath != "" {
		if sel, err := readCoreSelectionFile(selectionPath); err == nil {
			if candidate := strings.TrimSpace(sel.CoreOrigin); candidate != "" {
				if origin, wsURL, suffix, perr := parseCoreOrigin(candidate); perr == nil {
					return origin, wsURL, suffix, nil
				}
			}
		}
	}
	return parseCoreOrigin("")
}

func mustCoreOrigin() (string, string, string) {
	selPath, _ := selectedCoreConfigPath()
	origin, wsURL, suffix, err := resolveInitialCoreOrigin(os.Getenv("AMADEUS_PUBLIC_URL"), selPath)
	if err != nil {
		log.Fatal(err)
	}
	return origin, wsURL, suffix
}

func isPrivateIPv4(addr netip.Addr) bool {
	if !addr.Is4() {
		return false
	}
	b := addr.As4()
	if b[0] == 127 {
		return true // 127.0.0.0/8 loopback
	}
	if b[0] == 10 {
		return true // 10.0.0.0/8 RFC1918
	}
	if b[0] == 172 && b[1] >= 16 && b[1] <= 31 {
		return true // 172.16.0.0/12 RFC1918
	}
	if b[0] == 192 && b[1] == 168 {
		return true // 192.168.0.0/16 RFC1918
	}
	if b[0] == 169 && b[1] == 254 {
		return true // 169.254.0.0/16 link-local
	}
	if b[0] == 100 && b[1] >= 64 && b[1] <= 127 {
		return true // 100.64.0.0/10 CGNAT / Tailscale
	}
	return false
}

func isPrivateOrLocalHost(host string) bool {
	h := strings.TrimSpace(strings.ToLower(host))
	if h == "" {
		return false
	}
	if strings.HasPrefix(h, "[") && strings.HasSuffix(h, "]") {
		h = h[1 : len(h)-1]
	}
	if h == "" || strings.ContainsAny(h, " \t\r\n/?#@\\") {
		return false
	}
	if h == "localhost" {
		return true
	}

	if addr, err := netip.ParseAddr(h); err == nil {
		if addr.Zone() != "" {
			return false
		}
		unmapped := addr.Unmap()
		if unmapped.Is4() {
			return isPrivateIPv4(unmapped)
		}
		return unmapped.IsLoopback() || unmapped.IsPrivate() || unmapped.IsLinkLocalUnicast()
	}
	if strings.Contains(h, ":") {
		return false
	}

	for _, sfx := range localSuffixes {
		if strings.HasSuffix(h, sfx) {
			labels := strings.Split(h, ".")
			for _, lbl := range labels {
				if !singleLabelHostRe.MatchString(lbl) {
					return false
				}
			}
			return true
		}
	}

	if !strings.Contains(h, ".") && singleLabelHostRe.MatchString(h) &&
		!digitsOnlyRe.MatchString(h) && !hexOnlyRe.MatchString(h) {
		return true
	}

	return false
}

func isValidCoreHost(host string) bool {
	if host == "" || len(host) > 253 || strings.ContainsAny(host, " \t\r\n/?#@\\") {
		return false
	}
	if addr, err := netip.ParseAddr(host); err == nil {
		if addr.Zone() != "" {
			return false
		}
		return !addr.Unmap().IsUnspecified()
	}
	if strings.Contains(host, ":") {
		return false
	}
	if isPrivateOrLocalHost(host) {
		return true
	}
	return domainHostRe.MatchString(host)
}

func parseCoreOrigin(raw string) (origin string, wsURL string, suffix string, err error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return defaultCoreOrigin, "wss://amadeus.master-ferrari.com/device/next", "", nil
	}
	if strings.ContainsAny(trimmed, " \t\r\n\\#?") {
		return "", "", "", errors.New("AMADEUS_PUBLIC_URL must not contain credentials, path, query, or fragment")
	}

	u, err := url.Parse(trimmed)
	if err != nil || u.Opaque != "" || u.User != nil ||
		(u.Path != "" && u.Path != "/") || u.RawPath != "" ||
		u.RawQuery != "" || u.ForceQuery || u.Fragment != "" {
		return "", "", "", errors.New("AMADEUS_PUBLIC_URL must be an HTTPS origin or a local/private HTTP origin")
	}

	scheme := strings.ToLower(u.Scheme)
	if scheme != "https" && scheme != "http" {
		return "", "", "", errors.New("AMADEUS_PUBLIC_URL must be an HTTPS origin or a local/private HTTP origin")
	}

	if u.Host == "" || strings.HasSuffix(u.Host, ":") {
		return "", "", "", errors.New("AMADEUS_PUBLIC_URL has an invalid host or port")
	}

	hostname := strings.ToLower(u.Hostname())
	if !isValidCoreHost(hostname) {
		return "", "", "", errors.New("AMADEUS_PUBLIC_URL has an invalid host")
	}
	if addr, aerr := netip.ParseAddr(hostname); aerr == nil {
		hostname = addr.String()
	}

	if scheme == "http" && !isPrivateOrLocalHost(hostname) {
		return "", "", "", errors.New("AMADEUS_PUBLIC_URL must be an HTTPS origin or a local/private HTTP origin")
	}

	port := u.Port()
	if port != "" {
		p, perr := strconv.Atoi(port)
		if perr != nil || p < 1 || p > 65535 || strconv.Itoa(p) != port {
			return "", "", "", errors.New("AMADEUS_PUBLIC_URL has an invalid port")
		}
		if (scheme == "https" && p == 443) || (scheme == "http" && p == 80) {
			port = ""
		}
	}

	var hostPort string
	if port != "" {
		hostPort = net.JoinHostPort(hostname, port)
	} else if strings.Contains(hostname, ":") {
		hostPort = "[" + hostname + "]"
	} else {
		hostPort = hostname
	}

	origin = scheme + "://" + hostPort
	wsScheme := "wss"
	if scheme == "http" {
		wsScheme = "ws"
	}
	wsURL = wsScheme + "://" + hostPort + "/device/next"

	if origin != defaultCoreOrigin {
		hashInput := origin
		if scheme == "https" {
			hashInput = hostPort
		}
		suffix = fmt.Sprintf("-%x", sha256.Sum256([]byte(hashInput)))[:25]
	}

	return origin, wsURL, suffix, nil
}

func parseCoreInput(raw string) (origin, wsURL, suffix, inviteToken string, err error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		origin, wsURL, suffix, err = parseCoreOrigin("")
		return origin, wsURL, suffix, "", err
	}
	if strings.ContainsAny(trimmed, " \t\r\n\\?@") {
		return "", "", "", "", errors.New("некорректный адрес сервера")
	}

	base := trimmed
	if hashIdx := strings.IndexByte(trimmed, '#'); hashIdx >= 0 {
		base = trimmed[:hashIdx]
		frag := trimmed[hashIdx+1:]
		if frag != "" {
			if !inviteTokenRe.MatchString(frag) {
				return "", "", "", "", errors.New("некорректная ссылка-приглашение")
			}
			inviteToken = frag
		}
	}
	if base == "" {
		return "", "", "", "", errors.New("некорректный адрес сервера")
	}

	var explicitScheme, remainder string
	if loc := schemePrefixRe.FindStringIndex(base); loc != nil {
		explicitScheme = strings.ToLower(base[:loc[1]-3])
		if explicitScheme != "https" && explicitScheme != "http" {
			return "", "", "", "", errors.New("некорректный адрес сервера")
		}
		remainder = base[loc[1]:]
	} else {
		if strings.Contains(base, "://") {
			return "", "", "", "", errors.New("некорректный адрес сервера")
		}
		remainder = base
	}

	authority := remainder
	if slashIdx := strings.IndexByte(remainder, '/'); slashIdx >= 0 {
		authority = remainder[:slashIdx]
		pathPart := remainder[slashIdx:]
		if pathPart != "/" && pathPart != "/app" && pathPart != "/app/" {
			return "", "", "", "", errors.New("некорректный адрес сервера")
		}
	}
	if authority == "" {
		return "", "", "", "", errors.New("некорректный адрес сервера")
	}

	scheme := explicitScheme
	if scheme == "" {
		if !strings.HasPrefix(authority, "[") && strings.Count(authority, ":") > 1 {
			if addr, aerr := netip.ParseAddr(authority); aerr == nil && addr.Zone() == "" {
				authority = "[" + authority + "]"
			}
		}
		probe, uerr := url.Parse("https://" + authority)
		if uerr != nil || probe.Host == "" {
			return "", "", "", "", errors.New("некорректный адрес сервера")
		}
		if isPrivateOrLocalHost(probe.Hostname()) {
			scheme = "http"
		} else {
			scheme = "https"
		}
	}

	origin, wsURL, suffix, perr := parseCoreOrigin(scheme + "://" + authority)
	if perr != nil {
		if scheme == "http" {
			if probe, uerr := url.Parse("http://" + authority); uerr == nil && isValidCoreHost(strings.ToLower(probe.Hostname())) && !isPrivateOrLocalHost(probe.Hostname()) {
				return "", "", "", "", errors.New("http:// разрешён только для локальной сети")
			}
		}
		return "", "", "", "", errors.New("некорректный адрес сервера")
	}
	return origin, wsURL, suffix, inviteToken, nil
}
