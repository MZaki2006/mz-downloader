import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  Clock,
  Download,
  Globe,
  Loader2,
  Music,
  RefreshCw,
  Video,
  X,
} from 'lucide-react';
import {
  AudioBitrate,
  AudioFormat,
  DownloadRequest,
  FriendlyError,
  Language,
  MediaAnalysisResult,
  formatBytes,
  formatDuration,
  t,
} from '@mz/shared';

interface Props {
  url: string;
  lang: Language;
  onClose: () => void;
  onStarted: () => void;
}

export default function QualityPickerModal({ url, lang, onClose, onStarted }: Props) {
  const isAr = lang === 'ar';
  const [loading, setLoading] = useState(true);
  const [analysis, setAnalysis] = useState<MediaAnalysisResult | null>(null);
  const [error, setError] = useState<FriendlyError | null>(null);
  const [tab, setTab] = useState<'video' | 'audio'>('video');
  const [selectedVideoId, setSelectedVideoId] = useState('bestvideo+bestaudio/best');
  const [selectedAudioFmt, setSelectedAudioFmt] = useState<AudioFormat>('mp3');
  const [selectedAudioBr, setSelectedAudioBr] = useState<AudioBitrate>(320);
  const [selectedPlaylistIds, setSelectedPlaylistIds] = useState<Set<string>>(new Set());

  const runAnalyze = async () => {
    setLoading(true);
    setError(null);
    const res = await window.mzApi.analyzeUrl(url);
    setLoading(false);
    if (res.ok) {
      setAnalysis(res.data);
      if (res.data.videoFormats.length > 0) {
        setSelectedVideoId(res.data.videoFormats[0].id);
      }
      if (res.data.isPlaylist && res.data.playlistItems) {
        setSelectedPlaylistIds(new Set(res.data.playlistItems.map((i) => i.id)));
      }
    } else {
      setError(res.error);
    }
  };

  useEffect(() => {
    runAnalyze();
  }, [url]);

  const handleDownload = async () => {
    if (!analysis) return;
    if (analysis.isDirectFile && analysis.directFileInfo) {
      await window.mzApi.addDownload({
        url: analysis.url,
        mode: 'direct',
        title: analysis.directFileInfo.filename,
        filename: analysis.directFileInfo.filename,
        estimatedTotalBytes: analysis.directFileInfo.contentLength,
        category: analysis.directFileInfo.category,
      });
      onStarted();
      onClose();
      return;
    }

    const chosenVideo =
      analysis.videoFormats.find((f) => f.id === selectedVideoId) || analysis.videoFormats[0];
    const chosenAudio = analysis.audioOptions.find(
      (a) => a.format === selectedAudioFmt && a.bitrate === selectedAudioBr
    );

    if (analysis.isPlaylist && analysis.playlistItems) {
      const items = analysis.playlistItems.filter((i) => selectedPlaylistIds.has(i.id));
      if (items.length === 0) return;
      const reqs: DownloadRequest[] = items.map((item) => ({
        url: item.url,
        mode: tab,
        title: item.title,
        thumbnail: item.thumbnail || analysis.thumbnail,
        sourceSite: analysis.extractor,
        duration: item.duration,
        videoFormatId: tab === 'video' ? chosenVideo?.id : undefined,
        videoQualityLabel: tab === 'video' ? chosenVideo?.label : undefined,
        audioFormat: tab === 'audio' ? selectedAudioFmt : undefined,
        audioBitrate: tab === 'audio' ? selectedAudioBr : undefined,
        embedMetadata: true,
      }));
      await window.mzApi.addBatchDownloads(reqs);
      onStarted();
      onClose();
      return;
    }

    await window.mzApi.addDownload({
      url: analysis.url,
      mode: tab,
      title: analysis.title,
      thumbnail: analysis.thumbnail,
      sourceSite: analysis.extractor,
      duration: analysis.duration,
      estimatedTotalBytes:
        tab === 'video'
          ? chosenVideo?.filesizeBytes || chosenVideo?.filesizeApprox
          : chosenAudio?.estimatedBytes,
      videoFormatId: tab === 'video' ? chosenVideo?.id : undefined,
      videoQualityLabel: tab === 'video' ? chosenVideo?.label : undefined,
      audioFormat: tab === 'audio' ? selectedAudioFmt : undefined,
      audioBitrate: tab === 'audio' ? selectedAudioBr : undefined,
      embedMetadata: true,
    });
    onStarted();
    onClose();
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card"
        style={{ maxWidth: 640, maxHeight: '88vh', overflowY: 'auto' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <h3 style={{ fontSize: 16, fontWeight: 700, color: '#93c5fd' }}>
            {isAr ? 'اختر الجودة والصيغة للتحميل' : 'Choose Quality & Format'}
          </h3>
          <button className="btn-icon" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        {loading && (
          <div style={{ padding: '36px 0', textAlign: 'center', color: 'var(--text-secondary)' }}>
            <Loader2 size={28} className="spin" style={{ marginBottom: 10 }} />
            <div>{t(lang, 'analyzing')}</div>
          </div>
        )}

        {!loading && error && (
          <div className="error-card" style={{ marginTop: 0 }}>
            <div className="error-title">
              <AlertCircle size={18} />
              <span>{isAr ? error.titleAr : error.titleEn}</span>
            </div>
            <div className="error-msg">{isAr ? error.messageAr : error.messageEn}</div>
            <div className="error-suggestion">{isAr ? error.suggestionAr : error.suggestionEn}</div>
            <div style={{ marginTop: 8 }}>
              <button className="btn btn-primary btn-sm" onClick={runAnalyze}>
                <RefreshCw size={14} /> {t(lang, 'btnRetry')}
              </button>
            </div>
          </div>
        )}

        {!loading && analysis && (
          <>
            <div style={{ display: 'flex', gap: 14, alignItems: 'center' }}>
              {analysis.thumbnail && (
                <img
                  src={analysis.thumbnail}
                  alt=""
                  style={{ width: 120, height: 70, borderRadius: 10, objectFit: 'cover', flexShrink: 0 }}
                />
              )}
              <div style={{ minWidth: 0 }}>
                <div style={{ fontWeight: 700, fontSize: 14.5 }}>{analysis.title}</div>
                <div className="meta-chips" style={{ marginTop: 6 }}>
                  {analysis.extractor && (
                    <span className="chip">
                      <Globe size={12} /> {analysis.extractor}
                    </span>
                  )}
                  {analysis.duration ? (
                    <span className="chip">
                      <Clock size={12} /> {formatDuration(analysis.duration)}
                    </span>
                  ) : null}
                </div>
              </div>
            </div>

            {!analysis.isDirectFile && (
              <>
                {analysis.isPlaylist && analysis.playlistItems && (
                  <div className="playlist-box" style={{ maxHeight: 170 }}>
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
                          <span style={{ flex: 1, fontSize: 13 }}>{item.title}</span>
                          {item.duration ? (
                            <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                              {formatDuration(item.duration)}
                            </span>
                          ) : null}
                        </label>
                      );
                    })}
                  </div>
                )}

                <div className="tabs">
                  <button
                    className={`tab-btn ${tab === 'video' ? 'active' : ''}`}
                    onClick={() => setTab('video')}
                  >
                    <Video size={15} /> {t(lang, 'tabVideo')}
                  </button>
                  <button
                    className={`tab-btn ${tab === 'audio' ? 'active' : ''}`}
                    onClick={() => setTab('audio')}
                  >
                    <Music size={15} /> {t(lang, 'tabAudio')}
                  </button>
                </div>

                {tab === 'video' ? (
                  <div className="quality-grid" style={{ maxHeight: 240, overflowY: 'auto' }}>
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
                          <span dir="ltr" style={{ fontWeight: 700, color: '#93c5fd' }}>
                            {formatBytes(
                              fmt.filesizeBytes || fmt.filesizeApprox,
                              Boolean(fmt.isEstimatedSize && !fmt.filesizeBytes)
                            )}
                          </span>
                        </div>
                      </button>
                    ))}
                  </div>
                ) : (
                  <div className="quality-grid" style={{ maxHeight: 240, overflowY: 'auto' }}>
                    {analysis.audioOptions.map((opt) => {
                      const sel = selectedAudioFmt === opt.format && selectedAudioBr === opt.bitrate;
                      return (
                        <button
                          key={`${opt.format}-${opt.bitrate}`}
                          className={`quality-card ${sel ? 'selected' : ''}`}
                          onClick={() => {
                            setSelectedAudioFmt(opt.format);
                            setSelectedAudioBr(opt.bitrate);
                          }}
                        >
                          <div className="quality-label">
                            <span>{opt.format.toUpperCase()}</span>
                            <span className="badge">{opt.bitrate} kbps</span>
                          </div>
                          <div className="quality-sub">
                            <span>{opt.format === 'mp3' ? 'MP3 Audio' : 'M4A AAC'}</span>
                            <span dir="ltr" style={{ fontWeight: 700, color: '#93c5fd' }}>
                              {formatBytes(opt.estimatedBytes, true)}
                            </span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </>
            )}

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
              <button className="btn btn-secondary" onClick={onClose}>
                {isAr ? 'إلغاء' : 'Cancel'}
              </button>
              <button className="btn btn-primary" onClick={handleDownload}>
                <Download size={16} />
                {analysis.isPlaylist
                  ? `${t(lang, 'downloadSelected')} (${selectedPlaylistIds.size})`
                  : t(lang, 'downloadNow')}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
