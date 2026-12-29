const http = require('http');
const fs = require('fs');
const path = require('path');

const videoFile = 'D:/Antigravity/mz-downloader/test-downloads/Videos/Me at the zoo.mp4';
const port = 45799;

const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>MZ Downloader Extension Test Page</title>
  <style>
    body {
      margin: 0; padding: 36px;
      background: #0f172a; color: #f8fafc;
      font-family: 'Segoe UI', sans-serif;
      display: flex; flex-direction: column; align-items: center; gap: 18px;
    }
    h1 { font-size: 22px; margin: 0; color: #93c5fd; }
    .player-wrap {
      width: 720px; background: #000; border-radius: 14px; overflow: hidden;
      border: 1px solid #334155; box-shadow: 0 20px 50px rgba(0,0,0,0.6);
    }
    video { width: 100%; height: 405px; display: block; background: #000; }
  </style>
</head>
<body>
  <h1>MZ Downloader — Browser Extension Live Test</h1>
  <div class="player-wrap">
    <video id="test-video" controls muted autoplay loop src="http://127.0.0.1:${port}/sample.mp4"></video>
  </div>
  <p style="color:#94a3b8;font-size:13px;">Hover over the video player to reveal the MZ Download overlay button and click it to open the quality panel.</p>
</body>
</html>`;

const server = http.createServer((req, res) => {
  if (req.url === '/sample.mp4' && fs.existsSync(videoFile)) {
    const stat = fs.statSync(videoFile);
    res.writeHead(200, {
      'Content-Type': 'video/mp4',
      'Content-Length': stat.size,
      'Accept-Ranges': 'bytes',
    });
    fs.createReadStream(videoFile).pipe(res);
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
});

server.listen(port, '127.0.0.1', () => {
  console.log(`Test video page running at http://127.0.0.1:${port}/`);
});
