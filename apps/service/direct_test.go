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
	payload, md5B64, wantSHA := makeTestPayload(6 * 1024 * 1024)
	var blockServer atomic.Bool
	var bytesServed atomic.Int64

	var pausePhaseActive atomic.Bool
	pausePhaseActive.Store(true)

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
		// In phase 1, deterministically trigger server outage after serving initial chunks
		if pausePhaseActive.Load() && bytesServed.Add(1) > 4 {
			blockServer.Store(true)
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte("server busy"))
			return
		}
		serveRangePayload(w, r, payload, md5B64, 10*time.Millisecond, &blockServer)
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
				if downloaded > 128*1024 && !blockServer.Load() {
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
	pausePhaseActive.Store(false)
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

func TestSparsePreallocation32GBInstantNoZeroFill(t *testing.T) {
	tmpDir := t.TempDir()
	partPath := filepath.Join(tmpDir, "huge32gb.bin.mzpart")
	const size32GB = int64(32) * 1024 * 1024 * 1024

	start := time.Now()
	isSparse, err := prepareSparsePartFile(partPath, size32GB)
	if err != nil {
		t.Fatalf("prepareSparsePartFile failed: %v", err)
	}
	if !isSparse {
		t.Skip("temp volume does not support NTFS sparse files")
	}

	f, err := os.OpenFile(partPath, os.O_RDWR, 0o644)
	if err != nil {
		t.Fatalf("open sparse file: %v", err)
	}
	chunk := make([]byte, 1024*1024)
	for i := range chunk {
		chunk[i] = byte(i & 0xff)
	}
	// Write 1 MB at 28 GB offset (this previously froze Windows for minutes via NTFS VDL zero-fill!)
	if _, err := f.WriteAt(chunk, int64(28)*1024*1024*1024); err != nil {
		f.Close()
		t.Fatalf("WriteAt 28GB failed: %v", err)
	}
	if _, err := f.WriteAt(chunk, 0); err != nil {
		f.Close()
		t.Fatalf("WriteAt 0 failed: %v", err)
	}
	f.Close()
	elapsed := time.Since(start)

	if elapsed > 2*time.Second {
		t.Fatalf("32 GB sparse prep + 28 GB high-offset write took too long (%v) — possible zero-fill!", elapsed)
	}
	st, err := os.Stat(partPath)
	if err != nil || st.Size() != size32GB {
		t.Fatalf("expected logical size %d, got %v (%v)", size32GB, st, err)
	}
	t.Logf("SPARSE_32GB_OK: prepared 32 GB + wrote at 28 GB offset in %v (no zero-fill)", elapsed)
}

func TestInsufficientDiskSpaceFailsEarlyArabic(t *testing.T) {
	const fake500TB = int64(500) * 1024 * 1024 * 1024 * 1024
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Accept-Ranges", "bytes")
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Content-Length", strconv.FormatInt(fake500TB, 10))
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	tmpDir := t.TempDir()
	start := time.Now()
	var gotErr error
	runDirectDownloadWithOptions(context.Background(), DownloadTask{
		ID:             "test-500tb",
		URL:            srv.URL + "/huge500tb.iso",
		Filename:       "huge500tb.iso",
		Mode:           "direct",
		DestinationDir: tmpDir,
	}, 8, 0, &atomic.Bool{}, fastTestOptions(nil), DirectCallbacks{
		OnError: func(err error) { gotErr = err },
	})
	elapsed := time.Since(start)
	if gotErr == nil || !strings.Contains(gotErr.Error(), "INSUFFICIENT_DISK_SPACE") {
		t.Fatalf("expected INSUFFICIENT_DISK_SPACE error, got: %v", gotErr)
	}
	if elapsed > 2*time.Second {
		t.Fatalf("expected immediate failure, took %v", elapsed)
	}
	if _, err := os.Stat(filepath.Join(tmpDir, "huge500tb.iso.mzpart")); !os.IsNotExist(err) {
		t.Fatalf("should NOT have created .mzpart when disk space is insufficient")
	}
	fe := mapToFriendlyError(gotErr.Error())
	if fe.Code != "INSUFFICIENT_DISK_SPACE" || !strings.Contains(fe.MessageAr, "المساحة المتاحة") {
		t.Fatalf("unexpected FriendlyError: %+v", fe)
	}
	t.Logf("FREE_SPACE_GUARD_OK: failed in %v with code=%s msgAr=%s", elapsed, fe.Code, fe.MessageAr)
}

// TestLargeFileProof21GB runs a real 21 GB download on D: with Pause, full restart, Resume to 100%,
// and a second 21 GB Cancel mid-download when MZ_RUN_LARGE_PROOF=1.
func TestLargeFileProof21GB(t *testing.T) {
	if os.Getenv("MZ_RUN_LARGE_PROOF") != "1" {
		t.Skip("set MZ_RUN_LARGE_PROOF=1 to run 21 GB real-disk proof")
	}

	const totalSize = int64(21) * 1024 * 1024 * 1024 // 21 GB (22,548,578,304 bytes)
	// Reusable 1 MB deterministic pattern buffer (zero server disk I/O)
	pattern := make([]byte, 1024*1024)
	for i := range pattern {
		pattern[i] = byte((i*13 + 7) & 0xff)
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Accept-Ranges", "bytes")
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Content-Disposition", `attachment; filename="test-21gb.bin"`)
		if r.Method == http.MethodHead {
			w.Header().Set("Content-Length", strconv.FormatInt(totalSize, 10))
			w.WriteHeader(http.StatusOK)
			return
		}
		rng := r.Header.Get("Range")
		start := int64(0)
		end := totalSize - 1
		if strings.HasPrefix(rng, "bytes=") {
			parts := strings.SplitN(strings.TrimPrefix(rng, "bytes="), "-", 2)
			start, _ = strconv.ParseInt(parts[0], 10, 64)
			if len(parts) == 2 && parts[1] != "" {
				end, _ = strconv.ParseInt(parts[1], 10, 64)
			}
			if end >= totalSize {
				end = totalSize - 1
			}
			w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, totalSize))
			w.Header().Set("Content-Length", strconv.FormatInt(end-start+1, 10))
			w.WriteHeader(http.StatusPartialContent)
		} else {
			w.Header().Set("Content-Length", strconv.FormatInt(totalSize, 10))
			w.WriteHeader(http.StatusOK)
		}
		rem := end - start + 1
		for rem > 0 {
			if r.Context().Err() != nil {
				return
			}
			n := int64(len(pattern))
			if rem < n {
				n = rem
			}
			if _, err := w.Write(pattern[:n]); err != nil {
				return
			}
			rem -= n
		}
	}))
	defer srv.Close()

	proofRoot := `D:\Antigravity\.tmp\proof-21gb`
	_ = os.RemoveAll(proofRoot)
	_ = os.MkdirAll(proofRoot, 0o755)
	defer os.RemoveAll(proofRoot)

	dataDir := filepath.Join(proofRoot, "data")
	dlDir := filepath.Join(proofRoot, "downloads")

	// === Phase 1: Start 21 GB download via DownloadManager, verify immediate progress, Pause mid-way ===
	store1 := NewAppStore(dataDir, dlDir)
	mgr1 := NewDownloadManager(RuntimePaths{DataDir: dataDir, DefaultDownloadsDir: dlDir}, store1)
	task := mgr1.AddDownload(DownloadRequest{
		URL:            srv.URL + "/test-21gb.bin",
		Mode:           "direct",
		Filename:       "test-21gb.bin",
		DestinationDir: dlDir,
	})

	startWall := time.Now()
	var firstMoveElapsed time.Duration
	var bytesAtPause int64
	for {
		time.Sleep(150 * time.Millisecond)
		cur, ok := store1.GetTask(task.ID)
		if !ok {
			t.Fatalf("task disappeared")
		}
		if cur.Status == "failed" {
			t.Fatalf("21 GB task failed: %+v", cur.Error)
		}
		if firstMoveElapsed == 0 && cur.DownloadedBytes > 0 {
			firstMoveElapsed = time.Since(startWall)
			t.Logf("[21GB Phase1] FIRST_PROGRESS in %v: %.1f MB | conns=%d | speed=%.1f MB/s",
				firstMoveElapsed, float64(cur.DownloadedBytes)/(1024*1024), cur.Connections, cur.SpeedBytesPerSec/(1024*1024))
		}
		if cur.DownloadedBytes >= 2*1024*1024*1024 { // Pause after 2 GB
			pauseStart := time.Now()
			mgr1.PauseTask(task.ID)
			pauseLatency := time.Since(pauseStart)
			time.Sleep(300 * time.Millisecond)
			pausedTask, _ := store1.GetTask(task.ID)
			bytesAtPause = pausedTask.DownloadedBytes
			t.Logf("[21GB Phase1] PAUSED in %v at %.2f GB (%.1f%%) status=%s",
				pauseLatency, float64(bytesAtPause)/(1024*1024*1024), pausedTask.Progress, pausedTask.Status)
			if pauseLatency > 2*time.Second {
				t.Fatalf("Pause took too long: %v", pauseLatency)
			}
			break
		}
		if time.Since(startWall) > 120*time.Second {
			t.Fatalf("timed out waiting for 2 GB progress")
		}
	}
	if firstMoveElapsed > 3*time.Second {
		t.Fatalf("first progress took too long (%v) — possible startup freeze", firstMoveElapsed)
	}

	// === Phase 2: Simulate full app close & reopen from disk ===
	store1 = nil
	mgr1 = nil
	store2 := NewAppStore(dataDir, dlDir)
	mgr2 := NewDownloadManager(RuntimePaths{DataDir: dataDir, DefaultDownloadsDir: dlDir}, store2)
	reloaded, ok := store2.GetTask(task.ID)
	if !ok || reloaded.Status != "paused" {
		t.Fatalf("expected paused task after restart, got ok=%v status=%s", ok, reloaded.Status)
	}
	t.Logf("[21GB Phase2] REOPENED after restart: status=%s downloaded=%.2f GB",
		reloaded.Status, float64(reloaded.DownloadedBytes)/(1024*1024*1024))

	// Resume and run to 100% completion
	resumeStart := time.Now()
	mgr2.ResumeTask(task.ID)
	var lastLog time.Time
	var minAfterResume int64 = -1
	for {
		time.Sleep(500 * time.Millisecond)
		cur, _ := store2.GetTask(task.ID)
		if cur.Status == "failed" {
			t.Fatalf("21 GB resumed task failed: %+v", cur.Error)
		}
		if cur.DownloadedBytes > 0 && minAfterResume == -1 {
			minAfterResume = cur.DownloadedBytes
			if minAfterResume < bytesAtPause-32*1024*1024 {
				t.Fatalf("progress went backwards on resume: %d < %d", minAfterResume, bytesAtPause)
			}
		}
		if time.Since(lastLog) >= 5*time.Second {
			lastLog = time.Now()
			t.Logf("[21GB Resume t=%5.1fs] %.1f%% (%.2f / 21.00 GB) | conns=%d | cur=%.1f MB/s | avg=%.1f MB/s",
				time.Since(resumeStart).Seconds(), cur.Progress, float64(cur.DownloadedBytes)/(1024*1024*1024),
				cur.Connections, cur.SpeedBytesPerSec/(1024*1024), cur.AverageSpeedBytesPerSec/(1024*1024))
		}
		if cur.Status == "completed" {
			st, err := os.Stat(cur.OutputPath)
			if err != nil || st.Size() != totalSize {
				t.Fatalf("final file verification failed: err=%v size=%d want=%d", err, st.Size(), totalSize)
			}
			t.Logf("[21GB COMPLETE] file=%s size=%d bytes (21.00 GB) resumeElapsed=%.1fs avgSpeed=%.1f MB/s",
				filepath.Base(cur.OutputPath), st.Size(), time.Since(resumeStart).Seconds(), cur.AverageSpeedBytesPerSec/(1024*1024))
			_ = os.Remove(cur.OutputPath)
			break
		}
		if time.Since(resumeStart) > 10*time.Minute {
			t.Fatalf("timed out waiting for 21 GB completion")
		}
	}

	// === Phase 3: Start another 21 GB download and Cancel mid-way ===
	task2 := mgr2.AddDownload(DownloadRequest{
		URL:            srv.URL + "/test-21gb-cancel.bin",
		Mode:           "direct",
		Filename:       "test-21gb-cancel.bin",
		DestinationDir: dlDir,
	})
	for i := 0; i < 40; i++ {
		time.Sleep(100 * time.Millisecond)
		cur, _ := store2.GetTask(task2.ID)
		if cur.DownloadedBytes > 100*1024*1024 {
			break
		}
	}
	cancelStart := time.Now()
	mgr2.CancelTask(task2.ID, true)
	cancelLatency := time.Since(cancelStart)
	time.Sleep(600 * time.Millisecond)
	if _, err := os.Stat(filepath.Join(dlDir, "test-21gb-cancel.bin.mzpart")); !os.IsNotExist(err) {
		t.Fatalf("expected cancelled 21 GB .mzpart to be deleted")
	}
	if _, err := os.Stat(filepath.Join(dlDir, "test-21gb-cancel.bin.mzmeta.json")); !os.IsNotExist(err) {
		t.Fatalf("expected cancelled 21 GB .mzmeta.json to be deleted")
	}
	t.Logf("[21GB CANCEL_OK] cancelled in %v and cleaned up partials", cancelLatency)
}
