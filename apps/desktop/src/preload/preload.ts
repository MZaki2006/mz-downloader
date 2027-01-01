import { contextBridge, ipcRenderer } from 'electron';
import type {
  AppSettings,
  DetectedBrowserMedia,
  DiscoverSource,
  DownloadRequest,
  DownloadTask,
  HistoryEntry,
} from '@mz/shared';

contextBridge.exposeInMainWorld('mzApi', {
  analyzeUrl: (url: string) => ipcRenderer.invoke('mz:analyze-url', url),
  addDownload: (req: DownloadRequest) => ipcRenderer.invoke('mz:add-download', req),
  addBatchDownloads: (reqs: DownloadRequest[]) => ipcRenderer.invoke('mz:add-batch-downloads', reqs),
  pauseTask: (id: string) => ipcRenderer.invoke('mz:pause-task', id),
  resumeTask: (id: string) => ipcRenderer.invoke('mz:resume-task', id),
  retryTask: (id: string) => ipcRenderer.invoke('mz:retry-task', id),
  cancelTask: (id: string, deletePartial = true) =>
    ipcRenderer.invoke('mz:cancel-task', id, deletePartial),
  removeTask: (id: string, deleteFile = false) =>
    ipcRenderer.invoke('mz:remove-task', id, deleteFile),
  pauseAll: () => ipcRenderer.invoke('mz:pause-all'),
  resumeAll: () => ipcRenderer.invoke('mz:resume-all'),
  cancelAll: (deletePartial = true) => ipcRenderer.invoke('mz:cancel-all', deletePartial),
  bulkAction: (
    ids: string[],
    action: 'pause' | 'resume' | 'cancel' | 'delete',
    deleteFiles = false
  ) => ipcRenderer.invoke('mz:bulk-action', ids, action, deleteFiles),
  moveTask: (id: string, dir: 'up' | 'down') => ipcRenderer.invoke('mz:move-task', id, dir),
  getTasks: () => ipcRenderer.invoke('mz:get-tasks'),
  getTask: (id: string) => ipcRenderer.invoke('mz:get-task', id),
  openDownloadWindow: (id: string) => ipcRenderer.invoke('mz:open-download-window', id),
  closeCurrentWindow: () => ipcRenderer.invoke('mz:close-current-window'),
  winMinimize: () => ipcRenderer.invoke('mz:win-minimize'),
  winMaximizeToggle: () => ipcRenderer.invoke('mz:win-maximize-toggle'),
  winIsMaximized: () => ipcRenderer.invoke('mz:win-is-maximized'),
  onWinMaximized: (cb: (isMax: boolean) => void) => {
    const handler = (_e: unknown, isMax: boolean) => cb(isMax);
    ipcRenderer.on('mz:win-maximized', handler);
    return () => ipcRenderer.removeListener('mz:win-maximized', handler);
  },
  getHistory: () => ipcRenderer.invoke('mz:get-history'),
  clearHistory: () => ipcRenderer.invoke('mz:clear-history'),
  getSettings: () => ipcRenderer.invoke('mz:get-settings'),
  updateSettings: (patch: Partial<AppSettings>) => ipcRenderer.invoke('mz:update-settings', patch),
  selectFolder: (defaultPath?: string) => ipcRenderer.invoke('mz:select-folder', defaultPath),
  openFile: (filePath: string) => ipcRenderer.invoke('mz:open-file', filePath),
  openFolder: (targetPath: string) => ipcRenderer.invoke('mz:open-folder', targetPath),
  getYtdlpVersion: () => ipcRenderer.invoke('mz:get-ytdlp-version'),
  updateYtdlp: () => ipcRenderer.invoke('mz:update-ytdlp'),
  getHostProfiles: () => ipcRenderer.invoke('mz:get-host-profiles'),
  resetHostProfiles: () => ipcRenderer.invoke('mz:reset-host-profiles'),
  getRuntimeInfo: () => ipcRenderer.invoke('mz:get-runtime-info'),
  readClipboard: () => ipcRenderer.invoke('mz:read-clipboard'),
  writeClipboard: (text: string) => ipcRenderer.invoke('mz:write-clipboard', text),

  // Discover / Search
  searchMedia: (query: string, source: DiscoverSource, limit = 16) =>
    ipcRenderer.invoke('mz:search-media', query, source, limit),
  getRelatedMedia: (url: string, title: string) =>
    ipcRenderer.invoke('mz:get-related-media', url, title),
  getSearchHistory: () => ipcRenderer.invoke('mz:get-search-history'),
  clearSearchHistory: () => ipcRenderer.invoke('mz:clear-search-history'),

  // Built-in Browser
  ensureBrowserSession: () => ipcRenderer.invoke('mz:ensure-browser-session'),
  getBookmarks: () => ipcRenderer.invoke('mz:get-bookmarks'),
  toggleBookmark: (title: string, url: string) => ipcRenderer.invoke('mz:toggle-bookmark', title, url),
  getBrowserHistory: () => ipcRenderer.invoke('mz:get-browser-history'),
  addBrowserHistory: (title: string, url: string) =>
    ipcRenderer.invoke('mz:add-browser-history', title, url),
  clearBrowserData: () => ipcRenderer.invoke('mz:clear-browser-data'),
  getAdblockStats: () => ipcRenderer.invoke('mz:get-adblock-stats'),
  updateAdblockLists: () => ipcRenderer.invoke('mz:update-adblock-lists'),
  openInterceptDialog: (req: unknown) => ipcRenderer.invoke('mz:open-intercept-dialog', req),
  getDialogRequest: (dialogId: string) => ipcRenderer.invoke('mz:get-dialog-request', dialogId),
  checkFileExists: (dir: string, filename: string) =>
    ipcRenderer.invoke('mz:check-file-exists', dir, filename),
  confirmDialogDownload: (dialogId: string, req: DownloadRequest) =>
    ipcRenderer.invoke('mz:confirm-dialog-download', dialogId, req),

  onTaskUpdated: (cb: (task: DownloadTask) => void) => {
    const handler = (_e: unknown, task: DownloadTask) => cb(task);
    ipcRenderer.on('mz:task-updated', handler);
    return () => ipcRenderer.removeListener('mz:task-updated', handler);
  },
  onTaskRemoved: (cb: (id: string) => void) => {
    const handler = (_e: unknown, id: string) => cb(id);
    ipcRenderer.on('mz:task-removed', handler);
    return () => ipcRenderer.removeListener('mz:task-removed', handler);
  },
  onTasksChanged: (cb: (tasks: DownloadTask[]) => void) => {
    const handler = (_e: unknown, tasks: DownloadTask[]) => cb(tasks);
    ipcRenderer.on('mz:tasks-changed', handler);
    return () => ipcRenderer.removeListener('mz:tasks-changed', handler);
  },
  onHistoryUpdated: (cb: (history: HistoryEntry[]) => void) => {
    const handler = (_e: unknown, history: HistoryEntry[]) => cb(history);
    ipcRenderer.on('mz:history-updated', handler);
    return () => ipcRenderer.removeListener('mz:history-updated', handler);
  },
  onSettingsUpdated: (cb: (settings: AppSettings) => void) => {
    const handler = (_e: unknown, settings: AppSettings) => cb(settings);
    ipcRenderer.on('mz:settings-updated', handler);
    return () => ipcRenderer.removeListener('mz:settings-updated', handler);
  },
  onClipboardUrl: (cb: (url: string) => void) => {
    const handler = (_e: unknown, url: string) => cb(url);
    ipcRenderer.on('mz:clipboard-url', handler);
    return () => ipcRenderer.removeListener('mz:clipboard-url', handler);
  },
  onOpenUrl: (cb: (url: string) => void) => {
    const handler = (_e: unknown, url: string) => cb(url);
    ipcRenderer.on('mz:open-url', handler);
    return () => ipcRenderer.removeListener('mz:open-url', handler);
  },
  onAdblockStats: (cb: (stats: { ruleCount: number; totalBlocked: number }) => void) => {
    const handler = (_e: unknown, stats: { ruleCount: number; totalBlocked: number }) => cb(stats);
    ipcRenderer.on('mz:adblock-stats', handler);
    return () => ipcRenderer.removeListener('mz:adblock-stats', handler);
  },
  onBrowserMediaDetected: (cb: (media: DetectedBrowserMedia) => void) => {
    const handler = (_e: unknown, media: DetectedBrowserMedia) => cb(media);
    ipcRenderer.on('mz:browser-media-detected', handler);
    return () => ipcRenderer.removeListener('mz:browser-media-detected', handler);
  },
  onBrowserNewTab: (cb: (url: string) => void) => {
    const handler = (_e: unknown, url: string) => cb(url);
    ipcRenderer.on('mz:browser-new-tab', handler);
    return () => ipcRenderer.removeListener('mz:browser-new-tab', handler);
  },
  onOpenQualityPicker: (cb: (url: string) => void) => {
    const handler = (_e: unknown, url: string) => cb(url);
    ipcRenderer.on('mz:open-quality-picker', handler);
    return () => ipcRenderer.removeListener('mz:open-quality-picker', handler);
  },
});
