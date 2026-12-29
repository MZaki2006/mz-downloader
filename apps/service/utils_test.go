package main

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestResolveBestFilename(t *testing.T) {
	tests := []struct {
		name        string
		suggested   string
		contentDisp string
		originalURL string
		finalURL    string
		mimeType    string
		want        string
	}{
		{
			name:        "GitHub release redirect with UUID final URL and browser suggested name",
			suggested:   "MZ-Downloader-v1.0.0-win-x64.zip",
			contentDisp: "",
			originalURL: "https://github.com/MZaki2006/mz-downloader/releases/download/v1.0.0/MZ-Downloader-v1.0.0-win-x64.zip",
			finalURL:    "https://release-assets.githubusercontent.com/github-production-release-asset/123/960f6f93-4250-49a3-b135-393b53afd9c5?sp=r",
			mimeType:    "application/octet-stream",
			want:        "MZ-Downloader-v1.0.0-win-x64.zip",
		},
		{
			name:        "GitHub release redirect with empty suggested and response-content-disposition query param",
			suggested:   "960f6f93-4250-49a3-b135-393b53afd9c5",
			contentDisp: "",
			originalURL: "https://github.com/MZaki2006/mz-downloader/releases/download/v1.0.0/MZ-Downloader-v1.0.0-win-x64.zip",
			finalURL:    "https://release-assets.githubusercontent.com/github-production-release-asset/123/960f6f93-4250-49a3-b135-393b53afd9c5?response-content-disposition=attachment%3B%20filename%3DMZ-Downloader-v1.0.0-win-x64.zip",
			mimeType:    "application/octet-stream",
			want:        "MZ-Downloader-v1.0.0-win-x64.zip",
		},
		{
			name:        "Content-Disposition RFC 5987 UTF-8 Arabic filename",
			suggested:   "",
			contentDisp: `attachment; filename="fallback.pdf"; filename*=UTF-8''%D8%AA%D9%82%D8%B1%D9%8A%D8%B1%20C%2B%2B.pdf`,
			originalURL: "https://example.com/download?id=999",
			finalURL:    "https://cdn.example.com/960f6f93-4250-49a3-b135-393b53afd9c5",
			mimeType:    "application/pdf",
			want:        "تقرير C++.pdf",
		},
		{
			name:        "Content-Disposition quoted filename only",
			suggested:   "",
			contentDisp: `attachment; filename="Quarterly Report (2026).zip"`,
			originalURL: "https://example.com/api/dl/12345",
			finalURL:    "https://example.com/api/dl/12345",
			mimeType:    "application/zip",
			want:        "Quarterly Report (2026).zip",
		},
		{
			name:        "Original clicked URL fallback when final URL is bare UUID",
			suggested:   "960f6f93-4250-49a3-b135-393b53afd9c5",
			contentDisp: "",
			originalURL: "https://example.com/files/archive-v2.7z",
			finalURL:    "https://storage.example.com/960f6f93-4250-49a3-b135-393b53afd9c5",
			mimeType:    "application/octet-stream",
			want:        "archive-v2.7z",
		},
		{
			name:        "Last resort extension from Content-Type",
			suggested:   "",
			contentDisp: "",
			originalURL: "https://example.com/get",
			finalURL:    "https://example.com/get",
			mimeType:    "application/pdf; charset=binary",
			want:        "get.pdf",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := resolveBestFilename(tc.suggested, tc.contentDisp, tc.originalURL, tc.finalURL, tc.mimeType)
			if got != tc.want {
				t.Errorf("resolveBestFilename() = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestDetectMagicExtension(t *testing.T) {
	dir := t.TempDir()
	zipPath := filepath.Join(dir, "opaque")
	if err := os.WriteFile(zipPath, []byte{0x50, 0x4B, 0x03, 0x04, 0x14, 0x00}, 0o644); err != nil {
		t.Fatal(err)
	}
	if ext := detectMagicExtension(zipPath); ext != ".zip" {
		t.Errorf("detectMagicExtension(zip) = %q, want .zip", ext)
	}

	pdfPath := filepath.Join(dir, "opaque2")
	if err := os.WriteFile(pdfPath, []byte("%PDF-1.7\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if ext := detectMagicExtension(pdfPath); ext != ".pdf" {
		t.Errorf("detectMagicExtension(pdf) = %q, want .pdf", ext)
	}
}

func TestFindOutputFileOnDiskArabicFallback(t *testing.T) {
	dir := t.TempDir()
	arabicTitle := "لماذا فشل مرموش في تكرار نموذج صلاح"
	mp3Path := filepath.Join(dir, arabicTitle+".mp3")
	if err := os.WriteFile(mp3Path, []byte("ID3\x03\x00\x00\x00\x00\x00\x00dummy-mp3"), 0o644); err != nil {
		t.Fatal(err)
	}
	// Simulate Windows codepage-mangled finalPath from yt-dlp stdout
	mangled := filepath.Join(dir, "????? ??? ????? ?? ????? ????? ????.mp3")
	gotPath, gotSize := findOutputFileOnDisk(mangled, dir, arabicTitle, "audio", "mp3", time.Now())
	if gotPath != mp3Path || gotSize == 0 {
		t.Fatalf("findOutputFileOnDisk() = (%q, %d), want (%q, >0)", gotPath, gotSize, mp3Path)
	}

	// Verify conversion/missing output errors NEVER map to NOT_FOUND ("video removed")
	e1 := mapToFriendlyError("OUTPUT_FILE_MISSING: final output file could not be verified")
	if e1.Code != "OUTPUT_FILE_MISSING" {
		t.Errorf("mapToFriendlyError(OUTPUT_FILE_MISSING) = %q, want OUTPUT_FILE_MISSING", e1.Code)
	}
	e2 := mapToFriendlyError("AUDIO_CONVERSION_KEPT: ffmpeg exited with code 1")
	if e2.Code != "AUDIO_CONVERSION_KEPT" {
		t.Errorf("mapToFriendlyError(AUDIO_CONVERSION_KEPT) = %q, want AUDIO_CONVERSION_KEPT", e2.Code)
	}
}
