import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  Clock,
  Download,
  Eye,
  Loader2,
  Play,
  Search,
  Trash2,
} from 'lucide-react';
import {
  DiscoverSource,
  FriendlyError,
  Language,
  SearchResultItem,
  formatDuration,
} from '@mz/shared';

interface Props {
  lang: Language;
  onPickDownload: (url: string) => void;
  onOpenInBrowser: (url: string) => void;
}

function formatViews(views?: number, isAr = true): string {
  if (!views || views <= 0) return '';
  if (views >= 1_000_000) return `${(views / 1_000_000).toFixed(1)}M ${isAr ? 'مشاهدة' : 'views'}`;
  if (views >= 1_000) return `${(views / 1_000).toFixed(1)}K ${isAr ? 'مشاهدة' : 'views'}`;
  return `${views} ${isAr ? 'مشاهدة' : 'views'}`;
}

export default function DiscoverView({ lang, onPickDownload, onOpenInBrowser }: Props) {
  const isAr = lang === 'ar';
  const [query, setQuery] = useState('');
  const [source, setSource] = useState<DiscoverSource>('all');
  const [limit, setLimit] = useState(16);
  const [loading, setLoading] = useState(false);
  const [results, setResults] = useState<SearchResultItem[]>([]);
  const [history, setHistory] = useState<string[]>([]);
  const [error, setError] = useState<FriendlyError | null>(null);

  // In-app detail view (SnapTube-style video page + related videos)
  const [selectedItem, setSelectedItem] = useState<SearchResultItem | null>(null);
  const [related, setRelated] = useState<SearchResultItem[]>([]);
  const [loadingRelated, setLoadingRelated] = useState(false);

  useEffect(() => {
    window.mzApi.getSearchHistory().then(setHistory);
  }, []);

  const runSearch = async (qOverride?: string, srcOverride?: DiscoverSource, lim = 16) => {
    const q = (qOverride ?? query).trim();
    const src = srcOverride ?? source;
    if (!q) return;
    setSelectedItem(null);
    setLoading(true);
    setError(null);
    setLimit(lim);

    const res = await window.mzApi.searchMedia(q, src, lim);
    setLoading(false);
    if (res.ok) {
      setResults(res.items);
      setHistory(res.history);
    } else {
      setError(res.error);
      setResults([]);
    }
  };

  const openDetail = async (item: SearchResultItem) => {
    setSelectedItem(item);
    setRelated([]);
    setLoadingRelated(true);
    const rel = await window.mzApi.getRelatedMedia(item.url, item.title);
    setRelated(rel);
    setLoadingRelated(false);
  };

  const sources: { id: DiscoverSource; labelAr: string; labelEn: string }[] = [
    { id: 'all', labelAr: 'الكل', labelEn: 'All' },
    { id: 'youtube', labelAr: 'YouTube', labelEn: 'YouTube' },
    { id: 'playlist', labelAr: 'قوائم التشغيل', labelEn: 'Playlists' },
    { id: 'tiktok', labelAr: 'TikTok', labelEn: 'TikTok' },
    { id: 'instagram', labelAr: 'Instagram', labelEn: 'Instagram' },
    { id: 'facebook', labelAr: 'Facebook', labelEn: 'Facebook' },
  ];

  if (selectedItem) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <button className="btn btn-secondary btn-sm" onClick={() => setSelectedItem(null)}>
            <ArrowRight size={15} style={{ transform: isAr ? 'none' : 'rotate(180deg)' }} />
            {isAr ? 'العودة لنتائج البحث' : 'Back to Search Results'}
          </button>
          <button
            className="btn btn-secondary btn-sm"
            onClick={() => onOpenInBrowser(selectedItem.url)}
          >
            <Play size={14} /> {isAr ? 'فتح في المتصفح المدمج' : 'Open in Built-in Browser'}
          </button>
        </div>

        <div className="card" style={{ display: 'flex', gap: 20, flexWrap: 'wrap', alignItems: 'center' }}>
          <div style={{ position: 'relative', width: 340, maxWidth: '100%', flexShrink: 0 }}>
            {selectedItem.thumbnail && (
              <img
                src={selectedItem.thumbnail}
                alt=""
                style={{
                  width: '100%',
                  height: 192,
                  objectFit: 'cover',
                  borderRadius: 12,
                  border: '1px solid var(--border)',
                }}
              />
            )}
            {selectedItem.duration ? (
              <span
                style={{
                  position: 'absolute',
                  bottom: 10,
                  right: 10,
                  background: 'rgba(0,0,0,0.82)',
                  padding: '3px 8px',
                  borderRadius: 6,
                  fontSize: 12,
                  fontWeight: 700,
                }}
              >
                {formatDuration(selectedItem.duration)}
              </span>
            ) : null}
          </div>

          <div style={{ flex: 1, minWidth: 260, display: 'flex', flexDirection: 'column', gap: 10 }}>
            <h2 style={{ fontSize: 19, fontWeight: 700, lineHeight: 1.4 }}>{selectedItem.title}</h2>
            <div className="meta-chips">
              {selectedItem.channel && <span className="chip">{selectedItem.channel}</span>}
              {selectedItem.viewCount ? (
                <span className="chip">
                  <Eye size={13} /> {formatViews(selectedItem.viewCount, isAr)}
                </span>
              ) : null}
              <span className="chip">{selectedItem.source}</span>
            </div>
            <div style={{ display: 'flex', gap: 10, marginTop: 8 }}>
              <button
                className="btn btn-primary"
                style={{ padding: '12px 24px', fontSize: 15 }}
                onClick={() => onPickDownload(selectedItem.url)}
              >
                <Download size={18} />
                {isAr ? 'تحميل الآن (اختر الجودة)' : 'Download Now (Choose Quality)'}
              </button>
            </div>
          </div>
        </div>

        <div>
          <h3 style={{ fontSize: 16, fontWeight: 700, marginBottom: 12, color: '#93c5fd' }}>
            {isAr ? 'فيديوهات مقترحة ومشابهة' : 'Related Videos & Mix'}
          </h3>
          {loadingRelated ? (
            <div style={{ padding: 24, color: 'var(--text-secondary)', display: 'flex', gap: 8, alignItems: 'center' }}>
              <Loader2 size={18} className="spin" />
              <span>{isAr ? 'جاري تحميل الفيديوهات المقترحة...' : 'Loading related videos...'}</span>
            </div>
          ) : (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(250px, 1fr))', gap: 14 }}>
              {related.map((item) => (
                <div
                  key={item.id}
                  className="card"
                  style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 10 }}
                >
                  <div
                    style={{ position: 'relative', cursor: 'pointer' }}
                    onClick={() => openDetail(item)}
                  >
                    {item.thumbnail && (
                      <img
                        src={item.thumbnail}
                        alt=""
                        style={{ width: '100%', height: 138, objectFit: 'cover', borderRadius: 10 }}
                      />
                    )}
                    {item.duration ? (
                      <span
                        style={{
                          position: 'absolute',
                          bottom: 8,
                          right: 8,
                          background: 'rgba(0,0,0,0.82)',
                          padding: '2px 7px',
                          borderRadius: 6,
                          fontSize: 11,
                          fontWeight: 700,
                        }}
                      >
                        {formatDuration(item.duration)}
                      </span>
                    ) : null}
                  </div>
                  <div
                    style={{
                      fontWeight: 600,
                      fontSize: 13,
                      lineHeight: 1.4,
                      cursor: 'pointer',
                      display: '-webkit-box',
                      WebkitLineClamp: 2,
                      WebkitBoxOrient: 'vertical',
                      overflow: 'hidden',
                    }}
                    onClick={() => openDetail(item)}
                  >
                    {item.title}
                  </div>
                  <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>{item.channel}</div>
                  <button
                    className="btn btn-primary btn-sm"
                    style={{ marginTop: 'auto' }}
                    onClick={() => onPickDownload(item.url)}
                  >
                    <Download size={14} /> {isAr ? 'تحميل' : 'Download'}
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">{isAr ? 'استكشاف وبحث (مثل SnapTube)' : 'Discover & Search'}</h1>
          <p className="page-subtitle">
            {isAr
              ? 'ابحث عن أي فيديو أو أغنية بالعربية أو الإنجليزية وحمّلها مباشرة من داخل التطبيق'
              : 'Search for any video or song in Arabic or English and download directly'}
          </p>
        </div>
      </div>

      {/* Prominent Search Bar */}
      <div className="hero-card" style={{ padding: 20, marginBottom: 18 }}>
        <div className="url-bar" style={{ marginTop: 0 }}>
          <input
            className="input"
            placeholder={
              isAr
                ? 'ابحث عن أغنية، فيديو، قناة، أو الصق رابطاً مباشراً...'
                : 'Search for a song, video, channel, or paste a direct URL...'
            }
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') runSearch(query, source, 16);
            }}
          />
          <button
            className="btn btn-primary"
            disabled={loading || !query.trim()}
            onClick={() => runSearch(query, source, 16)}
          >
            {loading ? <Loader2 size={16} className="spin" /> : <Search size={16} />}
            {isAr ? 'بحث' : 'Search'}
          </button>
        </div>

        {/* Source Tabs */}
        <div className="filter-bar" style={{ marginTop: 14, marginBottom: 0 }}>
          {sources.map((s) => (
            <button
              key={s.id}
              className={`filter-pill ${source === s.id ? 'active' : ''}`}
              onClick={() => {
                setSource(s.id);
                if (query.trim()) runSearch(query, s.id, 16);
              }}
            >
              {isAr ? s.labelAr : s.labelEn}
            </button>
          ))}
        </div>

        {/* Search History Chips */}
        {history.length > 0 && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 12, alignItems: 'center' }}>
            <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
              {isAr ? 'عمليات البحث الأخيرة:' : 'Recent:'}
            </span>
            {history.slice(0, 8).map((h) => (
              <button
                key={h}
                className="chip"
                style={{ cursor: 'pointer' }}
                onClick={() => {
                  setQuery(h);
                  runSearch(h, source, 16);
                }}
              >
                {h}
              </button>
            ))}
            <button
              className="btn-icon"
              title={isAr ? 'مسح سجل البحث' : 'Clear search history'}
              onClick={async () => {
                await window.mzApi.clearSearchHistory();
                setHistory([]);
              }}
            >
              <Trash2 size={13} />
            </button>
          </div>
        )}
      </div>

      {error && (
        <div className="error-card">
          <div className="error-title">
            <AlertCircle size={18} />
            <span>{isAr ? error.titleAr : error.titleEn}</span>
          </div>
          <div className="error-msg">{isAr ? error.messageAr : error.messageEn}</div>
          <div className="error-suggestion">{isAr ? error.suggestionAr : error.suggestionEn}</div>
        </div>
      )}

      {loading && results.length === 0 && (
        <div className="card empty-state">
          <Loader2 size={34} className="spin" color="#3b82f6" />
          <div>{isAr ? 'جاري البحث عبر YouTube...' : 'Searching YouTube...'}</div>
        </div>
      )}

      {results.length > 0 && (
        <>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))', gap: 16 }}>
            {results.map((item) => (
              <div
                key={item.id}
                className="card"
                style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 10 }}
              >
                <div
                  style={{ position: 'relative', cursor: 'pointer' }}
                  onClick={() => openDetail(item)}
                >
                  {item.thumbnail ? (
                    <img
                      src={item.thumbnail}
                      alt=""
                      style={{
                        width: '100%',
                        height: 146,
                        objectFit: 'cover',
                        borderRadius: 10,
                        background: '#0b0f17',
                      }}
                    />
                  ) : (
                    <div
                      style={{
                        width: '100%',
                        height: 146,
                        borderRadius: 10,
                        background: '#162033',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                      }}
                    >
                      <Play size={32} color="#3b82f6" />
                    </div>
                  )}
                  {item.duration ? (
                    <span
                      style={{
                        position: 'absolute',
                        bottom: 8,
                        right: 8,
                        background: 'rgba(0,0,0,0.82)',
                        padding: '2px 7px',
                        borderRadius: 6,
                        fontSize: 11.5,
                        fontWeight: 700,
                      }}
                    >
                      {formatDuration(item.duration)}
                    </span>
                  ) : null}
                </div>

                <div
                  style={{
                    fontWeight: 700,
                    fontSize: 13.5,
                    lineHeight: 1.4,
                    cursor: 'pointer',
                    display: '-webkit-box',
                    WebkitLineClamp: 2,
                    WebkitBoxOrient: 'vertical',
                    overflow: 'hidden',
                  }}
                  onClick={() => openDetail(item)}
                >
                  {item.title}
                </div>

                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11.5, color: 'var(--text-secondary)' }}>
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {item.channel}
                  </span>
                  <span>{formatViews(item.viewCount, isAr)}</span>
                </div>

                <button
                  className="btn btn-primary btn-sm"
                  style={{ marginTop: 'auto' }}
                  onClick={() => onPickDownload(item.url)}
                >
                  <Download size={14} />
                  {isAr ? 'تحميل' : 'Download'}
                </button>
              </div>
            ))}
          </div>

          <div style={{ textAlign: 'center', marginTop: 20 }}>
            <button
              className="btn btn-secondary"
              disabled={loading}
              onClick={() => runSearch(query, source, limit + 16)}
            >
              {loading ? <Loader2 size={15} className="spin" /> : null}
              {isAr ? 'تحميل المزيد من النتائج' : 'Load More Results'}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
