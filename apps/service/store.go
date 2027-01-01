package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

type AppStore struct {
	mu                 sync.RWMutex
	dataDir            string
	settingsPath       string
	tasksPath          string
	historyPath        string
	searchHistoryPath  string
	bookmarksPath      string
	browserHistoryPath string
	hostProfilesPath   string

	settings       AppSettings
	tasks          []DownloadTask
	history        []HistoryEntry
	searchHistory  []string
	bookmarks      []BrowserBookmark
	browserHistory []BrowserHistoryItem
	hostProfiles   map[string]HostProfile
}

func NewAppStore(dataDir, defaultDownloadDir string) *AppStore {
	_ = ensureDir(dataDir)
	s := &AppStore{
		dataDir:            dataDir,
		settingsPath:       filepath.Join(dataDir, "settings.json"),
		tasksPath:          filepath.Join(dataDir, "tasks.json"),
		historyPath:        filepath.Join(dataDir, "history.json"),
		searchHistoryPath:  filepath.Join(dataDir, "search-history.json"),
		bookmarksPath:      filepath.Join(dataDir, "browser-bookmarks.json"),
		browserHistoryPath: filepath.Join(dataDir, "browser-history.json"),
		hostProfilesPath:   filepath.Join(dataDir, "host-profiles.json"),
	}
	s.settings = s.loadSettings(defaultDownloadDir)
	s.loadJSON(s.tasksPath, &s.tasks)
	if s.tasks == nil {
		s.tasks = []DownloadTask{}
	}
	s.loadJSON(s.historyPath, &s.history)
	if s.history == nil {
		s.history = []HistoryEntry{}
	}
	s.loadJSON(s.searchHistoryPath, &s.searchHistory)
	if s.searchHistory == nil {
		s.searchHistory = []string{}
	}
	s.loadJSON(s.bookmarksPath, &s.bookmarks)
	if len(s.bookmarks) == 0 {
		now := time.Now().UnixMilli()
		s.bookmarks = []BrowserBookmark{
			{ID: "bm-yt", Title: "YouTube", URL: "https://www.youtube.com", CreatedAt: now},
			{ID: "bm-gg", Title: "Google", URL: "https://www.google.com", CreatedAt: now},
		}
	}
	s.loadJSON(s.browserHistoryPath, &s.browserHistory)
	if s.browserHistory == nil {
		s.browserHistory = []BrowserHistoryItem{}
	}
	s.loadJSON(s.hostProfilesPath, &s.hostProfiles)
	if s.hostProfiles == nil {
		s.hostProfiles = map[string]HostProfile{}
	}

	// Crash recovery & integrity cleanup:
	// 1. Remove broken "completed" tasks whose file is missing or 0 bytes.
	// 2. Mark any interrupted downloading/merging/analyzing task as paused so it can resume cleanly.
	modified := false
	cleaned := make([]DownloadTask, 0, len(s.tasks))
	for _, t := range s.tasks {
		if t.Status == "completed" {
			st, err := os.Stat(t.OutputPath)
			if t.OutputPath == "" || err != nil || st.Size() <= 0 {
				modified = true
				continue
			}
		}
		if t.Status == "downloading" || t.Status == "merging" || t.Status == "analyzing" {
			t.Status = "paused"
			t.SpeedBytesPerSec = 0
			t.EtaSeconds = 0
			modified = true
		}
		cleaned = append(cleaned, t)
	}
	s.tasks = cleaned
	if modified {
		_ = s.saveJSON(s.tasksPath, s.tasks)
	}
	return s
}

func (s *AppStore) loadJSON(path string, target any) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return
	}
	_ = json.Unmarshal(raw, target)
}

