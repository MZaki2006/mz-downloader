//go:build windows

package main

import (
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"runtime"
	"syscall"
	"time"
	"unsafe"
)

var (
	kernel32 = syscall.NewLazyDLL("kernel32.dll")
	user32   = syscall.NewLazyDLL("user32.dll")
	shell32  = syscall.NewLazyDLL("shell32.dll")
	advapi32 = syscall.NewLazyDLL("advapi32.dll")

	procCreateMutexW      = kernel32.NewProc("CreateMutexW")
	procGetModuleHandleW  = kernel32.NewProc("GetModuleHandleW")
	procRegisterClassExW  = user32.NewProc("RegisterClassExW")
	procCreateWindowExW   = user32.NewProc("CreateWindowExW")
	procDefWindowProcW    = user32.NewProc("DefWindowProcW")
	procGetMessageW       = user32.NewProc("GetMessageW")
	procTranslateMessage  = user32.NewProc("TranslateMessage")
	procDispatchMessageW  = user32.NewProc("DispatchMessageW")
	procPostQuitMessage   = user32.NewProc("PostQuitMessage")
	procPostMessageW      = user32.NewProc("PostMessageW")
	procLoadImageW        = user32.NewProc("LoadImageW")
	procLoadIconW         = user32.NewProc("LoadIconW")
	procCreatePopupMenu   = user32.NewProc("CreatePopupMenu")
	procAppendMenuW       = user32.NewProc("AppendMenuW")
	procDestroyMenu       = user32.NewProc("DestroyMenu")
	procTrackPopupMenu    = user32.NewProc("TrackPopupMenu")
	procGetCursorPos      = user32.NewProc("GetCursorPos")
	procSetForegroundWin  = user32.NewProc("SetForegroundWindow")
	procShellNotifyIconW  = shell32.NewProc("Shell_NotifyIconW")
	procRegCreateKeyExW   = advapi32.NewProc("RegCreateKeyExW")
	procRegSetValueExW    = advapi32.NewProc("RegSetValueExW")
	procRegDeleteValueW   = advapi32.NewProc("RegDeleteValueW")
	procRegCloseKey       = advapi32.NewProc("RegCloseKey")
)

const (
	errorAlreadyExists = 183
	wmDestroy          = 0x0002
	wmCommand          = 0x0111
	wmUser             = 0x0400
	wmTrayCallback     = wmUser + 1
	wmLButtonDblClk    = 0x0203
	wmRButtonUp        = 0x0205
	wmLButtonUp        = 0x0202

	nimAdd    = 0x00000000
	nimModify = 0x00000001
	nimDelete = 0x00000002

	nifMessage = 0x00000001
	nifIcon    = 0x00000002
	nifTip     = 0x00000004
	nifInfo    = 0x00000010

	niifInfo = 0x00000001

	imageIcon       = 1
	lrLoadFromFile  = 0x0010
	lrDefaultSize   = 0x0040
	idiApplication  = 32512
	mfString        = 0x0000
	mfSeparator     = 0x0800
	tpmBottomAlign  = 0x0020
	tpmLeftAlign    = 0x0000
	tpmRightButton  = 0x0002

	hkeyCurrentUser = uintptr(0x80000001)
	keyWrite        = 0x20006
	regSZ           = 1

	cmdTrayOpen      = 1001
	cmdTrayPauseAll  = 1002
	cmdTrayResumeAll = 1003
	cmdTrayQuit      = 1004
)

type wndClassExW struct {
	cbSize        uint32
	style         uint32
	lpfnWndProc   uintptr
	cbClsExtra    int32
	cbWndExtra    int32
	hInstance     uintptr
	hIcon         uintptr
	hCursor       uintptr
	hbrBackground uintptr
	lpszMenuName  *uint16
	lpszClassName *uint16
	hIconSm       uintptr
}

type point struct {
	x int32
	y int32
}

type msgStruct struct {
	hwnd    uintptr
	message uint32
	wParam  uintptr
	lParam  uintptr
	time    uint32
	pt      point
}

