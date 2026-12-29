(async () => {
  const statusBadge = document.getElementById('status-badge');
  const docInfo = document.getElementById('doc-info');
  const btnCurrent = document.getElementById('btn-current-page');
  const flipbookActions = document.getElementById('flipbook-actions');
  const btnFlipPdf = document.getElementById('btn-flipbook-pdf');
  const btnFlipImgs = document.getElementById('btn-flipbook-imgs');
  const manualUrl = document.getElementById('manual-url');
  const btnVideo = document.getElementById('btn-dl-video');
  const btnAudio = document.getElementById('btn-dl-audio');
  const interceptToggle = document.getElementById('intercept-toggle');
  const overlayToggle = document.getElementById('overlay-toggle');
  const btnSiteOverlay = document.getElementById('btn-toggle-site-overlay');
  const feedback = document.getElementById('feedback');

  const status = await chrome.runtime.sendMessage({ type: 'CHECK_STATUS' });
  const isAr = (status?.language || 'ar') === 'ar';
  document.documentElement.dir = isAr ? 'rtl' : 'ltr';

  if (status && status.connected) {
    statusBadge.textContent = isAr ? 'متصل' : 'Connected';
    statusBadge.className = 'status ok';
  } else {
    statusBadge.textContent = isAr ? 'تشغيل تلقائي جاهز' : 'Auto-start Ready';
    statusBadge.className = 'status off';
  }

  interceptToggle.checked = Boolean(status?.interceptBrowserDownloads);

  // Overlay settings (global + per-site)
  const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  let tabHost = '';
  try {
    if (activeTab?.url) tabHost = new URL(activeTab.url).hostname.replace(/^www\./, '').toLowerCase();
  } catch {}

  const ovPrefs = await chrome.storage.local.get(['overlayEnabled', 'overlayHiddenSites']);
  overlayToggle.checked = ovPrefs.overlayEnabled !== false;
  let hiddenSites = Array.isArray(ovPrefs.overlayHiddenSites) ? ovPrefs.overlayHiddenSites : [];

  const updateSiteBtnText = () => {
    const isHidden = tabHost && hiddenSites.includes(tabHost);
    btnSiteOverlay.textContent = isHidden
      ? isAr ? `إظهار الزر مجدداً في ${tabHost}` : `Show overlay again on ${tabHost}`
      : isAr ? `إخفاء الزر في ${tabHost || 'هذا الموقع'}` : `Hide overlay on ${tabHost || 'this site'}`;
  };
  updateSiteBtnText();

  overlayToggle.addEventListener('change', async () => {
    await chrome.storage.local.set({ overlayEnabled: overlayToggle.checked });
    feedback.textContent = isAr ? 'تم تحديث إعداد الزر العائم ✓' : 'Overlay setting updated ✓';
  });

  btnSiteOverlay.addEventListener('click', async () => {
    if (!tabHost) return;
    if (hiddenSites.includes(tabHost)) {
      hiddenSites = hiddenSites.filter((h) => h !== tabHost);
    } else {
      hiddenSites = [...hiddenSites, tabHost];
    }
    await chrome.storage.local.set({ overlayHiddenSites: hiddenSites });
    updateSiteBtnText();
    feedback.textContent = isAr ? 'تم الحفظ ✓' : 'Saved ✓';
  });

  interceptToggle.addEventListener('change', async () => {
    await chrome.runtime.sendMessage({ type: 'SET_INTERCEPT', enabled: interceptToggle.checked });
    feedback.textContent = isAr ? 'تم تحديث الإعداد ✓' : 'Setting updated ✓';
  });

  async function sendDownload(url, mode) {
    if (!url || !/^https?:\/\//i.test(url)) {
      feedback.textContent = isAr ? 'الرجاء إدخال رابط صحيح' : 'Please enter a valid URL';
      return;
    }
    feedback.textContent = isAr ? 'جاري التشغيل وبدء التحميل...' : 'Starting MZ Downloader...';
    const payload =
      mode === 'audio'
        ? { url, mode: 'audio', audioFormat: 'mp3', audioBitrate: 320, embedMetadata: true }
        : { url, mode: 'video' };
    const res = await chrome.runtime.sendMessage({ type: 'START_DOWNLOAD', payload });
    if (res && res.ok) {
      statusBadge.textContent = isAr ? 'متصل' : 'Connected';
      statusBadge.className = 'status ok';
      feedback.textContent = isAr ? 'بدأ التحميل في MZ Downloader ✓' : 'Download started ✓';
    } else {
      feedback.textContent = isAr
        ? 'تعذر التشغيل التلقائي — تأكد من تثبيت التطبيق'
        : 'Could not auto-start MZ Downloader';
    }
  }

  // Smart context-aware page inspection (Document / Flipbook vs Video/Audio)
  const pageInfo = await chrome.runtime.sendMessage({ type: 'INSPECT_ACTIVE_TAB' });

  if (pageInfo?.pageKind === 'pdf') {
    docInfo.style.display = 'block';
    docInfo.textContent = isAr
      ? `تم اكتشاف مستند PDF: ${pageInfo.bookTitle}`
      : `PDF document detected: ${pageInfo.bookTitle}`;
    btnCurrent.textContent = isAr ? 'تحميل المستند / الكتاب (PDF)' : 'Download Document / Book (PDF)';
    btnCurrent.addEventListener('click', async () => {
      feedback.textContent = isAr ? 'جاري فتح نافذة حفظ المستند...' : 'Opening document download dialog...';
      const res = await chrome.runtime.sendMessage({
        type: 'DOWNLOAD_DOCUMENT_PDF',
        url: pageInfo.pdfUrl,
        title: pageInfo.bookTitle,
        sizeBytes: pageInfo.pdfSize,
        referrer: pageInfo.tabUrl,
      });
      feedback.textContent =
        res && res.ok
          ? isAr ? 'تم إرسال المستند إلى MZ Downloader ✓' : 'Sent PDF to MZ Downloader ✓'
          : isAr ? 'تعذر إرسال المستند' : 'Could not send document';
    });
  } else if (pageInfo?.pageKind === 'flipbook_images') {
    docInfo.style.display = 'block';
    docInfo.textContent = isAr
      ? `الكتاب "${pageInfo.bookTitle}" يُعرض كصفحات صور (${pageInfo.imageUrls.length} صفحة مكتشفة) وليس كملف PDF مباشر. اختر طريقة الحفظ:`
      : `Book "${pageInfo.bookTitle}" is served as page images (${pageInfo.imageUrls.length} detected), not a direct PDF:`;
    btnCurrent.style.display = 'none';
    flipbookActions.style.display = 'flex';

    const runFlipbook = async (combineToPdf) => {
      feedback.textContent = isAr ? 'جاري تحميل صفحات الكتاب...' : 'Downloading book pages...';
      const res = await chrome.runtime.sendMessage({
        type: 'DOWNLOAD_FLIPBOOK_PAGES',
        title: pageInfo.bookTitle,
        imageUrls: pageInfo.imageUrls,
        referrer: pageInfo.tabUrl,
        combineToPdf,
      });
      feedback.textContent =
        res && res.ok
          ? isAr
            ? `تم حفظ ${res.data?.data?.pageCount || ''} صفحة بنجاح في مجلد المستندات ✓`
            : `Saved ${res.data?.data?.pageCount || ''} pages to Documents ✓`
          : isAr
            ? 'تعذر تحميل الصفحات (قد تكون الجلسة منتهية)'
            : 'Could not download pages';
    };
    btnFlipPdf.addEventListener('click', () => runFlipbook(true));
    btnFlipImgs.addEventListener('click', () => runFlipbook(false));
  } else if (pageInfo?.pageKind === 'document_protected') {
    docInfo.style.display = 'block';
    docInfo.textContent = isAr
      ? `تم اكتشاف صفحة عارض كتب إلكترونية (${pageInfo.bookTitle}) وليست فيديو. قلّب صفحتين في الكتاب لالتقاط ملف PDF أو صفحات الصور ثم افتح الإضافة مجدداً.`
      : `Document/flipbook viewer detected (${pageInfo.bookTitle}), not a video. Flip 1–2 pages so the extension can detect the underlying PDF or page images, then reopen this popup.`;
    btnCurrent.style.display = 'none';
  } else {
    btnCurrent.addEventListener('click', async () => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab?.url) {
        await sendDownload(tab.url, 'video');
      }
    });
  }

  btnVideo.addEventListener('click', () => sendDownload(manualUrl.value.trim(), 'video'));
  btnAudio.addEventListener('click', () => sendDownload(manualUrl.value.trim(), 'audio'));
})();
