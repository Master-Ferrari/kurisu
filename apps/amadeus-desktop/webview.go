package main

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"net/url"
	"strings"
	"sync"
)

type viewCommand struct {
	op, url             string
	x, y, width, height int
}

type viewDriver func(viewCommand) error

var errViewClosed = errors.New("окно закрыто")
var errViewURL = errors.New("нужен адрес HTTP или HTTPS")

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
	return dispatchViewCommand(key, viewCommand{op, address, x, y, width, height})
}

// Inactive embedded views stay visible, but the host pane owns the first click.
func (a *App) WebviewSetInteractive(key string, enabled bool) error {
	op := "passive"
	if enabled {
		op = "interactive"
	}
	return dispatchViewCommand(key, viewCommand{op: op})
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