type notifyIconDataW struct {
	cbSize           uint32
	hWnd             uintptr
	uID              uint32
	uFlags           uint32
	uCallbackMessage uint32
	hIcon            uintptr
	szTip            [128]uint16
	dwState          uint32
	dwStateMask      uint32
	szInfo           [256]uint16
	uVersion         uint32
	szInfoTitle      [64]uint16
	dwInfoFlags      uint32
}

func acquireSingleInstanceMutex() (uintptr, bool) {
	name, _ := syscall.UTF16PtrFromString(`Local\MZDownloaderNativeServiceMutex`)
	h, _, err := procCreateMutexW.Call(0, 0, uintptr(unsafe.Pointer(name)))
	if h == 0 {
		return 0, false
	}
	if err.(syscall.Errno) == errorAlreadyExists {
		return h, false
	}
	return h, true
}

func setStartWithWindows(enabled bool, serviceExePath string) {
	subKey, _ := syscall.UTF16PtrFromString(`Software\Microsoft\Windows\CurrentVersion\Run`)
	var hKey uintptr
	ret, _, _ := procRegCreateKeyExW.Call(
		hkeyCurrentUser,
		uintptr(unsafe.Pointer(subKey)),
		0, 0, 0,
		keyWrite,
		0,
		uintptr(unsafe.Pointer(&hKey)),
		0,
	)
	if ret != 0 {
		return
	}
	defer procRegCloseKey.Call(hKey)

	// Clean up any legacy Electron startup entries so only the tiny native service runs at login
	for _, oldName := range []string{"electron.app.MZ Downloader", "MZ Downloader"} {
		p, _ := syscall.UTF16PtrFromString(oldName)
		procRegDeleteValueW.Call(hKey, uintptr(unsafe.Pointer(p)))
	}

	valName, _ := syscall.UTF16PtrFromString("MZDownloaderService")
	if enabled {
		val := fmt.Sprintf(`"%s"`, serviceExePath)
		valUTF16, _ := syscall.UTF16FromString(val)
		procRegSetValueExW.Call(
			hKey,
			uintptr(unsafe.Pointer(valName)),
			0,
			regSZ,
			uintptr(unsafe.Pointer(&valUTF16[0])),
			uintptr(len(valUTF16)*2),
		)
	} else {
		procRegDeleteValueW.Call(hKey, uintptr(unsafe.Pointer(valName)))
	}
}

func copyUTF16(dst []uint16, s string) {
	u, _ := syscall.UTF16FromString(s)
	n := len(u)
	if n > len(dst) {
		n = len(dst)
		u[n-1] = 0
	}
	copy(dst, u[:n])
}

type TrayApp struct {
	hwnd    uintptr
	hIcon   uintptr
	mgr     *DownloadManager
	onQuit  func()
}

var globalTray *TrayApp

func trayWndProc(hwnd uintptr, msg uint32, wParam, lParam uintptr) uintptr {
	switch msg {
	case wmTrayCallback:
		switch lParam {
		case wmLButtonDblClk:
			if globalTray != nil {
				go globalTray.mgr.OpenMainUI()
			}
		case wmRButtonUp:
			if globalTray != nil {
				globalTray.showContextMenu()
			}
		}
		return 0
	case wmCommand:
		cmd := uint32(wParam & 0xffff)
		if globalTray != nil {
			switch cmd {
			case cmdTrayOpen:
				go globalTray.mgr.OpenMainUI()
			case cmdTrayPauseAll:
				go globalTray.mgr.PauseAll()
			case cmdTrayResumeAll:
				go globalTray.mgr.ResumeAll()
			case cmdTrayQuit:
				if globalTray.onQuit != nil {
					go globalTray.onQuit()
				}
			}
		}
		return 0
	case wmDestroy:
		procPostQuitMessage.Call(0)
		return 0
	}
	ret, _, _ := procDefWindowProcW.Call(hwnd, uintptr(msg), wParam, lParam)
	return ret
}

