/**
 * Serverless Media Service (Zero yt-dlp, Zero ffmpeg, Zero Local Disk Downloads)
 * Resolves and fetches media purely over HTTP into memory using serverlessMedia.ts.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { GoogleGenAI } from '@google/genai';
import {
  identifyPlatform,
  getStandardQualityOptions,
  type VideoFormatOption,
  formatFileSize,
  parseSongInfoFromText,
  type IdentifiedSong,
} from './mediaParser.ts';
import {
  resolveServerlessMedia,
  resolveInstagramMedia,
  resolveYouTubeMedia,
  searchYouTubePureHttp,
  selectStreamForQuality,
  selectBestPlayableStreams,
  fetchMediaBytes,
  validatePublicHttpUrl,
  type ResolvedMediaPackage,
  type ServerlessDownloadProgress,
  type DirectMediaStream,
} from './serverlessMedia.ts';
import { extractSpotifyInfo, downloadSpotifyTrack } from './spotifyResolver.ts';
import { isPythonBackendConfigured, downloadViaPythonBackend } from './pythonBackendBridge.ts';
import { validateSafeHttpUrl, AsyncSemaphore } from '../utils/resilience.ts';
import { loadBotConfig } from './configManager.ts';

export { validateSafeHttpUrl };

const PRIMARY_COOKIES_PATH = path.resolve(process.cwd(), 'instagram_cookies.txt');
const BACKUP_COOKIES_PATH = path.resolve('/tmp/instagram_cookies.txt');
const PRIMARY_YT_COOKIES_PATH = path.resolve(process.cwd(), 'youtube_cookies.txt');
const BACKUP_YT_COOKIES_PATH = path.resolve('/tmp/youtube_cookies.txt');
const INVALID_IG_COOKIE_MARKER = path.resolve('/tmp/ig_invalid_cookie.sha256');

const MAX_CONCURRENT_DOWNLOADS = Math.max(
  1,
  Math.min(8, parseInt(process.env.MAX_CONCURRENT_DOWNLOADS || '4', 10) || 4)
);
const downloadSemaphore = new AsyncSemaphore(MAX_CONCURRENT_DOWNLOADS);

export interface ActiveDownloadEntry {
  id: string;
  userId?: number | string;
  platform: string;
  url: string;
  startedAt: number;
  percent: number;
  cancel: () => void;
}

const activeDownloadsRegistry = new Map<string, ActiveDownloadEntry>();

export function getActiveDownloadDir(): string {
  return '/tmp/downloads';
}

export function listActiveDownloads(): Array<Omit<ActiveDownloadEntry, 'cancel'>> {
  return Array.from(activeDownloadsRegistry.values()).map(({ cancel: _c, ...rest }) => rest);
}

export function cancelActiveDownload(id: string): boolean {
  const entry = activeDownloadsRegistry.get(id);
  if (!entry) return false;
  try {
    entry.cancel();
  } catch {}
  activeDownloadsRegistry.delete(id);
  return true;
}

export function cancelAllActiveDownloads(): number {
  let count = 0;
  for (const [id, entry] of activeDownloadsRegistry.entries()) {
    try {
      entry.cancel();
      count++;
    } catch {}
    activeDownloadsRegistry.delete(id);
  }
  return count;
}

export function getDownloadQueueStats() {
  return {
    maxConcurrent: loadBotConfig().download.maxConcurrentDownloads || MAX_CONCURRENT_DOWNLOADS,
    active: Math.max(downloadSemaphore.active, activeDownloadsRegistry.size),
    pending: downloadSemaphore.pending,
  };
}

/**
 * No-op in serverless mode (no yt-dlp binary required)
 */
export async function ensureYtDlpExecutable(): Promise<void> {
  return;
}

export function getYtDlpBinaryPath(): string {
  return 'serverless-http';
}

// Optional cookie storage helpers (kept for backward compatibility with adminPanel & tests)
const rejectedIgCookieHashes = new Set<string>();

function hashCookieSecret(val: string): string {
  return crypto.createHash('sha256').update(val.trim()).digest('hex');
}

function isPlaceholderInstagramSession(val: string): boolean {
  const lower = val.trim().toLowerCase();
  if (!lower) return false;
  const placeholders = new Set([
    'your_session_id',
    'your_instagram_session_id',
    'session_id',
    'placeholder',
    'changeme',
    'change_me',
    'none',
    'null',
    'undefined',
    'false',
    'test',
  ]);
  if (placeholders.has(lower) || /^<.*>$/.test(lower)) return true;
  const isNetscape = val.includes('\t') || val.includes('# Netscape');
  if (!isNetscape && (val.length < 8 || /\s/.test(val))) {
    return true;
  }
  return false;
}

