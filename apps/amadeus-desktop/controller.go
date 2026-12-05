package main

import (
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/zalando/go-keyring"
)

const controllerCookie = "amadeus_controller"
const controllerStore = "Amadeus Console"

func (a *App) rememberController(owner string, cookies []*http.Cookie) {
	for _, c := range cookies {
		if c.Name == controllerCookie && owner != "" && strings.HasPrefix(c.Value, owner+".") {
			_ = keyring.Set(controllerStore, owner, c.Value)
		}
	}
}

func (a *App) forgetController() {
	if owner := ownerFromInvite(a.cfg.Invite); owner != "" {
		_ = keyring.Delete(controllerStore, owner)
	}
}

// The Go cookie jar lives only for this process. Restore the controller
// credential for console requests, independently of ordinary invite login.
func (a *App) restoreController(u *url.URL) {
	owner := ownerFromInvite(a.cfg.Invite)
	if owner == "" {
		return
	}
	for _, c := range a.httpClient.Jar.Cookies(u) {
		if c.Name == controllerCookie && strings.HasPrefix(c.Value, owner+".") {
			return
		}
	}
	value, err := keyring.Get(controllerStore, owner)
	if err != nil {
		return
	}
	fields := strings.Split(value, ".")
	if len(fields) != 4 || fields[0] != owner {
		return
	}
	exp, err := strconv.ParseInt(fields[1], 10, 64)
	if err != nil || exp <= time.Now().Unix() {
		return
	}
	a.httpClient.Jar.SetCookies(u, []*http.Cookie{{Name: controllerCookie, Value: value, Path: "/app/api/console", Secure: true, HttpOnly: true, Expires: time.Unix(exp, 0)}})
}
