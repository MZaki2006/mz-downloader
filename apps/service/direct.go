package main

import (
	"bufio"
	"context"
	"crypto/md5"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hash"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type HostProfileStore interface {
	GetHostProfile(host string) (HostProfile, bool)
	UpdateHostProfile(host string, maxStableConns int, observedSpeedBps float64)
}

type DirectProbeResult struct {
	IsDirectFile  bool
	Filename      string
	ContentLength int64
	ContentType   string
	AcceptRanges  bool
	FinalURL      string
	StatusCode    int
	ContentMD5    string
	Digest        string
	RetryAfter    time.Duration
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

type DirectDownloadOptions struct {
	StepDownCooldown     time.Duration
	InitialProbeInterval time.Duration
	MaxProbeInterval     time.Duration
	StableHoldForRecord  time.Duration
	MinStealRemaining    int64
	BackoffLadder        []time.Duration
	IdleReadTimeout      time.Duration
	SupervisorTick       time.Duration
	MetaSaveInterval     time.Duration
	HostStore            HostProfileStore
}

func defaultDirectDownloadOptions(store HostProfileStore) DirectDownloadOptions {
	return DirectDownloadOptions{
		StepDownCooldown:     1200 * time.Millisecond,
		InitialProbeInterval: 15 * time.Second,
		MaxProbeInterval:     180 * time.Second,
		StableHoldForRecord:  4 * time.Second,
		MinStealRemaining:    2 * 1024 * 1024,
		BackoffLadder: []time.Duration{
			1 * time.Second,
			2 * time.Second,
			4 * time.Second,
			8 * time.Second,
			15 * time.Second,
			20 * time.Second,
			30 * time.Second,
		},
		IdleReadTimeout:  30 * time.Second,
		SupervisorTick:   180 * time.Millisecond,
		MetaSaveInterval: 3 * time.Second,
		HostStore:        store,
	}
}

const (
	writeCoalesceBytes      = 1024 * 1024 // 1 MB coalesced disk writes
	firstFlushBytes         = 64 * 1024   // 64 KB fast first flush so progress moves immediately
	writeQueueDepth         = 16          // max ~16 MB in-flight write backpressure buffer
	freeSpaceSafetyHeadroom = 32 * 1024 * 1024
)

type writeChunk struct {
	segIdx int
	offset int64
	buf    []byte
	n      int
}

var writeBufPool = sync.Pool{
	New: func() any {
		b := make([]byte, writeCoalesceBytes)
		return &b
	},
}

func formatBytesGB(b uint64) string {
	const gb = 1024 * 1024 * 1024
	if b >= gb {
		return fmt.Sprintf("%.2f GB", float64(b)/float64(gb))
	}
	const mb = 1024 * 1024
	return fmt.Sprintf("%.1f MB", float64(b)/float64(mb))
}

func checkFreeDiskSpace(destDir string, requiredBytes int64) error {
	if requiredBytes <= 0 {
		return nil
	}
	free, err := getFreeDiskSpace(destDir)
	if err != nil {
		// If OS query fails on an unusual path, don't falsely block the download
		return nil
	}
	need := uint64(requiredBytes) + freeSpaceSafetyHeadroom
	if free < need {
		return fmt.Errorf("INSUFFICIENT_DISK_SPACE: need %s free in %s, only %s available",
			formatBytesGB(need), destDir, formatBytesGB(free))
	}
	return nil
}

var crTotalRe = regexp.MustCompile(`/(\d+)$`)

func newHTTPClient(timeout time.Duration) *http.Client {
	tr := &http.Transport{
		Proxy: http.ProxyFromEnvironment,
		DialContext: (&net.Dialer{
			Timeout:   15 * time.Second,
			KeepAlive: 30 * time.Second,
		}).DialContext,
		TLSHandshakeTimeout:   15 * time.Second,
		ResponseHeaderTimeout: 30 * time.Second,
		IdleConnTimeout:       60 * time.Second,
		MaxIdleConns:          64,
		MaxIdleConnsPerHost:   32,
		MaxConnsPerHost:       32,
		DisableCompression:    true,
	}
	return &http.Client{
		Timeout:   timeout,
		Transport: tr,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 10 {
				return fmt.Errorf("too many redirects")
			}
			for k, v := range via[0].Header {
				if _, ok := req.Header[k]; !ok {
					req.Header[k] = v
				}
			}
			return nil
		},
	}
}

func parseRetryAfter(headerVal string) time.Duration {
	v := strings.TrimSpace(headerVal)
	if v == "" {
		return 0
	}
	if secs, err := strconv.Atoi(v); err == nil {
		if secs < 1 {
			secs = 1
		}
		if secs > 60 {
			secs = 60
		}
		return time.Duration(secs) * time.Second
	}
	if t, err := http.ParseTime(v); err == nil {
		d := time.Until(t)
		if d < time.Second {
			return time.Second
		}
		if d > 60*time.Second {
			return 60 * time.Second
		}
		return d
	}
	return 0
}

