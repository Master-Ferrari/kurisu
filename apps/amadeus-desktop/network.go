package main

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"log"
	"net"
	"net/netip"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
)

const defaultCoreOrigin = "https://amadeus.master-ferrari.com"

var (
	singleLabelHostRe = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`)
	domainHostRe      = regexp.MustCompile(`^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,63}|xn--[a-z0-9-]{2,59})$`)
	digitsOnlyRe      = regexp.MustCompile(`^\d+$`)
	hexOnlyRe         = regexp.MustCompile(`^0x[0-9a-f]+$`)
	localSuffixes     = []string{".local", ".lan", ".home.arpa", ".internal", ".localhost"}
)

var relayOrigin, relayWSURL, profileSuffix = mustCoreOrigin()

func mustCoreOrigin() (string, string, string) {
	origin, wsURL, suffix, err := parseCoreOrigin(os.Getenv("AMADEUS_PUBLIC_URL"))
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