func (t *TrayApp) showContextMenu() {
	menu, _, _ := procCreatePopupMenu.Call()
	if menu == 0 {
		return
	}
	defer procDestroyMenu.Call(menu)

	isAr := t.mgr.store.GetSettings().Language == "ar"
	lblOpen := "Open MZ Downloader"
	lblPause := "Pause All Downloads"
	lblResume := "Resume All Downloads"
	lblQuit := "Quit MZ Downloader"
	if isAr {
		lblOpen = "فتح MZ Downloader"
		lblPause = "إيقاف كل التحميلات مؤقتاً"
		lblResume = "استئناف كل التحميلات"
		lblQuit = "خروج نهائي"
	}

	appendItem := func(id uintptr, label string) {
		p, _ := syscall.UTF16PtrFromString(label)
		procAppendMenuW.Call(menu, mfString, id, uintptr(unsafe.Pointer(p)))
	}
	appendItem(cmdTrayOpen, lblOpen)
	appendItem(cmdTrayPauseAll, lblPause)
	appendItem(cmdTrayResumeAll, lblResume)
	procAppendMenuW.Call(menu, mfSeparator, 0, 0)
	appendItem(cmdTrayQuit, lblQuit)

	var pt point
	procGetCursorPos.Call(uintptr(unsafe.Pointer(&pt)))
	procSetForegroundWin.Call(t.hwnd)
	procTrackPopupMenu.Call(menu, tpmBottomAlign|tpmLeftAlign|tpmRightButton, uintptr(pt.x), uintptr(pt.y), 0, t.hwnd, 0)
}

func (t *TrayApp) ShowBalloon(title, body string) {
	if t == nil || t.hwnd == 0 {
		return
	}
	var nid notifyIconDataW
	nid.cbSize = uint32(unsafe.Sizeof(nid))
	nid.hWnd = t.hwnd
	nid.uID = 1
	nid.uFlags = nifInfo
	nid.dwInfoFlags = niifInfo
	copyUTF16(nid.szInfoTitle[:], title)
	copyUTF16(nid.szInfo[:], body)
	procShellNotifyIconW.Call(nimModify, uintptr(unsafe.Pointer(&nid)))
}

func (t *TrayApp) Quit() {
	if t == nil || t.hwnd == 0 {
		return
	}
	var nid notifyIconDataW
	nid.cbSize = uint32(unsafe.Sizeof(nid))
	nid.hWnd = t.hwnd
	nid.uID = 1
	procShellNotifyIconW.Call(nimDelete, uintptr(unsafe.Pointer(&nid)))
	procPostMessageW.Call(t.hwnd, wmDestroy, 0, 0)
}

func RunTrayLoop(mgr *DownloadManager, iconPath string, onQuit func()) *TrayApp {
	runtime.LockOSThread()
	hInst, _, _ := procGetModuleHandleW.Call(0)

	className, _ := syscall.UTF16PtrFromString("MZDownloaderServiceTrayClass")
	var wc wndClassExW
	wc.cbSize = uint32(unsafe.Sizeof(wc))
	wc.lpfnWndProc = syscall.NewCallback(trayWndProc)
	wc.hInstance = hInst
	wc.lpszClassName = className
	procRegisterClassExW.Call(uintptr(unsafe.Pointer(&wc)))

	hwnd, _, _ := procCreateWindowExW.Call(
		0,
		uintptr(unsafe.Pointer(className)),
		uintptr(unsafe.Pointer(className)),
		0, 0, 0, 0, 0,
		0, 0, hInst, 0,
	)

	var hIcon uintptr
	if iconPath != "" {
		if _, err := os.Stat(iconPath); err == nil {
			ip, _ := syscall.UTF16PtrFromString(iconPath)
			hIcon, _, _ = procLoadImageW.Call(0, uintptr(unsafe.Pointer(ip)), imageIcon, 16, 16, lrLoadFromFile)
		}
	}
	if hIcon == 0 {
		hIcon, _, _ = procLoadIconW.Call(0, idiApplication)
	}

	tray := &TrayApp{hwnd: hwnd, hIcon: hIcon, mgr: mgr, onQuit: onQuit}
	globalTray = tray
	mgr.onNotifyComplete = func(title, body string) {
		tray.ShowBalloon(title, body)
	}

	var nid notifyIconDataW
	nid.cbSize = uint32(unsafe.Sizeof(nid))
	nid.hWnd = hwnd
	nid.uID = 1
	nid.uFlags = nifMessage | nifIcon | nifTip
	nid.uCallbackMessage = wmTrayCallback
	nid.hIcon = hIcon
	copyUTF16(nid.szTip[:], "MZ Downloader")
	procShellNotifyIconW.Call(nimAdd, uintptr(unsafe.Pointer(&nid)))

	var m msgStruct
	for {
		ret, _, _ := procGetMessageW.Call(uintptr(unsafe.Pointer(&m)), 0, 0, 0)
		if int32(ret) <= 0 {
			break
		}
		procTranslateMessage.Call(uintptr(unsafe.Pointer(&m)))
		procDispatchMessageW.Call(uintptr(unsafe.Pointer(&m)))
	}
	return tray
}

