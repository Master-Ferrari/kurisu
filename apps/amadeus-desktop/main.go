package main

import (
	"embed"
	"log"
	"os"
	"runtime"
	"strings"

	"github.com/wailsapp/wails/v2"
	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/options/assetserver"
	"github.com/wailsapp/wails/v2/pkg/options/mac"
	"github.com/wailsapp/wails/v2/pkg/options/windows"
)

//go:embed all:frontend/dist
var assets embed.FS

func main() {
	if runDesktopHost != nil && len(os.Args) == 2 && os.Args[1] == "--workspace-host" {
		_ = runDesktopHost()
		return
	}
	if maybeRunApplyUpdate(os.Args[1:]) {
		return
	}
	cleanupStaleUpdateFiles()

	// Allow immediate WebAudio MIDI playback on Windows WebView2 without requiring a prior gesture
	if runtime.GOOS == "windows" {
		cur := os.Getenv("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS")
		if !strings.Contains(cur, "autoplay-policy") {
			if cur != "" {
				cur += " "
			}
			_ = os.Setenv("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", cur+"--autoplay-policy=no-user-gesture-required")
		}
	}

	if profileSuffix != "" {
		dir, err := os.UserCacheDir()
		if err != nil {
			log.Fatal(err)
		}
		os.Setenv("WEBVIEW2_USER_DATA_FOLDER", dir+"/Amadeus"+profileSuffix)
	}
	app, err := NewApp()
	if err != nil {
		log.Fatal(err)
	}
	err = wails.Run(&options.App{
		Title:            "Amadeus",
		Width:            1280,
		Height:           840,
		MinWidth:         420,
		MinHeight:        460,
		WindowStartState: options.Maximised,
		Frameless:        true,
		CSSDragProperty:  "--wails-draggable",
		CSSDragValue:     "drag",
		BackgroundColour: &options.RGBA{R: 19, G: 14, B: 32, A: 255},
		AssetServer: &assetserver.Options{
			Assets:  assets,
			Handler: app.ProxyHandler(),
		},
		Windows: &windows.Options{
			WebviewIsTransparent: false,
			WindowIsTranslucent:  false,
			Theme:                windows.Dark,
		},
		Mac: &mac.Options{
			Appearance: mac.NSAppearanceNameDarkAqua,
		},
		OnStartup:  app.startup,
		OnDomReady: app.domReady,
		OnShutdown: app.shutdown,
		Bind: []interface{}{
			app,
		},
	})
	if err != nil {
		log.Fatal(err)
	}
}