func (s *AppStore) saveJSON(path string, data any) error {
	_ = ensureDir(filepath.Dir(path))
	raw, err := json.MarshalIndent(data, "", "  ")
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func (s *AppStore) loadSettings(defaultDownloadDir string) AppSettings {
	defaults := AppSettings{
		Language:           "ar",
		DefaultDownloadDir: defaultDownloadDir,
		CategoryFolders: map[string]string{
			"Videos":     filepath.Join(defaultDownloadDir, "Videos"),
			"Music":      filepath.Join(defaultDownloadDir, "Music"),
			"Documents":  filepath.Join(defaultDownloadDir, "Documents"),
			"Programs":   filepath.Join(defaultDownloadDir, "Programs"),
			"Compressed": filepath.Join(defaultDownloadDir, "Compressed"),
			"Images":     filepath.Join(defaultDownloadDir, "Images"),
			"Other":      filepath.Join(defaultDownloadDir, "Other"),
		},
		AutoSortCategories:          true,
		DefaultVideoQuality:         "1080",
		DefaultAudioFormat:          "mp3",
		DefaultAudioBitrate:         320,
		MaxConcurrentDownloads:      3,
		ConnectionsPerFile:          8,
		SpeedLimitKBps:              0,
		NotifyOnComplete:            true,
		AutoOpenDownloadWindow:      true,
		MainWindowBounds:            &WindowBounds{Width: 1240, Height: 800},
		DownloadWindowBounds:        &WindowBounds{Width: 620, Height: 480},
		StartWithWindows:            true,
		StartMinimizedToTray:        true,
		ClipboardMonitoring:         true,
		InterceptBrowserDownloads:   true,
		SkipDownloadInfoDialog:      false,
		PdfAutoDetect:               true,
		InterceptMinSizeKB:          0,
		InterceptExcludedSites:      []string{},
		InterceptExcludedExtensions: []string{},
		SitePdfActions:              map[string]string{},
		AdBlockEnabled:              true,
		AdBlockAllowlist:            []string{},
		BrowserMobileUA:             false,
		FirstRunCompleted:           false,
		ApiPort:                     45731,
		ApiToken:                    randomHexToken(32),
	}

	raw, err := os.ReadFile(s.settingsPath)
	if err == nil {
		// Merge into defaults so missing fields keep defaults while existing user settings are preserved 100%
		merged := defaults
		if json.Unmarshal(raw, &merged) == nil {
			if merged.CategoryFolders == nil {
				merged.CategoryFolders = map[string]string{}
			}
			for k, v := range defaults.CategoryFolders {
				if _, exists := merged.CategoryFolders[k]; !exists {
					merged.CategoryFolders[k] = v
				}
			}
			if merged.SitePdfActions == nil {
				merged.SitePdfActions = map[string]string{}
			}
			if merged.InterceptExcludedSites == nil {
				merged.InterceptExcludedSites = []string{}
			}
			if merged.InterceptExcludedExtensions == nil {
				merged.InterceptExcludedExtensions = []string{}
			}
			if merged.AdBlockAllowlist == nil {
				merged.AdBlockAllowlist = []string{}
			}
			if merged.ApiPort == 0 {
				merged.ApiPort = 45731
			}
			if len(merged.ApiToken) < 32 {
				merged.ApiToken = randomHexToken(32)
			}
			if merged.MaxConcurrentDownloads <= 0 {
				merged.MaxConcurrentDownloads = 3
			}
			if merged.ConnectionsPerFile <= 0 {
				merged.ConnectionsPerFile = 8
			}
			_ = s.saveJSON(s.settingsPath, merged)
			restrictFileToCurrentUser(s.settingsPath)
			return merged
		}
	}

	_ = s.saveJSON(s.settingsPath, defaults)
	restrictFileToCurrentUser(s.settingsPath)
	return defaults
}

func (s *AppStore) RotateToken() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.settings.ApiToken = randomHexToken(32)
	_ = s.saveJSON(s.settingsPath, s.settings)
	restrictFileToCurrentUser(s.settingsPath)
	return s.settings.ApiToken
}

func (s *AppStore) GetSettings() AppSettings {
	s.mu.RLock()
	defer s.mu.RUnlock()
	cp := s.settings
	cp.CategoryFolders = make(map[string]string, len(s.settings.CategoryFolders))
	for k, v := range s.settings.CategoryFolders {
		cp.CategoryFolders[k] = v
	}
	return cp
}

func (s *AppStore) UpdateSettingsRaw(patch map[string]any) AppSettings {
	s.mu.Lock()
	defer s.mu.Unlock()
	// Serialize current settings to map, merge patch keys, deserialize back
	curBytes, _ := json.Marshal(s.settings)
	var curMap map[string]any
	_ = json.Unmarshal(curBytes, &curMap)
	if curMap == nil {
		curMap = map[string]any{}
	}
	for k, v := range patch {
		if k == "apiToken" {
			// Never allow external patch to overwrite or downgrade the secret token
			continue
		}
		if k == "categoryFolders" {
			if newCats, ok := v.(map[string]any); ok {
				existing, _ := curMap["categoryFolders"].(map[string]any)
				if existing == nil {
					existing = map[string]any{}
				}
				for ck, cv := range newCats {
					existing[ck] = cv
				}
				curMap["categoryFolders"] = existing
				continue
			}
		}
		curMap[k] = v
	}
	mergedBytes, _ := json.Marshal(curMap)
	_ = json.Unmarshal(mergedBytes, &s.settings)
	_ = s.saveJSON(s.settingsPath, s.settings)
	return s.settings
}

