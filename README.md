# MZ Downloader

**MZ Downloader** is an open-source Windows desktop download manager that combines **SnapTube-style media downloading**, **IDM-style multi-connection file acceleration & browser interception**, and a **1DM-style built-in browser with ad-blocking** — powered by a **tiny native Go background service** (~12–16 MB RAM, 0% idle CPU) with an **on-demand Electron UI**.

---

## Screenshots

| Home Dashboard (English LTR) | Home Dashboard (Arabic RTL) |
|---|---|
| ![Home EN](docs/screenshots/home-en.png) | ![Home AR](docs/screenshots/home-ar.png) |

| IDM-Style Per-Download Window | Download Info Dialog (Categories & Paths) |
|---|---|
| ![Per-Download Window](docs/screenshots/per-download-window.png) | ![Download Info Dialog](docs/screenshots/download-info-dialog.png) |

---

## Key Features

- **Ultra-Light Background Footprint:** A native Go system-tray service (`mz-service.exe`) owns the download queue, local bridge, and engine (~12–16 MB RAM, ~0% CPU idle). Closing all UI windows exits Electron completely (`0` Electron processes in Task Manager) while downloads continue uninterrupted.
- **SnapTube-Style Media Downloader:** Paste any supported video/audio link or search inside the **Discover** tab. Shows real available qualities (144p up to 4K) and audio formats (MP3/M4A at 128–320 kbps) with exact or estimated file sizes, automatic `ffmpeg` stream merging, metadata/thumbnail embedding, and playlist selection.
- **IDM-Style File Downloader:** Multi-connection segmented HTTP downloads with real pause/resume across restarts, concurrency queue limits, bulk pause/resume/cancel, speed limiter, automatic category sorting (`Videos`, `Music`, `Documents`, `Programs`, `Compressed`, `Images`, `Other`), and a separate foreground per-download progress window.
- **Chromium Extension (Chrome & Edge, MV3):**
  - Floating **MZ Download** button over web videos with an **X** dismiss button and draggable smart-placed quality panel.
  - Intercepts normal browser downloads and hands them to MZ Downloader with session cookies (secure local handoff).
  - Automatic **PDF detection** (verifies `%PDF-` magic bytes so HTML login pages are never saved as PDFs) and **e-book / flipbook** page-image detection with multi-page PDF combining.
  - Starts downloads immediately even when the UI is closed via Native Messaging auto-launch.
- **Built-In Browser:** Multi-tab browsing with EasyList-style ad-blocker, blocked counter, per-site allowlist, bookmarks, history, desktop/mobile UA toggle, and automatic media/PDF detection.
- **Bilingual Dark Classic-Modern UI:** Full **English (LTR)** and **Arabic (RTL)** support with custom frameless title bar, top navigation, and bundled `Inter` + `IBM Plex Sans Arabic` fonts.
- **Local-First Security:** Local HTTP + SSE bridge binds strictly to `127.0.0.1`, requires a per-installation 64-character cryptographic token in headers (constant-time verified, restricted Windows file ACLs), and rejects all web-page `Origin` / `Referer` requests.

---

## Architecture Overview

```text
Chrome / Edge Extension (MV3)                 On-Demand Electron + React UI
  ├─ content.js (overlay + DOM scanner)         ├─ Frameless Main Window
  ├─ popup.js (status + document/media UI)      ├─ Per-Download Progress Window
  └─ background.js (authenticated client)       └─ Download Info Dialog
                  │                                           │
                  └──────── 127.0.0.1 HTTP + SSE ─────────────┘
                            (X-MZ-Token + strict Origin)
                                      │
                       Native Go Service (mz-service.exe)
                         ├─ Win32 System Tray & Startup
                         ├─ Native Messaging Host (--native-host)
                         ├─ Multi-Connection Direct HTTP Engine
                         ├─ yt-dlp + ffmpeg + Flipbook PDF Engine
                         └─ Atomic JSON Store (data/)
```

---

## Installation (For Windows Users)

