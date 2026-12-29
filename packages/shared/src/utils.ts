import { DownloadCategory, FriendlyError } from './types';

const ILLEGAL_FILENAME_CHARS = /[<>:"/\\|?*\x00-\x1F]/g;
const RESERVED_WINDOWS_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * Cleans illegal filename characters while preserving Arabic and Unicode letters,
 * trims trailing dots/spaces (Windows requirement), and truncates safely.
 */
export function sanitizeFilename(name: string, maxLength = 140): string {
  let clean = (name || 'download')
    .replace(ILLEGAL_FILENAME_CHARS, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '');

  if (!clean) clean = 'download';
  if (RESERVED_WINDOWS_NAMES.test(clean)) {
    clean = `_${clean}`;
  }

  if (clean.length > maxLength) {
    const dotIdx = clean.lastIndexOf('.');
    if (dotIdx > 0 && clean.length - dotIdx <= 10) {
      const ext = clean.slice(dotIdx);
      const base = clean.slice(0, maxLength - ext.length).trim();
      clean = `${base}${ext}`;
    } else {
      clean = clean.slice(0, maxLength).trim();
    }
  }
  return clean;
}

const CATEGORY_EXTENSIONS: Record<string, string[]> = {
  Videos: ['mp4', 'mkv', 'webm', 'avi', 'mov', 'flv', 'wmv', 'm4v', 'ts', '3gp'],
  Music: ['mp3', 'm4a', 'wav', 'flac', 'aac', 'ogg', 'opus', 'wma'],
  Documents: ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'csv', 'rtf', 'epub', 'odt'],
  Programs: ['exe', 'msi', 'apk', 'dmg', 'deb', 'rpm', 'appimage', 'bat', 'cmd', 'ps1', 'iso'],
  Compressed: ['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'tgz'],
  Images: ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'svg', 'ico', 'tiff', 'avif'],
  Other: [],
};

export function detectCategoryFromFilename(filename: string, contentType?: string): DownloadCategory {
  const ext = (filename.split('.').pop() || '').toLowerCase().split('?')[0];
  for (const [cat, exts] of Object.entries(CATEGORY_EXTENSIONS) as [DownloadCategory, string[]][]) {
    if (exts.includes(ext)) return cat;
  }
  if (contentType) {
    const ct = contentType.toLowerCase();
    if (ct.startsWith('video/')) return 'Videos';
    if (ct.startsWith('audio/')) return 'Music';
    if (ct.includes('pdf') || ct.includes('document') || ct.startsWith('text/')) return 'Documents';
    if (ct.includes('zip') || ct.includes('rar') || ct.includes('7z') || ct.includes('gzip') || ct.includes('tar')) return 'Compressed';
    if (ct.includes('x-msdownload') || ct.includes('octet-stream')) {
      if (ext === 'exe' || ext === 'msi') return 'Programs';
    }
  }
  return 'Other';
}

export function formatBytes(bytes?: number, isEstimate = false): string {
  if (!bytes || bytes <= 0 || !Number.isFinite(bytes)) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  const formatted = idx === 0 ? `${Math.round(val)} B` : `${val.toFixed(1)} ${units[idx]}`;
  return isEstimate ? `~${formatted}` : formatted;
}

export function formatSpeed(bytesPerSec?: number): string {
  if (!bytesPerSec || bytesPerSec <= 0 || !Number.isFinite(bytesPerSec)) return '0 B/s';
  return `${formatBytes(bytesPerSec)}/s`;
}

