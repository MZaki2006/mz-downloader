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
	OnProgress         func(downloaded, total int64, totalApprox bool, speed float64, eta int, stage string)
	OnComplete         func(outputPath string, totalBytes int64)
	OnError            func(err *FriendlyError)
	OnErrorWithKeptFile func(keptPath string, keptBytes int64, err *FriendlyError)
}

type ytStreamProgress struct {
	downloaded int64
	total      int64
	approx     bool
	kind       string
}

func parseYtInt(s string) int64 {
	s = strings.TrimSpace(s)
	if s == "" || s == "NA" || s == "None" {
		return 0
	}
	if v, err := strconv.ParseInt(s, 10, 64); err == nil && v > 0 {
		return v
	}
	if f, err := strconv.ParseFloat(s, 64); err == nil && f > 0 {
		return int64(math.Round(f))
	}
	return 0
}

func parseYtFloat(s string) float64 {
	s = strings.TrimSpace(s)
	if s == "" || s == "NA" || s == "None" {
		return 0
	}
	if f, err := strconv.ParseFloat(s, 64); err == nil && f > 0 && !math.IsNaN(f) && !math.IsInf(f, 0) {
		return f
	}
	return 0
}

func estimateStreamSize(fs, fsApprox int64, tbrKbps, durationSec float64) (int64, bool) {
	if fs > 0 {
		return fs, false
	}
	if fsApprox > 0 {
		return fsApprox, true
	}
	if tbrKbps > 0 && durationSec > 0 {
		est := int64(math.Round((tbrKbps * 1000.0 / 8.0) * durationSec))
		if est > 0 {
			return est, true
		}
	}
	return 0, true
}

func isSidecarFile(filename string) bool {
	ext := strings.ToLower(filepath.Ext(strings.TrimSpace(filename)))
	switch ext {
	case ".webp", ".jpg", ".jpeg", ".png", ".gif", ".vtt", ".srt", ".ass", ".lrc", ".json", ".description":
		return true
	}
	return false
}

func findOutputFileOnDisk(finalPath, destDir, baseName, mode, expectedExt string, runStart time.Time) (string, int64) {
	expectedExt = strings.TrimPrefix(strings.ToLower(strings.TrimSpace(expectedExt)), ".")
	for attempt := 0; attempt < 4; attempt++ {
		if attempt > 0 {
			time.Sleep(250 * time.Millisecond)
		}
		// 1. Direct path reported by yt-dlp
		if fp := strings.Trim(strings.TrimSpace(finalPath), `"`); fp != "" && fp != "NA" {
			if st, err := os.Stat(fp); err == nil && !st.IsDir() && st.Size() > 0 {
				return fp, st.Size()
			}
		}
		// 2. Exact expected UTF-8 path (handles Arabic/Unicode titles even if stdout codepage mangled finalPath)
		if destDir != "" && baseName != "" && baseName != "%(title).110B" && expectedExt != "" {
			cand := filepath.Join(destDir, baseName+"."+expectedExt)
			if st, err := os.Stat(cand); err == nil && !st.IsDir() && st.Size() > 0 {
				return cand, st.Size()
			}
		}
		// 3. Scan destination directory for matching non-temp output file
		if destDir != "" {
			entries, err := os.ReadDir(destDir)
			if err == nil {
				var bestPath string
				var bestSize int64
				var bestMod time.Time
				bestExactExt := false
				cutoff := runStart.Add(-3 * time.Second)
				for _, de := range entries {
					if de.IsDir() {
						continue
					}
					name := de.Name()
					lower := strings.ToLower(name)
					if strings.HasSuffix(lower, ".part") || strings.HasSuffix(lower, ".ytdl") || strings.HasSuffix(lower, ".mzpart") || strings.HasSuffix(lower, ".mzmeta.json") || isSidecarFile(name) {
						continue
					}
					ext := strings.TrimPrefix(strings.ToLower(filepath.Ext(name)), ".")
					if ext == "" {
						continue
					}
					info, err := de.Info()
					if err != nil || info.Size() <= 0 {
						continue
					}
					nameMatch := baseName != "" && baseName != "%(title).110B" && strings.HasPrefix(name, baseName)
					recentMatch := !info.ModTime().Before(cutoff)
					if !nameMatch && !recentMatch {
						continue
					}
					isExact := expectedExt != "" && ext == expectedExt
					if !isExact && mode == "audio" {
						switch ext {
						case "mp3", "m4a", "wav", "flac", "opus", "ogg", "aac":
						default:
							continue
						}
					} else if !isExact && mode != "audio" {
						switch ext {
						case "mp4", "mkv", "webm", "mov", "avi":
						default:
							continue
						}
					}
					if bestPath == "" || (isExact && !bestExactExt) || (isExact == bestExactExt && info.ModTime().After(bestMod)) {
						bestPath = filepath.Join(destDir, name)
						bestSize = info.Size()
						bestMod = info.ModTime()
						bestExactExt = isExact
					}
				}
				if bestPath != "" {
					return bestPath, bestSize
				}
			}
		}
	}
	return "", 0
}

