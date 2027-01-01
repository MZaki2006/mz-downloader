package main

type WindowBounds struct {
	Width     int  `json:"width"`
	Height    int  `json:"height"`
	X         *int `json:"x,omitempty"`
	Y         *int `json:"y,omitempty"`
	Maximized bool `json:"maximized,omitempty"`
}

type AppSettings struct {
	Language                    string            `json:"language"`
	DefaultDownloadDir          string            `json:"defaultDownloadDir"`
	CategoryFolders             map[string]string `json:"categoryFolders"`
	AutoSortCategories          bool              `json:"autoSortCategories"`
	DefaultVideoQuality         string            `json:"defaultVideoQuality"`
	DefaultAudioFormat          string            `json:"defaultAudioFormat"`
	DefaultAudioBitrate         int               `json:"defaultAudioBitrate"`
	MaxConcurrentDownloads      int               `json:"maxConcurrentDownloads"`
	ConnectionsPerFile          int               `json:"connectionsPerFile"`
	SpeedLimitKBps              int               `json:"speedLimitKBps"`
	NotifyOnComplete            bool              `json:"notifyOnComplete"`
	AutoOpenDownloadWindow      bool              `json:"autoOpenDownloadWindow"`
	MainWindowBounds            *WindowBounds     `json:"mainWindowBounds,omitempty"`
	DownloadWindowBounds        *WindowBounds     `json:"downloadWindowBounds,omitempty"`
	StartWithWindows            bool              `json:"startWithWindows"`
	StartMinimizedToTray        bool              `json:"startMinimizedToTray"`
	ClipboardMonitoring         bool              `json:"clipboardMonitoring"`
	InterceptBrowserDownloads   bool              `json:"interceptBrowserDownloads"`
	SkipDownloadInfoDialog      bool              `json:"skipDownloadInfoDialog"`
	PdfAutoDetect               bool              `json:"pdfAutoDetect"`
	InterceptMinSizeKB          int               `json:"interceptMinSizeKB"`
	InterceptExcludedSites      []string          `json:"interceptExcludedSites"`
	InterceptExcludedExtensions []string          `json:"interceptExcludedExtensions"`
	SitePdfActions              map[string]string `json:"sitePdfActions"`
	LastUsedDownloadDir         string            `json:"lastUsedDownloadDir,omitempty"`
	AdBlockEnabled              bool              `json:"adBlockEnabled"`
	AdBlockAllowlist            []string          `json:"adBlockAllowlist"`
	BrowserMobileUA             bool              `json:"browserMobileUA"`
	FirstRunCompleted           bool              `json:"firstRunCompleted"`
	ApiPort                     int               `json:"apiPort"`
	ApiToken                    string            `json:"apiToken"`
}

type FriendlyError struct {
	Code             string `json:"code"`
	TitleAr          string `json:"titleAr"`
	TitleEn          string `json:"titleEn"`
	MessageAr        string `json:"messageAr"`
	MessageEn        string `json:"messageEn"`
	SuggestionAr     string `json:"suggestionAr"`
	SuggestionEn     string `json:"suggestionEn"`
	TechnicalDetails string `json:"technicalDetails,omitempty"`
}

type VideoFormatOption struct {
	ID              string  `json:"id"`
	FormatID        string  `json:"formatId"`
	Label           string  `json:"label"`
	Height          int     `json:"height"`
	Width           int     `json:"width,omitempty"`
	Fps             float64 `json:"fps,omitempty"`
	Ext             string  `json:"ext"`
	Vcodec          string  `json:"vcodec,omitempty"`
	Acodec          string  `json:"acodec,omitempty"`
	HasAudio        bool    `json:"hasAudio"`
	NeedsMerge      bool    `json:"needsMerge"`
	FilesizeBytes   int64   `json:"filesizeBytes,omitempty"`
	FilesizeApprox  int64   `json:"filesizeApprox,omitempty"`
	IsEstimatedSize bool    `json:"isEstimatedSize,omitempty"`
	Tbr             float64 `json:"tbr,omitempty"`
	IsBest          bool    `json:"isBest,omitempty"`
}

