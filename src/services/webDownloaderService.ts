/**
 * Unified Universal Social Media Downloader Service
 * Shared by both the Web Interface (/api/downloader/*) and the Telegram Bot.
 * Routes media through the Python FastAPI microservice (yt-dlp + gallery-dl + FFmpeg)
 * when configured, and seamlessly falls back to the built-in pure-HTTP media engine.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  identifyPlatform,
  extractDynamicQualityOptions,
  getStandardQualityOptions,
  formatDuration,
  formatFileSize,
  type VideoFormatOption,
} from './mediaParser.ts';
import { extractMediaInfo, downloadMedia, type DownloadResult } from './mediaDownloader.ts';
import {
  isPythonBackendConfigured,
  checkPythonBackendHealth,
  fetchMediaInfoViaPythonBackend,
  downloadViaPythonBackend,
} from './pythonBackendBridge.ts';
import { getDb } from './database.ts';
import { AsyncSemaphore, validateSafeHttpUrl } from '../utils/resilience.ts';

const execFileAsync = promisify(execFile);

export const WEB_DOWNLOAD_DIR = path.resolve(process.env.WEB_DOWNLOAD_DIR || '/tmp/downloads');
const JOB_FILE_TTL_MS = Math.max(5 * 60_000, parseInt(process.env.WEB_FILE_TTL_MS || String(15 * 60_000), 10) || 15 * 60_000);
const MAX_WEB_DOWNLOAD_BYTES = Math.min(
  250 * 1024 * 1024,
  Math.max(20 * 1024 * 1024, (parseInt(process.env.MAX_WEB_FILE_SIZE_MB || '200', 10) || 200) * 1024 * 1024)
);
const webDownloadSemaphore = new AsyncSemaphore(
  Math.max(1, Math.min(6, parseInt(process.env.MAX_CONCURRENT_WEB_DOWNLOADS || '3', 10) || 3))
);

export type DownloadJobStatus = 'queued' | 'analyzing' | 'downloading' | 'processing' | 'completed' | 'failed';
export type DownloadFormatType = 'video' | 'audio' | 'gallery';

export interface AnalyzedMediaResult {
  url: string;
  cleanUrl: string;
  platform: string;
  platformNameEn: string;
  platformNameFa: string;
  title: string;
  uploader: string;
  thumbnail: string;
  duration: number;
  durationFormatted: string;
  engine: 'yt-dlp' | 'gallery-dl' | 'http-fallback';
  isGallery: boolean;
  galleryCount: number;
  formats: VideoFormatOption[];
  audioFormats: VideoFormatOption[];
  supportsGallery: boolean;
}

export interface DownloadJobRecord {
  id: string;
  url: string;
  platform: string;
  title: string;
  uploader: string;
  thumbnail: string;
  duration: number;
  qualityId: string;
  formatType: DownloadFormatType;
  engine: string;
  source: 'web' | 'telegram';
  status: DownloadJobStatus;
  progress: number;
  stage: string;
  fileName: string | null;
  filePath: string | null;
  mimeType: string | null;
  fileSizeBytes: number;
  fileSizeFormatted: string;
  downloadUrl: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
  expiresAt: string | null;
}

const ALLOWED_QUALITY_IDS = new Set([
  'best',
  'best_1080',
  'best_720',
  'best_480',
  'best_360',
  'best_240',
  'best_audio',
  'standard_audio',
  'best_audio_m4a',
  'gallery',
]);

function ensureDownloadDir(): void {
  if (!fs.existsSync(WEB_DOWNLOAD_DIR)) {
    fs.mkdirSync(WEB_DOWNLOAD_DIR, { recursive: true, mode: 0o700 });
  }
}

export function sanitizeQualityId(raw: unknown, formatType: DownloadFormatType): string {
  if (formatType === 'gallery') return 'gallery';
  const cleaned = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (ALLOWED_QUALITY_IDS.has(cleaned)) {
    return cleaned;
  }
  if (formatType === 'audio') return 'best_audio';
  return 'best_1080';
}

export function sanitizeFormatType(raw: unknown): DownloadFormatType {
  if (raw === 'audio' || raw === 'gallery') return raw;
  return 'video';
}

function rowToJobRecord(row: any): DownloadJobRecord {
  const id = String(row.id);
  const status = (row.status || 'queued') as DownloadJobStatus;
  const fileSizeBytes = Number(row.file_size_bytes || 0);
  const fileExists = Boolean(row.file_path && fs.existsSync(String(row.file_path)));
  const isExpired = row.expires_at ? Date.now() > Date.parse(String(row.expires_at)) : false;

  return {
    id,
    url: String(row.url || ''),
    platform: String(row.platform || 'other'),
    title: String(row.title || 'Media Download'),
    uploader: String(row.uploader || ''),
    thumbnail: String(row.thumbnail || ''),
    duration: Number(row.duration || 0),
    qualityId: String(row.quality_id || 'best'),
    formatType: sanitizeFormatType(row.format_type),
    engine: String(row.engine || 'auto'),
    source: row.source === 'telegram' ? 'telegram' : 'web',
    status,
    progress: Number(row.progress || 0),
    stage: String(row.stage || status),
    fileName: row.file_name ? String(row.file_name) : null,
    filePath: null, // Never leak server filesystem paths to API clients
    mimeType: row.mime_type ? String(row.mime_type) : null,
    fileSizeBytes,
    fileSizeFormatted: fileSizeBytes > 0 ? formatFileSize(fileSizeBytes) : '',
    downloadUrl: status === 'completed' && fileExists && !isExpired ? `/api/downloader/file/${id}` : null,
    errorMessage: row.error_message ? String(row.error_message) : null,
    createdAt: String(row.created_at || new Date().toISOString()),
    updatedAt: String(row.updated_at || new Date().toISOString()),
    expiresAt: row.expires_at ? String(row.expires_at) : null,
  };
}

function insertJobRow(job: {
  id: string;
  url: string;
  platform: string;
  title: string;
  uploader?: string;
  thumbnail?: string;
  duration?: number;
  qualityId: string;
  formatType: DownloadFormatType;
  engine: string;
  source: 'web' | 'telegram';
  status: DownloadJobStatus;
  progress: number;
  stage: string;
  fileName?: string | null;
  filePath?: string | null;
  mimeType?: string | null;
  fileSizeBytes?: number;
  expiresAt?: string | null;
}): void {
  const db = getDb();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO web_download_jobs (
      id, url, platform, title, uploader, thumbnail, duration,
      quality_id, format_type, engine, source, status, progress, stage,
      file_name, file_path, mime_type, file_size_bytes, error_message,
      created_at, updated_at, expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`
  ).run(
    job.id,
    job.url.slice(0, 1000),
    job.platform.slice(0, 40),
    job.title.slice(0, 200),
    (job.uploader || '').slice(0, 120),
    (job.thumbnail || '').slice(0, 1000),
    Math.max(0, Math.floor(job.duration || 0)),
    job.qualityId.slice(0, 32),
    job.formatType,
    job.engine.slice(0, 32),
    job.source,
    job.status,
    Math.max(0, Math.min(100, Math.round(job.progress))),
    job.stage.slice(0, 80),
    job.fileName || null,
    job.filePath || null,
    job.mimeType || null,
    Math.max(0, Math.floor(job.fileSizeBytes || 0)),
    now,
    now,
    job.expiresAt || null
  );
}

function updateJobRow(
  id: string,
  patch: Partial<{
    title: string;
    uploader: string;
    thumbnail: string;
    duration: number;
    engine: string;
    status: DownloadJobStatus;
    progress: number;
    stage: string;
    fileName: string | null;
    filePath: string | null;
    mimeType: string | null;
    fileSizeBytes: number;
    errorMessage: string | null;
    expiresAt: string | null;
  }>
): void {
  const db = getDb();
  const fields: string[] = [];
  const values: any[] = [];

  const map: Record<string, string> = {
    title: 'title',
    uploader: 'uploader',
    thumbnail: 'thumbnail',
    duration: 'duration',
    engine: 'engine',
    status: 'status',
    progress: 'progress',
    stage: 'stage',
    fileName: 'file_name',
    filePath: 'file_path',
    mimeType: 'mime_type',
    fileSizeBytes: 'file_size_bytes',
    errorMessage: 'error_message',
    expiresAt: 'expires_at',
  };

  for (const [k, col] of Object.entries(map)) {
    if (Object.prototype.hasOwnProperty.call(patch, k)) {
      fields.push(`${col} = ?`);
      values.push((patch as any)[k]);
    }
  }
  fields.push('updated_at = ?');
  values.push(new Date().toISOString());
  values.push(id);

  db.prepare(`UPDATE web_download_jobs SET ${fields.join(', ')} WHERE id = ?`).run(...values);
}

export function cleanupExpiredDownloadFiles(): number {
  ensureDownloadDir();
  let removed = 0;
  const now = Date.now();
  try {
    const entries = fs.readdirSync(WEB_DOWNLOAD_DIR);
    for (const name of entries) {
      const fullPath = path.resolve(WEB_DOWNLOAD_DIR, name);
      if (!fullPath.startsWith(WEB_DOWNLOAD_DIR + path.sep)) continue;
      try {
        const stat = fs.statSync(fullPath);
        if (stat.isFile() && now - stat.mtimeMs > JOB_FILE_TTL_MS) {
          fs.unlinkSync(fullPath);
          removed++;
        }
      } catch {}
    }
  } catch {}
  return removed;
}

async function detectLocalBinary(bin: string): Promise<{ available: boolean; version?: string }> {
  try {
    const args = bin === 'ffmpeg' ? ['-version'] : ['--version'];
    const { stdout } = await execFileAsync(bin, args, { timeout: 3000 });
    const first = (stdout || '').trim().split('\n')[0]?.slice(0, 64);
    return { available: true, version: first || 'installed' };
  } catch {
    return { available: false };
  }
}

export async function getEngineCapabilities(): Promise<{
  pythonServiceConnected: boolean;
  engines: {
    ytDlp: { available: boolean; version?: string; source: string };
    galleryDl: { available: boolean; version?: string; source: string };
    ffmpeg: { available: boolean; version?: string; source: string };
    httpFallback: { available: boolean; source: string };
  };
  limits: {
    maxWebFileSizeMb: number;
    fileTtlMinutes: number;
    maxConcurrentJobs: number;
  };
}> {
  const pyConfigured = isPythonBackendConfigured();
  const pyHealth = pyConfigured ? await checkPythonBackendHealth() : { ok: false };
  const localFfmpeg = await detectLocalBinary('ffmpeg');
  const localYtDlp = pyHealth.ok ? { available: false } : await detectLocalBinary('yt-dlp');
  const localGalleryDl = pyHealth.ok ? { available: false } : await detectLocalBinary('gallery-dl');

  const ytAvailable = Boolean((pyHealth.ok && pyHealth.version && pyHealth.version !== 'unavailable') || localYtDlp.available);
  const gdlAvailable = Boolean((pyHealth.ok && pyHealth.galleryDlVersion && pyHealth.galleryDlVersion !== 'unavailable') || localGalleryDl.available);
  const ffmpegAvailable = Boolean((pyHealth.ok && pyHealth.ffmpegAvailable) || localFfmpeg.available);

  return {
    pythonServiceConnected: Boolean(pyHealth.ok),
    engines: {
      ytDlp: {
        available: ytAvailable,
        version: pyHealth.ok ? pyHealth.version : localYtDlp.version,
        source: pyHealth.ok ? 'python-fastapi' : localYtDlp.available ? 'local-cli' : 'unavailable',
      },
      galleryDl: {
        available: gdlAvailable,
        version: pyHealth.ok ? pyHealth.galleryDlVersion : localGalleryDl.version,
        source: pyHealth.ok ? 'python-fastapi' : localGalleryDl.available ? 'local-cli' : 'unavailable',
      },
      ffmpeg: {
        available: ffmpegAvailable,
        version: localFfmpeg.version || (pyHealth.ffmpegAvailable ? 'installed' : undefined),
        source: pyHealth.ok && pyHealth.ffmpegAvailable ? 'python-fastapi' : localFfmpeg.available ? 'local-cli' : 'unavailable',
      },
      httpFallback: {
        available: true,
        source: 'builtin-typescript',
      },
    },
    limits: {
      maxWebFileSizeMb: Math.round(MAX_WEB_DOWNLOAD_BYTES / (1024 * 1024)),
      fileTtlMinutes: Math.round(JOB_FILE_TTL_MS / 60_000),
      maxConcurrentJobs: Math.max(1, Math.min(6, parseInt(process.env.MAX_CONCURRENT_WEB_DOWNLOADS || '3', 10) || 3)),
    },
  };
}

/**
 * Analyze a user-submitted public URL using the unified engine pipeline:
 * 1. Python FastAPI microservice (yt-dlp / gallery-dl) when configured
 * 2. Built-in TypeScript media metadata extractor (shared with Telegram bot)
 */
