//go:build windows

package main

import (
	"context"
	"embed"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
	"unsafe"

	pty "github.com/aymanbagabas/go-pty"
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

const conptyBundleVersion = "1.25.261109001"

//go:embed conpty_embed
var embeddedConPTY embed.FS

type conptyDLL struct {
	dll                 *windows.LazyDLL
	createPseudoConsole *windows.LazyProc
	resizePseudoConsole *windows.LazyProc
	closePseudoConsole  *windows.LazyProc
}

var (
	conptyInitOnce sync.Once
	conptyInstance *conptyDLL
	conptyInitErr  error
	kernel32DLL    = windows.NewLazySystemDLL("kernel32.dll")
	procUpdateAttr = kernel32DLL.NewProc("UpdateProcThreadAttribute")
)

func extractEmbeddedFile(srcPath, dstPath string) error {
	data, err := embeddedConPTY.ReadFile(srcPath)
	if err != nil || len(data) == 0 {
		return os.ErrNotExist
	}
	if info, err := os.Stat(dstPath); err == nil && info.Size() == int64(len(data)) {
		return nil
	}
	tmpPath := fmt.Sprintf("%s.%d.tmp", dstPath, os.Getpid())
	if err := os.WriteFile(tmpPath, data, 0o755); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, dstPath); err != nil {
		_ = os.Remove(tmpPath)
		// Another instance may have extracted it concurrently.
		if info, statErr := os.Stat(dstPath); statErr == nil && info.Size() == int64(len(data)) {
			return nil
		}
		return err
	}
	return nil
}

func loadModernConPTY() (*conptyDLL, error) {
	conptyInitOnce.Do(func() {
		cacheBase, err := os.UserCacheDir()
		if err != nil || cacheBase == "" {
			cacheBase = os.TempDir()
		}
		dir := filepath.Join(cacheBase, "Amadeus", "conpty", conptyBundleVersion)
		if err := os.MkdirAll(dir, 0o755); err != nil {
			conptyInitErr = err
			return
		}
		dllPath := filepath.Join(dir, "conpty.dll")
		openConsolePath := filepath.Join(dir, "OpenConsole.exe")
		if err := extractEmbeddedFile("conpty_embed/conpty.dll", dllPath); err != nil {
			conptyInitErr = err
			return
		}
		if err := extractEmbeddedFile("conpty_embed/OpenConsole.exe", openConsolePath); err != nil {
			conptyInitErr = err
			return
		}
		dll := windows.NewLazyDLL(dllPath)
		if err := dll.Load(); err != nil {
			conptyInitErr = err
			return
		}
		createProc := dll.NewProc("CreatePseudoConsole")
		resizeProc := dll.NewProc("ResizePseudoConsole")
		closeProc := dll.NewProc("ClosePseudoConsole")
		if err := createProc.Find(); err != nil {
			conptyInitErr = err
			return
		}
		if err := resizeProc.Find(); err != nil {
			conptyInitErr = err
			return
		}
		if err := closeProc.Find(); err != nil {
			conptyInitErr = err
			return
		}
		conptyInstance = &conptyDLL{
			dll:                 dll,
			createPseudoConsole: createProc,
			resizePseudoConsole: resizeProc,
			closePseudoConsole:  closeProc,
		}
	})
	return conptyInstance, conptyInitErr
}

func coordToUintptr(cols, rows int) uintptr {
	if cols < 2 {
		cols = 80
	}
	if cols > 500 {
		cols = 500
	}
	if rows < 1 {
		rows = 24
	}
	if rows > 300 {
		rows = 300
	}
	return uintptr(uint32(uint16(cols)) | (uint32(uint16(rows)) << 16))
}

func normalizePathDedupKey(entry string) string {
	s := strings.TrimSpace(entry)
	if len(s) > 3 {
		s = strings.TrimRight(s, `\/`)
	}
	return strings.ToLower(s)
}