function isKnownInvalidInstagramSession(val: string): boolean {
  const digest = hashCookieSecret(val);
  if (rejectedIgCookieHashes.has(digest)) return true;
  try {
    if (fs.existsSync(INVALID_IG_COOKIE_MARKER)) {
      const stored = fs.readFileSync(INVALID_IG_COOKIE_MARKER, 'utf-8')
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      for (const h of stored) rejectedIgCookieHashes.add(h);
      return rejectedIgCookieHashes.has(digest);
    }
  } catch {}
  return false;
}

function recordInvalidInstagramSession(val: string): void {
  const trimmed = val.trim();
  if (!trimmed) return;
  const digest = hashCookieSecret(trimmed);
  rejectedIgCookieHashes.add(digest);
  try {
    const existing = fs.existsSync(INVALID_IG_COOKIE_MARKER)
      ? fs.readFileSync(INVALID_IG_COOKIE_MARKER, 'utf-8').split('\n').map((l) => l.trim()).filter(Boolean)
      : [];
    if (!existing.includes(digest)) {
      existing.push(digest);
      fs.writeFileSync(INVALID_IG_COOKIE_MARKER, existing.slice(-10).join('\n') + '\n', { encoding: 'utf-8', mode: 0o600 });
    }
  } catch {}
}

function clearInvalidInstagramSessionMarker(): void {
  rejectedIgCookieHashes.clear();
  try {
    if (fs.existsSync(INVALID_IG_COOKIE_MARKER)) fs.unlinkSync(INVALID_IG_COOKIE_MARKER);
  } catch {}
}

export function invalidateBadInstagramCookies(): void {
  try {
    const activePath = fs.existsSync(PRIMARY_COOKIES_PATH)
      ? PRIMARY_COOKIES_PATH
      : fs.existsSync(BACKUP_COOKIES_PATH)
      ? BACKUP_COOKIES_PATH
      : null;
    if (activePath && fs.existsSync(activePath)) {
      const raw = fs.readFileSync(activePath, 'utf-8');
      recordInvalidInstagramSession(raw);
      const tokenMatch = raw.match(/\tsessionid\t([^\s\n]+)/);
      if (tokenMatch?.[1]) {
        recordInvalidInstagramSession(tokenMatch[1]);
      }
    }
    if (process.env.INSTAGRAM_SESSION_ID) {
      recordInvalidInstagramSession(process.env.INSTAGRAM_SESSION_ID);
    }
  } catch {}
  clearInstagramCookies();
}

export function clearInstagramCookies() {
  try {
    if (fs.existsSync(PRIMARY_COOKIES_PATH)) fs.unlinkSync(PRIMARY_COOKIES_PATH);
    if (fs.existsSync(BACKUP_COOKIES_PATH)) fs.unlinkSync(BACKUP_COOKIES_PATH);
    console.log('[Instagram] Cookies cleared.');
  } catch {}
}

export function saveInstagramSession(
  sessionIdOrNetscape: string,
  options?: { source?: 'env' | 'manual' }
): { success: boolean; message: string } {
  try {
    const val = sessionIdOrNetscape.trim();
    if (!val) {
      clearInvalidInstagramSessionMarker();
      clearInstagramCookies();
      return { success: true, message: 'سشن اینستاگرام با موفقیت حذف شد.' };
    }
    if (isPlaceholderInstagramSession(val)) {
      return { success: false, message: 'مقدار سشن اینستاگرام نامعتبر یا پیش‌فرض است.' };
    }
    if (options?.source === 'env' && isKnownInvalidInstagramSession(val)) {
      return { success: false, message: 'سشن محیطی اینستاگرام قبلاً منقضی تشخیص داده شده و نادیده گرفته شد.' };
    }
    if (options?.source !== 'env') {
      clearInvalidInstagramSessionMarker();
    }
    const cookieContent =
      val.includes('\t') || val.includes('# Netscape')
        ? val.endsWith('\n')
          ? val
          : val + '\n'
        : `# Netscape HTTP Cookie File\n.instagram.com\tTRUE\t/\tTRUE\t2147483647\tsessionid\t${val}\n`;

    fs.writeFileSync(PRIMARY_COOKIES_PATH, cookieContent, { encoding: 'utf-8', mode: 0o600 });
    try {
      fs.writeFileSync(BACKUP_COOKIES_PATH, cookieContent, { encoding: 'utf-8', mode: 0o600 });
    } catch {}

    return { success: true, message: 'کوکی و سشن اینستاگرام با موفقیت ذخیره شد.' };
  } catch (err: any) {
    return { success: false, message: err?.message || 'خطا در ذخیره سشن' };
  }
}

