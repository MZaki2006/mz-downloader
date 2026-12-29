package main

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

func fetchImageBytes(rawURL string, headers map[string]string) ([]byte, error) {
	client := newHTTPClient(20 * time.Second)
	req, err := http.NewRequest("GET", rawURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) MZDownloader/1.1")
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("HTTP %d fetching page image", resp.StatusCode)
	}
	return io.ReadAll(resp.Body)
}

func getJpegDimensions(buf []byte) (int, int) {
	i := 2
	for i < len(buf)-9 {
		if buf[i] != 0xff {
			i++
			continue
		}
		marker := buf[i+1]
		if marker == 0xc0 || marker == 0xc1 || marker == 0xc2 {
			h := int(binary.BigEndian.Uint16(buf[i+5 : i+7]))
			w := int(binary.BigEndian.Uint16(buf[i+7 : i+9]))
			if w > 0 && h > 0 {
				return w, h
			}
			return 595, 842
		}
		segLen := int(binary.BigEndian.Uint16(buf[i+2 : i+4]))
		if segLen < 2 {
			break
		}
		i += 2 + segLen
	}
	return 595, 842
}

func buildPdfFromJpegs(jpegs [][]byte) []byte {
	objects := make([][]byte, 2) // reserve obj 1 (Catalog) and obj 2 (Pages)
	addObj := func(b []byte) int {
		objects = append(objects, b)
		return len(objects)
	}

	pageIds := make([]int, 0, len(jpegs))
	for _, jpg := range jpegs {
		w, h := getJpegDimensions(jpg)
		var imgBuf bytes.Buffer
		fmt.Fprintf(&imgBuf, "<< /Type /XObject /Subtype /Image /Width %d /Height %d /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length %d >>\nstream\n", w, h, len(jpg))
		imgBuf.Write(jpg)
		imgBuf.WriteString("\nendstream")
		imgObjID := addObj(imgBuf.Bytes())

		contentStream := fmt.Sprintf("q\n%d 0 0 %d 0 0 cm\n/Im0 Do\nQ\n", w, h)
		contentObjID := addObj([]byte(fmt.Sprintf("<< /Length %d >>\nstream\n%sendstream", len(contentStream), contentStream)))

		pageObjID := addObj([]byte(fmt.Sprintf(
			"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 %d %d] /Resources << /XObject << /Im0 %d 0 R >> >> /Contents %d 0 R >>",
			w, h, imgObjID, contentObjID,
		)))
		pageIds = append(pageIds, pageObjID)
	}

	objects[0] = []byte("<< /Type /Catalog /Pages 2 0 R >>")
	kids := make([]string, len(pageIds))
	for i, id := range pageIds {
		kids[i] = fmt.Sprintf("%d 0 R", id)
	}
	objects[1] = []byte(fmt.Sprintf("<< /Type /Pages /Kids [%s] /Count %d >>", strings.Join(kids, " "), len(pageIds)))

	var out bytes.Buffer
	out.Write([]byte("%PDF-1.4\n%\xff\xff\xff\xff\n"))
	offsets := make([]int, len(objects)+1)
	for i, obj := range objects {
		offsets[i+1] = out.Len()
		fmt.Fprintf(&out, "%d 0 obj\n", i+1)
		out.Write(obj)
		out.WriteString("\nendobj\n")
	}

	xrefOffset := out.Len()
	fmt.Fprintf(&out, "xref\n0 %d\n0000000000 65535 f \n", len(objects)+1)
	for i := 1; i <= len(objects); i++ {
		fmt.Fprintf(&out, "%010d 00000 n \n", offsets[i])
	}
	fmt.Fprintf(&out, "trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n", len(objects)+1, xrefOffset)
	return out.Bytes()
}

type FlipbookResult struct {
	OutputPath string `json:"outputPath"`
	PageCount  int    `json:"pageCount"`
	TotalBytes int64  `json:"totalBytes"`
}

func downloadFlipbookPages(title string, imageUrls []string, destDir, ffmpegPath string, headers map[string]string, combineToPdf bool) (*FlipbookResult, error) {
	safeBook := sanitizeFilename(title, 100)
	if safeBook == "" {
		safeBook = "E-Book"
	}
	bookFolder := filepath.Join(destDir, safeBook)
	if err := ensureDir(bookFolder); err != nil {
		return nil, err
	}

	savedCount := 0
	var totalBytes int64
	var jpegs [][]byte

	for i, u := range imageUrls {
		data, err := fetchImageBytes(u, headers)
		if err != nil || len(data) < 32 {
			continue
		}
		head := strings.ToLower(string(data[:min(32, len(data))]))
		if strings.Contains(head, "<html") || strings.Contains(head, "<!doc") {
			continue
		}
		isJpeg := len(data) > 2 && data[0] == 0xff && data[1] == 0xd8
		ext := "img"
		if isJpeg {
			ext = "jpg"
		} else if len(data) > 2 && data[0] == 0x89 && data[1] == 0x50 {
			ext = "png"
		}
		pagePath := filepath.Join(bookFolder, fmt.Sprintf("page_%03d.%s", i+1, ext))
		if err := os.WriteFile(pagePath, data, 0o644); err != nil {
			continue
		}
		savedCount++
		totalBytes += int64(len(data))

		if combineToPdf {
			if isJpeg {
				jpegs = append(jpegs, data)
			} else if ffmpegPath != "" {
				tmpJpg := filepath.Join(bookFolder, fmt.Sprintf("page_%03d_conv.jpg", i+1))
				cmd := exec.Command(ffmpegPath, "-y", "-i", pagePath, "-q:v", "3", tmpJpg)
				cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
				if cmd.Run() == nil {
					if jb, err := os.ReadFile(tmpJpg); err == nil {
						jpegs = append(jpegs, jb)
					}
					_ = os.Remove(tmpJpg)
				}
			}
		}
	}

	if savedCount == 0 {
		return nil, fmt.Errorf("INVALID_PDF_HTML: Could not download valid book pages (session may require login)")
	}

	if combineToPdf && len(jpegs) > 0 {
		pdfPath := ensureUniqueFilePath(destDir, safeBook+".pdf", false)
		pdfData := buildPdfFromJpegs(jpegs)
		if err := os.WriteFile(pdfPath, pdfData, 0o644); err != nil {
			return nil, err
		}
		return &FlipbookResult{
			OutputPath: pdfPath,
			PageCount:  len(jpegs),
			TotalBytes: int64(len(pdfData)),
		}, nil
	}

	return &FlipbookResult{
		OutputPath: bookFolder,
		PageCount:  savedCount,
		TotalBytes: totalBytes,
	}, nil
}
