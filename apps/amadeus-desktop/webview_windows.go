package main

import (
	"errors"
	"math"
	"os"
	"runtime"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"

	"github.com/wailsapp/go-webview2/pkg/combridge"
	"github.com/wailsapp/go-webview2/webviewloader"
	wails "github.com/wailsapp/wails/v2/pkg/runtime"
	"golang.org/x/sys/windows"
)

const (
	viewMessage         = 0x8000 + 71
	viewHostSyncMessage = 0x8000 + 72
)

var (
	viewClassName = syscall.StringToUTF16Ptr("AmadeusPluginView")
	viewHosts     sync.Map
	viewRegister  = sync.OnceValue(func() error {
		type windowClass struct {
			size, style                              uint32
			proc                                     uintptr
			classExtra, windowExtra                  int32
			instance, icon, cursor, background, menu uintptr
			name                                     *uint16
			smallIcon                                uintptr
		}
		class := windowClass{proc: syscall.NewCallback(viewWndProc), name: viewClassName, instance: viewInstance}
		class.size = uint32(unsafe.Sizeof(class))
		r, _, err := user32DLL.NewProc("RegisterClassExW").Call(uintptr(unsafe.Pointer(&class)))
		if r == 0 {
			return err
		}
		return nil
	})
	viewInstance, _, _  = syscall.NewLazyDLL("kernel32.dll").NewProc("GetModuleHandleW").Call(0)
	ole32DLL            = syscall.NewLazyDLL("ole32.dll")
	procOleInitialize   = ole32DLL.NewProc("OleInitialize")
	procOleUninitialize = ole32DLL.NewProc("OleUninitialize")
	viewPost            = user32DLL.NewProc("PostMessageW")
	viewDefault         = user32DLL.NewProc("DefWindowProcW")
	viewClient          = user32DLL.NewProc("GetClientRect")
	viewShow            = user32DLL.NewProc("ShowWindow")
	viewEnable          = user32DLL.NewProc("EnableWindow")
)

type cdpResult struct {
	json string
	err  error
}

type viewRequest struct {
	cmd     viewCommand
	result  chan error
	cdpDone chan cdpResult
}
type winView struct {
	key                string
	folder             string
	hosted             bool
	cleaned            bool
	closing            bool
	hwnd, parent       uintptr
	invoker            winUIInvoker
	address            string
	navGuard           webviewNavigationGuard
	commands           chan viewRequest
	ready              chan error
	readyOnce          sync.Once
	done, cancel       chan struct{}
	doneOnce           sync.Once
	controller, core   *viewCOM
	onFailure          func(int32)
	onCDPEvent         func(string, string)
	cdpSubs            map[string]*cdpEventSub
	logicalVisible     bool
	hostMinimized      bool
	controllerVisible  bool
	controllerVisKnown bool
	parentHidden       atomic.Bool
}

func viewWndProc(hwnd, msg, wp, lp uintptr) uintptr {
	if value, ok := viewHosts.Load(hwnd); ok {
		v := value.(*winView)
		switch msg {
		case 0x10, 2: // WM_CLOSE, WM_DESTROY
			v.closing = true
			if v.hosted {
				v.cleanupHosted(msg == 2)
			}
			return 0
		case 5: // WM_SIZE
			if v.parent == 0 {
				if wp == sizeMinimized {
					_ = v.setHostMinimized(true)
					return 0
				}
				if wp == sizeRestored || wp == sizeMaximized {
					_ = v.setHostMinimized(false)
				}
			}
			v.resize()
			return 0
		case wmActivate:
			if v.parent == 0 && wp&0xffff != waInactive && v.hostMinimized {
				iconic, _, _ := procIsIconic.Call(hwnd)
				if iconic == 0 {
					_ = v.setHostMinimized(false)
				}
			}
		case viewHostSyncMessage:
			if v.parent != 0 {
				_ = v.setHostMinimized(v.parentHidden.Load())
			}
			return 0
		case viewMessage:
			select {
			case req := <-v.commands:
				req.result <- v.run(req.cmd, req.cdpDone)
			default:
			}
			return 0
		}
	}
	r, _, _ := viewDefault.Call(hwnd, msg, wp, lp)
	return r
}