export function hasInstagramCookies(): boolean {
  return fs.existsSync(PRIMARY_COOKIES_PATH) || fs.existsSync(BACKUP_COOKIES_PATH);
}

export function clearYoutubeCookies() {
  try {
    if (fs.existsSync(PRIMARY_YT_COOKIES_PATH)) fs.unlinkSync(PRIMARY_YT_COOKIES_PATH);
    if (fs.existsSync(BACKUP_YT_COOKIES_PATH)) fs.unlinkSync(BACKUP_YT_COOKIES_PATH);
    console.log('[YouTube] Cookies cleared.');
  } catch {}
}

export function saveYoutubeCookies(cookiesContent: string): { success: boolean; message: string } {
  try {
    const val = cookiesContent.trim();
    if (!val) {
      clearYoutubeCookies();
      return { success: true, message: 'کوکی یوتیوب حذف شد.' };
    }
    const cleanContent = val.endsWith('\n') ? val : val + '\n';
    fs.writeFileSync(PRIMARY_YT_COOKIES_PATH, cleanContent, { encoding: 'utf-8', mode: 0o600 });
    try {
      fs.writeFileSync(BACKUP_YT_COOKIES_PATH, cleanContent, { encoding: 'utf-8', mode: 0o600 });
    } catch {}
    return { success: true, message: 'کوکی‌های یوتیوب با موفقیت ذخیره و فعال شدند.' };
  } catch (err: any) {
    return { success: false, message: err?.message || 'خطا در ذخیره کوکی یوتیوب' };
  }
}

export function hasYoutubeCookies(): boolean {
  return fs.existsSync(PRIMARY_YT_COOKIES_PATH) || fs.existsSync(BACKUP_YT_COOKIES_PATH);
}

export interface ExtractedMediaInfo {
  url: string;
  title: string;
  thumbnail: string;
  duration: number;
  durationFormatted: string;
  uploader: string;
  platform: string;
  platformNameFa: string;
  platformNameEn: string;
  viewCount?: number;
  availableFormats: VideoFormatOption[];
  track?: string;
  artist?: string;
  album?: string;
  genre?: string;
}

export interface DownloadResult {
  id: string;
  filePath?: string;
  bytes?: Uint8Array;
  directUrl?: string;
  preferUrlDelivery?: boolean;
  fileName: string;
  fileSizeBytes: number;
  fileSizeFormatted: string;
  mimeType: string;
  title: string;
  duration: number;
  ext: string;
  songInfo?: IdentifiedSong;
}

export type DownloadProgress = ServerlessDownloadProgress;

export interface InstagramMediaItem {
  filePath?: string;
  bytes?: Uint8Array;
  directUrl?: string;
  preferUrlDelivery?: boolean;
  fileName: string;
  mimeType: string;
  type: 'video' | 'photo';
  sizeBytes: number;
  sizeFormatted: string;
}

export interface InstagramPostResult {
  id: string;
  caption: string;
  uploader: string;
  title: string;
  items: InstagramMediaItem[];
}

// Short-lived in-memory caches (zero disk footprint)
const mediaInfoCache = new Map<string, { data: ExtractedMediaInfo; pkg?: ResolvedMediaPackage; exp: number }>();
const MAX_MEDIA_INFO_CACHE = 150;
const inFlightExtractions = new Map<string, Promise<ExtractedMediaInfo>>();

export function clearMediaCaches(): void {
  mediaInfoCache.clear();
}

export function cleanOldDownloads(_forceAll: boolean = false): { deletedCount: number; freedBytes: number } {
  const before = mediaInfoCache.size;
  clearMediaCaches();
  return { deletedCount: before, freedBytes: 0 };
}

export function getCachedMediaInfo(url: string): ExtractedMediaInfo | null {
  const clean = identifyPlatform(url).cleanUrl;
  const item = mediaInfoCache.get(clean);
  if (item && item.exp > Date.now()) {
    return item.data;
  }
  if (item) mediaInfoCache.delete(clean);
  return null;
}

function getCachedResolvedPackage(url: string): ResolvedMediaPackage | null {
  const clean = identifyPlatform(url).cleanUrl;
  const item = mediaInfoCache.get(clean);
  if (item && item.exp > Date.now() && item.pkg) {
    return item.pkg;
  }
  return null;
}

