package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
)

type YtDlpEngine struct {
	paths          RuntimePaths
	nodeRuntimeArg []string
}

func NewYtDlpEngine(paths RuntimePaths) *YtDlpEngine {
	e := &YtDlpEngine{paths: paths}
	e.nodeRuntimeArg = detectNodeJsRuntimeArg()
	return e
}

func detectNodeJsRuntimeArg() []string {
	var candidates []string
	if p, err := exec.LookPath("node.exe"); err == nil && p != "" {
		candidates = append(candidates, p)
	}
	candidates = append(candidates,
		`C:\Program Files\nodejs\node.exe`,
		filepath.Join(os.Getenv("LOCALAPPDATA"), `Programs\nodejs\node.exe`),
	)
	for _, c := range candidates {
		if c != "" {
			if _, err := os.Stat(c); err == nil {
				return []string{"--js-runtimes", "node:" + c}
			}
		}
	}
	return []string{"--js-runtimes", "node"}
}

func (e *YtDlpEngine) runJSON(ctx context.Context, args []string) (map[string]any, error) {
	fullArgs := append(append([]string{}, e.nodeRuntimeArg...), args...)
	cmd := exec.CommandContext(ctx, e.paths.YtdlpPath, fullArgs...)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	cmd.Env = append(os.Environ(), "PYTHONIOENCODING=utf-8")
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = err.Error()
		}
		return nil, fmt.Errorf("%s", msg)
	}
	var parsed map[string]any
	if err := json.Unmarshal(stdout.Bytes(), &parsed); err != nil {
		return nil, fmt.Errorf("failed to parse yt-dlp JSON: %v", err)
	}
	return parsed, nil
}

func buildAudioOptions(durationSec float64) []AudioFormatOption {
	bitrates := []int{320, 256, 192, 128}
	formats := []string{"mp3", "m4a"}
	out := make([]AudioFormatOption, 0, len(bitrates)*len(formats))
	for _, fmtName := range formats {
		for _, br := range bitrates {
			var est int64
			if durationSec > 0 {
				est = int64(math.Round(float64(br*1000) * durationSec / 8.0))
			}
			out = append(out, AudioFormatOption{
				Format:          fmtName,
				Bitrate:         br,
				Label:           fmt.Sprintf("%s • %d kbps", strings.ToUpper(fmtName), br),
				EstimatedBytes:  est,
				IsEstimatedSize: true,
			})
		}
	}
	return out
}

func fallbackVideoKbps(height int) float64 {
	switch {
	case height >= 2160:
		return 18000
	case height >= 1440:
		return 10000
	case height >= 1080:
		return 4500
	case height >= 720:
		return 2500
	case height >= 480:
		return 1100
	case height >= 360:
		return 650
	case height >= 240:
		return 350
	default:
		return 180
	}
}

func jsonFloat(m map[string]any, key string) float64 {
	if m == nil {
		return 0
	}
	v, ok := m[key]
	if !ok || v == nil {
		return 0
	}
	switch n := v.(type) {
	case float64:
		return n
	case int:
		return float64(n)
	case int64:
		return float64(n)
	case string:
		f, _ := strconv.ParseFloat(n, 64)
		return f
	}
	return 0
}

func jsonString(m map[string]any, key string) string {
	if m == nil {
		return ""
	}
	if v, ok := m[key].(string); ok {
		return v
	}
	return ""
}