func sleepCtx(ctx context.Context, d time.Duration) bool {
	if d <= 0 {
		return ctx.Err() == nil
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}

func probeDirectFileCtx(ctx context.Context, rawURL string, headers map[string]string) DirectProbeResult {
	client := newHTTPClient(15 * time.Second)
	doProbe := func(method string, rangeHeader string) (*http.Response, error) {
		req, err := http.NewRequestWithContext(ctx, method, rawURL, nil)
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

	digest := resp.Header.Get("Repr-Digest")
	if digest == "" {
		digest = resp.Header.Get("Digest")
	}

	return DirectProbeResult{
		IsDirectFile:  isBinaryOrMedia,
		Filename:      filename,
		ContentLength: contentLen,
		ContentType:   ct,
		AcceptRanges:  acceptRanges,
		FinalURL:      resp.Request.URL.String(),
		StatusCode:    resp.StatusCode,
		ContentMD5:    strings.TrimSpace(resp.Header.Get("Content-MD5")),
		Digest:        strings.TrimSpace(digest),
		RetryAfter:    parseRetryAfter(resp.Header.Get("Retry-After")),
	}
}

func probeDirectFile(rawURL string, headers map[string]string) DirectProbeResult {
	return probeDirectFileCtx(context.Background(), rawURL, headers)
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

// verifyFileChecksum validates Content-MD5 or Digest/Repr-Digest headers when provided by the server.
func verifyFileChecksum(filePath, contentMD5, digestHeader string) error {
	if contentMD5 != "" {
		expected, err := base64.StdEncoding.DecodeString(strings.TrimSpace(contentMD5))
		if err == nil && len(expected) == md5.Size {
			actual, herr := computeFileHash(filePath, md5.New())
			if herr != nil {
				return fmt.Errorf("INTEGRITY_MISMATCH: failed reading file for MD5 check: %v", herr)
			}
			if !bytesEqual(actual, expected) {
				return fmt.Errorf("INTEGRITY_MISMATCH: Content-MD5 mismatch (got %s, expected %s)",
					hex.EncodeToString(actual), hex.EncodeToString(expected))
			}
		}
	}
	if digestHeader != "" {
		parts := strings.Split(digestHeader, ",")
		for _, part := range parts {
			kv := strings.SplitN(strings.TrimSpace(part), "=", 2)
			if len(kv) != 2 {
				continue
			}
			alg := strings.ToLower(strings.TrimSpace(kv[0]))
			val := strings.TrimSpace(kv[1])
			// RFC 9530 structured field byte sequence uses :base64:
			val = strings.Trim(val, ":")
			expected, err := base64.StdEncoding.DecodeString(val)
			if err != nil {
				continue
			}
			var h hash.Hash
			switch alg {
			case "sha-256", "sha256":
				h = sha256.New()
			case "sha-512", "sha512":
				h = sha512.New()
			case "md5":
				h = md5.New()
			default:
				continue
			}
			actual, herr := computeFileHash(filePath, h)
			if herr != nil {
				return fmt.Errorf("INTEGRITY_MISMATCH: failed reading file for %s check: %v", alg, herr)
			}
			if !bytesEqual(actual, expected) {
				return fmt.Errorf("INTEGRITY_MISMATCH: %s digest mismatch (got %s, expected %s)",
					alg, hex.EncodeToString(actual), hex.EncodeToString(expected))
			}
			// Verified at least one strong digest
			return nil
		}
	}
	return nil
}

func computeFileHash(filePath string, h hash.Hash) ([]byte, error) {
	f, err := os.Open(filePath)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	buf := make([]byte, 256*1024)
	if _, err := io.CopyBuffer(h, f, buf); err != nil {
		return nil, err
	}
	return h.Sum(nil), nil
}

func bytesEqual(a, b []byte) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func isRateLimitOrConcurrencyBody(body string) bool {
	lower := strings.ToLower(body)
	return strings.Contains(lower, "concurrent") ||
		strings.Contains(lower, "too many") ||
		strings.Contains(lower, "rate") ||
		strings.Contains(lower, "limit") ||
		strings.Contains(lower, "throttl") ||
		strings.Contains(lower, "busy")
}

func isDiskWriteError(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, os.ErrPermission) {
		return true
	}
	lower := strings.ToLower(err.Error())
	return strings.Contains(lower, "no space left") ||
		strings.Contains(lower, "not enough space") ||
		strings.Contains(lower, "disk full") ||
		strings.Contains(lower, "access is denied")
}

func extractHostForProfile(rawURL string) string {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return ""
	}
	return normalizeHostKey(u.Hostname())
}

type DirectCallbacks struct {
	OnProgress func(downloaded, total int64, speed float64, connections int, stage string)
	OnComplete func(outputPath string, totalBytes int64)
	OnError    func(err error)
}

func runDirectDownload(
	ctx context.Context,
	task DownloadTask,
	connections int,
	speedLimitKBps int,
	deletePartialOnCancel *atomic.Bool,
	store HostProfileStore,
	cb DirectCallbacks,
) {
	runDirectDownloadWithOptions(ctx, task, connections, speedLimitKBps, deletePartialOnCancel, defaultDirectDownloadOptions(store), cb)
}

func runDirectDownloadWithOptions(
	ctx context.Context,
	task DownloadTask,
	connections int,
	speedLimitKBps int,
	deletePartialOnCancel *atomic.Bool,
	opts DirectDownloadOptions,
	cb DirectCallbacks,
) {
	if connections <= 0 {
		connections = 8
	}
	if connections > 16 {
		connections = 16
	}
	if len(opts.BackoffLadder) == 0 {
		opts = defaultDirectDownloadOptions(opts.HostStore)
	}
	_ = ensureDir(task.DestinationDir)

	callError := func(err error) {
		if cb.OnError != nil {
			cb.OnError(err)
		}
	}
	callComplete := func(p string, sz int64) {
		if cb.OnComplete != nil {
			cb.OnComplete(p, sz)
		}
	}

	// Probe with automatic retry if server is transiently unreachable or rate-limiting
	var probe DirectProbeResult
	for attempt := 0; attempt < 3; attempt++ {
		if ctx.Err() != nil {
			return
		}
		probe = probeDirectFileCtx(ctx, task.URL, task.Headers)
		if probe.StatusCode >= 200 && probe.StatusCode < 300 {
			break
		}
		if probe.StatusCode == 404 || probe.StatusCode == 410 {
			if attempt >= 1 {
				callError(fmt.Errorf("NOT_FOUND: HTTP %d probing file", probe.StatusCode))
				return
			}
		}
		if attempt < 2 {
			if cb.OnProgress != nil {
				cb.OnProgress(task.DownloadedBytes, task.TotalBytes, 0, 0, "reconnecting")
			}
			wait := opts.BackoffLadder[attempt]
			if probe.RetryAfter > wait {
				wait = probe.RetryAfter
			}
			if !sleepCtx(ctx, wait) {
				return
			}
		}
	}
	if ctx.Err() != nil {
		return
	}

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

	// If an existing .mzmeta.json exists, recover TotalBytes and AcceptRanges even if probe was transiently limited
	var existingMeta DirectMeta
	hasExistingMeta := false
	if raw, err := os.ReadFile(metaPath); err == nil {
		if json.Unmarshal(raw, &existingMeta) == nil && existingMeta.TotalBytes > 0 && len(existingMeta.Segments) > 0 {
			if _, err := os.Stat(partPath); err == nil {
				hasExistingMeta = true
				if totalBytes <= 0 {
					totalBytes = existingMeta.TotalBytes
				}
			}
		}
	}

	cleanupPartials := func() {
		if deletePartialOnCancel != nil && deletePartialOnCancel.Load() {
			_ = os.Remove(partPath)
			_ = os.Remove(metaPath)
			_ = os.Remove(metaPath + ".tmp")
		}
	}

	hostKey := extractHostForProfile(finalURL)
	if hostKey == "" {
		hostKey = extractHostForProfile(task.URL)
	}

	// Determine initial target connections using per-host learned profile if available
	initialTarget := connections
	if opts.HostStore != nil && hostKey != "" {
		if prof, ok := opts.HostStore.GetHostProfile(hostKey); ok && prof.MaxStableConns > 0 {
			if prof.MaxStableConns < initialTarget {
				initialTarget = prof.MaxStableConns
			}
		}
	}
	if initialTarget < 1 {
		initialTarget = 1
	}

	// Decide single-stream vs segmented adaptive multi-connection
	acceptRanges := probe.AcceptRanges || hasExistingMeta
	useSegmented := acceptRanges && totalBytes >= 512*1024 && (connections > 1 || hasExistingMeta)

	// Pre-flight free disk space check (accounting for already-downloaded bytes on resume)
	if totalBytes > 0 {
		var alreadyDownloaded int64
		if hasExistingMeta {
			for _, seg := range existingMeta.Segments {
				alreadyDownloaded += seg.Downloaded
			}
		} else if !useSegmented {
			if st, err := os.Stat(partPath); err == nil {
				alreadyDownloaded = st.Size()
			}
		}
		remainingNeed := totalBytes - alreadyDownloaded
		if remainingNeed > 0 {
			if err := checkFreeDiskSpace(task.DestinationDir, remainingNeed); err != nil {
				callError(err)
				return
			}
		}
	}

	// For fresh segmented downloads, prepare an NTFS sparse .mzpart file (0ms, zero-fill free).
	// If the destination filesystem does not support sparse files (e.g. exFAT/FAT32),
	// fall back safely to sequential single-stream instead of triggering a multi-GB zero-fill freeze.
	if useSegmented && !hasExistingMeta {
		isSparse, err := prepareSparsePartFile(partPath, totalBytes)
		if err != nil {
			callError(fmt.Errorf("DISK_ERROR: %v", err))
			return
		}
		if !isSparse {
			useSegmented = false
		}
	}

	var downloaded atomic.Int64
	var maxReported atomic.Int64
	startTime := time.Now()
	var lastBytes int64
	lastTick := time.Now()
	var smoothedSpeed float64
	var peakSpeed float64
	var lastReportedConns = -1
	var lastReportedStage = ""
	var speedMu sync.Mutex

	reportProgress := func(activeConns int, stage string, force bool) {
		now := time.Now()
		cur := downloaded.Load()
		// Guarantee strictly monotonic progress
		for {
			prev := maxReported.Load()
			if cur < prev {
				cur = prev
				break
			}
			if maxReported.CompareAndSwap(prev, cur) {
				break
			}
		}

		speedMu.Lock()
		dt := now.Sub(lastTick).Seconds()
		stateChanged := activeConns != lastReportedConns || stage != lastReportedStage
		if stage == "reconnecting" {
			smoothedSpeed = 0
			lastBytes = cur
			lastTick = now
		} else if dt >= 0.15 {
			inst := float64(cur-lastBytes) / dt
			if inst < 0 {
				inst = 0
			}
			if smoothedSpeed == 0 {
				smoothedSpeed = inst
			} else {
				smoothedSpeed = smoothedSpeed*0.65 + inst*0.35
			}
			if smoothedSpeed > peakSpeed {
				peakSpeed = smoothedSpeed
			}
			lastBytes = cur
			lastTick = now
		} else if !force && !stateChanged {
			speedMu.Unlock()
			return
		}
		lastReportedConns = activeConns
		lastReportedStage = stage
		spd := smoothedSpeed
		speedMu.Unlock()

		if cb.OnProgress != nil {
			cb.OnProgress(cur, totalBytes, spd, activeConns, stage)
		}
	}

	if !useSegmented {
		err := runSingleStreamAdaptive(
			ctx,
			task,
			finalURL,
			partPath,
			&finalPath,
			&totalBytes,
			acceptRanges,
			speedLimitKBps,
			&downloaded,
			&lastBytes,
			startTime,
			opts,
			reportProgress,
		)
		if ctx.Err() != nil {
			cleanupPartials()
			return
		}
		if err != nil {
			callError(err)
			return
		}
		if opts.HostStore != nil && hostKey != "" {
			speedMu.Lock()
			ps := peakSpeed
			speedMu.Unlock()
			opts.HostStore.UpdateHostProfile(hostKey, 1, ps)
		}
	} else {
		bestConns, err := runSegmentedAdaptive(
			ctx,
			task,
			finalURL,
			partPath,
			metaPath,
			totalBytes,
			connections,
			initialTarget,
			speedLimitKBps,
			hasExistingMeta,
			existingMeta,
			deletePartialOnCancel,
			&downloaded,
			&lastBytes,
			startTime,
			opts,
			reportProgress,
		)
		if ctx.Err() != nil {
			cleanupPartials()
			return
		}
		if err != nil {
			callError(err)
			return
		}
		if opts.HostStore != nil && hostKey != "" && bestConns > 0 {
			speedMu.Lock()
			ps := peakSpeed
			speedMu.Unlock()
			opts.HostStore.UpdateHostProfile(hostKey, bestConns, ps)
		}
	}

	// Verify file size before marking completed
	stPart, err := os.Stat(partPath)
	if err != nil || stPart.Size() <= 0 {
		callError(fmt.Errorf("INTEGRITY_MISMATCH: downloaded partial file is missing or empty"))
		return
	}
	if totalBytes > 0 && stPart.Size() != totalBytes {
		callError(fmt.Errorf("INTEGRITY_MISMATCH: file size %d does not match expected %d bytes", stPart.Size(), totalBytes))
		return
	}

	// Verify cryptographic checksum if server sent Content-MD5 or Digest/Repr-Digest
	if err := verifyFileChecksum(partPath, probe.ContentMD5, probe.Digest); err != nil {
		callError(err)
		return
	}

	// Verify PDF magic bytes if requested
	if task.VerifyPdfMagic {
		if err := verifyPdfFile(partPath); err != nil {
			_ = os.Remove(partPath)
			_ = os.Remove(metaPath)
			callError(err)
			return
		}
	}

	// If still extensionless, detect extension from file magic bytes
	if !hasPlausibleExtension(filepath.Base(finalPath)) {
		if magicExt := detectMagicExtension(partPath); magicExt != "" {
			finalPath = ensureUniqueFilePath(task.DestinationDir, filepath.Base(finalPath)+magicExt, task.OverwriteExisting)
		}
	}

	// Clear sparse attribute on completed file before rename (non-fatal, instant on NTFS)
	if useSegmented {
		clearSparseAttribute(partPath)
	}

	// Finalize: rename .mzpart -> finalPath (retry briefly if Windows AV holds transient lock)
	if task.OverwriteExisting {
		_ = os.Remove(finalPath)
	}
	var renameErr error
	for i := 0; i < 6; i++ {
		renameErr = os.Rename(partPath, finalPath)
		if renameErr == nil {
			break
		}
		time.Sleep(150 * time.Millisecond)
	}
	if renameErr != nil {
		callError(fmt.Errorf("DISK_ERROR: failed to finalize file: %v", renameErr))
		return
	}
	_ = os.Remove(metaPath)
	_ = os.Remove(metaPath + ".tmp")

	st, err := os.Stat(finalPath)
	if err != nil || st.Size() <= 0 {
		callError(fmt.Errorf("OUTPUT_FILE_MISSING: downloaded file is missing or empty"))
		return
	}
	if totalBytes > 0 && st.Size() != totalBytes {
		callError(fmt.Errorf("INTEGRITY_MISMATCH: final size %d != expected %d", st.Size(), totalBytes))
		return
	}
	callComplete(finalPath, st.Size())
}

func runSingleStreamAdaptive(
	ctx context.Context,
	task DownloadTask,
	finalURL string,
	partPath string,
	finalPath *string,
	totalBytes *int64,
	acceptRanges bool,
	speedLimitKBps int,
	downloaded *atomic.Int64,
	lastBytes *int64,
	startTime time.Time,
	opts DirectDownloadOptions,
	reportProgress func(activeConns int, stage string, force bool),
) error {
	var existingSize int64
	if st, err := os.Stat(partPath); err == nil {
		existingSize = st.Size()
	}
	downloaded.Store(existingSize)
	*lastBytes = existingSize

	client := newHTTPClient(0)
	stallRounds := 0
	var lastErr error
	lastStatus := 0
	lastBody := ""

	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if st, err := os.Stat(partPath); err == nil {
			existingSize = st.Size()
		} else {
			existingSize = 0
		}

		reqCtx, reqCancel := context.WithCancel(ctx)
		req, err := http.NewRequestWithContext(reqCtx, "GET", finalURL, nil)
		if err != nil {
			reqCancel()
			return err
		}
		req.Header.Set("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) MZDownloader/1.1")
		for k, v := range task.Headers {
			req.Header.Set(k, v)
		}
		if existingSize > 0 && acceptRanges {
			req.Header.Set("Range", fmt.Sprintf("bytes=%d-", existingSize))
		}

		resp, err := client.Do(req)
		if err != nil {
			reqCancel()
			if ctx.Err() != nil {
				return ctx.Err()
			}
			lastErr = err
			stallRounds++
			if stallRounds > len(opts.BackoffLadder) {
				return fmt.Errorf("NETWORK_EXHAUSTED: %v", lastErr)
			}
			reportProgress(0, "reconnecting", true)
			if !sleepCtx(ctx, opts.BackoffLadder[stallRounds-1]) {
				return ctx.Err()
			}
			continue
		}

		if resp.StatusCode == 404 || resp.StatusCode == 410 {
			resp.Body.Close()
			reqCancel()
			if stallRounds >= 1 {
				return fmt.Errorf("NOT_FOUND: HTTP %d downloading file", resp.StatusCode)
			}
			stallRounds++
			reportProgress(0, "reconnecting", true)
			if !sleepCtx(ctx, opts.BackoffLadder[0]) {
				return ctx.Err()
			}
			continue
		}

		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			bodyBytes, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
			retryAfter := parseRetryAfter(resp.Header.Get("Retry-After"))
			resp.Body.Close()
			reqCancel()

			lastStatus = resp.StatusCode
			lastBody = strings.TrimSpace(string(bodyBytes))
			lastErr = fmt.Errorf("HTTP %d: %s", resp.StatusCode, lastBody)
			stallRounds++
			if stallRounds > len(opts.BackoffLadder) {
				if lastStatus == 429 || lastStatus == 503 || isRateLimitOrConcurrencyBody(lastBody) {
					return fmt.Errorf("RATE_LIMITED_EXHAUSTED: %v", lastErr)
				}
				if lastStatus == 403 || lastStatus == 401 {
					return fmt.Errorf("LINK_EXPIRED: %v", lastErr)
				}
				return fmt.Errorf("NETWORK_EXHAUSTED: %v", lastErr)
			}
			wait := opts.BackoffLadder[stallRounds-1]
			if retryAfter > wait {
				wait = retryAfter
			}
			reportProgress(0, "reconnecting", true)
			if !sleepCtx(ctx, wait) {
				return ctx.Err()
			}
			continue
		}

		if respCD := resp.Header.Get("Content-Disposition"); respCD != "" {
			if cdName := parseContentDispositionFilename(respCD); cdName != "" && !looksLikeOpaqueFilename(cdName) {
				base := filepath.Base(*finalPath)
				if looksLikeOpaqueFilename(base) || (!hasPlausibleExtension(base) && hasPlausibleExtension(cdName)) {
					*finalPath = ensureUniqueFilePath(task.DestinationDir, cdName, task.OverwriteExisting)
				}
			}
		}

		if resp.StatusCode == 200 {
			if existingSize > 0 {
				// Server ignored Range and sent full body from 0; do not discard monotonicity
				existingSize = 0
			}
			if resp.ContentLength > 0 {
				*totalBytes = resp.ContentLength
			}
		} else if resp.StatusCode == 206 {
			acceptRanges = true
			if *totalBytes <= 0 && resp.ContentLength > 0 {
				*totalBytes = existingSize + resp.ContentLength
			}
		}

		flags := os.O_CREATE | os.O_WRONLY
		if existingSize > 0 && resp.StatusCode == 206 {
			flags |= os.O_APPEND
		} else {
			flags |= os.O_TRUNC
		}
		outFile, err := os.OpenFile(partPath, flags, 0o644)
		if err != nil {
			resp.Body.Close()
			reqCancel()
			return fmt.Errorf("DISK_ERROR: %v", err)
		}
		bufWriter := bufio.NewWriterSize(outFile, writeCoalesceBytes)

		buf := make([]byte, 128*1024)
		var writtenThisReq int64
		var readErr error
		lastFlush := time.Now()
		idleTimer := time.AfterFunc(opts.IdleReadTimeout, func() {
			reqCancel()
		})

		for {
			if ctx.Err() != nil {
				idleTimer.Stop()
				_ = bufWriter.Flush()
				outFile.Close()
				resp.Body.Close()
				reqCancel()
				return ctx.Err()
			}
			idleTimer.Reset(opts.IdleReadTimeout)
			n, rerr := resp.Body.Read(buf)
			if n > 0 {
				if _, werr := bufWriter.Write(buf[:n]); werr != nil {
					idleTimer.Stop()
					outFile.Close()
					resp.Body.Close()
					reqCancel()
					return fmt.Errorf("DISK_ERROR: %v", werr)
				}
				if time.Since(lastFlush) >= time.Second {
					if ferr := bufWriter.Flush(); ferr != nil {
						idleTimer.Stop()
						outFile.Close()
						resp.Body.Close()
						reqCancel()
						return fmt.Errorf("DISK_ERROR: %v", ferr)
					}
					lastFlush = time.Now()
				}
				writtenThisReq += int64(n)
				curPos := existingSize + writtenThisReq
				if curPos > downloaded.Load() {
					downloaded.Store(curPos)
				}
				stallRounds = 0
				reportProgress(1, "direct", false)
				if speedLimitKBps > 0 {
					expected := float64(writtenThisReq) / float64(speedLimitKBps*1024)
					actual := time.Since(startTime).Seconds()
					if expected > actual {
						if !sleepCtx(ctx, time.Duration((expected-actual)*float64(time.Second))) {
							idleTimer.Stop()
							_ = bufWriter.Flush()
							outFile.Close()
							resp.Body.Close()
							reqCancel()
							return ctx.Err()
						}
					}
				}
			}
			if rerr == io.EOF {
				break
			}
			if rerr != nil {
				readErr = rerr
				break
			}
		}
		idleTimer.Stop()
		if ferr := bufWriter.Flush(); ferr != nil && readErr == nil {
			outFile.Close()
			resp.Body.Close()
			reqCancel()
			return fmt.Errorf("DISK_ERROR: %v", ferr)
		}
		outFile.Close()
		resp.Body.Close()
		reqCancel()

		if ctx.Err() != nil {
			return ctx.Err()
		}
		if readErr == nil {
			if *totalBytes <= 0 || existingSize+writtenThisReq >= *totalBytes {
				return nil
			}
			// Premature EOF before expected Content-Length
			readErr = io.ErrUnexpectedEOF
		}

		lastErr = readErr
		if writtenThisReq == 0 {
			stallRounds++
		} else {
			stallRounds = 1
		}
		if stallRounds > len(opts.BackoffLadder) {
			return fmt.Errorf("NETWORK_EXHAUSTED: %v", lastErr)
		}
		reportProgress(0, "reconnecting", true)
		if !sleepCtx(ctx, opts.BackoffLadder[stallRounds-1]) {
			return ctx.Err()
		}
	}
}

