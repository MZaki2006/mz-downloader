import { EventEmitter } from 'events';
import * as crypto from 'crypto';
import {
  AppSettings,
  DiscoverSource,
  DownloadCategory,
  DownloadRequest,
  DownloadTask,
  HistoryEntry,
  MediaAnalysisResult,
  SearchResultItem,
  detectCategoryFromFilename,
  mapToFriendlyError,
  sanitizeFilename,
} from '@mz/shared';
import { RuntimePaths, resolveDestinationDir } from './paths';
import { AppStore } from './store';
import { YtDlpEngine } from './ytdlpEngine';
import { DirectDownloader } from './directDownloader';
import { downloadFlipbookPages } from './flipbookDownloader';

interface ActiveHandle {
  pause: () => void;
  cancel: () => void;
}

export class DownloadManager extends EventEmitter {
  private ytdlp: YtDlpEngine;
  private direct: DirectDownloader;
  private activeHandles = new Map<string, ActiveHandle>();

  constructor(private paths: RuntimePaths, private store: AppStore) {
    super();
    this.ytdlp = new YtDlpEngine(paths);
    this.direct = new DirectDownloader();
  }

  getSettings(): AppSettings {
    return this.store.getSettings();
  }

  updateSettings(patch: Partial<AppSettings>): AppSettings {
    const updated = this.store.updateSettings(patch);
    this.emit('settings-updated', updated);
    this.processQueue();
    return updated;
  }

  getTasks(): DownloadTask[] {
    return this.store.getTasks();
  }

  getHistory(): HistoryEntry[] {
    return this.store.getHistory();
  }

  clearHistory(): void {
    this.store.clearHistory();
    this.emit('history-updated', []);
  }

  async analyzeUrl(url: string): Promise<MediaAnalysisResult> {
    return this.ytdlp.analyzeUrl(url);
  }

  async searchMedia(
    query: string,
    source: DiscoverSource = 'all',
    limit = 16
  ): Promise<SearchResultItem[]> {
    if (query.trim() && !/^https?:\/\//i.test(query.trim())) {
      this.store.addSearchHistory(query.trim());
    }
    return this.ytdlp.searchMedia(query, source, limit);
  }

  async getRelatedMedia(videoUrl: string, title: string): Promise<SearchResultItem[]> {
    return this.ytdlp.getRelatedMedia(videoUrl, title);
  }

  async downloadFlipbook(opts: {
    title: string;
    imageUrls: string[];
    headers?: Record<string, string>;
    combineToPdf: boolean;
  }): Promise<{ outputPath: string; pageCount: number; totalBytes: number }> {
    const settings = this.store.getSettings();
    const destDir = resolveDestinationDir(settings, 'Documents');
    const result = await downloadFlipbookPages({
      title: opts.title,
      imageUrls: opts.imageUrls,
      destinationDir: destDir,
      ffmpegPath: this.paths.ffmpegPath,
      headers: opts.headers,
      combineToPdf: opts.combineToPdf,
    });
    this.store.addHistory({
      id: crypto.randomUUID(),
      url: opts.imageUrls[0] || '',
      mode: 'direct',
      title: opts.combineToPdf ? `${opts.title}.pdf` : `${opts.title} (${result.pageCount} pages)`,
      filename: opts.combineToPdf ? `${opts.title}.pdf` : opts.title,
      outputPath: result.outputPath,
      category: 'Documents',
      totalBytes: result.totalBytes,
      qualityLabel: opts.combineToPdf ? `PDF (${result.pageCount}p)` : `Images (${result.pageCount}p)`,
      completedAt: Date.now(),
    });
    this.emit('history-updated', this.store.getHistory());
    return result;
  }

  async getYtdlpVersion(): Promise<string> {
    return this.ytdlp.getVersion();
  }

  async updateYtdlp(): Promise<{ ok: boolean; output: string; version: string }> {
    return this.ytdlp.updateYtdlp();
  }

