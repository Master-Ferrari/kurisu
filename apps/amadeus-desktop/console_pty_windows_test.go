//go:build windows

package main

import (
	"strings"
	"testing"
)

func TestMergeWindowsPathDeduplicatesAndKeepsUserEntries(t *testing.T) {
	sysPath := `C:\Windows\System32;C:\Windows\;C:\Program Files\nodejs\`
	userPath := `c:\windows\system32\;C:\Users\demo\AppData\Roaming\npm;C:\Users\demo\tools\cli-npm-run`
	procPath := `C:\Windows\System32;C:\Extra\Bin`

	got := mergeWindowsPath(sysPath, userPath, procPath)
	want := `C:\Windows\System32;C:\Windows\;C:\Program Files\nodejs\;C:\Users\demo\AppData\Roaming\npm;C:\Users\demo\tools\cli-npm-run;C:\Extra\Bin`
	if got != want {
		t.Fatalf("mergeWindowsPath mismatch:\ngot:  %q\nwant: %q", got, want)
	}
}

func TestNormalizeWindowsEnvMergesAndSorts(t *testing.T) {
	base := []string{
		`Path=C:\Windows\System32`,
		`TEMP=C:\Users\demo\AppData\Local\Temp`,
		`TERM=dumb`,
		`USERPROFILE=C:\Users\demo`,
	}
	sysVals := map[string]string{
		"TEMP":   `C:\Windows\TEMP`,
		"SYS_OK": "1",
	}
	userVals := map[string]string{
		"USER_OK": "2",
	}
	got := normalizeWindowsEnv(
		base,
		sysVals,
		userVals,
		`C:\Windows\System32`,
		`C:\Users\demo\AppData\Roaming\npm`,
		"TERM=xterm-256color",
		"COLORTERM=truecolor",
	)

	byKey := map[string]string{}
	var prevUpper string
	for _, entry := range got {
		k, v, ok := strings.Cut(entry, "=")
		if !ok {
			t.Fatalf("malformed env entry %q", entry)
		}
		upper := strings.ToUpper(k)
		if prevUpper != "" && upper <= prevUpper {
			t.Fatalf("env not strictly sorted: %q after %q", upper, prevUpper)
		}
		prevUpper = upper
		byKey[upper] = v
	}

	if byKey["TEMP"] != `C:\Users\demo\AppData\Local\Temp` {
		t.Fatalf("expected user TEMP preserved, got %q", byKey["TEMP"])
	}
	if byKey["TERM"] != "xterm-256color" || byKey["COLORTERM"] != "truecolor" {
		t.Fatalf("unexpected TERM/COLORTERM: %q / %q", byKey["TERM"], byKey["COLORTERM"])
	}
	if byKey["SYS_OK"] != "1" || byKey["USER_OK"] != "2" {
		t.Fatalf("missing registry vars: %+v", byKey)
	}
	if !strings.Contains(byKey["PATH"], `C:\Users\demo\AppData\Roaming\npm`) {
		t.Fatalf("missing user PATH entry in %q", byKey["PATH"])
	}
}
