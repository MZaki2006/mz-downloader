import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  screen,
  session,
  shell,
} from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { AdBlocker, ensureDir } from '@mz/core';
import {
  AppSettings,
  DiscoverSource,
  DownloadRequest,
  InterceptRequest,
  isValidHttpUrl,
} from '@mz/shared';
import { ServiceClient } from './serviceClient';

interface ClientPaths {
  appDir: string;
  serviceExePath: string;
  dataDir: string;
  binDir: string;
  extensionDir: string;
}

function resolveClientPaths(): ClientPaths {
  if (app.isPackaged) {
    const appDir = path.dirname(app.getPath('exe'));
    return {
      appDir,
      serviceExePath: path.join(appDir, 'mz-service.exe'),
      dataDir: path.join(appDir, 'data'),
      binDir: path.join(process.resourcesPath, 'bin'),
      extensionDir: path.join(appDir, 'extension'),
    };
  }
  const repoRoot = path.resolve(__dirname, '../../../../');
  return {
    appDir: repoRoot,
    serviceExePath: path.join(repoRoot, 'apps', 'service', 'mz-service.exe'),
    dataDir: path.join(repoRoot, 'data'),
    binDir: path.join(repoRoot, 'tools', 'bin'),
    extensionDir: path.join(repoRoot, 'apps', 'extension'),
  };
}

const clientPaths = resolveClientPaths();
ensureDir(clientPaths.dataDir);
// Redirect Chromium userData/cache onto D: inside app's data folder
app.setPath('userData', path.join(clientPaths.dataDir, 'electron-profile'));

const service = new ServiceClient(clientPaths.dataDir, clientPaths.serviceExePath);

let mainWindow: BrowserWindow | null = null;
const downloadWindows = new Map<string, BrowserWindow>();
const dialogWindows = new Map<string, BrowserWindow>();
const recentPdfDetections = new Map<string, number>();

let cachedSettings: AppSettings | null = null;
let clipboardTimer: NodeJS.Timeout | null = null;
let lastClipboardText = '';
let browserSessionInitialized = false;
let adBlocker: AdBlocker | null = null;