func findOriginalAudioFile(destDir, baseName string, runStart time.Time) (string, int64) {
	if destDir == "" {
		return "", 0
	}
	sourceExts := []string{"m4a", "webm", "opus", "ogg", "aac", "mp4"}
	if baseName != "" && baseName != "%(title).110B" {
		for _, ext := range sourceExts {
			cand := filepath.Join(destDir, baseName+"."+ext)
			if st, err := os.Stat(cand); err == nil && !st.IsDir() && st.Size() > 0 {
				return cand, st.Size()
			}
		}
	}
	entries, err := os.ReadDir(destDir)
	if err != nil {
		return "", 0
	}
	cutoff := runStart.Add(-3 * time.Second)
	for _, de := range entries {
		if de.IsDir() {
			continue
		}
		name := de.Name()
		ext := strings.TrimPrefix(strings.ToLower(filepath.Ext(name)), ".")
		isSrc := false
		for _, se := range sourceExts {
			if ext == se {
				isSrc = true
				break
			}
		}
		if !isSrc {
			continue
		}
		info, err := de.Info()
		if err != nil || info.Size() <= 0 || info.ModTime().Before(cutoff) {
			continue
		}
		return filepath.Join(destDir, name), info.Size()
	}
	return "", 0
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

	expectedExt := "mp4"
	if task.Mode == "audio" {
		expectedExt = strings.ToLower(strings.TrimSpace(task.AudioFormat))
		if expectedExt == "" {
			expectedExt = "mp3"
		}
	}

	supportsThumbEmbed := func(ext string) bool {
		switch ext {
		case "mp3", "m4a", "flac", "opus":
			return true
		}
		return false
	}

	runStart := time.Now()

	runAttempt := func(attempt int, embedThumb bool) (string, int64, string, bool, bool) {
		if ctx.Err() != nil {
			return "", 0, "", false, false
		}
		outTemplate := filepath.Join(task.DestinationDir, baseName+".%(ext)s")
		args := append([]string{}, e.nodeRuntimeArg...)
		args = append(args,
			"--no-simulate",
			"--newline",
			"--progress",
			"--no-quiet",
			"--progress-delta", "0.25",
			"--print", "before_dl:MZ_META|%(duration)s|%(filesize)s|%(filesize_approx)s|%(tbr)s|%(requested_formats.0.format_id)s|%(requested_formats.0.filesize)s|%(requested_formats.0.filesize_approx)s|%(requested_formats.0.tbr)s|%(requested_formats.1.format_id)s|%(requested_formats.1.filesize)s|%(requested_formats.1.filesize_approx)s|%(requested_formats.1.tbr)s",
			"--progress-template", "download:MZ_PROG|%(info.format_id)s|%(progress.filename)s|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s|%(info.vcodec)s|%(info.acodec)s",
			"--print", "after_move:MZ_FINAL_PATH:%(filepath)s",
			"--ffmpeg-location", e.paths.BinDir,
			"--continue",
			"--no-playlist",
			"--retries", "5",
			"--fragment-retries", "5",
			"--concurrent-fragments", "4",
			"-o", outTemplate,
		)

		if speedLimitKBps > 0 {
			args = append(args, "--limit-rate", fmt.Sprintf("%dK", speedLimitKBps))
		}
		if task.Mode == "audio" {
			afmt := expectedExt
			abr := task.AudioBitrate
			if abr <= 0 {
				abr = 192
			}
			args = append(args,
				"-f", "bestaudio[ext=m4a]/bestaudio/best",
				"-x",
				"--audio-format", afmt,
				"--audio-quality", fmt.Sprintf("%dK", abr),
				"--add-metadata",
			)
			if embedThumb && supportsThumbEmbed(afmt) {
				args = append(args, "--embed-thumbnail")
			}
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

		cmd := exec.Command(e.paths.YtdlpPath, args...)
		cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
		cmd.Env = append(os.Environ(), "PYTHONUTF8=1", "PYTHONIOENCODING=utf-8")

		stdoutPipe, err := cmd.StdoutPipe()
		if err != nil {
			return "", 0, err.Error(), false, false
		}
		stderrPipe, err := cmd.StderrPipe()
		if err != nil {
			return "", 0, err.Error(), false, false
		}

		if err := cmd.Start(); err != nil {
			return "", 0, err.Error(), false, false
		}

		// Watch context cancellation and kill the ENTIRE Windows process tree (yt-dlp bootloader + child + ffmpeg)
		procDone := make(chan struct{})
		go func() {
			select {
			case <-ctx.Done():
				if cmd.Process != nil {
					killProcessTree(cmd.Process.Pid)
				}
			case <-procDone:
			}
		}()

		var finalPath string
		var stderrLines []string
		streams := map[string]*ytStreamProgress{}
		stage := "video"
		if task.Mode == "audio" {
			stage = "audio"
		}

		computeCombined := func() (int64, int64, bool) {
			var sumDl int64
			var sumTot int64
			allHaveTotal := len(streams) > 0
			anyApprox := false
			for _, st := range streams {
				sumDl += st.downloaded
				if st.total <= 0 {
					allHaveTotal = false
				} else {
					sumTot += st.total
					if st.approx {
						anyApprox = true
					}
				}
			}
			if !allHaveTotal {
				if task.TotalBytes > 0 && task.TotalBytes >= sumDl {
					sumTot = task.TotalBytes
					anyApprox = true
				} else {
					sumTot = 0
					anyApprox = true
				}
			} else if sumTot < sumDl {
				sumTot = sumDl
				anyApprox = true
			}
			return sumDl, sumTot, anyApprox
		}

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
			if ctx.Err() != nil {
				break
			}
			line := strings.TrimSpace(sc.Text())
			if strings.HasPrefix(line, "MZ_FINAL_PATH:") {
				finalPath = strings.TrimSpace(strings.TrimPrefix(line, "MZ_FINAL_PATH:"))
				continue
			}
			if strings.HasPrefix(line, "MZ_META|") {
				parts := strings.Split(line, "|")
				if len(parts) >= 13 {
					dur := parseYtFloat(parts[1])
					if dur <= 0 {
						dur = task.Duration
					}
					topFs := parseYtInt(parts[2])
					topApprox := parseYtInt(parts[3])
					topTbr := parseYtFloat(parts[4])

					id0 := strings.TrimSpace(parts[5])
					fs0 := parseYtInt(parts[6])
					approx0 := parseYtInt(parts[7])
					tbr0 := parseYtFloat(parts[8])

					id1 := strings.TrimSpace(parts[9])
					fs1 := parseYtInt(parts[10])
					approx1 := parseYtInt(parts[11])
					tbr1 := parseYtFloat(parts[12])

					if id0 != "" && id0 != "NA" && id0 != "None" {
						sz0, ap0 := estimateStreamSize(fs0, approx0, tbr0, dur)
						k0 := "video"
						if task.Mode == "audio" {
							k0 = "audio"
						}
						streams[id0] = &ytStreamProgress{total: sz0, approx: ap0, kind: k0}
						if id1 != "" && id1 != "NA" && id1 != "None" && id1 != id0 {
							sz1, ap1 := estimateStreamSize(fs1, approx1, tbr1, dur)
							streams[id1] = &ytStreamProgress{total: sz1, approx: ap1, kind: "audio"}
						}
					} else {
						sz, ap := estimateStreamSize(topFs, topApprox, topTbr, dur)
						if sz > 0 {
							streams["_single"] = &ytStreamProgress{total: sz, approx: ap, kind: stage}
						}
					}
					dl, tot, ap := computeCombined()
					if tot > 0 && cb.OnProgress != nil {
						cb.OnProgress(dl, tot, ap, 0, 0, stage)
					}
				}
				continue
			}
			if strings.HasPrefix(line, "[Merger]") || strings.Contains(line, "Merging formats") {
				stage = "merging"
				dl, tot, ap := computeCombined()
				if cb.OnProgress != nil {
					cb.OnProgress(dl, tot, ap, 0, 0, "merging")
				}
				continue
			}
			if strings.HasPrefix(line, "[ExtractAudio]") || (strings.Contains(line, "Destination:") && strings.HasSuffix(strings.ToLower(line), ".mp3")) {
				if task.Mode == "audio" {
					stage = "converting"
					dl, tot, ap := computeCombined()
					if cb.OnProgress != nil {
						cb.OnProgress(dl, tot, ap, 0, 0, "converting")
					}
				}
				continue
			}
			if strings.HasPrefix(line, "MZ_PROG|") {
				parts := strings.Split(line, "|")
				if len(parts) >= 10 {
					fmtID := strings.TrimSpace(parts[1])
					progFile := strings.TrimSpace(parts[2])
					if isSidecarFile(progFile) {
						continue
					}
					dl := parseYtInt(parts[3])
					tot := parseYtInt(parts[4])
					est := parseYtInt(parts[5])
					spd := parseYtFloat(parts[6])
					vcodec := strings.ToLower(strings.TrimSpace(parts[8]))
					acodec := strings.ToLower(strings.TrimSpace(parts[9]))

					key := fmtID
					if key == "" || key == "NA" || key == "None" {
						if progFile != "" && progFile != "NA" {
							key = filepath.Base(progFile)
						} else {
							key = "_single"
						}
					}
					// If we pre-registered "_single" and now have a real format_id, migrate it cleanly
					if key != "_single" && len(streams) == 1 {
						if single, ok := streams["_single"]; ok {
							streams[key] = single
							delete(streams, "_single")
						}
					}

					streamKind := "video"
					if task.Mode == "audio" || (vcodec == "none" && acodec != "" && acodec != "none") {
						streamKind = "audio"
					}
					stage = streamKind

					st, ok := streams[key]
					if !ok {
						st = &ytStreamProgress{kind: streamKind}
						streams[key] = st
					}
					if dl > st.downloaded {
						st.downloaded = dl
					}
					if tot > 0 {
						st.total = tot
						st.approx = false
					} else if est > 0 && st.total <= 0 {
						st.total = est
						st.approx = true
					}
					if st.total > 0 && st.downloaded > st.total {
						st.total = st.downloaded
						st.approx = true
					}

					sumDl, sumTot, anyApprox := computeCombined()
					etaSec := 0
					if sumTot > sumDl && spd > 0 {
						etaSec = int(math.Round(float64(sumTot-sumDl) / spd))
					}
					if cb.OnProgress != nil {
						cb.OnProgress(sumDl, sumTot, anyApprox, spd, etaSec, stage)
					}
				}
			}
		}

		waitErr := cmd.Wait()
		close(procDone)
		<-stderrDone

		if ctx.Err() != nil {
			if deletePartialOnCancel.Load() {
				cleanupTaskPartials(task)
			}
			return "", 0, "", false, false
		}

		if waitErr != nil {
			errText := strings.Join(stderrLines, "\n")
			if errText == "" {
				errText = waitErr.Error()
			}
			lowerErr := strings.ToLower(errText)

			// If thumbnail/metadata embedding failed AFTER conversion already produced the target file, keep it and succeed!
			if task.Mode == "audio" && (strings.Contains(lowerErr, "thumbnail") || strings.Contains(lowerErr, "metadata") || strings.Contains(lowerErr, "mutagen") || strings.Contains(lowerErr, "atomicparsley")) {
				if fp, sz := findOutputFileOnDisk(finalPath, task.DestinationDir, baseName, task.Mode, expectedExt, runStart); fp != "" && sz > 0 && strings.EqualFold(strings.TrimPrefix(filepath.Ext(fp), "."), expectedExt) {
					return fp, sz, "", false, false
				}
				if embedThumb {
					return "", 0, errText, false, true
				}
			}

			shouldRetry403 := attempt == 0 && (strings.Contains(lowerErr, "403") || strings.Contains(lowerErr, "forbidden") || strings.Contains(lowerErr, "expired"))
			return "", 0, errText, shouldRetry403, false
		}

		// Verify final file exists on disk with size > 0 (handles UTF-8/Arabic paths reliably)
		if fp, sz := findOutputFileOnDisk(finalPath, task.DestinationDir, baseName, task.Mode, expectedExt, runStart); fp != "" && sz > 0 {
			return fp, sz, "", false, false
		}
		errDetail := "OUTPUT_FILE_MISSING: final output file could not be verified on disk after download"
		if len(stderrLines) > 0 {
			errDetail += "\n" + strings.Join(stderrLines, "\n")
		}
		return "", 0, errDetail, false, false
	}

	outPath, size, errText, retry403, retryNoThumb := runAttempt(0, true)
	if retryNoThumb && ctx.Err() == nil {
		outPath, size, errText, _, _ = runAttempt(1, false)
	} else if retry403 && ctx.Err() == nil {
		time.Sleep(1200 * time.Millisecond)
		outPath, size, errText, _, _ = runAttempt(1, true)
	}
	if ctx.Err() != nil {
		return
	}
	if errText != "" || outPath == "" || size <= 0 {
		// If audio conversion genuinely failed, check if the downloaded source audio is still on disk and keep it!
		if task.Mode == "audio" {
			if keptPath, keptSize := findOriginalAudioFile(task.DestinationDir, baseName, runStart); keptPath != "" && keptSize > 0 {
				if cb.OnErrorWithKeptFile != nil {
					cb.OnErrorWithKeptFile(keptPath, keptSize, mapToFriendlyError("AUDIO_CONVERSION_KEPT: "+errText))
					return
				}
			}
			if !strings.HasPrefix(errText, "OUTPUT_FILE_MISSING:") {
				errText = "AUDIO_CONVERSION_FAILED: " + errText
			}
		}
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
