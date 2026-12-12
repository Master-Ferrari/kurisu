// localhost is an Amadeus native peer. Only stdin can mutate pages.
package main

import (
	"bufio"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"os"
	"path"
	"strings"
	"sync/atomic"
	"time"
)

type asset struct {
	Path   string
	Text   *string
	Base64 *string
}

type params struct {
	Key   string
	ID    string
	HTML  *string
	Files []asset
}

type file struct {
	mime string
	data []byte
}
type bundle map[string]file

var types = map[string]string{
	".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
	".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
	".json": "application/json", ".txt": "text/plain; charset=utf-8",
	".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
	".gif": "image/gif", ".webp": "image/webp", ".avif": "image/avif", ".ico": "image/x-icon",
	".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf",
	".mp3": "audio/mpeg", ".wav": "audio/wav", ".mp4": "video/mp4", ".webm": "video/webm",
}

func validPath(s string) bool {
	if len(s) == 0 || len(s) > 240 || strings.ContainsAny(s, "\\%:?#") {
		return false
	}
	for _, r := range s {
		if r < 32 || r == 127 {
			return false
		}
	}
	for _, part := range strings.Split(s, "/") {
		if part == "" || part == "." || part == ".." {
			return false
		}
	}
	return true
}

func pack(p params) (bundle, error) {
	if p.HTML == nil || *p.HTML == "" || len(p.Files) > 128 {
		return nil, errors.New("нужен html и не более 128 ресурсов")
	}
	b := bundle{"index.html": {types[".html"], []byte(*p.HTML)}}
	for _, a := range p.Files {
		mime := types[strings.ToLower(path.Ext(a.Path))]
		_, dup := b[a.Path]
		if !validPath(a.Path) || mime == "" || dup {
			return nil, errors.New("неверный путь, повтор или неподдерживаемый формат ресурса")
		}
		if (a.Text == nil) == (a.Base64 == nil) {
			return nil, errors.New("нужно одно поле text или base64")
		}
		var data []byte
		if a.Text != nil {
			data = []byte(*a.Text)
		} else {
			var err error
			data, err = base64.StdEncoding.Strict().DecodeString(*a.Base64)
			if err != nil {
				return nil, errors.New("некорректный base64")
			}
		}
		b[a.Path] = file{mime, data}
	}
	return b, nil
}

type info struct {
	ID  string `json:"id"`
	URL string `json:"url"`
}
type page struct {
	info
	key    string
	server *http.Server
	files  atomic.Pointer[bundle]
}

func (p *page) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("Cache-Control", "no-store")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	h.Set("Cross-Origin-Opener-Policy", "same-origin")
	h.Set("Content-Security-Policy", "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self'; font-src 'self'; connect-src 'self'; worker-src 'none'")
	if r.Host != p.server.Addr || r.URL.IsAbs() || r.Header.Get("Service-Worker") != "" {
		w.WriteHeader(403)
		return
	}
	if r.Method != "GET" && r.Method != "HEAD" {
		h.Set("Allow", "GET, HEAD")
		w.WriteHeader(405)
		return
	}
	name := strings.TrimPrefix(r.URL.Path, "/")
	if name == "" {
		name = "index.html"
	}
	f, ok := (*p.files.Load())[name]
	if !ok || strings.Contains(strings.ToLower(r.URL.EscapedPath()), "%2f") {
		w.WriteHeader(404)
		return
	}
	h.Set("Content-Type", f.mime)
	w.Write(f.data)
}

func token() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b[:])
}

// IPC calls are sequential. HTTP goroutines only read immutable snapshots.
type pages map[string]*page

func (all pages) call(method string, a params) (any, error) {
	missing := errors.New("страница или ключ не найдены")
	switch method {
	case "list_pages":
		items := []info{}
		for _, p := range all {
			if p.key == a.Key {
				items = append(items, p.info)
			}
		}
		return items, nil
	case "create_page":
		if len(all) >= 16 {
			return nil, errors.New("сначала остановите одну из 16 страниц")
		}
		if a.Key == "" {
			a.Key = token()
		} else {
			found := false
			for _, p := range all {
				if p.key == a.Key {
					found = true
					break
				}
			}
			if !found {
				return nil, missing
			}
		}
		files, err := pack(a)
		if err != nil {
			return nil, err
		}
		l, err := net.Listen("tcp4", "127.0.0.1:0")
		if err != nil {
			return nil, errors.New("не удалось открыть локальный порт")
		}
		addr := l.Addr().String()
		p := &page{info: info{token(), "http://" + addr + "/"}, key: a.Key}
		p.files.Store(&files)
		p.server = &http.Server{Addr: addr, Handler: p, ReadTimeout: 5 * time.Second, WriteTimeout: 10 * time.Second, IdleTimeout: 10 * time.Second, MaxHeaderBytes: 16384}
		all[p.ID] = p
		go p.server.Serve(l)
		return struct {
			info
			Key string `json:"key"`
		}{p.info, p.key}, nil
	case "update_page", "stop_page":
		p := all[a.ID]
		if p == nil || p.key != a.Key {
			return nil, missing
		}
		if method == "stop_page" {
			delete(all, p.ID)
			p.server.Close()
			return p.info, nil
		}
		files, err := pack(a)
		if err != nil {
			return nil, err
		}
		p.files.Store(&files)
		return p.info, nil
	default:
		return nil, errors.New("неизвестный метод")
	}
}

func main() {
	all := pages{}
	defer func() {
		for _, p := range all {
			p.server.Close()
		}
	}()
	in := bufio.NewScanner(os.Stdin)
	in.Buffer(nil, 1<<20)
	out := json.NewEncoder(os.Stdout)
	for in.Scan() {
		var req struct {
			V      int
			ID     uint64
			Method string
			Params params
		}
		err := json.Unmarshal(in.Bytes(), &req)
		reply := map[string]any{"v": 1, "id": req.ID}
		if err != nil || req.V != 1 {
			reply["error"] = "некорректный запрос"
		} else if result, err := all.call(req.Method, req.Params); err != nil {
			reply["error"] = err.Error()
		} else {
			reply["result"] = result
		}
		if out.Encode(reply) != nil {
			return
		}
	}
}
