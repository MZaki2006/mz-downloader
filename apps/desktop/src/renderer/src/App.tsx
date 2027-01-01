import React, { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertCircle,
  ArrowDown,
  ArrowUp,
  Check,
  CheckCircle2,
  Clipboard,
  Clock,
  Compass,
  Copy,
  Download,
  FileArchive,
  FileAudio,
  FileCode2,
  FileText,
  FileVideo,
  FolderOpen,
  Globe,
  HardDrive,
  History as HistoryIcon,
  Home as HomeIcon,
  Link2,
  ListVideo,
  Loader2,
  Maximize2,
  Minimize2,
  Minus,
  Music,
  Pause,
  Play,
  Puzzle,
  RefreshCw,
  Search,
  Settings as SettingsIcon,
  Sparkles,
  Trash2,
  Video,
  X,
} from 'lucide-react';
import {
  AppSettings,
  AudioBitrate,
  AudioFormat,
  DownloadCategory,
  DownloadRequest,
  DownloadTask,
  FriendlyError,
  HistoryEntry,
  HostProfile,
  MediaAnalysisResult,
  formatBytes,
  formatDuration,
  formatSpeed,
  isValidHttpUrl,
  t,
} from '@mz/shared';
import type { RuntimeInfo } from './types';
import { useSmoothProgress } from './useSmoothProgress';
const DiscoverView = lazy(() => import('./DiscoverView'));
const BrowserView = lazy(() => import('./BrowserView'));
const QualityPickerModal = lazy(() => import('./QualityPickerModal'));

type NavTab = 'home' | 'discover' | 'browser' | 'downloads' | 'history' | 'extension' | 'settings';
type DownloadFilter = 'all' | 'active' | 'queued' | 'completed' | 'failed';

function SmoothProgressBlock({ task, lang }: { task: DownloadTask; lang: 'ar' | 'en' }) {
  const smooth = useSmoothProgress(task);
  const isReconnecting = task.status === 'downloading' && task.stage === 'reconnecting';
  const isIndeterminate = task.status === 'downloading' && !isReconnecting && (!smooth.totalBytes || smooth.totalBytes <= 0);
  const pct = Math.max(0, Math.min(100, smooth.progress || 0));

  return (
    <>
      <div className="progress-track">
        <div
          className={`progress-fill ${
            task.status === 'completed'
              ? 'completed'
              : task.status === 'paused' || isReconnecting
                ? 'paused'
                : task.status === 'failed'
                  ? 'failed'
                  : isIndeterminate
                    ? 'indeterminate'
                    : ''
          }`}
          style={{ width: `${pct}%` }}
        />
      </div>
      <div className="dl-stats">
        <span style={{ fontVariantNumeric: 'tabular-nums' }}>
          {isIndeterminate
            ? lang === 'ar'
              ? 'جاري التحميل...'
              : 'Downloading...'
            : `${pct.toFixed(1)}%`}
        </span>
        <span dir="ltr" style={{ fontVariantNumeric: 'tabular-nums' }}>
          {smooth.totalBytes > 0
            ? `${formatBytes(smooth.downloadedBytes)} / ${smooth.totalIsApproximate ? '~' : ''}${formatBytes(smooth.totalBytes)}`
            : formatBytes(smooth.downloadedBytes)}
        </span>
        {task.status === 'downloading' && isReconnecting && (
          <span style={{ color: '#fbbf24', fontWeight: 600 }}>
            {t(lang, 'statusReconnecting')}
          </span>
        )}
        {task.status === 'downloading' && !isReconnecting && (
          <>
            <span style={{ color: '#93c5fd', fontWeight: 600 }} dir="ltr">
              {formatSpeed(smooth.speedBytesPerSec)}
            </span>
            <span>
              {t(lang, 'remaining')}: {formatDuration(smooth.etaSeconds)}
            </span>
            {task.connections >= 1 && (
              <span>
                {task.connections} {t(lang, 'connections')}
              </span>
            )}
          </>
        )}
        <span style={{ color: 'var(--text-muted)' }}>{task.category}</span>
      </div>
    </>
  );
}