export function cacheMediaInfo(
  url: string,
  data: ExtractedMediaInfo,
  ttlMs: number = 15 * 60 * 1000,
  pkg?: ResolvedMediaPackage
) {
  const clean = identifyPlatform(url).cleanUrl;
  if (mediaInfoCache.has(clean)) mediaInfoCache.delete(clean);
  mediaInfoCache.set(clean, { data, pkg, exp: Date.now() + ttlMs });

  if (mediaInfoCache.size > MAX_MEDIA_INFO_CACHE) {
    const oldestKey = mediaInfoCache.keys().next().value;
    if (oldestKey !== undefined) mediaInfoCache.delete(oldestKey);
  }
}

/**
 * Pure-HTTP Serverless Media Info Extraction (Zero yt-dlp / Zero disk)
 */
export async function extractMediaInfo(url: string): Promise<ExtractedMediaInfo> {
  const safeInputUrl = validateSafeHttpUrl(url);
  const platform = identifyPlatform(safeInputUrl);
  const cleanUrl = validateSafeHttpUrl(platform.cleanUrl);

  const cached = getCachedMediaInfo(cleanUrl);
  if (cached) return cached;

  const existing = inFlightExtractions.get(cleanUrl);
  if (existing) return existing;

  const promise = (async (): Promise<ExtractedMediaInfo> => {
    if (platform.platform === 'spotify') {
      const sp = await extractSpotifyInfo(cleanUrl);
      const spResult: ExtractedMediaInfo = {
        url: cleanUrl,
        title: sp.title,
        thumbnail: sp.thumbnail,
        duration: 180,
        durationFormatted: '3:00',
        uploader: sp.artist,
        platform: 'spotify',
        platformNameFa: 'اسپاتیفای',
        platformNameEn: 'Spotify',
        availableFormats: [
          {
            id: 'best_audio',
            label: '🎵 Original Audio',
            labelFa: '🎵 دانلود فایل صوتی اورجینال',
            resolution: 'Audio',
            ext: 'm4a',
            isAudioOnly: true,
            qualityRank: 1,
          },
        ],
        track: sp.title,
        artist: sp.artist,
        album: sp.album,
      };
      cacheMediaInfo(cleanUrl, spResult);
      return spResult;
    }

    try {
      const pkg = await resolveServerlessMedia(cleanUrl);
      const result: ExtractedMediaInfo = {
        url: pkg.url,
        title: pkg.title,
        thumbnail: pkg.thumbnail,
        duration: pkg.duration,
        durationFormatted: pkg.durationFormatted,
        uploader: pkg.uploader,
        platform: pkg.platform,
        platformNameFa: pkg.platformNameFa,
        platformNameEn: pkg.platformNameEn,
        viewCount: pkg.viewCount,
        availableFormats: pkg.availableFormats,
        track: pkg.track,
        artist: pkg.artist,
        album: pkg.album,
      };
      cacheMediaInfo(cleanUrl, result, 15 * 60 * 1000, pkg);
      return result;
    } catch (err: any) {
      console.log(`[ServerlessMedia] Info fallback for ${cleanUrl}:`, err?.message || err);
      return {
        url: cleanUrl,
        title: `${platform.platformNameFa} - رسانه آماده دانلود`,
        thumbnail: '',
        duration: 0,
        durationFormatted: 'نامشخص',
        uploader: platform.platformNameFa,
        platform: platform.platform,
        platformNameFa: platform.platformNameFa,
        platformNameEn: platform.platformNameEn,
        availableFormats: getStandardQualityOptions(platform.platform),
      };
    }
  })();

  inFlightExtractions.set(cleanUrl, promise);
  try {
    return await promise;
  } finally {
    inFlightExtractions.delete(cleanUrl);
  }
}

/**
 * AI & Heuristic Song Recognition
 */
