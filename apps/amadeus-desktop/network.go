package main

import (
	"crypto/sha256"
	"fmt"
	"log"
	"net/url"
	"os"
	"strings"
)

var relayOrigin = coreOrigin()
var relayWSURL = "wss://" + strings.TrimPrefix(relayOrigin, "https://") + "/device/next"
var profileSuffix string

func coreOrigin() string {
	raw := strings.TrimSpace(os.Getenv("AMADEUS_PUBLIC_URL"))
	if raw == "" {
		return "https://amadeus.master-ferrari.com"
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil ||
		(u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.Fragment != "" {
		log.Fatal("AMADEUS_PUBLIC_URL must be an HTTPS origin")
	}
	host := strings.ToLower(u.Host)
	if host != "amadeus.master-ferrari.com" {
		profileSuffix = fmt.Sprintf("-%x", sha256.Sum256([]byte(host)))[:25]
	}
	return "https://" + host
}