func (a *App) openPluginView(key, id, mode, address string) (viewDriver, error) {
	v := &winView{
		key:      key,
		address:  address,
		ready:    make(chan error, 1),
		done:     make(chan struct{}),
		cancel:   make(chan struct{}),
		commands: make(chan viewRequest, 32),
	}
	if a.ctx != nil {
		v.onFailure = func(status int32) {
			wails.EventsEmit(a.ctx, "amadeus:webview-error", id, status)
		}
		v.onCDPEvent = func(eventName, paramsJSON string) {
			wails.EventsEmit(a.ctx, "amadeus:webview-cdp", key, eventName, paramsJSON)
		}
	}
	// Cache the Wails HWND before another top-level window can be discovered.
	a.winCtrl.mu.Lock()
	main := a.winCtrl.findHWND()
	a.winCtrl.mu.Unlock()
	mainHidden := a.winCtrl.isMinimizedHidden()
	var invoker winUIInvoker
	if mode == "embedded" {
		v.parent = main
		if v.parent == 0 {
			return nil, errors.New("главное окно не найдено")
		}
		v.parentHidden.Store(mainHidden)
		// Host embedded WS_CHILD WebViews on the Wails main UI thread so the
		// child HWND and its parent share a single message pump and input queue.
		// Cross-thread WS_CHILD windows implicitly attach thread input queues
		// and trigger fatal COM focus errors when modal file pickers close.
		invoker = a.winCtrl.uiInvoker()
		if invoker == nil && a.ctx != nil {
			_, invoker, _ = extractWailsWindowsHost(a.ctx)
		}
	}
	if invoker != nil {
		if err := viewRegister(); err != nil {
			return nil, err
		}
		folder, err := os.MkdirTemp("", "Amadeus-WebView-")
		if err != nil {
			return nil, err
		}
		v.hosted = true
		v.invoker = invoker
		v.folder = folder
		invoker.Invoke(func() {
			v.startHosted(id)
		})
	} else {
		go v.loop(key, id)
	}
	select {
	case err := <-v.ready:
		if err != nil {
			return nil, err
		}
		return v.send, nil
	case <-v.done:
		return nil, errViewClosed
	case <-time.After(30 * time.Second):
		close(v.cancel)
		if v.hosted && v.invoker != nil {
			v.invoker.Invoke(func() {
				v.closing = true
				v.cleanupHosted(false)
			})
		}
		return nil, errors.New("не удалось запустить WebView2 за 30 секунд")
	}
}

func (v *winView) send(cmd viewCommand) error {
	var cdpDone chan cdpResult
	if cmd.op == "cdp" {
		cdpDone = make(chan cdpResult, 1)
	}
	req := viewRequest{cmd: cmd, result: make(chan error, 1), cdpDone: cdpDone}
	select {
	case v.commands <- req:
	case <-v.done:
		if cmd.op == "destroy" {
			return nil
		}
		return errViewClosed
	case <-time.After(5 * time.Second):
		return errors.New("окно занято")
	}
	if r, _, err := viewPost.Call(v.hwnd, viewMessage, 0, 0); r == 0 {
		select {
		case <-v.done:
			if cmd.op == "destroy" {
				return nil
			}
			return errViewClosed
		default:
		}
		return err
	}
	select {
	case err := <-req.result:
		if cmd.op == "destroy" {
			select {
			case <-v.done:
			case <-time.After(2 * time.Second):
			}
		}
		if err != nil || cdpDone == nil {
			return err
		}
	case <-v.done:
		if cmd.op == "destroy" {
			return nil
		}
		return errViewClosed
	case <-time.After(10 * time.Second):
		return errors.New("окно не отвечает")
	}
	select {
	case res := <-cdpDone:
		if res.err != nil {
			return res.err
		}
		if cmd.outJSON != nil {
			*cmd.outJSON = res.json
		}
		return nil
	case <-v.done:
		return errViewClosed
	case <-time.After(30 * time.Second):
		return errors.New("таймаут команды CDP")
	}
}

