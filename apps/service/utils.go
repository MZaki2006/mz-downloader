package main

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

var (
	illegalFilenameRe  = regexp.MustCompile(`[<>:"/\\|?*\x00-\x1F]`)
	multiSpaceRe       = regexp.MustCompile(`\s+`)
	reservedWinNamesRe = regexp.MustCompile(`(?i)^(con|prn|aux|nul|com[1-9]|lpt[1-9])$`)
	docViewerRe        = regexp.MustCompile(`(?i)(flip_?book\.aspx|flipbook|e-?book.*viewer|pdfjs|viewer\.html|login\.aspx)`)
)

func newUUID() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%08x-%04x-%04x-%04x-%012x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

func randomHexToken(bytesLen int) string {
	b := make([]byte, bytesLen)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func ensureDir(dir string) error {
	if dir == "" {
		return nil
	}
	return os.MkdirAll(dir, 0o755)
}

func sanitizeFilename(name string, maxLen int) string {
	if maxLen <= 0 {
		maxLen = 140
	}
	clean := strings.TrimSpace(name)
	if clean == "" {
		clean = "download"
	}
	clean = illegalFilenameRe.ReplaceAllString(clean, " ")
	clean = multiSpaceRe.ReplaceAllString(clean, " ")
	clean = strings.TrimRight(strings.TrimSpace(clean), ". ")
	if clean == "" {
		clean = "download"
	}
	if reservedWinNamesRe.MatchString(clean) {
		clean = "_" + clean
	}
	runes := []rune(clean)
	if len(runes) > maxLen {
		ext := filepath.Ext(clean)
		extRunes := []rune(ext)
		if len(extRunes) > 0 && len(extRunes) <= 10 && maxLen > len(extRunes)+4 {
			base := strings.TrimSpace(string(runes[:maxLen-len(extRunes)]))
			clean = base + ext
		} else {
			clean = strings.TrimSpace(string(runes[:maxLen]))
		}
	}
	return clean
}

func ensureUniqueFilePath(dir, filename string, overwrite bool) string {
	_ = ensureDir(dir)
	clean := sanitizeFilename(filename, 140)
	candidate := filepath.Join(dir, clean)
	if overwrite {
		return candidate
	}
	if _, err := os.Stat(candidate); os.IsNotExist(err) {
		return candidate
	}
	ext := filepath.Ext(clean)
	base := strings.TrimSuffix(clean, ext)
	for i := 1; i < 1000; i++ {
		next := filepath.Join(dir, fmt.Sprintf("%s (%d)%s", base, i, ext))
		if _, err := os.Stat(next); os.IsNotExist(err) {
			return next
		}
	}
	return filepath.Join(dir, fmt.Sprintf("%s_%s%s", base, randomHexToken(3), ext))
}

func detectCategoryFromFilename(filename, contentType string) string {
	ext := strings.TrimPrefix(strings.ToLower(filepath.Ext(strings.Split(filename, "?")[0])), ".")
	catExts := map[string][]string{
		"Videos":     {"mp4", "mkv", "webm", "avi", "mov", "flv", "wmv", "m4v", "ts", "3gp"},
		"Music":      {"mp3", "m4a", "wav", "flac", "aac", "ogg", "opus", "wma"},
		"Documents":  {"pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt", "csv", "rtf", "epub", "odt"},
		"Programs":   {"exe", "msi", "apk", "dmg", "deb", "rpm", "appimage", "bat", "cmd", "ps1", "iso"},
		"Compressed": {"zip", "rar", "7z", "tar", "gz", "bz2", "xz", "tgz"},
		"Images":     {"jpg", "jpeg", "png", "webp", "gif", "bmp", "svg", "ico", "tiff", "avif"},
	}
	for cat, exts := range catExts {
		for _, e := range exts {
			if ext == e {
				return cat
			}
		}
	}
	ct := strings.ToLower(contentType)
	if strings.HasPrefix(ct, "video/") {
		return "Videos"
	}
	if strings.HasPrefix(ct, "audio/") {
		return "Music"
	}
	if strings.Contains(ct, "pdf") || strings.Contains(ct, "document") || strings.HasPrefix(ct, "text/") {
		return "Documents"
	}
	if strings.Contains(ct, "zip") || strings.Contains(ct, "rar") || strings.Contains(ct, "7z") || strings.Contains(ct, "gzip") || strings.Contains(ct, "tar") {
		return "Compressed"
	}
	if strings.HasPrefix(ct, "image/") {
		return "Images"
	}
	return "Other"
}

func safeHostname(rawURL string) string {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || u.Hostname() == "" {
		return ""
	}
	return u.Hostname()
}

func extractFallbackTitle(rawURL string) string {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return "download"
	}
	base := filepath.Base(u.Path)
	if base != "" && base != "/" && base != "." {
		if dec, err := url.PathUnescape(base); err == nil && dec != "" {
			return dec
		}
		return base
	}
	if u.Hostname() != "" {
		return u.Hostname()
	}
	return "download"
}

