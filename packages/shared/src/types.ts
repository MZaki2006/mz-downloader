export type Language = 'ar' | 'en';

export type DownloadMode = 'video' | 'audio' | 'direct';

export type AudioFormat = 'mp3' | 'm4a';

export type AudioBitrate = 128 | 192 | 256 | 320;

export type DownloadCategory =
  | 'Videos'
  | 'Music'
  | 'Documents'
  | 'Programs'
  | 'Compressed'
  | 'Images'
  | 'Other'
  | string;

export type DownloadStatus =
  | 'queued'
  | 'analyzing'
  | 'downloading'
  | 'merging'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface VideoFormatOption {
  id: string;            // yt-dlp format selector, e.g. "bestvideo[height<=1080]+bestaudio/best" or exact format_id
  formatId: string;      // exact yt-dlp video format_id or "best"
  label: string;         // e.g. "1080p60", "4K (2160p)", "Best Quality"
  height: number;
  width?: number;
  fps?: number;
  ext: string;           // mp4, webm, mkv
  vcodec?: string;
  acodec?: string;
  hasAudio: boolean;
  needsMerge: boolean;
  filesizeBytes?: number;
  filesizeApprox?: number;
  isEstimatedSize?: boolean;
  tbr?: number;
  isBest?: boolean;
}

export interface AudioFormatOption {
  format: AudioFormat;
  bitrate: AudioBitrate;
  label: string;
  estimatedBytes?: number;
  isEstimatedSize?: boolean;
}

export interface PlaylistEntry {
  id: string;
  index: number;
  title: string;
  url: string;
  duration?: number;
  thumbnail?: string;
  uploader?: string;
  selected?: boolean;
}

export interface MediaAnalysisResult {
  url: string;
  isPlaylist: boolean;
  isDirectFile: boolean;
  title: string;
  uploader?: string;
  duration?: number;
  thumbnail?: string;
  extractor?: string;
  webpageUrl?: string;
  videoFormats: VideoFormatOption[];
  audioOptions: AudioFormatOption[];
  playlistItems?: PlaylistEntry[];
  directFileInfo?: {
    filename: string;
    contentLength?: number;
    contentType?: string;
    acceptRanges: boolean;
    category: DownloadCategory;
  };
}

export interface FriendlyError {
  code: string;
  titleAr: string;
  titleEn: string;
  messageAr: string;
  messageEn: string;
  suggestionAr: string;
  suggestionEn: string;
  technicalDetails?: string;
}

export interface DownloadRequest {
  url: string;
  mode: DownloadMode;
  title?: string;
  thumbnail?: string;
  sourceSite?: string;
  // Video options
  videoFormatId?: string;
  videoQualityLabel?: string;
  preferredContainer?: 'mp4' | 'mkv';
  duration?: number;
  estimatedTotalBytes?: number;
  // Audio options
  audioFormat?: AudioFormat;
  audioBitrate?: AudioBitrate;
  embedMetadata?: boolean;
  // Direct file options
  filename?: string;
  headers?: Record<string, string>;
  description?: string;
  startPaused?: boolean;
  overwriteExisting?: boolean;
  verifyPdfMagic?: boolean;
  // Target
  destinationDir?: string;
  category?: DownloadCategory;
}

export interface SegmentState {
  index: number;
  start: number;
  end: number;
  downloaded: number;
  completed: boolean;
}

export interface DownloadTask {
  id: string;
  url: string;
  mode: DownloadMode;
  title: string;
  filename: string;
  thumbnail?: string;
  sourceSite?: string;
  category: DownloadCategory;
  destinationDir: string;
  outputPath?: string;
  tempPath?: string;
  status: DownloadStatus;
  stage?: 'video' | 'audio' | 'merging' | 'converting' | 'direct' | 'reconnecting';
  progress: number;          // 0..100
  downloadedBytes: number;
  totalBytes: number;
  totalIsApproximate?: boolean;
  speedBytesPerSec: number;
  averageSpeedBytesPerSec?: number;
  elapsedSeconds?: number;
  etaSeconds: number;
  duration?: number;
  connections: number;
  supportsResume: boolean;
  // Options preserved for resume/retry
  videoFormatId?: string;
  videoQualityLabel?: string;
  audioFormat?: AudioFormat;
  audioBitrate?: AudioBitrate;
  headers?: Record<string, string>;
  description?: string;
  verifyPdfMagic?: boolean;
  overwriteExisting?: boolean;
  // Metadata
  createdAt: number;
  startedAt?: number;
  completedAt?: number;
  error?: FriendlyError;
}

