package main

import (
	"bytes"
	"context"
	"crypto/md5"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func makeTestPayload(size int) ([]byte, string, [32]byte) {
	data := make([]byte, size)
	for i := range data {
		data[i] = byte((i*31 + 17) & 0xff)
	}
	md5sum := md5.Sum(data)
	sha := sha256.Sum256(data)
	return data, base64.StdEncoding.EncodeToString(md5sum[:]), sha
}

func fastTestOptions(store HostProfileStore) DirectDownloadOptions {
	return DirectDownloadOptions{
		StepDownCooldown:     80 * time.Millisecond,
		InitialProbeInterval: 250 * time.Millisecond,
		MaxProbeInterval:     1 * time.Second,
		StableHoldForRecord:  120 * time.Millisecond,
		MinStealRemaining:    256 * 1024,
		BackoffLadder: []time.Duration{
			80 * time.Millisecond,
			120 * time.Millisecond,
			160 * time.Millisecond,
			200 * time.Millisecond,
		},
		IdleReadTimeout:  5 * time.Second,
		SupervisorTick:   40 * time.Millisecond,
		MetaSaveInterval: 200 * time.Millisecond,
		HostStore:        store,
	}
}

func serveRangePayload(w http.ResponseWriter, r *http.Request, payload []byte, contentMD5 string, chunkDelay time.Duration, abortFlag *atomic.Bool) {
	w.Header().Set("Accept-Ranges", "bytes")
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Disposition", `attachment; filename="payload.bin"`)
	if contentMD5 != "" {
		w.Header().Set("Content-MD5", contentMD5)
	}
	total := len(payload)
	if r.Method == http.MethodHead {
		w.Header().Set("Content-Length", strconv.Itoa(total))
		w.WriteHeader(http.StatusOK)
		return
	}
	rng := r.Header.Get("Range")
	if strings.HasPrefix(rng, "bytes=") {
		spec := strings.TrimPrefix(rng, "bytes=")
		parts := strings.SplitN(spec, "-", 2)
		start, _ := strconv.Atoi(parts[0])
		end := total - 1
		if len(parts) == 2 && parts[1] != "" {
			end, _ = strconv.Atoi(parts[1])
		}
		if start < 0 || start >= total || end < start {
			w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
			return
		}
		if end >= total {
			end = total - 1
		}
		slice := payload[start : end+1]
		w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, total))
		w.Header().Set("Content-Length", strconv.Itoa(len(slice)))
		w.WriteHeader(http.StatusPartialContent)
		for off := 0; off < len(slice); off += 32 * 1024 {
			if r.Context().Err() != nil {
				return
			}
			if abortFlag != nil && abortFlag.Load() {
				return
			}
			hi := off + 32*1024
			if hi > len(slice) {
				hi = len(slice)
			}
			_, _ = w.Write(slice[off:hi])
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			if chunkDelay > 0 {
				time.Sleep(chunkDelay)
			}
		}
		return
	}
	w.Header().Set("Content-Length", strconv.Itoa(total))
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(payload)
}

