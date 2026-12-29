const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { AppStore, DownloadManager } = require('../packages/core/dist');

const repoRoot = path.resolve(__dirname, '..');
const testDownloadsDir = path.join(repoRoot, 'test-downloads');
const testDataDir = path.join(repoRoot, 'test-data-resume');
if (fs.existsSync(testDataDir)) fs.rmSync(testDataDir, { recursive: true, force: true });

const paths = {
  binDir: path.join(repoRoot, 'tools', 'bin'),
  ytdlpPath: path.join(repoRoot, 'tools', 'bin', 'yt-dlp.exe'),
  ffmpegPath: path.join(repoRoot, 'tools', 'bin', 'ffmpeg.exe'),
  ffprobePath: path.join(repoRoot, 'tools', 'bin', 'ffprobe.exe'),
  dataDir: testDataDir,
  extensionDir: path.join(repoRoot, 'apps', 'extension'),
  defaultDownloadsDir: testDownloadsDir,
};

const payloadBuf = crypto.randomBytes(6 * 1024 * 1024);
const expectedHash = crypto.createHash('sha256').update(payloadBuf).digest('hex');

const server = http.createServer((req, res) => {
  const total = payloadBuf.length;
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', 'attachment; filename="resume-verified-test.zip"');
  if (req.method === 'HEAD') {
    res.setHeader('Content-Length', String(total));
    res.writeHead(200);
    res.end();
    return;
  }
  let start = 0;
  let end = total - 1;
  let status = 200;
  if (req.headers.range) {
    const m = req.headers.range.match(/bytes=(\d+)-(\d*)/);
    if (m) {
      start = parseInt(m[1], 10);
      end = m[2] ? parseInt(m[2], 10) : total - 1;
      status = 206;
      res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
    }
  }
  const slice = payloadBuf.subarray(start, end + 1);
  res.setHeader('Content-Length', String(slice.length));
  res.writeHead(status);
  let off = 0;
  const pump = () => {
    if (res.destroyed) return;
    if (off >= slice.length) {
      res.end();
      return;
    }
    const n = slice.subarray(off, Math.min(off + 16384, slice.length));
    off += n.length;
    res.write(n);
    setTimeout(pump, 35);
  };
  pump();
});

server.listen(0, '127.0.0.1', async () => {
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}/resume-verified-test.zip`;
  const store1 = new AppStore(testDataDir, testDownloadsDir);
  const mgr1 = new DownloadManager(paths, store1);
  const task = mgr1.addDownload({
    url,
    mode: 'direct',
    title: 'resume-verified-test.zip',
    filename: 'resume-verified-test.zip',
    category: 'Compressed',
  });

  await new Promise((r) => setTimeout(r, 900));
  mgr1.pauseTask(task.id);
  await new Promise((r) => setTimeout(r, 400));

  const paused = mgr1.getTasks().find((x) => x.id === task.id);
  const partExists = Boolean(paused.tempPath && paused.tempPath.startsWith('D:') && fs.existsSync(paused.tempPath));
  const stateExists = Boolean(paused.tempPath && fs.existsSync(`${paused.tempPath}.mzstate.json`));
  const stateObj = JSON.parse(fs.readFileSync(`${paused.tempPath}.mzstate.json`, 'utf-8'));
  const savedBytes = stateObj.segments.reduce((a, s) => a + s.downloaded, 0);
  console.log('Paused mid-download:', {
    savedBytes,
    total: payloadBuf.length,
    percent: ((savedBytes / payloadBuf.length) * 100).toFixed(1) + '%',
    partExistsOnD: partExists,
    stateExistsOnD: stateExists,
    segments: stateObj.segments.length,
  });

  // Simulate full app close & reopen
  const store2 = new AppStore(testDataDir, testDownloadsDir);
  const mgr2 = new DownloadManager(paths, store2);
  const restored = mgr2.getTasks().find((x) => x.id === task.id);
  console.log('After simulated app restart, task status:', restored.status);
  mgr2.resumeTask(task.id);

  const done = await new Promise((resolve, reject) => {
    const check = (t) => {
      if (t.id !== task.id) return;
      if (t.status === 'completed') resolve(t);
      if (t.status === 'failed') reject(new Error(t.error?.messageEn || 'failed'));
    };
    mgr2.on('task-updated', check);
  });
  server.close();
  const actualHash = crypto.createHash('sha256').update(fs.readFileSync(done.outputPath)).digest('hex');
  const pass = partExists && stateExists && savedBytes > 0 && savedBytes < payloadBuf.length && actualHash === expectedHash;
  console.log('Resumed & completed:', done.outputPath, 'SHA-256 match:', actualHash === expectedHash, 'OVERALL:', pass ? 'PASS' : 'FAIL');
  process.exit(pass ? 0 : 1);
});