  addDownload(req: DownloadRequest): DownloadTask {
    const settings = this.store.getSettings();

    let category: DownloadCategory = req.category || 'Other';
    if (!req.category) {
      if (req.mode === 'video') category = 'Videos';
      else if (req.mode === 'audio') category = 'Music';
      else category = detectCategoryFromFilename(req.filename || req.title || req.url);
    }

    const destinationDir = resolveDestinationDir(settings, category, req.destinationDir);
    const title = req.title || req.filename || this.extractFallbackTitle(req.url);
    const filename = sanitizeFilename(
      req.filename ||
        (req.mode === 'audio'
          ? `${title}.${req.audioFormat || settings.defaultAudioFormat}`
          : req.mode === 'video'
            ? `${title}.mp4`
            : title)
    );

    const task: DownloadTask = {
      id: crypto.randomUUID(),
      url: req.url.trim(),
      mode: req.mode,
      title,
      filename,
      thumbnail: req.thumbnail,
      sourceSite: req.sourceSite || this.safeHostname(req.url),
      category,
      destinationDir,
      status: req.startPaused ? 'paused' : 'queued',
      progress: 0,
      downloadedBytes: 0,
      totalBytes: req.estimatedTotalBytes || 0,
      speedBytesPerSec: 0,
      averageSpeedBytesPerSec: 0,
      elapsedSeconds: 0,
      etaSeconds: 0,
      duration: req.duration,
      connections: req.mode === 'direct' ? settings.connectionsPerFile : 4,
      supportsResume: true,
      videoFormatId: req.videoFormatId,
      videoQualityLabel: req.videoQualityLabel,
      audioFormat: req.audioFormat || settings.defaultAudioFormat,
      audioBitrate: req.audioBitrate || settings.defaultAudioBitrate,
      headers: req.headers,
      description: req.description,
      verifyPdfMagic: req.verifyPdfMagic,
      overwriteExisting: req.overwriteExisting,
      createdAt: Date.now(),
    };

    const tasks = this.store.getTasks();
    tasks.unshift(task);
    this.store.saveTasks();
    if (!req.startPaused) {
      this.emit('task-added', task);
    }
    this.emit('task-updated', task);
    if (!req.startPaused) {
      this.processQueue();
    }
    return task;
  }

  addBatchDownloads(requests: DownloadRequest[]): DownloadTask[] {
    return requests.map((r) => this.addDownload(r));
  }

  pauseTask(taskId: string): boolean {
    const task = this.findTask(taskId);
    if (!task) return false;
    const handle = this.activeHandles.get(taskId);
    if (handle) {
      handle.pause();
      this.activeHandles.delete(taskId);
    }
    if (task.status === 'downloading' || task.status === 'queued' || task.status === 'merging') {
      task.status = 'paused';
      task.speedBytesPerSec = 0;
      task.etaSeconds = 0;
      this.store.saveTasks();
      this.emit('task-updated', task);
      this.processQueue();
    }
    return true;
  }

  resumeTask(taskId: string): boolean {
    const task = this.findTask(taskId);
    if (!task) return false;
    if (task.status === 'paused' || task.status === 'failed' || task.status === 'cancelled') {
      task.status = 'queued';
      task.error = undefined;
      this.store.saveTasks();
      this.emit('task-updated', task);
      this.processQueue();
    }
    return true;
  }

  retryTask(taskId: string): boolean {
    return this.resumeTask(taskId);
  }

  cancelTask(taskId: string, deletePartialFiles = true): boolean {
    const task = this.findTask(taskId);
    if (!task) return false;
    const handle = this.activeHandles.get(taskId);
    if (handle) {
      if (deletePartialFiles) {
        handle.cancel();
      } else {
        handle.pause();
      }
      this.activeHandles.delete(taskId);
    }
    task.status = 'cancelled';
    task.speedBytesPerSec = 0;
    task.etaSeconds = 0;
    this.store.saveTasks();
    this.emit('task-updated', task);
    this.processQueue();
    return true;
  }

