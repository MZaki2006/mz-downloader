package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type DirectProbeResult struct {
	IsDirectFile  bool
	Filename      string
	ContentLength int64
	ContentType   string
	AcceptRanges  bool
	FinalURL      string
}

type SegmentState struct {
	Index      int   `json:"index"`
	Start      int64 `json:"start"`
	End        int64 `json:"end"`
	Downloaded int64 `json:"downloaded"`
	Completed  bool  `json:"completed"`
}

type DirectMeta struct {
	URL         string         `json:"url"`
	TotalBytes  int64          `json:"totalBytes"`
	Connections int            `json:"connections"`
	Segments    []SegmentState `json:"segments"`
}

var crTotalRe = regexp.MustCompile(`/(\d+)$`)

func newHTTPClient(timeout time.Duration) *http.Client {
	return &http.Client{
		Timeout: timeout,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 10 {
				return fmt.Errorf("too many redirects")
			}
			// Preserve headers across redirects
			for k, v := range via[0].Header {
				if _, ok := req.Header[k]; !ok {
					req.Header[k] = v
				}
			}
			return nil
		},
	}
}

func probeDirectFile(rawURL string, headers map[string]string) DirectProbeResult {
	client := newHTTPClient(12 * time.Second)
	doProbe := func(method string, rangeHeader string) (*http.Response, error) {
		req, err := http.NewRequest(method, rawURL, nil)
		if err != nil {
			return nil, err
		}
		req.Header.Set("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) MZDownloader/1.1")
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		if rangeHeader != "" {
			req.Header.Set("Range", rangeHeader)
		}
		return client.Do(req)
	}

	resp, err := doProbe("HEAD", "")
	if err != nil || resp.StatusCode >= 400 {
		if resp != nil {
			resp.Body.Close()
		}
		resp, err = doProbe("GET", "bytes=0-0")
	}
	if err != nil || resp == nil {
		return DirectProbeResult{IsDirectFile: false, Filename: sanitizeFilename(extractFallbackTitle(rawURL), 140), FinalURL: rawURL}
	}
	defer resp.Body.Close()

	ct := strings.ToLower(resp.Header.Get("Content-Type"))
	cd := resp.Header.Get("Content-Disposition")
	var contentLen int64
	if cr := resp.Header.Get("Content-Range"); cr != "" {
		if m := crTotalRe.FindStringSubmatch(cr); len(m) == 2 {
			contentLen, _ = strconv.ParseInt(m[1], 10, 64)
		}
	} else if cl := resp.Header.Get("Content-Length"); cl != "" {
		contentLen, _ = strconv.ParseInt(cl, 10, 64)
	}

	acceptRanges := strings.EqualFold(resp.Header.Get("Accept-Ranges"), "bytes") || resp.StatusCode == 206
	isHTML := strings.Contains(ct, "text/html") || strings.Contains(ct, "application/xhtml")
	isAttachment := strings.Contains(strings.ToLower(cd), "attachment")
	isBinaryOrMedia := !isHTML && resp.StatusCode >= 200 && resp.StatusCode < 300 && (isAttachment ||
		strings.HasPrefix(ct, "application/") ||
		strings.HasPrefix(ct, "video/") ||
		strings.HasPrefix(ct, "audio/") ||
		strings.HasPrefix(ct, "image/") ||
		strings.Contains(ct, "text/plain") ||
		strings.Contains(ct, "text/csv"))

	filename := resolveBestFilename("", cd, rawURL, resp.Request.URL.String(), ct)

	return DirectProbeResult{
		IsDirectFile:  isBinaryOrMedia,
		Filename:      filename,
		ContentLength: contentLen,
		ContentType:   ct,
		AcceptRanges:  acceptRanges,
		FinalURL:      resp.Request.URL.String(),
	}
}

func verifyPdfFile(filePath string) error {
	f, err := os.Open(filePath)
	if err != nil {
		return err
	}
	defer f.Close()
	buf := make([]byte, 512)
	n, _ := f.Read(buf)
	head := string(buf[:n])
	lower := strings.ToLower(strings.TrimSpace(head))
	if strings.Contains(head, "%PDF-") {
		return nil
	}
	if strings.HasPrefix(lower, "<!doctype") || strings.HasPrefix(lower, "<html") || strings.Contains(lower, "<head") {
		return fmt.Errorf("INVALID_PDF_HTML: server returned HTML login/error page instead of PDF")
	}
	return fmt.Errorf("INVALID_PDF_HTML: file header is not a valid PDF")
}

