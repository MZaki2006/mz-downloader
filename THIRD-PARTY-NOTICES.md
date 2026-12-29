# Third-Party Notices & License Compatibility

MZ Downloader is licensed under the **GNU General Public License v3.0 (GPL-3.0-or-later)**.
Below are the third-party open-source components bundled with or used by MZ Downloader, along with their licenses. All components are compatible with GPLv3 distribution.

| Component | Purpose | License | Website / Source |
|---|---|---|---|
| **yt-dlp** | Media URL analysis and video/audio extraction | The Unlicense (Public Domain) | https://github.com/yt-dlp/yt-dlp |
| **FFmpeg & FFprobe** (gyan.dev essentials build) | Stream merging (MP4/MKV) and audio conversion/metadata embedding (MP3/M4A) | GNU GPL v3 (`--enable-gpl --enable-version3`) | https://ffmpeg.org / https://www.gyan.dev/ffmpeg/builds/ |
| **Electron** | On-demand Windows desktop UI shell | MIT License | https://www.electronjs.org |
| **React & React DOM** | UI rendering | MIT License | https://react.dev |
| **Go Standard Library** | Native background tray service (`mz-service.exe`) | BSD-3-Clause License | https://go.dev |
| **Lucide React** | UI icons | ISC License | https://lucide.dev |
| **Vite** | Frontend bundler | MIT License | https://vitejs.dev |
| **esbuild** | Main/preload TypeScript bundler | MIT License | https://esbuild.github.io |
| **TypeScript** | Type-checked JavaScript compiler | Apache-2.0 License | https://www.typescriptlang.org |
| **IBM Plex Sans Arabic** | Bundled Arabic typography | SIL Open Font License 1.1 | https://github.com/IBM/plex |
| **Inter** | Bundled Latin typography | SIL Open Font License 1.1 | https://github.com/rsms/inter |

## GPLv3 Compatibility Summary

- **FFmpeg / FFprobe** (`--enable-gpl --enable-version3`) is distributed under **GPLv3**, which matches MZ Downloader's GPLv3 license directly.
- **yt-dlp** (Unlicense), **Electron / React / Vite / esbuild** (MIT), **Lucide** (ISC), **Go stdlib** (BSD-3-Clause), and **TypeScript** (Apache-2.0) are all permissive licenses explicitly compatible with GPLv3.
- **IBM Plex Sans Arabic** and **Inter** (SIL OFL 1.1) are font files bundled alongside the application without conflict.
