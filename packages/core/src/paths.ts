import * as fs from 'fs';
import * as path from 'path';
import { DownloadCategory, AppSettings, sanitizeFilename } from '@mz/shared';

export interface RuntimePaths {
  binDir: string;
  ytdlpPath: string;
  ffmpegPath: string;
  ffprobePath: string;
  dataDir: string;
  extensionDir: string;
  defaultDownloadsDir: string;
}

export function ensureDir(dirPath: string): void {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

/**
 * Ensures we never overwrite an existing file by auto-renaming:
 * file.mp4 -> file (1).mp4 -> file (2).mp4
 */
export function ensureUniqueFilePath(dir: string, filename: string): string {
  ensureDir(dir);
  const safeName = sanitizeFilename(filename);
  const parsed = path.parse(safeName);
  let candidate = path.join(dir, safeName);
  let counter = 1;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${parsed.name} (${counter})${parsed.ext}`);
    counter++;
  }
  return candidate;
}

export function resolveDestinationDir(
  settings: AppSettings,
  category: DownloadCategory,
  explicitDir?: string
): string {
  if (explicitDir && explicitDir.trim()) {
    ensureDir(explicitDir);
    return explicitDir;
  }
  const base = settings.defaultDownloadDir;
  if (!settings.autoSortCategories) {
    ensureDir(base);
    return base;
  }
  const catDir = settings.categoryFolders?.[category];
  const target = catDir && catDir.trim() ? catDir : path.join(base, category);
  ensureDir(target);
  return target;
}