func removeWebViewTempFolder(folder string) {
	if folder == "" {
		return
	}
	// Release all COM objects before attempting to delete the temporary
	// profile. WebView2's browser process can hold files briefly after Close.
	for i := 0; i < 20; i++ {
		if os.RemoveAll(folder) == nil {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
}

func (v *winView) closeDone() {
	v.doneOnce.Do(func() {
		close(v.done)
	})
}

func (v *winView) releaseCOM() {
	for _, sub := range v.cdpSubs {
		if sub.receiver != nil {
			_ = sub.receiver.call(4, uintptr(sub.token))
			_ = sub.receiver.call(2)
		}
	}
	v.cdpSubs = nil
	if v.controller != nil {
		v.controller.call(24) // Close
		if v.core != nil {
			v.core.call(2)
			v.core = nil
		}
		v.controller.call(2)
		v.controller = nil
	}
}

// startHosted initializes an embedded WS_CHILD WebView2 on the parent window's
// own STA UI thread (Wails main message loop).
func (v *winView) startHosted(id string) {
	if v.closing {
		v.cleanupHosted(false)
		return
	}
	select {
	case <-v.cancel:
		v.cleanupHosted(false)
		return
	default:
	}
	style, x, y, w, h := uintptr(0x46000000), uintptr(0), uintptr(0), uintptr(1), uintptr(1)
	title := syscall.StringToUTF16Ptr("Amadeus · " + id)
	hwnd, _, err := user32DLL.NewProc("CreateWindowExW").Call(0, uintptr(unsafe.Pointer(viewClassName)), uintptr(unsafe.Pointer(title)), style, x, y, w, h, v.parent, 0, viewInstance, 0)
	if hwnd == 0 {
		v.finish(err)
		return
	}
	v.hwnd = hwnd
	viewHosts.Store(hwnd, v)
	if err := webviewloader.CreateCoreWebView2EnvironmentWithOptions(v, webviewloader.WithUserDataFolder(v.folder)); err != nil {
		v.finish(err)
	}
}

func (v *winView) cleanupHosted(fromDestroy bool) {
	if v.cleaned {
		return
	}
	v.cleaned = true
	v.closing = true
	if v.key != "" {
		forgetView(v.key)
	}
	if v.hwnd != 0 {
		viewHosts.Delete(v.hwnd)
	}
	v.releaseCOM()
	if v.hwnd != 0 && !fromDestroy {
		user32DLL.NewProc("DestroyWindow").Call(v.hwnd)
	}
	v.closeDone()
	if v.folder != "" {
		folder := v.folder
		v.folder = ""
		go removeWebViewTempFolder(folder)
	}
}

// WebView2 controllers and callbacks stay on the same STA and message pump.
func (v *winView) loop(key, id string) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	defer v.closeDone()
	defer forgetView(key)
	fail := func(err error) { v.finish(err) }
	if hr, _, _ := procOleInitialize.Call(0); int32(hr) >= 0 {
		defer procOleUninitialize.Call()
	} else if err := windows.CoInitializeEx(0, 2); err != nil {
		fail(err)
		return
	} else {
		defer windows.CoUninitialize()
	}
	if err := viewRegister(); err != nil {
		fail(err)
		return
	}
	folder, err := os.MkdirTemp("", "Amadeus-WebView-")
	if err != nil {
		fail(err)
		return
	}
	defer removeWebViewTempFolder(folder)
	style, x, y, w, h := uintptr(0x02cf0000), uintptr(0x80000000), uintptr(0), uintptr(1024), uintptr(720)
	if v.parent != 0 {
		style, x, w, h = 0x46000000, 0, 1, 1
	}
	title := syscall.StringToUTF16Ptr("Amadeus · " + id)
	hwnd, _, err := user32DLL.NewProc("CreateWindowExW").Call(0, uintptr(unsafe.Pointer(viewClassName)), uintptr(unsafe.Pointer(title)), style, x, y, w, h, v.parent, 0, viewInstance, 0)
	if hwnd == 0 {
		fail(err)
		return
	}
	v.hwnd = hwnd
	viewHosts.Store(hwnd, v)
	go func() {
		select {
		case <-v.cancel:
			viewPost.Call(hwnd, 0x0010, 0, 0) // WM_CLOSE
		case <-v.done:
		}
	}()
	defer func() {
		forgetView(key)
		viewHosts.Delete(hwnd)
		v.releaseCOM()
		user32DLL.NewProc("DestroyWindow").Call(hwnd)
		runtime.KeepAlive(v)
	}()
	if err := webviewloader.CreateCoreWebView2EnvironmentWithOptions(v, webviewloader.WithUserDataFolder(folder)); err != nil {
		fail(err)
		return
	}
	get := user32DLL.NewProc("GetMessageW")
	translate := user32DLL.NewProc("TranslateMessage")
	dispatch := user32DLL.NewProc("DispatchMessageW")
	var msg [8]uintptr
	for !v.closing {
		r, _, _ := get.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0)
		if int32(r) <= 0 {
			return
		}
		translate.Call(uintptr(unsafe.Pointer(&msg)))
		dispatch.Call(uintptr(unsafe.Pointer(&msg)))
	}
}

