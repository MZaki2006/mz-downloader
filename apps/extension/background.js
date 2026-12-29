const NATIVE_HOST_NAME = 'com.mz.downloader.host';
let altBypassUntil = 0;
const recentPdfUrls = new Map();
const tabAssets = new Map(); // tabId -> { pdfs: [{url, size}], images: Set<string>, pageUrl: string }

function getOrCreateTabAssets(tabId) {
  let entry = tabAssets.get(tabId);
  if (!entry) {
    entry = { pdfs: [], images: new Set(), pageUrl: '' };
    tabAssets.set(tabId, entry);
  }
  return entry;
}

chrome.tabs.onRemoved.addListener((tabId) => tabAssets.delete(tabId));
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url) {
    tabAssets.set(tabId, { pdfs: [], images: new Set(), pageUrl: changeInfo.url });
  }
});

function isFlipbookOrDocUrl(urlStr) {
  return /flip_book\.aspx|\.flipbook|\/e-book\/|ebook|pdfviewer|viewer\.html|\.pdf(\?|#|$)/i.test(urlStr || '');
}

function extractBookTitleFromUrl(urlStr, fallbackTitle) {
  try {
    const u = new URL(urlStr);
    const fileParam = u.searchParams.get('File') || u.searchParams.get('file') || u.searchParams.get('book');
    if (fileParam) {
      return decodeURIComponent(fileParam)
        .replace(/\.(flipbook|pdf|aspx)$/i, '')
        .replace(/_/g, ' ')
        .trim();
    }
    const lastSeg = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '');
    if (lastSeg && !/\.aspx?$/i.test(lastSeg)) {
      return lastSeg.replace(/\.(pdf|flipbook)$/i, '').replace(/_/g, ' ').trim();
    }
  } catch {}
  return (fallbackTitle || 'Document').trim();
}

async function loadConfig() {
  let fileCfg = { apiPort: 45731, apiToken: '' };
  try {
    const res = await fetch(chrome.runtime.getURL('config.json'), { cache: 'no-store' });
    if (res.ok) fileCfg = await res.json();
  } catch {
    // ignore
  }
  const stored = await chrome.storage.local.get([
    'interceptBrowserDownloads',
    'pdfAutoDetect',
    'interceptMinSizeKB',
    'interceptExcludedSites',
    'interceptExcludedExtensions',
    'sitePdfActions',
  ]);
  // Clean up any legacy token copy from chrome.storage.local if present
  chrome.storage.local.remove('apiToken').catch?.(() => {});
  return {
    apiPort: Number(fileCfg.apiPort) || 45731,
    apiToken: typeof fileCfg.apiToken === 'string' ? fileCfg.apiToken : '',
    interceptBrowserDownloads:
      stored.interceptBrowserDownloads !== undefined ? Boolean(stored.interceptBrowserDownloads) : true,
    pdfAutoDetect: stored.pdfAutoDetect !== undefined ? Boolean(stored.pdfAutoDetect) : true,
    interceptMinSizeKB: Number(stored.interceptMinSizeKB || 0),
    interceptExcludedSites: Array.isArray(stored.interceptExcludedSites) ? stored.interceptExcludedSites : [],
    interceptExcludedExtensions: Array.isArray(stored.interceptExcludedExtensions)
      ? stored.interceptExcludedExtensions
      : [],
    sitePdfActions: stored.sitePdfActions || {},
  };
}

async function getCookiesHeader(url) {
  try {
    const cookies = await chrome.cookies.getAll({ url });
    if (!cookies || cookies.length === 0) return '';
    return cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  } catch {
    return '';
  }
}

async function apiFetch(path, options = {}) {
  const cfg = await loadConfig();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs || 15000);
  try {
    const res = await fetch(`http://127.0.0.1:${cfg.apiPort}${path}`, {
      method: options.method || 'GET',
      headers: {
        'Content-Type': 'application/json',
        'X-MZ-Token': cfg.apiToken,
      },
      body: options.body ? JSON.stringify(options.body) : undefined,
      signal: controller.signal,
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  } catch (err) {
    return { ok: false, offline: true, error: String(err) };
  } finally {
    clearTimeout(timeout);
  }
}

function launchDesktopApp(background = true) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, { action: 'launch', background }, (response) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message });
        } else {
          resolve({ ok: true, response });
        }
      });
    } catch (err) {
      resolve({ ok: false, error: String(err) });
    }
  });
}

