package main

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"time"
)

func resolveRuntimePaths() RuntimePaths {
	exePath, _ := os.Executable()
	exeDir := filepath.Dir(exePath)

	// Installed layout: <installDir>\mz-service.exe alongside resources\bin\yt-dlp.exe
	resourcesBin := filepath.Join(exeDir, "resources", "bin")
	if _, err := os.Stat(filepath.Join(resourcesBin, "yt-dlp.exe")); err == nil {
		driveRoot := filepath.VolumeName(exeDir) + `\`
		if driveRoot == `\` {
			driveRoot = `D:\`
		}
		return RuntimePaths{
			AppDir:              exeDir,
			UIExePath:           filepath.Join(exeDir, "MZ Downloader.exe"),
			ServiceExePath:      exePath,
			IconPath:            filepath.Join(exeDir, "resources", "app", "assets", "icon.ico"),
			BinDir:              resourcesBin,
			YtdlpPath:           filepath.Join(resourcesBin, "yt-dlp.exe"),
			FfmpegPath:          filepath.Join(resourcesBin, "ffmpeg.exe"),
			FfprobePath:         filepath.Join(resourcesBin, "ffprobe.exe"),
			DataDir:             filepath.Join(exeDir, "data"),
			ExtensionDir:        filepath.Join(exeDir, "extension"),
			DefaultDownloadsDir: filepath.Join(driveRoot, "MZ Downloads"),
		}
	}

	// Dev layout: <repoRoot>\apps\service\mz-service.exe
	repoRoot := filepath.Clean(filepath.Join(exeDir, "..", ".."))
	binDir := filepath.Join(repoRoot, "tools", "bin")
	return RuntimePaths{
		AppDir:              repoRoot,
		UIExePath:           filepath.Join(repoRoot, "apps", "desktop", "release", "win-unpacked", "MZ Downloader.exe"),
		ServiceExePath:      exePath,
		IconPath:            filepath.Join(repoRoot, "apps", "desktop", "assets", "icon.ico"),
		BinDir:              binDir,
		YtdlpPath:           filepath.Join(binDir, "yt-dlp.exe"),
		FfmpegPath:          filepath.Join(binDir, "ffmpeg.exe"),
		FfprobePath:         filepath.Join(binDir, "ffprobe.exe"),
		DataDir:             filepath.Join(repoRoot, "data"),
		ExtensionDir:        filepath.Join(repoRoot, "apps", "extension"),
		DefaultDownloadsDir: filepath.Join(repoRoot, "test-downloads"),
	}
}

func main() {
	paths := resolveRuntimePaths()

	// Check for --first-run-init, --rotate-token, or --native-host modes
	for _, arg := range os.Args[1:] {
		if arg == "--first-run-init" {
			store := NewAppStore(paths.DataDir, paths.DefaultDownloadsDir)
			mgr := NewDownloadManager(paths, store)
			mgr.SyncExtensionConfig()
			return
		}
		if arg == "--rotate-token" {
			store := NewAppStore(paths.DataDir, paths.DefaultDownloadsDir)
			store.RotateToken()
			mgr := NewDownloadManager(paths, store)
			mgr.SyncExtensionConfig()
			return
		}
		if arg == "--native-host" {
			store := NewAppStore(paths.DataDir, paths.DefaultDownloadsDir)
			s := store.GetSettings()
			runNativeHostMode(paths, s.ApiPort, s.ApiToken)
			return
		}
	}

	// Single-instance lock
	_, isFirst := acquireSingleInstanceMutex()
	if !isFirst {
		// Already running; if invoked with --open-ui, poke the running service
		for _, arg := range os.Args[1:] {
			if arg == "--open-ui" {
				store := NewAppStore(paths.DataDir, paths.DefaultDownloadsDir)
				s := store.GetSettings()
				req, _ := http.NewRequest("POST", fmt.Sprintf("http://127.0.0.1:%d/ui/open", s.ApiPort), nil)
				req.Header.Set("X-MZ-Token", s.ApiToken)
				_, _ = (&http.Client{Timeout: 2 * time.Second}).Do(req)
			}
		}
		return
	}

	store := NewAppStore(paths.DataDir, paths.DefaultDownloadsDir)
	mgr := NewDownloadManager(paths, store)
	mgr.SyncExtensionConfig()

	// Ensure Windows startup points to tiny native mz-service.exe when running from an installed folder
	if _, err := os.Stat(filepath.Join(paths.AppDir, "resources", "bin", "yt-dlp.exe")); err == nil {
		setStartWithWindows(store.GetSettings().StartWithWindows, paths.ServiceExePath)
	}

	srv, err := startHTTPServer(mgr)
	if err != nil {
		return
	}

	var tray *TrayApp
	doQuit := func() {
		mgr.PauseAll()
		mgr.Broadcast("ui-quit", map[string]any{"quit": true})
		time.Sleep(150 * time.Millisecond)
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = srv.Shutdown(ctx)
		if tray != nil {
			tray.Quit()
		}
	}
	mgr.onQuitRequested = doQuit

	// Optional: open UI immediately if launched with --open-ui
	for _, arg := range os.Args[1:] {
		if arg == "--open-ui" {
			go func() {
				time.Sleep(200 * time.Millisecond)
				mgr.OpenMainUI()
			}()
		}
	}

	tray = RunTrayLoop(mgr, paths.IconPath, doQuit)
}