export async function identifySongFromMedia(url: string, existingInfo?: ExtractedMediaInfo): Promise<IdentifiedSong> {
  const info = existingInfo || (await extractMediaInfo(url));

  if (info.track && info.artist) {
    return {
      title: info.track,
      artist: info.artist,
      album: info.album || 'Single',
      genre: info.genre,
      confidence: 'high',
      searchQuery: `${info.artist} - ${info.track}`,
    };
  }

  const heuristic = parseSongInfoFromText(info.title, info.uploader);

  const apiKey = process.env.GEMINI_API_KEY;
  if (apiKey && apiKey !== 'MY_GEMINI_API_KEY') {
    try {
      const ai = new GoogleGenAI();
      const prompt = `Identify the exact music track, song name, and artist used in this social media post/reel.
Post Title: "${info.title}"
Platform: "${info.platformNameEn}"
Uploader/Creator: "${info.uploader}"
URL: "${info.url}"

Respond in JSON format only:
{
  "title": "Exact Song Name",
  "artist": "Artist or Band Name",
  "album": "Album Name (or Single)",
  "genre": "Genre",
  "confidence": "high" or "medium"
}`;

      const response = await ai.models.generateContent({
        model: 'gemini-2.5-flash',
        contents: prompt,
        config: { responseMimeType: 'application/json' },
      });

      const parsed = JSON.parse(response.text || '{}');
      if (parsed.title && parsed.artist) {
        return {
          title: parsed.title,
          artist: parsed.artist,
          album: parsed.album || 'Single',
          genre: parsed.genre,
          confidence: 'high',
          searchQuery: `${parsed.artist} - ${parsed.title}`,
        };
      }
    } catch {}
  }

  return heuristic;
}

/**
 * Pure-HTTP Serverless Media Download (Zero Disk, Zero yt-dlp, Zero ffmpeg)
 */