async function checkStatus() {
  const res = await apiFetch('/health', { timeoutMs: 1200 });
  if (res.ok && res.data && res.data.ok) {
    await chrome.storage.local.set({
      interceptBrowserDownloads: Boolean(res.data.interceptBrowserDownloads),
      pdfAutoDetect: res.data.pdfAutoDetect !== false,
      interceptMinSizeKB: Number(res.data.interceptMinSizeKB || 0),
      interceptExcludedSites: res.data.interceptExcludedSites || [],
      interceptExcludedExtensions: res.data.interceptExcludedExtensions || [],
      sitePdfActions: res.data.sitePdfActions || {},
      language: res.data.language || 'ar',
    });
    flushOfflineQueue();
    return {
      connected: true,
      language: res.data.language || 'ar',
      interceptBrowserDownloads: Boolean(res.data.interceptBrowserDownloads),
      pdfAutoDetect: res.data.pdfAutoDetect !== false,
    };
  }
  const stored = await chrome.storage.local.get(['interceptBrowserDownloads', 'pdfAutoDetect', 'language', 'offlineQueue']);
  return {
    connected: false,
    language: stored.language || 'ar',
    interceptBrowserDownloads:
      stored.interceptBrowserDownloads !== undefined ? Boolean(stored.interceptBrowserDownloads) : true,
    pdfAutoDetect: stored.pdfAutoDetect !== undefined ? Boolean(stored.pdfAutoDetect) : true,
    offlineQueueCount: (stored.offlineQueue || []).length,
  };
}

async function ensureDesktopAppRunning() {
  const initial = await checkStatus();
  if (initial.connected) return initial;

  const launch = await launchDesktopApp(true);
  if (!launch.ok) {
    return {
      connected: false,
      launchError: launch.error || 'Native messaging host failed to start MZ Downloader',
      language: initial.language || 'ar',
    };
  }

  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 350));
    const st = await checkStatus();
    if (st.connected) return { ...st, launched: true };
  }

  return {
    connected: false,
    launchError: 'Timed out waiting for MZ Downloader local bridge after launch',
    language: initial.language || 'ar',
  };
}

async function queueOfflineDownload(payload) {
  const stored = await chrome.storage.local.get(['offlineQueue']);
  const queue = Array.isArray(stored.offlineQueue) ? stored.offlineQueue : [];
  queue.push({ ...payload, queuedAt: Date.now() });
  await chrome.storage.local.set({ offlineQueue: queue });
  return queue.length;
}

async function flushOfflineQueue() {
  const stored = await chrome.storage.local.get(['offlineQueue']);
  const queue = Array.isArray(stored.offlineQueue) ? stored.offlineQueue : [];
  if (queue.length === 0) return;
  const remaining = [];
  for (const item of queue) {
    const res = await apiFetch('/download', { method: 'POST', body: item, timeoutMs: 5000 });
    if (!res.ok) remaining.push(item);
  }
  await chrome.storage.local.set({ offlineQueue: remaining });
}

// Right-click context menu for links, images, video, audio, and pages
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'mz-download-media',
      title: 'Download with MZ Downloader',
      contexts: ['link', 'image', 'video', 'audio', 'page'],
    });
    chrome.contextMenus.create({
      id: 'mz-download-audio',
      title: 'Download audio only with MZ Downloader',
      contexts: ['link', 'video', 'audio', 'page'],
    });
  });
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  const targetUrl = info.linkUrl || info.srcUrl || info.pageUrl || tab?.url;
  if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) return;

  const ensured = await ensureDesktopAppRunning();
  if (!ensured.connected) return;

  const cookies = await getCookiesHeader(targetUrl);
  if (info.menuItemId === 'mz-download-audio') {
    await apiFetch('/download', {
      method: 'POST',
      body: {
        url: targetUrl,
        mode: 'audio',
        title: tab?.title || undefined,
        audioFormat: 'mp3',
        audioBitrate: 320,
        embedMetadata: true,
      },
    });
  } else if (info.menuItemId === 'mz-download-media') {
    if (info.mediaType === 'image' || /\.(zip|rar|7z|exe|msi|pdf|docx|xlsx|apk|iso|png|jpg|jpeg|webp)(\?|$)/i.test(targetUrl)) {
      await apiFetch('/intercept', {
        method: 'POST',
        body: {
          url: targetUrl,
          referrer: info.pageUrl || tab?.url,
          cookies,
          userAgent: navigator.userAgent,
          isPdfPrompt: /\.pdf(\?|$)/i.test(targetUrl),
        },
      });
    } else {
      await apiFetch('/open-url', { method: 'POST', body: { url: targetUrl } });
    }
  }
});