func extractVideoFormats(raw map[string]any) []VideoFormatOption {
	rawFormats, _ := raw["formats"].([]any)
	duration := jsonFloat(raw, "duration")

	var bestAudioSize int64
	bestAudioExact := false
	var bestAudioRate float64
	for _, rf := range rawFormats {
		fm, ok := rf.(map[string]any)
		if !ok {
			continue
		}
		ac := jsonString(fm, "acodec")
		vc := jsonString(fm, "vcodec")
		if ac != "" && ac != "none" && (vc == "" || vc == "none") {
			rate := jsonFloat(fm, "abr")
			if rate == 0 {
				rate = jsonFloat(fm, "tbr")
			}
			if rate >= bestAudioRate {
				bestAudioRate = rate
				fs := int64(jsonFloat(fm, "filesize"))
				fsa := int64(jsonFloat(fm, "filesize_approx"))
				if fs > 0 {
					bestAudioSize = fs
					bestAudioExact = true
				} else if fsa > 0 {
					bestAudioSize = fsa
					bestAudioExact = false
				} else if duration > 0 && rate > 0 {
					bestAudioSize = int64(math.Round(rate * 1000 * duration / 8.0))
					bestAudioExact = false
				}
			}
		}
	}
	if bestAudioSize == 0 && duration > 0 {
		bestAudioSize = int64(math.Round(128 * 1000 * duration / 8.0))
	}

	byHeight := map[int]VideoFormatOption{}
	for _, rf := range rawFormats {
		fm, ok := rf.(map[string]any)
		if !ok {
			continue
		}
		vc := jsonString(fm, "vcodec")
		if vc == "" || vc == "none" {
			continue
		}
		h := int(jsonFloat(fm, "height"))
		if h <= 0 {
			continue
		}
		ac := jsonString(fm, "acodec")
		hasAudio := ac != "" && ac != "none"
		fid := jsonString(fm, "format_id")
		ext := jsonString(fm, "ext")
		if ext == "" {
			ext = "mp4"
		}
		fps := jsonFloat(fm, "fps")
		tbr := jsonFloat(fm, "tbr")
		vbr := jsonFloat(fm, "vbr")
		if vbr == 0 {
			vbr = tbr
		}
		fs := int64(jsonFloat(fm, "filesize"))
		fsa := int64(jsonFloat(fm, "filesize_approx"))

		var totalSize int64
		isEst := false
		if fs > 0 {
			totalSize = fs
			if !hasAudio {
				totalSize += bestAudioSize
				if !bestAudioExact {
					isEst = true
				}
			}
		} else if fsa > 0 {
			totalSize = fsa
			if !hasAudio {
				totalSize += bestAudioSize
			}
			isEst = true
		} else if duration > 0 {
			kbps := vbr
			if kbps <= 0 {
				kbps = fallbackVideoKbps(h)
			}
			totalSize = int64(math.Round(kbps * 1000 * duration / 8.0))
			if !hasAudio {
				totalSize += bestAudioSize
			}
			isEst = true
		}

		label := fmt.Sprintf("%dp", h)
		if h >= 2160 {
			label = fmt.Sprintf("4K (%dp)", h)
		} else if h >= 1440 {
			label = fmt.Sprintf("2K (%dp)", h)
		}
		if fps >= 50 {
			label += fmt.Sprintf(" %dfps", int(math.Round(fps)))
		}

		selector := fid
		if !hasAudio {
			selector = fmt.Sprintf("%s+bestaudio[ext=m4a]/%s+bestaudio/best[height<=%d]", fid, fid, h)
		}

		opt := VideoFormatOption{
			ID:              selector,
			FormatID:        fid,
			Label:           label,
			Height:          h,
			Width:           int(jsonFloat(fm, "width")),
			Fps:             fps,
			Ext:             ext,
			Vcodec:          vc,
			Acodec:          ac,
			HasAudio:        hasAudio,
			NeedsMerge:      !hasAudio,
			FilesizeBytes:   totalSize,
			FilesizeApprox:  totalSize,
			IsEstimatedSize: isEst,
			Tbr:             tbr,
		}

		existing, exists := byHeight[h]
		if !exists ||
			(opt.Ext == "mp4" && existing.Ext != "mp4") ||
			(opt.Ext == existing.Ext && opt.Tbr > existing.Tbr) {
			byHeight[h] = opt
		}
	}

	list := make([]VideoFormatOption, 0, len(byHeight)+1)
	for _, v := range byHeight {
		list = append(list, v)
	}
	sort.Slice(list, func(i, j int) bool { return list[i].Height > list[j].Height })

	var bestSize int64
	bestEst := true
	bestH := 0
	if len(list) > 0 {
		bestSize = list[0].FilesizeBytes
		bestEst = list[0].IsEstimatedSize
		bestH = list[0].Height
	}
	bestOpt := VideoFormatOption{
		ID:              "bestvideo+bestaudio[ext=m4a]/bestvideo+bestaudio/best",
		FormatID:        "best",
		Label:           "Best Quality",
		Height:          bestH,
		Ext:             "mp4",
		HasAudio:        false,
		NeedsMerge:      true,
		FilesizeBytes:   bestSize,
		FilesizeApprox:  bestSize,
		IsEstimatedSize: bestEst,
		IsBest:          true,
	}
	return append([]VideoFormatOption{bestOpt}, list...)
}

