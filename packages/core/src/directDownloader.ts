import * as fs from 'fs';
import * as path from 'path';
import * as http from 'http';
import * as https from 'https';
import { DownloadTask, SegmentState } from '@mz/shared';
import { ensureDir, ensureUniqueFilePath } from './paths';
import { probeDirectFile } from './ytdlpEngine';

interface DirectResumeState {
  url: string;
  finalPath: string;
  partPath: string;
  totalBytes: number;
  supportsResume: boolean;
  segments: SegmentState[];
}

export class DirectDownloader {
  startDownload(
    task: DownloadTask,
    connections: number,
    speedLimitKBps: number,
    callbacks: {
      onProgress: (patch: Partial<DownloadTask>) => void;
      onComplete: (outputPath: string, totalBytes: number) => void;
      onError: (err: unknown) => void;
    }
  ): { pause: () => void; cancel: () => void } {
    let paused = false;
    let cancelled = false;
    const activeRequests = new Set<http.ClientRequest>();
    let fd: number | null = null;
    let state: DirectResumeState | null = null;
    let stateFilePath = '';
    let speedTimer: NodeJS.Timeout | null = null;

    const cleanupTimersAndFd = () => {
      if (speedTimer) {
        clearInterval(speedTimer);
        speedTimer = null;
      }
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
        fd = null;
      }
    };

    const saveState = () => {
      if (!state || !stateFilePath) return;
      try {
        fs.writeFileSync(stateFilePath, JSON.stringify(state, null, 2), 'utf-8');
      } catch {
        // ignore
      }
    };

    const abortAll = () => {
      for (const req of activeRequests) {
        try {
          req.destroy();
        } catch {
          // ignore
        }
      }
      activeRequests.clear();
    };