func (v *winView) resize() error {
	if v.controller == nil {
		return nil
	}
	var r winRect
	viewClient.Call(v.hwnd, uintptr(unsafe.Pointer(&r)))
	return v.controller.call(6, uintptr(unsafe.Pointer(&r))) // put_Bounds, RECT by value on Win64
}

func (v *winView) run(cmd viewCommand, cdpDone chan cdpResult) error {
	if cmd.op == "destroy" {
		v.closing = true
		if v.hosted {
			v.cleanupHosted(false)
		}
		return nil
	}
	if v.core == nil {
		return errViewClosed
	}
	switch cmd.op {
	case "navigate":
		if err := v.navGuard.setInitialURL(cmd.url); err != nil {
			return err
		}
		return v.navigate(cmd.url)
	case "reload":
		return v.core.call(31)
	case "back":
		return v.core.call(40)
	case "forward":
		return v.core.call(41)
	case "bounds":
		if v.parent == 0 {
			return errors.New("размер задаётся для встроенной области")
		}
		scale := (&winWindowCtrl{}).dpiScale(v.parent)
		px := func(n int) uintptr { return uintptr(float64(n)*scale + 0.5) }
		r, _, err := procSetWindowPos.Call(v.hwnd, 0, px(cmd.x), px(cmd.y), px(cmd.width), px(cmd.height), swpNoActivate)
		if r == 0 {
			return err
		}
		return v.resize()
	case "passive", "interactive":
		if v.parent == 0 {
			return errors.New("управление вводом доступно только для встроенной области")
		}
		// Disabled child windows are skipped during hit testing. This lets the
		// underlying FrameMono activation button receive the entire click.
		var enabled uintptr
		if cmd.op == "interactive" {
			enabled = 1
		}
		viewEnable.Call(v.hwnd, enabled) // Returns the previous state, not success.
		return nil
	case "hide":
		return v.setVisible(false)
	case "show":
		return v.setVisible(true)
	case "setZoom":
		return v.controller.call(8, uintptr(math.Float64bits(cmd.zoom)))
	case "getZoom":
		var bits uint64
		if err := v.controller.call(7, uintptr(unsafe.Pointer(&bits))); err != nil {
			return err
		}
		if cmd.outZoom != nil {
			*cmd.outZoom = math.Float64frombits(bits)
		}
		return nil
	case "cdp":
		methodPtr, err := windows.UTF16PtrFromString(cmd.method)
		if err != nil {
			return err
		}
		paramsPtr, err := windows.UTF16PtrFromString(cmd.params)
		if err != nil {
			return err
		}
		pending := &cdpPending{done: cdpDone}
		handler := combridge.New[viewCDPCompleted](pending)
		defer handler.Close()
		return v.core.call(36, uintptr(unsafe.Pointer(methodPtr)), uintptr(unsafe.Pointer(paramsPtr)), uintptr(handler.Ref()))
	case "cdpSubscribe":
		if v.cdpSubs == nil {
			v.cdpSubs = make(map[string]*cdpEventSub)
		}
		if _, exists := v.cdpSubs[cmd.method]; exists {
			return nil
		}
		eventPtr, err := windows.UTF16PtrFromString(cmd.method)
		if err != nil {
			return err
		}
		var receiver *viewCOM
		if err := v.core.call(42, uintptr(unsafe.Pointer(eventPtr)), uintptr(unsafe.Pointer(&receiver))); err != nil {
			return err
		}
		if receiver == nil {
			return errors.New("не удалось получить приёмник событий CDP")
		}
		sub := &cdpEventSub{view: v, eventName: cmd.method, receiver: receiver}
		handler := combridge.New[viewCDPEvent](sub)
		defer handler.Close()
		if err := receiver.call(3, uintptr(handler.Ref()), uintptr(unsafe.Pointer(&sub.token))); err != nil {
			_ = receiver.call(2)
			return err
		}
		v.cdpSubs[cmd.method] = sub
		return nil
	}
	return nil
}

