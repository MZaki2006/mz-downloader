import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Clock,
  Download,
  ExternalLink,
  FileArchive,
  FileAudio,
  FileCode2,
  FileImage,
  FileText,
  FileVideo,
  FolderOpen,
  HardDrive,
  Plus,
  X,
} from 'lucide-react';
import {
  AppSettings,
  InterceptRequest,
  detectCategoryFromFilename,
  formatBytes,
  sanitizeFilename,
} from '@mz/shared';

interface Props {
  dialogId: string;
}

export default function DownloadInfoDialog({ dialogId }: Props) {
  const [req, setReq] = useState<InterceptRequest | null>(null);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [category, setCategory] = useState<string>('Other');
  const [filename, setFilename] = useState('');
  const [saveDir, setSaveDir] = useState('');
  const [rememberPath, setRememberPath] = useState(false);
  const [rememberSiteChoice, setRememberSiteChoice] = useState(false);
  const [description, setDescription] = useState('');
  const [addingCat, setAddingCat] = useState(false);
  const [newCatName, setNewCatName] = useState('');
  const [fileExists, setFileExists] = useState(false);
  const [conflictMode, setConflictMode] = useState<'rename' | 'overwrite'>('rename');

  const lang = settings?.language || 'ar';
  const isAr = lang === 'ar';

  useEffect(() => {
    document.documentElement.lang = lang;
    document.documentElement.dir = isAr ? 'rtl' : 'ltr';
  }, [lang, isAr]);

  useEffect(() => {
    (async () => {
      const [r, s] = await Promise.all([
        window.mzApi.getDialogRequest(dialogId),
        window.mzApi.getSettings(),
      ]);
      setSettings(s);
      if (r) {
        setReq(r);
        let name = r.filename || '';
        if (!name) {
          try {
            const u = new URL(r.url);
            name = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || 'download');
          } catch {
            name = 'download';
          }
        }
        if (r.isPdfPrompt && !name.toLowerCase().endsWith('.pdf')) {
          name = `${name}.pdf`;
        }
        const safe = sanitizeFilename(name);
        setFilename(safe);

        const detectedCat = r.isPdfPrompt
          ? 'Documents'
          : detectCategoryFromFilename(safe, r.mimeType);
        setCategory(detectedCat);

        const defaultDir =
          s.categoryFolders?.[detectedCat] ||
          s.lastUsedDownloadDir ||
          s.defaultDownloadDir;
        setSaveDir(defaultDir);
      }
    })();
  }, [dialogId]);

  useEffect(() => {
    if (!saveDir || !filename) {
      setFileExists(false);
      return;
    }
    window.mzApi.checkFileExists(saveDir, filename).then(setFileExists);
  }, [saveDir, filename]);

  if (!req || !settings) {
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
      </div>
    );
  }

  const sourceHost = (() => {
    try {
      return new URL(req.referrer || req.url).hostname.replace(/^www\./, '');
    } catch {
      return '';
    }
  })();

  const allCategories = Object.keys(settings.categoryFolders || {});

  const handleCategoryChange = (nextCat: string) => {
    setCategory(nextCat);
    const dir = settings.categoryFolders?.[nextCat];
    if (dir) setSaveDir(dir);
  };

  const handleAddCategory = async () => {
    const clean = newCatName.trim();
    if (!clean) return;
    const base = settings.defaultDownloadDir.replace(/[\\/]$/, '');
    const newFolder = `${base}\\${clean}`;
    const updated = await window.mzApi.updateSettings({
      categoryFolders: { ...settings.categoryFolders, [clean]: newFolder },
    });
    setSettings(updated);
    setCategory(clean);
    setSaveDir(newFolder);
    setNewCatName('');
    setAddingCat(false);
  };

  const submitDownload = async (startPaused: boolean) => {
    if (rememberPath && saveDir) {
      await window.mzApi.updateSettings({
        categoryFolders: { ...settings.categoryFolders, [category]: saveDir },
        lastUsedDownloadDir: saveDir,
      });
    } else if (saveDir) {
      await window.mzApi.updateSettings({ lastUsedDownloadDir: saveDir });
    }

    if (rememberSiteChoice && req.isPdfPrompt && sourceHost) {
      await window.mzApi.updateSettings({
        sitePdfActions: { ...(settings.sitePdfActions || {}), [sourceHost]: 'download' },
      });
    }

    await window.mzApi.confirmDialogDownload(dialogId, {
      url: req.url,
      mode: req.mode || 'direct',
      title: filename,
      filename,
      destinationDir: saveDir,
      category,
      description: description.trim() || undefined,
      estimatedTotalBytes: req.sizeBytes,
      startPaused,
      overwriteExisting: fileExists && conflictMode === 'overwrite',
      verifyPdfMagic: Boolean(req.isPdfPrompt || filename.toLowerCase().endsWith('.pdf')),
      headers: {
        ...(req.cookies ? { Cookie: req.cookies } : {}),
        ...(req.referrer ? { Referer: req.referrer } : {}),
        ...(req.userAgent ? { 'User-Agent': req.userAgent } : {}),
      },
    });
  };

  const handleOpenInBrowser = async () => {
    if (rememberSiteChoice && req.isPdfPrompt && sourceHost) {
      await window.mzApi.updateSettings({
        sitePdfActions: { ...(settings.sitePdfActions || {}), [sourceHost]: 'browser' },
      });
    }
    window.mzApi.closeCurrentWindow();
  };

  const getIcon = () => {
    switch (category) {
      case 'Videos': return <FileVideo size={22} />;
      case 'Music': return <FileAudio size={22} />;
      case 'Documents': return <FileText size={22} />;
      case 'Programs': return <FileCode2 size={22} />;
      case 'Compressed': return <FileArchive size={22} />;
      case 'Images': return <FileImage size={22} />;
      default: return <HardDrive size={22} />;
    }
  };

  return (
    <div className="app-shell">
      {/* Custom Frameless Title Bar */}
      <div className="topbar" style={{ height: 42 }}>
        <div className="brand">
          <div className="brand-logo" style={{ width: 22, height: 22, fontSize: 10 }}>MZ</div>
          <span className="brand-title" style={{ fontSize: 13 }}>
            {req.isPdfPrompt
              ? isAr
                ? 'تم اكتشاف ملف PDF — MZ Downloader'
                : 'PDF Detected — MZ Downloader'
              : isAr
                ? 'معلومات التحميل — MZ Downloader'
                : 'Download File Info — MZ Downloader'}
          </span>
        </div>
        <div className="win-controls topbar-no-drag">
          <button className="win-btn close" onClick={() => window.mzApi.closeCurrentWindow()}>
            <X size={15} />
          </button>
        </div>
      </div>

      {/* Scrollable Body */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: 'auto',
          padding: '16px 20px 12px',
          display: 'flex',
          flexDirection: 'column',
          gap: 12,
        }}
      >
        {/* File Icon + Source + Size */}
        <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
          <div
            style={{
              width: 48,
              height: 48,
              borderRadius: 10,
              background: 'var(--bg-elevated)',
              border: '1px solid var(--border)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: 'var(--accent)',
              flexShrink: 0,
            }}
          >
            {getIcon()}
          </div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontWeight: 700, fontSize: 14, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {filename}
            </div>
            <div style={{ display: 'flex', gap: 8, marginTop: 4, fontSize: 12, color: 'var(--text-secondary)' }}>
              {sourceHost && <span className="chip">{sourceHost}</span>}
              <span className="chip tabular">
                {req.sizeBytes ? formatBytes(req.sizeBytes) : isAr ? 'الحجم سيُحدد عند البدء' : 'Size on start'}
              </span>
            </div>
          </div>
        </div>

        {/* URL */}
        <div>
          <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginBottom: 4 }}>URL</div>
          <input className="input" dir="ltr" readOnly value={req.url} style={{ width: '100%', padding: '7px 10px', fontSize: 12 }} />
        </div>

        {/* Category + Add Custom Category (+) */}
        <div>
          <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginBottom: 4 }}>
            {isAr ? 'الفئة' : 'Category'}
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <select
              className="select"
              style={{ flex: 1 }}
              value={category}
              onChange={(e) => handleCategoryChange(e.target.value)}
            >
              {allCategories.map((c) => (
                <option key={c} value={c}>{c}</option>
              ))}
            </select>
            <button
              className="btn btn-secondary btn-sm"
              title={isAr ? 'إضافة فئة جديدة' : 'Add custom category'}
              onClick={() => setAddingCat((v) => !v)}
            >
              <Plus size={14} />
            </button>
          </div>
          {addingCat && (
            <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
              <input
                className="input"
                style={{ padding: '6px 10px', fontSize: 12.5 }}
                placeholder={isAr ? 'اسم الفئة الجديدة (مثلاً: الجامعة)' : 'New category name (e.g. College)'}
                value={newCatName}
                onChange={(e) => setNewCatName(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') handleAddCategory(); }}
              />
              <button className="btn btn-primary btn-sm" onClick={handleAddCategory}>
                {isAr ? 'إضافة' : 'Add'}
              </button>
            </div>
          )}
        </div>

        {/* Save As: Editable Filename + Folder Picker */}
        <div>
          <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginBottom: 4 }}>
            {isAr ? 'اسم الملف' : 'File Name'}
          </div>
          <input
            className="input"
            style={{ width: '100%', padding: '7px 10px', fontSize: 13 }}
            value={filename}
            onChange={(e) => setFilename(e.target.value)}
          />
        </div>

        <div>
          <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginBottom: 4 }}>
            {isAr ? 'حفظ في المجلد' : 'Save Folder'}
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <input
              className="input"
              dir="ltr"
              style={{ flex: 1, padding: '7px 10px', fontSize: 12.5, textAlign: 'left' }}
              value={saveDir}
              onChange={(e) => setSaveDir(e.target.value)}
            />
            <button
              className="btn btn-secondary btn-sm"
              onClick={async () => {
                const picked = await window.mzApi.selectFolder(saveDir);
                if (picked) setSaveDir(picked);
              }}
            >
              <FolderOpen size={14} /> {isAr ? 'تغيير' : 'Browse'}
            </button>
          </div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 7, fontSize: 12, color: 'var(--text-secondary)', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={rememberPath}
              onChange={(e) => setRememberPath(e.target.checked)}
              style={{ accentColor: 'var(--accent)' }}
            />
            <span>{isAr ? 'تذكر هذا المسار لهذه الفئة في التحميلات القادمة' : 'Remember this folder for this category'}</span>
          </label>
        </div>

        {/* Duplicate File Conflict Warning */}
        {fileExists && (
          <div
            style={{
              background: 'rgba(234, 179, 8, 0.1)',
              border: '1px solid rgba(234, 179, 8, 0.35)',
              borderRadius: 9,
              padding: '9px 12px',
              fontSize: 12,
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 7, color: '#facc15', fontWeight: 600 }}>
              <AlertTriangle size={15} />
              <span>{isAr ? 'يوجد ملف بنفس الاسم بالفعل في هذا المجلد:' : 'A file with this name already exists:'}</span>
            </div>
            <div style={{ display: 'flex', gap: 14 }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
                <input type="radio" checked={conflictMode === 'rename'} onChange={() => setConflictMode('rename')} />
                <span>{isAr ? 'إعادة تسمية تلقائية' : 'Auto-rename'}</span>
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
                <input type="radio" checked={conflictMode === 'overwrite'} onChange={() => setConflictMode('overwrite')} />
                <span>{isAr ? 'استبدال الملف الموجود' : 'Overwrite existing'}</span>
              </label>
            </div>
          </div>
        )}

        {/* Description / Comment */}
        <div>
          <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginBottom: 4 }}>
            {isAr ? 'وصف أو ملاحظة (اختياري)' : 'Description / Note (optional)'}
          </div>
          <input
            className="input"
            style={{ width: '100%', padding: '7px 10px', fontSize: 12.5 }}
            placeholder={isAr ? 'مثلاً: محاضرة 4 — شبكات' : 'e.g. Lecture 4 notes'}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </div>

        {/* Per-Site Remember Checkbox for PDF Prompt */}
        {req.isPdfPrompt && sourceHost && (
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--text-secondary)', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={rememberSiteChoice}
              onChange={(e) => setRememberSiteChoice(e.target.checked)}
              style={{ accentColor: 'var(--accent)' }}
            />
            <span>
              {isAr ? `تذكر اختياري دائماً لموقع ${sourceHost}` : `Remember my choice for ${sourceHost}`}
            </span>
          </label>
        )}
      </div>

      {/* Pinned Action Footer */}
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
        <button className="btn btn-primary btn-sm" onClick={() => submitDownload(false)}>
          <Download size={14} /> {isAr ? 'بدء التحميل' : 'Start Download'}
        </button>
        <button className="btn btn-secondary btn-sm" onClick={() => submitDownload(true)}>
          <Clock size={14} /> {isAr ? 'تحميل لاحقاً' : 'Download Later'}
        </button>
        {req.isPdfPrompt && (
          <button className="btn btn-secondary btn-sm" onClick={handleOpenInBrowser}>
            <ExternalLink size={14} /> {isAr ? 'فتح في المتصفح' : 'Open in Browser'}
          </button>
        )}
        <button className="btn btn-secondary btn-sm" onClick={() => window.mzApi.closeCurrentWindow()}>
          {isAr ? 'إلغاء' : 'Cancel'}
        </button>
      </div>
    </div>
  );
}