func (s *AppStore) GetTasks() []DownloadTask {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]DownloadTask, len(s.tasks))
	copy(out, s.tasks)
	return out
}

func (s *AppStore) GetTask(id string) (DownloadTask, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, t := range s.tasks {
		if t.ID == id {
			return t, true
		}
	}
	return DownloadTask{}, false
}

func (s *AppStore) PrependTask(task DownloadTask) {
	s.mu.Lock()
	s.tasks = append([]DownloadTask{task}, s.tasks...)
	_ = s.saveJSON(s.tasksPath, s.tasks)
	s.mu.Unlock()
}

func (s *AppStore) UpdateTask(task DownloadTask, persist bool) {
	s.mu.Lock()
	for i := range s.tasks {
		if s.tasks[i].ID == task.ID {
			s.tasks[i] = task
			break
		}
	}
	if persist {
		_ = s.saveJSON(s.tasksPath, s.tasks)
	}
	s.mu.Unlock()
}

func (s *AppStore) SaveTasks() {
	s.mu.RLock()
	defer s.mu.RUnlock()
	_ = s.saveJSON(s.tasksPath, s.tasks)
}

func (s *AppStore) RemoveTask(id string) (DownloadTask, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i, t := range s.tasks {
		if t.ID == id {
			s.tasks = append(s.tasks[:i], s.tasks[i+1:]...)
			_ = s.saveJSON(s.tasksPath, s.tasks)
			return t, true
		}
	}
	return DownloadTask{}, false
}

func (s *AppStore) MoveTask(id, dir string) []DownloadTask {
	s.mu.Lock()
	defer s.mu.Unlock()
	idx := -1
	for i, t := range s.tasks {
		if t.ID == id {
			idx = i
			break
		}
	}
	if idx == -1 {
		out := make([]DownloadTask, len(s.tasks))
		copy(out, s.tasks)
		return out
	}
	target := idx + 1
	if dir == "up" {
		target = idx - 1
	}
	if target >= 0 && target < len(s.tasks) {
		s.tasks[idx], s.tasks[target] = s.tasks[target], s.tasks[idx]
		_ = s.saveJSON(s.tasksPath, s.tasks)
	}
	out := make([]DownloadTask, len(s.tasks))
	copy(out, s.tasks)
	return out
}

func (s *AppStore) GetHistory() []HistoryEntry {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]HistoryEntry, len(s.history))
	copy(out, s.history)
	return out
}

func (s *AppStore) AddHistory(entry HistoryEntry) []HistoryEntry {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.history = append([]HistoryEntry{entry}, s.history...)
	if len(s.history) > 2000 {
		s.history = s.history[:2000]
	}
	_ = s.saveJSON(s.historyPath, s.history)
	out := make([]HistoryEntry, len(s.history))
	copy(out, s.history)
	return out
}

func (s *AppStore) ClearHistory() {
	s.mu.Lock()
	s.history = []HistoryEntry{}
	_ = s.saveJSON(s.historyPath, s.history)
	s.mu.Unlock()
}

func (s *AppStore) GetSearchHistory() []string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]string, len(s.searchHistory))
	copy(out, s.searchHistory)
	return out
}

func (s *AppStore) AddSearchHistory(q string) []string {
	clean := strings.TrimSpace(q)
	if clean == "" {
		return s.GetSearchHistory()
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	next := []string{clean}
	for _, old := range s.searchHistory {
		if old != clean {
			next = append(next, old)
		}
		if len(next) >= 25 {
			break
		}
	}
	s.searchHistory = next
	_ = s.saveJSON(s.searchHistoryPath, s.searchHistory)
	return next
}

func (s *AppStore) ClearSearchHistory() {
	s.mu.Lock()
	s.searchHistory = []string{}
	_ = s.saveJSON(s.searchHistoryPath, s.searchHistory)
	s.mu.Unlock()
}

func (s *AppStore) GetBookmarks() []BrowserBookmark {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]BrowserBookmark, len(s.bookmarks))
	copy(out, s.bookmarks)
	return out
}