export function formatDuration(seconds?: number): string {
  if (!seconds || seconds <= 0 || !Number.isFinite(seconds)) return '--:--';
  const s = Math.floor(seconds);
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function isValidHttpUrl(input: string): boolean {
  try {
    const u = new URL(input.trim());
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

export function looksLikeDirectFileUrl(urlStr: string): boolean {
  try {
    const u = new URL(urlStr);
    const pathname = u.pathname.toLowerCase();
    const directExts = [
      '.zip', '.rar', '.7z', '.tar', '.gz', '.exe', '.msi', '.iso', '.apk',
      '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
      '.mp4', '.mkv', '.webm', '.avi', '.mov', '.mp3', '.m4a', '.flac', '.wav',
      '.bin', '.dmg', '.deb', '.rpm', '.img', '.csv', '.txt',
    ];
    return directExts.some((ext) => pathname.endsWith(ext));
  } catch {
    return false;
  }
}

/**
 * Translates raw yt-dlp, ffmpeg, or HTTP/network errors into clear, friendly Arabic & English messages.
 */
export function mapToFriendlyError(rawError: unknown): FriendlyError {
  if (rawError && typeof rawError === 'object' && 'titleAr' in rawError && 'messageAr' in rawError) {
    return rawError as FriendlyError;
  }
  const raw = rawError instanceof Error ? rawError.message : String(rawError || 'Unknown error');
  const lower = raw.toLowerCase();

  if (lower.includes('invalid_pdf_html') || lower.includes('not a valid pdf')) {
    return {
      code: 'INVALID_PDF_LOGIN',
      titleAr: 'الملف المحمّل ليس PDF صالحاً',
      titleEn: 'Downloaded File Is Not a Valid PDF',
      messageAr: 'الموقع أعاد صفحة تسجيل دخول أو صفحة ويب (HTML) بدلاً من ملف PDF الحقيقي، لذلك تم إلغاء الحفظ.',
      messageEn: 'The server returned a login or HTML webpage instead of a real PDF file, so it was not saved as a PDF.',
      suggestionAr: 'سجّل الدخول إلى الموقع في المتصفح أولاً ثم افتح ملف PDF وأعد المحاولة.',
      suggestionEn: 'Sign in to the website in your browser first, then reopen the PDF and try again.',
      technicalDetails: raw,
    };
  }

  if (lower.includes('drm') || lower.includes('widevine') || lower.includes('fairplay') || lower.includes('protected')) {
    return {
      code: 'DRM_PROTECTED',
      titleAr: 'المحتوى محمي بحقوق الرقمية (DRM)',
      titleEn: 'DRM-Protected Content',
      messageAr: 'هذا الفيديو محمي بنظام حماية رقمية (DRM) ولا يمكن تحميله.',
      messageEn: 'This video is DRM-protected and cannot be downloaded.',
      suggestionAr: 'جرب رابطاً عاماً غير محمي.',
      suggestionEn: 'Try a public, non-DRM link instead.',
      technicalDetails: raw,
    };
  }

  if (lower.includes('private video') || lower.includes('members-only') || lower.includes('sign in to confirm') || lower.includes('login required') || lower.includes('cookies')) {
    return {
      code: 'PRIVATE_OR_LOGIN',
      titleAr: 'المحتوى خاص أو يتطلب تسجيل الدخول',
      titleEn: 'Private or Login-Required Content',
      messageAr: 'هذا الرابط خاص أو مخصص للأعضاء أو يتطلب تسجيل الدخول للمشاهدة.',
      messageEn: 'This link is private, members-only, or requires signing in.',
      suggestionAr: 'تأكد من أن الفيديو عام ومتاح للجميع دون تسجيل دخول.',
      suggestionEn: 'Make sure the content is publicly accessible without signing in.',
      technicalDetails: raw,
    };
  }

  if (lower.includes('age-restricted') || lower.includes('confirm your age')) {
    return {
      code: 'AGE_RESTRICTED',
      titleAr: 'المحتوى مقيد بالعمر',
      titleEn: 'Age-Restricted Content',
      messageAr: 'هذا الفيديو مقيد بالفئة العمرية ويمنع الموقع تحميله بدون تحقق.',
      messageEn: 'This video is age-restricted by the source website.',
      suggestionAr: 'لا يمكن تحميل الفيديوهات المقيدة بالعمر مباشرة.',
      suggestionEn: 'Age-restricted videos cannot be downloaded directly.',
      technicalDetails: raw,
    };
  }

  if (lower.includes('not available in your country') || lower.includes('geo-restricted') || lower.includes('region')) {
    return {
      code: 'GEO_BLOCKED',
      titleAr: 'غير متاح في منطقتك الجغرافية',
      titleEn: 'Region-Locked Content',
      messageAr: 'الموقع يمنع الوصول إلى هذا المحتوى في بلدك.',
      messageEn: 'This content is not available in your region.',
      suggestionAr: 'هذا القيد مفروض من الموقع المصدر.',
      suggestionEn: 'This restriction is enforced by the source website.',
      technicalDetails: raw,
    };
  }

  if (lower.includes('video unavailable') || lower.includes('404') || lower.includes('not found') || lower.includes('has been removed')) {
    return {
      code: 'NOT_FOUND',
      titleAr: 'الرابط غير متاح أو تم حذفه',
      titleEn: 'Link Unavailable or Not Found',
      messageAr: 'لم يتم العثور على الفيديو أو الملف، ربما تم حذفه أو أن الرابط غير صحيح.',
      messageEn: 'The video or file could not be found. It may have been removed or the URL is incorrect.',
      suggestionAr: 'تأكد من نسخ الرابط بالكامل ثم أعد المحاولة.',
      suggestionEn: 'Check that the full URL was copied correctly and try again.',
      technicalDetails: raw,
    };
  }

  if (lower.includes('unsupported url') || lower.includes('no video formats found')) {
    return {
      code: 'UNSUPPORTED_URL',
      titleAr: 'الرابط غير مدعوم',
      titleEn: 'Unsupported Link',
      messageAr: 'لم نتمكن من العثور على فيديو أو ملف قابل للتحميل في هذا الرابط.',
      messageEn: 'No downloadable video, audio, or file was found at this URL.',
      suggestionAr: 'تأكد من الرابط، أو جرّب تحديث yt-dlp من صفحة الإعدادات.',
      suggestionEn: 'Verify the link, or try updating yt-dlp from Settings.',
      technicalDetails: raw,
    };
  }

  if (lower.includes('enotfound') || lower.includes('econnrefused') || lower.includes('etimedout') || lower.includes('network') || lower.includes('unable to download webpage') || lower.includes('timed out')) {
    return {
      code: 'NETWORK_ERROR',
      titleAr: 'تعذر الاتصال بالإنترنت أو الخادم',
      titleEn: 'Connection Error',
      messageAr: 'فشل الاتصال بالموقع بسبب انقطاع الإنترنت أو بطء استجابة الخادم.',
      messageEn: 'Could not reach the server due to a network issue or timeout.',
      suggestionAr: 'تحقق من اتصال الإنترنت ثم اضغط على "إعادة المحاولة".',
      suggestionEn: 'Check your internet connection and click Retry.',
      technicalDetails: raw,
    };
  }

  if (lower.includes('enospc') || lower.includes('no space left')) {
    return {
      code: 'DISK_FULL',
      titleAr: 'المساحة على القرص غير كافية',
      titleEn: 'Insufficient Disk Space',
      messageAr: 'لا توجد مساحة فارغة كافية على القرص لحفظ هذا التحميل.',
      messageEn: 'There is not enough free disk space on the target drive.',
      suggestionAr: 'اختر مجلد تحميل على قرص يحتوي مساحة فارغة (مثل قرص D:) وأعد المحاولة.',
      suggestionEn: 'Choose a download folder on a drive with free space (such as D:) and retry.',
      technicalDetails: raw,
    };
  }

  if (lower.includes('403') || lower.includes('forbidden') || lower.includes('401') || lower.includes('unauthorized')) {
    return {
      code: 'ACCESS_DENIED',
      titleAr: 'تم رفض الوصول للملف',
      titleEn: 'Access Denied',
      messageAr: 'الخادم رفض تحميل هذا الملف أو انتهت صلاحية الرابط المؤقت.',
      messageEn: 'The server denied access or the temporary download link expired.',
      suggestionAr: 'احصل على رابط جديد من الصفحة المصدر ثم أعد المحاولة.',
      suggestionEn: 'Get a fresh link from the source page and retry.',
      technicalDetails: raw,
    };
  }

  return {
    code: 'UNKNOWN_ERROR',
    titleAr: 'حدث خطأ أثناء التحميل',
    titleEn: 'Download Error',
    messageAr: 'تعذر إكمال العملية لهذا الرابط حالياً.',
    messageEn: 'Could not complete the operation for this link right now.',
    suggestionAr: 'اضغط على "إعادة المحاولة"، أو قم بتحديث yt-dlp من الإعدادات إذا استمرت المشكلة.',
    suggestionEn: 'Click Retry, or update yt-dlp from Settings if the issue persists.',
    technicalDetails: raw,
  };
}
