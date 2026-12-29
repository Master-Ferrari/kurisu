package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math"
	"net/netip"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
)

type viewCommand struct {
	op, url, method, params string
	x, y, width, height     int
	zoom                    float64
	outZoom                 *float64
	outJSON                 *string
}

type viewDriver func(viewCommand) error

type webviewHostKind uint8

const (
	webviewHostBlocked webviewHostKind = iota
	webviewHostPublic
	webviewHostPrivate
)

var (
	errViewClosed = errors.New("окно закрыто")
	errViewURL    = errors.New("нужен адрес HTTP или HTTPS")
	cdpNameRe     = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9._-]{0,127}$`)
	webviewTLDRe  = regexp.MustCompile(`^([a-z]{2,63}|xn--[a-z0-9-]{2,59})$`)
)

type webviewNavigationGuard struct {
	allowPrivate atomic.Bool
}

func (g *webviewNavigationGuard) setInitialURL(raw string) error {
	allowPriv, ok := classifyInitialViewURL(raw)
	if !ok {
		return errViewURL
	}
	g.allowPrivate.Store(allowPriv)
	return nil
}

func (g *webviewNavigationGuard) allowPrivateTargets() bool {
	return g.allowPrivate.Load()
}

func (g *webviewNavigationGuard) canNavigate(raw string) bool {
	return allowedViewNavigationURL(raw, g.allowPrivate.Load())
}

// Each opaque handle is scoped to a single secondary view, never the Wails host.
var pluginViews = struct {
	sync.Mutex
	live map[string]viewDriver
}{live: make(map[string]viewDriver)}

func forgetView(key string) {
	pluginViews.Lock()
	delete(pluginViews.live, key)
	pluginViews.Unlock()
}

func parseCanonicalIPv4Octets(host string) ([4]uint8, bool) {
	var out [4]uint8
	parts := strings.Split(host, ".")
	if len(parts) != 4 {
		return out, false
	}
	for i, part := range parts {
		if part == "" || len(part) > 3 || (len(part) > 1 && part[0] == '0') {
			return out, false
		}
		for j := 0; j < len(part); j++ {
			if part[j] < '0' || part[j] > '9' {
				return out, false
			}
		}
		n, err := strconv.Atoi(part)
		if err != nil || n < 0 || n > 255 {
			return out, false
		}
		out[i] = uint8(n)
	}
	return out, true
}

func classifyWebviewIPv4Octets(b [4]uint8) webviewHostKind {
	// Always block 0.0.0.0/8, 169.254.0.0/16 (Cloud Metadata / link-local), and multicast/reserved 224.0.0.0/3.
	if b[0] == 0 || (b[0] == 169 && b[1] == 254) || b[0] >= 224 {
		return webviewHostBlocked
	}
	if b[0] == 127 ||
		b[0] == 10 ||
		(b[0] == 172 && b[1] >= 16 && b[1] <= 31) ||
		(b[0] == 192 && b[1] == 168) ||
		(b[0] == 100 && b[1] >= 64 && b[1] <= 127) {
		return webviewHostPrivate
	}
	return webviewHostPublic
}

func classifyWebviewIPv6(b [16]uint8) webviewHostKind {
	allZero := true
	for i := 0; i < 16; i++ {
		if b[i] != 0 {
			allZero = false
			break
		}
	}
	if allZero {
		return webviewHostBlocked // ::
	}
	isLoopback := b[15] == 1
	for i := 0; i < 15 && isLoopback; i++ {
		if b[i] != 0 {
			isLoopback = false
		}
	}
	if isLoopback {
		return webviewHostPrivate // ::1
	}

	// ::ffff:0:0/96 IPv4-mapped IPv6 (covers dotted ::ffff:169.254.169.254 and hex ::ffff:a9fe:a9fe)
	isMapped := b[10] == 0xff && b[11] == 0xff
	for i := 0; i < 10 && isMapped; i++ {
		if b[i] != 0 {
			isMapped = false
		}
	}
	if isMapped {
		return classifyWebviewIPv4Octets([4]uint8{b[12], b[13], b[14], b[15]})
	}

	// Deprecated IPv4-compatible ::a.b.c.d
	prefix96Zero := true
	for i := 0; i < 12; i++ {
		if b[i] != 0 {
			prefix96Zero = false
			break
		}
	}
	if prefix96Zero {
		return webviewHostBlocked
	}

	// ::ffff:0:0:0/96 IPv4-translated
	isTranslated := b[8] == 0xff && b[9] == 0xff && b[10] == 0 && b[11] == 0
	for i := 0; i < 8 && isTranslated; i++ {
		if b[i] != 0 {
			isTranslated = false
		}
	}
	if isTranslated {
		return classifyWebviewIPv4Octets([4]uint8{b[12], b[13], b[14], b[15]})
	}

	// 64:ff9b::/96 NAT64 well-known prefix
	isNAT64 := b[0] == 0x00 && b[1] == 0x64 && b[2] == 0xff && b[3] == 0x9b
	for i := 4; i < 12 && isNAT64; i++ {
		if b[i] != 0 {
			isNAT64 = false
		}
	}
	if isNAT64 {
		return classifyWebviewIPv4Octets([4]uint8{b[12], b[13], b[14], b[15]})
	}

	// fe80::/10 link-local
	if b[0] == 0xfe && (b[1]&0xc0) == 0x80 {
		return webviewHostBlocked
	}

	// fd00:ec2::254 AWS EC2 IPv6 Instance Metadata Service
	isAwsIMDSv6 := b[0] == 0xfd && b[1] == 0x00 && b[2] == 0x0e && b[3] == 0xc2 && b[14] == 0x02 && b[15] == 0x54
	for i := 4; i < 14 && isAwsIMDSv6; i++ {
		if b[i] != 0 {
			isAwsIMDSv6 = false
		}
	}
	if isAwsIMDSv6 {
		return webviewHostBlocked
	}

	// ff00::/8 multicast
	if b[0] == 0xff {
		return webviewHostBlocked
	}

	// fc00::/7 Unique Local Address
	if (b[0] & 0xfe) == 0xfc {
		return webviewHostPrivate
	}

	return webviewHostPublic
}

func classifyWebviewHost(rawHost string) webviewHostKind {
	if rawHost == "" {
		return webviewHostBlocked
	}
	for i := 0; i < len(rawHost); i++ {
		c := rawHost[i]
		if c <= 0x20 || c >= 0x7f || c == '/' || c == '?' || c == '#' || c == '@' || c == '\\' || c == '%' {
			return webviewHostBlocked
		}
	}
	h := strings.ToLower(rawHost)
	if strings.HasPrefix(h, "[") {
		if !strings.HasSuffix(h, "]") || len(h) <= 2 {
			return webviewHostBlocked
		}
		h = h[1 : len(h)-1]
		if !strings.Contains(h, ":") {
			return webviewHostBlocked
		}
	}
	if h == "" || strings.ContainsAny(h, "[]") {
		return webviewHostBlocked
	}

	if strings.Contains(h, ":") {
		if strings.Contains(h, ".") {
			lastColon := strings.LastIndexByte(h, ':')
			if lastColon < 0 {
				return webviewHostBlocked
			}
			if _, ok := parseCanonicalIPv4Octets(h[lastColon+1:]); !ok {
				return webviewHostBlocked
			}
		}
		addr, err := netip.ParseAddr(h)
		if err != nil || !addr.Is6() || addr.Zone() != "" {
			return webviewHostBlocked
		}
		return classifyWebviewIPv6(addr.As16())
	}

	if len(h) > 253 {
		return webviewHostBlocked
	}
	if v4, ok := parseCanonicalIPv4Octets(h); ok {
		return classifyWebviewIPv4Octets(v4)
	}

	if strings.HasSuffix(h, ".") {
		h = strings.TrimSuffix(h, ".")
		if h == "" || strings.HasSuffix(h, ".") {
			return webviewHostBlocked
		}
		if _, isIP := parseCanonicalIPv4Octets(h); isIP {
			return webviewHostBlocked
		}
	}

	labels := strings.Split(h, ".")
	for _, lbl := range labels {
		if !singleLabelHostRe.MatchString(lbl) {
			return webviewHostBlocked
		}
	}

	if len(labels) == 1 {
		if digitsOnlyRe.MatchString(h) || hexOnlyRe.MatchString(h) {
			return webviewHostBlocked
		}
		return webviewHostPrivate
	}

	tld := labels[len(labels)-1]
	if digitsOnlyRe.MatchString(tld) || hexOnlyRe.MatchString(tld) || !webviewTLDRe.MatchString(tld) {
		return webviewHostBlocked
	}
	for _, sfx := range localSuffixes {
		if strings.HasSuffix(h, sfx) {
			return webviewHostPrivate
		}
	}
	return webviewHostPublic
}

func classifyWebviewURL(raw string) (webviewHostKind, bool) {
	if raw == "" || len(raw) > 16384 {
		return webviewHostBlocked, false
	}
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		if c <= 0x1f || c == 0x7f || c == '\\' {
			return webviewHostBlocked, false
		}
	}
	u, err := url.Parse(raw)
	if err != nil || u.Opaque != "" || u.User != nil {
		return webviewHostBlocked, false
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "https" && scheme != "http" {
		return webviewHostBlocked, false
	}
	if u.Host == "" || strings.Contains(u.Host, "@") || strings.HasSuffix(u.Host, ":") {
		return webviewHostBlocked, false
	}
	hostname := u.Hostname()
	if strings.Contains(hostname, ":") && !strings.HasPrefix(u.Host, "[") {
		return webviewHostBlocked, false
	}
	if port := u.Port(); port != "" {
		p, perr := strconv.Atoi(port)
		if perr != nil || p < 1 || p > 65535 {
			return webviewHostBlocked, false
		}
	}
	kind := classifyWebviewHost(hostname)
	if kind == webviewHostBlocked {
		return webviewHostBlocked, false
	}
	return kind, true
}

func validViewURL(raw string) bool {
	_, ok := classifyWebviewURL(raw)
	return ok
}

func classifyInitialViewURL(raw string) (allowPrivateTargets bool, ok bool) {
	kind, valid := classifyWebviewURL(raw)
	if !valid {
		return false, false
	}
	return kind == webviewHostPrivate, true
}

func allowedViewNavigationURL(raw string, allowPrivateTargets bool) bool {
	kind, valid := classifyWebviewURL(raw)
	if !valid {
		return false
	}
	if kind == webviewHostPrivate {
		return allowPrivateTargets
	}
	return true
}

func (a *App) WebviewCreate(id, mode, address string) (string, error) {
	if !pluginName.MatchString(id) || (mode != "embedded" && mode != "window") {
		return "", errors.New("неверный режим окна или имя плагина")
	}
	if !validViewURL(address) {
		return "", errViewURL
	}
	var nonce [24]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return "", err
	}
	key := hex.EncodeToString(nonce[:])
	pluginViews.Lock()
	if len(pluginViews.live) >= 12 {
		pluginViews.Unlock()
		return "", errors.New("открыто слишком много окон плагинов")
	}
	pluginViews.live[key] = nil
	pluginViews.Unlock()
	driver, err := a.openPluginView(key, id, mode, address)
	pluginViews.Lock()
	defer pluginViews.Unlock()
	if err != nil {
		delete(pluginViews.live, key)
		return "", err
	}
	if _, ok := pluginViews.live[key]; !ok {
		return "", errViewClosed
	}
	pluginViews.live[key] = driver
	return key, nil
}

func (a *App) WebviewCommand(key, op, address string, x, y, width, height int) error {
	switch op {
	case "navigate":
		if !validViewURL(address) {
			return errViewURL
		}
	case "bounds":
		if x < 0 || y < 0 || width < 1 || height < 1 || x+width > 65536 || y+height > 65536 || x > 65536 || y > 65536 || width > 65536 || height > 65536 {
			return errors.New("неверные размеры окна")
		}
	case "back", "forward", "reload", "hide", "show", "destroy":
	default:
		return errors.New("неизвестная команда окна")
	}
	return dispatchViewCommand(key, viewCommand{op: op, url: address, x: x, y: y, width: width, height: height})
}

// Inactive embedded views stay visible, but the host pane owns the first click.
func (a *App) WebviewSetInteractive(key string, enabled bool) error {
	op := "passive"
	if enabled {
		op = "interactive"
	}
	return dispatchViewCommand(key, viewCommand{op: op})
}

func (a *App) WebviewSetZoom(key string, factor float64) error {
	if math.IsNaN(factor) || math.IsInf(factor, 0) || factor < 0.25 || factor > 5.0 {
		return errors.New("масштаб должен быть от 0.25 до 5.0")
	}
	return dispatchViewCommand(key, viewCommand{op: "setZoom", zoom: factor})
}

func (a *App) WebviewGetZoom(key string) (float64, error) {
	var zoom float64
	if err := dispatchViewCommand(key, viewCommand{op: "getZoom", outZoom: &zoom}); err != nil {
		return 0, err
	}
	return zoom, nil
}

func (a *App) WebviewCDP(key, method, paramsJSON string) (string, error) {
	if !cdpNameRe.MatchString(method) {
		return "", errors.New("неверное имя метода CDP")
	}
	params := strings.TrimSpace(paramsJSON)
	if params == "" {
		params = "{}"
	}
	if len(params) > 1024*1024 || !json.Valid([]byte(params)) {
		return "", errors.New("неверный JSON параметров CDP")
	}
	var out string
	if err := dispatchViewCommand(key, viewCommand{op: "cdp", method: method, params: params, outJSON: &out}); err != nil {
		return "", err
	}
	return out, nil
}

func (a *App) WebviewCDPSubscribe(key, eventName string) error {
	if !cdpNameRe.MatchString(eventName) {
		return errors.New("неверное имя события CDP")
	}
	return dispatchViewCommand(key, viewCommand{op: "cdpSubscribe", method: eventName})
}

func dispatchViewCommand(key string, cmd viewCommand) error {
	pluginViews.Lock()
	driver := pluginViews.live[key]
	pluginViews.Unlock()
	if driver == nil {
		if cmd.op == "destroy" {
			return nil
		}
		return errViewClosed
	}
	return driver(cmd)
}

func closePluginViews() {
	pluginViews.Lock()
	drivers := make([]viewDriver, 0, len(pluginViews.live))
	for _, driver := range pluginViews.live {
		if driver != nil {
			drivers = append(drivers, driver)
		}
	}
	pluginViews.Unlock()
	for _, driver := range drivers {
		go driver(viewCommand{op: "destroy"})
	}
}