func mergeWindowsPath(sources ...string) string {
	seen := make(map[string]struct{})
	var out []string
	for _, src := range sources {
		if src == "" {
			continue
		}
		for _, part := range strings.Split(src, ";") {
			clean := strings.TrimSpace(part)
			if clean == "" {
				continue
			}
			key := normalizePathDedupKey(clean)
			if key == "" {
				continue
			}
			if _, dup := seen[key]; dup {
				continue
			}
			seen[key] = struct{}{}
			out = append(out, clean)
		}
	}
	return strings.Join(out, ";")
}

func readRegistryEnv(root registry.Key, subkey string) (map[string]string, string) {
	k, err := registry.OpenKey(root, subkey, registry.QUERY_VALUE)
	if err != nil {
		return nil, ""
	}
	defer k.Close()

	names, err := k.ReadValueNames(-1)
	if err != nil {
		return nil, ""
	}
	vals := make(map[string]string, len(names))
	var pathVal string
	for _, name := range names {
		raw, valType, err := k.GetStringValue(name)
		if err != nil {
			continue
		}
		val := raw
		if valType == registry.EXPAND_SZ || strings.Contains(raw, "%") {
			if expanded, err := registry.ExpandString(raw); err == nil {
				val = expanded
			}
		}
		if strings.EqualFold(name, "PATH") {
			pathVal = val
			continue
		}
		vals[name] = val
	}
	return vals, pathVal
}

func normalizeWindowsEnv(base []string, sysVals, userVals map[string]string, sysPath, userPath string, extra ...string) []string {
	type envKV struct {
		key string
		val string
	}
	merged := make(map[string]envKV, len(base)+len(extra))
	var procPath string
	pathKeyName := "Path"

	put := func(k, v string) {
		if k == "" {
			return
		}
		upper := strings.ToUpper(k)
		if prev, ok := merged[upper]; ok {
			merged[upper] = envKV{key: prev.key, val: v}
			return
		}
		merged[upper] = envKV{key: k, val: v}
	}

	for _, entry := range base {
		idx := strings.IndexByte(entry, '=')
		if idx <= 0 {
			continue
		}
		k, v := entry[:idx], entry[idx+1:]
		if strings.EqualFold(k, "PATH") {
			pathKeyName = k
			procPath = v
			continue
		}
		put(k, v)
	}

	for k, v := range sysVals {
		upper := strings.ToUpper(k)
		if (upper == "TEMP" || upper == "TMP") && merged[upper].key != "" {
			continue
		}
		put(k, v)
	}
	for k, v := range userVals {
		put(k, v)
	}

	if combinedPath := mergeWindowsPath(sysPath, userPath, procPath); combinedPath != "" {
		merged["PATH"] = envKV{key: pathKeyName, val: combinedPath}
	}

	for _, entry := range extra {
		idx := strings.IndexByte(entry, '=')
		if idx <= 0 {
			continue
		}
		put(entry[:idx], entry[idx+1:])
	}

	keys := make([]string, 0, len(merged))
	for upper := range merged {
		keys = append(keys, upper)
	}
	sort.Strings(keys)

	out := make([]string, 0, len(keys))
	for _, upper := range keys {
		kv := merged[upper]
		out = append(out, kv.key+"="+kv.val)
	}
	return out
}

// freshWindowsEnviron builds a sorted Unicode environment that merges current
// process variables with up-to-date Machine and User registry environments and
// deduplicates PATH (also working around Windows Explorer dropping HKCU PATH
// when Machine+User PATH exceeds 4095 characters).
func freshWindowsEnviron(extra ...string) []string {
	sysVals, sysPath := readRegistryEnv(
		registry.LOCAL_MACHINE,
		`SYSTEM\CurrentControlSet\Control\Session Manager\Environment`,
	)
	userVals, userPath := readRegistryEnv(registry.CURRENT_USER, `Environment`)
	return normalizeWindowsEnv(os.Environ(), sysVals, userVals, sysPath, userPath, extra...)
}