export default function App() {
  const [nav, setNav] = useState<NavTab>('home');
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [runtimeInfo, setRuntimeInfo] = useState<RuntimeInfo | null>(null);
  const [tasks, setTasks] = useState<DownloadTask[]>([]);
  const [history, setHistory] = useState<HistoryEntry[]>([]);

  // Home / Analyzer state
  const [urlInput, setUrlInput] = useState('');
  const [analyzing, setAnalyzing] = useState(false);
  const [analysis, setAnalysis] = useState<MediaAnalysisResult | null>(null);
  const [analyzeError, setAnalyzeError] = useState<FriendlyError | null>(null);
  const [showTechError, setShowTechError] = useState(false);
  const [mediaTab, setMediaTab] = useState<'video' | 'audio'>('video');
  const [selectedVideoId, setSelectedVideoId] = useState<string>('bestvideo+bestaudio/best');
  const [selectedAudioFmt, setSelectedAudioFmt] = useState<AudioFormat>('mp3');
  const [selectedAudioBitrate, setSelectedAudioBitrate] = useState<AudioBitrate>(320);
  const [embedMetadata, setEmbedMetadata] = useState(true);
  const [selectedPlaylistIds, setSelectedPlaylistIds] = useState<Set<string>>(new Set());

  // Clipboard & Drag-Drop
  const [clipboardOffer, setClipboardOffer] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  // Downloads & History filters
  const [dlFilter, setDlFilter] = useState<DownloadFilter>('all');
  const [selectedTaskIds, setSelectedTaskIds] = useState<Set<string>>(new Set());
  const [busyTaskIds, setBusyTaskIds] = useState<Set<string>>(new Set());
  const [actionError, setActionError] = useState<string | null>(null);
  const removedIdsRef = useRef<Set<string>>(new Set());
  const [historySearch, setHistorySearch] = useState('');

  // Discover / Browser / Quality Picker Modal
  const [pickerUrl, setPickerUrl] = useState<string | null>(null);
  const [browserInitialUrl, setBrowserInitialUrl] = useState<string | null>(null);

  // Frameless window state + sliding top-nav indicator
  const [isMaximized, setIsMaximized] = useState(false);
  const navRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [indicatorStyle, setIndicatorStyle] = useState<{ left: number; width: number }>({ left: 0, width: 0 });

  // Settings / Engine
  const [ytdlpVersion, setYtdlpVersion] = useState('...');
  const [updatingYtdlp, setUpdatingYtdlp] = useState(false);
  const [ytdlpUpdateMsg, setYtdlpUpdateMsg] = useState('');
  const [savedToast, setSavedToast] = useState(false);
  const [copiedPath, setCopiedPath] = useState(false);
  const [hostProfiles, setHostProfiles] = useState<HostProfile[]>([]);
  const [hostResetToast, setHostResetToast] = useState(false);

  const lang = settings?.language || 'ar';
  const dir = lang === 'ar' ? 'rtl' : 'ltr';

  useEffect(() => {
    document.documentElement.lang = lang;
    document.documentElement.dir = dir;
  }, [lang, dir]);

  useEffect(() => {
    (async () => {
      const [s, tk, hist, info, ver] = await Promise.all([
        window.mzApi.getSettings(),
        window.mzApi.getTasks(),
        window.mzApi.getHistory(),
        window.mzApi.getRuntimeInfo(),
        window.mzApi.getYtdlpVersion(),
      ]);
      setSettings(s);
      setTasks(tk);
      setHistory(hist);
      setRuntimeInfo(info);
      setYtdlpVersion(ver);
      setSelectedAudioFmt(s.defaultAudioFormat);
      setSelectedAudioBitrate(s.defaultAudioBitrate);
    })();

    const offTask = window.mzApi.onTaskUpdated((updated) => {
      if (removedIdsRef.current.has(updated.id)) return;
      setTasks((prev) => {
        const idx = prev.findIndex((item) => item.id === updated.id);
        if (idx === -1) return [updated, ...prev];
        const copy = [...prev];
        copy[idx] = updated;
        return copy;
      });
    });
    const offRemoved = window.mzApi.onTaskRemoved((removedId) => {
      removedIdsRef.current.add(removedId);
      setTasks((prev) => prev.filter((item) => item.id !== removedId));
      setSelectedTaskIds((prev) => {
        if (!prev.has(removedId)) return prev;
        const next = new Set(prev);
        next.delete(removedId);
        return next;
      });
    });
    const offTasks = window.mzApi.onTasksChanged((all) => setTasks(all));
    const offHist = window.mzApi.onHistoryUpdated((h) => setHistory(h));
    const offSet = window.mzApi.onSettingsUpdated((s) => setSettings(s));
    const offClip = window.mzApi.onClipboardUrl((u) => setClipboardOffer(u));
    const offOpen = window.mzApi.onOpenUrl((u) => {
      setNav('home');
      setUrlInput(u);
      handleAnalyze(u);
    });
    const offPicker = window.mzApi.onOpenQualityPicker((u) => {
      setPickerUrl(u);
    });

    window.mzApi.winIsMaximized().then(setIsMaximized);
    const offMax = window.mzApi.onWinMaximized(setIsMaximized);

    return () => {
      offTask();
      offRemoved();
      offTasks();
      offHist();
      offSet();
      offClip();
      offOpen();
      offPicker();
      offMax();
    };
  }, []);

  useEffect(() => {
    if (nav === 'settings') {
      window.mzApi.getHostProfiles().then(setHostProfiles).catch(() => {});
    }
  }, [nav]);

  // Recompute smoothly sliding top-nav indicator on tab or language change
  useEffect(() => {
    const updateIndicator = () => {
      const btn = navRefs.current[nav];
      if (btn) {
        setIndicatorStyle({ left: btn.offsetLeft, width: btn.offsetWidth });
      }
    };
    const r = requestAnimationFrame(updateIndicator);
    window.addEventListener('resize', updateIndicator);
    return () => {
      cancelAnimationFrame(r);
      window.removeEventListener('resize', updateIndicator);
    };
  }, [nav, lang, tasks.length]);

  const dashboardStats = useMemo(() => {
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const todayTs = startOfToday.getTime();
    const completedToday = history.filter((h) => h.completedAt >= todayTs).length;
    const totalDownloadedBytes = history.reduce((sum, h) => sum + (h.totalBytes || 0), 0);
    const activeTasks = tasks.filter(
      (x) => x.status === 'downloading' || x.status === 'merging' || x.status === 'paused' || x.status === 'queued'
    );
    return {
      completedToday,
      totalDownloadedBytes,
      activeTasks,
      recentCompleted: history.slice(0, 5),
    };
  }, [tasks, history]);

  const totalSpeed = useMemo(
    () =>
      tasks
        .filter((x) => x.status === 'downloading')
        .reduce((acc, x) => acc + (x.speedBytesPerSec || 0), 0),
    [tasks]
  );

  const activeCount = useMemo(
    () => tasks.filter((x) => x.status === 'downloading' || x.status === 'merging' || x.status === 'queued').length,
    [tasks]
  );

  const handleAnalyze = async (overrideUrl?: string) => {
    const target = (overrideUrl ?? urlInput).trim();
    if (!target || !isValidHttpUrl(target)) return;
    setAnalyzing(true);
    setAnalyzeError(null);
    setShowTechError(false);
    setAnalysis(null);

    const res = await window.mzApi.analyzeUrl(target);
    setAnalyzing(false);
    if (res.ok) {
      setAnalysis(res.data);
      if (res.data.videoFormats.length > 0) {
        setSelectedVideoId(res.data.videoFormats[0].id);
        setMediaTab('video');
      }
      if (res.data.isPlaylist && res.data.playlistItems) {
        setSelectedPlaylistIds(new Set(res.data.playlistItems.map((i) => i.id)));
      }
    } else {
      setAnalyzeError(res.error);
    }
  };

  const handlePaste = async () => {
    const clip = await window.mzApi.readClipboard();
    if (clip && clip.trim()) {
      setUrlInput(clip.trim());
    }
  };

  const handleStartDownload = async () => {
    if (!analysis) return;

    if (analysis.isDirectFile && analysis.directFileInfo) {
      await window.mzApi.addDownload({
        url: analysis.url,
        mode: 'direct',
        title: analysis.directFileInfo.filename,
        filename: analysis.directFileInfo.filename,
        sourceSite: analysis.extractor,
        category: analysis.directFileInfo.category,
      });
      setNav('downloads');
      return;
    }

    const chosenVideo = analysis.videoFormats.find((f) => f.id === selectedVideoId) || analysis.videoFormats[0];

    if (analysis.isPlaylist && analysis.playlistItems) {
      const selectedItems = analysis.playlistItems.filter((item) => selectedPlaylistIds.has(item.id));
      if (selectedItems.length === 0) return;

      const reqs: DownloadRequest[] = selectedItems.map((item) => ({
        url: item.url,
        mode: mediaTab,
        title: item.title,
        thumbnail: item.thumbnail || analysis.thumbnail,
        sourceSite: analysis.extractor,
        videoFormatId: mediaTab === 'video' ? chosenVideo?.id : undefined,
        videoQualityLabel: mediaTab === 'video' ? chosenVideo?.label : undefined,
        audioFormat: mediaTab === 'audio' ? selectedAudioFmt : undefined,
        audioBitrate: mediaTab === 'audio' ? selectedAudioBitrate : undefined,
        embedMetadata,
      }));
      await window.mzApi.addBatchDownloads(reqs);
      setNav('downloads');
      return;
    }

    const chosenAudio = analysis.audioOptions.find(
      (a) => a.format === selectedAudioFmt && a.bitrate === selectedAudioBitrate
    );

    await window.mzApi.addDownload({
      url: analysis.url,
      mode: mediaTab,
      title: analysis.title,
      thumbnail: analysis.thumbnail,
      sourceSite: analysis.extractor,
      duration: analysis.duration,
      estimatedTotalBytes:
        mediaTab === 'video'
          ? chosenVideo?.filesizeBytes || chosenVideo?.filesizeApprox
          : chosenAudio?.estimatedBytes,
      videoFormatId: mediaTab === 'video' ? chosenVideo?.id : undefined,
      videoQualityLabel: mediaTab === 'video' ? chosenVideo?.label : undefined,
      audioFormat: mediaTab === 'audio' ? selectedAudioFmt : undefined,
      audioBitrate: mediaTab === 'audio' ? selectedAudioBitrate : undefined,
      embedMetadata,
    });
    setNav('downloads');
  };

  const handleUpdateSettings = async (patch: Partial<AppSettings>) => {
    const updated = await window.mzApi.updateSettings(patch);
    setSettings(updated);
    setSavedToast(true);
    setTimeout(() => setSavedToast(false), 1800);
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    if (e.currentTarget === e.target) setIsDragging(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    const dropped = e.dataTransfer.getData('text/uri-list') || e.dataTransfer.getData('text/plain');
    if (dropped && isValidHttpUrl(dropped.trim())) {
      const clean = dropped.trim().split(/\r?\n/)[0];
      setNav('home');
      setUrlInput(clean);
      handleAnalyze(clean);
    }
  };

  const filteredTasks = useMemo(() => {
    return tasks.filter((task) => {
      if (dlFilter === 'all') return true;
      if (dlFilter === 'active') return task.status === 'downloading' || task.status === 'merging' || task.status === 'paused';
      if (dlFilter === 'queued') return task.status === 'queued';
      if (dlFilter === 'completed') return task.status === 'completed';
      if (dlFilter === 'failed') return task.status === 'failed' || task.status === 'cancelled';
      return true;
    });
  }, [tasks, dlFilter]);

  const filteredHistory = useMemo(() => {
    const q = historySearch.trim().toLowerCase();
    if (!q) return history;
    return history.filter(
      (h) =>
        h.title.toLowerCase().includes(q) ||
        h.filename.toLowerCase().includes(q) ||
        (h.sourceSite || '').toLowerCase().includes(q) ||
        h.category.toLowerCase().includes(q)
    );
  }, [history, historySearch]);

  const getCategoryIcon = (cat: DownloadCategory) => {
    switch (cat) {
      case 'Videos':
        return <FileVideo size={24} />;
      case 'Music':
        return <FileAudio size={24} />;
      case 'Documents':
        return <FileText size={24} />;
      case 'Programs':
        return <FileCode2 size={24} />;
      case 'Compressed':
        return <FileArchive size={24} />;
      default:
        return <HardDrive size={24} />;
    }
  };

  const getStatusBadge = (task: DownloadTask) => {
    if (task.status === 'downloading') {
      if (task.stage === 'reconnecting') {
        return <span className="badge warning">{t(lang, 'statusReconnecting')}</span>;
      }
      const lbl =
        task.stage === 'video'
          ? lang === 'ar'
            ? 'جاري تحميل الفيديو'
            : 'Downloading Video'
          : task.stage === 'audio'
            ? lang === 'ar'
              ? 'جاري تحميل الصوت'
              : 'Downloading Audio'
            : t(lang, 'statusDownloading');
      return <span className="badge">{lbl}</span>;
    }
    if (task.status === 'merging') {
      const lbl =
        task.stage === 'converting'
          ? lang === 'ar'
            ? 'جاري التحويل'
            : 'Converting'
          : lang === 'ar'
            ? 'جاري الدمج'
            : 'Merging';
      return <span className="badge warning">{lbl}</span>;
    }
    const map: Record<DownloadTask['status'], { label: string; cls: string }> = {
      queued: { label: t(lang, 'statusQueued'), cls: '' },
      analyzing: { label: t(lang, 'statusAnalyzing'), cls: '' },
      downloading: { label: t(lang, 'statusDownloading'), cls: '' },
      merging: { label: t(lang, 'statusMerging'), cls: 'warning' },
      paused: { label: t(lang, 'statusPaused'), cls: 'warning' },
      completed: { label: t(lang, 'statusCompleted'), cls: 'success' },
      failed: { label: t(lang, 'statusFailed'), cls: 'danger' },
      cancelled: { label: t(lang, 'statusCancelled'), cls: 'danger' },
    };
    const info = map[task.status];
    return <span className={`badge ${info.cls}`}>{info.label}</span>;
  };

  const handleCopyExtPath = async () => {
    if (!runtimeInfo?.extensionDir) return;
    await window.mzApi.writeClipboard(runtimeInfo.extensionDir);
    setCopiedPath(true);
    setTimeout(() => setCopiedPath(false), 1800);
  };

  const handleUpdateYtdlp = async () => {
    setUpdatingYtdlp(true);
    setYtdlpUpdateMsg('');
    const res = await window.mzApi.updateYtdlp();
    setUpdatingYtdlp(false);
    setYtdlpVersion(res.version);
    setYtdlpUpdateMsg(res.output || (res.ok ? 'Updated' : 'Update failed'));
  };

  const renderHome = () => (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">{t(lang, 'appName')}</h1>
          <p className="page-subtitle">{t(lang, 'tagline')}</p>
        </div>
      </div>

      {clipboardOffer && (
        <div className="clipboard-banner">
          <div style={{ minWidth: 0 }}>
            <div style={{ fontWeight: 700, fontSize: 13 }}>{t(lang, 'clipboardDetectedTitle')}</div>
            <div className="clipboard-url">{clipboardOffer}</div>
          </div>
          <div style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
            <button
              className="btn btn-primary btn-sm"
              onClick={() => {
                const u = clipboardOffer;
                setClipboardOffer(null);
                setUrlInput(u);
                handleAnalyze(u);
              }}
            >
              {t(lang, 'clipboardDetectedAction')}
            </button>
            <button className="btn btn-secondary btn-sm" onClick={() => setClipboardOffer(null)}>
              {t(lang, 'dismiss')}
            </button>
          </div>
        </div>
      )}

      <div className="hero-card">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontWeight: 600, color: '#93c5fd' }}>
          <Link2 size={18} />
          <span>{lang === 'ar' ? 'أضف رابطاً للتحميل' : 'Add a link to download'}</span>
        </div>

        <div className="url-bar">
          <input
            className="input"
            dir="ltr"
            style={{ textAlign: 'left' }}
            placeholder={t(lang, 'pastePlaceholder')}
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') handleAnalyze();
            }}
          />
          <button className="btn btn-secondary" onClick={handlePaste}>
            <Clipboard size={16} />
            {t(lang, 'pasteBtn')}
          </button>
          <button
            className="btn btn-primary"
            disabled={analyzing || !urlInput.trim()}
            onClick={() => handleAnalyze()}
          >
            {analyzing ? <Loader2 size={16} className="spin" /> : <Sparkles size={16} />}
            {analyzing ? t(lang, 'analyzing') : t(lang, 'analyzeBtn')}
          </button>
        </div>

        <div className="drop-hint">
          <Download size={14} />
          <span>{t(lang, 'dropHint')}</span>
        </div>
      </div>

      {analyzeError && (
        <div className="error-card">
          <div className="error-title">
            <AlertCircle size={18} />
            <span>{lang === 'ar' ? analyzeError.titleAr : analyzeError.titleEn}</span>
          </div>
          <div className="error-msg">{lang === 'ar' ? analyzeError.messageAr : analyzeError.messageEn}</div>
          <div className="error-suggestion">
            {lang === 'ar' ? analyzeError.suggestionAr : analyzeError.suggestionEn}
          </div>
          <div style={{ display: 'flex', gap: 10, marginTop: 6 }}>
            <button className="btn btn-primary btn-sm" onClick={() => handleAnalyze()}>
              <RefreshCw size={14} />
              {t(lang, 'btnRetry')}
            </button>
            {analyzeError.technicalDetails && (
              <button
                className="btn btn-secondary btn-sm"
                onClick={() => setShowTechError((v) => !v)}
              >
                {t(lang, 'technicalDetails')}
              </button>
            )}
          </div>
          {showTechError && analyzeError.technicalDetails && (
            <div className="code-box" style={{ marginTop: 8, fontSize: 11.5 }}>
              {analyzeError.technicalDetails}
            </div>
          )}
        </div>
      )}

      {!analysis && !analyzing && (
        <>
          {/* 4 Real-Data Dashboard Stat Cards */}
          <div className="stats-grid">
            <div className="stat-card">
              <div className="stat-label">
                <span>{lang === 'ar' ? 'التحميلات النشطة' : 'Active Downloads'}</span>
                <Activity size={14} color="#3b82f6" />
              </div>
              <div className="stat-value tabular">{activeCount}</div>
            </div>
            <div className="stat-card">
              <div className="stat-label">
                <span>{lang === 'ar' ? 'اكتمل اليوم' : 'Completed Today'}</span>
                <CheckCircle2 size={14} color="#22c55e" />
              </div>
              <div className="stat-value tabular">{dashboardStats.completedToday}</div>
            </div>
            <div className="stat-card">
              <div className="stat-label">
                <span>{lang === 'ar' ? 'السرعة الحالية' : 'Current Speed'}</span>
                <Download size={14} color="#93c5fd" />
              </div>
              <div className="stat-value tabular" style={{ fontSize: 18 }}>
                {formatSpeed(totalSpeed)}
              </div>
            </div>
            <div className="stat-card">
              <div className="stat-label">
                <span>{lang === 'ar' ? 'إجمالي المحمّل' : 'Total Downloaded'}</span>
                <HardDrive size={14} color="#a1a8b3" />
              </div>
              <div className="stat-value tabular" style={{ fontSize: 18 }}>
                {formatBytes(dashboardStats.totalDownloadedBytes)}
              </div>
            </div>
          </div>

          {/* Quick Actions + Active & Recent Split Dashboard */}
          <div className="dashboard-split">
            <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <strong style={{ fontSize: 14.5 }}>
                  {lang === 'ar' ? 'التحميلات النشطة الآن' : 'Active Downloads'}
                </strong>
                <button className="btn btn-secondary btn-sm" onClick={() => setNav('downloads')}>
                  {lang === 'ar' ? 'عرض الكل' : 'View All'}
                </button>
              </div>
              {dashboardStats.activeTasks.length === 0 ? (
                <div className="empty-state" style={{ padding: '26px 12px' }}>
                  <Download size={26} />
                  <div style={{ fontSize: 13 }}>{t(lang, 'noDownloads')}</div>
                  <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
                    <button className="btn btn-secondary btn-sm" onClick={() => setNav('discover')}>
                      <Compass size={14} /> {lang === 'ar' ? 'استكشاف يوتيوب' : 'Open Discover'}
                    </button>
                    <button className="btn btn-secondary btn-sm" onClick={() => setNav('browser')}>
                      <Globe size={14} /> {lang === 'ar' ? 'المتصفح المدمج' : 'Open Browser'}
                    </button>
                  </div>
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {dashboardStats.activeTasks.slice(0, 4).map((task) => (
                    <div
                      key={task.id}
                      className="download-card"
                      style={{ padding: '10px 12px', cursor: 'pointer' }}
                      onDoubleClick={() => window.mzApi.openDownloadWindow(task.id)}
                    >
                      <div className="dl-body">
                        <div className="dl-top">
                          <div className="dl-title" style={{ fontSize: 13 }}>{task.title}</div>
                          {getStatusBadge(task)}
                        </div>
                        <SmoothProgressBlock task={task} lang={lang} />
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <strong style={{ fontSize: 14.5 }}>
                  {lang === 'ar' ? 'آخر التحميلات المكتملة' : 'Recent Completed'}
                </strong>
                <button className="btn btn-secondary btn-sm" onClick={() => setNav('history')}>
                  {lang === 'ar' ? 'السجل الكامل' : 'Full History'}
                </button>
              </div>
              {dashboardStats.recentCompleted.length === 0 ? (
                <div className="empty-state" style={{ padding: '26px 12px' }}>
                  <HistoryIcon size={26} />
                  <div style={{ fontSize: 13 }}>{t(lang, 'noHistory')}</div>
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {dashboardStats.recentCompleted.map((item) => (
                    <div
                      key={`${item.id}-${item.completedAt}`}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 10,
                        padding: '9px 11px',
                        borderRadius: 9,
                        background: 'var(--bg-primary)',
                        border: '1px solid var(--border)',
                      }}
                    >
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div className="dl-title" style={{ fontSize: 13 }}>{item.title}</div>
                        <div className="dl-stats" style={{ fontSize: 11.5, marginTop: 2 }}>
                          <span className="tabular">{formatBytes(item.totalBytes)}</span>
                          {item.qualityLabel && <span>{item.qualityLabel}</span>}
                        </div>
                      </div>
                      <div style={{ display: 'flex', gap: 5, flexShrink: 0 }}>
                        <button
                          className="btn-icon"
                          title={t(lang, 'btnOpenFile')}
                          onClick={() => window.mzApi.openFile(item.outputPath)}
                        >
                          <Play size={13} />
                        </button>
                        <button
                          className="btn-icon"
                          title={t(lang, 'btnOpenFolder')}
                          onClick={() => window.mzApi.openFolder(item.outputPath)}
                        >
                          <FolderOpen size={13} />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </>
      )}

      {analysis && (
        <div className="analysis-card">
          <div className="media-header">
            {analysis.thumbnail ? (
              <img className="media-thumb" src={analysis.thumbnail} alt="" />
            ) : (
              <div className="media-thumb-placeholder">
                {analysis.isDirectFile && analysis.directFileInfo
                  ? getCategoryIcon(analysis.directFileInfo.category)
                  : <Video size={32} />}
              </div>
            )}
            <div className="media-meta">
              <div className="media-title">{analysis.title}</div>
              <div className="meta-chips">
                {analysis.extractor && (
                  <span className="chip">
                    <Globe size={13} /> {analysis.extractor}
                  </span>
                )}
                {analysis.duration ? (
                  <span className="chip">
                    <Clock size={13} /> {formatDuration(analysis.duration)}
                  </span>
                ) : null}
                {analysis.isPlaylist && analysis.playlistItems && (
                  <span className="chip" style={{ color: '#93c5fd', borderColor: 'rgba(59,130,246,0.4)' }}>
                    <ListVideo size={13} /> {t(lang, 'playlistFound')} • {analysis.playlistItems.length}{' '}
                    {t(lang, 'itemsCount')}
                  </span>
                )}
                {analysis.isDirectFile && analysis.directFileInfo && (
                  <>
                    <span className="chip">{analysis.directFileInfo.category}</span>
                    <span className="chip">
                      {analysis.directFileInfo.contentLength
                        ? formatBytes(analysis.directFileInfo.contentLength)
                        : t(lang, 'fileSizeUnknown')}
                    </span>
                    <span className="chip">
                      {analysis.directFileInfo.acceptRanges
                        ? t(lang, 'resumeSupported')
                        : t(lang, 'resumeNotSupported')}
                    </span>
                  </>
                )}
              </div>
            </div>
          </div>

          {analysis.isDirectFile ? (
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12 }}>
              <span style={{ color: 'var(--text-secondary)', fontSize: 13 }}>{t(lang, 'directFileReady')}</span>
              <button className="btn btn-primary" onClick={handleStartDownload}>
                <Download size={16} />
                {t(lang, 'downloadNow')}
              </button>
            </div>
          ) : (
            <>
              {analysis.isPlaylist && analysis.playlistItems && (
                <div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
                    <span style={{ fontWeight: 600, fontSize: 13.5 }}>
                      {selectedPlaylistIds.size} / {analysis.playlistItems.length} {t(lang, 'itemsCount')}
                    </span>
                    <div style={{ display: 'flex', gap: 8 }}>
                      <button
                        className="btn btn-secondary btn-sm"
                        onClick={() =>
                          setSelectedPlaylistIds(new Set(analysis.playlistItems!.map((i) => i.id)))
                        }
                      >
                        {t(lang, 'selectAll')}
                      </button>
                      <button
                        className="btn btn-secondary btn-sm"
                        onClick={() => setSelectedPlaylistIds(new Set())}
                      >
                        {t(lang, 'deselectAll')}
                      </button>
                    </div>
                  </div>
                  <div className="playlist-box">
                    {analysis.playlistItems.map((item) => {
                      const checked = selectedPlaylistIds.has(item.id);
                      return (
                        <label key={item.id} className="playlist-row">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => {
                              const next = new Set(selectedPlaylistIds);
                              if (checked) next.delete(item.id);
                              else next.add(item.id);
                              setSelectedPlaylistIds(next);
                            }}
                          />
                          <span style={{ color: 'var(--text-muted)', width: 28, fontSize: 12 }}>
                            #{item.index}
                          </span>
                          <span style={{ flex: 1, fontSize: 13.5 }}>{item.title}</span>
                          {item.duration ? (
                            <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                              {formatDuration(item.duration)}
                            </span>
                          ) : null}
                        </label>
                      );
                    })}
                  </div>
                </div>
              )}

              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 12 }}>
                <div className="tabs">
                  <button
                    className={`tab-btn ${mediaTab === 'video' ? 'active' : ''}`}
                    onClick={() => setMediaTab('video')}
                  >
                    <Video size={16} />
                    {t(lang, 'tabVideo')}
                  </button>
                  <button
                    className={`tab-btn ${mediaTab === 'audio' ? 'active' : ''}`}
                    onClick={() => setMediaTab('audio')}
                  >
                    <Music size={16} />
                    {t(lang, 'tabAudio')}
                  </button>
                </div>

                <button
                  className="btn btn-primary"
                  disabled={analysis.isPlaylist && selectedPlaylistIds.size === 0}
                  onClick={handleStartDownload}
                >
                  <Download size={16} />
                  {analysis.isPlaylist
                    ? `${t(lang, 'downloadSelected')} (${selectedPlaylistIds.size})`
                    : t(lang, 'downloadNow')}
                </button>
              </div>

              {mediaTab === 'video' ? (
                <div>
                  <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', marginBottom: 10 }}>
                    {t(lang, 'selectQuality')}
                  </div>
                  <div className="quality-grid">
                    {analysis.videoFormats.map((fmt) => (
                      <button
                        key={fmt.id}
                        className={`quality-card ${selectedVideoId === fmt.id ? 'selected' : ''}`}
                        onClick={() => setSelectedVideoId(fmt.id)}
                      >
                        <div className="quality-label">
                          <span>{fmt.isBest ? t(lang, 'bestQuality') : fmt.label}</span>
                          <span className="badge" style={{ fontSize: 10 }}>
                            {fmt.ext.toUpperCase()}
                          </span>
                        </div>
                        <div className="quality-sub">
                          <span>{fmt.fps ? `${fmt.fps} fps` : 'Standard'}</span>
                          <span dir="ltr" style={{ fontWeight: 600, color: '#cbd5e1' }}>
                            {formatBytes(
                              fmt.filesizeBytes || fmt.filesizeApprox,
                              Boolean(fmt.isEstimatedSize && !fmt.filesizeBytes)
                            )}
                          </span>
                        </div>
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                  <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                    {t(lang, 'selectAudioFormat')}
                  </div>
                  <div className="quality-grid">
                    {analysis.audioOptions.map((opt) => {
                      const isSelected =
                        selectedAudioFmt === opt.format && selectedAudioBitrate === opt.bitrate;
                      return (
                        <button
                          key={`${opt.format}-${opt.bitrate}`}
                          className={`quality-card ${isSelected ? 'selected' : ''}`}
                          onClick={() => {
                            setSelectedAudioFmt(opt.format);
                            setSelectedAudioBitrate(opt.bitrate);
                          }}
                        >
                          <div className="quality-label">
                            <span>{opt.format.toUpperCase()}</span>
                            <span className="badge">{opt.bitrate} kbps</span>
                          </div>
                          <div className="quality-sub">
                            <span>{opt.format === 'mp3' ? 'Universal Audio' : 'High Efficiency AAC'}</span>
                            <span dir="ltr" style={{ fontWeight: 600, color: '#cbd5e1' }}>
                              {formatBytes(opt.estimatedBytes, true)}
                            </span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 10, cursor: 'pointer', fontSize: 13 }}>
                    <input
                      type="checkbox"
                      checked={embedMetadata}
                      onChange={(e) => setEmbedMetadata(e.target.checked)}
                      style={{ width: 16, height: 16, accentColor: 'var(--accent)' }}
                    />
                    <span>{t(lang, 'embedMetadata')}</span>
                  </label>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );

  const renderDownloads = () => {
    const allSelected =
      filteredTasks.length > 0 && filteredTasks.every((t) => selectedTaskIds.has(t.id));

    const runControl = async (taskId: string | null, fn: () => Promise<boolean>) => {
      setActionError(null);
      if (taskId) {
        setBusyTaskIds((prev) => new Set(prev).add(taskId));
      }
      try {
        const ok = await fn();
        if (!ok) {
          setActionError(
            lang === 'ar'
              ? 'تعذّر تنفيذ الإجراء على هذا التنزيل. حاول مرة أخرى.'
              : 'Could not perform action on this download. Please try again.'
          );
        }
      } catch {
        setActionError(
          lang === 'ar'
            ? 'تعذّر الاتصال بخدمة التحميل الخلفية.'
            : 'Could not reach the background download service.'
        );
      } finally {
        if (taskId) {
          setBusyTaskIds((prev) => {
            const next = new Set(prev);
            next.delete(taskId);
            return next;
          });
        }
      }
    };

    const handleCancelAll = () => {
      if (!window.confirm(lang === 'ar' ? 'إلغاء جميع التحميلات النشطة وفي الانتظار؟' : 'Cancel all active and queued downloads?')) {
        return;
      }
      const deletePartial = window.confirm(
        lang === 'ar'
          ? 'هل تريد حذف الملفات الجزئية (المؤقتة) أيضاً؟\nاضغط OK لحذفها، أو Cancel للاحتفاظ بها للاستئناف لاحقاً.'
          : 'Also delete partial temporary files?\nClick OK to delete them, or Cancel to keep them.'
      );
      void runControl(null, () => window.mzApi.cancelAll(deletePartial));
    };

    const selectedArr = Array.from(selectedTaskIds);

    return (
      <div>
        {actionError && (
          <div className="error-card" style={{ marginBottom: 12, padding: '10px 14px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <div className="error-title" style={{ fontSize: 13 }}>
              <AlertCircle size={16} />
              <span>{actionError}</span>
            </div>
            <button className="btn btn-secondary btn-sm" onClick={() => setActionError(null)}>
              {t(lang, 'dismiss')}
            </button>
          </div>
        )}
        <div className="page-header">
          <div>
            <h1 className="page-title">{t(lang, 'navDownloads')}</h1>
            <p className="page-subtitle">
              {tasks.length} {t(lang, 'itemsCount')} • {formatSpeed(totalSpeed)}
            </p>
          </div>

          {/* Bulk Controls Bar */}
          {tasks.length > 0 && (
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button className="btn btn-secondary btn-sm" onClick={() => void runControl(null, () => window.mzApi.pauseAll())}>
                <Pause size={14} /> {lang === 'ar' ? 'إيقاف الكل مؤقتاً' : 'Pause All'}
              </button>
              <button className="btn btn-primary btn-sm" onClick={() => void runControl(null, () => window.mzApi.resumeAll())}>
                <Play size={14} /> {lang === 'ar' ? 'استئناف الكل' : 'Resume All'}
              </button>
              <button className="btn btn-danger btn-sm" onClick={handleCancelAll}>
                <X size={14} /> {lang === 'ar' ? 'إلغاء الكل' : 'Cancel All'}
              </button>
            </div>
          )}
        </div>

        <div className="filter-bar" style={{ alignItems: 'center' }}>
          {filteredTasks.length > 0 && (
            <label
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                fontSize: 12.5,
                cursor: 'pointer',
                marginInlineEnd: 8,
              }}
            >
              <input
                type="checkbox"
                checked={allSelected}
                onChange={(e) => {
                  if (e.target.checked) {
                    setSelectedTaskIds(new Set(filteredTasks.map((x) => x.id)));
                  } else {
                    setSelectedTaskIds(new Set());
                  }
                }}
                style={{ width: 15, height: 15, accentColor: 'var(--accent)' }}
              />
              <span>{t(lang, 'selectAll')}</span>
            </label>
          )}
          {(['all', 'active', 'queued', 'completed', 'failed'] as DownloadFilter[]).map((f) => {
            const labelMap: Record<DownloadFilter, string> = {
              all: t(lang, 'filterAll'),
              active: t(lang, 'filterActive'),
              queued: t(lang, 'filterQueued'),
              completed: t(lang, 'filterCompleted'),
              failed: t(lang, 'filterFailed'),
            };
            return (
              <button
                key={f}
                className={`filter-pill ${dlFilter === f ? 'active' : ''}`}
                onClick={() => setDlFilter(f)}
              >
                {labelMap[f]}
              </button>
            );
          })}
        </div>

        {/* Multi-Selection Action Bar */}
        {selectedArr.length > 0 && (
          <div
            className="card"
            style={{
              padding: '10px 14px',
              marginBottom: 14,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
              borderColor: 'rgba(59,130,246,0.45)',
            }}
          >
            <span style={{ fontSize: 13, fontWeight: 600 }}>
              {lang === 'ar' ? `تم تحديد ${selectedArr.length} عناصر` : `${selectedArr.length} selected`}
            </span>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button
                className="btn btn-secondary btn-sm"
                onClick={() => void runControl(null, () => window.mzApi.bulkAction(selectedArr, 'pause'))}
              >
                <Pause size={13} /> {t(lang, 'btnPause')}
              </button>
              <button
                className="btn btn-primary btn-sm"
                onClick={() => void runControl(null, () => window.mzApi.bulkAction(selectedArr, 'resume'))}
              >
                <Play size={13} /> {t(lang, 'btnResume')}
              </button>
              <button
                className="btn btn-danger btn-sm"
                onClick={() => void runControl(null, () => window.mzApi.bulkAction(selectedArr, 'cancel', true))}
              >
                <X size={13} /> {t(lang, 'btnCancel')}
              </button>
              <button
                className="btn btn-danger btn-sm"
                onClick={() => {
                  if (!window.confirm(lang === 'ar' ? `حذف ${selectedArr.length} عناصر محددة (وإيقاف أي تحميلات نشطة بينها)؟` : `Delete ${selectedArr.length} selected items (stopping any active ones)?`)) {
                    return;
                  }
                  void runControl(null, () => window.mzApi.bulkAction(selectedArr, 'delete', false));
                  setSelectedTaskIds(new Set());
                }}
              >
                <Trash2 size={13} /> {t(lang, 'btnRemove')}
              </button>
            </div>
          </div>
        )}

        {filteredTasks.length === 0 ? (
          <div className="card empty-state">
            <Download size={42} />
            <div style={{ fontSize: 16, fontWeight: 600, color: 'var(--text-primary)' }}>
              {t(lang, 'noDownloads')}
            </div>
            <div style={{ fontSize: 13 }}>{t(lang, 'noDownloadsHint')}</div>
          </div>
        ) : (
          <div className="download-list">
            {filteredTasks.map((task) => {
              const checked = selectedTaskIds.has(task.id);
              return (
                <div
                  key={task.id}
                  className="download-card"
                  onDoubleClick={() => window.mzApi.openDownloadWindow(task.id)}
                  style={{ cursor: 'pointer' }}
                  title={
                    lang === 'ar'
                      ? 'انقر مرتين لفتح نافذة التحميل المنفصلة'
                      : 'Double-click to open progress window'
                  }
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onClick={(e) => e.stopPropagation()}
                    onChange={() => {
                      const next = new Set(selectedTaskIds);
                      if (checked) next.delete(task.id);
                      else next.add(task.id);
                      setSelectedTaskIds(next);
                    }}
                    style={{ width: 16, height: 16, accentColor: 'var(--accent)', flexShrink: 0 }}
                  />
                  {task.thumbnail ? (
                    <img className="dl-thumb" src={task.thumbnail} alt="" />
                  ) : (
                    <div className="dl-thumb">{getCategoryIcon(task.category)}</div>
                  )}

                  <div className="dl-body">
                    <div className="dl-top">
                      <div className="dl-title" title={task.title}>
                        {task.title}
                      </div>
                      <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexShrink: 0 }}>
                        {task.videoQualityLabel && <span className="badge">{task.videoQualityLabel}</span>}
                        {task.mode === 'audio' && (
                          <span className="badge">
                            {(task.audioFormat || 'mp3').toUpperCase()} {task.audioBitrate}k
                          </span>
                        )}
                        {getStatusBadge(task)}
                      </div>
                    </div>

                    <SmoothProgressBlock task={task} lang={lang} />

                    {task.status === 'failed' && task.error && (
                      <div style={{ fontSize: 12.5, color: '#fca5a5', marginTop: 2 }}>
                        {lang === 'ar' ? task.error.messageAr : task.error.messageEn}{' '}
                        <span style={{ color: 'var(--text-secondary)' }}>
                          ({lang === 'ar' ? task.error.suggestionAr : task.error.suggestionEn})
                        </span>
                      </div>
                    )}
                  </div>

                  <div className="dl-actions" onClick={(e) => e.stopPropagation()}>
                    {task.status === 'queued' && (
                      <>
                        <button
                          className="btn-icon"
                          title={lang === 'ar' ? 'نقل لأعلى في الطابور' : 'Move Up'}
                          onClick={() => window.mzApi.moveTask(task.id, 'up')}
                        >
                          <ArrowUp size={14} />
                        </button>
                        <button
                          className="btn-icon"
                          title={lang === 'ar' ? 'نقل لأسفل في الطابور' : 'Move Down'}
                          onClick={() => window.mzApi.moveTask(task.id, 'down')}
                        >
                          <ArrowDown size={14} />
                        </button>
                      </>
                    )}
                    {(task.status === 'downloading' || task.status === 'queued' || task.status === 'merging') && (
                      <button
                        className="btn-icon"
                        disabled={busyTaskIds.has(task.id)}
                        title={t(lang, 'btnPause')}
                        onClick={() => void runControl(task.id, () => window.mzApi.pauseTask(task.id))}
                      >
                        <Pause size={16} />
                      </button>
                    )}
                    {task.status === 'paused' && (
                      <button
                        className="btn-icon"
                        disabled={busyTaskIds.has(task.id)}
                        title={t(lang, 'btnResume')}
                        onClick={() => void runControl(task.id, () => window.mzApi.resumeTask(task.id))}
                      >
                        <Play size={16} />
                      </button>
                    )}
                    {(task.status === 'failed' || task.status === 'cancelled') && (
                      <button
                        className="btn-icon"
                        disabled={busyTaskIds.has(task.id)}
                        title={t(lang, 'btnRetry')}
                        onClick={() => void runControl(task.id, () => window.mzApi.retryTask(task.id))}
                      >
                        <RefreshCw size={16} />
                      </button>
                    )}
                    {(task.status === 'downloading' ||
                      task.status === 'queued' ||
                      task.status === 'paused' ||
                      task.status === 'merging') && (
                      <button
                        className="btn-icon"
                        disabled={busyTaskIds.has(task.id)}
                        title={t(lang, 'btnCancel')}
                        onClick={() => void runControl(task.id, () => window.mzApi.cancelTask(task.id, true))}
                      >
                        <X size={16} />
                      </button>
                    )}
                    {(task.status === 'completed' || task.status === 'failed') && task.outputPath && (
                      <>
                        <button
                          className="btn btn-secondary btn-sm"
                          onClick={() => window.mzApi.openFile(task.outputPath!)}
                        >
                          {t(lang, 'btnOpenFile')}
                        </button>
                        <button
                          className="btn-icon"
                          title={t(lang, 'btnOpenFolder')}
                          onClick={() => window.mzApi.openFolder(task.outputPath!)}
                        >
                          <FolderOpen size={16} />
                        </button>
                      </>
                    )}
                    <button
                      className="btn-icon"
                      disabled={busyTaskIds.has(task.id)}
                      title={t(lang, 'btnRemove')}
                      onClick={() => {
                        if (task.status === 'completed' && task.outputPath) {
                          const delDisk = window.confirm(
                            lang === 'ar'
                              ? 'هل تريد أيضاً حذف الملف المحمّل من القرص؟\nاضغط OK لحذف الملف من القرص، أو Cancel لإزالة العنصر من القائمة فقط.'
                              : 'Also delete the downloaded file from disk?\nClick OK to delete the file, or Cancel to remove from list only.'
                          );
                          void runControl(task.id, () => window.mzApi.removeTask(task.id, delDisk));
                        } else if (
                          task.status === 'downloading' ||
                          task.status === 'merging' ||
                          task.status === 'queued'
                        ) {
                          const ok = window.confirm(
                            lang === 'ar'
                              ? 'هل تريد إيقاف هذا التحميل النشط وحذفه مع الملفات المؤقتة؟'
                              : 'Stop this active download and delete it along with its partial files?'
                          );
                          if (!ok) return;
                          void runControl(task.id, () => window.mzApi.removeTask(task.id, false));
                        } else {
                          void runControl(task.id, () => window.mzApi.removeTask(task.id, false));
                        }
                      }}
                    >
                      <Trash2 size={15} />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  };

  const renderHistory = () => (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">{t(lang, 'navHistory')}</h1>
          <p className="page-subtitle">
            {history.length} {t(lang, 'itemsCount')}
          </p>
        </div>
        {history.length > 0 && (
          <button
            className="btn btn-danger btn-sm"
            onClick={() => {
              if (window.confirm(t(lang, 'clearHistoryConfirm'))) {
                window.mzApi.clearHistory();
              }
            }}
          >
            <Trash2 size={15} />
            {t(lang, 'clearHistory')}
          </button>
        )}
      </div>

      <div style={{ position: 'relative', marginBottom: 18 }}>
        <input
          className="input"
          style={{ width: '100%' }}
          placeholder={t(lang, 'searchHistory')}
          value={historySearch}
          onChange={(e) => setHistorySearch(e.target.value)}
        />
      </div>

      {filteredHistory.length === 0 ? (
        <div className="card empty-state">
          <HistoryIcon size={40} />
          <div>{t(lang, 'noHistory')}</div>
        </div>
      ) : (
        <div className="download-list">
          {filteredHistory.map((item) => (
            <div key={`${item.id}-${item.completedAt}`} className="download-card">
              {item.thumbnail ? (
                <img className="dl-thumb" src={item.thumbnail} alt="" />
              ) : (
                <div className="dl-thumb">{getCategoryIcon(item.category)}</div>
              )}
              <div className="dl-body">
                <div className="dl-title">{item.title}</div>
                <div className="dl-stats">
                  <span>{formatBytes(item.totalBytes)}</span>
                  {item.qualityLabel && <span className="badge">{item.qualityLabel}</span>}
                  <span>{item.category}</span>
                  <span>{new Date(item.completedAt).toLocaleString()}</span>
                </div>
              </div>
              <div className="dl-actions">
                <button
                  className="btn btn-secondary btn-sm"
                  onClick={() => window.mzApi.openFile(item.outputPath)}
                >
                  {t(lang, 'btnOpenFile')}
                </button>
                <button
                  className="btn-icon"
                  title={t(lang, 'btnOpenFolder')}
                  onClick={() => window.mzApi.openFolder(item.outputPath)}
                >
                  <FolderOpen size={16} />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );

  const renderExtension = () => (
    <div style={{ maxWidth: 820 }}>
      <div className="page-header">
        <div>
          <h1 className="page-title">{t(lang, 'extensionTitle')}</h1>
          <p className="page-subtitle">{t(lang, 'extensionSubtitle')}</p>
        </div>
        <span className="badge success" style={{ padding: '6px 12px', fontSize: 12.5 }}>
          <CheckCircle2 size={14} style={{ verticalAlign: 'middle', marginInlineEnd: 6 }} />
          {t(lang, 'extensionStatusConnected')} (127.0.0.1:{runtimeInfo?.apiPort})
        </span>
      </div>

      <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        <div>
          <div style={{ fontWeight: 600, marginBottom: 8 }}>{t(lang, 'extensionFolderLabel')}</div>
          <div className="code-box">{runtimeInfo?.extensionDir || '...'}</div>
          <div style={{ display: 'flex', gap: 10, marginTop: 10 }}>
            <button
              className="btn btn-primary btn-sm"
              onClick={() => runtimeInfo && window.mzApi.openFolder(runtimeInfo.extensionDir)}
            >
              <FolderOpen size={15} />
              {t(lang, 'openExtensionFolder')}
            </button>
            <button className="btn btn-secondary btn-sm" onClick={handleCopyExtPath}>
              {copiedPath ? <Check size={15} /> : <Copy size={15} />}
              {copiedPath ? t(lang, 'copied') : t(lang, 'copyPath')}
            </button>
          </div>
        </div>

        <div style={{ borderTop: '1px solid var(--border)', paddingTop: 14 }}>
          <div style={{ fontWeight: 700, marginBottom: 10, color: '#93c5fd' }}>
            {t(lang, 'extensionStepsTitle')}
          </div>
          <ol style={{ paddingInlineStart: 20, display: 'flex', flexDirection: 'column', gap: 8, color: 'var(--text-secondary)' }}>
            <li>{t(lang, 'extensionStep1')}</li>
            <li>{t(lang, 'extensionStep2')}</li>
            <li>{t(lang, 'extensionStep3')}</li>
            <li>{t(lang, 'extensionStep4')}</li>
          </ol>
        </div>

        {settings && (
          <div className="form-row" style={{ borderTop: '1px solid var(--border)', paddingTop: 14 }}>
            <span className="form-label">{t(lang, 'interceptBrowserLabel')}</span>
            <label className="switch">
              <input
                type="checkbox"
                checked={settings.interceptBrowserDownloads}
                onChange={(e) => handleUpdateSettings({ interceptBrowserDownloads: e.target.checked })}
              />
              <span className="slider" />
            </label>
          </div>
        )}
      </div>
    </div>
  );

  const renderSettings = () => {
    if (!settings) return null;
    const categories: { key: DownloadCategory; label: string }[] = [
      { key: 'Videos', label: t(lang, 'catVideos') },
      { key: 'Music', label: t(lang, 'catMusic') },
      { key: 'Documents', label: t(lang, 'catDocuments') },
      { key: 'Programs', label: t(lang, 'catPrograms') },
      { key: 'Compressed', label: t(lang, 'catCompressed') },
      { key: 'Other', label: t(lang, 'catOther') },
    ];

    return (
      <div>
        <div className="page-header">
          <div>
            <h1 className="page-title">{t(lang, 'navSettings')}</h1>
          </div>
          {savedToast && (
            <span className="badge success" style={{ padding: '6px 12px' }}>
              {t(lang, 'settingsSaved')}
            </span>
          )}
        </div>

        <div className="settings-grid">
          <div className="card">
            <div className="settings-section-title">{t(lang, 'settingsGeneral')}</div>
            <div className="form-row">
              <span className="form-label">{t(lang, 'languageLabel')}</span>
              <select
                className="select"
                value={settings.language}
                onChange={(e) => handleUpdateSettings({ language: e.target.value as 'ar' | 'en' })}
              >
                <option value="ar">العربية (RTL)</option>
                <option value="en">English (LTR)</option>
              </select>
            </div>
          </div>

          <div className="card">
            <div className="settings-section-title">{t(lang, 'settingsFolders')}</div>
            <div className="form-row">
              <span className="form-label">{t(lang, 'defaultFolderLabel')}</span>
              <div className="folder-picker">
                <input className="input" readOnly value={settings.defaultDownloadDir} />
                <button
                  className="btn btn-secondary btn-sm"
                  onClick={async () => {
                    const dirPath = await window.mzApi.selectFolder(settings.defaultDownloadDir);
                    if (dirPath) handleUpdateSettings({ defaultDownloadDir: dirPath });
                  }}
                >
                  {t(lang, 'chooseFolder')}
                </button>
              </div>
            </div>
            <div className="form-row">
              <span className="form-label">{t(lang, 'autoSortLabel')}</span>
              <label className="switch">
                <input
                  type="checkbox"
                  checked={settings.autoSortCategories}
                  onChange={(e) => handleUpdateSettings({ autoSortCategories: e.target.checked })}
                />
                <span className="slider" />
              </label>
            </div>
            {settings.autoSortCategories &&
              categories.map((cat) => (
                <div key={cat.key} className="form-row">
                  <span className="form-label">{cat.label}</span>
                  <div className="folder-picker">
                    <input className="input" readOnly value={settings.categoryFolders[cat.key]} />
                    <button
                      className="btn btn-secondary btn-sm"
                      onClick={async () => {
                        const dirPath = await window.mzApi.selectFolder(settings.categoryFolders[cat.key]);
                        if (dirPath) {
                          handleUpdateSettings({
                            categoryFolders: { ...settings.categoryFolders, [cat.key]: dirPath },
                          });
                        }
                      }}
                    >
                      {t(lang, 'chooseFolder')}
                    </button>
                  </div>
                </div>
              ))}
          </div>

          <div className="card">
            <div className="settings-section-title">{t(lang, 'settingsDefaults')}</div>
            <div className="form-row">
              <span className="form-label">{t(lang, 'defaultVideoQualityLabel')}</span>
              <select
                className="select"
                value={settings.defaultVideoQuality}
                onChange={(e) =>
                  handleUpdateSettings({
                    defaultVideoQuality: e.target.value as AppSettings['defaultVideoQuality'],
                  })
                }
              >
                <option value="best">{t(lang, 'bestQuality')}</option>
                <option value="2160">4K (2160p)</option>
                <option value="1440">2K (1440p)</option>
                <option value="1080">1080p</option>
                <option value="720">720p</option>
                <option value="480">480p</option>
                <option value="360">360p</option>
              </select>
            </div>
            <div className="form-row">
              <span className="form-label">{t(lang, 'defaultAudioFormatLabel')}</span>
              <select
                className="select"
                value={settings.defaultAudioFormat}
                onChange={(e) =>
                  handleUpdateSettings({ defaultAudioFormat: e.target.value as AudioFormat })
                }
              >
                <option value="mp3">MP3</option>
                <option value="m4a">M4A</option>
              </select>
            </div>
            <div className="form-row">
              <span className="form-label">{t(lang, 'defaultAudioBitrateLabel')}</span>
              <select
                className="select"
                value={settings.defaultAudioBitrate}
                onChange={(e) =>
                  handleUpdateSettings({
                    defaultAudioBitrate: Number(e.target.value) as AudioBitrate,
                  })
                }
              >
                <option value={320}>320 kbps</option>
                <option value={256}>256 kbps</option>
                <option value={192}>192 kbps</option>
                <option value={128}>128 kbps</option>
              </select>
            </div>
          </div>

          <div className="card">
            <div className="settings-section-title">{t(lang, 'settingsPerformance')}</div>
            <div className="form-row">
              <span className="form-label">{t(lang, 'maxConcurrentLabel')}</span>
              <input
                type="number"
                className="number-input"
                min={1}
                max={10}
                value={settings.maxConcurrentDownloads}
                onChange={(e) =>
                  handleUpdateSettings({
                    maxConcurrentDownloads: Math.max(1, Math.min(10, Number(e.target.value) || 1)),
                  })
                }
              />
            </div>
            <div className="form-row">
              <span className="form-label">{t(lang, 'connectionsPerFileLabel')}</span>
              <input
                type="number"
                className="number-input"
                min={1}
                max={16}
                value={settings.connectionsPerFile}
                onChange={(e) =>
                  handleUpdateSettings({
                    connectionsPerFile: Math.max(1, Math.min(16, Number(e.target.value) || 1)),
                  })
                }
              />
            </div>
            <div className="form-row">
              <span className="form-label">{t(lang, 'speedLimitLabel')}</span>
              <input
                type="number"
                className="number-input"
                min={0}
                step={100}
                value={settings.speedLimitKBps}
                onChange={(e) =>
                  handleUpdateSettings({ speedLimitKBps: Math.max(0, Number(e.target.value) || 0) })
                }
              />
            </div>
            <div className="form-row" style={{ borderTop: '1px solid var(--border)', paddingTop: 12, marginTop: 4 }}>
              <div>
                <div className="form-label">{t(lang, 'hostProfilesLabel')}</div>
                <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 2 }}>
                  {hostProfiles.length === 0
                    ? t(lang, 'hostProfilesEmpty')
                    : hostProfiles
                        .slice(0, 4)
                        .map(
                          (p) =>
                            `${p.host}: ${p.maxStableConns} ${t(lang, 'connections')}${p.observedSpeedBps > 0 ? ` (${formatSpeed(p.observedSpeedBps)})` : ''}`
                        )
                        .join(' • ') + (hostProfiles.length > 4 ? ` (+${hostProfiles.length - 4})` : '')}
                </div>
              </div>
              <button
                className="btn btn-secondary btn-sm"
                onClick={async () => {
                  await window.mzApi.resetHostProfiles();
                  setHostProfiles([]);
                  setHostResetToast(true);
                  setTimeout(() => setHostResetToast(false), 2000);
                }}
              >
                <RefreshCw size={14} />
                {hostResetToast ? t(lang, 'hostProfilesResetDone') : t(lang, 'resetHostProfilesBtn')}
              </button>
            </div>
          </div>

          <div className="card">
            <div className="settings-section-title">{t(lang, 'settingsAutomation')}</div>
            <div className="form-row">
              <span className="form-label">
                {lang === 'ar'
                  ? 'فتح نافذة منفصلة تلقائياً لكل تحميل (مثل IDM)'
                  : 'Auto-open separate progress window per download (IDM-style)'}
              </span>
              <label className="switch">
                <input
                  type="checkbox"
                  checked={settings.autoOpenDownloadWindow !== false}
                  onChange={(e) => handleUpdateSettings({ autoOpenDownloadWindow: e.target.checked })}
                />
                <span className="slider" />
              </label>
            </div>
            <div className="form-row">
              <span className="form-label">{t(lang, 'notifyCompleteLabel')}</span>
              <label className="switch">
                <input
                  type="checkbox"
                  checked={settings.notifyOnComplete}
                  onChange={(e) => handleUpdateSettings({ notifyOnComplete: e.target.checked })}
                />
                <span className="slider" />
              </label>
            </div>
            <div className="form-row">
              <span className="form-label">{t(lang, 'startWithWindowsLabel')}</span>
              <label className="switch">
                <input
                  type="checkbox"
                  checked={settings.startWithWindows}
                  onChange={(e) => handleUpdateSettings({ startWithWindows: e.target.checked })}
                />
                <span className="slider" />
              </label>
            </div>
            <div className="form-row">
              <span className="form-label">{t(lang, 'startMinimizedLabel')}</span>
              <label className="switch">
                <input
                  type="checkbox"
                  checked={settings.startMinimizedToTray}
                  onChange={(e) => handleUpdateSettings({ startMinimizedToTray: e.target.checked })}
                />
                <span className="slider" />
              </label>
            </div>
            <div className="form-row">
              <span className="form-label">{t(lang, 'clipboardMonitorLabel')}</span>
              <label className="switch">
                <input
                  type="checkbox"
                  checked={settings.clipboardMonitoring}
                  onChange={(e) => handleUpdateSettings({ clipboardMonitoring: e.target.checked })}
                />
                <span className="slider" />
              </label>
            </div>
            <div className="form-row">
              <span className="form-label">{t(lang, 'interceptBrowserLabel')}</span>
              <label className="switch">
                <input
                  type="checkbox"
                  checked={settings.interceptBrowserDownloads}
                  onChange={(e) =>
                    handleUpdateSettings({ interceptBrowserDownloads: e.target.checked })
                  }
                />
                <span className="slider" />
              </label>
            </div>
            <div className="form-row">
              <span className="form-label">
                {lang === 'ar'
                  ? 'اكتشاف ملفات PDF تلقائياً وعرض نافذة التحميل (مثل IDM)'
                  : 'Auto-detect PDF files and prompt to download (IDM-style)'}
              </span>
              <label className="switch">
                <input
                  type="checkbox"
                  checked={settings.pdfAutoDetect !== false}
                  onChange={(e) => handleUpdateSettings({ pdfAutoDetect: e.target.checked })}
                />
                <span className="slider" />
              </label>
            </div>
            <div className="form-row">
              <span className="form-label">
                {lang === 'ar'
                  ? 'تخطي نافذة معلومات التحميل والبدء فوراً بالمجلد الافتراضي'
                  : 'Skip Download Info dialog and start immediately with category default'}
              </span>
              <label className="switch">
                <input
                  type="checkbox"
                  checked={Boolean(settings.skipDownloadInfoDialog)}
                  onChange={(e) =>
                    handleUpdateSettings({ skipDownloadInfoDialog: e.target.checked })
                  }
                />
                <span className="slider" />
              </label>
            </div>
            <div className="form-row">
              <span className="form-label">
                {lang === 'ar'
                  ? 'الحد الأدنى لحجم الملف للالتقاط التلقائي (KB، 0 = الكل)'
                  : 'Minimum file size to intercept (KB, 0 = all files)'}
              </span>
              <input
                type="number"
                className="number-input"
                min={0}
                step={50}
                value={settings.interceptMinSizeKB || 0}
                onChange={(e) =>
                  handleUpdateSettings({
                    interceptMinSizeKB: Math.max(0, Number(e.target.value) || 0),
                  })
                }
              />
            </div>
          </div>

          <div className="card">
            <div className="settings-section-title">{t(lang, 'settingsEngine')}</div>
            <div className="form-row">
              <div>
                <div className="form-label">{t(lang, 'ytdlpVersion')}</div>
                <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>{ytdlpVersion}</div>
              </div>
              <button
                className="btn btn-primary btn-sm"
                disabled={updatingYtdlp}
                onClick={handleUpdateYtdlp}
              >
                {updatingYtdlp ? <Loader2 size={15} className="spin" /> : <RefreshCw size={15} />}
                {updatingYtdlp ? t(lang, 'updatingYtdlp') : t(lang, 'updateYtdlpBtn')}
              </button>
            </div>
            {ytdlpUpdateMsg && (
              <div className="code-box" style={{ marginTop: 10 }}>
                {ytdlpUpdateMsg}
              </div>
            )}
          </div>
        </div>
      </div>
    );
  };

  const topNavItems: { id: NavTab; icon: React.ReactNode; label: string; badge?: number }[] = [
    { id: 'home', icon: <HomeIcon size={15} />, label: t(lang, 'navHome') },
    { id: 'discover', icon: <Compass size={15} />, label: lang === 'ar' ? 'استكشاف' : 'Discover' },
    { id: 'browser', icon: <Globe size={15} />, label: lang === 'ar' ? 'المتصفح' : 'Browser' },
    { id: 'downloads', icon: <Download size={15} />, label: t(lang, 'navDownloads'), badge: activeCount },
    { id: 'history', icon: <HistoryIcon size={15} />, label: t(lang, 'navHistory') },
    { id: 'extension', icon: <Puzzle size={15} />, label: lang === 'ar' ? 'الإضافة' : 'Extension' },
    { id: 'settings', icon: <SettingsIcon size={15} />, label: t(lang, 'navSettings') },
  ];

  return (
    <div
      className="app-shell"
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {/* Integrated Custom Frameless Title Bar + Top Navigation */}
      <header
        className="topbar"
        onDoubleClick={(e) => {
          if ((e.target as HTMLElement).closest('.topbar-no-drag, .topnav, .win-controls')) return;
          window.mzApi.winMaximizeToggle();
        }}
      >
        <div className="brand">
          <div className="brand-logo">MZ</div>
          <span className="brand-title">MZ Downloader</span>
        </div>

        <nav className="topnav">
          {topNavItems.map((item) => (
            <button
              key={item.id}
              ref={(el) => {
                navRefs.current[item.id] = el;
              }}
              className={`topnav-item ${nav === item.id ? 'active' : ''}`}
              title={item.label}
              onClick={() => setNav(item.id)}
            >
              {item.icon}
              <span className="topnav-label">{item.label}</span>
              {item.badge && item.badge > 0 ? <span className="badge tabular">{item.badge}</span> : null}
            </button>
          ))}
          <div
            className="topnav-indicator"
            style={{ left: indicatorStyle.left, width: indicatorStyle.width }}
          />
        </nav>

        <div className="topbar-right">
          <div className="speed-chip tabular" title={t(lang, 'speed')}>
            <Download size={12} color="#3b82f6" />
            <span>{formatSpeed(totalSpeed)}</span>
          </div>

          <button
            className="lang-pill"
            onClick={() => handleUpdateSettings({ language: lang === 'ar' ? 'en' : 'ar' })}
            title="Switch Language / تغيير اللغة"
          >
            {lang === 'ar' ? 'EN' : 'AR'}
          </button>

          <div className="win-controls">
            <button
              className="win-btn"
              title={lang === 'ar' ? 'تصغير' : 'Minimize'}
              onClick={() => window.mzApi.winMinimize()}
            >
              <Minus size={15} />
            </button>
            <button
              className="win-btn"
              title={isMaximized ? (lang === 'ar' ? 'استعادة' : 'Restore') : (lang === 'ar' ? 'تكبير' : 'Maximize')}
              onClick={() => window.mzApi.winMaximizeToggle()}
            >
              {isMaximized ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
            </button>
            <button
              className="win-btn close"
              title={lang === 'ar' ? 'إغلاق إلى شريط المهام' : 'Close to Tray'}
              onClick={() => window.mzApi.closeCurrentWindow()}
            >
              <X size={16} />
            </button>
          </div>
        </div>
      </header>

      <main
        className="main-area"
        style={
          nav === 'browser'
            ? { padding: '8px 12px 10px', overflow: 'hidden', display: 'flex', flexDirection: 'column' }
            : undefined
        }
      >
        {nav !== 'browser' && (
          <div key={nav} className="page-enter">
            {nav === 'home' && renderHome()}
            {nav === 'discover' && (
              <Suspense fallback={<div style={{ padding: 24, color: 'var(--text-muted)' }}>{lang === 'ar' ? 'جاري التحميل...' : 'Loading...'}</div>}>
                <DiscoverView
                  lang={lang}
                  onPickDownload={(u) => setPickerUrl(u)}
                  onOpenInBrowser={(u) => {
                    setBrowserInitialUrl(u);
                    setNav('browser');
                  }}
                />
              </Suspense>
            )}
            {nav === 'downloads' && renderDownloads()}
            {nav === 'history' && renderHistory()}
            {nav === 'extension' && renderExtension()}
            {nav === 'settings' && renderSettings()}
          </div>
        )}
        {nav === 'browser' && settings && (
          <div
            style={{
              display: 'flex',
              flex: 1,
              minHeight: 0,
              flexDirection: 'column',
            }}
          >
            <Suspense fallback={<div style={{ padding: 24, color: 'var(--text-muted)' }}>{lang === 'ar' ? 'جاري تحميل المتصفح...' : 'Loading browser...'}</div>}>
              <BrowserView
                lang={lang}
                settings={settings}
                initialUrl={browserInitialUrl}
                onConsumeInitialUrl={() => setBrowserInitialUrl(null)}
                onUpdateSettings={handleUpdateSettings}
                onPickDownload={(u) => setPickerUrl(u)}
              />
            </Suspense>
          </div>
        )}
      </main>

      {pickerUrl && (
        <Suspense fallback={null}>
          <QualityPickerModal
            url={pickerUrl}
            lang={lang}
            onClose={() => setPickerUrl(null)}
            onStarted={() => setNav('downloads')}
          />
        </Suspense>
      )}

      {isDragging && (
        <div className="drag-overlay">
          <div className="drag-box">
            <Download size={44} color="#3b82f6" />
            <div style={{ fontSize: 18, fontWeight: 700, marginTop: 12 }}>{t(lang, 'dropHint')}</div>
          </div>
        </div>
      )}

      {settings && !settings.firstRunCompleted && (
        <div className="modal-backdrop">
          <div className="modal-card">
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <div className="brand-logo">MZ</div>
              <div>
                <h2 style={{ fontSize: 19 }}>{t(lang, 'welcomeTitle')}</h2>
                <p style={{ fontSize: 13, color: 'var(--text-secondary)' }}>{t(lang, 'welcomeDesc')}</p>
              </div>
            </div>
            <div className="code-box">{runtimeInfo?.extensionDir}</div>
            <ol style={{ paddingInlineStart: 20, display: 'flex', flexDirection: 'column', gap: 6, fontSize: 13, color: 'var(--text-secondary)' }}>
              <li>{t(lang, 'extensionStep1')}</li>
              <li>{t(lang, 'extensionStep2')}</li>
              <li>{t(lang, 'extensionStep3')}</li>
              <li>{t(lang, 'extensionStep4')}</li>
            </ol>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10, marginTop: 6 }}>
              <button
                className="btn btn-secondary"
                onClick={() => handleUpdateSettings({ firstRunCompleted: true })}
              >
                {t(lang, 'skipForNow')}
              </button>
              <button
                className="btn btn-primary"
                onClick={() => {
                  if (runtimeInfo) window.mzApi.openFolder(runtimeInfo.extensionDir);
                  handleUpdateSettings({ firstRunCompleted: true });
                }}
              >
                {t(lang, 'finishSetup')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