func resolveDestinationDir(settings AppSettings, category, explicitDir string) string {
	if strings.TrimSpace(explicitDir) != "" {
		_ = ensureDir(explicitDir)
		return explicitDir
	}
	if settings.AutoSortCategories && category != "" {
		if folder, ok := settings.CategoryFolders[category]; ok && strings.TrimSpace(folder) != "" {
			_ = ensureDir(folder)
			return folder
		}
	}
	_ = ensureDir(settings.DefaultDownloadDir)
	return settings.DefaultDownloadDir
}

func looksLikeDocumentViewerURL(rawURL string) bool {
	return docViewerRe.MatchString(rawURL)
}

func makeDocumentViewerError(rawURL string) *FriendlyError {
	return &FriendlyError{
		Code:             "DOCUMENT_VIEWER_PAGE",
		TitleAr:          "هذه صفحة عارض مستندات وليست فيديو",
		TitleEn:          "Document / Flipbook Viewer Page",
		MessageAr:        "هذا الرابط يفتح صفحة عارض كتب إلكترونية (Flipbook / Document Viewer) وليس رابط فيديو. استخدم أيقونة الإضافة في المتصفح لاكتشاف ملف PDF أو صفحات الكتاب مع جلستك المسجّلة.",
		MessageEn:        "This URL is a document/flipbook viewer page, not a video. Use the browser extension icon while logged in to detect the underlying PDF or book pages.",
		SuggestionAr:     "افتح الكتاب في Chrome واضغط على أيقونة MZ Downloader في شريط المتصفح.",
		SuggestionEn:     "Open the book in Chrome and click the MZ Downloader toolbar icon.",
		TechnicalDetails: rawURL,
	}
}