  removeTask(taskId: string, deleteFile = false): boolean {
    const handle = this.activeHandles.get(taskId);
    if (handle) {
      handle.cancel();
      this.activeHandles.delete(taskId);
    }
    const tasks = this.store.getTasks();
    const idx = tasks.findIndex((t) => t.id === taskId);
    if (idx === -1) return false;
    const [removed] = tasks.splice(idx, 1);
    if (deleteFile && removed?.outputPath) {
      try {
        const fs = require('fs');
        if (fs.existsSync(removed.outputPath)) fs.unlinkSync(removed.outputPath);
      } catch {
        // ignore
      }
    }
    this.store.saveTasks();
    this.emit('tasks-changed', tasks);
    this.processQueue();
    return true;
  }

  pauseAll(): void {
    for (const task of this.store.getTasks()) {
      if (task.status === 'downloading' || task.status === 'queued') {
        this.pauseTask(task.id);
      }
    }
  }

  resumeAll(): void {
    for (const task of [...this.store.getTasks()].reverse()) {
      if (task.status === 'paused' || task.status === 'failed') {
        task.status = 'queued';
        task.error = undefined;
      }
    }
    this.store.saveTasks();
    this.emit('tasks-changed', this.store.getTasks());
    this.processQueue();
  }

  cancelAll(deletePartialFiles = true): void {
    for (const task of this.store.getTasks()) {
      if (task.status === 'downloading' || task.status === 'queued' || task.status === 'paused') {
        this.cancelTask(task.id, deletePartialFiles);
      }
    }
  }

  bulkAction(
    taskIds: string[],
    action: 'pause' | 'resume' | 'cancel' | 'delete',
    deleteFiles = false
  ): void {
    for (const id of taskIds) {
      if (action === 'pause') this.pauseTask(id);
      else if (action === 'resume') this.resumeTask(id);
      else if (action === 'cancel') this.cancelTask(id, deleteFiles);
      else if (action === 'delete') this.removeTask(id, deleteFiles);
    }
  }

  moveTask(taskId: string, direction: 'up' | 'down'): DownloadTask[] {
    const tasks = this.store.getTasks();
    const idx = tasks.findIndex((t) => t.id === taskId);
    if (idx === -1) return tasks;
    const targetIdx = direction === 'up' ? idx - 1 : idx + 1;
    if (targetIdx < 0 || targetIdx >= tasks.length) return tasks;
    const [item] = tasks.splice(idx, 1);
    tasks.splice(targetIdx, 0, item);
    this.store.saveTasks();
    this.emit('tasks-changed', tasks);
    return tasks;
  }

  private findTask(taskId: string): DownloadTask | undefined {
    return this.store.getTasks().find((t) => t.id === taskId);
  }

  private processQueue(): void {
    const settings = this.store.getSettings();
    const maxConcurrent = Math.max(1, settings.maxConcurrentDownloads || 3);
    const activeCount = this.activeHandles.size;
    if (activeCount >= maxConcurrent) return;

    const tasks = this.store.getTasks();
    // FIFO among queued items (tasks are unshifted so iterate from end)
    const queued = [...tasks].reverse().filter((t) => t.status === 'queued');
    const slots = maxConcurrent - activeCount;

    for (let i = 0; i < Math.min(slots, queued.length); i++) {
      this.startTask(queued[i]);
    }
  }