func (v *winView) syncControllerVisibility(resizeOnShow bool) error {
	if v.controller == nil {
		return nil
	}
	want := v.logicalVisible && !v.hostMinimized
	if v.controllerVisKnown && want == v.controllerVisible {
		return nil
	}
	var flag uintptr
	if want {
		flag = 1
	}
	if err := v.controller.call(4, flag); err != nil { // put_IsVisible
		return err
	}
	v.controllerVisible = want
	v.controllerVisKnown = true
	if want && resizeOnShow {
		_ = v.resize()
	}
	return nil
}

func (v *winView) setHostMinimized(minimized bool) error {
	if v.hostMinimized == minimized {
		return nil
	}
	v.hostMinimized = minimized
	return v.syncControllerVisibility(!minimized)
}

// WebView2 has a visibility flag independent of its host HWND. Both hosts
// start hidden, so showing the HWND alone can leave the renderer suspended.
func (v *winView) setVisible(visible bool) error {
	v.logicalVisible = visible
	if !visible {
		viewShow.Call(v.hwnd, 0) // SW_HIDE
		return v.syncControllerVisibility(false)
	}
	show := uintptr(8) // SW_SHOWNA for an embedded pane
	if v.parent == 0 {
		show = 5 // SW_SHOW
	}
	viewShow.Call(v.hwnd, show)
	if err := v.syncControllerVisibility(false); err != nil {
		viewShow.Call(v.hwnd, 0)
		v.logicalVisible = false
		return err
	}
	return nil
}

func setEmbeddedViewsHostHidden(parentHwnd uintptr, hidden bool) {
	if parentHwnd == 0 {
		return
	}
	viewHosts.Range(func(hwnd, value any) bool {
		v := value.(*winView)
		if v.parent == parentHwnd {
			v.parentHidden.Store(hidden)
			viewPost.Call(hwnd.(uintptr), viewHostSyncMessage, 0, 0)
		}
		return true
	})
}

// Only the stable base interfaces of WebView2.h are needed. The generated
// pkg/webview2 handlers in v1.0.19 panic during Windows package initialization.
// Use the loader's COM bridge for reference-counted event handlers instead.
type viewCOM struct{ table *[64]uintptr }

//go:uintptrescapes
func (obj *viewCOM) call(slot int, args ...uintptr) error {
	hr, _, _ := syscall.SyscallN(obj.table[slot], append([]uintptr{uintptr(unsafe.Pointer(obj))}, args...)...)
	if int32(hr) < 0 {
		return syscall.Errno(hr)
	}
	return nil
}