// IDM-Style Browser Download Interception (cancels Chrome download ONLY after MZ Downloader confirms handoff!)
chrome.downloads.onCreated.addListener(async (downloadItem) => {
  const url = downloadItem.finalUrl || downloadItem.url;
  if (!url || !/^https?:\/\//i.test(url)) return; // Skip blob:, data:, chrome: gracefully
  if (url.startsWith('http://127.0.0.1')) return;

  // Alt bypass key: if user held Alt while clicking, let Chrome download normally this once!
  if (Date.now() < altBypassUntil) return;

  const cfg = await loadConfig();
  if (!cfg.interceptBrowserDownloads) return;

  // Check site exclusion
  let host = '';
  try {
    host = new URL(downloadItem.referrer || url).hostname.replace(/^www\./, '').toLowerCase();
  } catch {}
  if (host && cfg.interceptExcludedSites.some((s) => host === s || host.endsWith(`.${s}`))) return;

  // Check minimum file size threshold
  if (cfg.interceptMinSizeKB > 0 && downloadItem.totalBytes > 0 && downloadItem.totalBytes < cfg.interceptMinSizeKB * 1024) {
    return;
  }

  // Check extension exclusion
  const rawName = (downloadItem.filename ? downloadItem.filename.split(/[\\/]/).pop() : '') || '';
  const ext = (rawName.split('.').pop() || '').toLowerCase();
  if (ext && cfg.interceptExcludedExtensions.includes(ext)) return;

  const ensured = await ensureDesktopAppRunning();
  if (!ensured.connected) return; // Fail-safe: let Chrome complete the download normally!

  const cookies = await getCookiesHeader(url);
  const res = await apiFetch('/intercept', {
    method: 'POST',
    body: {
      url,
      filename: rawName || undefined,
      mimeType: downloadItem.mime || undefined,
      sizeBytes: downloadItem.totalBytes > 0 ? downloadItem.totalBytes : undefined,
      referrer: downloadItem.referrer || undefined,
      cookies: cookies || undefined,
      userAgent: navigator.userAgent,
      isPdfPrompt: downloadItem.mime === 'application/pdf' || ext === 'pdf',
    },
    timeoutMs: 8000,
  });

  // Cancel Chrome's own download ONLY AFTER MZ Downloader confirmed acceptance!
  if (res.ok && res.data && res.data.accepted) {
    try {
      await chrome.downloads.cancel(downloadItem.id);
      await chrome.downloads.erase({ id: downloadItem.id });
    } catch {
      // ignore
    }
  }
});

// Track PDFs & flipbook page images per tab (including XHR/fetch/sub_frame/image!)
chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.statusCode < 200 || details.statusCode >= 300) return;
    if (details.url.startsWith('http://127.0.0.1')) return;
    if (details.tabId < 0) return;

    const headers = details.responseHeaders || [];
    const ctHeader = headers.find((h) => h.name.toLowerCase() === 'content-type');
    const clHeader = headers.find((h) => h.name.toLowerCase() === 'content-length');
    const cdHeader = headers.find((h) => h.name.toLowerCase() === 'content-disposition');
    const ct = (ctHeader?.value || '').toLowerCase();
    const cd = (cdHeader?.value || '').toLowerCase();
    const sizeBytes = clHeader ? parseInt(clHeader.value || '0', 10) || 0 : 0;

    const assets = getOrCreateTabAssets(details.tabId);

    // Track flipbook page images when loaded inside a document/flipbook viewer tab
    if (
      details.type === 'image' &&
      ct.startsWith('image/') &&
      (sizeBytes === 0 || sizeBytes > 12 * 1024) &&
      (isFlipbookOrDocUrl(assets.pageUrl) || isFlipbookOrDocUrl(details.initiator || '') || /page|flip|book|slide/i.test(details.url))
    ) {
      if (!/logo|icon|avatar|spinner|arrow|btn|button/i.test(details.url)) {
        assets.images.add(details.url);
      }
      return;
    }

    const isPdf = ct.includes('application/pdf') || /\.pdf(\?|#|$)/i.test(details.url);
    if (!isPdf) return;

    if (!assets.pdfs.some((p) => p.url === details.url)) {
      assets.pdfs.push({ url: details.url, sizeBytes: sizeBytes || undefined });
    }

    // If Content-Disposition is attachment, chrome.downloads.onCreated already handles it
    if (cd.includes('attachment')) return;
    if (Date.now() < altBypassUntil) return;

    const dedupeKey = `${details.tabId}:${details.url}`;
    const lastTs = recentPdfUrls.get(dedupeKey) || 0;
    if (Date.now() - lastTs < 6000) return;
    recentPdfUrls.set(dedupeKey, Date.now());

    (async () => {
      const cfg = await loadConfig();
      if (!cfg.pdfAutoDetect) return;

      let host = '';
      try {
        host = new URL(details.initiator || details.url).hostname.replace(/^www\./, '').toLowerCase();
      } catch {}
      if (host && cfg.sitePdfActions?.[host] === 'browser') return;

      const ensured = await ensureDesktopAppRunning();
      if (!ensured.connected) return;

      const cookies = await getCookiesHeader(details.url);
      let filename = 'document.pdf';
      try {
        const u = new URL(details.url);
        const lastSeg = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || 'document.pdf');
        filename = lastSeg.toLowerCase().endsWith('.pdf') ? lastSeg : `${lastSeg}.pdf`;
      } catch {}

      await apiFetch('/intercept', {
        method: 'POST',
        body: {
          url: details.url,
          filename,
          mimeType: 'application/pdf',
          sizeBytes: sizeBytes || undefined,
          referrer: details.initiator || undefined,
          cookies: cookies || undefined,
          userAgent: navigator.userAgent,
          isPdfPrompt: true,
        },
        timeoutMs: 8000,
      });
    })();
  },
  { urls: ['http://*/*', 'https://*/*'], types: ['main_frame', 'sub_frame', 'object', 'xmlhttprequest', 'image'] },
  ['responseHeaders']
);

