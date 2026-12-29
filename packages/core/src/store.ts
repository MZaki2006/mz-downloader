import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import {
  AppSettings,
  BrowserBookmark,
  BrowserHistoryItem,
  DEFAULT_API_PORT,
  DownloadTask,
  HistoryEntry,
} from '@mz/shared';
import { ensureDir } from './paths';

export class AppStore {
  private settingsPath: string;
  private tasksPath: string;
  private historyPath: string;
  private searchHistoryPath: string;
  private bookmarksPath: string;
  private browserHistoryPath: string;
  private settings: AppSettings;
  private tasks: DownloadTask[] = [];
  private history: HistoryEntry[] = [];
  private searchHistory: string[] = [];
  private bookmarks: BrowserBookmark[] = [];
  private browserHistory: BrowserHistoryItem[] = [];

  constructor(private dataDir: string, defaultDownloadDir: string) {
    ensureDir(dataDir);
    this.settingsPath = path.join(dataDir, 'settings.json');
    this.tasksPath = path.join(dataDir, 'tasks.json');
    this.historyPath = path.join(dataDir, 'history.json');
    this.searchHistoryPath = path.join(dataDir, 'search-history.json');
    this.bookmarksPath = path.join(dataDir, 'browser-bookmarks.json');
    this.browserHistoryPath = path.join(dataDir, 'browser-history.json');

    this.settings = this.loadSettings(defaultDownloadDir);
    this.tasks = this.loadJson<DownloadTask[]>(this.tasksPath, []);
    this.history = this.loadJson<HistoryEntry[]>(this.historyPath, []);
    this.searchHistory = this.loadJson<string[]>(this.searchHistoryPath, []);
    this.bookmarks = this.loadJson<BrowserBookmark[]>(this.bookmarksPath, [
      { id: 'bm-yt', title: 'YouTube', url: 'https://www.youtube.com', createdAt: Date.now() },
      { id: 'bm-gg', title: 'Google', url: 'https://www.google.com', createdAt: Date.now() },
    ]);
    this.browserHistory = this.loadJson<BrowserHistoryItem[]>(this.browserHistoryPath, []);

    // Clean up any broken legacy "completed" tasks where the file does not exist or size is 0
    const beforeLen = this.tasks.length;
    this.tasks = this.tasks.filter((task) => {
      if (task.status === 'completed') {
        if (!task.outputPath || !fs.existsSync(task.outputPath)) return false;
        try {
          if (fs.statSync(task.outputPath).size <= 0) return false;
        } catch {
          return false;
        }
      }
      return true;
    });
    let modified = this.tasks.length !== beforeLen;

    // Clean up broken history entries with 0 bytes or missing files
    const beforeHist = this.history.length;
    this.history = this.history.filter(
      (h) => h.totalBytes > 0 && h.outputPath && fs.existsSync(h.outputPath)
    );
    if (this.history.length !== beforeHist) {
      this.saveJson(this.historyPath, this.history);
    }

    // Any task that was active/downloading when the app closed becomes paused so it can resume cleanly
    for (const task of this.tasks) {
      if (task.status === 'downloading' || task.status === 'merging' || task.status === 'analyzing') {
        task.status = 'paused';
        task.speedBytesPerSec = 0;
        task.etaSeconds = 0;
        modified = true;
      }
    }
    if (modified) this.saveTasks();
  }

  private loadJson<T>(filePath: string, fallback: T): T {
    try {
      if (fs.existsSync(filePath)) {
        const raw = fs.readFileSync(filePath, 'utf-8');
        return JSON.parse(raw) as T;
      }
    } catch {
      // ignore corrupted file and use fallback
    }
    return fallback;
  }

  private saveJson(filePath: string, data: unknown): void {
    ensureDir(path.dirname(filePath));
    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf-8');
    fs.renameSync(tmp, filePath);
  }

