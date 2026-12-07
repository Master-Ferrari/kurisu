//go:build windows

package main

import (
	"context"
	"embed"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"unsafe"

	pty "github.com/aymanbagabas/go-pty"
	"golang.org/x/sys/windows"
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

type modernConPty struct {
	dll        *conptyDLL
	mu         sync.Mutex
	hPC        uintptr
	process    windows.Handle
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
	p.mu.Lock()
	proc := p.process
	p.mu.Unlock()
	if proc != 0 {
		_, _ = windows.WaitForSingleObject(proc, windows.INFINITE)
	}
	p.doneOnce.Do(func() { close(p.done) })
	p.closeConPTY()
	return nil
}

func (p *modernConPty) Close() error {
	p.closeOnce.Do(func() {
		p.doneOnce.Do(func() { close(p.done) })
		p.mu.Lock()
		proc := p.process
		p.process = 0
		p.mu.Unlock()
		if proc != 0 {
			_ = windows.TerminateProcess(proc, 0)
			_ = windows.CloseHandle(proc)
		}
		p.closeConPTY()
		if p.inFile != nil {
			_ = p.inFile.Close()
		}
		if p.outFile != nil {
			_ = p.outFile.Close()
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

	env := append(os.Environ(), "TERM=xterm-256color", "COLORTERM=truecolor")
	envBlock := createEnvBlock(env)

	var si windows.StartupInfoEx
	si.StartupInfo.Cb = uint32(unsafe.Sizeof(si))
	si.StartupInfo.Flags = windows.STARTF_USESTDHANDLES
	si.ProcThreadAttributeList = attrList.List()

	var pi windows.ProcessInformation
	flags := uint32(windows.EXTENDED_STARTUPINFO_PRESENT | windows.CREATE_UNICODE_ENVIRONMENT)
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
	_ = windows.CloseHandle(pi.Thread)

	p := &modernConPty{
		dll:     dll,
		hPC:     hPC,
		process: pi.Process,
		inFile:  os.NewFile(uintptr(inW), "conpty-in"),
		outFile: os.NewFile(uintptr(outR), "conpty-out"),
		done:    make(chan struct{}),
	}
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
	terminal pty.Pty
	cmd      *pty.Cmd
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
	return p.cmd.Wait()
}

func (p *fallbackWindowsPty) Close() error {
	return p.terminal.Close()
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
	cmd := terminal.CommandContext(ctx, consoleShell())
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "TERM=xterm-256color", "COLORTERM=truecolor")
	if err := cmd.Start(); err != nil {
		_ = terminal.Close()
		return nil, errors.New("не удалось запустить терминал")
	}
	return &fallbackWindowsPty{terminal: terminal, cmd: cmd}, nil
}
