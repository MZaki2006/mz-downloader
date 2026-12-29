import * as fs from 'fs';
import * as path from 'path';
import * as http from 'http';
import * as https from 'https';
import { spawn } from 'child_process';
import { sanitizeFilename } from '@mz/shared';
import { ensureDir, ensureUniqueFilePath } from './paths';

function fetchBuffer(urlStr: string, headers: Record<string, string>, redirects = 5): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const mod = parsed.protocol === 'https:' ? https : http;
    const req = mod.get(urlStr, { headers, timeout: 20000 }, (res) => {
      const st = res.statusCode || 0;
      if (st >= 300 && st < 400 && res.headers.location && redirects > 0) {
        res.resume();
        fetchBuffer(new URL(res.headers.location, urlStr).toString(), headers, redirects - 1)
          .then(resolve)
          .catch(reject);
        return;
      }
      if (st < 200 || st >= 300) {
        res.resume();
        reject(new Error(`HTTP ${st} fetching page image`));
        return;
      }
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error('Image fetch timeout'));
    });
  });
}

function getJpegDimensions(buf: Buffer): { width: number; height: number } {
  let i = 2;
  while (i < buf.length - 9) {
    if (buf[i] !== 0xff) {
      i++;
      continue;
    }
    const marker = buf[i + 1];
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      const height = buf.readUInt16BE(i + 5);
      const width = buf.readUInt16BE(i + 7);
      return { width: width || 595, height: height || 842 };
    }
    const len = buf.readUInt16BE(i + 2);
    if (len < 2) break;
    i += 2 + len;
  }
  return { width: 595, height: 842 };
}

function convertToJpegWithFfmpeg(ffmpegPath: string, inputPath: string, outputPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(ffmpegPath, ['-y', '-i', inputPath, '-q:v', '3', outputPath], { windowsHide: true });
    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0 && fs.existsSync(outputPath)));
  });
}

/**
 * Pure-Node multi-page PDF builder embedding JPEG page streams directly as /DCTDecode XObjects.
 */
function buildPdfFromJpegs(jpegBuffers: Buffer[]): Buffer {
  const objects: Buffer[] = [];
  const addObj = (body: Buffer | string) => {
    objects.push(typeof body === 'string' ? Buffer.from(body, 'latin1') : body);
    return objects.length; // 1-based object number
  };

  // Reserve obj 1 (Catalog) and obj 2 (Pages)
  addObj('');
  addObj('');

  const pageIds: number[] = [];
  for (let idx = 0; idx < jpegBuffers.length; idx++) {
    const jpg = jpegBuffers[idx];
    const { width, height } = getJpegDimensions(jpg);
    const imgHeader = Buffer.from(
      `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpg.length} >>\nstream\n`,
      'latin1'
    );
    const imgFooter = Buffer.from('\nendstream', 'latin1');
    const imgObjId = addObj(Buffer.concat([imgHeader, jpg, imgFooter]));

    const contentStream = `q\n${width} 0 0 ${height} 0 0 cm\n/Im0 Do\nQ\n`;
    const contentObjId = addObj(
      `<< /Length ${contentStream.length} >>\nstream\n${contentStream}endstream`
    );

    const pageObjId = addObj(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Resources << /XObject << /Im0 ${imgObjId} 0 R >> >> /Contents ${contentObjId} 0 R >>`
    );
    pageIds.push(pageObjId);
  }

  objects[0] = Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1');
  objects[1] = Buffer.from(
    `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`,
    'latin1'
  );

  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n%\xFF\xFF\xFF\xFF\n', 'latin1')];
  const offsets: number[] = [0];
  let offset = chunks[0].length;

  for (let i = 0; i < objects.length; i++) {
    offsets.push(offset);
    const head = Buffer.from(`${i + 1} 0 obj\n`, 'latin1');
    const tail = Buffer.from('\nendobj\n', 'latin1');
    const full = Buffer.concat([head, objects[i], tail]);
    chunks.push(full);
    offset += full.length;
  }

  const xrefOffset = offset;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  xref += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  chunks.push(Buffer.from(xref, 'latin1'));
  return Buffer.concat(chunks);
}

export async function downloadFlipbookPages(opts: {
  title: string;
  imageUrls: string[];
  destinationDir: string;
  ffmpegPath: string;
  headers?: Record<string, string>;
  combineToPdf: boolean;
}): Promise<{ outputPath: string; pageCount: number; totalBytes: number }> {
  const safeBook = sanitizeFilename(opts.title || 'E-Book', 100);
  const bookFolder = path.join(opts.destinationDir, safeBook);
  ensureDir(bookFolder);

  const reqHeaders: Record<string, string> = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) MZDownloader/1.1',
    ...(opts.headers || {}),
  };

  const savedFiles: string[] = [];
  const jpegBuffers: Buffer[] = [];
  let totalBytes = 0;

  for (let i = 0; i < opts.imageUrls.length; i++) {
    const url = opts.imageUrls[i];
    const buf = await fetchBuffer(url, reqHeaders);
    // Reject HTML login pages pretending to be images
    const headStr = buf.subarray(0, 16).toString('latin1').toLowerCase();
    if (headStr.includes('<html') || headStr.includes('<!doc')) {
      continue;
    }
    const isJpeg = buf[0] === 0xff && buf[1] === 0xd8;
    const ext = isJpeg ? 'jpg' : buf[0] === 0x89 && buf[1] === 0x50 ? 'png' : 'img';
    const filePath = path.join(bookFolder, `page_${String(i + 1).padStart(3, '0')}.${ext}`);
    fs.writeFileSync(filePath, buf);
    savedFiles.push(filePath);
    totalBytes += buf.length;

    if (opts.combineToPdf) {
      if (isJpeg) {
        jpegBuffers.push(buf);
      } else {
        const tmpJpg = path.join(bookFolder, `page_${String(i + 1).padStart(3, '0')}_conv.jpg`);
        const ok = await convertToJpegWithFfmpeg(opts.ffmpegPath, filePath, tmpJpg);
        if (ok) {
          jpegBuffers.push(fs.readFileSync(tmpJpg));
          try { fs.unlinkSync(tmpJpg); } catch {}
        }
      }
    }
  }

  if (savedFiles.length === 0) {
    throw new Error('INVALID_PDF_HTML: Could not download valid book pages (session may require login).');
  }

  if (opts.combineToPdf && jpegBuffers.length > 0) {
    const pdfPath = ensureUniqueFilePath(opts.destinationDir, `${safeBook}.pdf`);
    const pdfBuf = buildPdfFromJpegs(jpegBuffers);
    fs.writeFileSync(pdfPath, pdfBuf);
    return { outputPath: pdfPath, pageCount: jpegBuffers.length, totalBytes: pdfBuf.length };
  }

  return { outputPath: bookFolder, pageCount: savedFiles.length, totalBytes };
}
