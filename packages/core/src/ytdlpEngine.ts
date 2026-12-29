import { spawn, ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as http from 'http';
import * as https from 'https';
import {
  AudioBitrate,
  AudioFormatOption,
  DiscoverSource,
  DownloadTask,
  MediaAnalysisResult,
  PlaylistEntry,
  SearchResultItem,
  VideoFormatOption,
  detectCategoryFromFilename,
  mapToFriendlyError,
  sanitizeFilename,
} from '@mz/shared';
import { RuntimePaths, ensureDir, ensureUniqueFilePath } from './paths';

export interface DirectProbeResult {
  isDirectFile: boolean;
  filename: string;
  contentLength?: number;
  contentType?: string;
  acceptRanges: boolean;
  finalUrl: string;
}

export function probeDirectFile(
  urlStr: string,
  headers?: Record<string, string>,
  maxRedirects = 5
): Promise<DirectProbeResult> {
  return new Promise((resolve) => {
    const attempt = (currentUrl: string, redirectsLeft: number, useRangeGet: boolean) => {
      try {
        const parsed = new URL(currentUrl);
        const mod = parsed.protocol === 'https:' ? https : http;
        const reqHeaders: Record<string, string> = {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) MZDownloader/1.0',
          ...(headers || {}),
        };
        if (useRangeGet) {
          reqHeaders['Range'] = 'bytes=0-0';
        }
        const req = mod.request(
          currentUrl,
          {
            method: useRangeGet ? 'GET' : 'HEAD',
            headers: reqHeaders,
            timeout: 12000,
          },
          (res) => {
            const status = res.statusCode || 0;
            if (status >= 300 && status < 400 && res.headers.location && redirectsLeft > 0) {
              res.resume();
              const nextUrl = new URL(res.headers.location, currentUrl).toString();
              attempt(nextUrl, redirectsLeft - 1, useRangeGet);
              return;
            }

            if ((status === 405 || status === 403) && !useRangeGet) {
              res.resume();
              attempt(currentUrl, redirectsLeft, true);
              return;
            }

            const contentType = String(res.headers['content-type'] || '').toLowerCase();
            const contentDisp = String(res.headers['content-disposition'] || '');
            let contentLength: number | undefined;

            if (res.headers['content-range']) {
              const m = String(res.headers['content-range']).match(/\/(\d+)$/);
              if (m) contentLength = parseInt(m[1], 10);
            } else if (res.headers['content-length']) {
              const len = parseInt(String(res.headers['content-length']), 10);
              if (Number.isFinite(len) && len > 0) contentLength = len;
            }

            const acceptRanges =
              String(res.headers['accept-ranges'] || '').toLowerCase() === 'bytes' ||
              status === 206;

            res.destroy();

            const isHtml = contentType.includes('text/html') || contentType.includes('application/xhtml');
            const isAttachment = contentDisp.toLowerCase().includes('attachment');
            const isBinaryOrMedia =
              !isHtml &&
              status >= 200 &&
              status < 300 &&
              (isAttachment ||
                contentType.startsWith('application/') ||
                contentType.startsWith('video/') ||
                contentType.startsWith('audio/') ||
                contentType.startsWith('image/') ||
                contentType.includes('text/plain') ||
                contentType.includes('text/csv'));

            // Extract filename
            let filename = '';
            const starMatch = contentDisp.match(/filename\*=UTF-8''([^;\r\n]+)/i);
            const quotedMatch = contentDisp.match(/filename="?([^";\r\n]+)"?/i);
            if (starMatch) {
              try {
                filename = decodeURIComponent(starMatch[1]);
              } catch {
                filename = starMatch[1];
              }
            } else if (quotedMatch) {
              filename = quotedMatch[1];
            } else {
              const base = path.basename(parsed.pathname);
              try {
                filename = decodeURIComponent(base || 'download');
              } catch {
                filename = base || 'download';
              }
            }

            resolve({
              isDirectFile: Boolean(isBinaryOrMedia),
              filename: sanitizeFilename(filename || 'download'),
              contentLength,
              contentType,
              acceptRanges,
              finalUrl: currentUrl,
            });
          }
        );

        req.on('timeout', () => {
          req.destroy();
          resolve({
            isDirectFile: false,
            filename: 'download',
            acceptRanges: false,
            finalUrl: currentUrl,
          });
        });
        req.on('error', () => {
          resolve({
            isDirectFile: false,
            filename: 'download',
            acceptRanges: false,
            finalUrl: currentUrl,
          });
        });
        req.end();
      } catch {
        resolve({
          isDirectFile: false,
          filename: 'download',
          acceptRanges: false,
          finalUrl: currentUrl,
        });
      }
    };
    attempt(urlStr, maxRedirects, false);
  });
}

