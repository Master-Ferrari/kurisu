package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math"
	"net/url"
	"regexp"
	"strings"
	"sync"
)

type viewCommand struct {
	op, url, method, params string
	x, y, width, height     int
	zoom                    float64
	outZoom                 *float64
	outJSON                 *string
}

type viewDriver func(viewCommand) error

var errViewClosed = errors.New("окно закрыто")
var errViewURL = errors.New("нужен адрес HTTP или HTTPS")
var cdpNameRe = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9._-]{0,127}$`)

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

func validViewURL(raw string) bool {
	if len(raw) > 16384 || strings.ContainsAny(raw, "\\\x00\r\n\t") {
		return false
	}
	u, err := url.Parse(raw)
	return err == nil && (u.Scheme == "https" || u.Scheme == "http") && u.Hostname() != "" && u.User == nil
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