func mapToFriendlyError(raw string) *FriendlyError {
	lower := strings.ToLower(raw)
	switch {
	case strings.Contains(lower, "document_viewer_page"):
		return makeDocumentViewerError(raw)
	case strings.Contains(lower, "invalid_pdf_html") || strings.Contains(lower, "not a valid pdf"):
		return &FriendlyError{
			Code:             "INVALID_PDF_LOGIN",
			TitleAr:          "الملف المحمّل ليس PDF صالحاً",
			TitleEn:          "Downloaded File Is Not a Valid PDF",
			MessageAr:        "الموقع أعاد صفحة تسجيل دخول أو صفحة ويب (HTML) بدلاً من ملف PDF الحقيقي، لذلك تم إلغاء الحفظ.",
			MessageEn:        "The server returned a login or HTML webpage instead of a real PDF file, so it was not saved as a PDF.",
			SuggestionAr:     "سجّل الدخول إلى الموقع في المتصفح أولاً ثم افتح ملف PDF وأعد المحاولة.",
			SuggestionEn:     "Sign in to the website in your browser first, then reopen the PDF and try again.",
			TechnicalDetails: raw,
		}
	case strings.Contains(lower, "drm") || strings.Contains(lower, "widevine") || strings.Contains(lower, "fairplay"):
		return &FriendlyError{
			Code:             "DRM_PROTECTED",
			TitleAr:          "المحتوى محمي بحقوق الرقمية (DRM)",
			TitleEn:          "DRM-Protected Content",
			MessageAr:        "هذا الفيديو محمي بنظام حماية رقمية (DRM) ولا يمكن تحميله.",
			MessageEn:        "This video is DRM-protected and cannot be downloaded.",
			SuggestionAr:     "جرب رابطاً عاماً غير محمي.",
			SuggestionEn:     "Try a public, non-DRM link instead.",
			TechnicalDetails: raw,
		}
	case strings.Contains(lower, "private video") || strings.Contains(lower, "members-only") || strings.Contains(lower, "sign in to confirm") || strings.Contains(lower, "login required"):
		return &FriendlyError{
			Code:             "PRIVATE_OR_LOGIN",
			TitleAr:          "المحتوى خاص أو يتطلب تسجيل الدخول",
			TitleEn:          "Private or Login-Required Content",
			MessageAr:        "هذا الرابط خاص أو مخصص للأعضاء أو يتطلب تسجيل الدخول للمشاهدة.",
			MessageEn:        "This link is private, members-only, or requires signing in.",
			SuggestionAr:     "تأكد من أن الفيديو عام ومتاح للجميع دون تسجيل دخول.",
			SuggestionEn:     "Make sure the content is publicly accessible without signing in.",
			TechnicalDetails: raw,
		}
	case strings.Contains(lower, "age-restricted") || strings.Contains(lower, "confirm your age"):
		return &FriendlyError{
			Code:             "AGE_RESTRICTED",
			TitleAr:          "المحتوى مقيد بالعمر",
			TitleEn:          "Age-Restricted Content",
			MessageAr:        "هذا الفيديو مقيد بالفئة العمرية ويمنع الموقع تحميله بدون تحقق.",
			MessageEn:        "This video is age-restricted by the source website.",
			SuggestionAr:     "لا يمكن تحميل الفيديوهات المقيدة بالعمر مباشرة.",
			SuggestionEn:     "Age-restricted videos cannot be downloaded directly.",
			TechnicalDetails: raw,
		}
	case strings.Contains(lower, "not available in your country") || strings.Contains(lower, "geo-restricted"):
		return &FriendlyError{
			Code:             "GEO_BLOCKED",
			TitleAr:          "غير متاح في منطقتك الجغرافية",
			TitleEn:          "Region-Locked Content",
			MessageAr:        "الموقع يمنع الوصول إلى هذا المحتوى في بلدك.",
			MessageEn:        "This content is not available in your region.",
			SuggestionAr:     "هذا القيد مفروض من الموقع المصدر.",
			SuggestionEn:     "This restriction is enforced by the source website.",
			TechnicalDetails: raw,
		}
	case strings.Contains(lower, "video unavailable") || strings.Contains(lower, "404") || strings.Contains(lower, "not found") || strings.Contains(lower, "has been removed"):
		return &FriendlyError{
			Code:             "NOT_FOUND",
			TitleAr:          "الرابط غير متاح أو تم حذفه",
			TitleEn:          "Link Unavailable or Not Found",
			MessageAr:        "لم يتم العثور على الفيديو أو الملف، ربما تم حذفه أو أن الرابط غير صحيح.",
			MessageEn:        "The video or file could not be found. It may have been removed or the URL is incorrect.",
			SuggestionAr:     "تأكد من نسخ الرابط بالكامل ثم أعد المحاولة.",
			SuggestionEn:     "Check that the full URL was copied correctly and try again.",
			TechnicalDetails: raw,
		}
	case strings.Contains(lower, "unsupported url") || strings.Contains(lower, "no video formats found"):
		return &FriendlyError{
			Code:             "UNSUPPORTED_URL",
			TitleAr:          "الرابط غير مدعوم",
			TitleEn:          "Unsupported Link",
			MessageAr:        "لم نتمكن من العثور على فيديو أو ملف قابل للتحميل في هذا الرابط.",
			MessageEn:        "No downloadable video, audio, or file was found at this URL.",
			SuggestionAr:     "تأكد من الرابط، أو جرّب تحديث yt-dlp من صفحة الإعدادات.",
			SuggestionEn:     "Verify the link, or try updating yt-dlp from Settings.",
			TechnicalDetails: raw,
		}
	case strings.Contains(lower, "403") || strings.Contains(lower, "forbidden") || strings.Contains(lower, "401") || strings.Contains(lower, "unauthorized"):
		return &FriendlyError{
			Code:             "ACCESS_DENIED",
			TitleAr:          "تم رفض الوصول للملف",
			TitleEn:          "Access Denied",
			MessageAr:        "الخادم رفض تحميل هذا الملف أو انتهت صلاحية الرابط المؤقت.",
			MessageEn:        "The server refused this file or the temporary link expired.",
			SuggestionAr:     "اضغط إعادة المحاولة لتجديد الرابط تلقائياً، أو حدّث yt-dlp من الإعدادات.",
			SuggestionEn:     "Click Retry to refresh the link automatically, or update yt-dlp from Settings.",
			TechnicalDetails: raw,
		}
	case strings.Contains(lower, "timeout") || strings.Contains(lower, "connection") || strings.Contains(lower, "no such host") || strings.Contains(lower, "network"):
		return &FriendlyError{
			Code:             "NETWORK_ERROR",
			TitleAr:          "تعذر الاتصال بالإنترنت أو الخادم",
			TitleEn:          "Connection Error",
			MessageAr:        "فشل الاتصال بالموقع بسبب انقطاع الإنترنت أو بطء استجابة الخادم.",
			MessageEn:        "Could not reach the server due to a network issue or timeout.",
			SuggestionAr:     "تحقق من اتصال الإنترنت ثم اضغط على إعادة المحاولة.",
			SuggestionEn:     "Check your internet connection and click Retry.",
			TechnicalDetails: raw,
		}
	default:
		return &FriendlyError{
			Code:             "UNKNOWN_ERROR",
			TitleAr:          "حدث خطأ أثناء التحميل",
			TitleEn:          "Download Error",
			MessageAr:        "تعذر إكمال هذه العملية. يمكنك المحاولة مرة أخرى.",
			MessageEn:        "Could not complete this operation. Please try again.",
			SuggestionAr:     "اضغط إعادة المحاولة أو تحقق من التفاصيل التقنية أدناه.",
			SuggestionEn:     "Click Retry or inspect the technical details below.",
			TechnicalDetails: raw,
		}
	}
}
