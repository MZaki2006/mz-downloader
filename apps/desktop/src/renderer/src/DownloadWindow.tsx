import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  ExternalLink,
  FileAudio,
  FileVideo,
  FolderOpen,
  HardDrive,
  Minus,
  Pause,
  Play,
  RefreshCw,
  X,
} from 'lucide-react';
import {
  AppSettings,
  DownloadTask,
  formatBytes,
  formatDuration,
  formatSpeed,
  t,
} from '@mz/shared';
import { useSmoothProgress } from './useSmoothProgress';

interface Props {
  taskId: string;
}

export default function DownloadWindow({ taskId }: Props) {
  const [task, setTask] = useState<DownloadTask | null>(null);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const lang = settings?.language || 'ar';
  const isAr = lang === 'ar';

  const runAction = async (name: string, fn: () => Promise<boolean>) => {
    setBusyAction(name);
    setActionError(null);
    try {
      const ok = await fn();
      if (!ok) {
        setActionError(isAr ? 'تعذّر تنفيذ الإجراء على هذا التنزيل.' : 'Could not perform action on this download.');
      }
    } catch {
      setActionError(isAr ? 'تعذّر الاتصال بخدمة التحميل.' : 'Could not reach the download service.');
    } finally {
      setBusyAction(null);
    }
  };

  useEffect(() => {
    document.documentElement.lang = lang;
    document.documentElement.dir = isAr ? 'rtl' : 'ltr';
  }, [lang, isAr]);

  useEffect(() => {
    (async () => {
      const [tk, s] = await Promise.all([
        window.mzApi.getTask(taskId),
        window.mzApi.getSettings(),
      ]);
      setTask(tk);
      setSettings(s);
    })();

    const offTask = window.mzApi.onTaskUpdated((updated) => {
      if (updated.id === taskId) setTask({ ...updated });
    });
    const offRemoved = window.mzApi.onTaskRemoved((removedId) => {
      if (removedId === taskId) window.mzApi.closeCurrentWindow();
    });
    const offSet = window.mzApi.onSettingsUpdated((s) => setSettings(s));
    return () => {
      offTask();
      offRemoved();
      offSet();
    };
  }, [taskId]);

  const smooth = useSmoothProgress(task);

  useEffect(() => {
    if (!task) return;
    if (task.status === 'downloading') {
      document.title = `${smooth.progress.toFixed(1)}% — ${task.title} — MZ Downloader`;
    } else if (task.status === 'completed') {
      document.title = `100% — ${task.title} — MZ Downloader`;
    } else {
      document.title = `${task.title} — MZ Downloader`;
    }
  }, [task?.title, task?.status, smooth.progress]);

  if (!task) {
    return (
      <div className="app-shell">
        <div className="topbar" style={{ height: 40 }}>
          <div className="brand">
            <div className="brand-logo" style={{ width: 22, height: 22, fontSize: 10 }}>MZ</div>
            <span className="brand-title" style={{ fontSize: 12.5 }}>MZ Downloader</span>
          </div>
          <div className="win-controls">
            <button className="win-btn close" onClick={() => window.mzApi.closeCurrentWindow()}>
              <X size={14} />
            </button>
          </div>
        </div>
        <div style={{ padding: 24, color: 'var(--text-secondary)' }}>
          {isAr ? 'جاري تحميل تفاصيل التنزيل...' : 'Loading download details...'}
        </div>
      </div>
    );
  }

  const isReconnecting = task.status === 'downloading' && task.stage === 'reconnecting';
  const isIndeterminate = task.status === 'downloading' && !isReconnecting && (!smooth.totalBytes || smooth.totalBytes <= 0);
  const pct = Math.max(0, Math.min(100, smooth.progress || 0));
  const qualityBadge =
    task.mode === 'audio'
      ? `${(task.audioFormat || 'mp3').toUpperCase()} ${task.audioBitrate || 320} kbps`
      : task.videoQualityLabel || (task.mode === 'direct' ? task.category : 'Best Quality');

  const getStageLabel = (): string => {
    if (task.status === 'downloading') {
      if (task.stage === 'reconnecting') return t(lang, 'statusReconnecting');
      if (task.stage === 'video') return isAr ? 'جاري تحميل الفيديو' : 'Downloading Video';
      if (task.stage === 'audio') return isAr ? 'جاري تحميل الصوت' : 'Downloading Audio';
      return t(lang, 'statusDownloading');
    }
    if (task.status === 'merging') {
      if (task.stage === 'converting') return isAr ? 'جاري التحويل' : 'Converting';
      return isAr ? 'جاري الدمج' : 'Merging';
    }
    const statusText: Record<DownloadTask['status'], string> = {
      queued: t(lang, 'statusQueued'),
      analyzing: t(lang, 'statusAnalyzing'),
      downloading: t(lang, 'statusDownloading'),
      merging: t(lang, 'statusMerging'),
      paused: t(lang, 'statusPaused'),
      completed: t(lang, 'statusCompleted'),
      failed: t(lang, 'statusFailed'),
      cancelled: t(lang, 'statusCancelled'),
    };
    return statusText[task.status];
  };

  const progressCls =
    task.status === 'completed'
      ? 'completed'
      : task.status === 'paused' || isReconnecting
        ? 'paused'
        : task.status === 'failed'
          ? 'failed'
          : isIndeterminate
            ? 'indeterminate'
            : '';

  return (
    <div className="app-shell">
      {/* Custom Frameless Integrated Title Bar */}
      <div className="topbar" style={{ height: 42 }}>
        <div className="brand" style={{ minWidth: 0, overflow: 'hidden' }}>
          <div className="brand-logo" style={{ width: 22, height: 22, fontSize: 10 }}>MZ</div>
          <span
            className="brand-title"
            style={{
              fontSize: 12.5,
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
            }}
          >
            {task.status === 'downloading'
              ? `${pct.toFixed(1)}% — ${task.title}`
              : task.status === 'completed'
                ? `100% — ${task.title}`
                : task.title}
          </span>
        </div>
        <div className="win-controls topbar-no-drag">
          <button
            className="win-btn"
            title={isAr ? 'تصغير' : 'Minimize'}
            onClick={() => window.mzApi.winMinimize()}
          >
            <Minus size={14} />
          </button>
          <button
            className="win-btn close"
            title={isAr ? 'إخفاء النافذة (يستمر التحميل)' : 'Close window (download continues)'}
            onClick={() => window.mzApi.closeCurrentWindow()}
          >
            <X size={15} />
          </button>
        </div>
      </div>

      {/* Scrollable Body (Never Crops Buttons at Any DPI) */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: 'auto',
          padding: '16px 20px 12px',
          display: 'flex',
          flexDirection: 'column',
          gap: 13,
        }}
      >
        <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
          {task.thumbnail ? (
            <img
              src={task.thumbnail}
              alt=""
              style={{
                width: 86,
                height: 54,
                borderRadius: 8,
                objectFit: 'cover',
                border: '1px solid var(--border)',
                flexShrink: 0,
              }}
            />
          ) : (
            <div
              style={{
                width: 60,
                height: 54,
                borderRadius: 8,
                background: 'var(--bg-elevated)',
                border: '1px solid var(--border)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: 'var(--accent)',
                flexShrink: 0,
              }}
            >
              {task.mode === 'audio' ? (
                <FileAudio size={22} />
              ) : task.mode === 'video' ? (
                <FileVideo size={22} />
              ) : (
                <HardDrive size={22} />
              )}
            </div>
          )}
          <div style={{ flex: 1, minWidth: 0 }}>
            <div
              style={{
                fontWeight: 700,
                fontSize: 14.5,
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              }}
              title={task.title}
            >
              {task.title}
            </div>
            <div style={{ display: 'flex', gap: 7, marginTop: 6, flexWrap: 'wrap', alignItems: 'center' }}>
              <span className="badge">{qualityBadge}</span>
              <span
                className={`badge ${
                  task.status === 'completed'
                    ? 'success'
                    : task.status === 'failed' || task.status === 'cancelled'
                      ? 'danger'
                      : task.status === 'paused' || task.status === 'merging' || isReconnecting
                        ? 'warning'
                        : ''
                }`}
              >
                {getStageLabel()}
              </span>
            </div>
          </div>
        </div>

        {/* URL & Save Path */}
        <div
          style={{
            background: 'var(--bg-secondary)',
            border: '1px solid var(--border)',
            borderRadius: 9,
            padding: '8px 12px',
            fontSize: 11.5,
            color: 'var(--text-secondary)',
            display: 'flex',
            flexDirection: 'column',
            gap: 3,
          }}
        >
          <div
            dir="ltr"
            style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', textAlign: 'left' }}
            title={task.url}
          >
            <strong style={{ color: 'var(--text-primary)' }}>URL:</strong> {task.url}
          </div>
          <div
            dir="ltr"
            style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', textAlign: 'left' }}
            title={task.outputPath || task.destinationDir}
          >
            <strong style={{ color: 'var(--text-primary)' }}>Save:</strong> {task.outputPath || task.destinationDir}
          </div>
        </div>

        {/* Progress Bar */}
        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 6, alignItems: 'baseline' }}>
            <span
              className="tabular"
              style={{
                fontSize: 20,
                fontWeight: 700,
                color: task.status === 'completed' ? 'var(--success)' : 'var(--text-primary)',
              }}
            >
              {isIndeterminate ? (isAr ? 'جاري التحميل...' : 'Downloading...') : `${pct.toFixed(1)}%`}
            </span>
            <span className="tabular" style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-secondary)' }}>
              {isIndeterminate
                ? formatBytes(smooth.downloadedBytes)
                : `${formatBytes(smooth.downloadedBytes)} / ${smooth.totalIsApproximate ? '~' : ''}${formatBytes(smooth.totalBytes)}`}
            </span>
          </div>
          <div className="progress-track" style={{ height: 10 }}>
            <div className={`progress-fill ${progressCls}`} style={{ width: `${pct}%` }} />
          </div>
        </div>

        {/* 6 Stat Tiles */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 8 }}>
          <div className="stat-card" style={{ padding: '8px 10px' }}>
            <div className="stat-label">{isAr ? 'السرعة الحالية' : 'Current Speed'}</div>
            <div className="tabular" style={{ fontSize: 13.5, fontWeight: 700, color: '#93c5fd', textAlign: isAr ? 'right' : 'left' }}>
              {formatSpeed(smooth.speedBytesPerSec)}
            </div>
          </div>
          <div className="stat-card" style={{ padding: '8px 10px' }}>
            <div className="stat-label">{isAr ? 'متوسط السرعة' : 'Avg Speed'}</div>
            <div className="tabular" style={{ fontSize: 13.5, fontWeight: 700, textAlign: isAr ? 'right' : 'left' }}>
              {formatSpeed(task.averageSpeedBytesPerSec)}
            </div>
          </div>
          <div className="stat-card" style={{ padding: '8px 10px' }}>
            <div className="stat-label">{isAr ? 'الاتصالات' : 'Connections'}</div>
            <div style={{ fontSize: 13.5, fontWeight: 700 }}>
              {task.connections ?? 0} {t(lang, 'connections')}
            </div>
          </div>
          <div className="stat-card" style={{ padding: '8px 10px' }}>
            <div className="stat-label">{isAr ? 'الوقت المنقضي' : 'Elapsed'}</div>
            <div className="tabular" style={{ fontSize: 13.5, fontWeight: 700, textAlign: isAr ? 'right' : 'left' }}>
              {formatDuration(task.elapsedSeconds || 0)}
            </div>
          </div>
          <div className="stat-card" style={{ padding: '8px 10px' }}>
            <div className="stat-label">{isAr ? 'الوقت المتبقي' : 'Remaining'}</div>
            <div className="tabular" style={{ fontSize: 13.5, fontWeight: 700, textAlign: isAr ? 'right' : 'left' }}>
              {task.status === 'completed' ? '0:00' : formatDuration(smooth.etaSeconds)}
            </div>
          </div>
          <div className="stat-card" style={{ padding: '8px 10px' }}>
            <div className="stat-label">{isAr ? 'المجلد' : 'Category'}</div>
            <div style={{ fontSize: 13.5, fontWeight: 700 }}>{task.category}</div>
          </div>
        </div>

        {task.status === 'failed' && task.error && (
          <div className="error-card" style={{ marginTop: 0, padding: '10px 12px' }}>
            <div className="error-title" style={{ fontSize: 12.5 }}>
              <AlertCircle size={15} />
              <span>{isAr ? task.error.messageAr : task.error.messageEn}</span>
            </div>
            {task.error.technicalDetails && (
              <details style={{ marginTop: 4, fontSize: 11, color: 'var(--text-muted)' }}>
                <summary style={{ cursor: 'pointer' }}>
                  {isAr ? 'تفاصيل الخطأ التقنية' : 'Technical details'}
                </summary>
                <div className="code-box" style={{ marginTop: 6, fontSize: 11, maxHeight: 80, overflowY: 'auto' }}>
                  {task.error.technicalDetails}
                </div>
              </details>
            )}
          </div>
        )}
        {actionError && (
          <div className="error-card" style={{ marginTop: 0, padding: '8px 12px', fontSize: 12.5 }}>
            <div className="error-title" style={{ fontSize: 12.5 }}>
              <AlertCircle size={14} />
              <span>{actionError}</span>
            </div>
          </div>
        )}
      </div>

      {/* Pinned Footer */}
      <div
        style={{
          flexShrink: 0,
          display: 'flex',
          justifyContent: 'flex-end',
          gap: 8,
          flexWrap: 'wrap',
          padding: '11px 20px 14px',
          borderTop: '1px solid var(--border)',
          background: 'var(--bg-secondary)',
        }}
      >
        {(task.status === 'downloading' || task.status === 'queued' || task.status === 'merging') && (
          <button
            className="btn btn-secondary btn-sm"
            disabled={busyAction !== null}
            onClick={() => runAction('pause', () => window.mzApi.pauseTask(task.id))}
          >
            <Pause size={14} /> {t(lang, 'btnPause')}
          </button>
        )}
        {task.status === 'paused' && (
          <button
            className="btn btn-primary btn-sm"
            disabled={busyAction !== null}
            onClick={() => runAction('resume', () => window.mzApi.resumeTask(task.id))}
          >
            <Play size={14} /> {t(lang, 'btnResume')}
          </button>
        )}
        {(task.status === 'failed' || task.status === 'cancelled') && (
          <button
            className="btn btn-primary btn-sm"
            disabled={busyAction !== null}
            onClick={() => runAction('retry', () => window.mzApi.retryTask(task.id))}
          >
            <RefreshCw size={14} /> {t(lang, 'btnRetry')}
          </button>
        )}
        {(task.status === 'downloading' ||
          task.status === 'queued' ||
          task.status === 'paused' ||
          task.status === 'merging') && (
          <button
            className="btn btn-danger btn-sm"
            disabled={busyAction !== null}
            onClick={() => runAction('cancel', () => window.mzApi.cancelTask(task.id, true))}
          >
            <X size={14} /> {t(lang, 'btnCancel')}
          </button>
        )}
        {(task.status === 'completed' || task.status === 'failed') && task.outputPath && (
          <>
            <button className="btn btn-primary btn-sm" onClick={() => window.mzApi.openFile(task.outputPath!)}>
              <ExternalLink size={14} /> {t(lang, 'btnOpenFile')}
            </button>
            <button className="btn btn-secondary btn-sm" onClick={() => window.mzApi.openFolder(task.outputPath!)}>
              <FolderOpen size={14} /> {t(lang, 'btnOpenFolder')}
            </button>
          </>
        )}
        <button className="btn btn-secondary btn-sm" onClick={() => window.mzApi.closeCurrentWindow()}>
          {isAr ? 'إغلاق النافذة' : 'Close Window'}
        </button>
      </div>
    </div>
  );
}