  private loadSettings(defaultDownloadDir: string): AppSettings {
    const defaults: AppSettings = {
      language: 'ar',
      defaultDownloadDir,
      categoryFolders: {
        Videos: path.join(defaultDownloadDir, 'Videos'),
        Music: path.join(defaultDownloadDir, 'Music'),
        Documents: path.join(defaultDownloadDir, 'Documents'),
        Programs: path.join(defaultDownloadDir, 'Programs'),
        Compressed: path.join(defaultDownloadDir, 'Compressed'),
        Images: path.join(defaultDownloadDir, 'Images'),
        Other: path.join(defaultDownloadDir, 'Other'),
      },
      autoSortCategories: true,
      defaultVideoQuality: '1080',
      defaultAudioFormat: 'mp3',
      defaultAudioBitrate: 320,
      maxConcurrentDownloads: 3,
      connectionsPerFile: 8,
      speedLimitKBps: 0,
      notifyOnComplete: true,
      autoOpenDownloadWindow: true,
      mainWindowBounds: { width: 1240, height: 800 },
      downloadWindowBounds: { width: 620, height: 480 },
      startWithWindows: true,
      startMinimizedToTray: true,
      clipboardMonitoring: true,
      interceptBrowserDownloads: true,
      skipDownloadInfoDialog: false,
      pdfAutoDetect: true,
      interceptMinSizeKB: 0,
      interceptExcludedSites: [],
      interceptExcludedExtensions: [],
      sitePdfActions: {},
      adBlockEnabled: true,
      adBlockAllowlist: [],
      browserMobileUA: false,
      firstRunCompleted: false,
      apiPort: DEFAULT_API_PORT,
      apiToken: crypto.randomBytes(24).toString('hex'),
    };

    const loaded = this.loadJson<Partial<AppSettings>>(this.settingsPath, {});
    const merged: AppSettings = {
      ...defaults,
      ...loaded,
      categoryFolders: {
        ...defaults.categoryFolders,
        ...(loaded.categoryFolders || {}),
      },
    };
    if (!merged.apiToken) {
      merged.apiToken = crypto.randomBytes(24).toString('hex');
    }
    this.saveJson(this.settingsPath, merged);
    return merged;
  }

  getSettings(): AppSettings {
    return { ...this.settings, categoryFolders: { ...this.settings.categoryFolders } };
  }

  updateSettings(patch: Partial<AppSettings>): AppSettings {
    this.settings = {
      ...this.settings,
      ...patch,
      categoryFolders: {
        ...this.settings.categoryFolders,
        ...(patch.categoryFolders || {}),
      },
    };
    this.saveJson(this.settingsPath, this.settings);
    return this.getSettings();
  }

  getTasks(): DownloadTask[] {
    return this.tasks;
  }

  setTasks(tasks: DownloadTask[]): void {
    this.tasks = tasks;
    this.saveTasks();
  }

  saveTasks(): void {
    this.saveJson(this.tasksPath, this.tasks);
  }

  getHistory(): HistoryEntry[] {
    return this.history;
  }

  addHistory(entry: HistoryEntry): void {
    this.history.unshift(entry);
    if (this.history.length > 2000) {
      this.history = this.history.slice(0, 2000);
    }
    this.saveJson(this.historyPath, this.history);
  }

  clearHistory(): void {
    this.history = [];
    this.saveJson(this.historyPath, this.history);
  }

  getSearchHistory(): string[] {
    return this.searchHistory;
  }

  addSearchHistory(query: string): string[] {
    const clean = query.trim();
    if (!clean) return this.searchHistory;
    this.searchHistory = [clean, ...this.searchHistory.filter((q) => q !== clean)].slice(0, 25);
    this.saveJson(this.searchHistoryPath, this.searchHistory);
    return this.searchHistory;
  }

  clearSearchHistory(): void {
    this.searchHistory = [];
    this.saveJson(this.searchHistoryPath, []);
  }

  getBookmarks(): BrowserBookmark[] {
    return this.bookmarks;
  }

  toggleBookmark(title: string, url: string): BrowserBookmark[] {
    const exists = this.bookmarks.find((b) => b.url === url);
    if (exists) {
      this.bookmarks = this.bookmarks.filter((b) => b.url !== url);
    } else {
      this.bookmarks.unshift({
        id: crypto.randomUUID(),
        title: title || url,
        url,
        createdAt: Date.now(),
      });
    }
    this.saveJson(this.bookmarksPath, this.bookmarks);
    return this.bookmarks;
  }

  getBrowserHistory(): BrowserHistoryItem[] {
    return this.browserHistory;
  }

  addBrowserHistory(title: string, url: string): void {
    if (!url || !/^https?:\/\//i.test(url)) return;
    this.browserHistory.unshift({
      id: crypto.randomUUID(),
      title: title || url,
      url,
      visitedAt: Date.now(),
    });
    if (this.browserHistory.length > 500) {
      this.browserHistory = this.browserHistory.slice(0, 500);
    }
    this.saveJson(this.browserHistoryPath, this.browserHistory);
  }

  clearBrowserHistory(): void {
    this.browserHistory = [];
    this.saveJson(this.browserHistoryPath, []);
  }
}