export async function downloadMedia(
  url: string,
  qualityId: string = 'best_720',
  onProgress?: (progress: DownloadProgress) => void,
  userId?: number | string
): Promise<DownloadResult> {
  const safeInputUrl = validateSafeHttpUrl(url);
  const platform = identifyPlatform(safeInputUrl);
  const cleanUrl = validateSafeHttpUrl(platform.cleanUrl);

  const cfg = loadBotConfig();
  if (!cfg.general.downloadsServiceEnabled || !cfg.download.enabled) {
    throw new Error('سرویس دانلود موقتاً توسط مدیر ربات غیرفعال شده است.');
  }

  const maxAllowedBytes = Math.min(49, Math.max(5, cfg.download.maxFileSizeMb || 49)) * 1024 * 1024;
  const timeoutMs = Math.max(15, cfg.download.maxDownloadTimeSec || 90) * 1000;
  const regId = crypto.randomUUID().slice(0, 8);
  const abortController = new AbortController();

  return downloadSemaphore.run(async (): Promise<DownloadResult> => {
    activeDownloadsRegistry.set(regId, {
      id: regId,
      userId,
      platform: platform.platform,
      url: cleanUrl,
      startedAt: Date.now(),
      percent: 5,
      cancel: () => abortController.abort(),
    });

    try {
      if (platform.platform === 'spotify') {
        onProgress?.({ percent: 20, stage: 'downloading' });
        const sp = await extractSpotifyInfo(cleanUrl);
        onProgress?.({ percent: 45, stage: 'downloading' });

        if (isPythonBackendConfigured() && sp.title && sp.title !== 'قطعه اسپاتیفای') {
          try {
            const q = `${sp.artist && sp.artist !== 'Unknown Artist' ? `${sp.artist} - ` : ''}${sp.title} official audio`;
            const pyAudio = await downloadViaPythonBackend('', {
              searchQuery: q,
              quality: 'best_audio',
              maxBytes: maxAllowedBytes,
              timeoutMs,
            });
            onProgress?.({ percent: 100, stage: 'uploading' });
            const safeTrackBase =
              `${sp.artist && sp.artist !== 'Unknown Artist' ? `${sp.artist} - ` : ''}${sp.title}`
                .replace(/[^a-zA-Z0-9\u0600-\u06FF _-]/g, '')
                .trim()
                .slice(0, 60) || 'track';
            return {
              id: crypto.randomUUID(),
              bytes: pyAudio.bytes,
              fileName: `${safeTrackBase}.${pyAudio.ext}`,
              fileSizeBytes: pyAudio.fileSizeBytes,
              fileSizeFormatted: pyAudio.fileSizeFormatted,
              mimeType: pyAudio.mimeType,
              title: `${sp.artist} - ${sp.title}`,
              duration: pyAudio.duration || 180,
              ext: pyAudio.ext,
              songInfo: {
                title: sp.title,
                artist: sp.artist,
                album: sp.album,
                confidence: 'high',
                searchQuery: `${sp.artist} ${sp.title}`,
              },
            };
          } catch (pySpErr: any) {
            console.warn('[PythonBackend] Spotify audio fallback to pure-HTTP:', pySpErr?.message || pySpErr);
          }
        }

        const spDl = await downloadSpotifyTrack(sp);
        onProgress?.({ percent: 100, stage: 'uploading' });
        return {
          id: spDl.id,
          bytes: spDl.bytes,
          directUrl: spDl.directUrl,
          fileName: spDl.fileName,
          fileSizeBytes: spDl.fileSizeBytes,
          fileSizeFormatted: spDl.fileSizeFormatted,
          mimeType: spDl.mimeType,
          title: `${spDl.artist} - ${spDl.title}`,
          duration: 180,
          ext: spDl.ext,
          songInfo: {
            title: spDl.title,
            artist: spDl.artist,
            album: spDl.album,
            confidence: 'high',
            searchQuery: `${spDl.artist} ${spDl.title}`,
          },
        };
      }

      onProgress?.({ percent: 15, stage: 'downloading' });

      // Prefer the high-spec Ubuntu Python (yt-dlp + ffmpeg) server when configured
      if (isPythonBackendConfigured()) {
        try {
          const pyQuality =
            qualityId === 'best_audio' || qualityId === 'standard_audio' || qualityId === 'find_song' || platform.platform === 'soundcloud'
              ? 'best_audio'
              : qualityId || 'best';
          const pyRes = await downloadViaPythonBackend(cleanUrl, {
            quality: pyQuality,
            maxBytes: maxAllowedBytes,
            timeoutMs,
          });
          onProgress?.({
            percent: 98,
            downloadedFormatted: pyRes.fileSizeFormatted,
            totalFormatted: pyRes.fileSizeFormatted,
            stage: 'uploading',
          });
          let songInfo: IdentifiedSong | undefined;
          if (qualityId === 'find_song' || platform.platform === 'soundcloud') {
            try {
              songInfo = await identifySongFromMedia(cleanUrl);
            } catch {}
          }
          return {
            id: crypto.randomUUID(),
            bytes: pyRes.bytes,
            fileName: pyRes.fileName,
            fileSizeBytes: pyRes.fileSizeBytes,
            fileSizeFormatted: pyRes.fileSizeFormatted,
            mimeType: pyRes.mimeType,
            title: pyRes.title,
            duration: pyRes.duration,
            ext: pyRes.ext,
            songInfo,
          };
        } catch (pyErr: any) {
          console.warn('[PythonBackend] Download failed, falling back to pure-HTTP resolver:', pyErr?.message || pyErr);
        }
      }

      const pkg = getCachedResolvedPackage(cleanUrl) || (await resolveServerlessMedia(cleanUrl));

      let candidates: DirectMediaStream[];
      if (qualityId === 'best' || qualityId === 'best_1080' || qualityId === 'best_720') {
        candidates = selectBestPlayableStreams(pkg, maxAllowedBytes);
      } else {
        const primary = selectStreamForQuality(pkg, qualityId);
        const fallbacks = selectBestPlayableStreams(pkg, maxAllowedBytes).filter((s) => s.url !== primary?.url);
        candidates = primary ? [primary, ...fallbacks] : fallbacks;
      }

      if (candidates.length === 0) {
        throw new Error('استریم قابل دانلود برای این لینک یافت نشد.');
      }

      let chosenStream: DirectMediaStream | null = null;
      let fetched: { bytes: Uint8Array; contentType: string; finalUrl: string } | null = null;
      let lastErr: any = null;

      for (const candidate of candidates) {
        try {
          fetched = await fetchMediaBytes(candidate.url, {
            maxBytes: maxAllowedBytes,
            timeoutMs,
            headers: candidate.headers,
            onProgress: (p) => {
              const entry = activeDownloadsRegistry.get(regId);
              if (entry) entry.percent = p.percent;
              onProgress?.(p);
            },
          });
          if (fetched.bytes.byteLength > 0) {
            chosenStream = candidate;
            break;
          }
        } catch (err: any) {
          lastErr = err;
        }
      }

      if (!chosenStream || !fetched) {
        throw lastErr || new Error('استریم قابل دانلود در محدوده حجم مجاز تلگرام یافت نشد.');
      }

      const fileId = crypto.randomUUID();
      const safeFileBase = (pkg.title || fileId).replace(/[^a-zA-Z0-9\u0600-\u06FF _-]/g, '').trim().slice(0, 50) || fileId;
      let songInfo: IdentifiedSong | undefined;
      if (qualityId === 'find_song' || platform.platform === 'soundcloud') {
        try {
          songInfo = await identifySongFromMedia(cleanUrl);
        } catch {}
      }

      return {
        id: fileId,
        bytes: fetched.bytes,
        directUrl: chosenStream.requiresProxyUpload ? undefined : fetched.finalUrl,
        preferUrlDelivery: false,
        fileName: `${safeFileBase}.${chosenStream.ext}`,
        fileSizeBytes: fetched.bytes.byteLength,
        fileSizeFormatted: formatFileSize(fetched.bytes.byteLength),
        mimeType: chosenStream.mimeType,
        title: pkg.title || 'Downloaded Media',
        duration: pkg.duration || 0,
        ext: chosenStream.ext,
        songInfo,
      };
    } finally {
      activeDownloadsRegistry.delete(regId);
    }
  });
}