func (e *YtDlpEngine) AnalyzeUrl(ctx context.Context, rawURL string) (*MediaAnalysisResult, *FriendlyError) {
	trimmed := strings.TrimSpace(rawURL)
	if looksLikeDocumentViewerURL(trimmed) {
		return nil, makeDocumentViewerError(trimmed)
	}

	// Quick direct-file probe if URL ends with common file extension
	lower := strings.ToLower(strings.Split(trimmed, "?")[0])
	directExts := []string{".zip", ".rar", ".7z", ".exe", ".msi", ".iso", ".apk", ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".mp3", ".m4a", ".flac", ".wav", ".tar", ".gz", ".bin"}
	isDirectExt := false
	for _, ext := range directExts {
		if strings.HasSuffix(lower, ext) {
			isDirectExt = true
			break
		}
	}
	if isDirectExt {
		probe := probeDirectFile(trimmed, nil)
		if probe.IsDirectFile {
			cat := detectCategoryFromFilename(probe.Filename, probe.ContentType)
			return &MediaAnalysisResult{
				URL:          probe.FinalURL,
				IsDirectFile: true,
				Title:        probe.Filename,
				Extractor:    safeHostname(probe.FinalURL),
				VideoFormats: []VideoFormatOption{},
				AudioOptions: []AudioFormatOption{},
				DirectFileInfo: &DirectFileInfo{
					Filename:      probe.Filename,
					ContentLength: probe.ContentLength,
					ContentType:   probe.ContentType,
					AcceptRanges:  probe.AcceptRanges,
					Category:      cat,
				},
			}, nil
		}
	}

	isPlaylistHint := strings.Contains(trimmed, "list=") && !strings.Contains(trimmed, "watch?v=")
	args := []string{"--dump-single-json", "--no-warnings", "--skip-download"}
	if isPlaylistHint {
		args = append(args, "--flat-playlist")
	} else {
		args = append(args, "--no-playlist")
	}
	args = append(args, trimmed)

	raw, err := e.runJSON(ctx, args)
	if err != nil {
		// Fallback direct-file probe
		probe := probeDirectFile(trimmed, nil)
		if probe.IsDirectFile {
			cat := detectCategoryFromFilename(probe.Filename, probe.ContentType)
			return &MediaAnalysisResult{
				URL:          probe.FinalURL,
				IsDirectFile: true,
				Title:        probe.Filename,
				Extractor:    safeHostname(probe.FinalURL),
				VideoFormats: []VideoFormatOption{},
				AudioOptions: []AudioFormatOption{},
				DirectFileInfo: &DirectFileInfo{
					Filename:      probe.Filename,
					ContentLength: probe.ContentLength,
					ContentType:   probe.ContentType,
					AcceptRanges:  probe.AcceptRanges,
					Category:      cat,
				},
			}, nil
		}
		return nil, mapToFriendlyError(err.Error())
	}

	if entries, ok := raw["entries"].([]any); ok && len(entries) > 0 {
		items := make([]PlaylistEntry, 0, len(entries))
		for i, ent := range entries {
			em, ok := ent.(map[string]any)
			if !ok {
				continue
			}
			u := jsonString(em, "webpage_url")
			if u == "" {
				u = jsonString(em, "url")
			}
			if u != "" && !strings.HasPrefix(u, "http") {
				if id := jsonString(em, "id"); id != "" {
					u = "https://www.youtube.com/watch?v=" + id
				}
			}
			thumb := jsonString(em, "thumbnail")
			if thumb == "" {
				if thumbs, ok := em["thumbnails"].([]any); ok && len(thumbs) > 0 {
					if tm, ok := thumbs[len(thumbs)-1].(map[string]any); ok {
						thumb = jsonString(tm, "url")
					}
				}
			}
			items = append(items, PlaylistEntry{
				ID:        jsonString(em, "id"),
				Index:     i + 1,
				Title:     jsonString(em, "title"),
				URL:       u,
				Duration:  jsonFloat(em, "duration"),
				Thumbnail: thumb,
				Uploader:  jsonString(em, "uploader"),
				Selected:  true,
			})
		}
		return &MediaAnalysisResult{
			URL:           trimmed,
			IsPlaylist:    true,
			Title:         jsonString(raw, "title"),
			Uploader:      jsonString(raw, "uploader"),
			Thumbnail:     jsonString(raw, "thumbnail"),
			Extractor:     jsonString(raw, "extractor_key"),
			WebpageURL:    jsonString(raw, "webpage_url"),
			VideoFormats:  extractVideoFormats(raw),
			AudioOptions:  buildAudioOptions(0),
			PlaylistItems: items,
		}, nil
	}

	dur := jsonFloat(raw, "duration")
	title := jsonString(raw, "title")
	if title == "" {
		title = extractFallbackTitle(trimmed)
	}
	return &MediaAnalysisResult{
		URL:          trimmed,
		IsPlaylist:   false,
		IsDirectFile: false,
		Title:        title,
		Uploader:     jsonString(raw, "uploader"),
		Duration:     dur,
		Thumbnail:    jsonString(raw, "thumbnail"),
		Extractor:    jsonString(raw, "extractor_key"),
		WebpageURL:   jsonString(raw, "webpage_url"),
		VideoFormats: extractVideoFormats(raw),
		AudioOptions: buildAudioOptions(dur),
	}, nil
}