export async function analyzeMediaUrl(rawUrl: string): Promise<AnalyzedMediaResult> {
  const safeUrl = validateSafeHttpUrl(rawUrl);
  const platformInfo = identifyPlatform(safeUrl);
  const cleanUrl = platformInfo.cleanUrl || safeUrl;
  const galleryFriendlyPlatform = ['instagram', 'pinterest', 'tumblr', 'reddit'].includes(platformInfo.platform);

  // 1. Prefer Python FastAPI microservice (yt-dlp + gallery-dl) when configured
  if (isPythonBackendConfigured()) {
    try {
      const pyInfo = await fetchMediaInfoViaPythonBackend(cleanUrl);
      const dynamicAll =
        pyInfo.formats.length > 0
          ? extractDynamicQualityOptions(pyInfo.formats, pyInfo.duration, platformInfo.platform)
          : getStandardQualityOptions(platformInfo.platform);
      const videoFormats = dynamicAll.filter((f) => !f.isAudioOnly && f.id !== 'find_song');
      const audioFormats: VideoFormatOption[] = [
        {
          id: 'best_audio',
          label: 'MP3 320kbps (Best)',
          labelFa: 'MP3 کیفیت عالی (320kbps)',
          resolution: '320kbps',
          ext: 'mp3',
          isAudioOnly: true,
          qualityRank: 1,
        },
        {
          id: 'standard_audio',
          label: 'MP3 128kbps (Compact)',
          labelFa: 'MP3 استاندارد (128kbps)',
          resolution: '128kbps',
          ext: 'mp3',
          isAudioOnly: true,
          qualityRank: 2,
        },
        {
          id: 'best_audio_m4a',
          label: 'M4A Original Audio',
          labelFa: 'صوت اصلی M4A',
          resolution: 'Original',
          ext: 'm4a',
          isAudioOnly: true,
          qualityRank: 3,
        },
      ];

      return {
        url: safeUrl,
        cleanUrl,
        platform: platformInfo.platform,
        platformNameEn: platformInfo.platformNameEn,
        platformNameFa: platformInfo.platformNameFa,
        title: pyInfo.title,
        uploader: pyInfo.uploader,
        thumbnail: pyInfo.thumbnail,
        duration: pyInfo.duration,
        durationFormatted: formatDuration(pyInfo.duration),
        engine: pyInfo.engine,
        isGallery: pyInfo.isGallery,
        galleryCount: pyInfo.galleryCount,
        formats: videoFormats,
        audioFormats,
        supportsGallery: pyInfo.isGallery || galleryFriendlyPlatform,
      };
    } catch {
      // Fall through cleanly to built-in TypeScript extractor
    }
  }

  // 2. Built-in unified extractor (shared directly with Telegram Bot)
  const info = await extractMediaInfo(cleanUrl);
  const videoFormats = (info.availableFormats || []).filter((f) => !f.isAudioOnly && f.id !== 'find_song');
  const audioFormats: VideoFormatOption[] = [
    {
      id: 'best_audio',
      label: 'MP3 320kbps (Best)',
      labelFa: 'MP3 کیفیت عالی (320kbps)',
      resolution: '320kbps',
      ext: 'mp3',
      isAudioOnly: true,
      qualityRank: 1,
    },
    {
      id: 'standard_audio',
      label: 'MP3 128kbps (Compact)',
      labelFa: 'MP3 استاندارد (128kbps)',
      resolution: '128kbps',
      ext: 'mp3',
      isAudioOnly: true,
      qualityRank: 2,
    },
  ];

  return {
    url: safeUrl,
    cleanUrl,
    platform: info.platform,
    platformNameEn: info.platformNameEn,
    platformNameFa: info.platformNameFa,
    title: info.title,
    uploader: info.uploader,
    thumbnail: info.thumbnail && /^https?:\/\//i.test(info.thumbnail) ? info.thumbnail : '',
    duration: info.duration,
    durationFormatted: info.durationFormatted,
    engine: 'http-fallback',
    isGallery: false,
    galleryCount: 0,
    formats: videoFormats,
    audioFormats,
    supportsGallery: galleryFriendlyPlatform,
  };
}