/**
 * Pure-HTTP Serverless Instagram Post / Reel / Carousel downloader (Zero yt-dlp, Zero disk)
 */
export async function downloadInstagramPost(
  url: string,
  onProgress?: (progress: DownloadProgress) => void,
  userId?: number | string
): Promise<InstagramPostResult> {
  const cfg = loadBotConfig();
  if (!cfg.general.downloadsServiceEnabled || !cfg.download.enabled) {
    throw new Error('سرویس دانلود موقتاً توسط مدیر ربات غیرفعال شده است.');
  }

  const maxAllowedBytes = Math.min(49, Math.max(5, cfg.download.maxFileSizeMb || 49)) * 1024 * 1024;
  const timeoutMs = Math.max(15, cfg.download.maxDownloadTimeSec || 90) * 1000;
  const regId = crypto.randomUUID().slice(0, 8);

  return downloadSemaphore.run(async (): Promise<InstagramPostResult> => {
    const safeInputUrl = validateSafeHttpUrl(url);
    activeDownloadsRegistry.set(regId, {
      id: regId,
      userId,
      platform: 'instagram',
      url: safeInputUrl,
      startedAt: Date.now(),
      percent: 10,
      cancel: () => {},
    });

    try {
      onProgress?.({ percent: 15, stage: 'downloading' });

      // Prefer local/remote Ubuntu Python server (yt-dlp + ffmpeg) first when configured
      if (isPythonBackendConfigured()) {
        try {
          const pyRes = await downloadViaPythonBackend(safeInputUrl, {
            quality: 'best',
            maxBytes: maxAllowedBytes,
            timeoutMs,
          });
          if (pyRes.bytes.byteLength > 0) {
            const isPhoto = pyRes.mimeType.startsWith('image/');
            onProgress?.({ percent: 100, stage: 'uploading' });
            return {
              id: crypto.randomUUID(),
              caption: pyRes.title !== 'Downloaded Media' ? pyRes.title : '',
              uploader: pyRes.uploader || 'اینستاگرام',
              title: pyRes.title || 'Instagram Post',
              items: [
                {
                  bytes: pyRes.bytes,
                  fileName: pyRes.fileName,
                  mimeType: pyRes.mimeType,
                  type: isPhoto ? 'photo' : 'video',
                  sizeBytes: pyRes.fileSizeBytes,
                  sizeFormatted: pyRes.fileSizeFormatted,
                },
              ],
            };
          }
        } catch (pyIgErr: any) {
          console.warn('[PythonBackend] Instagram fallback to pure-HTTP mirrors:', pyIgErr?.message || pyIgErr);
        }
      }

      const pkg = await resolveInstagramMedia(safeInputUrl);
      const fileId = crypto.randomUUID();
      const items: InstagramMediaItem[] = [];

      const streamsToFetch = pkg.streams.slice(0, 10);
      for (let i = 0; i < streamsToFetch.length; i++) {
        const st = streamsToFetch[i];
        const fetched = await fetchMediaBytes(st.url, {
          maxBytes: maxAllowedBytes,
          timeoutMs,
          headers: st.headers,
          onProgress: (p) => {
            const overall = Math.min(95, Math.round(((i + p.percent / 100) / streamsToFetch.length) * 90) + 5);
            onProgress?.({ ...p, percent: overall });
          },
        });
        if (fetched.bytes.byteLength === 0) continue;

        const isVideo = st.type === 'video' || fetched.contentType.startsWith('video/');
        const ext = isVideo ? 'mp4' : 'jpg';
        items.push({
          bytes: fetched.bytes,
          directUrl: fetched.finalUrl,
          fileName: `instagram_${fileId.slice(0, 8)}_${i + 1}.${ext}`,
          mimeType: isVideo ? 'video/mp4' : 'image/jpeg',
          type: isVideo ? 'video' : 'photo',
          sizeBytes: fetched.bytes.byteLength,
          sizeFormatted: formatFileSize(fetched.bytes.byteLength),
        });
      }

      if (items.length === 0) {
        throw new Error('فایل معتبری برای این پست اینستاگرام دریافت نشد.');
      }

      onProgress?.({ percent: 100, stage: 'uploading' });
      return {
        id: fileId,
        caption: pkg.caption,
        uploader: pkg.uploader,
        title: pkg.title,
        items,
      };
    } finally {
      activeDownloadsRegistry.delete(regId);
    }
  });
}