type DirectCallbacks struct {
	OnProgress func(downloaded, total int64, speed float64, connections int)
	OnComplete func(outputPath string, totalBytes int64)
	OnError    func(err error)
}

func runDirectDownload(
	ctx context.Context,
	task DownloadTask,
	connections int,
	speedLimitKBps int,
	deletePartialOnCancel *atomic.Bool,
	cb DirectCallbacks,
) {
	if connections <= 0 {
		connections = 8
	}
	if connections > 16 {
		connections = 16
	}
	_ = ensureDir(task.DestinationDir)

	probe := probeDirectFile(task.URL, task.Headers)
	finalURL := probe.FinalURL
	if finalURL == "" {
		finalURL = task.URL
	}
	filename := task.Filename
	if filename == "" || looksLikeOpaqueFilename(filename) || (!hasPlausibleExtension(filename) && hasPlausibleExtension(probe.Filename)) {
		filename = resolveBestFilename(task.Filename, "", task.URL, finalURL, probe.ContentType)
		if probe.Filename != "" && !looksLikeOpaqueFilename(probe.Filename) {
			filename = probe.Filename
		}
	}
	filename = sanitizeFilename(filename, 140)
	finalPath := task.OutputPath
	if finalPath == "" {
		finalPath = ensureUniqueFilePath(task.DestinationDir, filename, task.OverwriteExisting)
	}
	partPath := finalPath + ".mzpart"
	metaPath := finalPath + ".mzmeta.json"

	totalBytes := probe.ContentLength
	if totalBytes <= 0 && task.TotalBytes > 0 {
		totalBytes = task.TotalBytes
	}

	cleanupPartials := func() {
		if deletePartialOnCancel.Load() {
			_ = os.Remove(partPath)
			_ = os.Remove(metaPath)
		}
	}

	// Decide single-stream vs segmented multi-connection
	useSegmented := probe.AcceptRanges && totalBytes >= 512*1024 && connections > 1

	var downloaded atomic.Int64
	startTime := time.Now()
	var lastBytes int64
	lastTick := time.Now()
	var smoothedSpeed float64

	reportProgress := func(activeConns int) {
		now := time.Now()
		dt := now.Sub(lastTick).Seconds()
		cur := downloaded.Load()
		if dt >= 0.15 {
			inst := float64(cur-lastBytes) / dt
			if inst < 0 {
				inst = 0
			}
			if smoothedSpeed == 0 {
				smoothedSpeed = inst
			} else {
				smoothedSpeed = smoothedSpeed*0.65 + inst*0.35
			}
			lastBytes = cur
			lastTick = now
			if cb.OnProgress != nil {
				cb.OnProgress(cur, totalBytes, smoothedSpeed, activeConns)
			}
		}
	}

	if !useSegmented {
		// Single stream with Range resume if .mzpart exists
		var existingSize int64
		if st, err := os.Stat(partPath); err == nil {
			existingSize = st.Size()
		}
		downloaded.Store(existingSize)
		lastBytes = existingSize

		req, err := http.NewRequestWithContext(ctx, "GET", finalURL, nil)
		if err != nil {
			cb.OnError(err)
			return
		}
		req.Header.Set("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) MZDownloader/1.1")
		for k, v := range task.Headers {
			req.Header.Set(k, v)
		}
		if existingSize > 0 && probe.AcceptRanges {
			req.Header.Set("Range", fmt.Sprintf("bytes=%d-", existingSize))
		}

		client := newHTTPClient(0)
		resp, err := client.Do(req)
		if err != nil {
			if ctx.Err() != nil {
				cleanupPartials()
				return
			}
			cb.OnError(err)
			return
		}
		defer resp.Body.Close()

		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			cb.OnError(fmt.Errorf("HTTP %d downloading file", resp.StatusCode))
			return
		}
		if respCD := resp.Header.Get("Content-Disposition"); respCD != "" {
			if cdName := parseContentDispositionFilename(respCD); cdName != "" && !looksLikeOpaqueFilename(cdName) {
				base := filepath.Base(finalPath)
				if looksLikeOpaqueFilename(base) || (!hasPlausibleExtension(base) && hasPlausibleExtension(cdName)) {
					finalPath = ensureUniqueFilePath(task.DestinationDir, cdName, task.OverwriteExisting)
				}
			}
		}
		if resp.StatusCode == 200 {
			// Server ignored Range, start from 0
			existingSize = 0
			downloaded.Store(0)
			lastBytes = 0
			if resp.ContentLength > 0 {
				totalBytes = resp.ContentLength
			}
		} else if resp.StatusCode == 206 && totalBytes <= 0 && resp.ContentLength > 0 {
			totalBytes = existingSize + resp.ContentLength
		}

		flags := os.O_CREATE | os.O_WRONLY
		if existingSize > 0 && resp.StatusCode == 206 {
			flags |= os.O_APPEND
		} else {
			flags |= os.O_TRUNC
		}
		outFile, err := os.OpenFile(partPath, flags, 0o644)
		if err != nil {
			cb.OnError(err)
			return
		}

		buf := make([]byte, 64*1024)
		for {
			if ctx.Err() != nil {
				outFile.Close()
				cleanupPartials()
				return
			}
			n, rerr := resp.Body.Read(buf)
			if n > 0 {
				if _, werr := outFile.Write(buf[:n]); werr != nil {
					outFile.Close()
					cb.OnError(werr)
					return
				}
				downloaded.Add(int64(n))
				reportProgress(1)
				if speedLimitKBps > 0 {
					expected := float64(downloaded.Load()-existingSize) / float64(speedLimitKBps*1024)
					actual := time.Since(startTime).Seconds()
					if expected > actual {
						time.Sleep(time.Duration((expected - actual) * float64(time.Second)))
					}
				}
			}
			if rerr == io.EOF {
				break
			}
			if rerr != nil {
				outFile.Close()
				if ctx.Err() != nil {
					cleanupPartials()
					return
				}
				cb.OnError(rerr)
				return
			}
		}
		outFile.Close()
	} else {
		// Multi-connection segmented download with resume metadata
		var meta DirectMeta
		loadedMeta := false
		if raw, err := os.ReadFile(metaPath); err == nil {
			if json.Unmarshal(raw, &meta) == nil && meta.TotalBytes == totalBytes && len(meta.Segments) > 0 {
				if _, err := os.Stat(partPath); err == nil {
					loadedMeta = true
				}
			}
		}
		if !loadedMeta {
			f, err := os.OpenFile(partPath, os.O_CREATE|os.O_RDWR, 0o644)
			if err != nil {
				cb.OnError(err)
				return
			}
			if err := f.Truncate(totalBytes); err != nil {
				f.Close()
				cb.OnError(err)
				return
			}
			f.Close()

			chunkSize := totalBytes / int64(connections)
			segs := make([]SegmentState, connections)
			for i := 0; i < connections; i++ {
				start := int64(i) * chunkSize
				end := start + chunkSize - 1
				if i == connections-1 {
					end = totalBytes - 1
				}
				segs[i] = SegmentState{Index: i, Start: start, End: end}
			}
			meta = DirectMeta{URL: finalURL, TotalBytes: totalBytes, Connections: connections, Segments: segs}
		}

		var initDown int64
		for _, seg := range meta.Segments {
			initDown += seg.Downloaded
		}
		downloaded.Store(initDown)
		lastBytes = initDown

		var metaMu sync.Mutex
		saveMeta := func() {
			metaMu.Lock()
			raw, _ := json.Marshal(meta)
			metaMu.Unlock()
			_ = os.WriteFile(metaPath, raw, 0o644)
		}
		saveMeta()

		outFile, err := os.OpenFile(partPath, os.O_RDWR, 0o644)
		if err != nil {
			cb.OnError(err)
			return
		}
		defer outFile.Close()

		var wg sync.WaitGroup
		var firstErr error
		var errOnce sync.Once
		segCtx, cancelSegs := context.WithCancel(ctx)
		defer cancelSegs()

		// Progress & meta saver ticker
		tickerDone := make(chan struct{})
		go func() {
			t := time.NewTicker(180 * time.Millisecond)
			metaT := time.NewTicker(1500 * time.Millisecond)
			defer t.Stop()
			defer metaT.Stop()
			for {
				select {
				case <-tickerDone:
					return
				case <-t.C:
					reportProgress(len(meta.Segments))
				case <-metaT.C:
					saveMeta()
				}
			}
		}()

		client := newHTTPClient(0)
		for i := range meta.Segments {
			segIdx := i
			if meta.Segments[segIdx].Completed {
				continue
			}
			wg.Add(1)
			go func() {
				defer wg.Done()
				for attempt := 0; attempt < 3; attempt++ {
					if segCtx.Err() != nil {
						return
					}
					metaMu.Lock()
					seg := meta.Segments[segIdx]
					metaMu.Unlock()
					curStart := seg.Start + seg.Downloaded
					if curStart > seg.End {
						metaMu.Lock()
						meta.Segments[segIdx].Completed = true
						metaMu.Unlock()
						return
					}

					req, err := http.NewRequestWithContext(segCtx, "GET", finalURL, nil)
					if err != nil {
						errOnce.Do(func() { firstErr = err; cancelSegs() })
						return
					}
					req.Header.Set("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) MZDownloader/1.1")
					for k, v := range task.Headers {
						req.Header.Set(k, v)
					}
					req.Header.Set("Range", fmt.Sprintf("bytes=%d-%d", curStart, seg.End))

					resp, err := client.Do(req)
					if err != nil {
						if segCtx.Err() != nil {
							return
						}
						time.Sleep(time.Duration(attempt+1) * time.Second)
						continue
					}
					if resp.StatusCode != 206 && resp.StatusCode != 200 {
						resp.Body.Close()
						if attempt == 2 {
							errOnce.Do(func() { firstErr = fmt.Errorf("HTTP %d on segment %d", resp.StatusCode, segIdx); cancelSegs() })
							return
						}
						time.Sleep(time.Duration(attempt+1) * time.Second)
						continue
					}

					buf := make([]byte, 64*1024)
					writeOffset := curStart
					segErr := error(nil)
					for {
						if segCtx.Err() != nil {
							resp.Body.Close()
							return
						}
						n, rerr := resp.Body.Read(buf)
						if n > 0 {
							maxWrite := seg.End - writeOffset + 1
							if int64(n) > maxWrite {
								n = int(maxWrite)
							}
							if n > 0 {
								if _, werr := outFile.WriteAt(buf[:n], writeOffset); werr != nil {
									segErr = werr
									break
								}
								writeOffset += int64(n)
								downloaded.Add(int64(n))
								metaMu.Lock()
								meta.Segments[segIdx].Downloaded += int64(n)
								metaMu.Unlock()
								if speedLimitKBps > 0 {
									expected := float64(downloaded.Load()-initDown) / float64(speedLimitKBps*1024)
									actual := time.Since(startTime).Seconds()
									if expected > actual {
										time.Sleep(time.Duration((expected - actual) * float64(time.Second)))
									}
								}
							}
						}
						if rerr == io.EOF || writeOffset > seg.End {
							metaMu.Lock()
							meta.Segments[segIdx].Completed = true
							metaMu.Unlock()
							break
						}
						if rerr != nil {
							segErr = rerr
							break
						}
					}
					resp.Body.Close()
					if segErr == nil {
						return
					}
					if attempt == 2 {
						errOnce.Do(func() { firstErr = segErr; cancelSegs() })
						return
					}
				}
			}()
		}

		wg.Wait()
		close(tickerDone)
		saveMeta()
		outFile.Close()

		if ctx.Err() != nil {
			cleanupPartials()
			return
		}
		if firstErr != nil {
			cb.OnError(firstErr)
			return
		}
	}

	// Verify PDF magic bytes if requested
	if task.VerifyPdfMagic {
		if err := verifyPdfFile(partPath); err != nil {
			_ = os.Remove(partPath)
			_ = os.Remove(metaPath)
			cb.OnError(err)
			return
		}
	}

	// If still extensionless, detect extension from file magic bytes (ZIP, PDF, EXE, MP4, etc.)
	if !hasPlausibleExtension(filepath.Base(finalPath)) {
		if magicExt := detectMagicExtension(partPath); magicExt != "" {
			finalPath = ensureUniqueFilePath(task.DestinationDir, filepath.Base(finalPath)+magicExt, task.OverwriteExisting)
		}
	}

	// Finalize: rename .mzpart -> finalPath
	_ = os.Remove(metaPath)
	if task.OverwriteExisting {
		_ = os.Remove(finalPath)
	}
	if err := os.Rename(partPath, finalPath); err != nil {
		cb.OnError(err)
		return
	}
	st, err := os.Stat(finalPath)
	if err != nil || st.Size() <= 0 {
		cb.OnError(fmt.Errorf("downloaded file is missing or empty"))
		return
	}
	cb.OnComplete(finalPath, st.Size())
}
