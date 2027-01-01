package main

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"regexp"
	"strings"
	"time"
)

var chromiumExtensionOriginRe = regexp.MustCompile(`^chrome-extension://[a-p]{32}$`)

func isAllowedOrigin(origin string) bool {
	if origin == "" {
		return true
	}
	// Allow only valid Chromium extension origins (never http://, https://, null, or file://).
	// Every request still requires the constant-time verified 64-char local bridge token.
	return chromiumExtensionOriginRe.MatchString(origin)
}

func constantTimeTokenMatch(provided, expected string) bool {
	if len(provided) == 0 || len(expected) == 0 {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(provided), []byte(expected)) == 1
}

func startHTTPServer(mgr *DownloadManager) (*http.Server, error) {
	settings := mgr.store.GetSettings()
	port := settings.ApiPort
	if port <= 0 {
		port = 45731
	}

	writeJSON := func(w http.ResponseWriter, status int, body any) {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(body)
	}

	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := strings.TrimSpace(r.Header.Get("Origin"))
		// Reject any web-page or unknown Origin (http://, https://, null, file://, other extensions)
		if origin != "" {
			if !isAllowedOrigin(origin) {
				writeJSON(w, http.StatusForbidden, map[string]any{"ok": false, "error": "Forbidden origin"})
				return
			}
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Vary", "Origin")
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
			w.Header().Set("Access-Control-Allow-Headers", "Content-Type, X-MZ-Token, Authorization")
		}

		// Also reject cross-site browser requests that omit Origin but send web Referer / Sec-Fetch-Site
		if origin == "" {
			sfs := strings.ToLower(strings.TrimSpace(r.Header.Get("Sec-Fetch-Site")))
			if sfs == "cross-site" || sfs == "same-site" {
				writeJSON(w, http.StatusForbidden, map[string]any{"ok": false, "error": "Forbidden cross-site request"})
				return
			}
			ref := strings.ToLower(strings.TrimSpace(r.Header.Get("Referer")))
			if strings.HasPrefix(ref, "http://") || strings.HasPrefix(ref, "https://") {
				writeJSON(w, http.StatusForbidden, map[string]any{"ok": false, "error": "Forbidden web referer"})
				return
			}
		}

		if r.Method == http.MethodOptions {
			if origin == "" {
				w.WriteHeader(http.StatusForbidden)
				return
			}
			w.WriteHeader(http.StatusNoContent)
			return
		}

		cur := mgr.store.GetSettings()
		path := r.URL.Path

		// Require valid token in header (never query string) on EVERY endpoint including /health & /events
		tok := r.Header.Get("X-MZ-Token")
		if tok == "" {
			if auth := r.Header.Get("Authorization"); strings.HasPrefix(auth, "Bearer ") {
				tok = strings.TrimPrefix(auth, "Bearer ")
			}
		}
		if !constantTimeTokenMatch(tok, cur.ApiToken) {
			writeJSON(w, http.StatusUnauthorized, map[string]any{"ok": false, "error": "Unauthorized"})
			return
		}

		// Authenticated health endpoint for extension & local Electron client
		if r.Method == http.MethodGet && path == "/health" {
			writeJSON(w, 200, map[string]any{
				"ok":                          true,
				"app":                         "MZ Downloader",
				"service":                     "mz-service",
				"version":                     "1.0.5",
				"language":                    cur.Language,
				"interceptBrowserDownloads":   cur.InterceptBrowserDownloads,
				"pdfAutoDetect":               cur.PdfAutoDetect,
				"skipDownloadInfoDialog":      cur.SkipDownloadInfoDialog,
				"interceptMinSizeKB":          cur.InterceptMinSizeKB,
				"interceptExcludedSites":      cur.InterceptExcludedSites,
				"interceptExcludedExtensions": cur.InterceptExcludedExtensions,
				"sitePdfActions":              cur.SitePdfActions,
			})
			return
		}

		// Server-Sent Events stream for thin Electron UI client
		if r.Method == http.MethodGet && path == "/events" {
			flusher, ok := w.(http.Flusher)
			if !ok {
				writeJSON(w, 500, map[string]any{"ok": false, "error": "streaming unsupported"})
				return
			}
			w.Header().Set("Content-Type", "text/event-stream")
			w.Header().Set("Cache-Control", "no-cache")
			w.Header().Set("Connection", "keep-alive")
			ch := mgr.SubscribeSSE()
			defer mgr.UnsubscribeSSE(ch)

			_, _ = w.Write([]byte(": connected\n\n"))
			flusher.Flush()

			keepAlive := time.NewTicker(25 * time.Second)
			defer keepAlive.Stop()
			for {
				select {
				case <-r.Context().Done():
					return
				case <-keepAlive.C:
					_, _ = w.Write([]byte(": ping\n\n"))
					flusher.Flush()
				case msg, open := <-ch:
					if !open {
						return
					}
					_, _ = w.Write(msg)
					flusher.Flush()
				}
			}
		}

		// Extension + UI endpoints
		switch {
		case r.Method == http.MethodPost && path == "/analyze":
			var body struct {
				URL string `json:"url"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			if strings.TrimSpace(body.URL) == "" {
				writeJSON(w, 400, map[string]any{"ok": false, "error": "Missing url"})
				return
			}
			ctx, cancel := context.WithTimeout(r.Context(), 60*time.Second)
			defer cancel()
			res, ferr := mgr.ytdlp.AnalyzeUrl(ctx, body.URL)
			if ferr != nil {
				writeJSON(w, 500, map[string]any{"ok": false, "error": ferr})
				return
			}
			writeJSON(w, 200, map[string]any{"ok": true, "data": res})

		case r.Method == http.MethodPost && path == "/download":
			var req DownloadRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			if strings.TrimSpace(req.URL) == "" {
				writeJSON(w, 400, map[string]any{"ok": false, "error": "Missing url"})
				return
			}
			task := mgr.AddDownload(req)
			writeJSON(w, 200, map[string]any{"ok": true, "task": task})

		case r.Method == http.MethodPost && path == "/tasks/batch":
			var reqs []DownloadRequest
			_ = json.NewDecoder(r.Body).Decode(&reqs)
			out := make([]DownloadTask, 0, len(reqs))
			for _, req := range reqs {
				if strings.TrimSpace(req.URL) != "" {
					out = append(out, mgr.AddDownload(req))
				}
			}
			writeJSON(w, 200, map[string]any{"ok": true, "tasks": out})

		case r.Method == http.MethodPost && path == "/intercept":
			var req InterceptRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			if strings.TrimSpace(req.URL) == "" {
				writeJSON(w, 400, map[string]any{"ok": false, "error": "Missing url"})
				return
			}
			writeJSON(w, 200, mgr.HandleIntercept(req))

		case r.Method == http.MethodPost && path == "/download-flipbook":
			var body struct {
				Title        string   `json:"title"`
				ImageUrls    []string `json:"imageUrls"`
				Cookies      string   `json:"cookies"`
				Referrer     string   `json:"referrer"`
				UserAgent    string   `json:"userAgent"`
				CombineToPdf bool     `json:"combineToPdf"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			if len(body.ImageUrls) == 0 {
				writeJSON(w, 400, map[string]any{"ok": false, "error": "Missing imageUrls"})
				return
			}
			hdrs := map[string]string{}
			if body.Cookies != "" {
				hdrs["Cookie"] = body.Cookies
			}
			if body.Referrer != "" {
				hdrs["Referer"] = body.Referrer
			}
			if body.UserAgent != "" {
				hdrs["User-Agent"] = body.UserAgent
			}
			res, err := mgr.DownloadFlipbook(body.Title, body.ImageUrls, hdrs, body.CombineToPdf)
			if err != nil {
				writeJSON(w, 500, map[string]any{"ok": false, "error": mapToFriendlyError(err.Error())})
				return
			}
			writeJSON(w, 200, map[string]any{"ok": true, "data": res})

		case r.Method == http.MethodPost && path == "/open-url":
			var body struct {
				URL string `json:"url"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			if body.URL != "" {
				mgr.OpenURLInUI(body.URL)
			} else {
				mgr.OpenMainUI()
			}
			writeJSON(w, 200, map[string]any{"ok": true})

		case r.Method == http.MethodPost && path == "/ui/open":
			mgr.OpenMainUI()
			writeJSON(w, 200, map[string]any{"ok": true})

		case r.Method == http.MethodGet && (path == "/downloads" || path == "/tasks"):
			tasks := mgr.store.GetTasks()
			if path == "/downloads" && len(tasks) > 20 {
				tasks = tasks[:20]
			}
			writeJSON(w, 200, map[string]any{"ok": true, "tasks": tasks})

		case r.Method == http.MethodPost && path == "/tasks/pause-all":
			mgr.PauseAll()
			writeJSON(w, 200, map[string]any{"ok": true})

		case r.Method == http.MethodPost && path == "/tasks/resume-all":
			mgr.ResumeAll()
			writeJSON(w, 200, map[string]any{"ok": true})

		case r.Method == http.MethodPost && path == "/tasks/cancel-all":
			var body struct {
				DeletePartial bool `json:"deletePartial"`
			}
			body.DeletePartial = true
			_ = json.NewDecoder(r.Body).Decode(&body)
			mgr.CancelAll(body.DeletePartial)
			writeJSON(w, 200, map[string]any{"ok": true})

		case r.Method == http.MethodPost && path == "/tasks/bulk":
			var body struct {
				IDs         []string `json:"ids"`
				Action      string   `json:"action"`
				DeleteFiles bool     `json:"deleteFiles"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			mgr.BulkAction(body.IDs, body.Action, body.DeleteFiles)
			writeJSON(w, 200, map[string]any{"ok": true})

		case strings.HasPrefix(path, "/tasks/"):
			rest := strings.TrimPrefix(path, "/tasks/")
			parts := strings.Split(rest, "/")
			taskID := parts[0]
			action := ""
			if len(parts) > 1 {
				action = parts[1]
			}
			if r.Method == http.MethodGet && action == "" {
				t, ok := mgr.store.GetTask(taskID)
				if !ok {
					writeJSON(w, 404, map[string]any{"ok": false, "task": nil})
					return
				}
				writeJSON(w, 200, map[string]any{"ok": true, "task": t})
				return
			}
			if r.Method == http.MethodPost {
				switch action {
				case "pause":
					writeJSON(w, 200, map[string]any{"ok": mgr.PauseTask(taskID)})
				case "resume", "retry":
					writeJSON(w, 200, map[string]any{"ok": mgr.ResumeTask(taskID)})
				case "cancel":
					var b struct {
						DeletePartial bool `json:"deletePartial"`
					}
					b.DeletePartial = true
					_ = json.NewDecoder(r.Body).Decode(&b)
					writeJSON(w, 200, map[string]any{"ok": mgr.CancelTask(taskID, b.DeletePartial)})
				case "remove":
					var b struct {
						DeleteFile bool `json:"deleteFile"`
					}
					_ = json.NewDecoder(r.Body).Decode(&b)
					writeJSON(w, 200, map[string]any{"ok": mgr.RemoveTask(taskID, b.DeleteFile)})
				case "move":
					var b struct {
						Dir string `json:"dir"`
					}
					_ = json.NewDecoder(r.Body).Decode(&b)
					writeJSON(w, 200, map[string]any{"ok": true, "tasks": mgr.MoveTask(taskID, b.Dir)})
				default:
					writeJSON(w, 404, map[string]any{"ok": false, "error": "Unknown task action"})
				}
				return
			}
			writeJSON(w, 405, map[string]any{"ok": false})

		case r.Method == http.MethodGet && path == "/history":
			writeJSON(w, 200, map[string]any{"ok": true, "history": mgr.store.GetHistory()})

		case r.Method == http.MethodPost && path == "/history/clear":
			mgr.store.ClearHistory()
			mgr.Broadcast("history-updated", []HistoryEntry{})
			writeJSON(w, 200, map[string]any{"ok": true})

		case r.Method == http.MethodGet && path == "/settings":
			writeJSON(w, 200, map[string]any{"ok": true, "settings": mgr.store.GetSettings()})

		case r.Method == http.MethodPost && path == "/settings":
			var patch map[string]any
			_ = json.NewDecoder(r.Body).Decode(&patch)
			updated := mgr.store.UpdateSettingsRaw(patch)
			mgr.SyncExtensionConfig()
			if v, ok := patch["startWithWindows"].(bool); ok {
				setStartWithWindows(v, mgr.paths.ServiceExePath)
			}
			mgr.Broadcast("settings-updated", updated)
			mgr.ProcessQueue()
			writeJSON(w, 200, map[string]any{"ok": true, "settings": updated})

		case r.Method == http.MethodPost && path == "/settings/intercept":
			var body struct {
				Enabled bool `json:"enabled"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			updated := mgr.store.UpdateSettingsRaw(map[string]any{"interceptBrowserDownloads": body.Enabled})
			mgr.Broadcast("settings-updated", updated)
			writeJSON(w, 200, map[string]any{"ok": true, "interceptBrowserDownloads": updated.InterceptBrowserDownloads})

		case r.Method == http.MethodGet && path == "/host-profiles":
			writeJSON(w, 200, map[string]any{"ok": true, "profiles": mgr.store.GetAllHostProfiles()})

		case r.Method == http.MethodPost && path == "/host-profiles/reset":
			mgr.store.ResetHostProfiles()
			writeJSON(w, 200, map[string]any{"ok": true, "profiles": []HostProfile{}})

		case r.Method == http.MethodPost && path == "/search":
			var body struct {
				Query  string `json:"query"`
				Source string `json:"source"`
				Limit  int    `json:"limit"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			if body.Query != "" && !strings.HasPrefix(body.Query, "http") {
				mgr.store.AddSearchHistory(body.Query)
			}
			ctx, cancel := context.WithTimeout(r.Context(), 45*time.Second)
			defer cancel()
			items, err := mgr.ytdlp.SearchMedia(ctx, body.Query, body.Source, body.Limit)
			if err != nil {
				writeJSON(w, 500, map[string]any{"ok": false, "error": mapToFriendlyError(err.Error())})
				return
			}
			writeJSON(w, 200, map[string]any{"ok": true, "items": items, "history": mgr.store.GetSearchHistory()})

		case r.Method == http.MethodPost && path == "/related":
			var body struct {
				URL   string `json:"url"`
				Title string `json:"title"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
			defer cancel()
			items := mgr.ytdlp.GetRelatedMedia(ctx, body.URL, body.Title)
			writeJSON(w, 200, map[string]any{"ok": true, "items": items})

		case r.Method == http.MethodGet && path == "/search-history":
			writeJSON(w, 200, map[string]any{"ok": true, "history": mgr.store.GetSearchHistory()})

		case r.Method == http.MethodPost && path == "/search-history/clear":
			mgr.store.ClearSearchHistory()
			writeJSON(w, 200, map[string]any{"ok": true})

		case r.Method == http.MethodGet && path == "/bookmarks":
			writeJSON(w, 200, map[string]any{"ok": true, "bookmarks": mgr.store.GetBookmarks()})

		case r.Method == http.MethodPost && path == "/bookmarks/toggle":
			var body struct {
				Title string `json:"title"`
				URL   string `json:"url"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			writeJSON(w, 200, map[string]any{"ok": true, "bookmarks": mgr.store.ToggleBookmark(body.Title, body.URL)})

		case r.Method == http.MethodGet && path == "/browser-history":
			writeJSON(w, 200, map[string]any{"ok": true, "history": mgr.store.GetBrowserHistory()})

		case r.Method == http.MethodPost && path == "/browser-history/add":
			var body struct {
				Title string `json:"title"`
				URL   string `json:"url"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			mgr.store.AddBrowserHistory(body.Title, body.URL)
			writeJSON(w, 200, map[string]any{"ok": true})

		case r.Method == http.MethodPost && path == "/browser-history/clear":
			mgr.store.ClearBrowserHistory()
			writeJSON(w, 200, map[string]any{"ok": true})

		case strings.HasPrefix(path, "/dialogs/"):
			rest := strings.TrimPrefix(path, "/dialogs/")
			parts := strings.Split(rest, "/")
			dialogID := parts[0]
			action := ""
			if len(parts) > 1 {
				action = parts[1]
			}
			if r.Method == http.MethodGet && action == "" {
				req, ok := mgr.GetPendingDialog(dialogID)
				if !ok {
					writeJSON(w, 404, map[string]any{"ok": false, "request": nil})
					return
				}
				writeJSON(w, 200, map[string]any{"ok": true, "request": req})
				return
			}
			if r.Method == http.MethodPost && action == "confirm" {
				var req DownloadRequest
				_ = json.NewDecoder(r.Body).Decode(&req)
				mgr.DeletePendingDialog(dialogID)
				task := mgr.AddDownload(req)
				writeJSON(w, 200, map[string]any{"ok": true, "task": task})
				return
			}
			if r.Method == http.MethodPost && action == "cancel" {
				mgr.DeletePendingDialog(dialogID)
				writeJSON(w, 200, map[string]any{"ok": true})
				return
			}
			writeJSON(w, 404, map[string]any{"ok": false})

		case r.Method == http.MethodGet && path == "/ytdlp/version":
			writeJSON(w, 200, map[string]any{"ok": true, "version": mgr.ytdlp.GetVersion()})

		case r.Method == http.MethodPost && path == "/ytdlp/update":
			ok, out, ver := mgr.ytdlp.UpdateYtdlp()
			writeJSON(w, 200, map[string]any{"ok": ok, "output": out, "version": ver})

		case r.Method == http.MethodPost && path == "/service/quit":
			writeJSON(w, 200, map[string]any{"ok": true})
			go func() {
				time.Sleep(100 * time.Millisecond)
				if mgr.onQuitRequested != nil {
					mgr.onQuitRequested()
				}
			}()

		default:
			writeJSON(w, 404, map[string]any{"ok": false, "error": "Not found"})
		}
	})

	addr := fmt.Sprintf("127.0.0.1:%d", port)
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return nil, err
	}
	srv := &http.Server{Handler: handler}
	go func() {
		_ = srv.Serve(ln)
	}()
	return srv, nil
}
