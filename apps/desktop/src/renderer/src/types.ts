import type {
  AppSettings,
  BrowserBookmark,
  BrowserHistoryItem,
  DetectedBrowserMedia,
  DiscoverSource,
  DownloadRequest,
  DownloadTask,
  FriendlyError,
  HistoryEntry,
  HostProfile,
  MediaAnalysisResult,
  SearchResultItem,
} from '@mz/shared';

export interface RuntimeInfo {
  isPackaged: boolean;
  extensionDir: string;
  dataDir: string;
  binDir: string;
  apiPort: number;
  apiToken: string;
  version: string;
}

export interface MzApi {
  analyzeUrl: (
    url: string
  ) => Promise<{ ok: true; data: MediaAnalysisResult } | { ok: false; error: FriendlyError }>;
  addDownload: (req: DownloadRequest) => Promise<DownloadTask>;
  addBatchDownloads: (reqs: DownloadRequest[]) => Promise<DownloadTask[]>;
  pauseTask: (id: string) => Promise<boolean>;
  resumeTask: (id: string) => Promise<boolean>;
  retryTask: (id: string) => Promise<boolean>;
  cancelTask: (id: string, deletePartial?: boolean) => Promise<boolean>;
  removeTask: (id: string, deleteFile?: boolean) => Promise<boolean>;
  pauseAll: () => Promise<boolean>;
  resumeAll: () => Promise<boolean>;
  cancelAll: (deletePartial?: boolean) => Promise<boolean>;
  bulkAction: (
    ids: string[],
    action: 'pause' | 'resume' | 'cancel' | 'delete',
    deleteFiles?: boolean
  ) => Promise<boolean>;
  moveTask: (id: string, dir: 'up' | 'down') => Promise<DownloadTask[]>;
  getTasks: () => Promise<DownloadTask[]>;
  getTask: (id: string) => Promise<DownloadTask | null>;
  openDownloadWindow: (id: string) => Promise<boolean>;
  closeCurrentWindow: () => Promise<boolean>;
  winMinimize: () => Promise<boolean>;
  winMaximizeToggle: () => Promise<boolean>;
  winIsMaximized: () => Promise<boolean>;
  onWinMaximized: (cb: (isMax: boolean) => void) => () => void;
  getHistory: () => Promise<HistoryEntry[]>;
  clearHistory: () => Promise<boolean>;
  getSettings: () => Promise<AppSettings>;
  updateSettings: (patch: Partial<AppSettings>) => Promise<AppSettings>;
  selectFolder: (defaultPath?: string) => Promise<string | null>;
  openFile: (filePath: string) => Promise<boolean>;
  openFolder: (targetPath: string) => Promise<boolean>;
  getYtdlpVersion: () => Promise<string>;
  updateYtdlp: () => Promise<{ ok: boolean; output: string; version: string }>;
  getHostProfiles: () => Promise<HostProfile[]>;
  resetHostProfiles: () => Promise<boolean>;
  getRuntimeInfo: () => Promise<RuntimeInfo>;
  readClipboard: () => Promise<string>;
  writeClipboard: (text: string) => Promise<boolean>;

  // Discover / Search
  searchMedia: (
    query: string,
    source: DiscoverSource,
    limit?: number
  ) => Promise<
    { ok: true; items: SearchResultItem[]; history: string[] } | { ok: false; error: FriendlyError }
  >;
  getRelatedMedia: (url: string, title: string) => Promise<SearchResultItem[]>;
  getSearchHistory: () => Promise<string[]>;
  clearSearchHistory: () => Promise<boolean>;

  // Built-in Browser
  ensureBrowserSession?: () => Promise<boolean>;
  getBookmarks: () => Promise<BrowserBookmark[]>;
  toggleBookmark: (title: string, url: string) => Promise<BrowserBookmark[]>;
  getBrowserHistory: () => Promise<BrowserHistoryItem[]>;
  addBrowserHistory: (title: string, url: string) => Promise<boolean>;
  clearBrowserData: () => Promise<boolean>;
  getAdblockStats: () => Promise<{ ruleCount: number; totalBlocked: number }>;
  updateAdblockLists: () => Promise<{ ok: boolean; count: number }>;
  openInterceptDialog: (req: import('@mz/shared').InterceptRequest) => Promise<{ accepted: boolean }>;
  getDialogRequest: (dialogId: string) => Promise<import('@mz/shared').InterceptRequest | null>;
  checkFileExists: (dir: string, filename: string) => Promise<boolean>;
  confirmDialogDownload: (dialogId: string, req: DownloadRequest) => Promise<DownloadTask>;

  onTaskUpdated: (cb: (task: DownloadTask) => void) => () => void;
  onTaskRemoved: (cb: (id: string) => void) => () => void;
  onTasksChanged: (cb: (tasks: DownloadTask[]) => void) => () => void;
  onHistoryUpdated: (cb: (history: HistoryEntry[]) => void) => () => void;
  onSettingsUpdated: (cb: (settings: AppSettings) => void) => () => void;
  onClipboardUrl: (cb: (url: string) => void) => () => void;
  onOpenUrl: (cb: (url: string) => void) => () => void;
  onAdblockStats: (cb: (stats: { ruleCount: number; totalBlocked: number }) => void) => () => void;
  onBrowserMediaDetected: (cb: (media: DetectedBrowserMedia) => void) => () => void;
  onBrowserNewTab: (cb: (url: string) => void) => () => void;
  onOpenQualityPicker: (cb: (url: string) => void) => () => void;
}

declare global {
  interface Window {
    mzApi: MzApi;
  }
  namespace JSX {
    interface IntrinsicElements {
      webview: any;
    }
  }
}