func runSegmentedAdaptive(
	ctx context.Context,
	task DownloadTask,
	finalURL string,
	partPath string,
	metaPath string,
	totalBytes int64,
	configuredConns int,
	initialTarget int,
	speedLimitKBps int,
	hasExistingMeta bool,
	existingMeta DirectMeta,
	deletePartialOnCancel *atomic.Bool,
	downloaded *atomic.Int64,
	lastBytes *int64,
	startTime time.Time,
	opts DirectDownloadOptions,
	reportProgress func(activeConns int, stage string, force bool),
) (int, error) {
	var meta DirectMeta
	if hasExistingMeta && existingMeta.TotalBytes == totalBytes && len(existingMeta.Segments) > 0 {
		meta = existingMeta
		meta.URL = finalURL
	} else {
		numSegs := configuredConns
		if numSegs < 1 {
			numSegs = 1
		}
		chunkSize := totalBytes / int64(numSegs)
		segs := make([]SegmentState, numSegs)
		for i := 0; i < numSegs; i++ {
			start := int64(i) * chunkSize
			end := start + chunkSize - 1
			if i == numSegs-1 {
				end = totalBytes - 1
			}
			segs[i] = SegmentState{Index: i, Start: start, End: end}
		}
		meta = DirectMeta{URL: finalURL, TotalBytes: totalBytes, Connections: initialTarget, Segments: segs}
	}

	var initDown int64
	for i := range meta.Segments {
		seg := &meta.Segments[i]
		segLen := seg.End - seg.Start + 1
		if seg.Downloaded >= segLen {
			seg.Downloaded = segLen
			seg.Completed = true
		}
		initDown += seg.Downloaded
	}
	downloaded.Store(initDown)
	*lastBytes = initDown
	if initDown > 0 {
		reportProgress(0, "direct", true)
	}

	outFile, err := os.OpenFile(partPath, os.O_RDWR, 0o644)
	if err != nil {
		return 0, fmt.Errorf("DISK_ERROR: %v", err)
	}
	defer outFile.Close()
	// Ensure sparse flag is active even on resumed files so high-offset writes never trigger NTFS VDL zero-fill
	_ = setFileSparse(outFile, true)

	var (
		poolMu               sync.Mutex
		targetConns          = initialTarget
		activeWorkers        = 0
		activeStreaming      = 0
		reconnectingWorkers  = 0
		assigned             = map[int]bool{}
		draining             = map[int]bool{}
		inFlight             = map[int]int64{} // bytes read/queued for segment not yet committed to seg.Downloaded
		metaDirty            = true
		lastStepDown         time.Time
		stableSince          = time.Now()
		probeInterval        = opts.InitialProbeInterval
		lastProbeAt          time.Time
		connsStableLevel     = 0
		connsStableSince     time.Time
		maxSustainedConns    = 0
		maxObservedStreaming = 0
		stallRounds          = 0
		lastStallAdvance     time.Time
		notFoundHits         = 0
		fatalErr             error
		currentURL           = finalURL
		reprobedURL          = false
	)

	saveMeta := func(force bool) {
		poolMu.Lock()
		if !force && !metaDirty {
			poolMu.Unlock()
			return
		}
		meta.Connections = targetConns
		raw, _ := json.Marshal(meta)
		metaDirty = false
		poolMu.Unlock()
		tmp := metaPath + ".tmp"
		if os.WriteFile(tmp, raw, 0o644) == nil {
			_ = os.Rename(tmp, metaPath)
		}
	}
	saveMeta(true)

	segCtx, cancelSegs := context.WithCancel(ctx)
	defer cancelSegs()

	setFatal := func(err error) {
		poolMu.Lock()
		if fatalErr == nil {
			fatalErr = err
			cancelSegs()
		}
		poolMu.Unlock()
	}

	// Dedicated coalesced disk writer goroutine with bounded backpressure queue (max ~16 MB in-flight).
	// Prevents 8-16 workers from issuing tiny random writes concurrently and thrashing the disk.
	writeCh := make(chan writeChunk, writeQueueDepth)
	writerDone := make(chan struct{})
	go func() {
		defer close(writerDone)
		for chunk := range writeCh {
			discarding := deletePartialOnCancel != nil && deletePartialOnCancel.Load()
			if !discarding {
				poolMu.Lock()
				hasFatal := fatalErr != nil
				poolMu.Unlock()
				if !hasFatal && chunk.n > 0 {
					if _, werr := outFile.WriteAt(chunk.buf[:chunk.n], chunk.offset); werr != nil {
						setFatal(fmt.Errorf("DISK_ERROR: %v", werr))
					} else {
						downloaded.Add(int64(chunk.n))
						poolMu.Lock()
						seg := &meta.Segments[chunk.segIdx]
						seg.Downloaded += int64(chunk.n)
						if inFlight[chunk.segIdx] >= int64(chunk.n) {
							inFlight[chunk.segIdx] -= int64(chunk.n)
						} else {
							inFlight[chunk.segIdx] = 0
						}
						if seg.Start+seg.Downloaded > seg.End {
							seg.Completed = true
							delete(draining, chunk.segIdx)
						}
						metaDirty = true
						stallRounds = 0
						poolMu.Unlock()
					}
				}
			}
			b := chunk.buf
			writeBufPool.Put(&b)
		}
	}()

	allCompletedLocked := func() bool {
		for _, s := range meta.Segments {
			if !s.Completed && s.Start+s.Downloaded <= s.End {
				return false
			}
		}
		return true
	}

	remainingBytesLocked := func() int64 {
		var rem int64
		for _, s := range meta.Segments {
			if !s.Completed {
				r := s.End - (s.Start + s.Downloaded) + 1
				if r > 0 {
					rem += r
				}
			}
		}
		return rem
	}

	// pickSegmentLocked assigns an existing incomplete segment, or steals half of the largest active segment.
	pickSegmentLocked := func() (int, bool) {
		// 1. Prefer unassigned incomplete segment with smallest index
		for i := range meta.Segments {
			s := &meta.Segments[i]
			if !s.Completed && !assigned[i] && !draining[i] {
				if s.Start+s.Downloaded+inFlight[i] > s.End {
					if s.Start+s.Downloaded > s.End {
						s.Completed = true
					}
					continue
				}
				assigned[i] = true
				return i, true
			}
		}
		// 2. Work stealing: split largest active segment strictly ahead of any in-flight buffered bytes
		bestIdx := -1
		var bestRem int64
		for i := range meta.Segments {
			s := &meta.Segments[i]
			if !s.Completed && !draining[i] {
				curPos := s.Start + s.Downloaded + inFlight[i]
				r := s.End - curPos + 1
				if r > bestRem {
					bestRem = r
					bestIdx = i
				}
			}
		}
		if bestIdx >= 0 && bestRem >= opts.MinStealRemaining {
			s := &meta.Segments[bestIdx]
			curPos := s.Start + s.Downloaded + inFlight[bestIdx]
			mid := curPos + bestRem/2
			if mid > curPos && mid <= s.End {
				oldEnd := s.End
				s.End = mid - 1
				newIdx := len(meta.Segments)
				meta.Segments = append(meta.Segments, SegmentState{
					Index:      newIdx,
					Start:      mid,
					End:        oldEnd,
					Downloaded: 0,
					Completed:  false,
				})
				metaDirty = true
				assigned[newIdx] = true
				return newIdx, true
			}
		}
		return -1, false
	}

	hasAvailableWorkLocked := func() bool {
		for i := range meta.Segments {
			s := &meta.Segments[i]
			if !s.Completed && !assigned[i] && !draining[i] && s.Start+s.Downloaded+inFlight[i] <= s.End {
				return true
			}
		}
		for i := range meta.Segments {
			s := &meta.Segments[i]
			if !s.Completed && !draining[i] {
				if s.End-(s.Start+s.Downloaded+inFlight[i])+1 >= opts.MinStealRemaining {
					return true
				}
			}
		}
		return false
	}

	client := newHTTPClient(0)
	var wg sync.WaitGroup

	var spawnWorker func()
	spawnWorker = func() {
		poolMu.Lock()
		activeWorkers++
		poolMu.Unlock()

		wg.Add(1)
		go func() {
			defer func() {
				poolMu.Lock()
				activeWorkers--
				poolMu.Unlock()
				wg.Done()
			}()

			buf := make([]byte, 64*1024)

			for {
				poolMu.Lock()
				if segCtx.Err() != nil || fatalErr != nil {
					poolMu.Unlock()
					return
				}
				// Graceful scale-down: excess workers exit cleanly without disturbing streaming workers
				if activeWorkers > targetConns {
					poolMu.Unlock()
					return
				}
				segIdx, ok := pickSegmentLocked()
				if !ok {
					poolMu.Unlock()
					return
				}
				curStart := meta.Segments[segIdx].Start + meta.Segments[segIdx].Downloaded + inFlight[segIdx]
				curEnd := meta.Segments[segIdx].End
				reqURL := currentURL
				poolMu.Unlock()

				if curStart > curEnd {
					poolMu.Lock()
					meta.Segments[segIdx].Completed = true
					delete(assigned, segIdx)
					poolMu.Unlock()
					continue
				}

				reqCtx, reqCancel := context.WithCancel(segCtx)
				req, err := http.NewRequestWithContext(reqCtx, "GET", reqURL, nil)
				if err != nil {
					reqCancel()
					poolMu.Lock()
					delete(assigned, segIdx)
					poolMu.Unlock()
					setFatal(err)
					return
				}
				req.Header.Set("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) MZDownloader/1.1")
				for k, v := range task.Headers {
					req.Header.Set(k, v)
				}
				req.Header.Set("Range", fmt.Sprintf("bytes=%d-%d", curStart, curEnd))

				resp, err := client.Do(req)
				if err != nil {
					reqCancel()
					poolMu.Lock()
					delete(assigned, segIdx)
					poolMu.Unlock()
					if segCtx.Err() != nil {
						return
					}
					shouldExit, wait := handleWorkerFailure(
						&poolMu, segCtx, &targetConns, &activeWorkers, &activeStreaming,
						&reconnectingWorkers, &lastStepDown, &stableSince, &probeInterval,
						&lastProbeAt, &stallRounds, &lastStallAdvance, &fatalErr, cancelSegs,
						opts, true, 0, 0, err.Error(),
					)
					if shouldExit {
						return
					}
					if !sleepCtx(segCtx, wait) {
						return
					}
					poolMu.Lock()
					if reconnectingWorkers > 0 {
						reconnectingWorkers--
					}
					poolMu.Unlock()
					continue
				}

				// Handle 404 / 410 (genuine missing resource)
				if resp.StatusCode == 404 || resp.StatusCode == 410 {
					resp.Body.Close()
					reqCancel()
					poolMu.Lock()
					delete(assigned, segIdx)
					notFoundHits++
					hits := notFoundHits
					streaming := activeStreaming
					poolMu.Unlock()
					if streaming == 0 && hits >= 2 {
						setFatal(fmt.Errorf("NOT_FOUND: HTTP %d on segment %d", resp.StatusCode, segIdx))
						return
					}
					if !sleepCtx(segCtx, opts.BackoffLadder[0]) {
						return
					}
					continue
				}

				// Handle HTTP errors (403, 429, 503, 416, 5xx)
				if resp.StatusCode != 206 && !(resp.StatusCode == 200 && curStart == 0) {
					bodyBytes, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
					retryAfter := parseRetryAfter(resp.Header.Get("Retry-After"))
					resp.Body.Close()
					reqCancel()
					bodyStr := strings.TrimSpace(string(bodyBytes))

					poolMu.Lock()
					delete(assigned, segIdx)
					streaming := activeStreaming
					// If completely stalled on 403/401 at 1 connection, try re-probing original URL once
					doReprobe := false
					if (resp.StatusCode == 403 || resp.StatusCode == 401) && streaming == 0 && targetConns == 1 && !reprobedURL {
						reprobedURL = true
						doReprobe = true
					}
					poolMu.Unlock()

					if doReprobe {
						p2 := probeDirectFileCtx(segCtx, task.URL, task.Headers)
						if p2.FinalURL != "" && p2.StatusCode >= 200 && p2.StatusCode < 300 {
							poolMu.Lock()
							currentURL = p2.FinalURL
							poolMu.Unlock()
						}
					}

					isConcurrencyRefusal := resp.StatusCode == 429 || resp.StatusCode == 503 || resp.StatusCode == 416 ||
						(resp.StatusCode == 403 && (streaming > 0 || downloaded.Load() > 0 || isRateLimitOrConcurrencyBody(bodyStr) || targetConns > 1))

					detail := fmt.Sprintf("HTTP %d", resp.StatusCode)
					if bodyStr != "" {
						detail = fmt.Sprintf("HTTP %d (%s)", resp.StatusCode, bodyStr)
					}

					shouldExit, wait := handleWorkerFailure(
						&poolMu, segCtx, &targetConns, &activeWorkers, &activeStreaming,
						&reconnectingWorkers, &lastStepDown, &stableSince, &probeInterval,
						&lastProbeAt, &stallRounds, &lastStallAdvance, &fatalErr, cancelSegs,
						opts, isConcurrencyRefusal, resp.StatusCode, retryAfter, detail,
					)
					if shouldExit {
						return
					}
					if !sleepCtx(segCtx, wait) {
						return
					}
					poolMu.Lock()
					if reconnectingWorkers > 0 {
						reconnectingWorkers--
					}
					poolMu.Unlock()
					continue
				}

				// Active streaming loop (206 Partial Content or 200 from offset 0)
				poolMu.Lock()
				activeStreaming++
				stallRounds = 0
				notFoundHits = 0
				poolMu.Unlock()

				writeOffset := curStart
				var segErr error
				var bytesThisConn int64
				idleTimer := time.AfterFunc(opts.IdleReadTimeout, func() {
					reqCancel()
				})

				// Coalesce small network reads into ~1 MB contiguous buffers before sending to disk writer
				curBufPtr := writeBufPool.Get().(*[]byte)
				pendingBuf := *curBufPtr
				pendingLen := 0
				pendingOffset := curStart
				firstFlushed := false
				lastFlush := time.Now()

				flushPending := func(blocking bool) bool {
					if pendingLen == 0 {
						return true
					}
					chunk := writeChunk{
						segIdx: segIdx,
						offset: pendingOffset,
						buf:    pendingBuf,
						n:      pendingLen,
					}
					if blocking {
						select {
						case writeCh <- chunk:
						case <-segCtx.Done():
							// Release buffer & roll back inFlight for unsent bytes
							poolMu.Lock()
							if inFlight[segIdx] >= int64(pendingLen) {
								inFlight[segIdx] -= int64(pendingLen)
							} else {
								inFlight[segIdx] = 0
							}
							poolMu.Unlock()
							b := pendingBuf
							writeBufPool.Put(&b)
							pendingLen = 0
							return false
						}
					} else {
						select {
						case writeCh <- chunk:
						default:
							poolMu.Lock()
							if inFlight[segIdx] >= int64(pendingLen) {
								inFlight[segIdx] -= int64(pendingLen)
							} else {
								inFlight[segIdx] = 0
							}
							poolMu.Unlock()
							b := pendingBuf
							writeBufPool.Put(&b)
							pendingLen = 0
							return false
						}
					}
					nextPtr := writeBufPool.Get().(*[]byte)
					pendingBuf = *nextPtr
					pendingOffset = writeOffset
					pendingLen = 0
					firstFlushed = true
					lastFlush = time.Now()
					return true
				}

				for {
					if segCtx.Err() != nil {
						break
					}
					idleTimer.Reset(opts.IdleReadTimeout)
					n, rerr := resp.Body.Read(buf)
					if n > 0 {
						poolMu.Lock()
						segEnd := meta.Segments[segIdx].End
						poolMu.Unlock()

						maxWrite := segEnd - writeOffset + 1
						if maxWrite <= 0 {
							// Tail was stolen and we've reached our new End
							break
						}
						if int64(n) > maxWrite {
							n = int(maxWrite)
						}

						// Copy into coalescing buffer, flushing when full or threshold reached
						src := buf[:n]
						for len(src) > 0 {
							space := len(pendingBuf) - pendingLen
							if space == 0 {
								if !flushPending(true) {
									break
								}
								space = len(pendingBuf)
							}
							cp := len(src)
							if cp > space {
								cp = space
							}
							copy(pendingBuf[pendingLen:pendingLen+cp], src[:cp])
							pendingLen += cp
							writeOffset += int64(cp)
							bytesThisConn += int64(cp)
							poolMu.Lock()
							inFlight[segIdx] += int64(cp)
							stallRounds = 0
							poolMu.Unlock()
							src = src[cp:]

							if pendingLen >= len(pendingBuf) ||
								(!firstFlushed && (pendingLen >= firstFlushBytes || time.Since(lastFlush) >= 200*time.Millisecond)) ||
								(time.Since(lastFlush) >= 1200*time.Millisecond && pendingLen >= firstFlushBytes) {
								if !flushPending(true) {
									break
								}
							}
						}
						if segCtx.Err() != nil {
							break
						}

						if speedLimitKBps > 0 {
							expected := float64(downloaded.Load()-initDown) / float64(speedLimitKBps*1024)
							actual := time.Since(startTime).Seconds()
							if expected > actual {
								if !sleepCtx(segCtx, time.Duration((expected-actual)*float64(time.Second))) {
									break
								}
							}
						}
						if writeOffset > segEnd {
							break
						}
					}
					if rerr == io.EOF {
						break
					}
					if rerr != nil {
						segErr = rerr
						break
					}
				}
				// Flush remaining buffered bytes before releasing buffer back to pool
				if pendingLen > 0 {
					flushPending(segCtx.Err() == nil)
				}
				b := pendingBuf
				writeBufPool.Put(&b)

				idleTimer.Stop()
				resp.Body.Close()
				reqCancel()

				poolMu.Lock()
				activeStreaming--
				segEnd := meta.Segments[segIdx].End
				reachedEnd := writeOffset > segEnd
				if reachedEnd {
					if meta.Segments[segIdx].Start+meta.Segments[segIdx].Downloaded > segEnd {
						meta.Segments[segIdx].Completed = true
					} else {
						draining[segIdx] = true
					}
				}
				delete(assigned, segIdx)
				poolMu.Unlock()

				if segCtx.Err() != nil {
					return
				}
				if segErr != nil && isDiskWriteError(segErr) {
					setFatal(segErr)
					return
				}
				if reachedEnd {
					continue
				}
				if segErr == nil {
					segErr = io.ErrUnexpectedEOF
				}

				// Mid-stream reset / premature EOF -> treat as recoverable, step down only if persistent
				shouldExit, wait := handleWorkerFailure(
					&poolMu, segCtx, &targetConns, &activeWorkers, &activeStreaming,
					&reconnectingWorkers, &lastStepDown, &stableSince, &probeInterval,
					&lastProbeAt, &stallRounds, &lastStallAdvance, &fatalErr, cancelSegs,
					opts, bytesThisConn == 0, 0, 0, segErr.Error(),
				)
				if shouldExit {
					return
				}
				if !sleepCtx(segCtx, wait) {
					return
				}
				poolMu.Lock()
				if reconnectingWorkers > 0 {
					reconnectingWorkers--
				}
				poolMu.Unlock()
			}
		}()
	}

	// Launch initial worker pool
	for i := 0; i < initialTarget; i++ {
		spawnWorker()
	}

	// Supervisor loop: monitors live connections, reports honest progress/reconnecting stage,
	// spawns workers up to targetConns, probes upward after stable periods, and saves metadata.
	supTicker := time.NewTicker(opts.SupervisorTick)
	metaTicker := time.NewTicker(opts.MetaSaveInterval)
	defer supTicker.Stop()
	defer metaTicker.Stop()

	for {
		select {
		case <-segCtx.Done():
			goto done
		case <-metaTicker.C:
			saveMeta(false)
		case <-supTicker.C:
			now := time.Now()
			poolMu.Lock()
			doneAll := allCompletedLocked()
			aw := activeWorkers
			as := activeStreaming
			rw := reconnectingWorkers
			tc := targetConns
			sr := stallRounds
			rem := remainingBytesLocked()

			if doneAll && aw == 0 {
				poolMu.Unlock()
				goto done
			}

			// Track sustained concurrency level for per-host memory
			if as > maxObservedStreaming {
				maxObservedStreaming = as
			}
			if as > 0 {
				if connsStableLevel != as {
					connsStableLevel = as
					connsStableSince = now
				} else if now.Sub(connsStableSince) >= opts.StableHoldForRecord {
					if as > maxSustainedConns {
						maxSustainedConns = as
					}
				}
			} else {
				connsStableLevel = 0
			}

			// Upward probe: after a stable period below configuredConns, probe +1 connection
			spawnCount := 0
			if tc < configuredConns && as >= tc && tc > 0 && now.Sub(stableSince) >= probeInterval && rem >= opts.MinStealRemaining {
				targetConns++
				tc = targetConns
				stableSince = now
				lastProbeAt = now
			}

			// Ensure worker pool matches targetConns while work remains
			if aw < tc && hasAvailableWorkLocked() {
				spawnCount = tc - aw
			}

			stage := "direct"
			liveConns := as
			if as == 0 && (rw > 0 || sr > 0) {
				stage = "reconnecting"
				liveConns = 0
			}
			poolMu.Unlock()

			for i := 0; i < spawnCount; i++ {
				spawnWorker()
			}

			reportProgress(liveConns, stage, stage == "reconnecting")
		}
	}

done:
	wg.Wait()
	close(writeCh)
	<-writerDone
	saveMeta(true)

	if ctx.Err() != nil {
		return 0, ctx.Err()
	}

	poolMu.Lock()
	fErr := fatalErr
	bestConns := maxSustainedConns
	if bestConns <= 0 {
		bestConns = maxObservedStreaming
	}
	if bestConns <= 0 {
		bestConns = targetConns
	}
	if maxObservedStreaming > 0 && bestConns > maxObservedStreaming {
		bestConns = maxObservedStreaming
	}
	complete := allCompletedLocked()
	poolMu.Unlock()

	if fErr != nil {
		return bestConns, fErr
	}
	if !complete {
		return bestConns, fmt.Errorf("INTEGRITY_MISMATCH: download ended with incomplete segments")
	}
	return bestConns, nil
}