type viewCreated interface{ created(uintptr, *viewCOM) }
type viewStarting interface{ starting(*viewCOM) }
type viewCompleted interface{ completed(*viewCOM) }
type viewPopup interface{ popup(*viewCOM) }
type viewPermission interface{ permission(*viewCOM) }
type viewCDPCompleted interface{ cdpCompleted(uintptr, *uint16) }
type viewCDPEvent interface{ cdpEvent(*viewCOM) }

func init() {
	combridge.RegisterVTable[combridge.IUnknown, viewCreated]("{6c4819f3-c9b7-4260-8127-c9f5bde7f68c}", func(this, code uintptr, c *viewCOM) uintptr {
		combridge.Resolve[viewCreated](this).created(code, c)
		return 0
	})
	combridge.RegisterVTable[combridge.IUnknown, viewStarting]("{9adbe429-f36d-432b-9ddc-f8881fbd76e3}", func(this, _ uintptr, args *viewCOM) uintptr {
		combridge.Resolve[viewStarting](this).starting(args)
		return 0
	})
	combridge.RegisterVTable[combridge.IUnknown, viewCompleted]("{d33a35bf-1c49-4f98-93ab-006e0533fe1c}", func(this, _ uintptr, args *viewCOM) uintptr {
		combridge.Resolve[viewCompleted](this).completed(args)
		return 0
	})
	combridge.RegisterVTable[combridge.IUnknown, viewPopup]("{d4c185fe-c81c-4989-97af-2d3fa7ab5651}", func(this, _ uintptr, args *viewCOM) uintptr {
		combridge.Resolve[viewPopup](this).popup(args)
		return 0
	})
	combridge.RegisterVTable[combridge.IUnknown, viewPermission]("{15e1c6a3-c72a-4df3-91d7-d097fbec6bfd}", func(this, _ uintptr, args *viewCOM) uintptr {
		combridge.Resolve[viewPermission](this).permission(args)
		return 0
	})
	combridge.RegisterVTable[combridge.IUnknown, viewCDPCompleted]("{5c4889f0-5ef6-4c5a-952c-d8f1b92d0574}", func(this, code uintptr, jsonPtr *uint16) uintptr {
		combridge.Resolve[viewCDPCompleted](this).cdpCompleted(code, jsonPtr)
		return 0
	})
	combridge.RegisterVTable[combridge.IUnknown, viewCDPEvent]("{e2fda4be-5456-406c-a261-3d452138362c}", func(this, _ uintptr, args *viewCOM) uintptr {
		combridge.Resolve[viewCDPEvent](this).cdpEvent(args)
		return 0
	})
}

func (v *winView) EnvironmentCompleted(code webviewloader.HRESULT, env *webviewloader.ICoreWebView2Environment) webviewloader.HRESULT {
	if v.closing {
		return 0
	}
	if code < 0 || env == nil {
		v.finish(errors.New("не удалось создать среду WebView2"))
		return 0
	}
	handler := combridge.New[viewCreated](v)
	defer handler.Close()
	e := (*viewCOM)(unsafe.Pointer(env))
	if err := e.call(3, v.hwnd, uintptr(handler.Ref())); err != nil {
		v.finish(err)
	}
	return 0
}

func (v *winView) finish(err error) {
	if err != nil {
		v.closing = true
	}
	v.readyOnce.Do(func() {
		v.ready <- err
	})
	if err != nil && v.hosted {
		v.cleanupHosted(false)
	}
}

func (v *winView) created(code uintptr, c *viewCOM) {
	if v.closing {
		if c != nil {
			_ = c.call(24) // Close
		}
		return
	}
	if int32(code) < 0 || c == nil {
		v.finish(errors.New("не удалось создать WebView2"))
		return
	}
	c.call(1) // AddRef
	v.controller = c
	v.finish(v.configure())
}

func subscribeView[T any](core *viewCOM, slot int, receiver T) error {
	handler := combridge.New[T](receiver)
	defer handler.Close()
	var token int64
	return core.call(slot, uintptr(handler.Ref()), uintptr(unsafe.Pointer(&token)))
}

