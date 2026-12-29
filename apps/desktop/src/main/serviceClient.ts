import * as http from 'http';
import * as fs from 'fs';
import * as path from 'path';
import { spawn } from 'child_process';

export interface ServiceConfig {
  apiPort: number;
  apiToken: string;
}

export class ServiceClient {
  private port = 45731;
  private token = '';
  private sseReq: http.ClientRequest | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(private dataDir: string, private serviceExePath: string) {
    this.reloadConfig();
  }

  reloadConfig(): ServiceConfig {
    try {
      const settingsPath = path.join(this.dataDir, 'settings.json');
      if (fs.existsSync(settingsPath)) {
        const raw = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
        if (raw.apiPort) this.port = Number(raw.apiPort) || 45731;
        if (raw.apiToken) this.token = String(raw.apiToken);
      }
    } catch {
      // ignore
    }
    return { apiPort: this.port, apiToken: this.token };
  }

  getConfig(): ServiceConfig {
    return { apiPort: this.port, apiToken: this.token };
  }

  private checkHealth(): Promise<boolean> {
    return new Promise((resolve) => {
      const req = http.get(
        {
          hostname: '127.0.0.1',
          port: this.port,
          path: '/health',
          headers: { 'X-MZ-Token': this.token },
          timeout: 800,
        },
        (res) => {
          res.resume();
          resolve(res.statusCode === 200);
        }
      );
      req.on('error', () => resolve(false));
      req.on('timeout', () => {
        req.destroy();
        resolve(false);
      });
    });
  }

  async ensureServiceRunning(): Promise<boolean> {
    this.reloadConfig();
    if (await this.checkHealth()) {
      this.reloadConfig();
      return true;
    }

    if (fs.existsSync(this.serviceExePath)) {
      try {
        const child = spawn(this.serviceExePath, [], {
          cwd: path.dirname(this.serviceExePath),
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        });
        child.unref();
      } catch {
        // ignore
      }
    }

    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 150));
      this.reloadConfig();
      if (await this.checkHealth()) {
        this.reloadConfig();
        return true;
      }
    }
    return false;
  }

  request<T = any>(method: 'GET' | 'POST', endpoint: string, body?: unknown): Promise<T> {
    return new Promise((resolve, reject) => {
      const payload = body !== undefined ? JSON.stringify(body) : undefined;
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: this.port,
          path: endpoint,
          method,
          headers: {
            'X-MZ-Token': this.token,
            ...(payload !== undefined
              ? {
                  'Content-Type': 'application/json; charset=utf-8',
                  'Content-Length': Buffer.byteLength(payload, 'utf-8'),
                }
              : {}),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf-8');
            try {
              resolve(JSON.parse(text) as T);
            } catch {
              resolve({ ok: res.statusCode === 200 } as T);
            }
          });
        }
      );
      req.on('error', (err) => reject(err));
      if (payload !== undefined) req.write(payload);
      req.end();
    });
  }

  connectEvents(onEvent: (eventName: string, data: any) => void): void {
    this.stopped = false;
    const connect = () => {
      if (this.stopped) return;
      this.reloadConfig();
      const req = http.get(
        {
          hostname: '127.0.0.1',
          port: this.port,
          path: '/events',
          headers: { Accept: 'text/event-stream', 'X-MZ-Token': this.token },
        },
        (res) => {
          let buf = '';
          res.on('data', (chunk) => {
            buf += chunk.toString('utf-8');
            let idx: number;
            while ((idx = buf.indexOf('\n\n')) !== -1) {
              const block = buf.slice(0, idx);
              buf = buf.slice(idx + 2);
              let evName = '';
              let dataStr = '';
              for (const line of block.split('\n')) {
                if (line.startsWith('event:')) evName = line.slice(6).trim();
                else if (line.startsWith('data:')) dataStr += line.slice(5).trim();
              }
              if (evName && dataStr) {
                try {
                  onEvent(evName, JSON.parse(dataStr));
                } catch {
                  // ignore malformed frame
                }
              }
            }
          });
          res.on('end', () => scheduleReconnect());
          res.on('error', () => scheduleReconnect());
        }
      );
      req.on('error', () => scheduleReconnect());
      this.sseReq = req;
    };

    const scheduleReconnect = () => {
      if (this.stopped) return;
      if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
      this.reconnectTimer = setTimeout(connect, 1000);
    };

    connect();
  }

  disconnect(): void {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.sseReq) {
      this.sseReq.destroy();
      this.sseReq = null;
    }
  }
}