export interface HistoryEntry {
  id: string;
  url: string;
  mode: DownloadMode;
  title: string;
  filename: string;
  outputPath: string;
  thumbnail?: string;
  sourceSite?: string;
  category: DownloadCategory;
  totalBytes: number;
  qualityLabel?: string;
  completedAt: number;
}

export interface CategoryFolders {
  Videos: string;
  Music: string;
  Documents: string;
  Programs: string;
  Compressed: string;
  Images: string;
  Other: string;
  [customCategory: string]: string;
}

export interface InterceptRequest {
  url: string;
  filename?: string;
  mimeType?: string;
  sizeBytes?: number;
  referrer?: string;
  cookies?: string;
  userAgent?: string;
  isPdfPrompt?: boolean;
  mode?: DownloadMode;
}

export interface WindowBounds {
  width: number;
  height: number;
  x?: number;
  y?: number;
  maximized?: boolean;
}

export interface SearchResultItem {
  id: string;
  title: string;
  url: string;
  thumbnail?: string;
  channel?: string;
  duration?: number;
  viewCount?: number;
  isPlaylist?: boolean;
  source: string;
}

export type DiscoverSource = 'all' | 'youtube' | 'playlist' | 'tiktok' | 'instagram' | 'facebook';

export interface BrowserBookmark {
  id: string;
  title: string;
  url: string;
  createdAt: number;
}

export interface BrowserHistoryItem {
  id: string;
  title: string;
  url: string;
  visitedAt: number;
}

export interface DetectedBrowserMedia {
  id: string;
  url: string;
  title: string;
  mimeType?: string;
  sizeBytes?: number;
  isPageMedia?: boolean;
  detectedAt: number;
}

export interface HostProfile {
  host: string;
  maxStableConns: number;
  observedSpeedBps: number;
  lastUpdated: number;
  sampleCount: number;
}

export interface AppSettings {
  language: Language;
  defaultDownloadDir: string;
  categoryFolders: CategoryFolders;
  autoSortCategories: boolean;
  defaultVideoQuality: 'best' | '2160' | '1440' | '1080' | '720' | '480' | '360';
  defaultAudioFormat: AudioFormat;
  defaultAudioBitrate: AudioBitrate;
  maxConcurrentDownloads: number;
  connectionsPerFile: number;
  speedLimitKBps: number; // 0 = unlimited
  notifyOnComplete: boolean;
  autoOpenDownloadWindow: boolean;
  mainWindowBounds?: WindowBounds;
  downloadWindowBounds?: WindowBounds;
  startWithWindows: boolean;
  startMinimizedToTray: boolean;
  clipboardMonitoring: boolean;
  interceptBrowserDownloads: boolean;
  skipDownloadInfoDialog: boolean;
  pdfAutoDetect: boolean;
  interceptMinSizeKB: number;
  interceptExcludedSites: string[];
  interceptExcludedExtensions: string[];
  sitePdfActions: Record<string, 'ask' | 'download' | 'browser'>;
  lastUsedDownloadDir?: string;
  adBlockEnabled: boolean;
  adBlockAllowlist: string[];
  browserMobileUA: boolean;
  firstRunCompleted: boolean;
  apiPort: number;
  apiToken: string;
}

export const DEFAULT_API_PORT = 45731;

export const DESIGN_TOKENS = {
  colors: {
    bgPrimary: '#0B0F17',
    bgSecondary: '#111827',
    bgElevated: '#182235',
    bgHover: '#1F2C44',
    border: '#24314A',
    textPrimary: '#F3F6FC',
    textSecondary: '#94A3B8',
    textMuted: '#64748B',
    accent: '#3B82F6',
    accentHover: '#2563EB',
    accentGlow: 'rgba(59, 130, 246, 0.25)',
    success: '#10B981',
    warning: '#F59E0B',
    danger: '#EF4444',
    purple: '#8B5CF6',
  },
  radius: {
    sm: '8px',
    md: '12px',
    lg: '16px',
    full: '9999px',
  },
} as const;