// Message router for content.js and popup.js
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    if (msg.type === 'INSPECT_ACTIVE_TAB') {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab || !tab.url) {
        sendResponse({ pageKind: 'media' });
        return;
      }
      const assets = tabAssets.get(tab.id) || { pdfs: [], images: new Set() };
      let domInfo = null;
      try {
        domInfo = await chrome.tabs.sendMessage(tab.id, { type: 'SCAN_DOCUMENT_DOM' });
      } catch {}

      const bookTitle = extractBookTitleFromUrl(tab.url, tab.title);
      const pdfCandidate =
        assets.pdfs[assets.pdfs.length - 1] ||
        (domInfo?.pdfUrl ? { url: domInfo.pdfUrl, sizeBytes: undefined } : null) ||
        (/\.pdf(\?|#|$)/i.test(tab.url) ? { url: tab.url, sizeBytes: undefined } : null);

      if (pdfCandidate) {
        sendResponse({
          pageKind: 'pdf',
          bookTitle,
          pdfUrl: pdfCandidate.url,
          pdfSize: pdfCandidate.sizeBytes,
          tabUrl: tab.url,
        });
        return;
      }

      const imageSet = new Set([...(assets.images || []), ...(domInfo?.imageUrls || [])]);
      const isDoc = isFlipbookOrDocUrl(tab.url) || Boolean(domInfo?.isFlipbookDom);
      if (isDoc && imageSet.size > 0) {
        sendResponse({
          pageKind: 'flipbook_images',
          bookTitle,
          imageUrls: Array.from(imageSet),
          tabUrl: tab.url,
        });
        return;
      }

      if (isDoc) {
        sendResponse({
          pageKind: 'document_protected',
          bookTitle,
          tabUrl: tab.url,
        });
        return;
      }

      sendResponse({ pageKind: 'media', tabUrl: tab.url, title: tab.title });
      return;
    }
    if (msg.type === 'DOWNLOAD_DOCUMENT_PDF') {
      const ensured = await ensureDesktopAppRunning();
      if (!ensured.connected) {
        sendResponse({ ok: false, error: ensured.launchError });
        return;
      }
      const cookies = await getCookiesHeader(msg.url);
      const filename = msg.title
        ? (msg.title.toLowerCase().endsWith('.pdf') ? msg.title : `${msg.title}.pdf`)
        : 'document.pdf';
      const res = await apiFetch('/intercept', {
        method: 'POST',
        body: {
          url: msg.url,
          filename,
          mimeType: 'application/pdf',
          sizeBytes: msg.sizeBytes,
          referrer: msg.referrer,
          cookies: cookies || undefined,
          userAgent: navigator.userAgent,
          isPdfPrompt: true,
        },
        timeoutMs: 10000,
      });
      sendResponse(res);
      return;
    }
    if (msg.type === 'DOWNLOAD_FLIPBOOK_PAGES') {
      const ensured = await ensureDesktopAppRunning();
      if (!ensured.connected) {
        sendResponse({ ok: false, error: ensured.launchError });
        return;
      }
      const cookies = await getCookiesHeader(msg.imageUrls[0] || msg.referrer || '');
      const res = await apiFetch('/download-flipbook', {
        method: 'POST',
        body: {
          title: msg.title,
          imageUrls: msg.imageUrls,
          cookies: cookies || undefined,
          referrer: msg.referrer,
          userAgent: navigator.userAgent,
          combineToPdf: Boolean(msg.combineToPdf),
        },
        timeoutMs: 120000,
      });
      sendResponse(res);
      return;
    }
    if (msg.type === 'SET_ALT_BYPASS') {
      altBypassUntil = msg.active ? Date.now() + 2500 : 0;
      sendResponse({ ok: true });
      return;
    }
    if (msg.type === 'CHECK_STATUS') {
      sendResponse(await checkStatus());
      return;
    }
    if (msg.type === 'ENSURE_RUNNING') {
      sendResponse(await ensureDesktopAppRunning());
      return;
    }
    if (msg.type === 'ANALYZE_URL') {
      const ensured = await ensureDesktopAppRunning();
      if (!ensured.connected) {
        sendResponse({ ok: false, offline: true, launchError: ensured.launchError, language: ensured.language });
        return;
      }
      const res = await apiFetch('/analyze', {
        method: 'POST',
        body: { url: msg.url },
        timeoutMs: 30000,
      });
      sendResponse({ ...res, language: ensured.language });
      return;
    }
    if (msg.type === 'START_DOWNLOAD') {
      const ensured = await ensureDesktopAppRunning();
      if (!ensured.connected) {
        sendResponse({ ok: false, offline: true, launchError: ensured.launchError, language: ensured.language });
        return;
      }
      const res = await apiFetch('/download', {
        method: 'POST',
        body: msg.payload,
        timeoutMs: 10000,
      });
      sendResponse(res);
      return;
    }
    if (msg.type === 'QUEUE_OFFLINE') {
      const count = await queueOfflineDownload(msg.payload);
      sendResponse({ ok: true, count });
      return;
    }
    if (msg.type === 'LAUNCH_APP') {
      sendResponse(await launchDesktopApp(Boolean(msg.background)));
      return;
    }
    if (msg.type === 'SET_INTERCEPT') {
      const enabled = Boolean(msg.enabled);
      await chrome.storage.local.set({ interceptBrowserDownloads: enabled });
      const res = await apiFetch('/settings/intercept', {
        method: 'POST',
        body: { enabled },
        timeoutMs: 4000,
      });
      sendResponse({ ok: true, enabled, synced: res.ok });
      return;
    }
    sendResponse({ ok: false, error: 'Unknown message' });
  })();
  return true;
});