// Restrict a sensitive local file (settings.json / config.json) to the current Windows user & SYSTEM.
func restrictFileToCurrentUser(filePath string) {
	user := os.Getenv("USERNAME")
	if user == "" || filePath == "" {
		return
	}
	cmd := exec.Command("icacls.exe", filePath, "/inheritance:r", "/grant:r", user+":F", "SYSTEM:F")
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	_ = cmd.Run()
}

// Chrome Native Messaging Host mode: reads 4-byte LE length-prefixed JSON from stdin,
// ensures mz-service.exe is running and healthy, and writes length-prefixed JSON reply to stdout.
func runNativeHostMode(paths RuntimePaths, port int, token string) {
	writeReply := func(obj any) {
		b, _ := json.Marshal(obj)
		var lenBuf [4]byte
		binary.LittleEndian.PutUint32(lenBuf[:], uint32(len(b)))
		_, _ = os.Stdout.Write(lenBuf[:])
		_, _ = os.Stdout.Write(b)
	}

	var lenBuf [4]byte
	if _, err := io.ReadFull(os.Stdin, lenBuf[:]); err != nil {
		return
	}
	msgLen := binary.LittleEndian.Uint32(lenBuf[:])
	if msgLen == 0 || msgLen > 1024*1024 {
		writeReply(map[string]any{"ok": false, "error": "invalid message length"})
		return
	}
	body := make([]byte, msgLen)
	if _, err := io.ReadFull(os.Stdin, body); err != nil {
		return
	}

	var msg map[string]any
	_ = json.Unmarshal(body, &msg)

	client := &http.Client{Timeout: 800 * time.Millisecond}
	healthURL := fmt.Sprintf("http://127.0.0.1:%d/health", port)
	checkHealthy := func() bool {
		req, err := http.NewRequest("GET", healthURL, nil)
		if err != nil {
			return false
		}
		if token != "" {
			req.Header.Set("X-MZ-Token", token)
		}
		resp, err := client.Do(req)
		if err != nil {
			return false
		}
		resp.Body.Close()
		return resp.StatusCode == 200
	}

	if !checkHealthy() {
		// Launch mz-service.exe detached in background (zero Electron overhead!)
		cmd := exec.Command(paths.ServiceExePath)
		cmd.Dir = paths.AppDir
		cmd.SysProcAttr = &syscall.SysProcAttr{
			HideWindow:    true,
			CreationFlags: 0x00000008 | 0x00000200, // DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP
		}
		if err := cmd.Start(); err != nil {
			writeReply(map[string]any{"ok": false, "error": err.Error()})
			return
		}
		// Wait up to 4 seconds for HTTP bridge to be ready
		for i := 0; i < 40; i++ {
			time.Sleep(100 * time.Millisecond)
			if checkHealthy() {
				break
			}
		}
	}

	writeReply(map[string]any{
		"ok":         true,
		"launched":   paths.ServiceExePath,
		"background": true,
		"port":       port,
	})
}