  private startTask(task: DownloadTask): void {
    const settings = this.store.getSettings();
    task.status = 'downloading';
    task.stage = task.mode === 'direct' ? 'direct' : task.mode;
    task.startedAt = task.startedAt || Date.now();
    task.error = undefined;
    this.store.saveTasks();
    this.emit('task-updated', task);

    let lastSave = Date.now();
    const priorElapsedSec = task.elapsedSeconds || 0;
    const runStartedAt = Date.now();

    const computeElapsed = () => priorElapsedSec + Math.max(1, Math.round((Date.now() - runStartedAt) / 1000));

    // Live 1-second elapsed & average-speed ticker (stops immediately on pause/cancel/complete/error)
    const elapsedTimer = setInterval(() => {
      if (task.status !== 'downloading' && task.status !== 'merging') {
        clearInterval(elapsedTimer);
        return;
      }
      const elapsedSec = computeElapsed();
      task.elapsedSeconds = elapsedSec;
      if (task.downloadedBytes > 0) {
        task.averageSpeedBytesPerSec = Math.round(task.downloadedBytes / elapsedSec);
      }
      this.emit('task-updated', task);
    }, 1000);

    const stopTicker = () => clearInterval(elapsedTimer);

    const callbacks = {
      onProgress: (patch: Partial<DownloadTask>) => {
        Object.assign(task, patch);
        const elapsedSec = computeElapsed();
        task.elapsedSeconds = elapsedSec;
        if (task.downloadedBytes > 0) {
          task.averageSpeedBytesPerSec = Math.round(task.downloadedBytes / elapsedSec);
        }
        const now = Date.now();
        if (now - lastSave > 2000) {
          this.store.saveTasks();
          lastSave = now;
        }
        this.emit('task-updated', task);
      },
      onComplete: (outputPath: string, totalBytes: number) => {
        stopTicker();
        this.activeHandles.delete(task.id);
        const finalElapsedSec = computeElapsed();
        const finalBytes = totalBytes || task.totalBytes;
        task.status = 'completed';
        task.stage = undefined;
        task.outputPath = outputPath;
        task.totalBytes = finalBytes;
        task.downloadedBytes = finalBytes;
        task.progress = 100;
        task.elapsedSeconds = finalElapsedSec;
        task.averageSpeedBytesPerSec = finalBytes > 0 ? Math.round(finalBytes / finalElapsedSec) : 0;
        task.speedBytesPerSec = 0;
        task.etaSeconds = 0;
        task.completedAt = Date.now();
        this.store.saveTasks();

        const historyEntry: HistoryEntry = {
          id: task.id,
          url: task.url,
          mode: task.mode,
          title: task.title,
          filename: task.filename,
          outputPath,
          thumbnail: task.thumbnail,
          sourceSite: task.sourceSite,
          category: task.category,
          totalBytes: task.totalBytes,
          qualityLabel:
            task.mode === 'audio'
              ? `${(task.audioFormat || 'mp3').toUpperCase()} ${task.audioBitrate || 320}kbps`
              : task.videoQualityLabel,
          completedAt: task.completedAt,
        };
        this.store.addHistory(historyEntry);
        this.emit('task-updated', task);
        this.emit('task-completed', task);
        this.emit('history-updated', this.store.getHistory());
        this.processQueue();
      },
      onError: (err: unknown) => {
        stopTicker();
        this.activeHandles.delete(task.id);
        task.status = 'failed';
        task.elapsedSeconds = computeElapsed();
        task.speedBytesPerSec = 0;
        task.etaSeconds = 0;
        task.error = mapToFriendlyError(err);
        this.store.saveTasks();
        this.emit('task-updated', task);
        this.emit('task-failed', task);
        this.processQueue();
      },
    };

    const rawHandle =
      task.mode === 'direct'
        ? this.direct.startDownload(
            task,
            settings.connectionsPerFile || 8,
            settings.speedLimitKBps || 0,
            callbacks
          )
        : this.ytdlp.startMediaDownload(task, settings.speedLimitKBps || 0, callbacks);

    this.activeHandles.set(task.id, {
      pause: () => {
        stopTicker();
        task.elapsedSeconds = computeElapsed();
        rawHandle.pause();
      },
      cancel: () => {
        stopTicker();
        rawHandle.cancel();
      },
    });
  }

  private extractFallbackTitle(urlStr: string): string {
    try {
      const u = new URL(urlStr);
      const seg = u.pathname.split('/').filter(Boolean).pop();
      return decodeURIComponent(seg || u.hostname);
    } catch {
      return 'download';
    }
  }

  private safeHostname(urlStr: string): string {
    try {
      return new URL(urlStr).hostname;
    } catch {
      return '';
    }
  }
}