type AudioFormatOption struct {
	Format          string `json:"format"`
	Bitrate         int    `json:"bitrate"`
	Label           string `json:"label"`
	EstimatedBytes  int64  `json:"estimatedBytes,omitempty"`
	IsEstimatedSize bool   `json:"isEstimatedSize,omitempty"`
}

type PlaylistEntry struct {
	ID        string  `json:"id"`
	Index     int     `json:"index"`
	Title     string  `json:"title"`
	URL       string  `json:"url"`
	Duration  float64 `json:"duration,omitempty"`
	Thumbnail string  `json:"thumbnail,omitempty"`
	Uploader  string  `json:"uploader,omitempty"`
	Selected  bool    `json:"selected,omitempty"`
}

type DirectFileInfo struct {
	Filename      string `json:"filename"`
	ContentLength int64  `json:"contentLength,omitempty"`
	ContentType   string `json:"contentType,omitempty"`
	AcceptRanges  bool   `json:"acceptRanges"`
	Category      string `json:"category"`
}

type MediaAnalysisResult struct {
	URL            string              `json:"url"`
	IsPlaylist     bool                `json:"isPlaylist"`
	IsDirectFile   bool                `json:"isDirectFile"`
	Title          string              `json:"title"`
	Uploader       string              `json:"uploader,omitempty"`
	Duration       float64             `json:"duration,omitempty"`
	Thumbnail      string              `json:"thumbnail,omitempty"`
	Extractor      string              `json:"extractor,omitempty"`
	WebpageURL     string              `json:"webpageUrl,omitempty"`
	VideoFormats   []VideoFormatOption `json:"videoFormats"`
	AudioOptions   []AudioFormatOption `json:"audioOptions"`
	PlaylistItems  []PlaylistEntry     `json:"playlistItems,omitempty"`
	DirectFileInfo *DirectFileInfo     `json:"directFileInfo,omitempty"`
}

type DownloadRequest struct {
	URL                 string            `json:"url"`
	OriginalURL         string            `json:"originalUrl,omitempty"`
	Mode                string            `json:"mode"`
	Title               string            `json:"title,omitempty"`
	Thumbnail           string            `json:"thumbnail,omitempty"`
	SourceSite          string            `json:"sourceSite,omitempty"`
	VideoFormatID       string            `json:"videoFormatId,omitempty"`
	VideoQualityLabel   string            `json:"videoQualityLabel,omitempty"`
	PreferredContainer  string            `json:"preferredContainer,omitempty"`
	Duration            float64           `json:"duration,omitempty"`
	EstimatedTotalBytes int64             `json:"estimatedTotalBytes,omitempty"`
	AudioFormat         string            `json:"audioFormat,omitempty"`
	AudioBitrate        int               `json:"audioBitrate,omitempty"`
	EmbedMetadata       bool              `json:"embedMetadata,omitempty"`
	Filename            string            `json:"filename,omitempty"`
	Headers             map[string]string `json:"headers,omitempty"`
	Description         string            `json:"description,omitempty"`
	StartPaused         bool              `json:"startPaused,omitempty"`
	OverwriteExisting   bool              `json:"overwriteExisting,omitempty"`
	VerifyPdfMagic      bool              `json:"verifyPdfMagic,omitempty"`
	DestinationDir      string            `json:"destinationDir,omitempty"`
	Category            string            `json:"category,omitempty"`
}

