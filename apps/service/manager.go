package main

import (
	"context"
	"encoding/json"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type SSEEvent struct {
	Event string `json:"event"`
	Data  any    `json:"data"`
}

type activeJob struct {
	cancel                context.CancelFunc
	deletePartialOnCancel *atomic.Bool
}

type DownloadManager struct {
	paths RuntimePaths
	store *AppStore
	ytdlp *YtDlpEngine

	mu             sync.Mutex
	activeJobs     map[string]*activeJob
	pendingDialogs map[string]InterceptRequest

	sseMu      sync.RWMutex
	sseClients map[chan []byte]struct{}

	onNotifyComplete func(title, body string)
	onQuitRequested  func()
}

func NewDownloadManager(paths RuntimePaths, store *AppStore) *DownloadManager {
	return &DownloadManager{
		paths:          paths,
		store:          store,
		ytdlp:          NewYtDlpEngine(paths),
		activeJobs:     map[string]*activeJob{},
		pendingDialogs: map[string]InterceptRequest{},
		sseClients:     map[chan []byte]struct{}{},
	}
}

func (m *DownloadManager) SubscribeSSE() chan []byte {
	ch := make(chan []byte, 64)
	m.sseMu.Lock()
	m.sseClients[ch] = struct{}{}
	m.sseMu.Unlock()
	return ch
}

func (m *DownloadManager) UnsubscribeSSE(ch chan []byte) {
	m.sseMu.Lock()
	delete(m.sseClients, ch)
	m.sseMu.Unlock()
	close(ch)
}

func (m *DownloadManager) HasUIClient() bool {
	m.sseMu.RLock()
	defer m.sseMu.RUnlock()
	return len(m.sseClients) > 0
}

func (m *DownloadManager) Broadcast(eventName string, data any) {
	payload, err := json.Marshal(data)
	if err != nil {
		return
	}
	msg := []byte("event: " + eventName + "\ndata: " + string(payload) + "\n\n")
	m.sseMu.RLock()
	for ch := range m.sseClients {
		select {
		case ch <- msg:
		default:
			// drop if slow client
		}
	}
	m.sseMu.RUnlock()
}

func (m *DownloadManager) SyncExtensionConfig() {
	s := m.store.GetSettings()
	cfg := map[string]any{
		"apiPort":  s.ApiPort,
		"apiToken": s.ApiToken,
	}
	raw, _ := json.MarshalIndent(cfg, "", "  ")
	targets := []string{
		filepath.Join(m.paths.ExtensionDir, "config.json"),
		filepath.Join(m.paths.AppDir, "resources", "extension", "config.json"),
	}
	for _, t := range targets {
		if _, err := os.Stat(filepath.Dir(t)); err == nil {
			tmp := t + ".tmp"
			if os.WriteFile(tmp, raw, 0o600) == nil {
				_ = os.Rename(tmp, t)
				restrictFileToCurrentUser(t)
			}
		}
	}
}

func (m *DownloadManager) SpawnUI(args ...string) {
	if _, err := os.Stat(m.paths.UIExePath); err != nil {
		return
	}
	cmd := exec.Command(m.paths.UIExePath, args...)
	cmd.Dir = m.paths.AppDir
	_ = cmd.Start()
}

func (m *DownloadManager) OpenMainUI() {
	if m.HasUIClient() {
		m.Broadcast("ui-focus", map[string]any{"focus": true})
		return
	}
	m.SpawnUI()
}

func (m *DownloadManager) OpenURLInUI(rawURL string) {
	if m.HasUIClient() {
		m.Broadcast("ui-open-url", map[string]any{"url": rawURL})
		return
	}
	m.SpawnUI("--open-url", rawURL)
}

func (m *DownloadManager) OpenDownloadWindowUI(taskID string) {
	if m.HasUIClient() {
		m.Broadcast("ui-open-download", map[string]any{"taskId": taskID})
		return
	}
	m.SpawnUI("--download", taskID)
}

func (m *DownloadManager) OpenDialogWindowUI(req InterceptRequest) string {
	dialogID := "dlg-" + randomHexToken(6)
	m.mu.Lock()
	m.pendingDialogs[dialogID] = req
	m.mu.Unlock()
	if m.HasUIClient() {
		m.Broadcast("ui-open-dialog", map[string]any{"dialogId": dialogID})
		return dialogID
	}
	m.SpawnUI("--dialog", dialogID)
	return dialogID
}

func (m *DownloadManager) GetPendingDialog(dialogID string) (InterceptRequest, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	req, ok := m.pendingDialogs[dialogID]
	return req, ok
}

func (m *DownloadManager) DeletePendingDialog(dialogID string) {
	m.mu.Lock()
	delete(m.pendingDialogs, dialogID)
	m.mu.Unlock()
}

func (m *DownloadManager) HandleIntercept(req InterceptRequest) map[string]any {
	settings := m.store.GetSettings()
	host := ""
	refOrURL := req.Referrer
	if refOrURL == "" {
		refOrURL = req.URL
	}
	if u, err := url.Parse(refOrURL); err == nil {
		host = strings.TrimPrefix(strings.ToLower(u.Hostname()), "www.")
	}

	buildHeaders := func() map[string]string {
		h := map[string]string{}
		if req.Cookies != "" {
			h["Cookie"] = req.Cookies
		}
		if req.Referrer != "" {
			h["Referer"] = req.Referrer
		}
		if req.UserAgent != "" {
			h["User-Agent"] = req.UserAgent
		}
		return h
	}

	// Resolve real filename & size BEFORE opening Download Info Dialog or queuing task
	// so UUID/signed redirect URLs never appear as the filename anywhere in the UI.
	hdrs := buildHeaders()
	resolvedName := resolveBestFilename(req.Filename, "", req.OriginalURL, req.URL, req.MimeType)
	if looksLikeOpaqueFilename(resolvedName) || !hasPlausibleExtension(resolvedName) || req.SizeBytes <= 0 {
		probe := probeDirectFile(req.URL, hdrs)
		if probe.Filename != "" && !looksLikeOpaqueFilename(probe.Filename) {
			if looksLikeOpaqueFilename(resolvedName) || !hasPlausibleExtension(resolvedName) {
				resolvedName = probe.Filename
			}
		} else if probe.ContentType != "" && !hasPlausibleExtension(resolvedName) {
			resolvedName = resolveBestFilename(resolvedName, "", req.OriginalURL, probe.FinalURL, probe.ContentType)
		}
		if req.SizeBytes <= 0 && probe.ContentLength > 0 {
			req.SizeBytes = probe.ContentLength
		}
		if req.MimeType == "" && probe.ContentType != "" {
			req.MimeType = probe.ContentType
		}
	}
	req.Filename = resolvedName

	if req.IsPdfPrompt {
		if !settings.PdfAutoDetect {
			return map[string]any{"ok": true, "accepted": false}
		}
		if pref := settings.SitePdfActions[host]; pref == "browser" {
			return map[string]any{"ok": true, "accepted": false}
		} else if pref == "download" || settings.SkipDownloadInfoDialog {
			mode := req.Mode
			if mode == "" {
				mode = "direct"
			}
			task := m.AddDownload(DownloadRequest{
				URL:                 req.URL,
				Mode:                mode,
				Title:               req.Filename,
				Filename:            req.Filename,
				Category:            "Documents",
				EstimatedTotalBytes: req.SizeBytes,
				VerifyPdfMagic:      true,
				Headers:             buildHeaders(),
			})
			return map[string]any{"ok": true, "accepted": true, "task": task}
		}
	} else if settings.SkipDownloadInfoDialog {
		mode := req.Mode
		if mode == "" {
			mode = "direct"
		}
		task := m.AddDownload(DownloadRequest{
			URL:                 req.URL,
			Mode:                mode,
			Title:               req.Filename,
			Filename:            req.Filename,
			EstimatedTotalBytes: req.SizeBytes,
			VerifyPdfMagic:      strings.HasSuffix(strings.ToLower(req.Filename), ".pdf"),
			Headers:             buildHeaders(),
		})
		return map[string]any{"ok": true, "accepted": true, "task": task}
	}

	dialogID := m.OpenDialogWindowUI(req)
	return map[string]any{"ok": true, "accepted": true, "dialogId": dialogID}
}

func (m *DownloadManager) AddDownload(req DownloadRequest) DownloadTask {
	settings := m.store.GetSettings()
	mode := req.Mode
	if mode == "" {
		mode = "direct"
	}
	if mode == "direct" {
		// Ensure direct downloads added by pasting a URL also resolve Content-Disposition / real extension up front
		resolved := resolveBestFilename(req.Filename, "", req.OriginalURL, req.URL, "")
		if looksLikeOpaqueFilename(resolved) || !hasPlausibleExtension(resolved) {
			probe := probeDirectFile(req.URL, req.Headers)
			if probe.Filename != "" && !looksLikeOpaqueFilename(probe.Filename) {
				resolved = probe.Filename
			}
			if req.EstimatedTotalBytes <= 0 && probe.ContentLength > 0 {
				req.EstimatedTotalBytes = probe.ContentLength
			}
		}
		if resolved != "" {
			req.Filename = resolved
			if req.Title == "" || looksLikeOpaqueFilename(req.Title) {
				req.Title = resolved
			}
		}
	}

	category := req.Category
	if category == "" {
		switch mode {
		case "video":
			category = "Videos"
		case "audio":
			category = "Music"
		default:
			nameHint := req.Filename
			if nameHint == "" {
				nameHint = req.Title
			}
			if nameHint == "" {
				nameHint = req.URL
			}
			category = detectCategoryFromFilename(nameHint, "")
		}
	}

	destDir := resolveDestinationDir(settings, category, req.DestinationDir)
	title := req.Title
	if title == "" {
		title = req.Filename
	}
	if title == "" {
		title = extractFallbackTitle(req.URL)
	}
	filename := req.Filename
	if filename == "" {
		if mode == "audio" {
			afmt := req.AudioFormat
			if afmt == "" {
				afmt = settings.DefaultAudioFormat
			}
			filename = title + "." + afmt
		} else if mode == "video" {
			filename = title + ".mp4"
		} else {
			filename = title
		}
	}
	filename = sanitizeFilename(filename, 140)

	status := "queued"
	if req.StartPaused {
		status = "paused"
	}
	conns := 4
	if mode == "direct" {
		conns = settings.ConnectionsPerFile
	}
	afmt := req.AudioFormat
	if afmt == "" {
		afmt = settings.DefaultAudioFormat
	}
	abr := req.AudioBitrate
	if abr <= 0 {
		abr = settings.DefaultAudioBitrate
	}
	sourceSite := req.SourceSite
	if sourceSite == "" {
		sourceSite = safeHostname(req.URL)
	}

	task := DownloadTask{
		ID:                newUUID(),
		URL:               strings.TrimSpace(req.URL),
		Mode:              mode,
		Title:             title,
		Filename:          filename,
		Thumbnail:         req.Thumbnail,
		SourceSite:        sourceSite,
		Category:          category,
		DestinationDir:    destDir,
		Status:            status,
		TotalBytes:        req.EstimatedTotalBytes,
		Duration:          req.Duration,
		Connections:       conns,
		SupportsResume:    true,
		VideoFormatID:     req.VideoFormatID,
		VideoQualityLabel: req.VideoQualityLabel,
		AudioFormat:       afmt,
		AudioBitrate:      abr,
		Headers:           req.Headers,
		Description:       req.Description,
		VerifyPdfMagic:    req.VerifyPdfMagic,
		OverwriteExisting: req.OverwriteExisting,
		CreatedAt:         time.Now().UnixMilli(),
	}

	m.store.PrependTask(task)
	m.Broadcast("task-updated", task)
	m.Broadcast("tasks-changed", m.store.GetTasks())

	if !req.StartPaused {
		if settings.AutoOpenDownloadWindow {
			m.OpenDownloadWindowUI(task.ID)
		}
		m.ProcessQueue()
	}
	return task
}

func (m *DownloadManager) ProcessQueue() {
	settings := m.store.GetSettings()
	maxConc := settings.MaxConcurrentDownloads
	if maxConc <= 0 {
		maxConc = 3
	}

	m.mu.Lock()
	activeCount := len(m.activeJobs)
	m.mu.Unlock()
	if activeCount >= maxConc {
		return
	}

	tasks := m.store.GetTasks()
	slots := maxConc - activeCount
	// FIFO order (tasks are prepended, so iterate from end)
	for i := len(tasks) - 1; i >= 0 && slots > 0; i-- {
		if tasks[i].Status == "queued" {
			m.startTask(tasks[i])
			slots--
		}
	}
}

func (m *DownloadManager) startTask(task DownloadTask) {
	ctx, cancel := context.WithCancel(context.Background())
	delFlag := &atomic.Bool{}

	m.mu.Lock()
	if _, exists := m.activeJobs[task.ID]; exists {
		m.mu.Unlock()
		cancel()
		return
	}
	thisJob := &activeJob{cancel: cancel, deletePartialOnCancel: delFlag}
	m.activeJobs[task.ID] = thisJob
	m.mu.Unlock()

	isStillCurrent := func() bool {
		if ctx.Err() != nil {
			return false
		}
		m.mu.Lock()
		cur := m.activeJobs[task.ID]
		m.mu.Unlock()
		return cur == thisJob
	}

	settings := m.store.GetSettings()
	task.Status = "downloading"
	if task.Mode == "direct" {
		task.Stage = "direct"
	} else {
		task.Stage = task.Mode
	}
	if task.StartedAt == 0 {
		task.StartedAt = time.Now().UnixMilli()
	}
	task.Error = nil
	m.store.UpdateTask(task, true)
	m.Broadcast("task-updated", task)

	startWall := time.Now()
	baseElapsed := task.ElapsedSeconds
	var lastEmit time.Time
	var lastPersist time.Time
	var muTask sync.Mutex

	updateProgress := func(downloaded, total int64, totalApprox bool, speed float64, eta int, stage string, conns int) {
		if !isStillCurrent() {
			return
		}
		muTask.Lock()
		defer muTask.Unlock()
		if !isStillCurrent() {
			return
		}
		now := time.Now()
		elapsed := baseElapsed + int(now.Sub(startWall).Seconds())
		if elapsed < 1 {
			elapsed = 1
		}
		if downloaded > 0 {
			if task.Mode == "direct" {
				if downloaded > task.DownloadedBytes {
					task.DownloadedBytes = downloaded
				}
			} else {
				task.DownloadedBytes = downloaded
			}
		}
		if total > 0 {
			task.TotalBytes = total
			task.TotalIsApproximate = totalApprox
		} else if total == 0 && task.Mode != "direct" {
			task.TotalBytes = 0
			task.TotalIsApproximate = false
		}
		// Invariant: downloaded can never exceed total when total is known
		if task.TotalBytes > 0 && task.DownloadedBytes > task.TotalBytes {
			task.TotalBytes = task.DownloadedBytes
			task.TotalIsApproximate = true
		}
		stageChanged := false
		if stage != "" {
			if task.Stage != stage {
				stageChanged = true
			}
			task.Stage = stage
			if stage == "merging" || stage == "converting" {
				task.Status = "merging"
			} else {
				task.Status = "downloading"
			}
		}
		if task.Status == "merging" {
			task.SpeedBytesPerSec = 0
			task.EtaSeconds = 0
			if task.TotalBytes > 0 && task.DownloadedBytes > 0 {
				task.Progress = 99.5
			}
		} else {
			if task.TotalBytes > 0 && task.DownloadedBytes > 0 {
				pct := float64(task.DownloadedBytes) / float64(task.TotalBytes) * 100.0
				if pct > 99.0 {
					pct = 99.0
				}
				task.Progress = pct
			} else {
				task.Progress = 0
			}
			if speed >= 0 {
				task.SpeedBytesPerSec = speed
			}
			if task.TotalBytes > task.DownloadedBytes && task.SpeedBytesPerSec > 0 {
				task.EtaSeconds = int(float64(task.TotalBytes-task.DownloadedBytes) / task.SpeedBytesPerSec)
				if task.EtaSeconds < 1 {
					task.EtaSeconds = 1
				}
			} else if eta > 0 && task.TotalBytes > 0 {
				task.EtaSeconds = eta
			} else {
				task.EtaSeconds = 0
			}
		}
		task.AverageSpeedBytesPerSec = float64(task.DownloadedBytes) / float64(elapsed)
		task.ElapsedSeconds = elapsed
		if conns >= 0 {
			task.Connections = conns
		}

		// Throttle SSE broadcasts to ~150ms (smooth for the eye, ~0% CPU); emit immediately on stage change
		forceEmit := stageChanged || stage == "merging" || stage == "converting" || stage == "reconnecting"
		if forceEmit || now.Sub(lastEmit) >= 150*time.Millisecond {
			lastEmit = now
			persist := forceEmit || now.Sub(lastPersist) >= 2*time.Second
			if persist {
				lastPersist = now
			}
			if !isStillCurrent() {
				return
			}
			m.store.UpdateTask(task, persist)
			m.Broadcast("task-updated", task)
		}
	}

	finishJob := func() {
		m.mu.Lock()
		if cur, ok := m.activeJobs[task.ID]; ok && cur == thisJob {
			delete(m.activeJobs, task.ID)
		}
		m.mu.Unlock()
		go m.ProcessQueue()
	}

	onComplete := func(outputPath string, totalBytes int64) {
		if !isStillCurrent() {
			return
		}
		muTask.Lock()
		elapsed := baseElapsed + int(time.Since(startWall).Seconds())
		if elapsed < 1 {
			elapsed = 1
		}
		task.Status = "completed"
		task.Progress = 100
		task.OutputPath = outputPath
		task.Filename = filepath.Base(outputPath)
		if task.Mode == "direct" && (task.Title == "" || looksLikeOpaqueFilename(task.Title) || (!hasPlausibleExtension(task.Title) && hasPlausibleExtension(task.Filename))) {
			task.Title = task.Filename
		}
		task.DownloadedBytes = totalBytes
		task.TotalBytes = totalBytes
		task.TotalIsApproximate = false
		task.SpeedBytesPerSec = 0
		task.ElapsedSeconds = elapsed
		task.AverageSpeedBytesPerSec = float64(totalBytes) / float64(elapsed)
		task.EtaSeconds = 0
		task.CompletedAt = time.Now().UnixMilli()
		task.Error = nil
		finalTask := task
		muTask.Unlock()

		m.store.UpdateTask(finalTask, true)
		qLabel := finalTask.VideoQualityLabel
		if finalTask.Mode == "audio" {
			qLabel = strings.ToUpper(finalTask.AudioFormat)
		}
		hist := m.store.AddHistory(HistoryEntry{
			ID:           newUUID(),
			URL:          finalTask.URL,
			Mode:         finalTask.Mode,
			Title:        finalTask.Title,
			Filename:     finalTask.Filename,
			OutputPath:   finalTask.OutputPath,
			Thumbnail:    finalTask.Thumbnail,
			SourceSite:   finalTask.SourceSite,
			Category:     finalTask.Category,
			TotalBytes:   finalTask.TotalBytes,
			QualityLabel: qLabel,
			CompletedAt:  finalTask.CompletedAt,
		})
		m.Broadcast("task-updated", finalTask)
		m.Broadcast("tasks-changed", m.store.GetTasks())
		m.Broadcast("history-updated", hist)

		curSettings := m.store.GetSettings()
		if curSettings.NotifyOnComplete && m.onNotifyComplete != nil {
			title := "Download Complete - MZ Downloader"
			if curSettings.Language == "ar" {
				title = "اكتمل التحميل - MZ Downloader"
			}
			m.onNotifyComplete(title, finalTask.Title)
		}
		finishJob()
	}

	onFail := func(ferr *FriendlyError) {
		if !isStillCurrent() {
			return
		}
		muTask.Lock()
		task.Status = "failed"
		task.SpeedBytesPerSec = 0
		task.EtaSeconds = 0
		task.Error = ferr
		failedTask := task
		muTask.Unlock()

		m.store.UpdateTask(failedTask, true)
		m.Broadcast("task-updated", failedTask)
		m.Broadcast("tasks-changed", m.store.GetTasks())
		finishJob()
	}

	onFailWithKeptFile := func(keptPath string, keptBytes int64, ferr *FriendlyError) {
		if !isStillCurrent() {
			return
		}
		muTask.Lock()
		task.Status = "failed"
		task.OutputPath = keptPath
		task.Filename = filepath.Base(keptPath)
		if keptBytes > 0 {
			task.DownloadedBytes = keptBytes
			task.TotalBytes = keptBytes
			task.TotalIsApproximate = false
		}
		task.SpeedBytesPerSec = 0
		task.EtaSeconds = 0
		task.Error = ferr
		failedTask := task
		muTask.Unlock()

		m.store.UpdateTask(failedTask, true)
		m.Broadcast("task-updated", failedTask)
		m.Broadcast("tasks-changed", m.store.GetTasks())
		finishJob()
	}

	go func() {
		if task.Mode == "direct" {
			runDirectDownload(ctx, task, settings.ConnectionsPerFile, settings.SpeedLimitKBps, delFlag, m.store, DirectCallbacks{
				OnProgress: func(downloaded, total int64, speed float64, connections int, stage string) {
					if stage == "" {
						stage = "direct"
					}
					updateProgress(downloaded, total, false, speed, 0, stage, connections)
				},
				OnComplete: onComplete,
				OnError: func(err error) {
					onFail(mapToFriendlyError(err.Error()))
				},
			})
		} else {
			m.ytdlp.StartMediaDownload(ctx, task, settings.SpeedLimitKBps, delFlag, MediaDownloadCallbacks{
				OnProgress: func(downloaded, total int64, totalApprox bool, speed float64, eta int, stage string) {
					updateProgress(downloaded, total, totalApprox, speed, eta, stage, 4)
				},
				OnComplete:          onComplete,
				OnError:             onFail,
				OnErrorWithKeptFile: onFailWithKeptFile,
			})
		}
		if ctx.Err() != nil {
			finishJob()
		}
	}()
}

func (m *DownloadManager) PauseTask(id string) bool {
	task, ok := m.store.GetTask(id)
	if !ok {
		return false
	}
	m.mu.Lock()
	if job, exists := m.activeJobs[id]; exists {
		job.deletePartialOnCancel.Store(false)
		job.cancel()
		delete(m.activeJobs, id)
	}
	m.mu.Unlock()

	if task.Status == "downloading" || task.Status == "queued" || task.Status == "merging" {
		task.Status = "paused"
		task.SpeedBytesPerSec = 0
		task.EtaSeconds = 0
		m.store.UpdateTask(task, true)
		m.Broadcast("task-updated", task)
		m.Broadcast("tasks-changed", m.store.GetTasks())
		m.ProcessQueue()
	}
	return true
}

func (m *DownloadManager) ResumeTask(id string) bool {
	task, ok := m.store.GetTask(id)
	if !ok {
		return false
	}
	if task.Status == "paused" || task.Status == "failed" || task.Status == "cancelled" {
		task.Status = "queued"
		task.Error = nil
		m.store.UpdateTask(task, true)
		m.Broadcast("task-updated", task)
		m.Broadcast("tasks-changed", m.store.GetTasks())
		m.ProcessQueue()
	}
	return true
}

func (m *DownloadManager) CancelTask(id string, deletePartial bool) bool {
	task, ok := m.store.GetTask(id)
	if !ok {
		return false
	}
	m.mu.Lock()
	if job, exists := m.activeJobs[id]; exists {
		job.deletePartialOnCancel.Store(deletePartial)
		job.cancel()
		delete(m.activeJobs, id)
	}
	m.mu.Unlock()

	task.Status = "cancelled"
	task.SpeedBytesPerSec = 0
	task.EtaSeconds = 0
	m.store.UpdateTask(task, true)
	if deletePartial {
		go func(t DownloadTask) {
			time.Sleep(350 * time.Millisecond)
			cleanupTaskPartials(t)
		}(task)
	}
	m.Broadcast("task-updated", task)
	m.Broadcast("tasks-changed", m.store.GetTasks())
	m.ProcessQueue()
	return true
}

func (m *DownloadManager) RemoveTask(id string, deleteFile bool) bool {
	m.mu.Lock()
	if job, exists := m.activeJobs[id]; exists {
		job.deletePartialOnCancel.Store(true)
		job.cancel()
		delete(m.activeJobs, id)
	}
	m.mu.Unlock()

	removed, ok := m.store.RemoveTask(id)
	if !ok {
		return false
	}
	go func(t DownloadTask, delFinal bool) {
		time.Sleep(350 * time.Millisecond)
		cleanupTaskPartials(t)
		if delFinal && t.OutputPath != "" {
			_ = os.Remove(t.OutputPath)
		}
	}(removed, deleteFile)
	m.Broadcast("task-removed", map[string]string{"id": id})
	m.Broadcast("tasks-changed", m.store.GetTasks())
	m.ProcessQueue()
	return true
}

func (m *DownloadManager) PauseAll() {
	for _, t := range m.store.GetTasks() {
		if t.Status == "downloading" || t.Status == "queued" || t.Status == "merging" {
			m.PauseTask(t.ID)
		}
	}
}

func (m *DownloadManager) ResumeAll() {
	tasks := m.store.GetTasks()
	for i := len(tasks) - 1; i >= 0; i-- {
		if tasks[i].Status == "paused" || tasks[i].Status == "failed" {
			tasks[i].Status = "queued"
			tasks[i].Error = nil
			m.store.UpdateTask(tasks[i], false)
		}
	}
	m.store.SaveTasks()
	m.Broadcast("tasks-changed", m.store.GetTasks())
	m.ProcessQueue()
}

func (m *DownloadManager) CancelAll(deletePartial bool) {
	for _, t := range m.store.GetTasks() {
		if t.Status == "downloading" || t.Status == "queued" || t.Status == "paused" || t.Status == "merging" {
			m.CancelTask(t.ID, deletePartial)
		}
	}
}

func (m *DownloadManager) BulkAction(ids []string, action string, deleteFiles bool) {
	for _, id := range ids {
		switch action {
		case "pause":
			m.PauseTask(id)
		case "resume":
			m.ResumeTask(id)
		case "cancel":
			m.CancelTask(id, deleteFiles)
		case "delete":
			m.RemoveTask(id, deleteFiles)
		}
	}
}

func (m *DownloadManager) MoveTask(id, dir string) []DownloadTask {
	tasks := m.store.MoveTask(id, dir)
	m.Broadcast("tasks-changed", tasks)
	return tasks
}

func (m *DownloadManager) DownloadFlipbook(title string, imageUrls []string, headers map[string]string, combineToPdf bool) (*FlipbookResult, error) {
	settings := m.store.GetSettings()
	destDir := resolveDestinationDir(settings, "Documents", "")
	res, err := downloadFlipbookPages(title, imageUrls, destDir, m.paths.FfmpegPath, headers, combineToPdf)
	if err != nil {
		return nil, err
	}
	firstURL := ""
	if len(imageUrls) > 0 {
		firstURL = imageUrls[0]
	}
	histTitle := title
	qLabel := "Images"
	if combineToPdf {
		histTitle = title + ".pdf"
		qLabel = "PDF"
	}
	hist := m.store.AddHistory(HistoryEntry{
		ID:           newUUID(),
		URL:          firstURL,
		Mode:         "direct",
		Title:        histTitle,
		Filename:     filepath.Base(res.OutputPath),
		OutputPath:   res.OutputPath,
		Category:     "Documents",
		TotalBytes:   res.TotalBytes,
		QualityLabel: qLabel,
		CompletedAt:  time.Now().UnixMilli(),
	})
	m.Broadcast("history-updated", hist)
	return res, nil
}
