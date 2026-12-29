package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
)

// killProcessTree forcefully terminates a process and all of its child processes on Windows.
// This is critical for PyInstaller executables like yt-dlp.exe (which spawn a child yt-dlp.exe
// and ffmpeg.exe); exec.CommandContext only kills the outer bootloader PID and leaves children orphaned.
func killProcessTree(pid int) {
	if pid <= 0 {
		return
	}
	cmd := exec.Command("taskkill.exe", "/F", "/T", "/PID", fmt.Sprintf("%d", pid))
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	_ = cmd.Run()
}

// cleanupTaskPartials removes yt-dlp (.part, .ytdl, .f*) and direct (.mzpart, .mzmeta.json) partial files for a task.
func cleanupTaskPartials(task DownloadTask) {
	if task.OutputPath != "" {
		_ = os.Remove(task.OutputPath + ".mzpart")
		_ = os.Remove(task.OutputPath + ".mzmeta.json")
	}
	if task.DestinationDir == "" {
		return
	}
	prefixes := []string{}
	if b := sanitizeFilename(task.Title, 110); b != "" && b != "watch" && b != "download" {
		prefixes = append(prefixes, b)
	}
	if task.Filename != "" {
		stem := strings.TrimSuffix(task.Filename, filepath.Ext(task.Filename))
		if stem != "" && stem != "download" {
			prefixes = append(prefixes, stem)
		}
		_ = os.Remove(filepath.Join(task.DestinationDir, task.Filename+".mzpart"))
		_ = os.Remove(filepath.Join(task.DestinationDir, task.Filename+".mzmeta.json"))
	}
	if len(prefixes) == 0 {
		return
	}
	entries, err := os.ReadDir(task.DestinationDir)
	if err != nil {
		return
	}
	for _, de := range entries {
		name := de.Name()
		isTemp := strings.HasSuffix(name, ".part") ||
			strings.HasSuffix(name, ".ytdl") ||
			strings.HasSuffix(name, ".mzpart") ||
			strings.HasSuffix(name, ".mzmeta.json") ||
			strings.Contains(name, ".part-Frag") ||
			(strings.Contains(name, ".f") && (strings.HasSuffix(name, ".mp4") || strings.HasSuffix(name, ".webm") || strings.HasSuffix(name, ".m4a") || strings.HasSuffix(name, ".opus")))
		if !isTemp {
			continue
		}
		for _, pfx := range prefixes {
			if strings.HasPrefix(name, pfx) {
				_ = os.Remove(filepath.Join(task.DestinationDir, name))
				break
			}
		}
	}
}