type MediaDownloadCallbacks struct {
	OnProgress func(downloaded, total int64, speed float64, eta int, stage string)
	OnComplete func(outputPath string, totalBytes int64)
	OnError    func(err *FriendlyError)
}

func (e *YtDlpEngine) StartMediaDownload(
	ctx context.Context,
	task DownloadTask,
	speedLimitKBps int,
	deletePartialOnCancel *atomic.Bool,
	cb MediaDownloadCallbacks,
) {
	if looksLikeDocumentViewerURL(task.URL) {
		cb.OnError(makeDocumentViewerError(task.URL))
		return
	}
	_ = ensureDir(task.DestinationDir)

	baseName := sanitizeFilename(task.Title, 110)
	if baseName == "" || baseName == "watch" {
		baseName = "%(title).110B"
	}

	runAttempt := func(attempt int) (string, int64, string, bool) {
		outTemplate := filepath.Join(task.DestinationDir, baseName+".%(ext)s")
		args := append([]string{}, e.nodeRuntimeArg...)
		args = append(args,
			"--newline",
			"--progress",
			"--no-quiet",
			"--progress-delta", "0.1",
			"--progress-template", "download:MZ_PROG|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s",
			"--print", "after_move:MZ_FINAL_PATH:%(filepath)s",
			"--ffmpeg-location", e.paths.BinDir,
			"--continue",
			"--no-part",
			"--no-playlist",
			"--retries", "5",
			"--fragment-retries", "5",
			"--concurrent-fragments", "4",
			"-o", outTemplate,
		)
		// Actually keep .part files so pause/resume works cleanly! Remove --no-part:
		filtered := make([]string, 0, len(args))
		for _, a := range args {
			if a != "--no-part" {
				filtered = append(filtered, a)
			}
		}
		args = filtered

		if speedLimitKBps > 0 {
			args = append(args, "--limit-rate", fmt.Sprintf("%dK", speedLimitKBps))
		}
		if task.Mode == "audio" {
			afmt := task.AudioFormat
			if afmt == "" {
				afmt = "mp3"
			}
			abr := task.AudioBitrate
			if abr <= 0 {
				abr = 192
			}
			args = append(args,
				"-f", "bestaudio[ext=m4a]/bestaudio/best",
				"-x",
				"--audio-format", afmt,
				"--audio-quality", fmt.Sprintf("%dK", abr),
				"--embed-thumbnail",
				"--add-metadata",
			)
		} else {
			fmtSelector := task.VideoFormatID
			if fmtSelector == "" || fmtSelector == "best" {
				fmtSelector = "bestvideo+bestaudio[ext=m4a]/bestvideo+bestaudio/best"
			}
			args = append(args,
				"-f", fmtSelector,
				"--merge-output-format", "mp4",
			)
		}
		args = append(args, task.URL)

		cmd := exec.CommandContext(ctx, e.paths.YtdlpPath, args...)
		cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
		cmd.Env = append(os.Environ(), "PYTHONIOENCODING=utf-8")

		stdoutPipe, err := cmd.StdoutPipe()
		if err != nil {
			return "", 0, err.Error(), false
		}
		stderrPipe, err := cmd.StderrPipe()
		if err != nil {
			return "", 0, err.Error(), false
		}

		if err := cmd.Start(); err != nil {
			return "", 0, err.Error(), false
		}

		var finalPath string
		var stderrLines []string
		var lastDownloaded atomic.Int64
		var lastTotal atomic.Int64
		if task.TotalBytes > 0 {
			lastTotal.Store(task.TotalBytes)
		}
		stage := "video"
		if task.Mode == "audio" {
			stage = "audio"
		}

		// Background .part file size poller every 150ms for smooth byte progress between yt-dlp lines
		pollDone := make(chan struct{})
		go func() {
			t := time.NewTicker(150 * time.Millisecond)
			defer t.Stop()
			for {
				select {
				case <-pollDone:
					return
				case <-t.C:
					entries, err := os.ReadDir(task.DestinationDir)
					if err != nil {
						continue
					}
					var partSum int64
					for _, de := range entries {
						name := de.Name()
						if strings.HasSuffix(name, ".part") && (baseName == "%(title).110B" || strings.HasPrefix(name, baseName)) {
							if info, err := de.Info(); err == nil {
								partSum += info.Size()
							}
						}
					}
					if partSum > lastDownloaded.Load() {
						lastDownloaded.Store(partSum)
						if cb.OnProgress != nil {
							cb.OnProgress(partSum, lastTotal.Load(), 0, 0, stage)
						}
					}
				}
			}
		}()

		// Read stderr concurrently
		stderrDone := make(chan struct{})
		go func() {
			defer close(stderrDone)
			sc := bufio.NewScanner(stderrPipe)
			sc.Buffer(make([]byte, 64*1024), 512*1024)
			for sc.Scan() {
				line := strings.TrimSpace(sc.Text())
				if line != "" {
					stderrLines = append(stderrLines, line)
					if len(stderrLines) > 30 {
						stderrLines = stderrLines[len(stderrLines)-30:]
					}
				}
			}
		}()

		// Stream stdout line by line
		sc := bufio.NewScanner(stdoutPipe)
		sc.Buffer(make([]byte, 64*1024), 512*1024)
		for sc.Scan() {
			line := strings.TrimSpace(sc.Text())
			if strings.HasPrefix(line, "MZ_FINAL_PATH:") {
				finalPath = strings.TrimSpace(strings.TrimPrefix(line, "MZ_FINAL_PATH:"))
				continue
			}
			if strings.HasPrefix(line, "[Merger]") || strings.Contains(line, "Merging formats") {
				stage = "merging"
				if cb.OnProgress != nil {
					cb.OnProgress(lastDownloaded.Load(), lastTotal.Load(), 0, 0, "merging")
				}
				continue
			}
			if strings.HasPrefix(line, "[ExtractAudio]") || strings.Contains(line, "Destination:") && strings.HasSuffix(line, ".mp3") {
				if task.Mode == "audio" {
					stage = "converting"
					if cb.OnProgress != nil {
						cb.OnProgress(lastDownloaded.Load(), lastTotal.Load(), 0, 0, "converting")
					}
				}
				continue
			}
			if strings.HasPrefix(line, "MZ_PROG|") {
				parts := strings.Split(line, "|")
				if len(parts) >= 6 {
					dl, _ := strconv.ParseInt(parts[1], 10, 64)
					tot, _ := strconv.ParseInt(parts[2], 10, 64)
					est, _ := strconv.ParseInt(parts[3], 10, 64)
					spd, _ := strconv.ParseFloat(parts[4], 64)
					etaF, _ := strconv.ParseFloat(parts[5], 64)
					if tot <= 0 {
						tot = est
					}
					if tot > 0 {
						lastTotal.Store(tot)
					}
					if dl > 0 {
						lastDownloaded.Store(dl)
					}
					if cb.OnProgress != nil {
						cb.OnProgress(lastDownloaded.Load(), lastTotal.Load(), spd, int(math.Round(etaF)), stage)
					}
				}
			}
		}

		waitErr := cmd.Wait()
		close(pollDone)
		<-stderrDone

		if ctx.Err() != nil {
			if deletePartialOnCancel.Load() && baseName != "%(title).110B" {
				if entries, err := os.ReadDir(task.DestinationDir); err == nil {
					for _, de := range entries {
						if strings.HasPrefix(de.Name(), baseName) && (strings.HasSuffix(de.Name(), ".part") || strings.Contains(de.Name(), ".f")) {
							_ = os.Remove(filepath.Join(task.DestinationDir, de.Name()))
						}
					}
				}
			}
			return "", 0, "", false
		}

		if waitErr != nil {
			errText := strings.Join(stderrLines, "\n")
			if errText == "" {
				errText = waitErr.Error()
			}
			lowerErr := strings.ToLower(errText)
			shouldRetry403 := attempt == 0 && (strings.Contains(lowerErr, "403") || strings.Contains(lowerErr, "forbidden") || strings.Contains(lowerErr, "expired"))
			return "", 0, errText, shouldRetry403
		}

		// Verify final file exists on disk with size > 0
		if finalPath != "" {
			if st, err := os.Stat(finalPath); err == nil && st.Size() > 0 {
				return finalPath, st.Size(), "", false
			}
		}
		return "", 0, "final output file was not found on disk after download", false
	}

	outPath, size, errText, retry403 := runAttempt(0)
	if retry403 && ctx.Err() == nil {
		time.Sleep(1200 * time.Millisecond)
		outPath, size, errText, _ = runAttempt(1)
	}
	if ctx.Err() != nil {
		return
	}
	if errText != "" || outPath == "" || size <= 0 {
		cb.OnError(mapToFriendlyError(errText))
		return
	}
	cb.OnComplete(outPath, size)
}