func (v *winView) configure() error {
	if err := v.controller.call(25, uintptr(unsafe.Pointer(&v.core))); err != nil {
		return err
	}
	var settings *viewCOM
	if err := v.core.call(3, uintptr(unsafe.Pointer(&settings))); err != nil {
		return err
	}
	defer settings.call(2)
	if err := settings.call(6, 0); err != nil {
		return err
	} // IsWebMessageEnabled
	if err := settings.call(16, 0); err != nil {
		return err
	} // AreHostObjectsAllowed
	if err := subscribeView[viewStarting](v.core, 7, v); err != nil {
		return err
	}
	if err := subscribeView[viewStarting](v.core, 17, v); err != nil {
		return err
	}
	if err := subscribeView[viewCompleted](v.core, 15, v); err != nil {
		return err
	}
	if err := subscribeView[viewPopup](v.core, 44, v); err != nil {
		return err
	}
	if err := subscribeView[viewPermission](v.core, 23, v); err != nil {
		return err
	}
	if err := v.resize(); err != nil {
		return err
	}
	if err := v.navGuard.setInitialURL(v.address); err != nil {
		return err
	}
	if err := v.navigate(v.address); err != nil {
		return err
	}
	if v.parent != 0 {
		v.hostMinimized = v.parentHidden.Load()
	}
	return v.setVisible(v.parent == 0)
}

func (v *winView) navigate(address string) error {
	ptr, err := windows.UTF16PtrFromString(address)
	if err != nil {
		return err
	}
	return v.core.call(5, uintptr(unsafe.Pointer(ptr)))
}

func (v *winView) starting(args *viewCOM) {
	var uri *uint16
	err := args.call(3, uintptr(unsafe.Pointer(&uri)))
	if uri != nil {
		defer windows.CoTaskMemFree(unsafe.Pointer(uri))
	}
	if err != nil || uri == nil || !v.navGuard.canNavigate(windows.UTF16PtrToString(uri)) {
		args.call(8, 1) // Cancel
	}
}

// Navigate returns before the network request finishes. Report errors without
// disclosing the page URL, view handle or document to the host UI.
func (v *winView) completed(args *viewCOM) {
	if v.closing || v.onFailure == nil {
		return
	}
	var success, status int32
	if args.call(3, uintptr(unsafe.Pointer(&success))) == nil && success != 0 {
		return
	}
	args.call(4, uintptr(unsafe.Pointer(&status)))
	if status != 14 { // OPERATION_CANCELED includes superseded navigations.
		v.onFailure(status)
	}
}

func (v *winView) popup(args *viewCOM)      { args.call(6, 1) } // Handled
func (v *winView) permission(args *viewCOM) { args.call(7, 2) } // Deny

type cdpPending struct {
	done chan cdpResult
}

func (p *cdpPending) cdpCompleted(code uintptr, jsonPtr *uint16) {
	if int32(code) < 0 {
		select {
		case p.done <- cdpResult{err: syscall.Errno(code)}:
		default:
		}
		return
	}
	var out string
	if jsonPtr != nil {
		out = windows.UTF16PtrToString(jsonPtr)
	}
	select {
	case p.done <- cdpResult{json: out}:
	default:
	}
}

type cdpEventSub struct {
	view      *winView
	eventName string
	receiver  *viewCOM
	token     int64
}

func (s *cdpEventSub) cdpEvent(args *viewCOM) {
	if s.view.closing || s.view.onCDPEvent == nil || args == nil {
		return
	}
	var ptr *uint16
	if err := args.call(3, uintptr(unsafe.Pointer(&ptr))); err != nil {
		return
	}
	if ptr != nil {
		defer windows.CoTaskMemFree(unsafe.Pointer(ptr))
	}
	payload := "{}"
	if ptr != nil {
		payload = windows.UTF16PtrToString(ptr)
	}
	if len(payload) > 1024*1024 {
		return
	}
	s.view.onCDPEvent(s.eventName, payload)
}