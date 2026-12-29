import { useEffect, useRef, useState } from 'react';
import type { DownloadTask } from '@mz/shared';

export interface SmoothDisplayMetrics {
  downloadedBytes: number;
  totalBytes: number;
  progress: number;
  speedBytesPerSec: number;
  etaSeconds: number;
}

/**
 * Smoothly interpolates displayed download bytes between real backend measurements
 * every 60ms while actively downloading:
 * - Never runs far ahead of real downloaded bytes
 * - Never exceeds 99.5% before real disk-verified completion
 * - Never jumps backwards (monotonic)
 * - Stops advancing if stalled (>2.5s without real bytes)
 * - Zero CPU when paused/completed/idle
 */
export function useSmoothProgress(task: DownloadTask | null): SmoothDisplayMetrics {
  const realRef = useRef({
    bytes: 0,
    total: 0,
    speed: 0,
    eta: 0,
    lastRealTs: Date.now(),
    status: '' as string,
  });
  const displayedBytesRef = useRef(0);

  const [display, setDisplay] = useState<SmoothDisplayMetrics>(() => ({
    downloadedBytes: task?.downloadedBytes || 0,
    totalBytes: task?.totalBytes || 0,
    progress: task?.progress || 0,
    speedBytesPerSec: task?.speedBytesPerSec || 0,
    etaSeconds: task?.etaSeconds || 0,
  }));

  useEffect(() => {
    if (!task) return;
    const prev = realRef.current;
    const incomingBytes = task.downloadedBytes || 0;
    const incomingTotal = task.totalBytes || 0;
    const incomingSpeed = task.speedBytesPerSec || 0;

    if (incomingBytes > prev.bytes || task.status !== prev.status) {
      prev.lastRealTs = Date.now();
    }
    prev.bytes = incomingBytes;
    prev.total = incomingTotal;
    prev.speed = incomingSpeed;
    prev.eta = task.etaSeconds || 0;
    prev.status = task.status;

    if (task.status !== 'downloading') {
      displayedBytesRef.current = incomingBytes;
      setDisplay({
        downloadedBytes: incomingBytes,
        totalBytes: incomingTotal,
        progress: task.progress || 0,
        speedBytesPerSec: incomingSpeed,
        etaSeconds: task.etaSeconds || 0,
      });
      return;
    }

    // Never jump backwards; if real bytes caught up or passed displayed, catch up smoothly
    if (incomingBytes > displayedBytesRef.current) {
      displayedBytesRef.current = incomingBytes;
    }
    const pct =
      incomingTotal > 0 ? Math.min(99.5, (displayedBytesRef.current / incomingTotal) * 100) : 0;
    setDisplay({
      downloadedBytes: displayedBytesRef.current,
      totalBytes: incomingTotal,
      progress: pct,
      speedBytesPerSec: incomingSpeed,
      etaSeconds:
        incomingSpeed > 0 && incomingTotal > displayedBytesRef.current
          ? Math.max(1, Math.round((incomingTotal - displayedBytesRef.current) / incomingSpeed))
          : task.etaSeconds || 0,
    });
  }, [
    task?.id,
    task?.status,
    task?.downloadedBytes,
    task?.totalBytes,
    task?.speedBytesPerSec,
    task?.progress,
    task?.etaSeconds,
  ]);

  useEffect(() => {
    if (!task || task.status !== 'downloading') return;

    let lastTick = Date.now();
    const timer = setInterval(() => {
      const now = Date.now();
      const dt = Math.min(0.25, Math.max(0.02, (now - lastTick) / 1000));
      lastTick = now;

      const r = realRef.current;
      if (r.status !== 'downloading') return;
      if (r.speed <= 0) return;

      // Stall guard: stop advancing if no real progress arrived in the last 2.5 seconds
      if (now - r.lastRealTs > 2500) return;

      const maxAhead = Math.max(256 * 1024, r.speed * 1.15);
      const ceilingByReal = r.bytes + maxAhead;
      const ceilingByTotal = r.total > 0 ? Math.floor(r.total * 0.995) : Infinity;
      const cap = Math.min(ceilingByReal, ceilingByTotal);

      let nextBytes = displayedBytesRef.current + r.speed * dt;
      if (nextBytes > cap) nextBytes = Math.max(displayedBytesRef.current, cap);
      if (r.bytes > nextBytes) nextBytes = r.bytes;

      displayedBytesRef.current = Math.round(nextBytes);
      const pct = r.total > 0 ? Math.min(99.5, (displayedBytesRef.current / r.total) * 100) : 0;
      const eta =
        r.speed > 0 && r.total > displayedBytesRef.current
          ? Math.max(1, Math.round((r.total - displayedBytesRef.current) / r.speed))
          : r.eta;

      setDisplay({
        downloadedBytes: displayedBytesRef.current,
        totalBytes: r.total,
        progress: pct,
        speedBytesPerSec: r.speed,
        etaSeconds: eta,
      });
    }, 60);

    return () => clearInterval(timer);
  }, [task?.id, task?.status]);

  return display;
}