// handleWorkerFailure coordinates gradual 1-step concurrency reduction, upward-probe backoff,
// per-segment retries while other workers progress, and full-stall exhaustion.
func handleWorkerFailure(
	poolMu *sync.Mutex,
	segCtx context.Context,
	targetConns *int,
	activeWorkers *int,
	activeStreaming *int,
	reconnectingWorkers *int,
	lastStepDown *time.Time,
	stableSince *time.Time,
	probeInterval *time.Duration,
	lastProbeAt *time.Time,
	stallRounds *int,
	lastStallAdvance *time.Time,
	fatalErr *error,
	cancelSegs context.CancelFunc,
	opts DirectDownloadOptions,
	isConcurrencyRefusal bool,
	statusCode int,
	retryAfter time.Duration,
	detail string,
) (shouldExit bool, waitDuration time.Duration) {
	now := time.Now()
	poolMu.Lock()
	defer poolMu.Unlock()

	if segCtx.Err() != nil || *fatalErr != nil {
		return true, 0
	}

	*stableSince = now

	// Gradual 1-step reduction on concurrency/range/rate refusals
	if isConcurrencyRefusal && *targetConns > 1 {
		wasRecentProbe := !lastProbeAt.IsZero() && now.Sub(*lastProbeAt) <= 10*time.Second
		if wasRecentProbe {
			// Upward probe was rejected: revert immediately and back off next probe interval
			*targetConns--
			*lastStepDown = now
			*lastProbeAt = time.Time{}
			nextInterval := *probeInterval * 2
			if nextInterval > opts.MaxProbeInterval {
				nextInterval = opts.MaxProbeInterval
			}
			*probeInterval = nextInterval
		} else if now.Sub(*lastStepDown) >= opts.StepDownCooldown {
			*targetConns--
			*lastStepDown = now
		}

		// Excess worker yields its segment and exits cleanly
		if *activeWorkers > *targetConns {
			return true, 0
		}
	}

	// If other connections are actively streaming, never fail the task — just back off this worker briefly
	if *activeStreaming > 0 {
		wait := opts.StepDownCooldown + 200*time.Millisecond
		if wait < 100*time.Millisecond {
			wait = 100 * time.Millisecond
		}
		if retryAfter > wait {
			wait = retryAfter
		}
		if wait > 15*time.Second && retryAfter == 0 {
			wait = 15 * time.Second
		}
		return false, wait
	}

	// Zero active streaming connections: enter/continue Reconnecting backoff ladder
	*reconnectingWorkers++
	if lastStallAdvance.IsZero() || now.Sub(*lastStallAdvance) >= 900*time.Millisecond {
		*stallRounds++
		*lastStallAdvance = now
	}

	if *stallRounds > len(opts.BackoffLadder) {
		var err error
		if statusCode == 429 || statusCode == 503 || isRateLimitOrConcurrencyBody(detail) {
			err = fmt.Errorf("RATE_LIMITED_EXHAUSTED: %s", detail)
		} else if statusCode == 403 || statusCode == 401 {
			err = fmt.Errorf("LINK_EXPIRED: %s", detail)
		} else {
			err = fmt.Errorf("NETWORK_EXHAUSTED: %s", detail)
		}
		*fatalErr = err
		cancelSegs()
		return true, 0
	}

	idx := *stallRounds - 1
	if idx < 0 {
		idx = 0
	}
	if idx >= len(opts.BackoffLadder) {
		idx = len(opts.BackoffLadder) - 1
	}
	wait := opts.BackoffLadder[idx]
	if retryAfter > wait {
		wait = retryAfter
	}
	return false, wait
}
