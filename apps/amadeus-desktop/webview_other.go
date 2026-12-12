//go:build !windows && (!darwin || !cgo)

package main

import "errors"

func (a *App) openPluginView(key, id, mode, address string) (viewDriver, error) {
	return nil, errors.New("на этой платформе нет поддержки WebView")
}
