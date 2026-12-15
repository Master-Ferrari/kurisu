package main

import (
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"golang.org/x/crypto/ssh"
)

type OwnerFileRequest struct {
	Op     string `json:"op"`
	Path   string `json:"path"`
	Offset int64  `json:"offset"`
}

// Local UI only. This is deliberately separate from the project SFTP handlers.
func (a *App) OwnerFile(req OwnerFileRequest) (map[string]any, error) {
	if !a.HasAuth() {
		return nil, errors.New("требуется вход")
	}
	return ownerFile(req)
}

func serveOwnerFile(ch ssh.NewChannel, claim func(string, string) bool) {
	var grant struct{ Target, Permit string }
	var req OwnerFileRequest
	if len(ch.ExtraData()) > 32768 || json.Unmarshal(ch.ExtraData(), &grant) != nil ||
		len(grant.Permit) != 64 || json.Unmarshal([]byte(grant.Target), &req) != nil ||
		!claim(grant.Target, grant.Permit) {
		_ = ch.Reject(ssh.Prohibited, "нет разрешения")
		return
	}
	stream, requests, err := ch.Accept()
	if err != nil {
		return
	}
	defer stream.Close()
	go ssh.DiscardRequests(requests)
	result, err := ownerFile(req)
	if err != nil {
		result = map[string]any{"error": err.Error()}
	}
	_ = json.NewEncoder(stream).Encode(result)
}

func ownerFile(req OwnerFileRequest) (map[string]any, error) {
	if req.Offset < 0 || (req.Op != "list" && req.Op != "read") {
		return nil, errors.New("неверный запрос")
	}
	p := filepath.FromSlash(req.Path)
	if req.Op == "list" && p == "." {
		if runtime.GOOS == "windows" {
			var drives []string
			for c := 'A'; c <= 'Z'; c++ {
				root := string(c) + ":\\"
				if st, err := os.Stat(root); err == nil && st.IsDir() {
					drives = append(drives, root)
				}
			}
			return map[string]any{"drives": drives}, nil
		}
		p = "/"
	}
	if !filepath.IsAbs(p) || strings.HasPrefix(p, "//") || strings.HasPrefix(p, `\\`) {
		return nil, errors.New("нужен абсолютный путь на диске")
	}
	p = filepath.Clean(p)
	if runtime.GOOS == "windows" {
		vol := filepath.VolumeName(p)
		rel := strings.TrimPrefix(p[len(vol):], "\\")
		if len(vol) != 2 || (rel != "" && !filepath.IsLocal(rel)) {
			return nil, errors.New("недопустимый путь")
		}
	}
	st, err := os.Stat(p)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, errors.New("файл не найден")
		}
		return nil, errors.New("нет доступа к пути")
	}
	if req.Op == "list" && !st.IsDir() || req.Op == "read" && !st.Mode().IsRegular() {
		return nil, errors.New("неверный тип файла")
	}
	f, err := os.Open(p)
	if err != nil {
		return nil, errors.New("нет доступа к файлу")
	}
	defer f.Close()
	actual, err := f.Stat()
	if err != nil || !os.SameFile(st, actual) {
		return nil, errors.New("файл изменился")
	}
	if req.Op == "list" {
		// Skip prior pages in bounded batches, without allocating the whole directory.
		for remaining := req.Offset; remaining > 0; {
			batch, err := f.ReadDir(int(min(remaining, 1000)))
			if err != nil || len(batch) == 0 {
				return nil, errors.New("содержимое папки изменилось")
			}
			remaining -= int64(len(batch))
		}
		entries, err := f.ReadDir(1001)
		if err != nil && err != io.EOF {
			return nil, errors.New("не удалось прочитать папку")
		}
		var items []map[string]any
		for _, e := range entries[:min(1000, len(entries))] {
			mode := e.Type()
			if mode&os.ModeSymlink != 0 {
				dest, err := os.Stat(filepath.Join(p, e.Name()))
				if err != nil {
					continue
				}
				mode = dest.Mode()
			}
			if mode.IsDir() || mode.IsRegular() {
				items = append(items, map[string]any{"name": e.Name(), "dir": mode.IsDir()})
			}
		}
		return map[string]any{"items": items, "truncated": len(entries) > 1000}, nil
	}
	if req.Offset > actual.Size() {
		return nil, errors.New("файл изменился")
	}
	buf := make([]byte, min(512*1024, actual.Size()-req.Offset))
	if _, err := f.ReadAt(buf, req.Offset); err != nil {
		return nil, errors.New("ошибка чтения")
	}
	return map[string]any{"size": actual.Size(), "mtime": actual.ModTime().UnixNano(), "data": buf}, nil
}