func (e *YtDlpEngine) SearchMedia(ctx context.Context, query, source string, limit int) ([]SearchResultItem, error) {
	if limit <= 0 {
		limit = 16
	}
	q := strings.TrimSpace(query)
	if q == "" {
		return []SearchResultItem{}, nil
	}
	searchExpr := fmt.Sprintf("ytsearch%d:%s", limit, q)
	if strings.HasPrefix(q, "http://") || strings.HasPrefix(q, "https://") {
		searchExpr = q
	} else if source == "playlist" {
		searchExpr = fmt.Sprintf("ytsearch%d:%s playlist", limit, q)
	}

	raw, err := e.runJSON(ctx, []string{"--dump-single-json", "--flat-playlist", "--no-warnings", searchExpr})
	if err != nil {
		return nil, err
	}
	entries, _ := raw["entries"].([]any)
	results := make([]SearchResultItem, 0, len(entries))
	for _, ent := range entries {
		em, ok := ent.(map[string]any)
		if !ok {
			continue
		}
		id := jsonString(em, "id")
		u := jsonString(em, "webpage_url")
		if u == "" {
			u = jsonString(em, "url")
		}
		if u != "" && !strings.HasPrefix(u, "http") && id != "" {
			u = "https://www.youtube.com/watch?v=" + id
		}
		if u == "" {
			continue
		}
		thumb := jsonString(em, "thumbnail")
		if thumb == "" {
			if thumbs, ok := em["thumbnails"].([]any); ok && len(thumbs) > 0 {
				if tm, ok := thumbs[len(thumbs)-1].(map[string]any); ok {
					thumb = jsonString(tm, "url")
				}
			}
		}
		results = append(results, SearchResultItem{
			ID:         id,
			Title:      jsonString(em, "title"),
			URL:        u,
			Thumbnail:  thumb,
			Channel:    jsonString(em, "channel"),
			Duration:   jsonFloat(em, "duration"),
			ViewCount:  int64(jsonFloat(em, "view_count")),
			IsPlaylist: strings.Contains(u, "list="),
			Source:     "youtube",
		})
	}
	return results, nil
}

func (e *YtDlpEngine) GetRelatedMedia(ctx context.Context, videoURL, title string) []SearchResultItem {
	q := strings.TrimSpace(title)
	if q == "" {
		return []SearchResultItem{}
	}
	items, err := e.SearchMedia(ctx, q, "youtube", 10)
	if err != nil {
		return []SearchResultItem{}
	}
	out := make([]SearchResultItem, 0, len(items))
	for _, it := range items {
		if it.URL != videoURL {
			out = append(out, it)
		}
	}
	return out
}

func (e *YtDlpEngine) GetVersion() string {
	cmd := exec.Command(e.paths.YtdlpPath, "--version")
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	out, err := cmd.Output()
	if err != nil {
		return "unknown"
	}
	return strings.TrimSpace(string(out))
}

func (e *YtDlpEngine) UpdateYtdlp() (bool, string, string) {
	cmd := exec.Command(e.paths.YtdlpPath, "-U")
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	out, err := cmd.CombinedOutput()
	ver := e.GetVersion()
	return err == nil, strings.TrimSpace(string(out)), ver
}