type DownloadTask struct {
	ID                      string            `json:"id"`
	URL                     string            `json:"url"`
	Mode                    string            `json:"mode"`
	Title                   string            `json:"title"`
	Filename                string            `json:"filename"`
	Thumbnail               string            `json:"thumbnail,omitempty"`
	SourceSite              string            `json:"sourceSite,omitempty"`
	Category                string            `json:"category"`
	DestinationDir          string            `json:"destinationDir"`
	OutputPath              string            `json:"outputPath,omitempty"`
	TempPath                string            `json:"tempPath,omitempty"`
	Status                  string            `json:"status"`
	Stage                   string            `json:"stage,omitempty"`
	Progress                float64           `json:"progress"`
	DownloadedBytes         int64             `json:"downloadedBytes"`
	TotalBytes              int64             `json:"totalBytes"`
	TotalIsApproximate      bool              `json:"totalIsApproximate,omitempty"`
	SpeedBytesPerSec        float64           `json:"speedBytesPerSec"`
	AverageSpeedBytesPerSec float64           `json:"averageSpeedBytesPerSec,omitempty"`
	ElapsedSeconds          int               `json:"elapsedSeconds,omitempty"`
	EtaSeconds              int               `json:"etaSeconds"`
	Duration                float64           `json:"duration,omitempty"`
	Connections             int               `json:"connections"`
	SupportsResume          bool              `json:"supportsResume"`
	VideoFormatID           string            `json:"videoFormatId,omitempty"`
	VideoQualityLabel       string            `json:"videoQualityLabel,omitempty"`
	AudioFormat             string            `json:"audioFormat,omitempty"`
	AudioBitrate            int               `json:"audioBitrate,omitempty"`
	Headers                 map[string]string `json:"headers,omitempty"`
	Description             string            `json:"description,omitempty"`
	VerifyPdfMagic          bool              `json:"verifyPdfMagic,omitempty"`
	OverwriteExisting       bool              `json:"overwriteExisting,omitempty"`
	CreatedAt               int64             `json:"createdAt"`
	StartedAt               int64             `json:"startedAt,omitempty"`
	CompletedAt             int64             `json:"completedAt,omitempty"`
	Error                   *FriendlyError    `json:"error,omitempty"`
}

type HistoryEntry struct {
	ID           string `json:"id"`
	URL          string `json:"url"`
	Mode         string `json:"mode"`
	Title        string `json:"title"`
	Filename     string `json:"filename"`
	OutputPath   string `json:"outputPath"`
	Thumbnail    string `json:"thumbnail,omitempty"`
	SourceSite   string `json:"sourceSite,omitempty"`
	Category     string `json:"category"`
	TotalBytes   int64  `json:"totalBytes"`
	QualityLabel string `json:"qualityLabel,omitempty"`
	CompletedAt  int64  `json:"completedAt"`
}

type InterceptRequest struct {
	URL         string `json:"url"`
	OriginalURL string `json:"originalUrl,omitempty"`
	Filename    string `json:"filename,omitempty"`
	MimeType    string `json:"mimeType,omitempty"`
	SizeBytes   int64  `json:"sizeBytes,omitempty"`
	Referrer    string `json:"referrer,omitempty"`
	Cookies     string `json:"cookies,omitempty"`
	UserAgent   string `json:"userAgent,omitempty"`
	IsPdfPrompt bool   `json:"isPdfPrompt,omitempty"`
	Mode        string `json:"mode,omitempty"`
}

type SearchResultItem struct {
	ID         string  `json:"id"`
	Title      string  `json:"title"`
	URL        string  `json:"url"`
	Thumbnail  string  `json:"thumbnail,omitempty"`
	Channel    string  `json:"channel,omitempty"`
	Duration   float64 `json:"duration,omitempty"`
	ViewCount  int64   `json:"viewCount,omitempty"`
	IsPlaylist bool    `json:"isPlaylist,omitempty"`
	Source     string  `json:"source"`
}

type BrowserBookmark struct {
	ID        string `json:"id"`
	Title     string `json:"title"`
	URL       string `json:"url"`
	CreatedAt int64  `json:"createdAt"`
}

type BrowserHistoryItem struct {
	ID        string `json:"id"`
	Title     string `json:"title"`
	URL       string `json:"url"`
	VisitedAt int64  `json:"visitedAt"`
}

type HostProfile struct {
	Host             string  `json:"host"`
	MaxStableConns   int     `json:"maxStableConns"`
	ObservedSpeedBps float64 `json:"observedSpeedBps"`
	LastUpdated      int64   `json:"lastUpdated"`
	SampleCount      int     `json:"sampleCount"`
}

type RuntimePaths struct {
	AppDir              string
	UIExePath           string
	ServiceExePath      string
	IconPath            string
	BinDir              string
	YtdlpPath           string
	FfmpegPath          string
	FfprobePath         string
	DataDir             string
	ExtensionDir        string
	DefaultDownloadsDir string
}