/**
 * Pure-HTTP Serverless Direct Stream URL resolver
 */
export async function getDirectStreamUrl(url: string, qualityId: string = 'best_720'): Promise<string | null> {
  try {
    const safeUrl = validatePublicHttpUrl(url);
    const pkg = await resolveServerlessMedia(safeUrl);
    const stream = selectStreamForQuality(pkg, qualityId);
    return stream?.url || null;
  } catch {
    return null;
  }
}

/**
 * Pure-HTTP Serverless Instagram Audio extractor (Zero ffmpeg / Zero disk)
 * Identifies track/caption and resolves clean audio via YouTube pure-HTTP audio stream,
 * or falls back to delivering the reel's direct media track.
 */
export async function extractInstagramAudio(
  url: string,
  onProgress?: (progress: DownloadProgress) => void,
  _userId?: number | string
): Promise<DownloadResult> {
  const safeUrl = validateSafeHttpUrl(url);
  const cfg = loadBotConfig();
  const maxAllowedBytes = Math.min(49, Math.max(5, cfg.download.maxFileSizeMb || 49)) * 1024 * 1024;

  onProgress?.({ percent: 20, stage: 'downloading' });
  const pkg = await resolveInstagramMedia(safeUrl);

  // Try matching the reel's music/song via YouTube pure-HTTP audio stream first
  const query = pkg.caption || pkg.title;
  if (query && query.length >= 4 && query !== 'Instagram Post') {
    try {
      const song = await identifySongFromMedia(safeUrl, {
        url: pkg.url,
        title: pkg.title,
        thumbnail: pkg.thumbnail,
        duration: pkg.duration,
        durationFormatted: pkg.durationFormatted,
        uploader: pkg.uploader,
        platform: 'instagram',
        platformNameFa: 'اینستاگرام',
        platformNameEn: 'Instagram',
        availableFormats: pkg.availableFormats,
      });
      const ytId = await searchYouTubePureHttp(song.searchQuery || `${song.artist} ${song.title}`);
      if (ytId) {
        onProgress?.({ percent: 55, stage: 'downloading' });
        const ytPkg = await resolveYouTubeMedia(`https://www.youtube.com/watch?v=${ytId}`);
        const audioStream = ytPkg.streams.find((s) => s.type === 'audio');
        if (audioStream) {
          const fetched = await fetchMediaBytes(audioStream.url, {
            maxBytes: maxAllowedBytes,
            headers: audioStream.headers,
            onProgress,
          });
          return {
            id: crypto.randomUUID(),
            bytes: fetched.bytes,
            fileName: `${(song.title || 'instagram_audio').replace(/[^a-zA-Z0-9\u0600-\u06FF _-]/g, '').slice(0, 50) || 'audio'}.${audioStream.ext}`,
            fileSizeBytes: fetched.bytes.byteLength,
            fileSizeFormatted: formatFileSize(fetched.bytes.byteLength),
            mimeType: audioStream.mimeType,
            title: song.title || pkg.title,
            duration: ytPkg.duration || 0,
            ext: audioStream.ext,
            songInfo: song,
          };
        }
      }
    } catch {}
  }

  // Fallback: fetch the direct reel MP4 stream as m4a/mp4 audio track (playable in Telegram audio player!)
  const videoStream = pkg.streams.find((s) => s.type === 'video');
  if (!videoStream) {
    throw new Error('ویدیویی برای استخراج صدا در این پست اینستاگرام یافت نشد.');
  }

  const fetched = await fetchMediaBytes(videoStream.url, {
    maxBytes: maxAllowedBytes,
    headers: videoStream.headers,
    onProgress,
  });

  return {
    id: crypto.randomUUID(),
    bytes: fetched.bytes,
    fileName: `instagram_audio_${Date.now()}.m4a`,
    fileSizeBytes: fetched.bytes.byteLength,
    fileSizeFormatted: formatFileSize(fetched.bytes.byteLength),
    mimeType: 'audio/mp4',
    title: pkg.title || 'Instagram Audio',
    duration: 0,
    ext: 'm4a',
  };
}