func createEnvBlock(env []string) *uint16 {
	if len(env) == 0 {
		return nil
	}
	var buf []uint16
	for _, entry := range env {
		u16, err := windows.UTF16FromString(entry)
		if err != nil {
			continue
		}
		buf = append(buf, u16...)
	}
	if len(buf) == 0 {
		return nil
	}
	buf = append(buf, 0)
	return &buf[0]
}

func createKillOnCloseJob(proc windows.Handle) windows.Handle {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil || job == 0 {
		return 0
	}
	var info windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	info.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	if _, err := windows.SetInformationJobObject(
		job,
		windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&info)),
		uint32(unsafe.Sizeof(info)),
	); err != nil {
		_ = windows.CloseHandle(job)
		return 0
	}
	if err := windows.AssignProcessToJobObject(job, proc); err != nil {
		_ = windows.CloseHandle(job)
		return 0
	}
	return job
}

func createKillOnCloseJobForPID(pid int) windows.Handle {
	if pid <= 0 {
		return 0
	}
	proc, err := windows.OpenProcess(windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE, false, uint32(pid))
	if err != nil || proc == 0 {
		return 0
	}
	defer windows.CloseHandle(proc)
	return createKillOnCloseJob(proc)
}

func waitProcessExited(pid int, timeout time.Duration) bool {
	if pid <= 0 {
		return true
	}
	h, err := windows.OpenProcess(windows.SYNCHRONIZE, false, uint32(pid))
	if err != nil || h == 0 {
		return true
	}
	defer windows.CloseHandle(h)
	ms := uint32(timeout.Milliseconds())
	if ms == 0 {
		ms = 1
	}
	st, err := windows.WaitForSingleObject(h, ms)
	return err == nil && st == windows.WAIT_OBJECT_0
}

type modernConPty struct {
	dll        *conptyDLL
	mu         sync.Mutex
	hPC        uintptr
	process    windows.Handle
	job        windows.Handle
	inFile     *os.File
	outFile    *os.File
	done       chan struct{}
	doneOnce   sync.Once
	conptyOnce sync.Once
	closeOnce  sync.Once
}

func (p *modernConPty) closeConPTY() {
	p.conptyOnce.Do(func() {
		p.mu.Lock()
		h := p.hPC
		p.hPC = 0
		p.mu.Unlock()
		if h != 0 {
			_, _, _ = p.dll.closePseudoConsole.Call(h)
		}
	})
}

func (p *modernConPty) Read(b []byte) (int, error) {
	return p.outFile.Read(b)
}

func (p *modernConPty) Write(b []byte) (int, error) {
	return p.inFile.Write(b)
}

func (p *modernConPty) Resize(width, height int) error {
	p.mu.Lock()
	h := p.hPC
	p.mu.Unlock()
	if h == 0 {
		return errors.New("консоль закрыта")
	}
	hr, _, _ := p.dll.resizePseudoConsole.Call(h, coordToUintptr(width, height))
	if hr != 0 {
		return fmt.Errorf("ResizePseudoConsole failed: 0x%x", hr)
	}
	return nil
}

func (p *modernConPty) Wait() error {
	<-p.done
	return nil
}

func (p *modernConPty) Close() error {
	p.closeOnce.Do(func() {
		p.mu.Lock()
		proc := p.process
		job := p.job
		p.process = 0
		p.job = 0
		p.mu.Unlock()
		if job != 0 {
			_ = windows.TerminateJobObject(job, 0)
		} else if proc != 0 {
			_ = windows.TerminateProcess(proc, 0)
		}
		p.closeConPTY()
		if p.inFile != nil {
			_ = p.inFile.Close()
		}
		if p.outFile != nil {
			_ = p.outFile.Close()
		}
		select {
		case <-p.done:
		case <-time.After(2 * time.Second):
		}
		p.doneOnce.Do(func() { close(p.done) })
		if job != 0 {
			_ = windows.CloseHandle(job)
		}
		if proc != 0 {
			_ = windows.CloseHandle(proc)
		}
	})
	return nil
}

