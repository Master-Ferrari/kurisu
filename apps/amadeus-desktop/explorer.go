package main

import (
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"strings"
)

func isWindowsDrivePath(p string) bool {
	if len(p) < 3 {
		return false
	}
	c := p[0]
	isLetter := (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z')
	return isLetter && p[1] == ':' && (p[2] == '\\' || p[2] == '/')
}

func cleanExplorerRawTarget(rawTarget string) string {
	target := strings.TrimSpace(rawTarget)
	if target == "" {
		return ""
	}
	lower := strings.ToLower(target)
	switch {
	case strings.HasPrefix(lower, "explorer://"):
		target = target[len("explorer://"):]
		if dec, err := url.PathUnescape(target); err == nil {
			target = dec
		}
	case strings.HasPrefix(lower, "file:///"):
		target = target[len("file:///"):]
		if dec, err := url.PathUnescape(target); err == nil {
			target = dec
		}
		if !isWindowsDrivePath(target) && !strings.HasPrefix(target, "/") {
			target = "/" + target
		}
	case strings.HasPrefix(lower, "file://"):
		target = target[len("file://"):]
		if dec, err := url.PathUnescape(target); err == nil {
			target = dec
		}
	}
	target = strings.Trim(target, "\"'` ")
	// Strip leading slashes before a Windows drive letter (e.g. "/C:/Users/...")
	for strings.HasPrefix(target, "/") && isWindowsDrivePath(target[1:]) {
		target = target[1:]
	}
	target = strings.NewReplacer("\r", "", "\n", "", "\x00", "").Replace(target)
	return strings.TrimSpace(target)
}

func expandHomePrefix(target string) string {
	if target == "~" || strings.HasPrefix(target, "~/") || strings.HasPrefix(target, "~\\") {
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			if target == "~" {
				return home
			}
			return filepath.Join(home, target[2:])
		}
	}
	return target
}

func cleanExplorerRoots(roots []string) []string {
	seen := make(map[string]struct{}, len(roots))
	out := make([]string, 0, len(roots))
	for _, r := range roots {
		r = strings.TrimSpace(r)
		if r == "" {
			continue
		}
		abs, err := filepath.Abs(r)
		if err != nil {
			continue
		}
		abs = filepath.Clean(abs)
		key := normFolderKey(abs)
		if _, ok := seen[key]; ok {
			continue
		}
		seen[key] = struct{}{}
		out = append(out, abs)
	}
	return out
}

func resolveExplorerTarget(rawTarget string, roots []string) (string, error) {
	target := cleanExplorerRawTarget(rawTarget)
	if target == "" {
		return "", errors.New("пустой путь")
	}
	target = expandHomePrefix(target)
	cleanRoots := cleanExplorerRoots(roots)

	if filepath.IsAbs(target) {
		cand := filepath.Clean(target)
		if _, err := os.Stat(cand); err == nil {
			return cand, nil
		}
		// Fallback for cross-PC links: if the exact absolute path doesn't exist locally,
		// see if it contains "/<mountedFolderName>/<rel>" matching a local mounted folder.
		normSlash := strings.ReplaceAll(cand, "\\", "/")
		lowerSlash := strings.ToLower(normSlash)
		for _, absRoot := range cleanRoots {
			base := filepath.Base(absRoot)
			if base == "" || base == "." || base == string(filepath.Separator) {
				continue
			}
			needle := "/" + strings.ToLower(base) + "/"
			if idx := strings.LastIndex(lowerSlash, needle); idx >= 0 {
				rel := normSlash[idx+len(needle):]
				remapped := filepath.Clean(filepath.Join(absRoot, filepath.FromSlash(rel)))
				if _, err := os.Stat(remapped); err == nil {
					return remapped, nil
				}
			}
		}
		return cand, nil
	}

	if len(cleanRoots) == 0 {
		return "", errors.New("папка на ПК не подключена")
	}

	normRel := strings.ReplaceAll(target, "/", string(filepath.Separator))
	normRel = strings.ReplaceAll(normRel, "\\", string(filepath.Separator))
	normRel = strings.TrimLeft(normRel, string(filepath.Separator))

	var fallback string
	var matchedRootFallback string
	for _, absRoot := range cleanRoots {
		rootBase := filepath.Base(absRoot)
		stripped := normRel
		matchedPrefix := false
		if strings.EqualFold(normRel, rootBase) {
			stripped = ""
			matchedPrefix = true
		} else if len(normRel) > len(rootBase)+1 &&
			strings.EqualFold(normRel[:len(rootBase)], rootBase) &&
			normRel[len(rootBase)] == filepath.Separator {
			stripped = normRel[len(rootBase)+1:]
			matchedPrefix = true
		}

		cand := filepath.Clean(filepath.Join(absRoot, stripped))
		if fallback == "" {
			fallback = cand
		}
		if matchedPrefix && matchedRootFallback == "" {
			matchedRootFallback = cand
		}
		if _, err := os.Stat(cand); err == nil {
			return cand, nil
		}
		if matchedPrefix {
			direct := filepath.Clean(filepath.Join(absRoot, normRel))
			if _, err := os.Stat(direct); err == nil {
				return direct, nil
			}
		}
	}

	if matchedRootFallback != "" {
		return matchedRootFallback, nil
	}
	return fallback, nil
}