func TestDirectAdaptivePixeldrainStyleLimit(t *testing.T) {
	payload, md5B64, wantSHA := makeTestPayload(4 * 1024 * 1024) // 4 MB
	var active atomic.Int32
	var rejected403 atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodHead {
			serveRangePayload(w, r, payload, md5B64, 0, nil)
			return
		}
		cur := active.Add(1)
		defer active.Add(-1)
		if cur > 4 {
			rejected403.Add(1)
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"success":false,"value":"max_concurrent_downloads","message":"You have reached the maximum number of open download connections"}`))
			return
		}
		serveRangePayload(w, r, payload, md5B64, 4*time.Millisecond, nil)
	}))
	defer srv.Close()

	tmpDir := t.TempDir()
	store := NewAppStore(filepath.Join(tmpDir, "data"), filepath.Join(tmpDir, "dl"))
	opts := fastTestOptions(store)

	var maxSeenConns int
	var prevDown int64
	var completePath string
	var completeBytes int64
	var gotErr error
	var mu sync.Mutex

	task := DownloadTask{
		ID:             "test-pd-1",
		URL:            srv.URL + "/file/test",
		Mode:           "direct",
		DestinationDir: filepath.Join(tmpDir, "dl"),
	}
	delFlag := &atomic.Bool{}
	runDirectDownloadWithOptions(context.Background(), task, 8, 0, delFlag, opts, DirectCallbacks{
		OnProgress: func(downloaded, total int64, speed float64, connections int, stage string) {
			mu.Lock()
			if downloaded < prevDown {
				t.Errorf("progress went backwards: %d < %d", downloaded, prevDown)
			}
			prevDown = downloaded
			if connections > maxSeenConns {
				maxSeenConns = connections
			}
			mu.Unlock()
		},
		OnComplete: func(outputPath string, totalBytes int64) {
			completePath = outputPath
			completeBytes = totalBytes
		},
		OnError: func(err error) {
			gotErr = err
		},
	})

	if gotErr != nil {
		t.Fatalf("expected completion, got error: %v", gotErr)
	}
	if completeBytes != int64(len(payload)) {
		t.Fatalf("size mismatch: got %d want %d", completeBytes, len(payload))
	}
	raw, err := os.ReadFile(completePath)
	if err != nil {
		t.Fatalf("read output: %v", err)
	}
	if sha256.Sum256(raw) != wantSHA {
		t.Fatalf("SHA-256 mismatch on downloaded file")
	}
	if maxSeenConns < 3 || maxSeenConns > 4 {
		t.Fatalf("expected max live connections near 4, got %d", maxSeenConns)
	}
	if rejected403.Load() == 0 {
		t.Fatalf("expected at least one 403 rejection during initial 8->4 step-down")
	}

	// Verify per-host profile was learned
	hostKey := extractHostForProfile(srv.URL)
	prof, ok := store.GetHostProfile(hostKey)
	if !ok {
		t.Fatalf("expected host profile to be saved for %s", hostKey)
	}
	if prof.MaxStableConns < 3 || prof.MaxStableConns > 4 {
		t.Fatalf("expected learned MaxStableConns ~4, got %d", prof.MaxStableConns)
	}

	// Second download from same host should start at learned sweet spot (no initial storm)
	rejected403.Store(0)
	opts2 := fastTestOptions(store)
	opts2.InitialProbeInterval = 10 * time.Second // disable upward probe for this quick check
	task2 := DownloadTask{
		ID:                "test-pd-2",
		URL:               srv.URL + "/file/test2",
		Mode:              "direct",
		DestinationDir:    filepath.Join(tmpDir, "dl"),
		OverwriteExisting: true,
	}
	gotErr = nil
	completePath = ""
	runDirectDownloadWithOptions(context.Background(), task2, 8, 0, delFlag, opts2, DirectCallbacks{
		OnComplete: func(outputPath string, totalBytes int64) { completePath = outputPath },
		OnError:    func(err error) { gotErr = err },
	})
	if gotErr != nil {
		t.Fatalf("second download failed: %v", gotErr)
	}
	if rejected403.Load() != 0 {
		t.Fatalf("expected 0 rejections on second download using host profile, got %d", rejected403.Load())
	}
	if completePath == "" {
		t.Fatalf("second download did not complete")
	}
}

func TestDirectPermissiveHostFullConnections(t *testing.T) {
	payload, md5B64, wantSHA := makeTestPayload(4 * 1024 * 1024)
	var active atomic.Int32
	var peakActive atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodHead {
			cur := active.Add(1)
			for {
				p := peakActive.Load()
				if cur <= p || peakActive.CompareAndSwap(p, cur) {
					break
				}
			}
			defer active.Add(-1)
		}
		serveRangePayload(w, r, payload, md5B64, 5*time.Millisecond, nil)
	}))
	defer srv.Close()

	tmpDir := t.TempDir()
	store := NewAppStore(filepath.Join(tmpDir, "data"), filepath.Join(tmpDir, "dl"))
	task := DownloadTask{
		ID:             "test-perm",
		URL:            srv.URL + "/big.bin",
		Mode:           "direct",
		DestinationDir: filepath.Join(tmpDir, "dl"),
	}
	var outPath string
	var gotErr error
	runDirectDownloadWithOptions(context.Background(), task, 8, 0, &atomic.Bool{}, fastTestOptions(store), DirectCallbacks{
		OnComplete: func(p string, total int64) { outPath = p },
		OnError:    func(err error) { gotErr = err },
	})
	if gotErr != nil {
		t.Fatalf("permissive download failed: %v", gotErr)
	}
	if peakActive.Load() < 6 {
		t.Fatalf("expected high parallel connections (up to 8), peak was %d", peakActive.Load())
	}
	raw, _ := os.ReadFile(outPath)
	if sha256.Sum256(raw) != wantSHA {
		t.Fatalf("SHA-256 mismatch")
	}
}

func TestDirectRetryAfterAndReconnectingStatus(t *testing.T) {
	payload, md5B64, wantSHA := makeTestPayload(2 * 1024 * 1024)
	start := time.Now()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodHead {
			serveRangePayload(w, r, payload, md5B64, 0, nil)
			return
		}
		if time.Since(start) < 600*time.Millisecond {
			w.Header().Set("Retry-After", "1")
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = w.Write([]byte("rate limited"))
			return
		}
		serveRangePayload(w, r, payload, md5B64, 2*time.Millisecond, nil)
	}))
	defer srv.Close()

	tmpDir := t.TempDir()
	task := DownloadTask{
		ID:             "test-429",
		URL:            srv.URL + "/throttled.bin",
		Mode:           "direct",
		DestinationDir: filepath.Join(tmpDir, "dl"),
	}
	var sawReconnecting atomic.Bool
	var outPath string
	var gotErr error
	runDirectDownloadWithOptions(context.Background(), task, 4, 0, &atomic.Bool{}, fastTestOptions(nil), DirectCallbacks{
		OnProgress: func(downloaded, total int64, speed float64, connections int, stage string) {
			if stage == "reconnecting" && connections == 0 {
				sawReconnecting.Store(true)
			}
		},
		OnComplete: func(p string, total int64) { outPath = p },
		OnError:    func(err error) { gotErr = err },
	})
	if gotErr != nil {
		t.Fatalf("expected recovery after 429, got: %v", gotErr)
	}
	if !sawReconnecting.Load() {
		t.Fatalf("expected to see reconnecting stage with 0 connections during 429 backoff")
	}
	raw, _ := os.ReadFile(outPath)
	if sha256.Sum256(raw) != wantSHA {
		t.Fatalf("SHA-256 mismatch")
	}
}

func TestDirectPauseResumeAndCancelMidRecovery(t *testing.T) {
	payload, md5B64, wantSHA := makeTestPayload(2 * 1024 * 1024)
	var blockServer atomic.Bool
	var bytesServed atomic.Int64

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodHead {
			serveRangePayload(w, r, payload, md5B64, 0, nil)
			return
		}
		if blockServer.Load() {
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte("server busy"))
			return
		}
		bytesServed.Add(1)
		serveRangePayload(w, r, payload, md5B64, 6*time.Millisecond, &blockServer)
	}))
	defer srv.Close()

	tmpDir := t.TempDir()
	dlDir := filepath.Join(tmpDir, "dl")
	task := DownloadTask{
		ID:             "test-pause-rec",
		URL:            srv.URL + "/file.bin",
		Filename:       "file.bin",
		Mode:           "direct",
		DestinationDir: dlDir,
	}

	// Phase 1: Download some bytes, flip server to 503 so it enters reconnecting, then Pause (cancel ctx, keep partial)
	ctx1, cancel1 := context.WithCancel(context.Background())
	delFlag1 := &atomic.Bool{}
	delFlag1.Store(false)
	var downBeforePause atomic.Int64

	done1 := make(chan struct{})
	go func() {
		defer close(done1)
		runDirectDownloadWithOptions(ctx1, task, 4, 0, delFlag1, fastTestOptions(nil), DirectCallbacks{
			OnProgress: func(downloaded, total int64, speed float64, connections int, stage string) {
				if downloaded > 256*1024 && !blockServer.Load() {
					downBeforePause.Store(downloaded)
					blockServer.Store(true)
				}
				if blockServer.Load() && stage == "reconnecting" {
					cancel1()
				}
			},
		})
	}()
	select {
	case <-done1:
	case <-time.After(10 * time.Second):
		cancel1()
		t.Fatalf("timed out waiting for pause during recovery")
	}

	partPath := filepath.Join(dlDir, "file.bin.mzpart")
	metaPath := filepath.Join(dlDir, "file.bin.mzmeta.json")
	if _, err := os.Stat(partPath); err != nil {
		t.Fatalf("expected .mzpart preserved on pause: %v", err)
	}
	if _, err := os.Stat(metaPath); err != nil {
		t.Fatalf("expected .mzmeta.json preserved on pause: %v", err)
	}

	// Phase 2: Server recovers, Resume download -> must not go backwards and must complete intact
	blockServer.Store(false)
	var outPath string
	var gotErr error
	var minSeenOnResume int64 = -1
	runDirectDownloadWithOptions(context.Background(), task, 4, 0, &atomic.Bool{}, fastTestOptions(nil), DirectCallbacks{
		OnProgress: func(downloaded, total int64, speed float64, connections int, stage string) {
			if minSeenOnResume == -1 && downloaded > 0 {
				minSeenOnResume = downloaded
			}
		},
		OnComplete: func(p string, total int64) { outPath = p },
		OnError:    func(err error) { gotErr = err },
	})
	if gotErr != nil {
		t.Fatalf("resume failed: %v", gotErr)
	}
	if minSeenOnResume < 128*1024 {
		t.Fatalf("expected resume to continue from partial data, started at %d", minSeenOnResume)
	}
	raw, _ := os.ReadFile(outPath)
	if !bytes.Equal(raw, payload) || sha256.Sum256(raw) != wantSHA {
		t.Fatalf("resumed file content mismatch")
	}

	// Phase 3: Cancel another download mid-recovery with deletePartial=true -> instant cancel & cleanup
	blockServer.Store(true)
	taskCancel := DownloadTask{
		ID:             "test-cancel-rec",
		URL:            srv.URL + "/cancel.bin",
		Filename:       "cancel.bin",
		Mode:           "direct",
		DestinationDir: dlDir,
	}
	ctx2, cancel2 := context.WithCancel(context.Background())
	delFlag2 := &atomic.Bool{}
	delFlag2.Store(true)
	done2 := make(chan struct{})
	go func() {
		defer close(done2)
		runDirectDownloadWithOptions(ctx2, taskCancel, 4, 0, delFlag2, fastTestOptions(nil), DirectCallbacks{
			OnProgress: func(downloaded, total int64, speed float64, connections int, stage string) {
				if stage == "reconnecting" {
					cancel2()
				}
			},
		})
	}()
	select {
	case <-done2:
	case <-time.After(5 * time.Second):
		cancel2()
		t.Fatalf("timed out waiting for cancel mid-recovery")
	}
	if _, err := os.Stat(filepath.Join(dlDir, "cancel.bin.mzpart")); !os.IsNotExist(err) {
		t.Fatalf("expected .mzpart deleted on cancel")
	}
	if _, err := os.Stat(filepath.Join(dlDir, "cancel.bin.mzmeta.json")); !os.IsNotExist(err) {
		t.Fatalf("expected .mzmeta.json deleted on cancel")
	}
}

func TestDirectChecksumMismatchAndNotFound(t *testing.T) {
	payload, _, _ := makeTestPayload(1024 * 1024)
	badMD5 := base64.StdEncoding.EncodeToString(make([]byte, 16)) // all zeros

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/missing") {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		serveRangePayload(w, r, payload, badMD5, 0, nil)
	}))
	defer srv.Close()

	tmpDir := t.TempDir()
	var gotErr error
	runDirectDownloadWithOptions(context.Background(), DownloadTask{
		ID:             "test-404",
		URL:            srv.URL + "/missing",
		Mode:           "direct",
		DestinationDir: tmpDir,
	}, 4, 0, &atomic.Bool{}, fastTestOptions(nil), DirectCallbacks{
		OnError: func(err error) { gotErr = err },
	})
	if gotErr == nil || !strings.Contains(gotErr.Error(), "NOT_FOUND") {
		t.Fatalf("expected NOT_FOUND error, got: %v", gotErr)
	}

	gotErr = nil
	completed := false
	runDirectDownloadWithOptions(context.Background(), DownloadTask{
		ID:             "test-bad-md5",
		URL:            srv.URL + "/badmd5",
		Mode:           "direct",
		DestinationDir: tmpDir,
	}, 4, 0, &atomic.Bool{}, fastTestOptions(nil), DirectCallbacks{
		OnComplete: func(string, int64) { completed = true },
		OnError:    func(err error) { gotErr = err },
	})
	if completed {
		t.Fatalf("should NOT mark completed on checksum mismatch")
	}
	if gotErr == nil || !strings.Contains(gotErr.Error(), "INTEGRITY_MISMATCH") {
		t.Fatalf("expected INTEGRITY_MISMATCH error, got: %v", gotErr)
	}
}

// TestLiveProofPixeldrainAndPermissive runs real-world downloads when MZ_RUN_LIVE_PROOF=1.
func TestLiveProofPixeldrainAndPermissive(t *testing.T) {
	if os.Getenv("MZ_RUN_LIVE_PROOF") != "1" {
		t.Skip("set MZ_RUN_LIVE_PROOF=1 to run live network proof")
	}

	proofRoot := `D:\Antigravity\.tmp\proof-live`
	_ = os.RemoveAll(proofRoot)
	_ = os.MkdirAll(proofRoot, 0o755)
	defer os.RemoveAll(proofRoot)

	dataDir := filepath.Join(proofRoot, "data")
	dlDir := filepath.Join(proofRoot, "downloads")
	store := NewAppStore(dataDir, dlDir)

	// 1. Real Pixeldrain ~1.015 GB download with 8 configured connections, zero manual retries
	t.Log("=== PROOF 1: Pixeldrain 1.015 GB with 8 configured connections ===")
	pdURL := "https://pixeldrain.com/api/file/N6hPcSJs?download"
	pdTask := DownloadTask{
		ID:             "proof-pixeldrain",
		URL:            pdURL,
		Mode:           "direct",
		DestinationDir: dlDir,
	}
	pdStart := time.Now()
	var pdLastLog time.Time
	var pdOutPath string
	var pdOutBytes int64
	var pdErr error
	var pdMaxConns int
	var pdPrevDown int64
	var pdMu sync.Mutex

	runDirectDownload(context.Background(), pdTask, 8, 0, &atomic.Bool{}, store, DirectCallbacks{
		OnProgress: func(downloaded, total int64, speed float64, connections int, stage string) {
			pdMu.Lock()
			defer pdMu.Unlock()
			if downloaded < pdPrevDown {
				t.Errorf("Pixeldrain progress went backwards: %d < %d", downloaded, pdPrevDown)
			}
			pdPrevDown = downloaded
			if connections > pdMaxConns {
				pdMaxConns = connections
			}
			if time.Since(pdLastLog) >= 10*time.Second || pdLastLog.IsZero() {
				pdLastLog = time.Now()
				elapsed := time.Since(pdStart).Seconds()
				if elapsed < 0.1 {
					elapsed = 0.1
				}
				pct := 0.0
				if total > 0 {
					pct = float64(downloaded) / float64(total) * 100
				}
				avgMBs := float64(downloaded) / elapsed / (1024 * 1024)
				curMBs := speed / (1024 * 1024)
				t.Logf("[Pixeldrain t=%5.1fs] %.1f%% (%.1f / %.1f MB) | conns=%d | cur=%.2f MB/s | avg=%.2f MB/s | stage=%s",
					elapsed, pct, float64(downloaded)/(1024*1024), float64(total)/(1024*1024), connections, curMBs, avgMBs, stage)
			}
		},
		OnComplete: func(outputPath string, totalBytes int64) {
			pdOutPath = outputPath
			pdOutBytes = totalBytes
		},
		OnError: func(err error) {
			pdErr = err
		},
	})
	pdElapsed := time.Since(pdStart).Seconds()
	if pdErr != nil {
		t.Fatalf("Pixeldrain download failed: %v", pdErr)
	}
	if pdOutBytes != 1065053676 {
		t.Fatalf("Pixeldrain size mismatch: got %d, want 1065053676", pdOutBytes)
	}
	pdAvgMBs := float64(pdOutBytes) / pdElapsed / (1024 * 1024)
	t.Logf("PIXELDRAIN_COMPLETE: file=%s size=%d bytes elapsed=%.1fs avgSpeed=%.2f MB/s maxConns=%d",
		filepath.Base(pdOutPath), pdOutBytes, pdElapsed, pdAvgMBs, pdMaxConns)

	if prof, ok := store.GetHostProfile("pixeldrain.com"); ok {
		t.Logf("PIXELDRAIN_HOST_PROFILE: host=%s maxStableConns=%d observedSpeed=%.2f MB/s samples=%d",
			prof.Host, prof.MaxStableConns, prof.ObservedSpeedBps/(1024*1024), prof.SampleCount)
	} else {
		t.Errorf("Expected host profile for pixeldrain.com to be saved")
	}

	// Remove large file right away to keep disk usage low
	_ = os.Remove(pdOutPath)

	// 2. Real permissive host (GitHub Releases CDN, ~164 MB) with 8 configured connections
	t.Log("=== PROOF 2: Permissive Host (GitHub Releases CDN) with 8 configured connections ===")
	ghURL := "https://github.com/MZaki2006/mz-downloader/releases/download/v1.0.3/MZ-Downloader-Setup-v1.0.3-win-x64.exe"
	ghTask := DownloadTask{
		ID:             "proof-github",
		URL:            ghURL,
		Mode:           "direct",
		DestinationDir: dlDir,
	}
	ghStart := time.Now()
	var ghLastLog time.Time
	var ghOutPath string
	var ghOutBytes int64
	var ghErr error
	var ghMaxConns int
	var ghMu sync.Mutex

	runDirectDownload(context.Background(), ghTask, 8, 0, &atomic.Bool{}, store, DirectCallbacks{
		OnProgress: func(downloaded, total int64, speed float64, connections int, stage string) {
			ghMu.Lock()
			defer ghMu.Unlock()
			if connections > ghMaxConns {
				ghMaxConns = connections
			}
			if time.Since(ghLastLog) >= 5*time.Second || ghLastLog.IsZero() {
				ghLastLog = time.Now()
				elapsed := time.Since(ghStart).Seconds()
				if elapsed < 0.1 {
					elapsed = 0.1
				}
				pct := 0.0
				if total > 0 {
					pct = float64(downloaded) / float64(total) * 100
				}
				t.Logf("[GitHub t=%5.1fs] %.1f%% (%.1f / %.1f MB) | conns=%d | cur=%.2f MB/s | avg=%.2f MB/s | stage=%s",
					elapsed, pct, float64(downloaded)/(1024*1024), float64(total)/(1024*1024), connections, speed/(1024*1024), float64(downloaded)/elapsed/(1024*1024), stage)
			}
		},
		OnComplete: func(outputPath string, totalBytes int64) {
			ghOutPath = outputPath
			ghOutBytes = totalBytes
		},
		OnError: func(err error) {
			ghErr = err
		},
	})
	ghElapsed := time.Since(ghStart).Seconds()
	if ghErr != nil {
		t.Fatalf("GitHub permissive download failed: %v", ghErr)
	}
	if ghOutBytes != 172563103 {
		t.Fatalf("GitHub size mismatch: got %d, want 172563103", ghOutBytes)
	}
	if ghMaxConns < 6 {
		t.Errorf("Expected permissive host to use full configured connections (~8), got max=%d", ghMaxConns)
	}
	t.Logf("GITHUB_COMPLETE: file=%s size=%d bytes elapsed=%.1fs avgSpeed=%.2f MB/s maxConns=%d",
		filepath.Base(ghOutPath), ghOutBytes, ghElapsed, float64(ghOutBytes)/ghElapsed/(1024*1024), ghMaxConns)
	_ = os.Remove(ghOutPath)
}
