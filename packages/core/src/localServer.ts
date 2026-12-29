import * as http from 'http';
import { DownloadManager } from './downloadManager';
import { DownloadRequest, InterceptRequest, mapToFriendlyError } from '@mz/shared';

export interface LocalBridgeCallbacks {
  onFocusWindow?: () => void;
  onOpenAnalyzeUrl?: (url: string) => void;
  onInterceptDownload?: (req: InterceptRequest) => Promise<{ accepted: boolean }>;
}

/**
 * Local-only HTTP API server bound to 127.0.0.1 for the Chrome/Edge extension.
 * Never sends data outside the user's machine; protected by a local random token.
 */
export class LocalBridgeServer {
  private server: http.Server | null = null;

  constructor(
    private manager: DownloadManager,
    private callbacks: LocalBridgeCallbacks = {}
  ) {}

  start(): Promise<number> {
    return new Promise((resolve, reject) => {
      const settings = this.manager.getSettings();
      const port = settings.apiPort || 45731;

      this.server = http.createServer(async (req, res) => {
        // Strict local CORS headers for Chromium extension
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-MZ-Token');

        if (req.method === 'OPTIONS') {
          res.writeHead(204);
          res.end();
          return;
        }

        const currentSettings = this.manager.getSettings();
        const urlObj = new URL(req.url || '/', `http://127.0.0.1:${port}`);
        const pathname = urlObj.pathname;

        const sendJson = (status: number, body: unknown) => {
          res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(body));
        };

        // Health endpoint (used by extension to check if desktop app is running)
        if (req.method === 'GET' && pathname === '/health') {
          sendJson(200, {
            ok: true,
            app: 'MZ Downloader',
            version: '1.0.0',
            language: currentSettings.language,
            interceptBrowserDownloads: currentSettings.interceptBrowserDownloads,
            pdfAutoDetect: currentSettings.pdfAutoDetect !== false,
            skipDownloadInfoDialog: Boolean(currentSettings.skipDownloadInfoDialog),
            interceptMinSizeKB: currentSettings.interceptMinSizeKB || 0,
            interceptExcludedSites: currentSettings.interceptExcludedSites || [],
            interceptExcludedExtensions: currentSettings.interceptExcludedExtensions || [],
            sitePdfActions: currentSettings.sitePdfActions || {},
          });
          return;
        }

        // Authenticate all other endpoints with local token
        const token = req.headers['x-mz-token'];
        if (token !== currentSettings.apiToken) {
          sendJson(401, { ok: false, error: 'Unauthorized: invalid local token' });
          return;
        }

        const readBody = (): Promise<any> =>
          new Promise((resolveBody, rejectBody) => {
            let data = '';
            req.on('data', (chunk) => {
              data += chunk.toString('utf-8');
              if (data.length > 2 * 1024 * 1024) {
                rejectBody(new Error('Payload too large'));
              }
            });
            req.on('end', () => {
              try {
                resolveBody(data ? JSON.parse(data) : {});
              } catch {
                resolveBody({});
              }
            });
            req.on('error', rejectBody);
          });

        try {
          if (req.method === 'POST' && pathname === '/analyze') {
            const body = await readBody();
            if (!body.url) {
              sendJson(400, { ok: false, error: 'Missing url' });
              return;
            }
            const result = await this.manager.analyzeUrl(body.url);
            sendJson(200, { ok: true, data: result });
            return;
          }

          if (req.method === 'POST' && pathname === '/download') {
            const body = (await readBody()) as DownloadRequest;
            if (!body.url) {
              sendJson(400, { ok: false, error: 'Missing url' });
              return;
            }
            const task = this.manager.addDownload(body);
            sendJson(200, { ok: true, task });
            return;
          }

          if (req.method === 'POST' && pathname === '/intercept') {
            const body = (await readBody()) as InterceptRequest;
            if (!body.url) {
              sendJson(400, { ok: false, error: 'Missing url' });
              return;
            }
            if (this.callbacks.onInterceptDownload) {
              const result = await this.callbacks.onInterceptDownload(body);
              sendJson(200, { ok: true, accepted: result.accepted });
            } else {
              const task = this.manager.addDownload({
                url: body.url,
                mode: body.mode || 'direct',
                filename: body.filename,
                title: body.filename,
                estimatedTotalBytes: body.sizeBytes,
                verifyPdfMagic: Boolean(body.isPdfPrompt),
                headers: {
                  ...(body.cookies ? { Cookie: body.cookies } : {}),
                  ...(body.referrer ? { Referer: body.referrer } : {}),
                  ...(body.userAgent ? { 'User-Agent': body.userAgent } : {}),
                },
              });
              sendJson(200, { ok: true, accepted: true, task });
            }
            return;
          }

          if (req.method === 'POST' && pathname === '/download-flipbook') {
            const body = await readBody();
            if (!Array.isArray(body.imageUrls) || body.imageUrls.length === 0) {
              sendJson(400, { ok: false, error: 'Missing imageUrls' });
              return;
            }
            const resObj = await this.manager.downloadFlipbook({
              title: body.title || 'E-Book',
              imageUrls: body.imageUrls,
              headers: {
                ...(body.cookies ? { Cookie: body.cookies } : {}),
                ...(body.referrer ? { Referer: body.referrer } : {}),
                ...(body.userAgent ? { 'User-Agent': body.userAgent } : {}),
              },
              combineToPdf: Boolean(body.combineToPdf),
            });
            sendJson(200, { ok: true, data: resObj });
            return;
          }

          if (req.method === 'POST' && pathname === '/open-url') {
            const body = await readBody();
            if (body.url) {
              this.callbacks.onOpenAnalyzeUrl?.(body.url);
            }
            this.callbacks.onFocusWindow?.();
            sendJson(200, { ok: true });
            return;
          }

          if (req.method === 'GET' && pathname === '/downloads') {
            const tasks = this.manager.getTasks().slice(0, 20);
            sendJson(200, { ok: true, tasks });
            return;
          }

          if (req.method === 'POST' && pathname === '/settings/intercept') {
            const body = await readBody();
            const updated = this.manager.updateSettings({
              interceptBrowserDownloads: Boolean(body.enabled),
            });
            sendJson(200, {
              ok: true,
              interceptBrowserDownloads: updated.interceptBrowserDownloads,
            });
            return;
          }

          sendJson(404, { ok: false, error: 'Not found' });
        } catch (err) {
          const friendly = mapToFriendlyError(err);
          sendJson(500, { ok: false, error: friendly });
        }
      });

      this.server.on('error', (err) => reject(err));
      this.server.listen(port, '127.0.0.1', () => {
        resolve(port);
      });
    });
  }

  stop(): void {
    if (this.server) {
      this.server.close();
      this.server = null;
    }
  }
}