export class YtDlpEngine {
  private nodeRuntimeArg: string[] = [];

  constructor(private paths: RuntimePaths) {
    this.nodeRuntimeArg = this.detectNodeJsRuntimeArg();
  }

  private detectNodeJsRuntimeArg(): string[] {
    const candidates = [
      process.execPath.toLowerCase().endsWith('node.exe') ? process.execPath : '',
      'C:\\Program Files\\nodejs\\node.exe',
      path.join(process.env.LOCALAPPDATA || '', 'Programs', 'nodejs', 'node.exe'),
    ].filter(Boolean);
    for (const c of candidates) {
      if (fs.existsSync(c)) {
        return ['--js-runtimes', `node:${c}`];
      }
    }
    return ['--js-runtimes', 'node'];
  }

  private runYtdlpJson(args: string[]): Promise<any> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.paths.ytdlpPath, [...this.nodeRuntimeArg, ...args], {
        windowsHide: true,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d.toString('utf-8')));
      child.stderr.on('data', (d) => (stderr += d.toString('utf-8')));
      child.on('error', (err) => reject(err));
      child.on('close', (code) => {
        if (code !== 0) {
          reject(new Error(stderr.trim() || `yt-dlp exited with code ${code}`));
          return;
        }
        try {
          const parsed = JSON.parse(stdout);
          resolve(parsed);
        } catch (err) {
          reject(new Error(`Failed to parse yt-dlp output: ${stderr || String(err)}`));
        }
      });
    });
  }

  private buildAudioOptions(durationSec?: number): AudioFormatOption[] {
    const bitrates: AudioBitrate[] = [320, 256, 192, 128];
    const opts: AudioFormatOption[] = [];
    for (const fmt of ['mp3', 'm4a'] as const) {
      for (const br of bitrates) {
        const estimatedBytes =
          durationSec && durationSec > 0 ? Math.round((br * 1000 * durationSec) / 8) : undefined;
        opts.push({
          format: fmt,
          bitrate: br,
          label: `${fmt.toUpperCase()} • ${br} kbps`,
          estimatedBytes,
          isEstimatedSize: true,
        });
      }
    }
    return opts;
  }

  private fallbackVideoKbps(height: number): number {
    if (height >= 2160) return 18000;
    if (height >= 1440) return 10000;
    if (height >= 1080) return 4500;
    if (height >= 720) return 2500;
    if (height >= 480) return 1100;
    if (height >= 360) return 650;
    if (height >= 240) return 350;
    return 180;
  }

  private extractVideoFormats(rawInfo: any): VideoFormatOption[] {
    const formats: any[] = Array.isArray(rawInfo.formats) ? rawInfo.formats : [];
    const duration: number | undefined = Number(rawInfo.duration) || undefined;

    // Estimate best audio size for merged streams
    const audioFormats = formats.filter(
      (f) => f.acodec && f.acodec !== 'none' && (!f.vcodec || f.vcodec === 'none')
    );
    const bestAudio = audioFormats.sort((a, b) => (b.abr || b.tbr || 0) - (a.abr || a.tbr || 0))[0];
    const bestAudioExact = Boolean(bestAudio?.filesize);
    const bestAudioBytes =
      bestAudio?.filesize ||
      bestAudio?.filesize_approx ||
      (bestAudio?.abr && duration ? Math.round((bestAudio.abr * 1000 * duration) / 8) : 0) ||
      (duration ? Math.round((128 * 1000 * duration) / 8) : 0);

    const byHeight = new Map<string, VideoFormatOption>();

    for (const f of formats) {
      if (!f.vcodec || f.vcodec === 'none') continue;
      const height = Number(f.height || 0);
      if (!height || height < 100) continue;

      const fps = f.fps ? Math.round(Number(f.fps)) : undefined;
      const hasAudio = Boolean(f.acodec && f.acodec !== 'none');
      const needsMerge = !hasAudio;

      let rawSize: number | undefined;
      let isEstimated = false;
      if (f.filesize && f.filesize > 0) {
        rawSize = Number(f.filesize);
        isEstimated = needsMerge && !bestAudioExact;
      } else if (f.filesize_approx && f.filesize_approx > 0) {
        rawSize = Number(f.filesize_approx);
        isEstimated = true;
      } else if (f.tbr && duration) {
        rawSize = Math.round((Number(f.tbr) * 1000 * duration) / 8);
        isEstimated = true;
      } else if (duration) {
        rawSize = Math.round((this.fallbackVideoKbps(height) * 1000 * duration) / 8);
        isEstimated = true;
      }

      const totalSize = rawSize ? rawSize + (needsMerge ? bestAudioBytes : 0) : undefined;

      const fpsTag = fps && fps > 35 ? `${fps}` : '';
      const key = `${height}-${fpsTag}`;
      const ext = f.ext === 'mp4' || f.ext === 'webm' || f.ext === 'mkv' ? f.ext : 'mp4';

      const qualityPrefix = height >= 2160 ? '4K ' : height >= 1440 ? '2K ' : '';
      const label = `${qualityPrefix}${height}p${fpsTag ? fpsTag : ''}`;

      const formatSelector = needsMerge
        ? `${f.format_id}+bestaudio[ext=m4a]/${f.format_id}+bestaudio/best`
        : `${f.format_id}`;

      const candidate: VideoFormatOption = {
        id: formatSelector,
        formatId: String(f.format_id),
        label,
        height,
        width: f.width,
        fps,
        ext: needsMerge ? 'mp4' : ext,
        vcodec: f.vcodec,
        acodec: f.acodec,
        hasAudio,
        needsMerge,
        filesizeBytes: !isEstimated ? totalSize : undefined,
        filesizeApprox: totalSize,
        isEstimatedSize: isEstimated,
        tbr: f.tbr,
      };

      const existing = byHeight.get(key);
      if (!existing) {
        byHeight.set(key, candidate);
      } else {
        const candScore = (f.ext === 'mp4' ? 20 : 0) + (candidate.filesizeBytes ? 10 : 0) + (f.tbr || 0) / 1000;
        const existScore = (existing.ext === 'mp4' ? 20 : 0) + (existing.filesizeBytes ? 10 : 0) + (existing.tbr || 0) / 1000;
        if (candScore > existScore) {
          byHeight.set(key, candidate);
        }
      }
    }

    const list = Array.from(byHeight.values()).sort((a, b) => {
      if (b.height !== a.height) return b.height - a.height;
      return (b.fps || 0) - (a.fps || 0);
    });

    const top = list[0];
    const bestOption: VideoFormatOption = {
      id: 'bestvideo+bestaudio/best',
      formatId: 'best',
      label: 'Best Quality',
      height: top?.height || 1080,
      fps: top?.fps,
      ext: 'mp4',
      hasAudio: true,
      needsMerge: true,
      filesizeBytes: top?.filesizeBytes,
      filesizeApprox: top?.filesizeApprox,
      isEstimatedSize: top ? top.isEstimatedSize : true,
      isBest: true,
    };

    return [bestOption, ...list];
  }

  async analyzeUrl(urlStr: string): Promise<MediaAnalysisResult> {
    const trimmed = urlStr.trim();

    // Never send flipbook / e-book / login viewer pages to the video engine
    if (/flip_book\.aspx|\.flipbook|\/e-book\/|pdfviewer|login\.aspx/i.test(trimmed)) {
      throw {
        code: 'DOCUMENT_VIEWER_PAGE',
        titleAr: 'هذه صفحة عارض مستندات وليست فيديو',
        titleEn: 'Document / Flipbook Viewer Page',
        messageAr:
          'هذا الرابط يفتح صفحة عارض كتب إلكترونية (Flipbook / Document Viewer) وليس رابط فيديو. استخدم أيقونة الإضافة في المتصفح لاكتشاف ملف PDF أو صفحات الكتاب مع جلستك المسجّلة.',
        messageEn:
          'This URL is a document/flipbook viewer page, not a video. Use the browser extension icon while logged in to detect the underlying PDF or book pages.',
        suggestionAr: 'افتح الكتاب في Chrome واضغط على أيقونة MZ Downloader في شريط المتصفح.',
        suggestionEn: 'Open the book in Chrome and click the MZ Downloader toolbar icon.',
        technicalDetails: trimmed,
      };
    }

    // 1. Check if it's a direct downloadable file
    const directProbe = await probeDirectFile(trimmed);
    if (directProbe.isDirectFile) {
      const category = detectCategoryFromFilename(directProbe.filename, directProbe.contentType);
      return {
        url: directProbe.finalUrl,
        isPlaylist: false,
        isDirectFile: true,
        title: directProbe.filename,
        extractor: new URL(directProbe.finalUrl).hostname,
        videoFormats: [],
        audioOptions: [],
        directFileInfo: {
          filename: directProbe.filename,
          contentLength: directProbe.contentLength,
          contentType: directProbe.contentType,
          acceptRanges: directProbe.acceptRanges,
          category,
        },
      };
    }

    // 2. Analyze with yt-dlp
    const looksPlaylist =
      /[?&]list=/.test(trimmed) || /\/playlist(\/|\?|$)/i.test(trimmed) || /\/sets\//i.test(trimmed);

    try {
      if (looksPlaylist) {
        const raw = await this.runYtdlpJson([
          '--dump-single-json',
          '--flat-playlist',
          '--no-warnings',
          trimmed,
        ]);

        if (raw && raw._type === 'playlist' && Array.isArray(raw.entries) && raw.entries.length > 0) {
          const items: PlaylistEntry[] = raw.entries
            .filter((e: any) => e && (e.url || e.webpage_url || e.id))
            .map((e: any, idx: number) => ({
              id: String(e.id || idx),
              index: idx + 1,
              title: e.title || `Item ${idx + 1}`,
              url: e.webpage_url || e.url || trimmed,
              duration: e.duration,
              thumbnail: e.thumbnails?.[0]?.url || e.thumbnail,
              uploader: e.uploader || e.channel,
              selected: true,
            }));

          return {
            url: trimmed,
            isPlaylist: true,
            isDirectFile: false,
            title: raw.title || 'Playlist',
            uploader: raw.uploader || raw.channel,
            thumbnail: raw.thumbnails?.[0]?.url || items[0]?.thumbnail,
            extractor: raw.extractor_key || raw.extractor || new URL(trimmed).hostname,
            webpageUrl: raw.webpage_url || trimmed,
            videoFormats: [
              {
                id: 'bestvideo+bestaudio/best',
                formatId: 'best',
                label: 'Best Quality',
                height: 2160,
                ext: 'mp4',
                hasAudio: true,
                needsMerge: true,
                isBest: true,
              },
              {
                id: 'bestvideo[height<=1080]+bestaudio/best[height<=1080]/best',
                formatId: '1080p',
                label: '1080p',
                height: 1080,
                ext: 'mp4',
                hasAudio: true,
                needsMerge: true,
              },
              {
                id: 'bestvideo[height<=720]+bestaudio/best[height<=720]/best',
                formatId: '720p',
                label: '720p',
                height: 720,
                ext: 'mp4',
                hasAudio: true,
                needsMerge: true,
              },
              {
                id: 'bestvideo[height<=480]+bestaudio/best[height<=480]/best',
                formatId: '480p',
                label: '480p',
                height: 480,
                ext: 'mp4',
                hasAudio: true,
                needsMerge: true,
              },
              {
                id: 'bestvideo[height<=360]+bestaudio/best[height<=360]/best',
                formatId: '360p',
                label: '360p',
                height: 360,
                ext: 'mp4',
                hasAudio: true,
                needsMerge: true,
              },
            ],
            audioOptions: this.buildAudioOptions(items[0]?.duration),
            playlistItems: items,
          };
        }
      }

      // Single video/audio analysis
      const raw = await this.runYtdlpJson([
        '--dump-single-json',
        '--no-playlist',
        '--no-warnings',
        trimmed,
      ]);

      // Reject generic feed/tab pages (e.g. YouTube homepage "recommended" YoutubeTab) that have no actual media formats
      if (
        raw._type === 'playlist' ||
        raw.extractor_key === 'YoutubeTab' ||
        !Array.isArray(raw.formats) ||
        raw.formats.length === 0
      ) {
        throw new Error(
          'Unsupported URL: no video formats found (this link points to a feed or home page, not a specific video).'
        );
      }

      const videoFormats = this.extractVideoFormats(raw);
      const audioOptions = this.buildAudioOptions(raw.duration);

      return {
        url: raw.webpage_url || trimmed,
        isPlaylist: false,
        isDirectFile: false,
        title: raw.title || 'Media',
        uploader: raw.uploader || raw.channel,
        duration: raw.duration,
        thumbnail: raw.thumbnail || raw.thumbnails?.[raw.thumbnails.length - 1]?.url,
        extractor: raw.extractor_key || raw.extractor || new URL(trimmed).hostname,
        webpageUrl: raw.webpage_url || trimmed,
        videoFormats,
        audioOptions,
      };
    } catch (err) {
      throw mapToFriendlyError(err);
    }
  }

  startMediaDownload(
    task: DownloadTask,
    speedLimitKBps: number,
    callbacks: {
      onProgress: (patch: Partial<DownloadTask>) => void;
      onComplete: (outputPath: string, totalBytes: number) => void;
      onError: (err: unknown) => void;
    }
  ): { pause: () => void; cancel: () => void } {
    ensureDir(task.destinationDir);

    const safeTitle = sanitizeFilename(task.title || 'download', 120);
    const targetExt = task.mode === 'audio' ? (task.audioFormat || 'mp3') : 'mp4';
    // Choose a unique base path if not already assigned (so resume reuses the exact same temp/target file!)
    const plannedFinal =
      task.outputPath || ensureUniqueFilePath(task.destinationDir, `${safeTitle}.${targetExt}`);
    const parsedTarget = path.parse(plannedFinal);
    const outputTemplate = path.join(parsedTarget.dir, `${parsedTarget.name}.%(ext)s`);

    callbacks.onProgress({
      outputPath: plannedFinal,
      filename: path.basename(plannedFinal),
      status: 'downloading',
      supportsResume: true,
    });

    const args: string[] = [
      ...this.nodeRuntimeArg,
      '--ffmpeg-location',
      this.paths.binDir,
      '--no-playlist',
      '--continue',
      '--part',
      '--retries',
      '5',
      '--fragment-retries',
      '5',
      '--concurrent-fragments',
      '4',
      '--newline',
      '--progress',
      '--no-quiet',
      '--progress-delta',
      '0.1',
      '--no-warnings',
      '--progress-template',
      'download:MZPROG|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s|%(info.vcodec)s|%(info.acodec)s',
      '-o',
      outputTemplate,
    ];

    if (speedLimitKBps > 0) {
      args.push('--limit-rate', `${speedLimitKBps}K`);
    }

    if (task.mode === 'audio') {
      const fmt = task.audioFormat || 'mp3';
      const br = task.audioBitrate || 320;
      args.push(
        '-f',
        'bestaudio[ext=m4a]/bestaudio/best',
        '-x',
        '--audio-format',
        fmt,
        '--audio-quality',
        `${br}K`,
        '--embed-metadata',
        '--embed-thumbnail',
        '--convert-thumbnails',
        'jpg'
      );
    } else {
      const fmtSelector = task.videoFormatId || 'bestvideo+bestaudio/best';
      args.push(
        '-f',
        fmtSelector,
        '--merge-output-format',
        'mp4'
      );
    }

    // Print final filepath after postprocessing
    args.push('--print', 'after_move:MZFINAL|%(filepath)s');
    args.push(task.url);

    let attemptNumber = 0;
    let child: ChildProcess | null = null;
    let stoppedByUser = false;
    let isCancelled = false;
    let finalReportedPath = plannedFinal;
    let stderrBuf = '';

    let expectedStreams = task.mode === 'video' ? 1 : 1;
    let currentStreamIdx = 0;
    let completedStreamsBytes = 0;
    let currentStreamLastBytes = 0;
    let currentStreamTotal = 0;
    let lastEmitTs = 0;
    let smoothedSpeed = 0;
    let currentStage: DownloadTask['stage'] = task.mode === 'audio' ? 'audio' : 'video';
    let inPostProcessing = false;
    let lastDiskCheckBytes = 0;
    let lastDiskCheckTs = Date.now();
    const seededEstimateTotal = task.totalBytes > 0 ? task.totalBytes : 0;

    const emitCombinedProgress = (
      streamBytes: number,
      streamTotal: number,
      rawSpeed: number,
      etaRaw: number,
      stage: DownloadTask['stage']
    ) => {
      if (inPostProcessing || stoppedByUser) return;
      currentStreamLastBytes = Math.max(currentStreamLastBytes, streamBytes);
      if (streamTotal > 0) currentStreamTotal = streamTotal;
      currentStage = stage;

      if (rawSpeed > 0 && Number.isFinite(rawSpeed)) {
        smoothedSpeed = smoothedSpeed === 0 ? rawSpeed : smoothedSpeed * 0.75 + rawSpeed * 0.25;
      }

      const now = Date.now();
      if (now - lastEmitTs < 80 && currentStreamLastBytes < currentStreamTotal) return;
      lastEmitTs = now;

      const combinedDownloaded = completedStreamsBytes + currentStreamLastBytes;
      let combinedTotal = 0;
      if (expectedStreams >= 2 && currentStreamIdx <= 1) {
        combinedTotal = Math.max(
          seededEstimateTotal,
          currentStreamTotal > 0 ? Math.round(currentStreamTotal * 1.15) : 0
        );
      } else if (currentStreamTotal > 0) {
        combinedTotal = completedStreamsBytes + currentStreamTotal;
      } else {
        combinedTotal = seededEstimateTotal;
      }

      const progress =
        combinedTotal > 0 ? Math.min(99, (combinedDownloaded / combinedTotal) * 100) : 0;

      const effectiveSpeed = smoothedSpeed > 0 ? smoothedSpeed : rawSpeed;
      const eta =
        effectiveSpeed > 0 && combinedTotal > combinedDownloaded
          ? Math.max(1, Math.round((combinedTotal - combinedDownloaded) / effectiveSpeed))
          : etaRaw;

      callbacks.onProgress({
        status: 'downloading',
        stage,
        downloadedBytes: combinedDownloaded,
        totalBytes: combinedTotal,
        speedBytesPerSec: Math.round(effectiveSpeed),
        etaSeconds: eta,
        progress,
      });
    };

    // Poll actual .part / fragment files on disk every 120ms so byte counts update continuously between yt-dlp events!
    const diskPollTimer = setInterval(() => {
      if (stoppedByUser || inPostProcessing || currentStreamIdx === 0) return;
      try {
        const files = fs.readdirSync(parsedTarget.dir);
        let partSum = 0;
        for (const f of files) {
          if (f.startsWith(parsedTarget.name) && (f.endsWith('.part') || f.includes('.part-Frag'))) {
            try {
              partSum += fs.statSync(path.join(parsedTarget.dir, f)).size;
            } catch {
              // file may have just been renamed
            }
          }
        }
        if (partSum > currentStreamLastBytes) {
          const now = Date.now();
          const dt = Math.max(0.05, (now - lastDiskCheckTs) / 1000);
          const diskSpeed = lastDiskCheckBytes > 0 ? (partSum - lastDiskCheckBytes) / dt : smoothedSpeed;
          lastDiskCheckBytes = partSum;
          lastDiskCheckTs = now;
          emitCombinedProgress(partSum, currentStreamTotal, diskSpeed, 0, currentStage);
        }
      } catch {
        // ignore transient fs errors
      }
    }, 120);

    const stopDiskPoll = () => clearInterval(diskPollTimer);

    const handleLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;

      // Detect if yt-dlp is downloading 2 separate streams (e.g., "Downloading 1 format(s): 135+140")
      if (trimmed.includes('Downloading 1 format(s):') && trimmed.includes('+')) {
        expectedStreams = 2;
        return;
      }

      // Detect transition to next stream destination
      if (trimmed.startsWith('[download] Destination:')) {
        if (currentStreamIdx > 0 || currentStreamLastBytes > 0) {
          completedStreamsBytes += currentStreamTotal > 0 ? currentStreamTotal : currentStreamLastBytes;
          currentStreamLastBytes = 0;
          currentStreamTotal = 0;
          lastDiskCheckBytes = 0;
          lastDiskCheckTs = Date.now();
        }
        currentStreamIdx++;
        return;
      }

      if (trimmed.startsWith('MZPROG|')) {
        const parts = trimmed.split('|');
        const downloaded = Number(parts[1]) || 0;
        const totalExact = Number(parts[2]) || 0;
        const totalEst = Number(parts[3]) || 0;
        const streamTotal = totalExact || totalEst || 0;
        const speed = Number(parts[4]) || 0;
        const etaRaw = Number(parts[5]) || 0;
        const vcodec = parts[6] || '';
        const acodec = parts[7] || '';

        const stage: DownloadTask['stage'] =
          task.mode === 'audio' || (vcodec === 'none' && acodec && acodec !== 'none')
            ? 'audio'
            : 'video';

        lastDiskCheckBytes = Math.max(lastDiskCheckBytes, downloaded);
        lastDiskCheckTs = Date.now();
        emitCombinedProgress(downloaded, streamTotal, speed, etaRaw, stage);
        return;
      }

      if (trimmed.startsWith('MZFINAL|')) {
        const fp = trimmed.slice('MZFINAL|'.length).trim();
        if (fp) finalReportedPath = fp;
        return;
      }

      if (trimmed.includes('[Merger]')) {
        inPostProcessing = true;
        stopDiskPoll();
        callbacks.onProgress({
          status: 'merging',
          stage: 'merging',
          progress: 99,
          speedBytesPerSec: 0,
          etaSeconds: 0,
        });
        return;
      }

      if (
        trimmed.includes('[ExtractAudio]') ||
        trimmed.includes('[EmbedThumbnail]') ||
        trimmed.includes('[Metadata]')
      ) {
        inPostProcessing = true;
        stopDiskPoll();
        callbacks.onProgress({
          status: 'merging',
          stage: 'converting',
          progress: 99,
          speedBytesPerSec: 0,
          etaSeconds: 0,
        });
      }
    };

    const spawnAttempt = () => {
      attemptNumber++;
      stderrBuf = '';
      let stdoutRemainder = '';

      child = spawn(this.paths.ytdlpPath, args, {
        windowsHide: true,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
      });

      child.stdout?.on('data', (chunk) => {
        stdoutRemainder += chunk.toString('utf-8');
        const lines = stdoutRemainder.split(/\r?\n/);
        stdoutRemainder = lines.pop() || '';
        for (const line of lines) handleLine(line);
      });

      child.stderr?.on('data', (chunk) => {
        const text = chunk.toString('utf-8');
        stderrBuf += text;
        for (const line of text.split(/\r?\n/)) {
          if (line.startsWith('MZPROG|')) handleLine(line);
        }
      });

      child.on('error', (err) => {
        stopDiskPoll();
        if (!stoppedByUser) callbacks.onError(err);
      });

      child.on('close', (code) => {
        child = null;
        if (stoppedByUser) {
          stopDiskPoll();
          if (isCancelled) {
            try {
              const files = fs.readdirSync(parsedTarget.dir);
              for (const f of files) {
                if (f.startsWith(parsedTarget.name) && (f.endsWith('.part') || f.endsWith('.ytdl'))) {
                  fs.unlinkSync(path.join(parsedTarget.dir, f));
                }
              }
            } catch {
              // ignore
            }
          }
          return;
        }

        // Auto-retry once on transient YouTube 403 / expired link by re-resolving fresh stream URLs!
        if (code !== 0 && attemptNumber === 1 && /403|forbidden|expired/i.test(stderrBuf)) {
          setTimeout(() => {
            if (!stoppedByUser) spawnAttempt();
          }, 1200);
          return;
        }

        stopDiskPoll();

        if (code === 0) {
          let resolvedPath = finalReportedPath;
          if (!fs.existsSync(resolvedPath)) {
            for (const ext of ['.mp4', '.mkv', '.webm', '.mp3', '.m4a']) {
              const candidate = path.join(parsedTarget.dir, `${parsedTarget.name}${ext}`);
              if (fs.existsSync(candidate)) {
                resolvedPath = candidate;
                break;
              }
            }
          }
          if (!resolvedPath || !fs.existsSync(resolvedPath)) {
            callbacks.onError(
              new Error(
                stderrBuf.trim() ||
                  'Download finished without creating a valid output file on disk. The link may not be a downloadable video.'
              )
            );
            return;
          }
          let size = 0;
          try {
            size = fs.statSync(resolvedPath).size;
          } catch {
            size = 0;
          }
          if (size <= 0) {
            callbacks.onError(new Error('Output file is empty (0 bytes). Please retry the download.'));
            return;
          }
          callbacks.onComplete(resolvedPath, size);
        } else {
          callbacks.onError(new Error(stderrBuf.trim() || `yt-dlp failed with exit code ${code}`));
        }
      });
    };

    spawnAttempt();

    const killTree = () => {
      if (!child || !child.pid) return;
      try {
        spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
      } catch {
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
    };

    return {
      pause: () => {
        stoppedByUser = true;
        isCancelled = false;
        stopDiskPoll();
        killTree();
      },
      cancel: () => {
        stoppedByUser = true;
        isCancelled = true;
        stopDiskPoll();
        killTree();
      },
    };
  }

  async searchMedia(
    query: string,
    source: DiscoverSource = 'all',
    limit = 16
  ): Promise<SearchResultItem[]> {
    const trimmed = query.trim();
    if (!trimmed) return [];

    // Direct URL pasted into Discover search box
    if (/^https?:\/\//i.test(trimmed)) {
      const info = await this.analyzeUrl(trimmed);
      if (info.isPlaylist && info.playlistItems) {
        return info.playlistItems.slice(0, limit).map((item) => ({
          id: item.id,
          title: item.title,
          url: item.url,
          thumbnail: item.thumbnail || info.thumbnail,
          channel: item.uploader || info.uploader,
          duration: item.duration,
          isPlaylist: false,
          source: info.extractor || 'Playlist',
        }));
      }
      return [
        {
          id: trimmed,
          title: info.title,
          url: info.url,
          thumbnail: info.thumbnail,
          channel: info.uploader,
          duration: info.duration,
          isPlaylist: false,
          source: info.extractor || 'Web',
        },
      ];
    }

    if (source === 'facebook' || source === 'instagram' || source === 'tiktok') {
      const label = source.charAt(0).toUpperCase() + source.slice(1);
      throw {
        code: 'SOURCE_SEARCH_UNSUPPORTED',
        titleAr: `البحث المباشر غير متاح لموقع ${label}`,
        titleEn: `Keyword search is not supported on ${label}`,
        messageAr: `موقع ${label} يتطلب تسجيل الدخول ولا يدعم البحث بالكلمات المفتاحية عبر yt-dlp. يمكنك لصق رابط عام مباشر من ${label} في خانة البحث أو فتحه من المتصفح المدمج.`,
        messageEn: `${label} requires login for search and does not support keyword search via yt-dlp. Paste a direct public ${label} link here or open it in the built-in Browser.`,
        suggestionAr: 'جرّب البحث في تبويب YouTube أو الصق رابط الفيديو مباشرة.',
        suggestionEn: 'Search in the YouTube tab or paste a direct video URL.',
      };
    }

    const searchPrefix = source === 'playlist' ? `${trimmed} playlist` : trimmed;
    const count = Math.max(8, Math.min(60, limit));
    try {
      const raw = await this.runYtdlpJson([
        '--dump-single-json',
        '--flat-playlist',
        '--no-warnings',
        `ytsearch${count}:${searchPrefix}`,
      ]);
      const entries: any[] = Array.isArray(raw?.entries) ? raw.entries : [];
      return entries
        .filter((e) => e && (e.id || e.url))
        .map((e) => {
          const vidId = String(e.id || '');
          const url =
            e.webpage_url ||
            (e.url && /^https?:\/\//i.test(e.url)
              ? e.url
              : vidId
                ? `https://www.youtube.com/watch?v=${vidId}`
                : '');
          const thumb =
            e.thumbnails?.[e.thumbnails.length - 1]?.url ||
            e.thumbnail ||
            (vidId ? `https://i.ytimg.com/vi/${vidId}/hqdefault.jpg` : undefined);
          return {
            id: vidId || url,
            title: e.title || 'Video',
            url,
            thumbnail: thumb,
            channel: e.channel || e.uploader || '',
            duration: typeof e.duration === 'number' ? e.duration : undefined,
            viewCount: typeof e.view_count === 'number' ? e.view_count : undefined,
            isPlaylist: e._type === 'playlist',
            source: 'YouTube',
          };
        })
        .filter((item) => Boolean(item.url));
    } catch (err) {
      throw mapToFriendlyError(err);
    }
  }

  async getRelatedMedia(videoUrl: string, title: string): Promise<SearchResultItem[]> {
    // Try YouTube Mix playlist (RD<videoId>) first; fall back to ytsearch on title
    try {
      const u = new URL(videoUrl);
      const vid = u.searchParams.get('v');
      if (vid && (u.hostname.includes('youtube.com') || u.hostname.includes('youtu.be'))) {
        const mixUrl = `https://www.youtube.com/watch?v=${vid}&list=RD${vid}`;
        const raw = await this.runYtdlpJson([
          '--dump-single-json',
          '--flat-playlist',
          '--playlist-end',
          '12',
          '--no-warnings',
          mixUrl,
        ]);
        const entries: any[] = Array.isArray(raw?.entries) ? raw.entries : [];
        const items = entries
          .filter((e) => e && e.id && e.id !== vid)
          .slice(0, 10)
          .map((e) => ({
            id: String(e.id),
            title: e.title || 'Related Video',
            url: `https://www.youtube.com/watch?v=${e.id}`,
            thumbnail:
              e.thumbnails?.[e.thumbnails.length - 1]?.url ||
              `https://i.ytimg.com/vi/${e.id}/hqdefault.jpg`,
            channel: e.channel || e.uploader || '',
            duration: typeof e.duration === 'number' ? e.duration : undefined,
            viewCount: typeof e.view_count === 'number' ? e.view_count : undefined,
            source: 'YouTube',
          }));
        if (items.length > 0) return items;
      }
    } catch {
      // fallback to title search
    }
    try {
      const q = (title || '').split(/[-|()[\]]/)[0].trim() || title;
      if (!q) return [];
      const results = await this.searchMedia(q, 'youtube', 8);
      return results.filter((r) => r.url !== videoUrl).slice(0, 8);
    } catch {
      return [];
    }
  }

  getVersion(): Promise<string> {
    return new Promise((resolve) => {
      const child = spawn(this.paths.ytdlpPath, ['--version'], { windowsHide: true });
      let out = '';
      child.stdout.on('data', (d) => (out += d.toString('utf-8')));
      child.on('error', () => resolve('unknown'));
      child.on('close', () => resolve(out.trim() || 'unknown'));
    });
  }

  updateYtdlp(): Promise<{ ok: boolean; output: string; version: string }> {
    return new Promise((resolve) => {
      const child = spawn(this.paths.ytdlpPath, ['-U'], { windowsHide: true });
      let out = '';
      child.stdout.on('data', (d) => (out += d.toString('utf-8')));
      child.stderr.on('data', (d) => (out += d.toString('utf-8')));
      child.on('error', async (err) => {
        resolve({ ok: false, output: String(err), version: await this.getVersion() });
      });
      child.on('close', async (code) => {
        const version = await this.getVersion();
        resolve({ ok: code === 0, output: out.trim(), version });
      });
    });
  }
}