func (s *AppStore) ToggleBookmark(title, rawURL string) []BrowserBookmark {
	s.mu.Lock()
	defer s.mu.Unlock()
	found := false
	next := make([]BrowserBookmark, 0, len(s.bookmarks))
	for _, b := range s.bookmarks {
		if b.URL == rawURL {
			found = true
			continue
		}
		next = append(next, b)
	}
	if !found {
		if title == "" {
			title = rawURL
		}
		next = append([]BrowserBookmark{{
			ID:        newUUID(),
			Title:     title,
			URL:       rawURL,
			CreatedAt: time.Now().UnixMilli(),
		}}, next...)
	}
	s.bookmarks = next
	_ = s.saveJSON(s.bookmarksPath, s.bookmarks)
	out := make([]BrowserBookmark, len(s.bookmarks))
	copy(out, s.bookmarks)
	return out
}

func (s *AppStore) GetBrowserHistory() []BrowserHistoryItem {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]BrowserHistoryItem, len(s.browserHistory))
	copy(out, s.browserHistory)
	return out
}

func (s *AppStore) AddBrowserHistory(title, rawURL string) {
	if rawURL == "" || (!strings.HasPrefix(rawURL, "http://") && !strings.HasPrefix(rawURL, "https://")) {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if title == "" {
		title = rawURL
	}
	item := BrowserHistoryItem{
		ID:        newUUID(),
		Title:     title,
		URL:       rawURL,
		VisitedAt: time.Now().UnixMilli(),
	}
	s.browserHistory = append([]BrowserHistoryItem{item}, s.browserHistory...)
	if len(s.browserHistory) > 500 {
		s.browserHistory = s.browserHistory[:500]
	}
	_ = s.saveJSON(s.browserHistoryPath, s.browserHistory)
}

func (s *AppStore) ClearBrowserHistory() {
	s.mu.Lock()
	s.browserHistory = []BrowserHistoryItem{}
	_ = s.saveJSON(s.browserHistoryPath, s.browserHistory)
	s.mu.Unlock()
}

func normalizeHostKey(host string) string {
	return strings.TrimPrefix(strings.ToLower(strings.TrimSpace(host)), "www.")
}

func (s *AppStore) GetHostProfile(host string) (HostProfile, bool) {
	key := normalizeHostKey(host)
	if key == "" {
		return HostProfile{}, false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	p, ok := s.hostProfiles[key]
	return p, ok
}

func (s *AppStore) GetAllHostProfiles() []HostProfile {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]HostProfile, 0, len(s.hostProfiles))
	for _, p := range s.hostProfiles {
		out = append(out, p)
	}
	// Simple insertion sort by Host for deterministic order
	for i := 1; i < len(out); i++ {
		j := i
		for j > 0 && out[j-1].Host > out[j].Host {
			out[j-1], out[j] = out[j], out[j-1]
			j--
		}
	}
	return out
}

func (s *AppStore) UpdateHostProfile(host string, maxStableConns int, observedSpeedBps float64) {
	key := normalizeHostKey(host)
	if key == "" || maxStableConns <= 0 {
		return
	}
	if maxStableConns > 16 {
		maxStableConns = 16
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.hostProfiles == nil {
		s.hostProfiles = map[string]HostProfile{}
	}
	cur, exists := s.hostProfiles[key]
	if !exists {
		cur = HostProfile{
			Host:             key,
			MaxStableConns:   maxStableConns,
			ObservedSpeedBps: observedSpeedBps,
			SampleCount:      1,
		}
	} else {
		cur.MaxStableConns = maxStableConns
		if observedSpeedBps > 0 {
			if cur.ObservedSpeedBps <= 0 {
				cur.ObservedSpeedBps = observedSpeedBps
			} else {
				cur.ObservedSpeedBps = cur.ObservedSpeedBps*0.6 + observedSpeedBps*0.4
			}
		}
		cur.SampleCount++
	}
	cur.LastUpdated = time.Now().UnixMilli()
	s.hostProfiles[key] = cur
	_ = s.saveJSON(s.hostProfilesPath, s.hostProfiles)
}

func (s *AppStore) ResetHostProfiles() {
	s.mu.Lock()
	s.hostProfiles = map[string]HostProfile{}
	_ = s.saveJSON(s.hostProfilesPath, s.hostProfiles)
	s.mu.Unlock()
}