function safeOutputFilename(jobId: string, ext: string): { fileName: string; fullPath: string } {
  ensureDownloadDir();
  const cleanExt = (ext || 'mp4').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || 'mp4';
  const fileName = `${jobId}.${cleanExt}`;
  const fullPath = path.resolve(WEB_DOWNLOAD_DIR, fileName);
  if (!fullPath.startsWith(WEB_DOWNLOAD_DIR + path.sep)) {
    throw new Error('مسیر فایل نامعتبر است.');
  }
  return { fileName, fullPath };
}

/**
 * Register a media file already downloaded by the Telegram bot so the bot can share a secure
 * `/api/downloader/file/:id` link when the file exceeds Telegram's 50MB Bot API upload limit.
 */
export function registerTelegramDownloadForWebLink(
  download: DownloadResult,
  meta: { url: string; platform: string; qualityId: string; uploader?: string }
): { id: string; downloadPath: string } {
  cleanupExpiredDownloadFiles();
  const id = crypto.randomUUID();
  const isAudio = download.mimeType.startsWith('audio/') || download.ext === 'mp3' || download.ext === 'm4a';
  const ext = path.extname(download.fileName).replace(/^\./, '') || download.ext || (isAudio ? 'mp3' : 'mp4');
  const { fullPath } = safeOutputFilename(id, ext);

  if (download.bytes && download.bytes.byteLength > 0) {
    fs.writeFileSync(fullPath, Buffer.from(download.bytes), { mode: 0o600 });
  } else if (download.filePath && fs.existsSync(download.filePath)) {
    fs.copyFileSync(download.filePath, fullPath);
  } else {
    throw new Error('محتوای فایل برای ذخیره موقت در دسترس نیست.');
  }

  const expiresAt = new Date(Date.now() + JOB_FILE_TTL_MS).toISOString();
  insertJobRow({
    id,
    url: meta.url,
    platform: meta.platform,
    title: download.title || download.fileName,
    uploader: meta.uploader || '',
    thumbnail: '',
    duration: download.duration || 0,
    qualityId: meta.qualityId,
    formatType: isAudio ? 'audio' : 'video',
    engine: 'unified',
    source: 'telegram',
    status: 'completed',
    progress: 100,
    stage: 'completed',
    fileName: download.fileName,
    filePath: fullPath,
    mimeType: download.mimeType,
    fileSizeBytes: download.fileSizeBytes,
    expiresAt,
  });

  return { id, downloadPath: `/api/downloader/file/${id}` };
}