    const run = async () => {
      try {
        ensureDir(task.destinationDir);

        // Check if we have an existing resume state for this task
        const existingStatePath = task.tempPath ? `${task.tempPath}.mzstate.json` : '';
        if (existingStatePath && fs.existsSync(existingStatePath)) {
          try {
            const loaded = JSON.parse(fs.readFileSync(existingStatePath, 'utf-8')) as DirectResumeState;
            if (loaded && loaded.partPath && fs.existsSync(loaded.partPath)) {
              state = loaded;
              stateFilePath = existingStatePath;
            }
          } catch {
            state = null;
          }
        }

        if (!state) {
          const probe = await probeDirectFile(task.url, task.headers);
          const finalPath =
            task.outputPath ||
            ensureUniqueFilePath(task.destinationDir, task.filename || probe.filename || 'download');
          const partPath = `${finalPath}.mzpart`;
          stateFilePath = `${partPath}.mzstate.json`;

          const totalBytes = probe.contentLength || 0;
          const supportsResume = probe.acceptRanges && totalBytes > 0;
          const numConns =
            supportsResume && totalBytes >= 512 * 1024 ? Math.max(1, Math.min(connections, 16)) : 1;

          const segments: SegmentState[] = [];
          if (numConns > 1) {
            const chunkSize = Math.floor(totalBytes / numConns);
            for (let i = 0; i < numConns; i++) {
              const start = i * chunkSize;
              const end = i === numConns - 1 ? totalBytes - 1 : (i + 1) * chunkSize - 1;
              segments.push({ index: i, start, end, downloaded: 0, completed: false });
            }
          } else {
            segments.push({
              index: 0,
              start: 0,
              end: totalBytes > 0 ? totalBytes - 1 : -1,
              downloaded: 0,
              completed: false,
            });
          }

          state = {
            url: probe.finalUrl || task.url,
            finalPath,
            partPath,
            totalBytes,
            supportsResume,
            segments,
          };

          // Create empty part file on the SAME drive as destinationDir
          fs.writeFileSync(partPath, Buffer.alloc(0));
          saveState();
        }

        const currentState = state;
        callbacks.onProgress({
          outputPath: currentState.finalPath,
          tempPath: currentState.partPath,
          filename: path.basename(currentState.finalPath),
          totalBytes: currentState.totalBytes,
          supportsResume: currentState.supportsResume,
          connections: currentState.segments.length,
          status: 'downloading',
        });

        fd = fs.openSync(currentState.partPath, 'r+');

        let bytesThisSecond = 0;
        let lastBytes = currentState.segments.reduce((sum, s) => sum + s.downloaded, 0);
        let lastTick = Date.now();

        // Simple token bucket for optional speed limit
        let allowedBytes = speedLimitKBps > 0 ? speedLimitKBps * 1024 : Infinity;
        const speedTickInterval = 120;
        let smoothedSpeed = 0;
        let tickCount = 0;

        speedTimer = setInterval(() => {
          if (paused || cancelled) return;
          const now = Date.now();
          const dt = Math.max(0.05, (now - lastTick) / 1000);
          const totalDownloaded = currentState.segments.reduce((sum, s) => sum + s.downloaded, 0);
          const delta = Math.max(0, totalDownloaded - lastBytes);
          const rawSpeed = delta / dt;
          smoothedSpeed = smoothedSpeed === 0 ? rawSpeed : smoothedSpeed * 0.72 + rawSpeed * 0.28;
          lastBytes = totalDownloaded;
          lastTick = now;
          bytesThisSecond = 0;
          allowedBytes = speedLimitKBps > 0 ? (speedLimitKBps * 1024 * speedTickInterval) / 1000 : Infinity;

          const total = currentState.totalBytes;
          const progress = total > 0 ? Math.min(99.9, (totalDownloaded / total) * 100) : 0;
          const eta = smoothedSpeed > 0 && total > 0 ? Math.max(0, Math.round((total - totalDownloaded) / smoothedSpeed)) : 0;

          callbacks.onProgress({
            downloadedBytes: totalDownloaded,
            totalBytes: total,
            progress,
            speedBytesPerSec: Math.round(smoothedSpeed),
            etaSeconds: eta,
          });

          tickCount++;
          if (tickCount % 16 === 0) {
            saveState();
          }
        }, speedTickInterval);

        const downloadSegment = (seg: SegmentState): Promise<void> => {
          return new Promise((resolve, reject) => {
            if (seg.completed) {
              resolve();
              return;
            }
            const startOffset = seg.start + seg.downloaded;
            if (seg.end >= 0 && startOffset > seg.end) {
              seg.completed = true;
              resolve();
              return;
            }

            const fetchSeg = (targetUrl: string, redirectsLeft: number) => {
              if (paused || cancelled) {
                resolve();
                return;
              }
              const parsed = new URL(targetUrl);
              const mod = parsed.protocol === 'https:' ? https : http;
              const reqHeaders: Record<string, string> = {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) MZDownloader/1.0',
                ...(task.headers || {}),
              };
              if (currentState.supportsResume && seg.end >= 0) {
                reqHeaders['Range'] = `bytes=${startOffset}-${seg.end}`;
              }

              const req = mod.get(targetUrl, { headers: reqHeaders, timeout: 25000 }, (res) => {
                const status = res.statusCode || 0;
                if (status >= 300 && status < 400 && res.headers.location && redirectsLeft > 0) {
                  res.resume();
                  const nextUrl = new URL(res.headers.location, targetUrl).toString();
                  fetchSeg(nextUrl, redirectsLeft - 1);
                  return;
                }

                if (status < 200 || status >= 300) {
                  res.resume();
                  reject(new Error(`HTTP ${status} while downloading file`));
                  return;
                }

                // If server ignored Range and returned full 200 for single segment, reset downloaded to 0
                if (status === 200 && seg.downloaded > 0 && currentState.segments.length === 1) {
                  seg.downloaded = 0;
                }

                // If totalBytes was unknown, try reading content-length
                if (currentState.totalBytes === 0 && res.headers['content-length']) {
                  const cl = parseInt(String(res.headers['content-length']), 10);
                  if (Number.isFinite(cl) && cl > 0) {
                    currentState.totalBytes = cl;
                    seg.end = cl - 1;
                  }
                }

                let writePos = seg.start + seg.downloaded;

                res.on('data', (chunk: Buffer) => {
                  if (paused || cancelled) {
                    res.destroy();
                    return;
                  }
                  if (fd === null) return;
                  try {
                    fs.writeSync(fd, chunk, 0, chunk.length, writePos);
                    writePos += chunk.length;
                    seg.downloaded += chunk.length;
                    bytesThisSecond += chunk.length;

                    if (speedLimitKBps > 0 && bytesThisSecond >= allowedBytes) {
                      res.pause();
                      setTimeout(() => {
                        if (!paused && !cancelled) res.resume();
                      }, 150);
                    }
                  } catch (writeErr) {
                    res.destroy();
                    reject(writeErr);
                  }
                });

                res.on('end', () => {
                  activeRequests.delete(req);
                  if (paused || cancelled) {
                    resolve();
                    return;
                  }
                  seg.completed = true;
                  saveState();
                  resolve();
                });

                res.on('error', (err) => {
                  activeRequests.delete(req);
                  if (paused || cancelled) {
                    resolve();
                    return;
                  }
                  reject(err);
                });
              });

              activeRequests.add(req);
              req.on('timeout', () => {
                req.destroy(new Error('Connection timed out'));
              });
              req.on('error', (err) => {
                activeRequests.delete(req);
                if (paused || cancelled) {
                  resolve();
                  return;
                }
                reject(err);
              });
            };

            fetchSeg(currentState.url, 5);
          });
        };

        await Promise.all(currentState.segments.map((s) => downloadSegment(s)));

        if (paused) {
          saveState();
          cleanupTimersAndFd();
          return;
        }

        if (cancelled) {
          cleanupTimersAndFd();
          try {
            if (fs.existsSync(currentState.partPath)) fs.unlinkSync(currentState.partPath);
            if (fs.existsSync(stateFilePath)) fs.unlinkSync(stateFilePath);
          } catch {
            // ignore
          }
          return;
        }

        // Completed! Verify PDF magic bytes if this is a PDF download (never save an HTML login page as .pdf!)
        cleanupTimersAndFd();
        const isPdfExpected =
          Boolean(task.verifyPdfMagic) || currentState.finalPath.toLowerCase().endsWith('.pdf');
        if (isPdfExpected && fs.existsSync(currentState.partPath)) {
          const headBuf = Buffer.alloc(16);
          const checkFd = fs.openSync(currentState.partPath, 'r');
          const bytesRead = fs.readSync(checkFd, headBuf, 0, 16, 0);
          fs.closeSync(checkFd);
          const headStr = headBuf.subarray(0, bytesRead).toString('latin1');
          if (bytesRead < 5 || !headStr.includes('%PDF-')) {
            try {
              fs.unlinkSync(currentState.partPath);
              if (fs.existsSync(stateFilePath)) fs.unlinkSync(stateFilePath);
            } catch {
              // ignore
            }
            callbacks.onError(
              new Error('INVALID_PDF_HTML: Downloaded file does not start with %PDF- magic header')
            );
            return;
          }
        }

        const finalTarget =
          !task.overwriteExisting && fs.existsSync(currentState.finalPath)
            ? ensureUniqueFilePath(
                path.dirname(currentState.finalPath),
                path.basename(currentState.finalPath)
              )
            : currentState.finalPath;
        if (task.overwriteExisting && fs.existsSync(finalTarget)) {
          try {
            fs.unlinkSync(finalTarget);
          } catch {
            // ignore
          }
        }
        fs.renameSync(currentState.partPath, finalTarget);
        try {
          if (fs.existsSync(stateFilePath)) fs.unlinkSync(stateFilePath);
        } catch {
          // ignore
        }
        const finalSize = fs.statSync(finalTarget).size;
        callbacks.onComplete(finalTarget, finalSize);
      } catch (err) {
        saveState();
        cleanupTimersAndFd();
        if (!paused && !cancelled) {
          callbacks.onError(err);
        }
      }
    };

    run();

    return {
      pause: () => {
        paused = true;
        abortAll();
        saveState();
        cleanupTimersAndFd();
      },
      cancel: () => {
        cancelled = true;
        abortAll();
        cleanupTimersAndFd();
        if (state) {
          try {
            if (fs.existsSync(state.partPath)) fs.unlinkSync(state.partPath);
            if (stateFilePath && fs.existsSync(stateFilePath)) fs.unlinkSync(stateFilePath);
          } catch {
            // ignore
          }
        }
      },
    };
  }
}