func startModernConPty(ctx context.Context, dll *conptyDLL, dir string, cols, rows int) (consolePty, error) {
	var inR, inW, outR, outW windows.Handle
	if err := windows.CreatePipe(&inR, &inW, nil, 0); err != nil {
		return nil, err
	}
	if err := windows.CreatePipe(&outR, &outW, nil, 0); err != nil {
		_ = windows.CloseHandle(inR)
		_ = windows.CloseHandle(inW)
		return nil, err
	}

	var hPC uintptr
	hr, _, _ := dll.createPseudoConsole.Call(
		coordToUintptr(cols, rows),
		uintptr(inR),
		uintptr(outW),
		0,
		uintptr(unsafe.Pointer(&hPC)),
	)
	_ = windows.CloseHandle(inR)
	_ = windows.CloseHandle(outW)
	if hr != 0 || hPC == 0 {
		_ = windows.CloseHandle(inW)
		_ = windows.CloseHandle(outR)
		return nil, fmt.Errorf("CreatePseudoConsole failed: 0x%x", hr)
	}

	attrList, err := windows.NewProcThreadAttributeList(1)
	if err != nil {
		_, _, _ = dll.closePseudoConsole.Call(hPC)
		_ = windows.CloseHandle(inW)
		_ = windows.CloseHandle(outR)
		return nil, err
	}
	defer attrList.Delete()

	ok, _, attrErr := procUpdateAttr.Call(
		uintptr(unsafe.Pointer(attrList.List())),
		0,
		windows.PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
		hPC,
		unsafe.Sizeof(hPC),
		0,
		0,
	)
	if ok == 0 {
		_, _, _ = dll.closePseudoConsole.Call(hPC)
		_ = windows.CloseHandle(inW)
		_ = windows.CloseHandle(outR)
		return nil, attrErr
	}

	shell := consoleShell()
	appPtr, err := windows.UTF16PtrFromString(shell)
	if err != nil {
		_, _, _ = dll.closePseudoConsole.Call(hPC)
		_ = windows.CloseHandle(inW)
		_ = windows.CloseHandle(outR)
		return nil, err
	}
	cmdLinePtr, err := windows.UTF16PtrFromString(`"` + shell + `"`)
	if err != nil {
		_, _, _ = dll.closePseudoConsole.Call(hPC)
		_ = windows.CloseHandle(inW)
		_ = windows.CloseHandle(outR)
		return nil, err
	}
	var dirPtr *uint16
	if dir != "" {
		dirPtr, err = windows.UTF16PtrFromString(dir)
		if err != nil {
			_, _, _ = dll.closePseudoConsole.Call(hPC)
			_ = windows.CloseHandle(inW)
			_ = windows.CloseHandle(outR)
			return nil, err
		}
	}

	env := freshWindowsEnviron("TERM=xterm-256color", "COLORTERM=truecolor")
	envBlock := createEnvBlock(env)

	var si windows.StartupInfoEx
	si.StartupInfo.Cb = uint32(unsafe.Sizeof(si))
	si.StartupInfo.Flags = windows.STARTF_USESTDHANDLES
	si.ProcThreadAttributeList = attrList.List()

	var pi windows.ProcessInformation
	flags := uint32(windows.EXTENDED_STARTUPINFO_PRESENT | windows.CREATE_UNICODE_ENVIRONMENT | windows.CREATE_SUSPENDED)
	err = windows.CreateProcess(
		appPtr,
		cmdLinePtr,
		nil,
		nil,
		false,
		flags,
		envBlock,
		dirPtr,
		&si.StartupInfo,
		&pi,
	)
	if err != nil {
		_, _, _ = dll.closePseudoConsole.Call(hPC)
		_ = windows.CloseHandle(inW)
		_ = windows.CloseHandle(outR)
		return nil, err
	}
	job := createKillOnCloseJob(pi.Process)
	if _, rerr := windows.ResumeThread(pi.Thread); rerr != nil {
		if job != 0 {
			_ = windows.TerminateJobObject(job, 0)
			_ = windows.CloseHandle(job)
		} else {
			_ = windows.TerminateProcess(pi.Process, 0)
		}
		_ = windows.CloseHandle(pi.Process)
		_ = windows.CloseHandle(pi.Thread)
		_, _, _ = dll.closePseudoConsole.Call(hPC)
		_ = windows.CloseHandle(inW)
		_ = windows.CloseHandle(outR)
		return nil, rerr
	}
	_ = windows.CloseHandle(pi.Thread)

	p := &modernConPty{
		dll:     dll,
		hPC:     hPC,
		process: pi.Process,
		job:     job,
		inFile:  os.NewFile(uintptr(inW), "conpty-in"),
		outFile: os.NewFile(uintptr(outR), "conpty-out"),
		done:    make(chan struct{}),
	}
	go func() {
		_, _ = windows.WaitForSingleObject(pi.Process, windows.INFINITE)
		p.doneOnce.Do(func() { close(p.done) })
		p.closeConPTY()
	}()
	go func() {
		select {
		case <-ctx.Done():
			_ = p.Close()
		case <-p.done:
		}
	}()
	return p, nil
}

