(function () {
  if (window.__MZ_DOWNLOADER_INJECTED__) return;
  window.__MZ_DOWNLOADER_INJECTED__ = true;

  const trackedMedia = new WeakSet();
  const dismissedMedia = new WeakSet();
  const dismissedUrls = new Set();
  let overlayEnabled = true;
  let overlayHiddenForSite = false;
  let btnHost = null;
  let panelHost = null;
  let activeMedia = null;
  let hideTimer = null;
  let panelOpen = false;
  let userDragged = false;
  let panelPos = { left: 20, top: 20 };
  let currentLang = 'ar';
  let lastPageHref = location.href;
  const VIEWPORT_MARGIN = 12;

  const currentSiteHost = location.hostname.replace(/^www\./, '').toLowerCase();

  function refreshOverlayPrefs() {
    try {
      chrome.storage.local.get(['overlayEnabled', 'overlayHiddenSites'], (res) => {
        overlayEnabled = res.overlayEnabled !== false;
        const hiddenSites = Array.isArray(res.overlayHiddenSites) ? res.overlayHiddenSites : [];
        overlayHiddenForSite = hiddenSites.includes(currentSiteHost);
        if (!overlayEnabled || overlayHiddenForSite) {
          removeButton();
        }
      });
    } catch {
      // ignore
    }
  }
  refreshOverlayPrefs();
  try {
    chrome.storage.onChanged.addListener(() => refreshOverlayPrefs());
  } catch {}

  // Track Alt bypass key so holding Alt while clicking a download link lets Chrome download normally
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Alt') {
      try { chrome.runtime.sendMessage({ type: 'SET_ALT_BYPASS', active: true }); } catch {}
    }
  });
  window.addEventListener('keyup', (e) => {
    if (e.key === 'Alt') {
      try { chrome.runtime.sendMessage({ type: 'SET_ALT_BYPASS', active: false }); } catch {}
    }
  });

  function formatBytes(bytes, isEstimate = false) {
    if (!bytes || bytes <= 0 || !Number.isFinite(bytes)) return '—';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    let v = bytes;
    while (v >= 1024 && i < units.length - 1) {
      v /= 1024;
      i++;
    }
    const text = i === 0 ? `${Math.round(v)} B` : `${v.toFixed(1)} ${units[i]}`;
    return isEstimate ? `~${text}` : text;
  }

  function extractYouTubeUrlFromHref(href) {
    if (!href) return null;
    try {
      const u = new URL(href, location.origin);
      if (u.pathname === '/watch') {
        const v = u.searchParams.get('v');
        if (v) return `https://www.youtube.com/watch?v=${v}`;
      }
      const shortsMatch = u.pathname.match(/^\/shorts\/([a-zA-Z0-9_-]{6,})/);
      if (shortsMatch) return `https://www.youtube.com/shorts/${shortsMatch[1]}`;
      const embedMatch = u.pathname.match(/^\/embed\/([a-zA-Z0-9_-]{6,})/);
      if (embedMatch) return `https://www.youtube.com/watch?v=${embedMatch[1]}`;
    } catch {
      // ignore
    }
    return null;
  }

  function findYouTubeLinkInContainer(root) {
    if (!root || !root.querySelectorAll) return null;
    const links = root.querySelectorAll('a[href*="/watch?v="], a[href*="/shorts/"]');
    for (const a of links) {
      const extracted = extractYouTubeUrlFromHref(a.getAttribute('href'));
      if (extracted) return extracted;
    }
    return null;
  }

  function resolveYouTubeVideoUrl(mediaEl) {
    // 1. Direct watch or shorts page URL
    const fromLocation = extractYouTubeUrlFromHref(location.href);
    if (fromLocation) return fromLocation;

    // 2. Check closest YouTube preview or video card container
    const cardSelector =
      'ytd-video-preview, ytd-rich-item-renderer, ytd-rich-grid-media, ytd-video-renderer, ytd-compact-video-renderer, ytd-grid-video-renderer, ytd-playlist-video-renderer, ytd-reel-item-renderer, ytd-shorts, yt-lockup-view-model';
    const card = mediaEl.closest(cardSelector);
    if (card) {
      const found = findYouTubeLinkInContainer(card);
      if (found) return found;
    }

    // 3. Check elements stacked under the center of the video preview (YouTube home hover preview floats over the card!)
    const rect = mediaEl.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    if (cx > 0 && cy > 0) {
      const stack = document.elementsFromPoint(cx, cy);
      for (const el of stack) {
        if (el.tagName === 'A') {
          const found = extractYouTubeUrlFromHref(el.getAttribute('href'));
          if (found) return found;
        }
        const nearestCard = el.closest && el.closest(cardSelector);
        if (nearestCard) {
          const found = findYouTubeLinkInContainer(nearestCard);
          if (found) return found;
        }
      }
    }

    // 4. Active global ytd-video-preview container
    const globalPreview = document.querySelector('ytd-video-preview');
    if (globalPreview) {
      const found = findYouTubeLinkInContainer(globalPreview);
      if (found) return found;
    }

    return null;
  }

  function getTargetUrl(mediaEl) {
    const host = location.hostname.toLowerCase();
    if (host.includes('youtube.com') || host.includes('youtu.be')) {
      return resolveYouTubeVideoUrl(mediaEl);
    }

    const isPlatform =
      host.includes('vimeo.com') ||
      host.includes('dailymotion.com') ||
      host.includes('tiktok.com') ||
      host.includes('facebook.com') ||
      host.includes('instagram.com') ||
      host.includes('soundcloud.com') ||
      host.includes('twitch.tv');

    if (isPlatform) return location.href;

    const directSrc = mediaEl.currentSrc || mediaEl.src;
    if (directSrc && /^https?:\/\//i.test(directSrc) && !directSrc.startsWith('blob:')) {
      return directSrc;
    }
    const sourceEl = mediaEl.querySelector('source[src]');
    if (sourceEl && /^https?:\/\//i.test(sourceEl.src)) {
      return sourceEl.src;
    }
    return location.href;
  }

  function removeButton() {
    if (btnHost) {
      btnHost.remove();
      btnHost = null;
    }
    if (!panelOpen) {
      activeMedia = null;
    }
  }

  function closePanel() {
    if (panelHost) {
      panelHost.remove();
      panelHost = null;
    }
    panelOpen = false;
    userDragged = false;
  }

  function positionButton(mediaEl) {
    if (!btnHost || !mediaEl || !document.contains(mediaEl)) {
      removeButton();
      return;
    }
    const rect = mediaEl.getBoundingClientRect();
    if (rect.width < 110 || rect.height < 40 || rect.bottom < 10 || rect.top > window.innerHeight - 10) {
      btnHost.style.display = 'none';
      return;
    }
    btnHost.style.display = 'block';
    const top = Math.max(VIEWPORT_MARGIN, Math.min(rect.top + 10, window.innerHeight - 44));
    const left = Math.max(VIEWPORT_MARGIN, Math.min(rect.right - 146, window.innerWidth - 150));
    btnHost.style.top = `${top}px`;
    btnHost.style.left = `${left}px`;
  }

  function clampPanelToViewport() {
    if (!panelHost || !panelOpen) return;
    const panelEl = panelHost.shadowRoot && panelHost.shadowRoot.getElementById('mz-panel');
    if (!panelEl) return;
    const pw = panelEl.offsetWidth || 352;
    const ph = panelEl.offsetHeight || 360;
    const maxLeft = Math.max(VIEWPORT_MARGIN, window.innerWidth - pw - VIEWPORT_MARGIN);
    const maxTop = Math.max(VIEWPORT_MARGIN, window.innerHeight - ph - VIEWPORT_MARGIN);
    panelPos.left = Math.max(VIEWPORT_MARGIN, Math.min(panelPos.left, maxLeft));
    panelPos.top = Math.max(VIEWPORT_MARGIN, Math.min(panelPos.top, maxTop));
    panelHost.style.left = `${panelPos.left}px`;
    panelHost.style.top = `${panelPos.top}px`;
  }

  function placePanelSmart(anchorRect) {
    if (!panelHost || !panelOpen) return;
    const panelEl = panelHost.shadowRoot && panelHost.shadowRoot.getElementById('mz-panel');
    if (!panelEl) return;

    const pw = panelEl.offsetWidth || 352;
    const ph = panelEl.offsetHeight || 360;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    // Vertical: prefer below button; if not enough room below, open upward!
    let top = anchorRect.bottom + 8;
    if (top + ph > vh - VIEWPORT_MARGIN) {
      const above = anchorRect.top - ph - 8;
      if (above >= VIEWPORT_MARGIN) {
        top = above;
      } else {
        top = Math.max(VIEWPORT_MARGIN, vh - ph - VIEWPORT_MARGIN);
      }
    }

    // Horizontal: prefer aligning right edge with anchor; if cramped, flip left/right and clamp
    let left = anchorRect.right - pw;
    if (left < VIEWPORT_MARGIN) {
      left = anchorRect.left;
    }
    if (left + pw > vw - VIEWPORT_MARGIN) {
      left = vw - pw - VIEWPORT_MARGIN;
    }
    left = Math.max(VIEWPORT_MARGIN, left);

    panelPos = { left, top };
    clampPanelToViewport();
  }

  function openFloatingPanel(mediaEl, anchorRect) {
    closePanel();
    panelOpen = true;
    userDragged = false;

    const host = document.createElement('div');
    host.setAttribute('data-mz-panel-host', 'true');
    host.style.position = 'fixed';
    host.style.zIndex = '2147483647';
    host.style.pointerEvents = 'auto';

    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>
        * { box-sizing: border-box; font-family: 'IBM Plex Sans Arabic', 'Inter', 'Segoe UI', Tahoma, sans-serif; }
        .mz-panel {
          width: 356px;
          max-width: calc(100vw - 24px);
          max-height: calc(100vh - 24px);
          background: #15171a;
          color: #f2f4f7;
          border: 1px solid #2b303a;
          border-radius: 14px;
          box-shadow: 0 20px 48px rgba(0,0,0,0.68);
          display: flex;
          flex-direction: column;
          overflow: hidden;
        }
        .mz-head {
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 11px 14px;
          background: #1c1f24;
          border-bottom: 1px solid #272b33;
          cursor: grab;
          user-select: none;
          touch-action: none;
        }
        .mz-head:active { cursor: grabbing; }
        .mz-brand-wrap {
          display: flex; align-items: center; gap: 8px;
          font-weight: 700; font-size: 13.5px; color: #f2f4f7;
        }
        .mz-grip { color: #6c7482; font-size: 13px; letter-spacing: 1px; }
        .mz-close {
          background: transparent; border: none; color: #a1a8b3;
          cursor: pointer; font-size: 15px; padding: 3px 7px; border-radius: 6px;
        }
        .mz-close:hover { background: #dc2626; color: #fff; }
        .mz-body {
          padding: 13px 14px 14px;
          overflow-y: auto;
        }
        .mz-media-info {
          display: flex; gap: 10px; align-items: center; margin-bottom: 12px;
        }
        .mz-thumb {
          width: 74px; height: 46px; border-radius: 8px; object-fit: cover;
          background: #1c1f24; border: 1px solid #272b33; flex-shrink: 0;
        }
        .mz-title {
          font-size: 12.5px; font-weight: 600; line-height: 1.4;
          display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
        }
        .mz-tabs {
          display: flex; background: #0f1012; border: 1px solid #272b33;
          border-radius: 9px; padding: 3px; gap: 4px; margin-bottom: 10px;
        }
        .mz-tab {
          flex: 1; border: none; background: transparent; color: #a1a8b3;
          padding: 7px; border-radius: 6px; font-size: 12.5px; font-weight: 600; cursor: pointer;
        }
        .mz-tab.active { background: #3b82f6; color: #fff; }
        .mz-list {
          max-height: 210px;
          overflow-y: auto;
          display: flex;
          flex-direction: column;
          gap: 5px;
          margin-bottom: 12px;
          padding-inline-end: 2px;
        }
        .mz-list::-webkit-scrollbar { width: 6px; }
        .mz-list::-webkit-scrollbar-thumb { background: #353b46; border-radius: 999px; }
        .mz-opt {
          display: flex;
          justify-content: space-between;
          align-items: center;
          gap: 10px;
          padding: 8px 11px;
          border-radius: 8px;
          background: #1c1f24;
          border: 1px solid #272b33;
          color: #f2f4f7;
          font-size: 12.5px;
          cursor: pointer;
          transition: border-color 0.12s, background 0.12s;
        }
        .mz-opt:hover { border-color: #3d4452; background: #23272e; }
        .mz-opt.selected { border-color: #3b82f6; background: rgba(59,130,246,0.14); }
        .mz-size {
          direction: ltr;
          font-variant-numeric: tabular-nums;
          font-weight: 600;
          font-size: 12px;
          color: #93c5fd;
          white-space: nowrap;
          flex-shrink: 0;
        }
        .mz-primary {
          width: 100%; border: none; border-radius: 9px; padding: 10px;
          background: #3b82f6; color: #fff;
          font-size: 13px; font-weight: 600; cursor: pointer;
          transition: background 0.14s ease;
        }
        .mz-primary:hover { background: #2563eb; }
        .mz-secondary {
          width: 100%; border: 1px solid #353b46; border-radius: 9px; padding: 8px;
          background: #1c1f24; color: #f2f4f7; font-size: 12px; font-weight: 600; cursor: pointer;
          margin-top: 6px;
        }
        .mz-msg { font-size: 12.5px; color: #a1a8b3; margin-bottom: 10px; line-height: 1.5; }
        .mz-ok { color: #22c55e; font-weight: 600; font-size: 13px; text-align: center; padding: 10px 0; }
      </style>
      <div class="mz-panel" id="mz-panel">
        <div class="mz-head" id="mz-drag-head" title="Drag to move">
          <span class="mz-brand-wrap">
            <span class="mz-grip">⋮⋮</span>
            <span>MZ Downloader</span>
          </span>
          <button class="mz-close" id="mz-close">✕</button>
        </div>
        <div class="mz-body" id="mz-content"></div>
      </div>
    `;

    document.body.appendChild(host);
    panelHost = host;

    const panel = shadow.getElementById('mz-panel');
    const dragHead = shadow.getElementById('mz-drag-head');
    const closeBtn = shadow.getElementById('mz-close');
    const content = shadow.getElementById('mz-content');

    // Draggable header logic
    let dragging = false;
    let startX = 0;
    let startY = 0;
    let origLeft = 0;
    let origTop = 0;

    dragHead.addEventListener('pointerdown', (e) => {
      if (e.target === closeBtn) return;
      e.preventDefault();
      e.stopPropagation();
      dragging = true;
      userDragged = true;
      startX = e.clientX;
      startY = e.clientY;
      origLeft = panelPos.left;
      origTop = panelPos.top;
      try {
        dragHead.setPointerCapture(e.pointerId);
      } catch {
        // ignore for synthetic events
      }
    });

    dragHead.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      e.preventDefault();
      panelPos.left = origLeft + (e.clientX - startX);
      panelPos.top = origTop + (e.clientY - startY);
      clampPanelToViewport();
    });

    const endDrag = (e) => {
      if (!dragging) return;
      dragging = false;
      try {
        dragHead.releasePointerCapture(e.pointerId);
      } catch {
        // ignore
      }
    };
    dragHead.addEventListener('pointerup', endDrag);
    dragHead.addEventListener('pointercancel', endDrag);

    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      closePanel();
    });

    const repositionAfterRender = () => {
      requestAnimationFrame(() => {
        if (!userDragged) {
          placePanelSmart(anchorRect);
        } else {
          clampPanelToViewport();
        }
      });
    };

    (async () => {
      const url = getTargetUrl(mediaEl);
      content.innerHTML = `<div class="mz-msg">⏳ ${currentLang === 'ar' ? 'جاري التحضير والتحليل...' : 'Preparing & analyzing...'}</div>`;
      repositionAfterRender();

      // Quick status check; if desktop app is closed, auto-launch it seamlessly in background!
      let status = await chrome.runtime.sendMessage({ type: 'CHECK_STATUS' });
      currentLang = status?.language || 'ar';
      panel.dir = currentLang === 'ar' ? 'rtl' : 'ltr';

      if (!url) {
        content.innerHTML = `<div class="mz-msg">${
          currentLang === 'ar'
            ? 'لم نتمكن من تحديد رابط الفيديو المحدد من هذا الموضع. افتح الفيديو أو مرّر الفأرة على بطاقة الفيديو مباشرة.'
            : 'Could not detect the specific video URL here. Open the video or hover directly over its card.'
        }</div>`;
        repositionAfterRender();
        return;
      }

      if (!status || !status.connected) {
        content.innerHTML = `<div class="mz-msg">⏳ ${
          currentLang === 'ar'
            ? 'جاري تشغيل MZ Downloader...'
            : 'Starting MZ Downloader...'
        }</div>`;
        repositionAfterRender();

        status = await chrome.runtime.sendMessage({ type: 'ENSURE_RUNNING' });
        currentLang = status?.language || currentLang;
        panel.dir = currentLang === 'ar' ? 'rtl' : 'ltr';
      }

      // Only show error/queue fallback if automatic launch genuinely failed
      if (!status || !status.connected) {
        const msgText =
          currentLang === 'ar'
            ? `تعذر تشغيل MZ Downloader تلقائياً (${status?.launchError || 'تأكد من تثبيت التطبيق في D:\\APP2\\MZ Downloader'}). يمكنك إضافة التحميل للانتظار ليبدأ فور فتح التطبيق.`
            : `Could not auto-start MZ Downloader (${status?.launchError || 'check installation'}). You can queue this download for when you open the app.`;
        const queueTxt = currentLang === 'ar' ? 'إضافة للانتظار لحين فتح التطبيق' : 'Queue for when app opens';

        content.innerHTML = `
          <div class="mz-msg">${msgText}</div>
          <button class="mz-secondary" id="mz-queue">${queueTxt}</button>
        `;
        repositionAfterRender();
        shadow.getElementById('mz-queue').addEventListener('click', async () => {
          await chrome.runtime.sendMessage({
            type: 'QUEUE_OFFLINE',
            payload: { url, mode: 'video', title: document.title },
          });
          content.innerHTML = `<div class="mz-ok">${
            currentLang === 'ar' ? 'تمت الإضافة لقائمة الانتظار ✓' : 'Queued for next launch ✓'
          }</div>`;
        });
        return;
      }

      content.innerHTML = `<div class="mz-msg">⏳ ${
        currentLang === 'ar' ? 'جاري تحليل الجودات المتاحة...' : 'Analyzing available qualities...'
      }</div>`;
      repositionAfterRender();

      const res = await chrome.runtime.sendMessage({ type: 'ANALYZE_URL', url });
      if (!res || !res.ok || !res.data?.data) {
        const directSrc = mediaEl.currentSrc || mediaEl.src;
        const errObj = res?.data?.error;
        const msg =
          (currentLang === 'ar' ? errObj?.messageAr : errObj?.messageEn) ||
          (currentLang === 'ar'
            ? 'تعذر تحليل هذا الفيديو. تأكد من فتح الفيديو أو حاول مرة أخرى.'
            : 'Could not analyze this video.');
        content.innerHTML = `
          <div class="mz-msg">${msg}</div>
          ${
            directSrc && /^https?:\/\//i.test(directSrc) && !directSrc.startsWith('blob:')
              ? `<button class="mz-primary" id="mz-direct-dl">${
                  currentLang === 'ar' ? 'تحميل الملف المباشر' : 'Download Direct Media'
                }</button>`
              : ''
          }
        `;
        repositionAfterRender();
        const directBtn = shadow.getElementById('mz-direct-dl');
        if (directBtn) {
          directBtn.addEventListener('click', async () => {
            await chrome.runtime.sendMessage({
              type: 'START_DOWNLOAD',
              payload: { url: directSrc, mode: 'direct', title: document.title },
            });
            content.innerHTML = `<div class="mz-ok">${
              currentLang === 'ar' ? 'بدأ التحميل في MZ Downloader ✓' : 'Download started in MZ Downloader ✓'
            }</div>`;
          });
        }
        return;
      }

      const info = res.data.data;
      let mode = info.isDirectFile ? 'direct' : 'video';
      let selectedVideo = info.videoFormats?.[0] || null;
      let selectedAudio = info.audioOptions?.[0] || { format: 'mp3', bitrate: 320, estimatedBytes: undefined };

      const renderPanel = () => {
        if (info.isDirectFile) {
          content.innerHTML = `
            <div class="mz-media-info">
              <div class="mz-title">${info.title}</div>
            </div>
            <div class="mz-msg" dir="ltr">${formatBytes(info.directFileInfo?.contentLength, false)}</div>
            <button class="mz-primary" id="mz-go">${
              currentLang === 'ar' ? 'تحميل الآن' : 'Download Now'
            }</button>
          `;
        } else {
          const listHtml =
            mode === 'video'
              ? (info.videoFormats || [])
                  .map((f, idx) => {
                    const sizeStr = formatBytes(
                      f.filesizeBytes || f.filesizeApprox,
                      Boolean(f.isEstimatedSize && !f.filesizeBytes)
                    );
                    const labelText = f.isBest
                      ? currentLang === 'ar'
                        ? 'أفضل جودة متاحة'
                        : 'Best Quality'
                      : f.label;
                    return `
                  <div class="mz-opt ${selectedVideo?.id === f.id ? 'selected' : ''}" data-vidx="${idx}">
                    <span><strong>${labelText}</strong> <span style="color:#94a3b8;font-size:11px;">(${f.ext.toUpperCase()}${f.fps ? ` • ${f.fps}fps` : ''})</span></span>
                    <span class="mz-size">${sizeStr}</span>
                  </div>`;
                  })
                  .join('')
              : (info.audioOptions || [])
                  .map((a, idx) => {
                    const sizeStr = formatBytes(a.estimatedBytes, true);
                    return `
                  <div class="mz-opt ${
                    selectedAudio.format === a.format && selectedAudio.bitrate === a.bitrate ? 'selected' : ''
                  }" data-aidx="${idx}">
                    <span><strong>${a.format.toUpperCase()}</strong> • ${a.bitrate} kbps</span>
                    <span class="mz-size">${sizeStr}</span>
                  </div>`;
                  })
                  .join('');

          content.innerHTML = `
            <div class="mz-media-info">
              ${info.thumbnail ? `<img class="mz-thumb" src="${info.thumbnail}" alt="" />` : ''}
              <div class="mz-title">${info.title}</div>
            </div>
            <div class="mz-tabs">
              <button class="mz-tab ${mode === 'video' ? 'active' : ''}" id="mz-tab-v">${
                currentLang === 'ar' ? 'فيديو' : 'Video'
              }</button>
              <button class="mz-tab ${mode === 'audio' ? 'active' : ''}" id="mz-tab-a">${
                currentLang === 'ar' ? 'صوت فقط' : 'Audio'
              }</button>
            </div>
            <div class="mz-list">${listHtml}</div>
            <button class="mz-primary" id="mz-go">${
              currentLang === 'ar' ? 'تحميل في MZ Downloader' : 'Download in MZ Downloader'
            }</button>
          `;

          shadow.getElementById('mz-tab-v')?.addEventListener('click', () => {
            mode = 'video';
            renderPanel();
          });
          shadow.getElementById('mz-tab-a')?.addEventListener('click', () => {
            mode = 'audio';
            renderPanel();
          });
          shadow.querySelectorAll('[data-vidx]').forEach((el) => {
            el.addEventListener('click', () => {
              selectedVideo = info.videoFormats[Number(el.getAttribute('data-vidx'))];
              renderPanel();
            });
          });
          shadow.querySelectorAll('[data-aidx]').forEach((el) => {
            el.addEventListener('click', () => {
              selectedAudio = info.audioOptions[Number(el.getAttribute('data-aidx'))];
              renderPanel();
            });
          });
        }

        shadow.getElementById('mz-go')?.addEventListener('click', async () => {
          const payload = info.isDirectFile
            ? {
                url: info.url,
                mode: 'direct',
                title: info.title,
                filename: info.directFileInfo?.filename,
                estimatedTotalBytes: info.directFileInfo?.contentLength,
                category: info.directFileInfo?.category,
              }
            : {
                url: info.url,
                mode,
                title: info.title,
                thumbnail: info.thumbnail,
                sourceSite: info.extractor,
                duration: info.duration,
                estimatedTotalBytes:
                  mode === 'video'
                    ? selectedVideo?.filesizeBytes || selectedVideo?.filesizeApprox
                    : selectedAudio?.estimatedBytes,
                videoFormatId: mode === 'video' ? selectedVideo?.id : undefined,
                videoQualityLabel: mode === 'video' ? selectedVideo?.label : undefined,
                audioFormat: mode === 'audio' ? selectedAudio.format : undefined,
                audioBitrate: mode === 'audio' ? selectedAudio.bitrate : undefined,
                embedMetadata: true,
              };

          const dlRes = await chrome.runtime.sendMessage({ type: 'START_DOWNLOAD', payload });
          if (dlRes && dlRes.ok) {
            content.innerHTML = `<div class="mz-ok">${
              currentLang === 'ar' ? 'بدأ التحميل في MZ Downloader ✓' : 'Download started in MZ Downloader ✓'
            }</div>`;
            setTimeout(() => closePanel(), 1500);
          } else {
            content.innerHTML = `<div class="mz-msg">${
              currentLang === 'ar' ? 'تعذر بدء التحميل، تأكد أن التطبيق يعمل.' : 'Could not start download.'
            }</div>`;
          }
        });

        repositionAfterRender();
      };

      renderPanel();
    })();
  }

  function showButtonFor(mediaEl) {
    if (!overlayEnabled || overlayHiddenForSite) return;
    if (location.href !== lastPageHref) {
      lastPageHref = location.href;
      dismissedUrls.clear();
    }
    const targetUrl = getTargetUrl(mediaEl);
    if (dismissedMedia.has(mediaEl) || (targetUrl && dismissedUrls.has(targetUrl))) {
      return;
    }

    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
    if (activeMedia === mediaEl && btnHost) {
      positionButton(mediaEl);
      return;
    }
    removeButton();
    activeMedia = mediaEl;

    const host = document.createElement('div');
    host.setAttribute('data-mz-overlay', 'true');
    host.style.position = 'fixed';
    host.style.zIndex = '2147483646';
    host.style.pointerEvents = 'auto';

    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>
        .mz-bar {
          display: inline-flex;
          align-items: stretch;
          background: #1c1f24;
          border: 1px solid #3b82f6;
          border-radius: 8px;
          overflow: hidden;
          box-shadow: 0 6px 18px rgba(0,0,0,0.55);
          font-family: 'IBM Plex Sans Arabic', 'Inter', 'Segoe UI', Tahoma, sans-serif;
        }
        .mz-btn {
          display: inline-flex;
          align-items: center;
          gap: 6px;
          background: transparent;
          color: #f2f4f7;
          border: none;
          padding: 6px 11px;
          font-size: 12px;
          font-weight: 600;
          cursor: pointer;
          transition: background 0.14s ease, color 0.14s ease;
        }
        .mz-btn:hover { background: #3b82f6; color: #fff; }
        .mz-dismiss {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          width: 26px;
          background: transparent;
          color: #a1a8b3;
          border: none;
          border-inline-start: 1px solid #2e3440;
          font-size: 12px;
          font-weight: 700;
          cursor: pointer;
          transition: background 0.14s ease, color 0.14s ease;
        }
        .mz-dismiss:hover { background: #dc2626; color: #fff; }
      </style>
      <div class="mz-bar">
        <button class="mz-btn" id="mz-trigger">⬇ MZ Download</button>
        <button class="mz-dismiss" id="mz-dismiss" title="Hide for this video">✕</button>
      </div>
    `;

    host.addEventListener('mouseenter', () => {
      if (hideTimer) {
        clearTimeout(hideTimer);
        hideTimer = null;
      }
    });
    host.addEventListener('mouseleave', () => scheduleHide());

    const triggerBtn = shadow.getElementById('mz-trigger');
    const dismissBtn = shadow.getElementById('mz-dismiss');

    triggerBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      e.preventDefault();
      const btnRect = host.getBoundingClientRect();
      openFloatingPanel(mediaEl, btnRect);
    });

    dismissBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      e.preventDefault();
      dismissedMedia.add(mediaEl);
      const u = getTargetUrl(mediaEl);
      if (u) dismissedUrls.add(u);
      removeButton();
    });

    document.body.appendChild(host);
    btnHost = host;
    positionButton(mediaEl);
  }

  function scheduleHide() {
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = setTimeout(() => removeButton(), 1200);
  }

  function attachToMedia(el) {
    if (trackedMedia.has(el)) return;
    trackedMedia.add(el);
    el.addEventListener('mouseenter', () => showButtonFor(el));
    el.addEventListener('mousemove', () => {
      if (activeMedia !== el) showButtonFor(el);
    });
    el.addEventListener('mouseleave', () => scheduleHide());
  }

  // Hover detection via bounding box so transparent overlays & YouTube home cards always reveal the button
  let lastPointerCheck = 0;
  document.addEventListener(
    'mousemove',
    (e) => {
      const now = Date.now();
      if (now - lastPointerCheck < 120) return;
      lastPointerCheck = now;

      const mediaList = document.querySelectorAll('video, audio');
      for (const el of mediaList) {
        const rect = el.getBoundingClientRect();
        if (rect.width < 110 || rect.height < 40) continue;
        if (
          e.clientX >= rect.left &&
          e.clientX <= rect.right &&
          e.clientY >= rect.top &&
          e.clientY <= rect.bottom
        ) {
          showButtonFor(el);
          return;
        }
      }
    },
    { passive: true }
  );

  function scanMedia() {
    document.querySelectorAll('video, audio').forEach(attachToMedia);
    if (activeMedia && !document.contains(activeMedia)) {
      removeButton();
    }
  }

  scanMedia();
  const observer = new MutationObserver(() => scanMedia());
  observer.observe(document.documentElement, { childList: true, subtree: true });

  window.addEventListener(
    'scroll',
    () => {
      if (activeMedia && btnHost) positionButton(activeMedia);
      if (panelOpen) clampPanelToViewport();
    },
    { passive: true }
  );
  window.addEventListener('resize', () => {
    if (activeMedia && btnHost) positionButton(activeMedia);
    if (panelOpen) clampPanelToViewport();
  });

  // Respond to popup document/flipbook DOM inspection
  try {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (msg && msg.type === 'SCAN_DOCUMENT_DOM') {
        let pdfUrl = null;
        const embeds = document.querySelectorAll('iframe[src], embed[src], object[data], a[href*=".pdf"]');
        for (const el of embeds) {
          const raw = el.getAttribute('src') || el.getAttribute('data') || el.getAttribute('href') || '';
          const type = (el.getAttribute('type') || '').toLowerCase();
          if (type.includes('pdf') || /\.pdf(\?|#|$)/i.test(raw)) {
            try {
              pdfUrl = new URL(raw, location.href).toString();
              break;
            } catch {}
          }
        }
        const imageUrls = [];
        const imgs = document.querySelectorAll('img[src]');
        for (const img of imgs) {
          const r = img.getBoundingClientRect();
          if (r.width >= 260 && r.height >= 260 && /^https?:\/\//i.test(img.src)) {
            imageUrls.push(img.src);
          }
        }
        const isFlipbookDom = Boolean(
          document.querySelector('[class*="flipbook"], [id*="flipbook"], [class*="turn-page"], #viewerContainer, canvas.pdfViewer')
        );
        sendResponse({ pdfUrl, imageUrls, isFlipbookDom });
        return true;
      }
    });
  } catch {}
})();