function getAppIconPath(): string {
  const candidates = [
    path.join(__dirname, '../../assets/icon.png'),
    path.join(process.resourcesPath || '', 'assets/icon.png'),
    path.join(clientPaths.extensionDir, 'icons/icon128.png'),
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return '';
}

function bringWindowToFrontOnce(win: BrowserWindow): void {
  if (win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.setAlwaysOnTop(true, 'screen-saver');
  win.show();
  win.moveTop();
  win.focus();
  setTimeout(() => {
    if (!win.isDestroyed()) win.setAlwaysOnTop(false);
  }, 350);
}

function startClipboardMonitor(): void {
  if (clipboardTimer) clearInterval(clipboardTimer);
  lastClipboardText = clipboard.readText().trim();
  clipboardTimer = setInterval(() => {
    if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible()) return;
    if (!cachedSettings?.clipboardMonitoring) return;
    const current = clipboard.readText().trim();
    if (current && current !== lastClipboardText && isValidHttpUrl(current)) {
      lastClipboardText = current;
      mainWindow.webContents.send('mz:clipboard-url', current);
    } else if (current !== lastClipboardText) {
      lastClipboardText = current;
    }
  }, 1500);
}

function stopClipboardMonitor(): void {
  if (clipboardTimer) {
    clearInterval(clipboardTimer);
    clipboardTimer = null;
  }
}

function redactSettingsForRenderer(settings: AppSettings | null): AppSettings | null {
  if (!settings) return null;
  return { ...settings, apiToken: '' };
}

async function fetchSettings(): Promise<AppSettings> {
  const res = await service.request<{ ok: boolean; settings: AppSettings }>('GET', '/settings');
  if (res?.settings) cachedSettings = res.settings;
  return cachedSettings!;
}

async function showMainWindow(openUrl?: string): Promise<void> {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    if (openUrl) mainWindow.webContents.send('mz:open-url', openUrl);
    return;
  }

  const settings = cachedSettings || (await fetchSettings());
  const saved = settings?.mainWindowBounds || { width: 1240, height: 800 };
  const workArea = screen.getPrimaryDisplay().workArea;
  const width = Math.max(960, Math.min(saved.width || 1240, workArea.width));
  const height = Math.max(640, Math.min(saved.height || 800, workArea.height));
  const iconPath = getAppIconPath();

  mainWindow = new BrowserWindow({
    width,
    height,
    x: typeof saved.x === 'number' ? saved.x : undefined,
    y: typeof saved.y === 'number' ? saved.y : undefined,
    minWidth: 920,
    minHeight: 620,
    frame: false,
    backgroundColor: '#0F1012',
    title: 'MZ Downloader',
    icon: iconPath || undefined,
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '../preload/preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webviewTag: true,
    },
  });

  mainWindow.once('ready-to-show', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (saved.maximized) mainWindow.maximize();
    mainWindow.show();
    mainWindow.focus();
    if (openUrl) {
      setTimeout(() => mainWindow?.webContents.send('mz:open-url', openUrl), 250);
    }
  });

  let mainBoundsTimer: NodeJS.Timeout | null = null;
  const persistMainBounds = () => {
    if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isMinimized()) return;
    const isMax = mainWindow.isMaximized();
    const b = mainWindow.getNormalBounds();
    service
      .request('POST', '/settings', {
        mainWindowBounds: { width: b.width, height: b.height, x: b.x, y: b.y, maximized: isMax },
      })
      .catch(() => {});
  };
  const scheduleMainBounds = () => {
    if (mainBoundsTimer) clearTimeout(mainBoundsTimer);
    mainBoundsTimer = setTimeout(persistMainBounds, 350);
  };

  mainWindow.on('resize', scheduleMainBounds);
  mainWindow.on('move', scheduleMainBounds);
  mainWindow.on('maximize', () => {
    mainWindow?.webContents.send('mz:win-maximized', true);
    scheduleMainBounds();
  });
  mainWindow.on('unmaximize', () => {
    mainWindow?.webContents.send('mz:win-maximized', false);
    scheduleMainBounds();
  });

  const rendererHtml = path.join(__dirname, '../renderer/index.html');
  mainWindow.loadFile(rendererHtml);
  startClipboardMonitor();

  mainWindow.on('closed', () => {
    if (mainBoundsTimer) clearTimeout(mainBoundsTimer);
    stopClipboardMonitor();
    mainWindow = null;
  });
}