type fallbackWindowsPty struct {
	terminal  pty.Pty
	cmd       *pty.Cmd
	mu        sync.Mutex
	job       windows.Handle
	done      chan struct{}
	doneOnce  sync.Once
	closeOnce sync.Once
}

func (p *fallbackWindowsPty) Read(b []byte) (int, error) {
	return p.terminal.Read(b)
}

func (p *fallbackWindowsPty) Write(b []byte) (int, error) {
	return p.terminal.Write(b)
}

func (p *fallbackWindowsPty) Resize(width, height int) error {
	return p.terminal.Resize(width, height)
}

func (p *fallbackWindowsPty) Wait() error {
	err := p.cmd.Wait()
	p.doneOnce.Do(func() { close(p.done) })
	return err
}

func (p *fallbackWindowsPty) Close() error {
	p.closeOnce.Do(func() {
		p.mu.Lock()
		job := p.job
		p.job = 0
		p.mu.Unlock()
		if job != 0 {
			_ = windows.TerminateJobObject(job, 0)
			_ = windows.CloseHandle(job)
		} else if p.cmd != nil && p.cmd.Process != nil {
			_ = p.cmd.Process.Kill()
		}
		_ = p.terminal.Close()
	})
	return nil
}

func startConsolePty(ctx context.Context, dir string, cols, rows int) (consolePty, error) {
	if dll, err := loadModernConPTY(); err == nil && dll != nil {
		if p, err := startModernConPty(ctx, dll, dir, cols, rows); err == nil {
			return p, nil
		}
	}
	terminal, err := pty.New()
	if err != nil {
		return nil, errors.New("не удалось запустить терминал")
	}
	if cols >= 2 && cols <= 500 && rows >= 1 && rows <= 300 {
		_ = terminal.Resize(cols, rows)
	}
	cmd := terminal.Command(consoleShell())
	cmd.Dir = dir
	cmd.Env = freshWindowsEnviron("TERM=xterm-256color", "COLORTERM=truecolor")
	if err := cmd.Start(); err != nil {
		_ = terminal.Close()
		return nil, errors.New("не удалось запустить терминал")
	}
	var job windows.Handle
	if cmd.Process != nil {
		job = createKillOnCloseJobForPID(cmd.Process.Pid)
	}
	fp := &fallbackWindowsPty{
		terminal: terminal,
		cmd:      cmd,
		job:      job,
		done:     make(chan struct{}),
	}
	go func() {
		select {
		case <-ctx.Done():
			_ = fp.Close()
		case <-fp.done:
		}
	}()
	return fp, nil
}
