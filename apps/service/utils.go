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
	uuidOrHashRe       = regexp.MustCompile(`(?i)^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{24,64}|[0-9a-z_-]{20,})$`)
	cdStarUtilRe       = regexp.MustCompile(`(?i)filename\*\s*=\s*[^'\s;]*'[^'\s;]*'([^;\r\n"]+)`)
	cdQuotedUtilRe     = regexp.MustCompile(`(?i)filename\s*=\s*"([^"\r\n]+)"`)
	cdBareUtilRe       = regexp.MustCompile(`(?i)filename\s*=\s*([^;\r\n"]+)`)
)

func looksLikeOpaqueFilename(name string) bool {
	base := strings.TrimSpace(filepath.Base(name))
	if base == "" || base == "." || base == "/" || strings.EqualFold(base, "download") || strings.EqualFold(base, "file") {
		return true
	}
	ext := filepath.Ext(base)
	if ext != "" && len(ext) <= 8 {
		// Has a plausible extension; only opaque if stem is a bare UUID
		stem := strings.TrimSuffix(base, ext)
		return regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`).MatchString(stem)
	}
	return uuidOrHashRe.MatchString(base)
}

func hasPlausibleExtension(name string) bool {
	ext := strings.TrimPrefix(strings.ToLower(filepath.Ext(strings.TrimSpace(name))), ".")
	if len(ext) < 1 || len(ext) > 7 {
		return false
	}
	for _, r := range ext {
		if !((r >= 'a' && r <= 'z') || (r >= '0' && r <= '9')) {
			return false
		}
	}
	// Reject dynamic script/page extensions as real file downloads
	switch ext {
	case "aspx", "php", "jsp", "cgi", "do", "action", "html", "htm":
		return false
	}
	return true
}

func parseContentDispositionFilename(cd string) string {
	if strings.TrimSpace(cd) == "" {
		return ""
	}
	if m := cdStarUtilRe.FindStringSubmatch(cd); len(m) == 2 {
		if dec, err := url.PathUnescape(strings.TrimSpace(m[1])); err == nil && dec != "" {
			return sanitizeFilename(filepath.Base(dec), 140)
		}
		return sanitizeFilename(filepath.Base(m[1]), 140)
	}
	if m := cdQuotedUtilRe.FindStringSubmatch(cd); len(m) == 2 && strings.TrimSpace(m[1]) != "" {
		return sanitizeFilename(filepath.Base(strings.TrimSpace(m[1])), 140)
	}
	if m := cdBareUtilRe.FindStringSubmatch(cd); len(m) == 2 && strings.TrimSpace(m[1]) != "" {
		return sanitizeFilename(filepath.Base(strings.TrimSpace(m[1])), 140)
	}
	return ""
}

func extractFilenameFromQueryCD(rawURL string) string {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return ""
	}
	q := u.Query()
	for _, key := range []string{"response-content-disposition", "rscd", "content-disposition"} {
		if v := q.Get(key); v != "" {
			if name := parseContentDispositionFilename(v); name != "" {
				return name
			}
		}
	}
	return ""
}

func extractFilenameFromURLPath(rawURL string) string {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return ""
	}
	seg := filepath.Base(u.Path)
	if seg == "" || seg == "." || seg == "/" {
		return ""
	}
	if dec, err := url.PathUnescape(seg); err == nil && dec != "" {
		seg = dec
	}
	return sanitizeFilename(seg, 140)
}

func extensionFromMimeType(mime string) string {
	ct := strings.ToLower(strings.TrimSpace(strings.Split(mime, ";")[0]))
	mimeMap := map[string]string{
		"application/zip":                          ".zip",
		"application/x-zip-compressed":             ".zip",
		"application/pdf":                          ".pdf",
		"application/x-rar-compressed":             ".rar",
		"application/vnd.rar":                      ".rar",
		"application/x-7z-compressed":              ".7z",
		"application/gzip":                         ".gz",
		"application/x-gzip":                       ".gz",
		"application/x-tar":                        ".tar",
		"application/x-msdownload":                 ".exe",
		"application/vnd.microsoft.portable-executable": ".exe",
		"application/x-msi":                        ".msi",
		"application/vnd.android.package-archive":  ".apk",
		"application/x-iso9660-image":              ".iso",
		"application/msword":                       ".doc",
		"application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
		"application/vnd.ms-excel":                 ".xls",
		"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
		"application/vnd.ms-powerpoint":            ".ppt",
		"application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
		"video/mp4":                                ".mp4",
		"video/x-matroska":                         ".mkv",
		"video/webm":                               ".webm",
		"audio/mpeg":                               ".mp3",
		"audio/mp4":                                ".m4a",
		"audio/wav":                                ".wav",
		"audio/flac":                               ".flac",
		"image/jpeg":                               ".jpg",
		"image/png":                                ".png",
		"image/webp":                               ".webp",
		"image/gif":                                ".gif",
		"text/plain":                               ".txt",
		"text/csv":                                 ".csv",
	}
	if ext, ok := mimeMap[ct]; ok {
		return ext
	}
	return ""
}

func detectMagicExtension(filePath string) string {
	f, err := os.Open(filePath)
	if err != nil {
		return ""
	}
	defer f.Close()
	buf := make([]byte, 32)
	n, _ := f.Read(buf)
	if n < 4 {
		return ""
	}
	b := buf[:n]
	switch {
	case b[0] == 0x50 && b[1] == 0x4B && (b[2] == 0x03 || b[2] == 0x05 || b[2] == 0x07):
		return ".zip"
	case string(b[:5]) == "%PDF-":
		return ".pdf"
	case b[0] == 0x4D && b[1] == 0x5A:
		return ".exe"
	case n >= 7 && string(b[:7]) == "Rar!\x1a\x07\x00" || (n >= 8 && string(b[:8]) == "Rar!\x1a\x07\x01\x00"):
		return ".rar"
	case n >= 6 && b[0] == 0x37 && b[1] == 0x7A && b[2] == 0xBC && b[3] == 0xAF && b[4] == 0x27 && b[5] == 0x1C:
		return ".7z"
	case b[0] == 0x1F && b[1] == 0x8B:
		return ".gz"
	case n >= 12 && string(b[4:8]) == "ftyp":
		return ".mp4"
	case b[0] == 0x1A && b[1] == 0x45 && b[2] == 0xDF && b[3] == 0xA3:
		return ".mkv"
	case string(b[:3]) == "ID3" || (b[0] == 0xFF && (b[1]&0xE0) == 0xE0):
		return ".mp3"
	case b[0] == 0x89 && b[1] == 0x50 && b[2] == 0x4E && b[3] == 0x47:
		return ".png"
	case b[0] == 0xFF && b[1] == 0xD8 && b[2] == 0xFF:
		return ".jpg"
	case n >= 12 && string(b[:4]) == "RIFF" && string(b[8:12]) == "WEBP":
		return ".webp"
	}
	return ""
}

// resolveBestFilename applies strict 4-tier priority:
// 1. Browser's suggested filename (if meaningful, not a bare UUID/opaque ID)
// 2. Content-Disposition header (RFC 5987 filename* / quoted / bare) or response-content-disposition query param
// 3. Original clicked URL path segment (before redirects) if it has a real extension
// 4. Final URL path segment — appending extension from Content-Type if missing
func resolveBestFilename(suggested, contentDisp, originalURL, finalURL, mimeType string) string {
	candidates := []string{}

	// Tier 1: browser suggested filename
	if s := strings.TrimSpace(filepath.Base(suggested)); s != "" && s != "." && s != "/" && !looksLikeOpaqueFilename(s) {
		candidates = append(candidates, sanitizeFilename(s, 140))
	}

	// Tier 2: Content-Disposition header or signed-URL response-content-disposition param
	if cdName := parseContentDispositionFilename(contentDisp); cdName != "" && !looksLikeOpaqueFilename(cdName) {
		candidates = append(candidates, cdName)
	}
	if qcd := extractFilenameFromQueryCD(finalURL); qcd != "" && !looksLikeOpaqueFilename(qcd) {
		candidates = append(candidates, qcd)
	}

	// Tier 3: Original clicked URL (before redirects) if it looks like a real filename with extension
	if origName := extractFilenameFromURLPath(originalURL); origName != "" && hasPlausibleExtension(origName) && !looksLikeOpaqueFilename(origName) {
		candidates = append(candidates, origName)
	}

	// Pick first candidate that already has an extension, else first meaningful candidate
	chosen := ""
	for _, c := range candidates {
		if hasPlausibleExtension(c) {
			chosen = c
			break
		}
	}
	if chosen == "" && len(candidates) > 0 {
		chosen = candidates[0]
	}

	// Tier 4: Last resort — final URL path segment
	if chosen == "" {
		if finName := extractFilenameFromURLPath(finalURL); finName != "" {
			chosen = finName
		} else if origName := extractFilenameFromURLPath(originalURL); origName != "" {
			chosen = origName
		} else {
			chosen = "download"
		}
	}

	// Ensure extension from Content-Type if still extensionless
	if !hasPlausibleExtension(chosen) {
		if ext := extensionFromMimeType(mimeType); ext != "" {
			chosen = chosen + ext
		}
	}
	return sanitizeFilename(chosen, 140)
}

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
	case strings.Contains(lower, "audio_conversion_kept:"):
		return &FriendlyError{
			Code:             "AUDIO_CONVERSION_KEPT",
			TitleAr:          "فشل تحويل الصوت (تم حفظ الملف الأصلي)",
			TitleEn:          "Audio Conversion Failed (Original Saved)",
			MessageAr:        "اكتمل تحميل الصوت لكن تعذّر تحويله إلى الصيغة المطلوبة. تم الاحتفاظ بملف الصوت الأصلي في مجلد الموسيقى ويمكنك فتحه أو الضغط على إعادة المحاولة.",
			MessageEn:        "Audio downloaded completely, but converting to the requested format failed. The original audio file was kept in your Music folder — you can open it or click Retry.",
			SuggestionAr:     "اضغط فتح الملف لتشغيل الصوت الأصلي، أو إعادة المحاولة لتحويله بدون إعادة التحميل.",
			SuggestionEn:     "Click Open File to play the original audio, or Retry to convert without re-downloading.",
			TechnicalDetails: strings.TrimSpace(strings.TrimPrefix(raw, "AUDIO_CONVERSION_KEPT:")),
		}
	case strings.Contains(lower, "audio_conversion_failed:") || strings.Contains(lower, "postprocessing") || strings.Contains(lower, "extractaudio") || strings.Contains(lower, "ffmpeg"):
		return &FriendlyError{
			Code:             "CONVERSION_FAILED",
			TitleAr:          "فشل تحويل أو دمج الملف",
			TitleEn:          "Media Conversion Failed",
			MessageAr:        "اكتمل التحميل لكن حدث خطأ أثناء تحويل الصوت أو دمج الفيديو عبر ffmpeg.",
			MessageEn:        "Download finished, but converting audio or merging streams with ffmpeg failed.",
			SuggestionAr:     "اضغط إعادة المحاولة أو تحقق من التفاصيل التقنية أدناه.",
			SuggestionEn:     "Click Retry or check the technical details below.",
			TechnicalDetails: strings.TrimSpace(strings.TrimPrefix(raw, "AUDIO_CONVERSION_FAILED:")),
		}
	case strings.Contains(lower, "output_file_missing:"):
		return &FriendlyError{
			Code:             "OUTPUT_FILE_MISSING",
			TitleAr:          "تعذّر التحقق من الملف النهائي على القرص",
			TitleEn:          "Final Output File Missing",
			MessageAr:        "انتهت عملية التحميل لكن لم نتمكن من العثور على الملف النهائي في مجلد الحفظ.",
			MessageEn:        "The download finished, but the final output file could not be verified in the destination folder.",
			SuggestionAr:     "تحقق من مجلد التحميلات أو اضغط إعادة المحاولة.",
			SuggestionEn:     "Check your download folder or click Retry.",
			TechnicalDetails: strings.TrimSpace(strings.TrimPrefix(raw, "OUTPUT_FILE_MISSING:")),
		}
	case strings.Contains(lower, "rate_limited_exhausted:"):
		return &FriendlyError{
			Code:             "RATE_LIMITED_EXHAUSTED",
			TitleAr:          "الخادم قيّد الاتصالات بشكل مستمر",
			TitleEn:          "Server Continuously Rate-Limited Connections",
			MessageAr:        "استمر الخادم في رفض أو تقييد الاتصالات (HTTP 429/403) حتى بعد تقليل عدد الاتصالات والمحاولة المتكررة.",
			MessageEn:        "The server kept rejecting or throttling download connections even after reducing concurrency and retrying with backoff.",
			SuggestionAr:     "انتظر دقيقة ثم اضغط إعادة المحاولة، أو قلّل عدد الاتصالات المتزامنة من الإعدادات.",
			SuggestionEn:     "Wait a moment and click Retry, or reduce simultaneous downloads in Settings.",
			TechnicalDetails: strings.TrimSpace(strings.TrimPrefix(raw, "RATE_LIMITED_EXHAUSTED:")),
		}
	case strings.Contains(lower, "link_expired:"):
		return &FriendlyError{
			Code:             "LINK_EXPIRED",
			TitleAr:          "انتهت صلاحية الرابط أو تم رفض الوصول",
			TitleEn:          "Link Expired or Access Refused",
			MessageAr:        "انتهت صلاحية رابط التحميل المؤقت أو رفض الخادم الوصول للملف بالكامل بدون أي تقدم.",
			MessageEn:        "The temporary download link expired or the server refused access with zero progress across retries.",
			SuggestionAr:     "افتح صفحة التحميل الأصلية للحصول على رابط جديد ثم أعد المحاولة.",
			SuggestionEn:     "Reopen the source page to obtain a fresh link and try again.",
			TechnicalDetails: strings.TrimSpace(strings.TrimPrefix(raw, "LINK_EXPIRED:")),
		}
	case strings.Contains(lower, "network_exhausted:"):
		return &FriendlyError{
			Code:             "NETWORK_EXHAUSTED",
			TitleAr:          "انقطع الاتصال بالخادم ولم يتم استعادته",
			TitleEn:          "Connection Lost After Repeated Retries",
			MessageAr:        "انقطع الاتصال بالخادم أو بالإنترنت ولم ينجح التحميل في تحقيق أي تقدم بعد جميع محاولات إعادة الاتصال.",
			MessageEn:        "The connection to the server dropped and made zero progress through the full reconnect ladder.",
			SuggestionAr:     "تحقق من اتصال الإنترنت ثم اضغط إعادة المحاولة للاستكمال من حيث توقف التحميل.",
			SuggestionEn:     "Check your internet connection and click Retry to resume from where it stopped.",
			TechnicalDetails: strings.TrimSpace(strings.TrimPrefix(raw, "NETWORK_EXHAUSTED:")),
		}
	case strings.Contains(lower, "integrity_mismatch:"):
		return &FriendlyError{
			Code:             "INTEGRITY_MISMATCH",
			TitleAr:          "فشل التحقق من سلامة الملف المحمّل",
			TitleEn:          "File Integrity Verification Failed",
			MessageAr:        "اكتمل التحميل لكن حجم الملف أو بصمته (Checksum) لا تطابق ما أرسله الخادم، لذلك لم يُعتمد الملف كمكتمل.",
			MessageEn:        "The download finished, but the file size or checksum did not match the server, so it was not marked completed.",
			SuggestionAr:     "اضغط إعادة المحاولة لإعادة التحقق من الملف.",
			SuggestionEn:     "Click Retry to re-download and verify the file.",
			TechnicalDetails: strings.TrimSpace(strings.TrimPrefix(raw, "INTEGRITY_MISMATCH:")),
		}
	case strings.Contains(lower, "insufficient_disk_space:"):
		return &FriendlyError{
			Code:             "INSUFFICIENT_DISK_SPACE",
			TitleAr:          "لا توجد مساحة كافية على القرص",
			TitleEn:          "Not Enough Free Disk Space",
			MessageAr:        "المساحة المتاحة على القرص الوجهة لا تكفي لحفظ هذا الملف. حرّر مساحة إضافية أو اختر مجلد تحميل على قرص آخر.",
			MessageEn:        "There is not enough free space on the destination drive for this file. Free up disk space or choose a download folder on another drive.",
			SuggestionAr:     "حرّر مساحة كافية على القرص أو غيّر مجلد الحفظ ثم أعد المحاولة.",
			SuggestionEn:     "Free up space on the drive or change the destination folder, then retry.",
			TechnicalDetails: strings.TrimSpace(strings.TrimPrefix(raw, "INSUFFICIENT_DISK_SPACE:")),
		}
	case strings.Contains(lower, "disk_error:"):
		return &FriendlyError{
			Code:             "DISK_ERROR",
			TitleAr:          "تعذّر الحفظ على القرص",
			TitleEn:          "Disk Write Error",
			MessageAr:        "تعذّر كتابة بيانات الملف على القرص بسبب امتلاء المساحة أو قيود الصلاحيات على مجلد الحفظ.",
			MessageEn:        "Could not write file data to disk due to insufficient free space or folder permissions.",
			SuggestionAr:     "تحقق من المساحة المتاحة على القرص ومن صلاحيات مجلد التحميل ثم أعد المحاولة.",
			SuggestionEn:     "Check available disk space and folder permissions, then click Retry.",
			TechnicalDetails: strings.TrimSpace(strings.TrimPrefix(raw, "DISK_ERROR:")),
		}
	case strings.Contains(lower, "video unavailable") || strings.Contains(lower, "404") || strings.Contains(lower, "410") || strings.Contains(lower, "not_found:") || strings.Contains(lower, "has been removed") || strings.Contains(lower, "this video is unavailable"):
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