async function transcodeToMp3IfAvailable(inputPath: string, targetPath: string): Promise<boolean> {
  try {
    await execFileAsync(
      'ffmpeg',
      ['-y', '-i', inputPath, '-vn', '-acodec', 'libmp3lame', '-b:a', '192k', targetPath],
      { timeout: 60_000 }
    );
    return fs.existsSync(targetPath) && fs.statSync(targetPath).size > 0;
  } catch {
    return false;
  }
}

/**
 * Enqueue a background download job using the unified downloader backend.
 * Returns immediately with the queued job ID so the web UI can poll `/api/downloader/status/:id`.
 */
export function startBackgroundDownloadJob(input: {
  url: string;
  qualityId?: string;
  formatType?: DownloadFormatType;
  title?: string;
  uploader?: string;
  thumbnail?: string;
  duration?: number;
  source?: 'web' | 'telegram';
}): DownloadJobRecord {
  cleanupExpiredDownloadFiles();
  const safeUrl = validateSafeHttpUrl(input.url);
  const platformInfo = identifyPlatform(safeUrl);
  const cleanUrl = platformInfo.cleanUrl || safeUrl;
  const formatType = platformInfo.platform === 'spotify' ? 'audio' : sanitizeFormatType(input.formatType);
  const qualityId = sanitizeQualityId(input.qualityId, formatType);
  const id = crypto.randomUUID();
  const initialEngine = formatType === 'gallery' ? 'gallery-dl' : isPythonBackendConfigured() ? 'yt-dlp' : 'http-fallback';

  insertJobRow({
    id,
    url: cleanUrl,
    platform: platformInfo.platform,
    title: (input.title || platformInfo.platformNameEn || 'Media Download').slice(0, 200),
    uploader: (input.uploader || '').slice(0, 120),
    thumbnail: input.thumbnail && /^https?:\/\//i.test(input.thumbnail) ? input.thumbnail : '',
    duration: input.duration || 0,
    qualityId,
    formatType,
    engine: initialEngine,
    source: input.source || 'web',
    status: 'queued',
    progress: 5,
    stage: 'queued',
  });

  // Execute asynchronously inside bounded concurrency semaphore
  void webDownloadSemaphore.run(async () => {
    try {
      updateJobRow(id, { status: 'downloading', progress: 18, stage: 'downloading' });

      // 1. Try Python FastAPI microservice (yt-dlp + gallery-dl + FFmpeg) first when configured
      if (isPythonBackendConfigured()) {
        try {
          let searchQuery: string | undefined;
          if (platformInfo.platform === 'spotify') {
            const spInfo = await extractMediaInfo(cleanUrl).catch(() => null);
            if (spInfo?.title && spInfo.title !== 'قطعه اسپاتیفای') {
              searchQuery = `${spInfo.artist || spInfo.uploader || ''} ${spInfo.title} official audio`.trim();
            }
          }

          const pyRes = await downloadViaPythonBackend(searchQuery ? '' : cleanUrl, {
            quality: qualityId,
            searchQuery,
            engine: formatType === 'gallery' ? 'gallery-dl' : 'auto',
            maxBytes: MAX_WEB_DOWNLOAD_BYTES,
            timeoutMs: 160_000,
          });
          updateJobRow(id, { status: 'processing', progress: 88, stage: 'saving' });
          const { fullPath } = safeOutputFilename(id, pyRes.ext);
          fs.writeFileSync(fullPath, pyRes.bytes, { mode: 0o600 });
          const expiresAt = new Date(Date.now() + JOB_FILE_TTL_MS).toISOString();

          updateJobRow(id, {
            title: pyRes.title || input.title || 'Downloaded Media',
            uploader: pyRes.uploader || input.uploader || '',
            duration: pyRes.duration || input.duration || 0,
            engine: pyRes.engine || (formatType === 'gallery' ? 'gallery-dl' : 'yt-dlp'),
            status: 'completed',
            progress: 100,
            stage: 'completed',
            fileName: pyRes.fileName,
            filePath: fullPath,
            mimeType: pyRes.mimeType,
            fileSizeBytes: pyRes.fileSizeBytes,
            expiresAt,
          });
          return;
        } catch (pyErr: any) {
          if (formatType === 'gallery') {
            throw new Error(
              pyErr?.message ||
                'دانلود گالری نیازمند اجرای سرویس پایتون (gallery-dl) روی سرور است.'
            );
          }
          // Fall through to built-in HTTP fallback for video/audio
        }
      } else if (formatType === 'gallery') {
        throw new Error(
          'برای دانلود آلبوم‌ها و گالری‌های تصویری، سرویس پایتون (gallery-dl) باید روی سرور فعال باشد.'
        );
      }

      // 2. Unified built-in downloader (shared directly with Telegram Bot)
      const effectiveQuality = formatType === 'audio' ? 'best_audio' : qualityId === 'best' ? 'best_1080' : qualityId;
      const fallbackResult = await downloadMedia(cleanUrl, effectiveQuality, (prog) => {
        const pct = Math.max(20, Math.min(88, Math.round(prog.percent || 40)));
        updateJobRow(id, {
          status: pct >= 82 ? 'processing' : 'downloading',
          progress: pct,
          stage: prog.stage || 'downloading',
        });
      });

      const isFallbackAudio =
        fallbackResult.mimeType.startsWith('audio/') || fallbackResult.ext === 'mp3' || fallbackResult.ext === 'm4a';
      let ext =
        path.extname(fallbackResult.fileName).replace(/^\./, '') ||
        fallbackResult.ext ||
        (isFallbackAudio ? 'mp3' : 'mp4');
      let { fullPath } = safeOutputFilename(id, ext);
      if (fallbackResult.bytes && fallbackResult.bytes.byteLength > 0) {
        fs.writeFileSync(fullPath, Buffer.from(fallbackResult.bytes), { mode: 0o600 });
      } else if (fallbackResult.filePath && fs.existsSync(fallbackResult.filePath)) {
        fs.copyFileSync(fallbackResult.filePath, fullPath);
      } else {
        throw new Error('فایل خروجی از موتور دانلود دریافت نشد.');
      }

      let finalFileName = fallbackResult.fileName;
      let finalMime = fallbackResult.mimeType;
      let finalSize = fallbackResult.fileSizeBytes;

      // Convert m4a/webm audio to true MP3 via local FFmpeg when audio MP3 was requested
      if (formatType === 'audio' && qualityId !== 'best_audio_m4a' && ext !== 'mp3') {
        updateJobRow(id, { status: 'processing', progress: 92, stage: 'converting-mp3' });
        const mp3Target = safeOutputFilename(id, 'mp3');
        const converted = await transcodeToMp3IfAvailable(fullPath, mp3Target.fullPath);
        if (converted) {
          try {
            fs.unlinkSync(fullPath);
          } catch {}
          fullPath = mp3Target.fullPath;
          ext = 'mp3';
          finalFileName = finalFileName.replace(/\.[^.]+$/, '') + '.mp3';
          finalMime = 'audio/mpeg';
          finalSize = fs.statSync(fullPath).size;
        }
      }

      const expiresAt = new Date(Date.now() + JOB_FILE_TTL_MS).toISOString();

      updateJobRow(id, {
        title: fallbackResult.title || input.title || 'Downloaded Media',
        uploader: input.uploader || '',
        duration: fallbackResult.duration || input.duration || 0,
        engine: 'http-fallback',
        status: 'completed',
        progress: 100,
        stage: 'completed',
        fileName: finalFileName,
        filePath: fullPath,
        mimeType: finalMime,
        fileSizeBytes: finalSize,
        expiresAt,
      });
    } catch (err: any) {
      updateJobRow(id, {
        status: 'failed',
        progress: 0,
        stage: 'failed',
        errorMessage: String(err?.message || 'دانلود ناموفق بود. لطفاً لینک عمومی و معتبر وارد کنید.').slice(0, 320),
      });
    }
  });

  const created = getDownloadJobStatus(id);
  if (!created) {
    throw new Error('خطا در ایجاد صف دانلود.');
  }
  return created;
}

