import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Bookmark,
  Download,
  History,
  Home,
  Plus,
  RefreshCw,
  Search,
  Shield,
  ShieldOff,
  Smartphone,
  Monitor,
  Star,
  Trash2,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  AppSettings,
  BrowserBookmark,
  BrowserHistoryItem,
  DetectedBrowserMedia,
  Language,
  formatBytes,
} from '@mz/shared';

interface BrowserTab {
  id: string;
  title: string;
  url: string;
  loading: boolean;
}

interface Props {
  lang: Language;
  settings: AppSettings;
  initialUrl?: string | null;
  onConsumeInitialUrl: () => void;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  onPickDownload: (url: string) => void;
}

const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MOBILE_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';

export default function BrowserView({
  lang,
  settings,
  initialUrl,
  onConsumeInitialUrl,
  onUpdateSettings,
  onPickDownload,
}: Props) {
  const isAr = lang === 'ar';
  const [tabs, setTabs] = useState<BrowserTab[]>([
    { id: 'tab-1', title: 'YouTube', url: 'https://www.youtube.com', loading: false },
  ]);
  const [activeTabId, setActiveTabId] = useState('tab-1');
  const [addressInput, setAddressInput] = useState('https://www.youtube.com');
  const [zoom, setZoom] = useState(1);
  const [findOpen, setFindOpen] = useState(false);
  const [findText, setFindText] = useState('');
  const [drawer, setDrawer] = useState<'none' | 'media' | 'bookmarks' | 'history'>('none');

  const [adStats, setAdStats] = useState({ ruleCount: 0, totalBlocked: 0 });
  const [detectedMedia, setDetectedMedia] = useState<DetectedBrowserMedia[]>([]);
  const [bookmarks, setBookmarks] = useState<BrowserBookmark[]>([]);
  const [browserHistory, setBrowserHistory] = useState<BrowserHistoryItem[]>([]);

  const webviewRefs = useRef<Record<string, any>>({});
  const activeTab = tabs.find((t) => t.id === activeTabId) || tabs[0];

  useEffect(() => {
    window.mzApi.getAdblockStats().then(setAdStats);
    window.mzApi.getBookmarks().then(setBookmarks);
    window.mzApi.getBrowserHistory().then(setBrowserHistory);

    const offAd = window.mzApi.onAdblockStats(setAdStats);
    const offMedia = window.mzApi.onBrowserMediaDetected((m) => {
      setDetectedMedia((prev) => {
        if (prev.some((x) => x.url === m.url)) return prev;
        return [m, ...prev].slice(0, 30);
      });
    });
    const offNewTab = window.mzApi.onBrowserNewTab((url) => addNewTab(url));
    return () => {
      offAd();
      offMedia();
      offNewTab();
    };
  }, []);

  useEffect(() => {
    if (initialUrl) {
      addNewTab(initialUrl);
      onConsumeInitialUrl();
    }
  }, [initialUrl]);

  useEffect(() => {
    if (activeTab) setAddressInput(activeTab.url);
  }, [activeTabId]);

  const addNewTab = (url = 'https://www.youtube.com') => {
    const id = `tab-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setTabs((prev) => [...prev, { id, title: url, url, loading: true }]);
    setActiveTabId(id);
    setAddressInput(url);
  };

  const closeTab = (id: string) => {
    setTabs((prev) => {
      if (prev.length === 1) return prev;
      const next = prev.filter((t) => t.id !== id);
      if (activeTabId === id) {
        setActiveTabId(next[next.length - 1].id);
      }
      return next;
    });
  };

  const normalizeInputToUrl = (raw: string): string => {
    const trimmed = raw.trim();
    if (!trimmed) return 'https://www.youtube.com';
    if (/^https?:\/\//i.test(trimmed)) return trimmed;
    if (/^[a-z0-9.-]+\.[a-z]{2,}(\/.*)?$/i.test(trimmed)) return `https://${trimmed}`;
    return `https://www.google.com/search?q=${encodeURIComponent(trimmed)}`;
  };

  const navigateActive = (rawUrl: string) => {
    const target = normalizeInputToUrl(rawUrl);
    const wv = webviewRefs.current[activeTabId];
    setAddressInput(target);
    setTabs((prev) => prev.map((t) => (t.id === activeTabId ? { ...t, url: target } : t)));
    if (wv && typeof wv.loadURL === 'function') {
      wv.loadURL(target);
    }
  };

  const activeWv = () => webviewRefs.current[activeTabId];

  const currentHost = (() => {
    try {
      return new URL(activeTab?.url || '').hostname.replace(/^www\./, '');
    } catch {
      return '';
    }
  })();

  const isAllowlisted = Boolean(
    currentHost && (settings.adBlockAllowlist || []).includes(currentHost)
  );
  const isBookmarked = bookmarks.some((b) => b.url === activeTab?.url);
  const isVideoPage =
    /youtube\.com\/(watch|shorts)|youtu\.be\/|vimeo\.com\/|dailymotion\.com\/|tiktok\.com\/|soundcloud\.com\//i.test(
      activeTab?.url || ''
    );
  const isPdfPage = /\.pdf(\?|#|$)/i.test(activeTab?.url || '');

  const toggleAllowlistSite = () => {
    if (!currentHost) return;
    const list = settings.adBlockAllowlist || [];
    const next = isAllowlisted ? list.filter((h) => h !== currentHost) : [...list, currentHost];
    onUpdateSettings({ adBlockAllowlist: next });
    activeWv()?.reload?.();
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, height: '100%', gap: 8 }}>
      {/* Tab Bar */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, overflowX: 'auto' }}>
        {tabs.map((tab) => (
          <div
            key={tab.id}
            onClick={() => setActiveTabId(tab.id)}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              padding: '7px 12px',
              borderRadius: 10,
              cursor: 'pointer',
              maxWidth: 220,
              background: tab.id === activeTabId ? '#1e2b45' : '#111827',
              border: `1px solid ${tab.id === activeTabId ? '#3b82f6' : '#23314c'}`,
              fontSize: 12.5,
              flexShrink: 0,
            }}
          >
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {tab.title || 'New Tab'}
            </span>
            {tabs.length > 1 && (
              <button
                style={{ background: 'transparent', border: 'none', color: '#94a3b8', cursor: 'pointer', padding: 0 }}
                onClick={(e) => {
                  e.stopPropagation();
                  closeTab(tab.id);
                }}
              >
                <X size={13} />
              </button>
            )}
          </div>
        ))}
        <button className="btn-icon" title={isAr ? 'تبويب جديد' : 'New Tab'} onClick={() => addNewTab()}>
          <Plus size={15} />
        </button>
      </div>

      {/* Main Browser Toolbar */}
      <div
        className="card"
        style={{
          padding: '8px 10px',
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          flexWrap: 'wrap',
        }}
      >
        <button className="btn-icon" title="Back" onClick={() => activeWv()?.goBack?.()}>
          <ArrowRight size={15} style={{ transform: isAr ? 'none' : 'rotate(180deg)' }} />
        </button>
        <button className="btn-icon" title="Forward" onClick={() => activeWv()?.goForward?.()}>
          <ArrowLeft size={15} style={{ transform: isAr ? 'none' : 'rotate(180deg)' }} />
        </button>
        <button
          className="btn-icon"
          title={activeTab?.loading ? 'Stop' : 'Reload'}
          onClick={() => (activeTab?.loading ? activeWv()?.stop?.() : activeWv()?.reload?.())}
        >
          {activeTab?.loading ? <X size={15} /> : <RefreshCw size={15} />}
        </button>
        <button className="btn-icon" title="Home" onClick={() => navigateActive('https://www.youtube.com')}>
          <Home size={15} />
        </button>

        <input
          className="input"
          dir="ltr"
          style={{ padding: '7px 12px', fontSize: 13, minWidth: 220 }}
          value={addressInput}
          onChange={(e) => setAddressInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') navigateActive(addressInput);
          }}
        />

        {/* Bookmark Star */}
        <button
          className="btn-icon"
          title={isAr ? 'إضافة للمفضلة' : 'Bookmark'}
          onClick={async () => {
            const next = await window.mzApi.toggleBookmark(activeTab.title, activeTab.url);
            setBookmarks(next);
          }}
        >
          <Star size={15} color={isBookmarked ? '#f59e0b' : undefined} fill={isBookmarked ? '#f59e0b' : 'none'} />
        </button>

        {/* Ad-Blocker Toggle + Counter */}
        <button
          className="btn btn-secondary btn-sm"
          title={isAr ? 'مانع الإعلانات (اضغط للتشغيل/الإيقاف)' : 'Toggle Ad-Blocker'}
          onClick={() => onUpdateSettings({ adBlockEnabled: !settings.adBlockEnabled })}
          style={{
            borderColor: settings.adBlockEnabled ? 'rgba(16,185,129,0.5)' : undefined,
            color: settings.adBlockEnabled ? '#6ee7b7' : '#94a3b8',
          }}
        >
          {settings.adBlockEnabled ? <Shield size={14} /> : <ShieldOff size={14} />}
          <span>{adStats.totalBlocked}</span>
        </button>

        {/* Allowlist Current Site */}
        {currentHost && settings.adBlockEnabled && (
          <button
            className="btn btn-secondary btn-sm"
            style={{ fontSize: 11.5 }}
            onClick={toggleAllowlistSite}
            title={isAr ? 'استثناء هذا الموقع من مانع الإعلانات' : 'Allowlist this site'}
          >
            {isAllowlisted ? (isAr ? 'مُستثنى' : 'Allowed') : (isAr ? 'استثناء الموقع' : 'Allow Site')}
          </button>
        )}

        {/* Detected Media / PDF / MZ Download Button */}
        {isPdfPage && (
          <button
            className="btn btn-primary btn-sm"
            onClick={() =>
              window.mzApi.openInterceptDialog({
                url: activeTab.url,
                filename: decodeURIComponent(activeTab.url.split('/').pop()?.split('?')[0] || 'document.pdf'),
                mimeType: 'application/pdf',
                isPdfPrompt: true,
              })
            }
          >
            <Download size={14} />
            {isAr ? 'تحميل PDF' : 'Download PDF'}
          </button>
        )}
        <button
          className="btn btn-primary btn-sm"
          onClick={() => {
            if (isVideoPage) {
              onPickDownload(activeTab.url);
            } else {
              setDrawer(drawer === 'media' ? 'none' : 'media');
            }
          }}
        >
          <Download size={14} />
          {isAr ? 'تحميل' : 'Download'}
          {detectedMedia.length > 0 && (
            <span className="badge" style={{ background: 'rgba(255,255,255,0.2)', color: '#fff' }}>
              {detectedMedia.length}
            </span>
          )}
        </button>

        {/* Zoom / Find / Mobile UA / Bookmarks / History / Clear */}
        <button
          className="btn-icon"
          title="Zoom Out"
          onClick={() => {
            const z = Math.max(0.5, Number((zoom - 0.1).toFixed(1)));
            setZoom(z);
            activeWv()?.setZoomFactor?.(z);
          }}
        >
          <ZoomOut size={14} />
        </button>
        <button
          className="btn-icon"
          title="Zoom In"
          onClick={() => {
            const z = Math.min(2.0, Number((zoom + 0.1).toFixed(1)));
            setZoom(z);
            activeWv()?.setZoomFactor?.(z);
          }}
        >
          <ZoomIn size={14} />
        </button>
        <button className="btn-icon" title={isAr ? 'بحث في الصفحة' : 'Find in page'} onClick={() => setFindOpen((v) => !v)}>
          <Search size={14} />
        </button>
        <button
          className="btn-icon"
          title={settings.browserMobileUA ? 'Mobile UA' : 'Desktop UA'}
          onClick={() => {
            onUpdateSettings({ browserMobileUA: !settings.browserMobileUA });
            setTimeout(() => activeWv()?.reload?.(), 150);
          }}
        >
          {settings.browserMobileUA ? <Smartphone size={14} color="#93c5fd" /> : <Monitor size={14} />}
        </button>
        <button
          className="btn-icon"
          title={isAr ? 'المفضلة' : 'Bookmarks'}
          onClick={() => setDrawer(drawer === 'bookmarks' ? 'none' : 'bookmarks')}
        >
          <Bookmark size={14} />
        </button>
        <button
          className="btn-icon"
          title={isAr ? 'سجل التصفح' : 'History'}
          onClick={async () => {
            setBrowserHistory(await window.mzApi.getBrowserHistory());
            setDrawer(drawer === 'history' ? 'none' : 'history');
          }}
        >
          <History size={14} />
        </button>
        <button
          className="btn-icon"
          title={isAr ? 'مسح بيانات التصفح' : 'Clear browsing data'}
          onClick={async () => {
            if (window.confirm(isAr ? 'مسح سجل التصفح والكوكيز والكاش؟' : 'Clear browsing history, cookies, and cache?')) {
              await window.mzApi.clearBrowserData();
              setBrowserHistory([]);
            }
          }}
        >
          <Trash2 size={14} />
        </button>
      </div>

      {/* Find-in-page bar */}
      {findOpen && (
        <div className="card" style={{ padding: '6px 10px', display: 'flex', gap: 8, alignItems: 'center' }}>
          <input
            className="input"
            style={{ padding: '5px 10px', fontSize: 12.5 }}
            placeholder={isAr ? 'ابحث في الصفحة...' : 'Find in page...'}
            value={findText}
            onChange={(e) => {
              setFindText(e.target.value);
              if (e.target.value) activeWv()?.findInPage?.(e.target.value);
              else activeWv()?.stopFindInPage?.('clearSelection');
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && findText) activeWv()?.findInPage?.(findText, { findNext: true });
            }}
          />
          <button
            className="btn-icon"
            onClick={() => {
              activeWv()?.stopFindInPage?.('clearSelection');
              setFindOpen(false);
            }}
          >
            <X size={14} />
          </button>
        </div>
      )}

      {/* Optional Side Drawer (Detected Media / Bookmarks / History) */}
      {drawer !== 'none' && (
        <div className="card" style={{ padding: 12, maxHeight: 190, overflowY: 'auto' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 8 }}>
            <strong style={{ color: '#93c5fd', fontSize: 13 }}>
              {drawer === 'media'
                ? isAr
                  ? 'الوسائط المكتشفة في الصفحة'
                  : 'Detected Media on Page'
                : drawer === 'bookmarks'
                  ? isAr
                    ? 'المفضلة'
                    : 'Bookmarks'
                  : isAr
                    ? 'سجل التصفح'
                    : 'Browser History'}
            </strong>
            <button className="btn-icon" onClick={() => setDrawer('none')}>
              <X size={13} />
            </button>
          </div>

          {drawer === 'media' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <button className="btn btn-primary btn-sm" onClick={() => onPickDownload(activeTab.url)}>
                <Download size={14} />
                {isAr ? 'تحليل وتحميل الصفحة الحالية' : 'Analyze & Download Current Page'}
              </button>
              {detectedMedia.map((m) => (
                <div
                  key={m.id}
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: 8,
                    padding: '6px 10px',
                    background: '#0b0f17',
                    borderRadius: 8,
                    fontSize: 12,
                  }}
                >
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {m.title} {m.mimeType ? `(${m.mimeType})` : ''}
                  </span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                    {m.sizeBytes ? <span dir="ltr">{formatBytes(m.sizeBytes)}</span> : null}
                    <button
                      className="btn btn-primary btn-sm"
                      style={{ padding: '4px 10px' }}
                      onClick={() => onPickDownload(m.url)}
                    >
                      <Download size={12} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {drawer === 'bookmarks' && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              {bookmarks.map((b) => (
                <button
                  key={b.id}
                  className="chip"
                  style={{ cursor: 'pointer' }}
                  onClick={() => {
                    navigateActive(b.url);
                    setDrawer('none');
                  }}
                >
                  {b.title}
                </button>
              ))}
            </div>
          )}

          {drawer === 'history' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              {browserHistory.slice(0, 30).map((h) => (
                <button
                  key={h.id}
                  style={{
                    textAlign: 'start',
                    background: 'transparent',
                    border: 'none',
                    color: '#cbd5e1',
                    cursor: 'pointer',
                    padding: '4px 6px',
                    fontSize: 12,
                  }}
                  onClick={() => {
                    navigateActive(h.url);
                    setDrawer('none');
                  }}
                >
                  {h.title} — <span style={{ color: '#64748b' }}>{h.url}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Webview Container (persists cookies/logins in local data\electron-profile) */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          position: 'relative',
          borderRadius: 12,
          overflow: 'hidden',
          border: '1px solid var(--border)',
          background: '#0b0f17',
        }}
      >
        {tabs.map((tab) => (
          <webview
            key={tab.id}
            ref={(el: any) => {
              if (!el || webviewRefs.current[tab.id] === el) return;
              webviewRefs.current[tab.id] = el;
              el.addEventListener('did-start-loading', () => {
                setTabs((prev) => prev.map((t) => (t.id === tab.id ? { ...t, loading: true } : t)));
              });
              el.addEventListener('did-stop-loading', () => {
                setTabs((prev) => prev.map((t) => (t.id === tab.id ? { ...t, loading: false } : t)));
              });
              el.addEventListener('page-title-updated', (e: any) => {
                setTabs((prev) => prev.map((t) => (t.id === tab.id ? { ...t, title: e.title } : t)));
              });
              const onNav = (e: any) => {
                setTabs((prev) => prev.map((t) => (t.id === tab.id ? { ...t, url: e.url } : t)));
                if (tab.id === activeTabId) setAddressInput(e.url);
                window.mzApi.addBrowserHistory(el.getTitle?.() || e.url, e.url);
              };
              el.addEventListener('did-navigate', onNav);
              el.addEventListener('did-navigate-in-page', onNav);
            }}
            src={tab.url}
            partition="persist:mz-browser"
            useragent={settings.browserMobileUA ? MOBILE_UA : DESKTOP_UA}
            style={{
              display: tab.id === activeTabId ? 'flex' : 'none',
              width: '100%',
              height: '100%',
            }}
          />
        ))}
      </div>
    </div>
  );
}
