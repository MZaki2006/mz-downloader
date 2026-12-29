import { useEffect, useRef, useState } from 'react';
import type { DownloadTask } from '@mz/shared';

export interface SmoothDisplayMetrics {
  downloadedBytes: number;
  totalBytes: number;
  totalIsApproximate: boolean;
  progress: number;
  speedBytesPerSec: number;
  etaSeconds: number;
}

/**
 * Honest smooth progress display:
 * - Never fabricates bytes ahead of real downloadedBytes reported by the service
 * - Never allows downloadedBytes > totalBytes
 * - Caps percent at 99.0% while downloading, 99.5% while merging/converting, and 100% ONLY when completed
 * - Freezes/snaps immediately on pause, cancel, fail, or complete
 */
export function useSmoothProgress(task: DownloadTask | null): SmoothDisplayMetrics {
  const targetRef = useRef({
    bytes: 0,
    total: 0,
    approx: false,
    speed: 0,
    eta: 0,
    status: '' as string,
  });
  const displayedBytesRef = useRef(0);

  const computeSnapshot = (
    dlBytes: number,
    totBytes: number,
    approx: boolean,
    speed: number,
    eta: number,
    status: string,
    rawProgress: number
  ): SmoothDisplayMetrics => {
    const safeTotal = totBytes > 0 ? Math.max(totBytes, dlBytes) : 0;
    const safeDl = safeTotal > 0 ? Math.min(dlBytes, safeTotal) : dlBytes;
    let pct = 0;
    if (status === 'completed') {
      pct = 100;
    } else if (status === 'merging') {
      pct = safeTotal > 0 ? 99.5 : Math.min(99.5, rawProgress || 99.5);
    } else if (safeTotal > 0 && safeDl > 0) {
      pct = Math.min(99.0, (safeDl / safeTotal) * 100);
    } else if (status === 'paused' || status === 'cancelled' || status === 'failed') {
      pct = Math.min(99.0, rawProgress || 0);
    }

    let safeEta = 0;
    if (status === 'downloading' && safeTotal > safeDl && speed > 0) {
      safeEta = Math.max(1, Math.round((safeTotal - safeDl) / speed));
    } else if (status === 'downloading' && safeTotal > 0 && eta > 0) {
      safeEta = eta;
    }

    return {
      downloadedBytes: safeDl,
      totalBytes: safeTotal,
      totalIsApproximate: approx,
      progress: pct,
      speedBytesPerSec: status === 'downloading' ? speed : 0,
      etaSeconds: safeEta,
    };
  };

  const [display, setDisplay] = useState<SmoothDisplayMetrics>(() =>
    computeSnapshot(
      task?.downloadedBytes || 0,
      task?.totalBytes || 0,
      Boolean(task?.totalIsApproximate),
      task?.speedBytesPerSec || 0,
      task?.etaSeconds || 0,
      task?.status || '',
      task?.progress || 0
    )
  );

  useEffect(() => {
    if (!task) return;
    const incomingBytes = Math.max(0, task.downloadedBytes || 0);
    const incomingTotal = Math.max(0, task.totalBytes || 0);
    const incomingApprox = Boolean(task.totalIsApproximate);
    const incomingSpeed = Math.max(0, task.speedBytesPerSec || 0);
    const incomingEta = Math.max(0, task.etaSeconds || 0);

    targetRef.current = {
      bytes: incomingBytes,
      total: incomingTotal,
      approx: incomingApprox,
      speed: incomingSpeed,
      eta: incomingEta,
      status: task.status,
    };

    // Snap immediately when not actively downloading or when real bytes dropped (e.g. retry)
    if (task.status !== 'downloading' || incomingBytes < displayedBytesRef.current) {
      displayedBytesRef.current = incomingBytes;
      setDisplay(
        computeSnapshot(
          incomingBytes,
          incomingTotal,
          incomingApprox,
          incomingSpeed,
          incomingEta,
          task.status,
          task.progress || 0
        )
      );
      return;
    }

    // Never exceed real downloadedBytes
    if (displayedBytesRef.current > incomingBytes) {
      displayedBytesRef.current = incomingBytes;
    }
    setDisplay(
      computeSnapshot(
        displayedBytesRef.current,
        incomingTotal,
        incomingApprox,
        incomingSpeed,
        incomingEta,
        task.status,
        task.progress || 0
      )
    );
  }, [
    task?.id,
    task?.status,
    task?.downloadedBytes,
    task?.totalBytes,
    task?.totalIsApproximate,
    task?.speedBytesPerSec,
    task?.progress,
    task?.etaSeconds,
  ]);

  useEffect(() => {
    if (!task || task.status !== 'downloading') return;

    const timer = setInterval(() => {
      const r = targetRef.current;
      if (r.status !== 'downloading') return;
      const diff = r.bytes - displayedBytesRef.current;
      if (diff <= 0) {
        if (displayedBytesRef.current !== r.bytes) {
          displayedBytesRef.current = r.bytes;
          setDisplay(computeSnapshot(r.bytes, r.total, r.approx, r.speed, r.eta, r.status, 0));
        }
        return;
      }
      // Ease smoothly ONLY toward the real downloadedBytes (never past r.bytes!)
      const step = diff < 4096 ? diff : Math.ceil(diff * 0.35);
      displayedBytesRef.current = Math.min(r.bytes, displayedBytesRef.current + step);
      setDisplay(
        computeSnapshot(
          displayedBytesRef.current,
          r.total,
          r.approx,
          r.speed,
          r.eta,
          r.status,
          0
        )
      );
    }, 60);

    return () => clearInterval(timer);
  }, [task?.id, task?.status]);

  return display;
}