export function getDownloadJobStatus(jobId: string): DownloadJobRecord | null {
  if (!/^[a-zA-Z0-9-]{8,64}$/.test(jobId)) return null;
  const db = getDb();
  const row = db.prepare('SELECT * FROM web_download_jobs WHERE id = ?').get(jobId);
  if (!row) return null;
  return rowToJobRecord(row);
}

export function listDownloadHistory(limit: number = 20): DownloadJobRecord[] {
  const safeLimit = Math.max(1, Math.min(50, limit));
  const db = getDb();
  const rows = db
    .prepare('SELECT * FROM web_download_jobs ORDER BY created_at DESC LIMIT ?')
    .all(safeLimit);
  return rows.map(rowToJobRecord);
}

export function clearDownloadHistory(): number {
  const db = getDb();
  const rows = db.prepare('SELECT file_path FROM web_download_jobs WHERE file_path IS NOT NULL').all() as Array<{
    file_path: string;
  }>;
  for (const r of rows) {
    try {
      const resolved = path.resolve(String(r.file_path));
      if (resolved.startsWith(WEB_DOWNLOAD_DIR + path.sep) && fs.existsSync(resolved)) {
        fs.unlinkSync(resolved);
      }
    } catch {}
  }
  const res = db.prepare('DELETE FROM web_download_jobs').run();
  return Number(res.changes || 0);
}