async function openDownloadWindow(taskId: string): Promise<void> {
  const existing = downloadWindows.get(taskId);
  if (existing && !existing.isDestroyed()) {
    bringWindowToFrontOnce(existing);
    return;
  }

  const settings = cachedSettings || (await fetchSettings());
  const saved = settings?.downloadWindowBounds || { width: 620, height: 480 };
  const workArea = screen.getPrimaryDisplay().workArea;
  const width = Math.max(520, Math.min(saved.width || 620, workArea.width - 40));
  const height = Math.max(430, Math.min(saved.height || 480, workArea.height - 40));
  const iconPath = getAppIconPath();
  const offset = (downloadWindows.size % 6) * 32;

  const baseX =
    typeof saved.x === 'number' ? saved.x : workArea.x + Math.round((workArea.width - width) / 2);
  const baseY =
    typeof saved.y === 'number' ? saved.y : workArea.y + Math.round((workArea.height - height) / 2);
  const x = Math.max(workArea.x + 12, Math.min(baseX + offset, workArea.x + workArea.width - width - 12));
  const y = Math.max(workArea.y + 12, Math.min(baseY + offset, workArea.y + workArea.height - height - 12));

  const win = new BrowserWindow({
    width,
    height,
    minWidth: 500,
    minHeight: 420,
    x,
    y,
    frame: false,
    backgroundColor: '#0F1012',
    title: 'MZ Downloader',
    icon: iconPath || undefined,
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '../preload/preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  downloadWindows.set(taskId, win);
  win.once('ready-to-show', () => bringWindowToFrontOnce(win));

  let boundsTimer: NodeJS.Timeout | null = null;
  const saveBounds = () => {
    if (win.isDestroyed() || win.isMinimized() || win.isMaximized()) return;
    const b = win.getBounds();
    service
      .request('POST', '/settings', {
        downloadWindowBounds: { width: b.width, height: b.height, x: b.x, y: b.y },
      })
      .catch(() => {});
  };
  const scheduleSaveBounds = () => {
    if (boundsTimer) clearTimeout(boundsTimer);
    boundsTimer = setTimeout(saveBounds, 300);
  };
  win.on('resize', scheduleSaveBounds);
  win.on('move', scheduleSaveBounds);

  const rendererHtml = path.join(__dirname, '../renderer/index.html');
  win.loadFile(rendererHtml, { query: { window: 'download', taskId } });

  // Closing the per-download window NEVER cancels the download (owned by mz-service.exe)
  win.on('closed', () => {
    if (boundsTimer) clearTimeout(boundsTimer);
    downloadWindows.delete(taskId);
  });
}

function openDownloadInfoDialog(dialogId: string): void {
  const existing = dialogWindows.get(dialogId);
  if (existing && !existing.isDestroyed()) {
    bringWindowToFrontOnce(existing);
    return;
  }

  const workArea = screen.getPrimaryDisplay().workArea;
  const width = 580;
  const height = 560;
  const x = workArea.x + Math.round((workArea.width - width) / 2);
  const y = workArea.y + Math.round((workArea.height - height) / 2);
  const iconPath = getAppIconPath();

  const win = new BrowserWindow({
    width,
    height,
    minWidth: 480,
    minHeight: 460,
    x,
    y,
    frame: false,
    backgroundColor: '#0F1012',
    title: 'Download Info — MZ Downloader',
    icon: iconPath || undefined,
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '../preload/preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  dialogWindows.set(dialogId, win);
  win.once('ready-to-show', () => bringWindowToFrontOnce(win));
  win.on('closed', () => {
    dialogWindows.delete(dialogId);
  });

  const rendererHtml = path.join(__dirname, '../renderer/index.html');
  win.loadFile(rendererHtml, { query: { window: 'dialog', dialogId } });
}

// Lazily initialize built-in browser session + ad-blocker ONLY when user opens Browser tab
function ensureBuiltInBrowserSession(): void {
  if (browserSessionInitialized) return;
  browserSessionInitialized = true;
  adBlocker = new AdBlocker(clientPaths.dataDir);
  const browserSession = session.fromPartition('persist:mz-browser');

  browserSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => {
    let pageHost = '';
    try {
      pageHost = new URL(details.referrer || details.url).hostname;
    } catch {
      // ignore
    }
    const enabled = cachedSettings ? cachedSettings.adBlockEnabled !== false : true;
    const allowlist = cachedSettings?.adBlockAllowlist || [];
    const blocked = adBlocker!.shouldBlock(details.url, pageHost, enabled, allowlist);
    if (blocked) {
      mainWindow?.webContents.send('mz:adblock-stats', adBlocker!.getStats());
      callback({ cancel: true });
      return;
    }
    callback({ cancel: false });
  });

  browserSession.webRequest.onHeadersReceived({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => {
    try {
      const headers = details.responseHeaders || {};
      const ctKey = Object.keys(headers).find((k) => k.toLowerCase() === 'content-type');
      const clKey = Object.keys(headers).find((k) => k.toLowerCase() === 'content-length');
      const ct = (ctKey ? headers[ctKey]?.[0] : '')?.toLowerCase() || '';
      const cl = clKey ? parseInt(headers[clKey]?.[0] || '0', 10) : 0;
      const lowerUrl = details.url.toLowerCase();

      const isPdfResp =
        ct.includes('application/pdf') ||
        (details.resourceType === 'mainFrame' && /\.pdf(\?|#|$)/i.test(lowerUrl));

      if (isPdfResp && (details.statusCode || 200) >= 200 && (details.statusCode || 200) < 300) {
        const lastTs = recentPdfDetections.get(details.url) || 0;
        if (Date.now() - lastTs > 6000) {
          recentPdfDetections.set(details.url, Date.now());
          browserSession.cookies.get({ url: details.url }).then((cookies) => {
            const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
            service
              .request('POST', '/intercept', {
                url: details.url,
                filename: decodeURIComponent(path.basename(new URL(details.url).pathname) || 'document.pdf'),
                mimeType: 'application/pdf',
                sizeBytes: cl > 0 ? cl : undefined,
                referrer: details.referrer,
                cookies: cookieHeader || undefined,
                isPdfPrompt: true,
              })
              .catch(() => {});
          });
        }
      }

      const isMedia =
        ct.startsWith('video/') ||
        ct.startsWith('audio/') ||
        ct.includes('mpegurl') ||
        ct.includes('dash+xml') ||
        /\.(mp4|m3u8|mpd|webm|mp3|m4a)(\?|$)/i.test(lowerUrl);

      if (isMedia && !lowerUrl.includes('googlevideo.com/videoplayback') && (cl === 0 || cl > 150 * 1024)) {
        mainWindow?.webContents.send('mz:browser-media-detected', {
          id: `${details.id}-${Date.now()}`,
          url: details.url,
          title: path.basename(new URL(details.url).pathname) || 'Detected Media',
          mimeType: ct,
          sizeBytes: cl > 0 ? cl : undefined,
          detectedAt: Date.now(),
        });
      }
    } catch {
      // ignore
    }
    callback({ cancel: false });
  });

  browserSession.on('will-download', (event, item) => {
    const url = item.getURL();
    if (!url || !/^https?:\/\//i.test(url)) return;
    const urlChain = typeof item.getURLChain === 'function' ? item.getURLChain() : [];
    const originalUrl = (urlChain && urlChain[0]) || url;
    event.preventDefault();
    browserSession.cookies.get({ url }).then((cookies) => {
      const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
      service
        .request('POST', '/intercept', {
          url,
          originalUrl,
          filename: item.getFilename() || undefined,
          mimeType: item.getMimeType() || undefined,
          sizeBytes: item.getTotalBytes() > 0 ? item.getTotalBytes() : undefined,
          cookies: cookieHeader || undefined,
          isPdfPrompt: item.getMimeType() === 'application/pdf' || url.toLowerCase().endsWith('.pdf'),
        })
        .catch(() => {});
    });
  });

  app.on('web-contents-created', (_event, contents) => {
    if (contents.getType() !== 'webview') return;

    contents.setWindowOpenHandler(({ url }) => {
      const enabled = cachedSettings ? cachedSettings.adBlockEnabled !== false : true;
      const allowlist = cachedSettings?.adBlockAllowlist || [];
      if (adBlocker && adBlocker.shouldBlock(url, '', enabled, allowlist)) {
        mainWindow?.webContents.send('mz:adblock-stats', adBlocker.getStats());
        return { action: 'deny' };
      }
      if (/^https?:\/\//i.test(url)) {
        mainWindow?.webContents.send('mz:browser-new-tab', url);
      }
      return { action: 'deny' };
    });

    contents.on('context-menu', (_e, params) => {
      const isAr = (cachedSettings?.language || 'ar') === 'ar';
      const targetUrl = params.linkURL || params.srcURL || params.pageURL;
      const template: Electron.MenuItemConstructorOptions[] = [];

      if (params.linkURL) {
        template.push({
          label: isAr ? 'فتح في تبويب جديد' : 'Open in New Tab',
          click: () => mainWindow?.webContents.send('mz:browser-new-tab', params.linkURL),
        });
        template.push({
          label: isAr ? 'تحميل الرابط بـ MZ Downloader' : 'Download Link with MZ Downloader',
          click: () => mainWindow?.webContents.send('mz:open-quality-picker', params.linkURL),
        });
        template.push({
          label: isAr ? 'نسخ الرابط' : 'Copy Link',
          click: () => clipboard.writeText(params.linkURL),
        });
        template.push({ type: 'separator' });
      }

      if (params.mediaType === 'video' || params.mediaType === 'audio' || targetUrl) {
        template.push({
          label: isAr ? 'تحميل فيديو بـ MZ Downloader' : 'Download Video with MZ Downloader',
          click: () => mainWindow?.webContents.send('mz:open-quality-picker', targetUrl),
        });
        template.push({
          label: isAr ? 'تحميل صوت فقط (MP3)' : 'Download Audio Only (MP3)',
          click: () => {
            service
              .request('POST', '/download', {
                url: targetUrl,
                mode: 'audio',
                audioFormat: 'mp3',
                audioBitrate: 320,
                embedMetadata: true,
              })
              .catch(() => {});
          },
        });
      }

      if (template.length > 0) Menu.buildFromTemplate(template).popup();
    });
  });

  setTimeout(() => {
    adBlocker?.updateFilterList().then(() => {
      if (adBlocker) mainWindow?.webContents.send('mz:adblock-stats', adBlocker.getStats());
    });
  }, 2500);
}

function registerIpcHandlers(): void {
  ipcMain.handle('mz:analyze-url', async (_e, url: string) => {
    return service.request('POST', '/analyze', { url });
  });

  ipcMain.handle('mz:add-download', async (_e, req: DownloadRequest) => {
    const res = await service.request('POST', '/download', req);
    return res.task;
  });

  ipcMain.handle('mz:add-batch-downloads', async (_e, reqs: DownloadRequest[]) => {
    const res = await service.request('POST', '/tasks/batch', reqs);
    return res.tasks || [];
  });

  ipcMain.handle('mz:pause-task', async (_e, id: string) => {
    const res = await service.request('POST', `/tasks/${encodeURIComponent(id)}/pause`);
    return Boolean(res.ok);
  });
  ipcMain.handle('mz:resume-task', async (_e, id: string) => {
    const res = await service.request('POST', `/tasks/${encodeURIComponent(id)}/resume`);
    return Boolean(res.ok);
  });
  ipcMain.handle('mz:retry-task', async (_e, id: string) => {
    const res = await service.request('POST', `/tasks/${encodeURIComponent(id)}/retry`);
    return Boolean(res.ok);
  });
  ipcMain.handle('mz:cancel-task', async (_e, id: string, deletePartial = true) => {
    const res = await service.request('POST', `/tasks/${encodeURIComponent(id)}/cancel`, {
      deletePartial: Boolean(deletePartial),
    });
    return Boolean(res.ok);
  });
  ipcMain.handle('mz:pause-all', async () => {
    await service.request('POST', '/tasks/pause-all');
    return true;
  });
  ipcMain.handle('mz:resume-all', async () => {
    await service.request('POST', '/tasks/resume-all');
    return true;
  });
  ipcMain.handle('mz:cancel-all', async (_e, deletePartial = true) => {
    await service.request('POST', '/tasks/cancel-all', { deletePartial: Boolean(deletePartial) });
    return true;
  });
  ipcMain.handle(
    'mz:bulk-action',
    async (_e, ids: string[], action: 'pause' | 'resume' | 'cancel' | 'delete', deleteFiles = false) => {
      await service.request('POST', '/tasks/bulk', { ids, action, deleteFiles: Boolean(deleteFiles) });
      return true;
    }
  );
  ipcMain.handle('mz:move-task', async (_e, id: string, dir: 'up' | 'down') => {
    const res = await service.request('POST', `/tasks/${encodeURIComponent(id)}/move`, { dir });
    return res.tasks || [];
  });

  // Discover / Search
  ipcMain.handle('mz:search-media', async (_e, query: string, source: DiscoverSource, limit = 16) => {
    return service.request('POST', '/search', { query, source, limit });
  });
  ipcMain.handle('mz:get-related-media', async (_e, url: string, title: string) => {
    const res = await service.request('POST', '/related', { url, title });
    return res.items || [];
  });
  ipcMain.handle('mz:get-search-history', async () => {
    const res = await service.request('GET', '/search-history');
    return res.history || [];
  });
  ipcMain.handle('mz:clear-search-history', async () => {
    await service.request('POST', '/search-history/clear');
    return true;
  });

  // Built-in Browser (lazy session)
  ipcMain.handle('mz:ensure-browser-session', () => {
    ensureBuiltInBrowserSession();
    return true;
  });
  ipcMain.handle('mz:get-bookmarks', async () => {
    const res = await service.request('GET', '/bookmarks');
    return res.bookmarks || [];
  });
  ipcMain.handle('mz:toggle-bookmark', async (_e, title: string, url: string) => {
    const res = await service.request('POST', '/bookmarks/toggle', { title, url });
    return res.bookmarks || [];
  });
  ipcMain.handle('mz:get-browser-history', async () => {
    const res = await service.request('GET', '/browser-history');
    return res.history || [];
  });
  ipcMain.handle('mz:add-browser-history', async (_e, title: string, url: string) => {
    await service.request('POST', '/browser-history/add', { title, url });
    return true;
  });
  ipcMain.handle('mz:clear-browser-data', async () => {
    const s = session.fromPartition('persist:mz-browser');
    await s.clearStorageData();
    await s.clearCache();
    await service.request('POST', '/browser-history/clear');
    return true;
  });
  ipcMain.handle('mz:get-adblock-stats', () => {
    ensureBuiltInBrowserSession();
    return adBlocker ? adBlocker.getStats() : { ruleCount: 0, totalBlocked: 0 };
  });
  ipcMain.handle('mz:update-adblock-lists', () => {
    ensureBuiltInBrowserSession();
    return adBlocker ? adBlocker.updateFilterList() : Promise.resolve({ ruleCount: 0, totalBlocked: 0 });
  });

  // IDM Download Info Dialog IPC
  ipcMain.handle('mz:open-intercept-dialog', async (_e, req: InterceptRequest) => {
    return service.request('POST', '/intercept', req);
  });
  ipcMain.handle('mz:get-dialog-request', async (_e, dialogId: string) => {
    const res = await service.request('GET', `/dialogs/${encodeURIComponent(dialogId)}`);
    return res.request || null;
  });
  ipcMain.handle('mz:check-file-exists', (_e, dir: string, filename: string) => {
    try {
      return Boolean(dir && filename && fs.existsSync(path.join(dir, filename)));
    } catch {
      return false;
    }
  });
  ipcMain.handle('mz:confirm-dialog-download', async (_e, dialogId: string, req: DownloadRequest) => {
    const res = await service.request('POST', `/dialogs/${encodeURIComponent(dialogId)}/confirm`, req);
    const win = dialogWindows.get(dialogId);
    if (win && !win.isDestroyed()) win.close();
    dialogWindows.delete(dialogId);
    return res.task;
  });

  ipcMain.handle('mz:remove-task', async (_e, id: string, deleteFile = false) => {
    const res = await service.request('POST', `/tasks/${encodeURIComponent(id)}/remove`, {
      deleteFile: Boolean(deleteFile),
    });
    return Boolean(res.ok);
  });
  ipcMain.handle('mz:get-tasks', async () => {
    const res = await service.request('GET', '/tasks');
    return res.tasks || [];
  });
  ipcMain.handle('mz:get-task', async (_e, id: string) => {
    const res = await service.request('GET', `/tasks/${encodeURIComponent(id)}`);
    return res.task || null;
  });
  ipcMain.handle('mz:open-download-window', (_e, id: string) => {
    openDownloadWindow(id);
    return true;
  });
  ipcMain.handle('mz:close-current-window', (e) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    if (win) win.close();
    return true;
  });
  ipcMain.handle('mz:win-minimize', (e) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    win?.minimize();
    return true;
  });
  ipcMain.handle('mz:win-maximize-toggle', (e) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    if (!win) return false;
    if (win.isMaximized()) {
      win.unmaximize();
      return false;
    }
    win.maximize();
    return true;
  });
  ipcMain.handle('mz:win-is-maximized', (e) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    return Boolean(win?.isMaximized());
  });
  ipcMain.handle('mz:get-history', async () => {
    const res = await service.request('GET', '/history');
    return res.history || [];
  });
  ipcMain.handle('mz:clear-history', async () => {
    await service.request('POST', '/history/clear');
    return true;
  });

  ipcMain.handle('mz:get-settings', async () => redactSettingsForRenderer(await fetchSettings()));
  ipcMain.handle('mz:update-settings', async (_e, patch: Partial<AppSettings>) => {
    const safePatch = { ...patch };
    delete (safePatch as any).apiToken;
    const res = await service.request<{ ok: boolean; settings: AppSettings }>('POST', '/settings', safePatch);
    if (res?.settings) cachedSettings = res.settings;
    return redactSettingsForRenderer(cachedSettings);
  });

  ipcMain.handle('mz:select-folder', async (e, defaultPath?: string) => {
    const parent = BrowserWindow.fromWebContents(e.sender) || mainWindow || undefined;
    const res = await dialog.showOpenDialog(parent!, {
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: defaultPath || cachedSettings?.defaultDownloadDir || 'D:\\MZ Downloads',
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    return res.filePaths[0];
  });

  ipcMain.handle('mz:open-file', async (_e, filePath: string) => {
    if (!filePath || !fs.existsSync(filePath)) return false;
    await shell.openPath(filePath);
    return true;
  });

  ipcMain.handle('mz:open-folder', async (_e, targetPath: string) => {
    if (!targetPath) return false;
    if (fs.existsSync(targetPath) && fs.statSync(targetPath).isFile()) {
      shell.showItemInFolder(targetPath);
      return true;
    }
    if (fs.existsSync(targetPath)) {
      await shell.openPath(targetPath);
      return true;
    }
    return false;
  });

  ipcMain.handle('mz:get-ytdlp-version', async () => {
    const res = await service.request('GET', '/ytdlp/version');
    return res.version || 'unknown';
  });
  ipcMain.handle('mz:update-ytdlp', async () => {
    return service.request('POST', '/ytdlp/update');
  });
  ipcMain.handle('mz:get-host-profiles', async () => {
    const res = await service.request('GET', '/host-profiles');
    return res.profiles || [];
  });
  ipcMain.handle('mz:reset-host-profiles', async () => {
    await service.request('POST', '/host-profiles/reset');
    return true;
  });

  ipcMain.handle('mz:get-runtime-info', () => {
    const cfg = service.getConfig();
    return {
      isPackaged: app.isPackaged,
      extensionDir: clientPaths.extensionDir,
      dataDir: clientPaths.dataDir,
      binDir: clientPaths.binDir,
      apiPort: cfg.apiPort,
      apiToken: '',
      version: app.getVersion() || '1.0.5',
    };
  });

  ipcMain.handle('mz:read-clipboard', () => clipboard.readText());
  ipcMain.handle('mz:write-clipboard', (_e, text: string) => {
    clipboard.writeText(text);
    return true;
  });
}

function handleLaunchArgs(argv: string[]): void {
  const dlIdx = argv.indexOf('--download');
  if (dlIdx !== -1 && argv[dlIdx + 1]) {
    openDownloadWindow(argv[dlIdx + 1]);
    return;
  }
  const dlgIdx = argv.indexOf('--dialog');
  if (dlgIdx !== -1 && argv[dlgIdx + 1]) {
    openDownloadInfoDialog(argv[dlgIdx + 1]);
    return;
  }
  const urlIdx = argv.indexOf('--open-url');
  if (urlIdx !== -1 && argv[urlIdx + 1]) {
    showMainWindow(argv[urlIdx + 1]);
    return;
  }
  showMainWindow();
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, commandLine) => {
    handleLaunchArgs(commandLine);
  });

  app.whenReady().then(async () => {
    await service.ensureServiceRunning();
    await fetchSettings().catch(() => {});
    registerIpcHandlers();

    service.connectEvents((eventName, data) => {
      if (eventName === 'task-updated') {
        mainWindow?.webContents.send('mz:task-updated', data);
        const dlWin = downloadWindows.get(data?.id);
        if (dlWin && !dlWin.isDestroyed()) dlWin.webContents.send('mz:task-updated', data);
      } else if (eventName === 'task-removed' && data?.id) {
        mainWindow?.webContents.send('mz:task-removed', data.id);
        const dlWin = downloadWindows.get(data.id);
        if (dlWin && !dlWin.isDestroyed()) dlWin.webContents.send('mz:task-removed', data.id);
      } else if (eventName === 'tasks-changed') {
        mainWindow?.webContents.send('mz:tasks-changed', data);
      } else if (eventName === 'history-updated') {
        mainWindow?.webContents.send('mz:history-updated', data);
      } else if (eventName === 'settings-updated') {
        cachedSettings = data;
        const safe = redactSettingsForRenderer(data);
        mainWindow?.webContents.send('mz:settings-updated', safe);
        for (const win of downloadWindows.values()) {
          if (!win.isDestroyed()) win.webContents.send('mz:settings-updated', safe);
        }
      } else if (eventName === 'ui-focus') {
        showMainWindow();
      } else if (eventName === 'ui-open-url') {
        showMainWindow(data?.url);
      } else if (eventName === 'ui-open-download' && data?.taskId) {
        openDownloadWindow(data.taskId);
      } else if (eventName === 'ui-open-dialog' && data?.dialogId) {
        openDownloadInfoDialog(data.dialogId);
      } else if (eventName === 'ui-quit') {
        service.disconnect();
        app.quit();
      }
    });

    handleLaunchArgs(process.argv);
  });

  // Closing all UI windows fully exits Electron (0 Electron processes in background!)
  // while mz-service.exe stays alive in the system tray running downloads.
  app.on('window-all-closed', () => {
    stopClipboardMonitor();
    service.disconnect();
    app.quit();
  });
}
