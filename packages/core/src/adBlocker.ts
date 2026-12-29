import * as fs from 'fs';
import * as path from 'path';
import * as https from 'https';
import { ensureDir } from './paths';

// Built-in core ad/tracker/popup domain list (EasyList/EasyPrivacy/Peter Lowe inspired)
const DEFAULT_BLOCKED_DOMAINS = [
  'doubleclick.net',
  'googlesyndication.com',
  'googleadservices.com',
  'google-analytics.com',
  'googletagmanager.com',
  'adservice.google.com',
  'pagead2.googlesyndication.com',
  'tpc.googlesyndication.com',
  'ads.youtube.com',
  'adnxs.com',
  'adsrvr.org',
  'advertising.com',
  'amazon-adsystem.com',
  'taboola.com',
  'outbrain.com',
  'criteo.com',
  'criteo.net',
  'pubmatic.com',
  'rubiconproject.com',
  'openx.net',
  'casalemedia.com',
  'indexww.com',
  'mgid.com',
  'revcontent.com',
  'popads.net',
  'popcash.net',
  'propellerads.com',
  'adsterra.com',
  'exoclick.com',
  'juicyads.com',
  'trafficjunky.net',
  'scorecardresearch.com',
  'quantserve.com',
  'hotjar.com',
  'clarity.ms',
  'facebook.net',
  'ads-twitter.com',
  'analytics.tiktok.com',
  'moatads.com',
  'doubleverify.com',
  'adsafeprotected.com',
  'bidswitch.net',
  'sharethrough.com',
  'smartadserver.com',
  'yieldmo.com',
  'zedo.com',
  'adroll.com',
  'mediavine.com',
  'adthrive.com',
  'ezoic.net',
  'skimresources.com',
  'viglink.com',
];

const BLOCKED_URL_PATTERNS = [
  /\/ads\/|\/adserver\/|\/adsystem\/|\/pagead\/|\/ptracking/i,
  /\/popunder|\/popup\.js|\/banners\/ad/i,
  /doubleclick\.net|googlesyndication\.com|googleadservices\.com/i,
  /youtube\.com\/api\/stats\/ads|youtube\.com\/pagead\//i,
];

export class AdBlocker {
  private blockedDomains = new Set<string>(DEFAULT_BLOCKED_DOMAINS);
  private listPath: string;
  private totalBlocked = 0;

  constructor(private dataDir: string) {
    ensureDir(dataDir);
    this.listPath = path.join(dataDir, 'adblock-domains.txt');
    this.loadLocalList();
  }

  private loadLocalList(): void {
    try {
      if (fs.existsSync(this.listPath)) {
        const lines = fs.readFileSync(this.listPath, 'utf-8').split(/\r?\n/);
        for (const line of lines) {
          const clean = line.trim().toLowerCase();
          if (clean && !clean.startsWith('#') && !clean.startsWith('!')) {
            this.blockedDomains.add(clean);
          }
        }
      }
    } catch {
      // keep defaults
    }
  }

  /**
   * Updates filter list in background from maintained Peter Lowe adserver list (lightweight & fast).
   */
  updateFilterList(): Promise<{ ok: boolean; count: number }> {
    return new Promise((resolve) => {
      const url =
        'https://pgl.yoyo.org/adservers/serverlist.php?hostformat=nohtml&showintro=0&mimetype=plaintext';
      const req = https.get(url, { timeout: 15000 }, (res) => {
        if ((res.statusCode || 0) !== 200) {
          res.resume();
          resolve({ ok: false, count: this.blockedDomains.size });
          return;
        }
        let body = '';
        res.on('data', (c) => (body += c.toString('utf-8')));
        res.on('end', () => {
          const lines = body
            .split(/\r?\n/)
            .map((l) => l.trim().toLowerCase())
            .filter((l) => l && !l.startsWith('#') && /^[a-z0-9.-]+\.[a-z]{2,}$/.test(l));
          if (lines.length > 500) {
            for (const d of lines) this.blockedDomains.add(d);
            try {
              fs.writeFileSync(this.listPath, lines.join('\n'), 'utf-8');
            } catch {
              // ignore
            }
            resolve({ ok: true, count: this.blockedDomains.size });
          } else {
            resolve({ ok: false, count: this.blockedDomains.size });
          }
        });
      });
      req.on('error', () => resolve({ ok: false, count: this.blockedDomains.size }));
      req.on('timeout', () => {
        req.destroy();
        resolve({ ok: false, count: this.blockedDomains.size });
      });
    });
  }

  shouldBlock(requestUrl: string, pageHost: string, enabled: boolean, allowlist: string[]): boolean {
    if (!enabled) return false;
    const normalizedPageHost = (pageHost || '').toLowerCase().replace(/^www\./, '');
    if (
      normalizedPageHost &&
      allowlist.some((a) => {
        const clean = a.toLowerCase().replace(/^www\./, '');
        return normalizedPageHost === clean || normalizedPageHost.endsWith(`.${clean}`);
      })
    ) {
      return false;
    }

    try {
      const u = new URL(requestUrl);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
      const host = u.hostname.toLowerCase();

      // Check exact domain & parent domains
      const parts = host.split('.');
      for (let i = 0; i <= parts.length - 2; i++) {
        const candidate = parts.slice(i).join('.');
        if (this.blockedDomains.has(candidate)) {
          this.totalBlocked++;
          return true;
        }
      }

      // Check URL path patterns
      for (const rx of BLOCKED_URL_PATTERNS) {
        if (rx.test(requestUrl)) {
          this.totalBlocked++;
          return true;
        }
      }
    } catch {
      return false;
    }
    return false;
  }

  getStats(): { ruleCount: number; totalBlocked: number } {
    return { ruleCount: this.blockedDomains.size, totalBlocked: this.totalBlocked };
  }
}