export function resolveDownloadJobFile(jobId: string): {
  fullPath: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
} | null {
  if (!/^[a-zA-Z0-9-]{8,64}$/.test(jobId)) return null;
  const db = getDb();
  const row = db.prepare('SELECT * FROM web_download_jobs WHERE id = ?').get(jobId) as any;
  if (!row || row.status !== 'completed' || !row.file_path) return null;

  if (row.expires_at && Date.now() > Date.parse(String(row.expires_at))) {
    try {
      const expiredPath = path.resolve(String(row.file_path));
      if (expiredPath.startsWith(WEB_DOWNLOAD_DIR + path.sep) && fs.existsSync(expiredPath)) {
        fs.unlinkSync(expiredPath);
      }
    } catch {}
    return null;
  }

  const fullPath = path.resolve(String(row.file_path));
  if (!fullPath.startsWith(WEB_DOWNLOAD_DIR + path.sep) || !fs.existsSync(fullPath)) {
    return null;
  }

  const stat = fs.statSync(fullPath);
  if (!stat.isFile()) return null;

  const rawName = String(row.file_name || path.basename(fullPath));
  const safeName = rawName.replace(/[^a-zA-Z0-9._\-\u0600-\u06FF ]/g, '_').slice(0, 120) || 'download.mp4';
  const mimeType = String(row.mime_type || 'application/octet-stream');

  return {
    fullPath,
    fileName: safeName,
    mimeType,
    sizeBytes: stat.size,
  };
}