1. Go to the **[Releases](https://github.com/MZaki2006/mz-downloader/releases)** page and download **`MZ-Downloader-v1.0.1-win-x64.zip`** (and optionally verify it with the `.sha256` file).
2. Extract the ZIP to a permanent folder (e.g., `D:\Apps\MZ Downloader` or `C:\Apps\MZ Downloader`).
3. Double-click **`Setup-MZ-Downloader.bat`**:
   - Generates a fresh, private local bridge token on your PC
   - Creates Desktop and Start Menu shortcuts
   - Registers `mz-service.exe` to start minimized in the system tray with Windows
4. **Load the Chrome / Edge Extension:**
   - Open `chrome://extensions` (or `edge://extensions`)
   - Enable **Developer mode**
   - Click **Load unpacked** and choose the **`extension`** folder inside your extracted MZ Downloader directory
   - *(Optional, for auto-launch when even the tray service is closed)* Copy the 32-character Extension ID shown on the card and run:
     ```bat
     Setup-MZ-Downloader.bat -ExtensionId YOUR_32_CHAR_EXTENSION_ID
     ```
5. **Quit / Uninstall:** Right-click the MZ Downloader tray icon → **Quit MZ Downloader** to exit everything completely. Run `Uninstall-MZ-Downloader.ps1` to remove shortcuts, startup entry, and native host registration before deleting the folder.

---

## Building from Source (Developers)

**Prerequisites:** Node.js 20+, Go 1.23+, Windows 10/11 x64.

```powershell
git clone https://github.com/MZaki2006/mz-downloader.git
cd mz-downloader
npm install

# Place yt-dlp.exe, ffmpeg.exe, and ffprobe.exe in tools\bin\
npm run build
powershell -ExecutionPolicy Bypass -File scripts\package-win.ps1
powershell -ExecutionPolicy Bypass -File scripts\build-release.ps1
```

---

## Honest Limitations

- **No DRM / Paywall / Login Bypass:** MZ Downloader does not bypass Widevine/FairPlay DRM, paid subscriptions, or private-account restrictions.
- **Unsigned Windows Executable:** Because this is an independent open-source release without a commercial code-signing certificate, Windows SmartScreen may show an "Unknown publisher" warning on first run (**More info → Run anyway**). You can verify the download against the published `.sha256` checksum or build from source.
- **Unpacked Extension:** Until published to the Chrome Web Store, the browser extension is loaded unpacked in Developer Mode.

---

## License

Copyright (C) 2026 Mohamed Zaki (MZaki2006).

Licensed under the **GNU General Public License v3.0 (GPLv3)** — see [LICENSE](LICENSE), [NOTICE](NOTICE), and [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md). Anyone who distributes a modified version must publish their source code under GPLv3.

---

## العربية — نبذة سريعة

**MZ Downloader** هو برنامج تحميل مفتوح المصدر لنظام Windows يجمع بين **SnapTube** (تحميل الفيديوهات والصوتيات باختيار الجودة والحجم) و**IDM** (تحميل الملفات السريع متعدد الاتصالات مع الإيقاف المؤقت والاستئناف واعتراض تحميلات المتصفح واكتشاف ملفات PDF) و**متصفح مدمج بمانع إعلانات**، مع خدمة خلفية خفيفة جداً مكتوبة بلغة Go (~12–16 ميجابايت فقط في الخلفية بدون أي عمليات Electron عند إغلاق النافذة).

**طريقة التثبيت:**
1. حمّل ملف **`MZ-Downloader-v1.0.1-win-x64.zip`** من صفحة **Releases** وفك ضغطه في أي مجلد دائم.
2. شغّل **`Setup-MZ-Downloader.bat`** لإنشاء الاختصارات وتوليد رمز حماية محلي جديد وتشغيل الخدمة في شريط المهام.
3. لإضافة المتصفح: افتح `chrome://extensions` ← فعّل **Developer mode** ← اضغط **Load unpacked** واختر مجلد **`extension`**.
