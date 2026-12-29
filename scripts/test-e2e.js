const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { AppStore, DownloadManager, LocalBridgeServer } = require('../packages/core/dist');

const repoRoot = path.resolve(__dirname, '..');
const binDir = path.join(repoRoot, 'tools', 'bin');
const testDownloadsDir = path.join(repoRoot, 'test-downloads');
const testDataDir = path.join(repoRoot, 'test-data');

// Clean previous test data
if (fs.existsSync(testDataDir)) fs.rmSync(testDataDir, { recursive: true, force: true });
fs.mkdirSync(testDownloadsDir, { recursive: true });

const paths = {
  binDir,
  ytdlpPath: path.join(binDir, 'yt-dlp.exe'),
  ffmpegPath: path.join(binDir, 'ffmpeg.exe'),
  ffprobePath: path.join(binDir, 'ffprobe.exe'),
  dataDir: testDataDir,
  extensionDir: path.join(repoRoot, 'apps', 'extension'),
  defaultDownloadsDir: testDownloadsDir,
};

function waitForTask(manager, taskId, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout waiting for task ${taskId}`)), timeoutMs);
    const check = (t) => {
      if (t.id !== taskId) return;
      if (t.status === 'completed') {
        clearTimeout(timer);
        manager.off('task-updated', check);
        resolve(t);
      } else if (t.status === 'failed') {
        clearTimeout(timer);
        manager.off('task-updated', check);
        reject(new Error(`Task failed: ${t.error?.messageEn || 'unknown'} (${t.error?.technicalDetails || ''})`));
      }
    };
    manager.on('task-updated', check);
    const cur = manager.getTasks().find((x) => x.id === taskId);
    if (cur) check(cur);
  });
}

// Start a local range-capable HTTP file server (with optional throttle) for deterministic large-file pause/resume test
function startRangeTestServer(fileBuffer) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const total = fileBuffer.length;
      const range = req.headers.range;
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', 'attachment; filename="mz-large-test-archive.zip"');

      if (req.method === 'HEAD') {
        res.setHeader('Content-Length', String(total));
        res.writeHead(200);
        res.end();
        return;
      }

      let start = 0;
      let end = total - 1;
      let status = 200;
      if (range) {
        const m = range.match(/bytes=(\d+)-(\d*)/);
        if (m) {
          start = parseInt(m[1], 10);
          end = m[2] ? parseInt(m[2], 10) : total - 1;
          status = 206;
          res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
        }
      }
      const slice = fileBuffer.subarray(start, end + 1);
      res.setHeader('Content-Length', String(slice.length));
      res.writeHead(status);

      // Stream in chunks with small delay so we can pause mid-download cleanly
      let offset = 0;
      const chunkSize = 64 * 1024;
      const pump = () => {
        if (res.destroyed) return;
        if (offset >= slice.length) {
          res.end();
          return;
        }
        const next = slice.subarray(offset, Math.min(offset + chunkSize, slice.length));
        offset += next.length;
        res.write(next);
        setTimeout(pump, 15);
      };
      pump();
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port });
    });
  });
}

async function main() {
  const store = new AppStore(testDataDir, testDownloadsDir);
  const manager = new DownloadManager(paths, store);
  const results = [];

  console.log('=== TEST 1: Public Video Analysis & Chosen Quality Download ===');
  const videoUrl = 'https://www.youtube.com/watch?v=jNQXAC9IVRw';
  const vInfo = await manager.analyzeUrl(videoUrl);
  console.log(`Analyzed: "${vInfo.title}", duration=${vInfo.duration}s, formats=${vInfo.videoFormats.length}`);
  const chosenFmt = vInfo.videoFormats.find((f) => !f.isBest) || vInfo.videoFormats[0];
  console.log(`Chosen quality: ${chosenFmt.label} (${chosenFmt.id})`);
  const vTask = manager.addDownload({
    url: videoUrl,
    mode: 'video',
    title: vInfo.title,
    thumbnail: vInfo.thumbnail,
    sourceSite: vInfo.extractor,
    videoFormatId: chosenFmt.id,
    videoQualityLabel: chosenFmt.label,
  });
  const vDone = await waitForTask(manager, vTask.id);
  const vExists = fs.existsSync(vDone.outputPath) && fs.statSync(vDone.outputPath).size > 10000;
  console.log(`Video downloaded: ${vDone.outputPath} (${vDone.totalBytes} bytes) -> ${vExists ? 'PASS' : 'FAIL'}`);
  results.push({ test: 'Video chosen quality', pass: vExists, output: vDone.outputPath });

  console.log('\n=== TEST 2: Audio-only MP3 Download with Metadata & Thumbnail ===');
  const aTask = manager.addDownload({
    url: videoUrl,
    mode: 'audio',
    title: `${vInfo.title} - صوت عربي`,
    thumbnail: vInfo.thumbnail,
    sourceSite: vInfo.extractor,
    audioFormat: 'mp3',
    audioBitrate: 192,
    embedMetadata: true,
  });
  const aDone = await waitForTask(manager, aTask.id);
  const aExists = fs.existsSync(aDone.outputPath) && aDone.outputPath.endsWith('.mp3') && fs.statSync(aDone.outputPath).size > 10000;
  console.log(`Audio downloaded (Arabic filename): ${aDone.outputPath} (${aDone.totalBytes} bytes) -> ${aExists ? 'PASS' : 'FAIL'}`);
  results.push({ test: 'Audio MP3 + Arabic filename', pass: aExists, output: aDone.outputPath });

  console.log('\n=== TEST 3: Playlist Analysis & Selective Download ===');
  const playlistUrl = 'https://www.youtube.com/playlist?list=PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI';
  let plPass = false;
  try {
    const plInfo = await manager.analyzeUrl(playlistUrl);
    console.log(`Playlist analyzed: "${plInfo.title}", isPlaylist=${plInfo.isPlaylist}, items=${plInfo.playlistItems?.length}`);
    plPass = Boolean(plInfo.isPlaylist && plInfo.playlistItems && plInfo.playlistItems.length > 0);
  } catch (err) {
    console.log('Playlist fallback check:', err);
  }
  results.push({ test: 'Playlist analysis', pass: plPass });

  console.log('\n=== TEST 4: Direct File Multi-Connection Download + Pause/Resume Integrity ===');
  // 8 MB random buffer with known SHA-256 hash
  const payloadBuf = crypto.randomBytes(8 * 1024 * 1024);
  const expectedHash = crypto.createHash('sha256').update(payloadBuf).digest('hex');
  const { server, port } = await startRangeTestServer(payloadBuf);
  const directUrl = `http://127.0.0.1:${port}/mz-large-test-archive.zip`;

  const dInfo = await manager.analyzeUrl(directUrl);
  console.log(`Direct file probe: ${dInfo.directFileInfo.filename}, size=${dInfo.directFileInfo.contentLength}, acceptRanges=${dInfo.directFileInfo.acceptRanges}, category=${dInfo.directFileInfo.category}`);

  const dTask = manager.addDownload({
    url: directUrl,
    mode: 'direct',
    title: dInfo.directFileInfo.filename,
    filename: dInfo.directFileInfo.filename,
    category: dInfo.directFileInfo.category,
  });

  // Wait until at least 15% downloaded, then PAUSE
  await new Promise((resolve) => {
    const onUpd = (t) => {
      if (t.id === dTask.id && t.downloadedBytes > 1024 * 1024) {
        manager.off('task-updated', onUpd);
        resolve();
      }
    };
    manager.on('task-updated', onUpd);
  });

  const beforePauseBytes = manager.getTasks().find((x) => x.id === dTask.id).downloadedBytes;
  manager.pauseTask(dTask.id);
  await new Promise((r) => setTimeout(r, 600));
  const pausedTask = manager.getTasks().find((x) => x.id === dTask.id);
  const partExistsOnD = pausedTask.tempPath && pausedTask.tempPath.startsWith('D:') && fs.existsSync(pausedTask.tempPath);
  const stateExistsOnD = pausedTask.tempPath && fs.existsSync(`${pausedTask.tempPath}.mzstate.json`);
  console.log(`Paused at ${beforePauseBytes} bytes. .mzpart on D:=${partExistsOnD}, .mzstate.json on D:=${stateExistsOnD}`);

  // RESUME
  manager.resumeTask(dTask.id);
  const dDone = await waitForTask(manager, dTask.id, 60000);
  server.close();

  const actualHash = crypto.createHash('sha256').update(fs.readFileSync(dDone.outputPath)).digest('hex');
  const hashMatch = actualHash === expectedHash;
  console.log(`Direct resumed file: ${dDone.outputPath}, SHA-256 match=${hashMatch ? 'PASS' : 'FAIL'}, category folder=${path.basename(path.dirname(dDone.outputPath))}`);
  results.push({ test: 'Direct multi-connection + Pause/Resume SHA-256', pass: partExistsOnD && stateExistsOnD && hashMatch, output: dDone.outputPath });

  console.log('\n=== TEST 5: Local Bridge Server Auth & Health ===');
  const bridge = new LocalBridgeServer(manager);
  const bridgePort = await bridge.start();
  const healthRes = await fetch(`http://127.0.0.1:${bridgePort}/health`).then((r) => r.json());
  const unauthRes = await fetch(`http://127.0.0.1:${bridgePort}/downloads`).then((r) => r.status);
  const authRes = await fetch(`http://127.0.0.1:${bridgePort}/downloads`, {
    headers: { 'X-MZ-Token': manager.getSettings().apiToken },
  }).then((r) => r.json());
  bridge.stop();
  const bridgePass = Boolean(healthRes.ok && unauthRes === 401 && authRes.ok);
  console.log(`Local Bridge: health=${healthRes.ok}, unauthStatus=${unauthRes}, authOk=${authRes.ok} -> ${bridgePass ? 'PASS' : 'FAIL'}`);
  results.push({ test: 'Local bridge auth & health', pass: bridgePass });

  console.log('\n=== SUMMARY ===');
  console.table(results);
  const allPassed = results.every((r) => r.pass);
  process.exit(allPassed ? 0 : 1);
}

main().catch((err) => {
  console.error('E2E TEST ERROR:', err);
  process.exit(1);
});
