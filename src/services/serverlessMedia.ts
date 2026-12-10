/**
 * 100% Pure-HTTP Serverless Media Resolver (Zero VPS, Zero yt-dlp, Zero ffmpeg, Zero Disk)
 * Uses only Web-Standard APIs (fetch, URL, Uint8Array, AbortSignal) so it runs identically
 * in Cloudflare Workers, Vercel Edge, Deno Deploy, and Node.js 22+.
 */

import {
  identifyPlatform,
  formatDuration,
  formatFileSize,
  extractInstagramShortcode,
  getStandardQualityOptions,
  type VideoFormatOption,
} from './mediaParser.ts';

export const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export const TELEGRAM_PREVIEW_UA = 'TelegramBot (like TwitterBot)';

export const YOUTUBE_VR_UA =
  'com.google.android.apps.youtube.vr.oculus/1.56.21 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip';

export interface ServerlessDownloadProgress {
  percent: number;
  downloadedFormatted?: string;
  totalFormatted?: string;
  speedFormatted?: string;
  etaFormatted?: string;
  stage?: 'downloading' | 'processing' | 'uploading';
}

export interface DirectMediaStream {
  url: string;
  type: 'video' | 'audio' | 'photo';
  ext: string;
  mimeType: string;
  qualityId: string;
  labelFa: string;
  sizeBytes?: number;
  headers?: Record<string, string>;
  /** True when the remote CDN URL is IP-bound (e.g. YouTube googlevideo) and must be fetched & uploaded by the bot */
  requiresProxyUpload?: boolean;
}

export interface ResolvedMediaPackage {
  url: string;
  platform: string;
  platformNameFa: string;
  platformNameEn: string;
  title: string;
  caption: string;
  uploader: string;
  thumbnail: string;
  duration: number;
  durationFormatted: string;
  viewCount?: number;
  track?: string;
  artist?: string;
  album?: string;
  streams: DirectMediaStream[];
  availableFormats: VideoFormatOption[];
}

export interface FetchedMediaPayload {
  id: string;
  bytes?: Uint8Array;
  directUrl?: string;
  preferUrlDelivery?: boolean;
  fileName: string;
  fileSizeBytes: number;
  fileSizeFormatted: string;
  mimeType: string;
  ext: string;
  title: string;
  uploader: string;
  duration: number;
  isAudioPreviewOnly?: boolean;
}

/**
 * Web-standard SSRF guard: strictly allows public HTTP/HTTPS URLs only.
 */
export function validatePublicHttpUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL((rawUrl || '').trim());
  } catch {
    throw new Error('آدرس لینک نامعتبر است.');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('فقط لینک‌های http و https پشتیبانی می‌شوند.');
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    !host ||
    host === 'localhost' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.startsWith('127.') ||
    host.startsWith('10.') ||
    host.startsWith('192.168.') ||
    host.startsWith('169.254.') ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(host) ||
    host.startsWith('fc') ||
    host.startsWith('fd') ||
    host.startsWith('fe80')
  ) {
    throw new Error('دسترسی به آدرس‌های شبکه داخلی مجاز نیست.');
  }

  return parsed.toString();
}

export function decodeHtmlEntities(input: string): string {
  return (input || '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_m, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .trim();
}

export function extractYouTubeVideoId(url: string): string | null {
  if (!url) return null;
  const patterns = [
    /(?:youtube\.com\/(?:watch\?.*?v=|shorts\/|embed\/|live\/|v\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/i,
  ];
  for (const re of patterns) {
    const m = url.match(re);
    if (m?.[1]) return m[1];
  }
  return null;
}

export function extractTwitterStatusTarget(url: string): { username: string; statusId: string } | null {
  const m = url.match(/(?:twitter\.com|x\.com)\/([A-Za-z0-9_]+)\/status\/(\d+)/i);
  if (!m) return null;
  return { username: m[1], statusId: m[2] };
}

/**
 * Pure parser for OpenGraph / Twitter preview mirror HTML (e.g. eeinstagram / kkinstagram / vxinstagram)
 */
export function parsePreviewMirrorMetaHtml(
  html: string,
  baseOrigin: string
): {
  videos: string[];
  images: string[];
  title: string;
  caption: string;
  uploader: string;
} {
  const getMetaValues = (names: string[]): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    const metaTags = html.match(/<meta\b[^>]*>/gi) || [];
    for (const tag of metaTags) {
      const propMatch = tag.match(/(?:property|name)=["']([^"']+)["']/i);
      const contentMatch = tag.match(/content=["']([^"']*)["']/i);
      if (!propMatch || !contentMatch) continue;
      const key = propMatch[1].toLowerCase();
      if (!names.includes(key)) continue;
      const val = decodeHtmlEntities(contentMatch[1]);
      if (val && !seen.has(val)) {
        seen.add(val);
        out.push(val);
      }
    }
    return out;
  };

  const resolveAbs = (raw: string): string | null => {
    if (!raw) return null;
    try {
      const abs = new URL(raw, baseOrigin).toString();
      if (abs.includes('static.cdninstagram.com') || abs.includes('/rsrc.php/')) return null;
      return validatePublicHttpUrl(abs);
    } catch {
      return null;
    }
  };

  const rawVideos = getMetaValues(['og:video', 'og:video:secure_url', 'twitter:player:stream']);
  const videos = Array.from(new Set(rawVideos.map(resolveAbs).filter((u): u is string => Boolean(u))));

  const rawImages = getMetaValues(['og:image', 'twitter:image']);
  const images = Array.from(new Set(rawImages.map(resolveAbs).filter((u): u is string => Boolean(u))));

  const twitterTitle = getMetaValues(['twitter:title', 'og:title'])[0] || '';
  const caption = getMetaValues(['og:description', 'twitter:description'])[0] || '';
  const uploader = twitterTitle.replace(/^Instagram\s*[-–—]\s*/i, '').trim() || 'اینستاگرام';

  return {
    videos,
    images,
    title: caption ? caption.slice(0, 90) : uploader || 'Instagram Post',
    caption,
    uploader,
  };
}

/**
 * Pure parser for YouTube Innertube /youtubei/v1/player response
 */
export function parseYouTubePlayerResponse(json: any, cleanUrl: string, videoId: string): ResolvedMediaPackage | null {
  if (!json || json?.playabilityStatus?.status !== 'OK') {
    return null;
  }

  const details = json.videoDetails || {};
  const title = String(details.title || 'ویدیو یوتیوب');
  const uploader = String(details.author || 'YouTube');
  const duration = Number(details.lengthSeconds || 0) || 0;
  const viewCount = details.viewCount ? Number(details.viewCount) || undefined : undefined;
  const thumbs = Array.isArray(details.thumbnail?.thumbnails) ? details.thumbnail.thumbnails : [];
  const thumbnail =
    (thumbs.length > 0 ? thumbs[thumbs.length - 1]?.url : '') ||
    `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;

  const streamingData = json.streamingData || {};
  const progressive: any[] = Array.isArray(streamingData.formats) ? streamingData.formats : [];
  const adaptive: any[] = Array.isArray(streamingData.adaptiveFormats) ? streamingData.adaptiveFormats : [];

  const streams: DirectMediaStream[] = [];
  const availableFormats: VideoFormatOption[] = [];

  // Progressive muxed MP4 streams (video + audio together — plays directly in Telegram with zero ffmpeg!)
  const muxedMp4 = progressive
    .filter((f) => typeof f?.url === 'string' && f.url.startsWith('http') && String(f.mimeType || '').includes('video/mp4'))
    .sort((a, b) => (Number(b.height) || 0) - (Number(a.height) || 0));

  const seenQualityIds = new Set<string>();
  for (const fmt of muxedMp4) {
    const height = Number(fmt.height) || 360;
    const sizeBytes = fmt.contentLength ? Number(fmt.contentLength) || undefined : undefined;
    const sizeLabel = sizeBytes ? ` (${formatFileSize(sizeBytes)})` : '';
    const qualityId = height >= 720 ? 'best_720' : 'best_360';
    if (seenQualityIds.has(qualityId)) continue;
    seenQualityIds.add(qualityId);

    const labelFa =
      height >= 720
        ? `🎥 کیفیت ${height}p HD (با صدا)${sizeLabel}`
        : `⚡ ویدیو آماده پخش ${height}p MP4${sizeLabel}`;

    streams.push({
      url: fmt.url,
      type: 'video',
      ext: 'mp4',
      mimeType: 'video/mp4',
      qualityId,
      labelFa,
      sizeBytes,
      headers: { 'User-Agent': YOUTUBE_VR_UA },
      requiresProxyUpload: true,
    });

    availableFormats.push({
      id: qualityId,
      label: `${height}p MP4${sizeLabel}`,
      labelFa,
      resolution: `${height}p`,
      ext: 'mp4',
      approxSize: sizeBytes ? formatFileSize(sizeBytes) : undefined,
      qualityRank: height >= 720 ? 1 : 2,
    });
  }

  // Adaptive M4A audio streams (direct AAC audio — plays natively in Telegram audio player!)
  const audioM4a = adaptive
    .filter((f) => typeof f?.url === 'string' && f.url.startsWith('http') && String(f.mimeType || '').startsWith('audio/mp4'))
    .sort((a, b) => (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0));

  const bestAudio = audioM4a[0] || adaptive.find((f) => typeof f?.url === 'string' && String(f.mimeType || '').startsWith('audio/'));
  if (bestAudio?.url) {
    const audioBytes = bestAudio.contentLength ? Number(bestAudio.contentLength) || undefined : undefined;
    const audioSizeLabel = audioBytes ? ` (${formatFileSize(audioBytes)})` : '';
    const isM4a = String(bestAudio.mimeType || '').includes('mp4');
    streams.push({
      url: bestAudio.url,
      type: 'audio',
      ext: isM4a ? 'm4a' : 'mp3',
      mimeType: isM4a ? 'audio/mp4' : 'audio/mpeg',
      qualityId: 'best_audio',
      labelFa: `🎧 فایل صوتی اورجینال${audioSizeLabel}`,
      sizeBytes: audioBytes,
      headers: { 'User-Agent': YOUTUBE_VR_UA },
      requiresProxyUpload: true,
    });
    availableFormats.push({
      id: 'best_audio',
      label: `🎧 Audio${audioSizeLabel}`,
      labelFa: `🎧 فایل صوتی اورجینال${audioSizeLabel}`,
      resolution: 'Audio',
      ext: isM4a ? 'm4a' : 'mp3',
      isAudioOnly: true,
      approxSize: audioBytes ? formatFileSize(audioBytes) : undefined,
      qualityRank: 5,
    });
    availableFormats.push({
      id: 'find_song',
      label: '🎵 تشخیص موزیک',
      labelFa: '🎵 تشخیص موزیک',
      resolution: 'Music Recognition',
      ext: isM4a ? 'm4a' : 'mp3',
      isAudioOnly: true,
      qualityRank: 6,
    });
  }

  if (streams.length === 0) {
    return null;
  }

  return {
    url: cleanUrl,
    platform: 'youtube',
    platformNameFa: 'یوتیوب',
    platformNameEn: 'YouTube',
    title,
    caption: title,
    uploader,
    thumbnail,
    duration,
    durationFormatted: formatDuration(duration),
    viewCount,
    streams,
    availableFormats: availableFormats.length > 0 ? availableFormats : getStandardQualityOptions('youtube'),
  };
}

/**
 * Download remote media stream directly into memory with strict byte cap & live progress callbacks
 */
export async function fetchMediaBytes(
  rawUrl: string,
  options: {
    maxBytes?: number;
    timeoutMs?: number;
    headers?: Record<string, string>;
    onProgress?: (progress: ServerlessDownloadProgress) => void;
  } = {}
): Promise<{ bytes: Uint8Array; contentType: string; finalUrl: string }> {
  const safeUrl = validatePublicHttpUrl(rawUrl);
  const maxBytes = options.maxBytes ?? 49 * 1024 * 1024;
  const timeoutMs = options.timeoutMs ?? 60_000;
  const host = new URL(safeUrl).hostname.toLowerCase();

  // YouTube googlevideo.com throttles single un-ranged streams (~40KB/s), while
  // chunked Range requests download at full speed (~10MB/s+).
  if (host.endsWith('.googlevideo.com') || host === 'googlevideo.com') {
    const chunkSize = 4 * 1024 * 1024; // 4 MB chunks (fast & stays well under CF Workers subrequest cap)
    const chunks: Uint8Array[] = [];
    let offset = 0;
    let totalBytes = 0;
    let contentType = 'application/octet-stream';
    const startedAt = Date.now();
    const deadline = startedAt + timeoutMs;

    for (let part = 0; part < 20; part++) {
      const remainingMs = Math.max(5_000, deadline - Date.now());
      const end = totalBytes > 0 ? Math.min(offset + chunkSize - 1, totalBytes - 1) : offset + chunkSize - 1;
      const res = await fetch(safeUrl, {
        headers: {
          'User-Agent': BROWSER_USER_AGENT,
          ...(options.headers || {}),
          Range: `bytes=${offset}-${end}`,
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(remainingMs),
      });

      if (res.status === 416 && offset > 0) break;
      if (!res.ok) {
        throw new Error(`دریافت فایل از منبع ناموفق بود (HTTP ${res.status}).`);
      }

      if (part === 0) {
        contentType = (res.headers.get('content-type') || contentType).split(';')[0].trim();
      }
      const cr = res.headers.get('content-range') || '';
      const totalMatch = cr.match(/\/(\d+)$/);
      if (totalMatch) {
        totalBytes = Number(totalMatch[1]) || 0;
        if (totalBytes > maxBytes) {
          throw new Error(
            `حجم فایل (${formatFileSize(totalBytes)}) بیشتر از سقف مجاز (${Math.round(maxBytes / (1024 * 1024))} MB) است.`
          );
        }
      }

      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.byteLength === 0) break;

      offset += buf.byteLength;
      if (offset > maxBytes) {
        throw new Error(
          `حجم فایل (${formatFileSize(offset)}) بیشتر از سقف مجاز (${Math.round(maxBytes / (1024 * 1024))} MB) است.`
        );
      }
      chunks.push(buf);

      const elapsedSec = Math.max(0.2, (Date.now() - startedAt) / 1000);
      const speedStr = `${(offset / elapsedSec / (1024 * 1024)).toFixed(1)} MB/s`;
      const pct = totalBytes > 0 ? Math.min(96, Math.round((offset / totalBytes) * 96)) : Math.min(90, (part + 1) * 20);
      options.onProgress?.({
        percent: pct,
        downloadedFormatted: formatFileSize(offset),
        totalFormatted: totalBytes > 0 ? formatFileSize(totalBytes) : undefined,
        speedFormatted: speedStr,
        stage: 'downloading',
      });

      if (res.status === 200) break;
      if (totalBytes > 0 && offset >= totalBytes) break;
      if (buf.byteLength < chunkSize) break;
    }

    const merged = new Uint8Array(offset);
    let pos = 0;
    for (const c of chunks) {
      merged.set(c, pos);
      pos += c.byteLength;
    }
    options.onProgress?.({
      percent: 98,
      downloadedFormatted: formatFileSize(offset),
      totalFormatted: formatFileSize(offset),
      stage: 'uploading',
    });
    return { bytes: merged, contentType, finalUrl: safeUrl };
  }

  const res = await fetch(safeUrl, {
    headers: {
      'User-Agent': BROWSER_USER_AGENT,
      ...(options.headers || {}),
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!res.ok) {
    throw new Error(`دریافت فایل از منبع ناموفق بود (HTTP ${res.status}).`);
  }

  const finalUrl = res.url ? validatePublicHttpUrl(res.url) : safeUrl;
  const contentType = (res.headers.get('content-type') || 'application/octet-stream').split(';')[0].trim();
  const totalBytes = Number(res.headers.get('content-length') || '0') || 0;

  // Transparent HLS (.m3u8) fMP4 / MP3 segment assembler (used by SoundCloud native streams, zero ffmpeg!)
  const isM3u8 =
    contentType.includes('mpegurl') ||
    /\.m3u8(\?|$)/i.test(finalUrl) ||
    finalUrl.includes('/playlist.m3u8');

  if (isM3u8) {
    const playlistText = await res.text();
    const segmentUrls = parseHlsPlaylistUrls(playlistText, finalUrl);
    if (segmentUrls.length === 0) {
      throw new Error('لیست پخش صوتی معتبر یافت نشد.');
    }

    const segmentBuffers: Uint8Array[] = new Array(segmentUrls.length);
    let totalReceived = 0;
    const startedAt = Date.now();
    const deadline = startedAt + timeoutMs;
    const batchSize = 6;

    for (let i = 0; i < segmentUrls.length; i += batchSize) {
      const batch = segmentUrls.slice(i, i + batchSize);
      const remainingMs = Math.max(5_000, deadline - Date.now());
      const fetchedBatch = await Promise.all(
        batch.map(async (segUrl) => {
          const segRes = await fetch(segUrl, {
            headers: { 'User-Agent': BROWSER_USER_AGENT, ...(options.headers || {}) },
            signal: AbortSignal.timeout(remainingMs),
          });
          if (!segRes.ok) {
            throw new Error(`خطا در دریافت قطعه صوتی (HTTP ${segRes.status}).`);
          }
          return new Uint8Array(await segRes.arrayBuffer());
        })
      );

      for (let j = 0; j < fetchedBatch.length; j++) {
        const buf = fetchedBatch[j];
        totalReceived += buf.byteLength;
        if (totalReceived > maxBytes) {
          throw new Error(
            `حجم فایل (${formatFileSize(totalReceived)}) بیشتر از سقف مجاز (${Math.round(maxBytes / (1024 * 1024))} MB) است.`
          );
        }
        segmentBuffers[i + j] = buf;
      }

      const pct = Math.min(96, Math.round(((i + fetchedBatch.length) / segmentUrls.length) * 96));
      options.onProgress?.({
        percent: pct,
        downloadedFormatted: formatFileSize(totalReceived),
        stage: 'downloading',
      });
    }

    const merged = new Uint8Array(totalReceived);
    let pos = 0;
    for (const seg of segmentBuffers) {
      if (!seg) continue;
      merged.set(seg, pos);
      pos += seg.byteLength;
    }

    options.onProgress?.({
      percent: 98,
      downloadedFormatted: formatFileSize(totalReceived),
      totalFormatted: formatFileSize(totalReceived),
      stage: 'uploading',
    });

    const isMp4 = playlistText.includes('#EXT-X-MAP') || segmentUrls.some((u) => /\.m4s|\.mp4/i.test(u));
    return {
      bytes: merged,
      contentType: isMp4 ? 'audio/mp4' : 'audio/mpeg',
      finalUrl,
    };
  }

  if (totalBytes > maxBytes) {
    throw new Error(
      `حجم فایل (${formatFileSize(totalBytes)}) بیشتر از سقف مجاز (${Math.round(maxBytes / (1024 * 1024))} MB) است.`
    );
  }

  if (!res.body) {
    const ab = await res.arrayBuffer();
    const bytes = new Uint8Array(ab);
    if (bytes.byteLength > maxBytes) {
      throw new Error(`حجم فایل (${formatFileSize(bytes.byteLength)}) بیشتر از سقف مجاز است.`);
    }
    options.onProgress?.({ percent: 100, stage: 'uploading' });
    return { bytes, contentType, finalUrl };
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  const startedAt = Date.now();
  let lastProgressEmit = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;

    received += value.byteLength;
    if (received > maxBytes) {
      try {
        await reader.cancel();
      } catch {}
      throw new Error(
        `حجم فایل (${formatFileSize(received)}) بیشتر از سقف مجاز (${Math.round(maxBytes / (1024 * 1024))} MB) است.`
      );
    }
    chunks.push(value);

    const now = Date.now();
    if (options.onProgress && now - lastProgressEmit >= 900) {
      lastProgressEmit = now;
      const elapsedSec = Math.max(0.2, (now - startedAt) / 1000);
      const speedBps = received / elapsedSec;
      const speedStr = `${(speedBps / (1024 * 1024)).toFixed(1)} MB/s`;
      const pct = totalBytes > 0 ? Math.min(95, Math.round((received / totalBytes) * 95)) : Math.min(85, Math.round(received / 250_000) * 5 + 15);
      options.onProgress({
        percent: pct,
        downloadedFormatted: formatFileSize(received),
        totalFormatted: totalBytes > 0 ? formatFileSize(totalBytes) : undefined,
        speedFormatted: speedStr,
        stage: 'downloading',
      });
    }
  }

  const merged = new Uint8Array(received);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }

  options.onProgress?.({
    percent: 98,
    downloadedFormatted: formatFileSize(received),
    totalFormatted: formatFileSize(received),
    stage: 'uploading',
  });

  return { bytes: merged, contentType, finalUrl };
}

/**
 * Pure-HTTP YouTube Search (returns first matching videoId)
 */
export async function searchYouTubePureHttp(query: string): Promise<string | null> {
  const cleanQuery = query.trim();
  if (!cleanQuery) return null;

  try {
    const res = await fetch('https://www.youtube.com/youtubei/v1/search?prettyPrint=false', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': BROWSER_USER_AGENT,
      },
      body: JSON.stringify({
        query: cleanQuery,
        context: {
          client: {
            clientName: 'WEB',
            clientVersion: '2.20250101.00.00',
            hl: 'en',
            gl: 'US',
          },
        },
      }),
      signal: AbortSignal.timeout(12_000),
    });

    if (!res.ok) return null;
    const text = await res.text();
    const match = text.match(/"videoRenderer"\s*:\s*\{\s*"videoId"\s*:\s*"([A-Za-z0-9_-]{11})"/);
    if (match?.[1]) return match[1];
    const fallbackMatch = text.match(/"videoId"\s*:\s*"([A-Za-z0-9_-]{11})"/);
    return fallbackMatch?.[1] || null;
  } catch {
    return null;
  }
}

/**
 * Pure parser for HLS (.m3u8) playlists: extracts optional #EXT-X-MAP init segment + media segment URLs.
 */
export function parseHlsPlaylistUrls(m3u8Text: string, baseUrl: string): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();

  const pushSafe = (raw: string) => {
    try {
      const abs = validatePublicHttpUrl(new URL(raw.trim(), baseUrl).toString());
      if (!seen.has(abs)) {
        seen.add(abs);
        urls.push(abs);
      }
    } catch {}
  };

  for (const rawLine of (m3u8Text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-MAP:')) {
      const uriMatch = line.match(/URI="([^"]+)"/i);
      if (uriMatch?.[1]) pushSafe(uriMatch[1]);
      continue;
    }
    if (line.startsWith('#')) continue;
    pushSafe(line);
  }
  return urls;
}

/**
 * Pure parser for Notube download page HTML to extract the signed file download URL.
 */
export function parseNotubeDownloadLink(html: string): string | null {
  const match =
    (html || '').match(/href=["'](https:\/\/[a-z0-9.-]*notube[a-z0-9.-]*\/download\.php\?token=[^"']+)["']/i) ||
    (html || '').match(/id=["']downloadButton["'][^>]+href=["'](https:\/\/[^"']+)["']/i);
  if (!match?.[1]) return null;
  try {
    return validatePublicHttpUrl(decodeHtmlEntities(match[1]));
  } catch {
    return null;
  }
}

async function convertViaNotube(
  ytUrl: string,
  format: 'mp4hd' | 'mp4' | 'mp3',
  maxMp4Bytes = 48 * 1024 * 1024
): Promise<{
  downloadUrl: string;
  sizeBytes?: number;
  title?: string;
  skippedOversized?: boolean;
} | null> {
  const base = 'https://s60.notube.net';
  const commonHeaders = {
    'Content-Type': 'application/x-www-form-urlencoded',
    'User-Agent': BROWSER_USER_AGENT,
    Origin: 'https://notube.net',
    Referer: 'https://notube.net/',
  };

  try {
    const r1 = await fetch(`${base}/recover_weight.php`, {
      method: 'POST',
      headers: commonHeaders,
      body: `url=${encodeURIComponent(ytUrl)}&format=${format}&lang=en&subscribed=false&playlist=false&adblock=false`,
      signal: AbortSignal.timeout(15_000),
    });
    if (!r1.ok) return null;
    const j1: any = await r1.json();
    if (!j1?.token) return null;

    const parsedWeight = Number(j1.weight_total);
    const sizeBytes = Number.isFinite(parsedWeight) && parsedWeight > 0 ? parsedWeight : undefined;
    let decodedTitle: string | undefined;
    if (typeof j1.titre_mp4 === 'string' && j1.titre_mp4.trim()) {
      try {
        decodedTitle = decodeURIComponent(j1.titre_mp4.replace(/\+/g, ' ')).trim();
      } catch {
        decodedTitle = j1.titre_mp4;
      }
    }

    if ((format === 'mp4hd' || format === 'mp4') && sizeBytes && sizeBytes > maxMp4Bytes) {
      return { downloadUrl: '', sizeBytes, title: decodedTitle, skippedOversized: true };
    }

    const r2 = await fetch(`${base}/recover_file.php?lang=en`, {
      method: 'POST',
      headers: commonHeaders,
      body:
        `url=${encodeURIComponent(ytUrl)}` +
        `&format=${format}` +
        `&name_mp4=${encodeURIComponent(String(j1.name_mp4 || ''))}` +
        `&lang=en&token=${encodeURIComponent(String(j1.token))}` +
        `&subscribed=false&playlist=false&adblock=false`,
      signal: AbortSignal.timeout(35_000),
    });
    if (!r2.ok) return null;
    const t2 = await r2.text();
    if (!t2.includes('OK') && !t2.includes(String(j1.token))) return null;

    const r3 = await fetch(`https://notube.net/en/download?token=${encodeURIComponent(String(j1.token))}`, {
      headers: { 'User-Agent': BROWSER_USER_AGENT },
      signal: AbortSignal.timeout(12_000),
    });
    if (!r3.ok) return null;
    const html = await r3.text();
    const downloadUrl = parseNotubeDownloadLink(html);
    if (!downloadUrl) return null;

    return { downloadUrl, sizeBytes, title: decodedTitle };
  } catch {
    return null;
  }
}

async function resolveYouTubeViaNotube(cleanUrl: string, videoId: string): Promise<ResolvedMediaPackage | null> {
  const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;

  // Fetch accurate title, channel & thumbnail from official YouTube oEmbed + highest quality HD MP4, standard MP4, and MP3
  const [oembed, mp4HdRes, mp4Res, mp3Res] = await Promise.all([
    fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(watchUrl)}&format=json`, {
      signal: AbortSignal.timeout(8_000),
    })
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null) as Promise<{ title?: string; author_name?: string; thumbnail_url?: string } | null>,
    convertViaNotube(watchUrl, 'mp4hd'),
    convertViaNotube(watchUrl, 'mp4'),
    convertViaNotube(watchUrl, 'mp3'),
  ]);

  const streams: DirectMediaStream[] = [];
  const availableFormats: VideoFormatOption[] = [];

  if (mp4HdRes?.downloadUrl) {
    const sizeLabel = mp4HdRes.sizeBytes ? ` (${formatFileSize(mp4HdRes.sizeBytes)})` : '';
    streams.push({
      url: mp4HdRes.downloadUrl,
      type: 'video',
      ext: 'mp4',
      mimeType: 'video/mp4',
      qualityId: 'best_720',
      labelFa: `🎥 کیفیت HD MP4${sizeLabel}`,
      sizeBytes: mp4HdRes.sizeBytes,
      headers: { 'User-Agent': BROWSER_USER_AGENT, Referer: 'https://notube.net/' },
      requiresProxyUpload: true,
    });
    availableFormats.push({
      id: 'best_720',
      label: `HD MP4 Video${sizeLabel}`,
      labelFa: `🎥 کیفیت HD MP4${sizeLabel}`,
      resolution: '720p',
      ext: 'mp4',
      approxSize: mp4HdRes.sizeBytes ? formatFileSize(mp4HdRes.sizeBytes) : undefined,
      qualityRank: 1,
    });
  }

  if (mp4Res?.downloadUrl) {
    const sizeLabel = mp4Res.sizeBytes ? ` (${formatFileSize(mp4Res.sizeBytes)})` : '';
    streams.push({
      url: mp4Res.downloadUrl,
      type: 'video',
      ext: 'mp4',
      mimeType: 'video/mp4',
      qualityId: 'best_360',
      labelFa: `⚡ ویدیو آماده پخش MP4${sizeLabel}`,
      sizeBytes: mp4Res.sizeBytes,
      headers: { 'User-Agent': BROWSER_USER_AGENT, Referer: 'https://notube.net/' },
      requiresProxyUpload: true,
    });
    availableFormats.push({
      id: 'best_360',
      label: `MP4 Video${sizeLabel}`,
      labelFa: `⚡ ویدیو آماده پخش MP4${sizeLabel}`,
      resolution: '360p',
      ext: 'mp4',
      approxSize: mp4Res.sizeBytes ? formatFileSize(mp4Res.sizeBytes) : undefined,
      qualityRank: 2,
    });
  }

  if (mp3Res?.downloadUrl) {
    streams.push({
      url: mp3Res.downloadUrl,
      type: 'audio',
      ext: 'mp3',
      mimeType: 'audio/mpeg',
      qualityId: 'best_audio',
      labelFa: '🎧 فایل صوتی MP3 اورجینال',
      sizeBytes: mp3Res.sizeBytes,
      headers: { 'User-Agent': BROWSER_USER_AGENT, Referer: 'https://notube.net/' },
      requiresProxyUpload: true,
    });
    availableFormats.push({
      id: 'best_audio',
      label: '🎧 MP3 Audio',
      labelFa: '🎧 فایل صوتی MP3 اورجینال',
      resolution: 'Audio',
      ext: 'mp3',
      isAudioOnly: true,
      qualityRank: 5,
    });
  }

  if (streams.length === 0) return null;

  const title = oembed?.title || mp4HdRes?.title || mp4Res?.title || mp3Res?.title || 'ویدیو یوتیوب';
  const uploader = oembed?.author_name || 'YouTube';
  const thumbnail = oembed?.thumbnail_url || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;

  return {
    url: cleanUrl,
    platform: 'youtube',
    platformNameFa: 'یوتیوب',
    platformNameEn: 'YouTube',
    title,
    caption: title,
    uploader,
    thumbnail,
    duration: 0,
    durationFormatted: 'نامشخص',
    streams,
    availableFormats,
  };
}

/**
 * Pure-HTTP YouTube extractor:
 *   Tier 1: Fast direct Innertube ANDROID_VR / IOS
 *   Tier 2: Pure-HTTP Notube relay fallback (works even when datacenter IP hits YouTube LOGIN_REQUIRED)
 */
export async function resolveYouTubeMedia(rawUrl: string): Promise<ResolvedMediaPackage> {
  const cleanUrl = validatePublicHttpUrl(identifyPlatform(rawUrl).cleanUrl);
  const videoId = extractYouTubeVideoId(cleanUrl) || extractYouTubeVideoId(rawUrl);
  if (!videoId) {
    throw new Error('شناسه ویدیو یوتیوب در لینک یافت نشد.');
  }

  const clientConfigs = [
    {
      ua: YOUTUBE_VR_UA,
      client: {
        clientName: 'ANDROID_VR',
        clientVersion: '1.56.21',
        deviceMake: 'Oculus',
        deviceModel: 'Quest 3',
        osName: 'Android',
        osVersion: '12L',
        hl: 'en',
        gl: 'US',
      },
    },
    {
      ua: 'com.google.ios.youtube/19.29.1 (iPhone16,2; U; CPU iOS 17_5_1 like Mac OS X;)',
      client: {
        clientName: 'IOS',
        clientVersion: '19.29.1',
        deviceMake: 'Apple',
        deviceModel: 'iPhone16,2',
        hl: 'en',
        gl: 'US',
      },
    },
  ];

  for (const cfg of clientConfigs) {
    try {
      const res = await fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': cfg.ua,
        },
        body: JSON.stringify({
          videoId,
          context: { client: cfg.client },
          contentCheckOk: true,
          racyCheckOk: true,
        }),
        signal: AbortSignal.timeout(10_000),
      });

      if (!res.ok) continue;
      const json = await res.json();
      const parsed = parseYouTubePlayerResponse(json, cleanUrl, videoId);
      if (parsed && parsed.streams.length > 0) {
        return parsed;
      }
    } catch {}
  }

  // Tier 2: Pure-HTTP Notube fallback (bypasses datacenter IP LOGIN_REQUIRED bot wall)
  const fallbackPkg = await resolveYouTubeViaNotube(cleanUrl, videoId);
  if (fallbackPkg && fallbackPkg.streams.length > 0) {
    return fallbackPkg;
  }

  throw new Error('امکان دریافت مستقیم این ویدیو از یوتیوب وجود نداشت (ممکن است خصوصی یا محدود شده باشد).');
}

/**
 * Pure-HTTP Instagram Reels / Posts / Carousels extractor using Telegram-preview mirrors + Embed fallback
 */
export async function resolveInstagramMedia(rawUrl: string): Promise<ResolvedMediaPackage> {
  const cleanUrl = validatePublicHttpUrl(identifyPlatform(rawUrl).cleanUrl);
  const shortcode = extractInstagramShortcode(cleanUrl) || extractInstagramShortcode(rawUrl);
  if (!shortcode) {
    throw new Error('لینک اینستاگرام معتبر نیست.');
  }

  const isReel = /\/reel(s)?\//i.test(cleanUrl);
  const pathPrefix = isReel ? 'reel' : 'p';

  const mirrors = [
    { origin: 'https://www.eeinstagram.com', url: `https://www.eeinstagram.com/${pathPrefix}/${shortcode}/` },
    { origin: 'https://www.kkinstagram.com', url: `https://www.kkinstagram.com/${pathPrefix}/${shortcode}/` },
    { origin: 'https://www.ddinstagram.com', url: `https://www.ddinstagram.com/${pathPrefix}/${shortcode}/` },
    { origin: 'https://www.instagramez.com', url: `https://www.instagramez.com/${pathPrefix}/${shortcode}/` },
  ];

  for (const mirror of mirrors) {
    try {
      const res = await fetch(mirror.url, {
        headers: {
          'User-Agent': TELEGRAM_PREVIEW_UA,
          'Accept': 'text/html,application/xhtml+xml,*/*;q=0.8',
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(12_000),
      });
      if (!res.ok) continue;
      const html = await res.text();
      const parsed = parsePreviewMirrorMetaHtml(html, mirror.origin);

      const streams: DirectMediaStream[] = [];
      for (const vidUrl of parsed.videos) {
        streams.push({
          url: vidUrl,
          type: 'video',
          ext: 'mp4',
          mimeType: 'video/mp4',
          qualityId: 'best_720',
          labelFa: '🎬 دانلود ویدیو اینستاگرام (MP4)',
          headers: { 'User-Agent': TELEGRAM_PREVIEW_UA },
          requiresProxyUpload: false,
        });
      }

      if (streams.length === 0) {
        for (const imgUrl of parsed.images) {
          streams.push({
            url: imgUrl,
            type: 'photo',
            ext: 'jpg',
            mimeType: 'image/jpeg',
            qualityId: 'photo',
            labelFa: '🖼 دانلود تصویر اینستاگرام',
            headers: { 'User-Agent': TELEGRAM_PREVIEW_UA },
            requiresProxyUpload: false,
          });
        }
      }

      // Probe additional carousel slides if this is a /p/ post on eeinstagram
      if (!isReel && mirror.origin.includes('eeinstagram.com') && streams.length === 1) {
        const firstUrl = streams[0].url;
        const baseMatch = firstUrl.match(/^(https:\/\/www\.eeinstagram\.com\/(videos|images)\/[A-Za-z0-9_-]+\/)1(\?.*)?$/i);
        if (baseMatch) {
          for (let slide = 2; slide <= 5; slide++) {
            const nextVideo = `https://www.eeinstagram.com/videos/${shortcode}/${slide}?audio=1`;
            const nextImg = `https://www.eeinstagram.com/images/${shortcode}/${slide}`;
            try {
              const probeImg = await fetch(nextImg, {
                method: 'HEAD',
                headers: { 'User-Agent': TELEGRAM_PREVIEW_UA },
                redirect: 'follow',
                signal: AbortSignal.timeout(4000),
              });
              const ct = probeImg.headers.get('content-type') || '';
              if (probeImg.ok && ct.startsWith('image/')) {
                streams.push({
                  url: probeImg.url || nextImg,
                  type: 'photo',
                  ext: 'jpg',
                  mimeType: 'image/jpeg',
                  qualityId: `slide_${slide}`,
                  labelFa: `🖼 اسلاید ${slide}`,
                  headers: { 'User-Agent': TELEGRAM_PREVIEW_UA },
                });
                continue;
              }
              const probeVid = await fetch(nextVideo, {
                method: 'HEAD',
                headers: { 'User-Agent': TELEGRAM_PREVIEW_UA },
                redirect: 'follow',
                signal: AbortSignal.timeout(4000),
              });
              const vct = probeVid.headers.get('content-type') || '';
              if (probeVid.ok && vct.startsWith('video/')) {
                streams.push({
                  url: probeVid.url || nextVideo,
                  type: 'video',
                  ext: 'mp4',
                  mimeType: 'video/mp4',
                  qualityId: `slide_${slide}`,
                  labelFa: `🎬 اسلاید ${slide}`,
                  headers: { 'User-Agent': TELEGRAM_PREVIEW_UA },
                });
                continue;
              }
              break;
            } catch {
              break;
            }
          }
        }
      }

      if (streams.length > 0) {
        return {
          url: cleanUrl,
          platform: 'instagram',
          platformNameFa: 'اینستاگرام',
          platformNameEn: 'Instagram',
          title: parsed.title,
          caption: parsed.caption,
          uploader: parsed.uploader,
          thumbnail: parsed.images[0] || '',
          duration: 0,
          durationFormatted: 'نامشخص',
          streams,
          availableFormats: [
            {
              id: 'best_720',
              label: '🎬 MP4 Video',
              labelFa: '🎬 دانلود ویدیو اینستاگرام',
              resolution: 'Original',
              ext: 'mp4',
              qualityRank: 1,
            },
            {
              id: 'best_audio',
              label: '🎵 Extract Audio',
              labelFa: '🎵 استخراج صدای ویدیو',
              resolution: 'Audio',
              ext: 'm4a',
              isAudioOnly: true,
              qualityRank: 2,
            },
          ],
        };
      }
    } catch {}
  }

  function decodeHtmlAndJsonUrl(raw: string): string {
    return raw
      .replace(/\\u0026/gi, '&')
      .replace(/\\\//g, '/')
      .replace(/&amp;/g, '&')
      .trim();
  }

  // Tier 4: Public Instagram CDN JSON API fallback
  try {
    const apiUrl = `https://snapinsta.app/action.php?url=${encodeURIComponent(cleanUrl)}&lang=en`;
    const res = await fetch(apiUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': BROWSER_USER_AGENT,
        'Referer': 'https://snapinsta.app/',
      },
      signal: AbortSignal.timeout(12_000),
    });
    if (res.ok) {
      const text = await res.text();
      const matchUrls = text.match(/href=["'](https:\/\/[^"']+\.(mp4|jpg|jpeg)[^"']*)["']/gi);
      if (matchUrls && matchUrls.length > 0) {
        const streams: DirectMediaStream[] = [];
        const seenU = new Set<string>();
        for (const m of matchUrls) {
          const uMatch = m.match(/href=["']([^"']+)["']/i);
          if (uMatch?.[1]) {
            const rawU = decodeHtmlAndJsonUrl(uMatch[1]);
            if (!seenU.has(rawU) && !rawU.includes('snapinsta') && !rawU.includes('ads')) {
              seenU.add(rawU);
              const isVid = /\.mp4(\?|$)/i.test(rawU);
              streams.push({
                url: rawU,
                type: isVid ? 'video' : 'photo',
                ext: isVid ? 'mp4' : 'jpg',
                mimeType: isVid ? 'video/mp4' : 'image/jpeg',
                qualityId: 'best_720',
                labelFa: isVid ? '🎬 دانلود ویدیو اینستاگرام' : '🖼 دانلود تصویر اینستاگرام',
                headers: { 'User-Agent': BROWSER_USER_AGENT },
              });
            }
          }
        }
        if (streams.length > 0) {
          return {
            url: cleanUrl,
            platform: 'instagram',
            platformNameFa: 'اینستاگرام',
            platformNameEn: 'Instagram',
            title: 'Instagram Media',
            caption: '',
            uploader: 'اینستاگرام',
            thumbnail: '',
            duration: 0,
            durationFormatted: 'نامشخص',
            streams,
            availableFormats: getStandardQualityOptions('instagram'),
          };
        }
      }
    }
  } catch {}

  // Tier 3: Direct Instagram public embed page fallback
  try {
    const embedUrl = `https://www.instagram.com/p/${shortcode}/embed/captioned/`;
    const res = await fetch(embedUrl, {
      headers: { 'User-Agent': BROWSER_USER_AGENT, 'Accept-Language': 'en-US,en;q=0.9' },
      signal: AbortSignal.timeout(12_000),
    });
    if (res.ok) {
      const html = await res.text();
      const mediaUrls: Array<{ url: string; type: 'video' | 'photo' }> = [];
      const seen = new Set<string>();
      const pushEmbed = (rawU: string | undefined, type: 'video' | 'photo') => {
        if (!rawU) return;
        const dec = decodeHtmlAndJsonUrl(rawU);
        if (!/^https?:\/\//i.test(dec)) return;
        if (dec.includes('static.cdninstagram.com') || dec.includes('/rsrc.php/')) return;
        if (seen.has(dec)) return;
        seen.add(dec);
        mediaUrls.push({ url: dec, type });
      };
      for (const m of html.matchAll(/"video_url"\s*:\s*"((?:\\.|[^"\\])+)"/g)) pushEmbed(m[1], 'video');
      if (mediaUrls.length === 0) {
        for (const m of html.matchAll(/"display_url"\s*:\s*"((?:\\.|[^"\\])+)"/g)) pushEmbed(m[1], 'photo');
      }
      if (mediaUrls.length > 0) {
        const streams: DirectMediaStream[] = mediaUrls.map((m, idx) => ({
          url: m.url,
          type: m.type,
          ext: m.type === 'video' ? 'mp4' : 'jpg',
          mimeType: m.type === 'video' ? 'video/mp4' : 'image/jpeg',
          qualityId: idx === 0 ? 'best_720' : `slide_${idx + 1}`,
          labelFa: m.type === 'video' ? '🎬 دانلود ویدیو اینستاگرام' : '🖼 دانلود تصویر اینستاگرام',
          headers: { 'User-Agent': BROWSER_USER_AGENT, Referer: 'https://www.instagram.com/' },
        }));
        return {
          url: cleanUrl,
          platform: 'instagram',
          platformNameFa: 'اینستاگرام',
          platformNameEn: 'Instagram',
          title: 'Instagram Post',
          caption: '',
          uploader: 'اینستاگرام',
          thumbnail: '',
          duration: 0,
          durationFormatted: 'نامشخص',
          streams,
          availableFormats: getStandardQualityOptions('instagram'),
        };
      }
    }
  } catch {}

  throw new Error('پست یا ریلز اینستاگرام در دسترس عمومی نیست یا خصوصی (Private) است.');
}

/**
 * Pure-HTTP TikTok extractor via TikWM public JSON API
 */
export async function resolveTikTokMedia(rawUrl: string): Promise<ResolvedMediaPackage> {
  const cleanUrl = validatePublicHttpUrl(identifyPlatform(rawUrl).cleanUrl);
  const apiUrl = `https://www.tikwm.com/api/?url=${encodeURIComponent(cleanUrl)}&hd=1`;
  const res = await fetch(apiUrl, {
    headers: { 'User-Agent': BROWSER_USER_AGENT, 'Accept': 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new Error(`خطا در دریافت اطلاعات تیک‌تاک (HTTP ${res.status}).`);
  }
  const json: any = await res.json();
  const data = json?.data;
  if (!data || (json.code !== 0 && !data.play && !data.hdplay && !Array.isArray(data.images))) {
    throw new Error('امکان دریافت این ویدیو از تیک‌تاک وجود نداشت.');
  }

  const streams: DirectMediaStream[] = [];
  const availableFormats: VideoFormatOption[] = [];

  if (data.hdplay && typeof data.hdplay === 'string') {
    streams.push({
      url: validatePublicHttpUrl(data.hdplay),
      type: 'video',
      ext: 'mp4',
      mimeType: 'video/mp4',
      qualityId: 'best_1080',
      labelFa: '🎬 کیفیت HD بدون واترمارک (MP4)',
      sizeBytes: Number(data.hd_size) || undefined,
    });
    availableFormats.push({
      id: 'best_1080',
      label: '🎬 HD No-Watermark',
      labelFa: `🎬 کیفیت HD بدون واترمارک${data.hd_size ? ` (${formatFileSize(Number(data.hd_size))})` : ''}`,
      resolution: 'HD',
      ext: 'mp4',
      qualityRank: 1,
    });
  }

  if (data.play && typeof data.play === 'string') {
    streams.push({
      url: validatePublicHttpUrl(data.play),
      type: 'video',
      ext: 'mp4',
      mimeType: 'video/mp4',
      qualityId: 'best_720',
      labelFa: '⚡ کیفیت استاندارد بدون واترمارک',
      sizeBytes: Number(data.size) || undefined,
    });
    availableFormats.push({
      id: 'best_720',
      label: '⚡ Standard MP4',
      labelFa: `⚡ کیفیت استاندارد${data.size ? ` (${formatFileSize(Number(data.size))})` : ''}`,
      resolution: 'SD',
      ext: 'mp4',
      qualityRank: 2,
    });
  }

  if (data.music && typeof data.music === 'string') {
    streams.push({
      url: validatePublicHttpUrl(data.music),
      type: 'audio',
      ext: 'mp3',
      mimeType: 'audio/mpeg',
      qualityId: 'best_audio',
      labelFa: '🎧 فایل صوتی موزیک (MP3)',
    });
    availableFormats.push({
      id: 'best_audio',
      label: '🎧 MP3 Audio',
      labelFa: '🎧 فایل صوتی موزیک (MP3)',
      resolution: 'Audio',
      ext: 'mp3',
      isAudioOnly: true,
      qualityRank: 5,
    });
  }

  if (streams.length === 0 && Array.isArray(data.images)) {
    for (let i = 0; i < Math.min(data.images.length, 10); i++) {
      if (typeof data.images[i] === 'string') {
        streams.push({
          url: validatePublicHttpUrl(data.images[i]),
          type: 'photo',
          ext: 'jpg',
          mimeType: 'image/jpeg',
          qualityId: `slide_${i + 1}`,
          labelFa: `🖼 تصویر ${i + 1}`,
        });
      }
    }
  }

  if (streams.length === 0) {
    throw new Error('فایلی برای این لینک تیک‌تاک یافت نشد.');
  }

  const duration = Number(data.duration || 0) || 0;
  return {
    url: cleanUrl,
    platform: 'tiktok',
    platformNameFa: 'تیک‌تاک',
    platformNameEn: 'TikTok',
    title: String(data.title || 'ویدیو تیک‌تاک'),
    caption: String(data.title || ''),
    uploader: String(data.author?.nickname || data.author?.unique_id || 'TikTok'),
    thumbnail: typeof data.cover === 'string' ? data.cover : '',
    duration,
    durationFormatted: formatDuration(duration),
    viewCount: Number(data.play_count) || undefined,
    streams,
    availableFormats: availableFormats.length > 0 ? availableFormats : getStandardQualityOptions('tiktok'),
  };
}

/**
 * Pure-HTTP Twitter / X extractor via FxTwitter / VxTwitter public JSON API
 */
export async function resolveTwitterMedia(rawUrl: string): Promise<ResolvedMediaPackage> {
  const cleanUrl = validatePublicHttpUrl(identifyPlatform(rawUrl).cleanUrl);
  const target = extractTwitterStatusTarget(cleanUrl);
  if (!target) {
    throw new Error('لینک توییتر/ایکس معتبر نیست.');
  }

  const endpoints = [
    `https://api.fxtwitter.com/${target.username}/status/${target.statusId}`,
    `https://api.vxtwitter.com/${target.username}/status/${target.statusId}`,
  ];

  for (const apiUrl of endpoints) {
    try {
      const res = await fetch(apiUrl, {
        headers: { 'User-Agent': BROWSER_USER_AGENT, 'Accept': 'application/json' },
        signal: AbortSignal.timeout(12_000),
      });
      if (!res.ok) continue;
      const json: any = await res.json();
      const tweet = json?.tweet || json;

      const streams: DirectMediaStream[] = [];
      const availableFormats: VideoFormatOption[] = [];

      // FxTwitter format
      const fxVideos = Array.isArray(tweet?.media?.videos) ? tweet.media.videos : [];
      for (const v of fxVideos) {
        if (typeof v?.url === 'string') {
          streams.push({
            url: validatePublicHttpUrl(v.url),
            type: 'video',
            ext: 'mp4',
            mimeType: 'video/mp4',
            qualityId: 'best_720',
            labelFa: '🎬 دانلود ویدیو ایکس / توییتر (MP4)',
          });
        }
      }
      const fxPhotos = Array.isArray(tweet?.media?.photos) ? tweet.media.photos : [];
      for (const p of fxPhotos) {
        if (typeof p?.url === 'string') {
          streams.push({
            url: validatePublicHttpUrl(p.url),
            type: 'photo',
            ext: 'jpg',
            mimeType: 'image/jpeg',
            qualityId: 'photo',
            labelFa: '🖼 دانلود تصویر',
          });
        }
      }

      // VxTwitter fallback format
      if (streams.length === 0 && Array.isArray(tweet?.media_extended)) {
        for (const m of tweet.media_extended) {
          if (typeof m?.url !== 'string') continue;
          const isVid = m.type === 'video' || m.type === 'gif';
          streams.push({
            url: validatePublicHttpUrl(m.url),
            type: isVid ? 'video' : 'photo',
            ext: isVid ? 'mp4' : 'jpg',
            mimeType: isVid ? 'video/mp4' : 'image/jpeg',
            qualityId: isVid ? 'best_720' : 'photo',
            labelFa: isVid ? '🎬 دانلود ویدیو (MP4)' : '🖼 دانلود تصویر',
          });
        }
      }

      if (streams.length > 0) {
        if (streams.some((s) => s.type === 'video')) {
          availableFormats.push({
            id: 'best_720',
            label: '🎬 MP4 Video',
            labelFa: '🎬 دانلود ویدیو (MP4)',
            resolution: 'HD',
            ext: 'mp4',
            qualityRank: 1,
          });
        } else {
          availableFormats.push({
            id: 'photo',
            label: '🖼 Photo',
            labelFa: '🖼 دانلود تصویر',
            resolution: 'Original',
            ext: 'jpg',
            qualityRank: 1,
          });
        }

        const text = String(tweet?.text || 'پست توییتر / ایکس');
        const uploader = String(tweet?.author?.name || tweet?.user_name || target.username);
        const thumb = String(fxVideos[0]?.thumbnail_url || fxPhotos[0]?.url || '');
        const duration = Number(fxVideos[0]?.duration || 0) || 0;

        return {
          url: cleanUrl,
          platform: 'twitter',
          platformNameFa: 'توییتر / ایکس',
          platformNameEn: 'Twitter (X)',
          title: text.slice(0, 100),
          caption: text,
          uploader,
          thumbnail: thumb,
          duration,
          durationFormatted: formatDuration(duration),
          streams,
          availableFormats,
        };
      }
    } catch {}
  }

  throw new Error('رسانه قابل دانلودی در این پست توییتر/ایکس یافت نشد.');
}

/**
 * Pure-HTTP Reddit extractor via official JSON endpoint
 */
export async function resolveRedditMedia(rawUrl: string): Promise<ResolvedMediaPackage> {
  const cleanUrl = validatePublicHttpUrl(identifyPlatform(rawUrl).cleanUrl);
  const jsonUrl = `${cleanUrl.replace(/\/+$/, '')}.json?raw_json=1`;
  const res = await fetch(jsonUrl, {
    headers: { 'User-Agent': BROWSER_USER_AGENT },
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) {
    throw new Error('خطا در دریافت پست ردیت.');
  }
  const data: any = await res.json();
  const post = data?.[0]?.data?.children?.[0]?.data;
  if (!post) throw new Error('پست ردیت یافت نشد.');

  const streams: DirectMediaStream[] = [];
  const videoUrl = post?.secure_media?.reddit_video?.fallback_url || post?.media?.reddit_video?.fallback_url;
  if (typeof videoUrl === 'string' && videoUrl.startsWith('http')) {
    streams.push({
      url: validatePublicHttpUrl(videoUrl),
      type: 'video',
      ext: 'mp4',
      mimeType: 'video/mp4',
      qualityId: 'best_720',
      labelFa: '🎬 دانلود ویدیو ردیت (MP4)',
    });
  } else if (typeof post?.url_overridden_by_dest === 'string' && /\.(jpg|jpeg|png|webp)(\?|$)/i.test(post.url_overridden_by_dest)) {
    streams.push({
      url: validatePublicHttpUrl(post.url_overridden_by_dest),
      type: 'photo',
      ext: 'jpg',
      mimeType: 'image/jpeg',
      qualityId: 'photo',
      labelFa: '🖼 دانلود تصویر ردیت',
    });
  }

  if (streams.length === 0) {
    throw new Error('فایل ویدیو یا تصویر مستقیم در این پست ردیت یافت نشد.');
  }

  const duration = Number(post?.secure_media?.reddit_video?.duration || 0) || 0;
  return {
    url: cleanUrl,
    platform: 'reddit',
    platformNameFa: 'ردیت',
    platformNameEn: 'Reddit',
    title: String(post.title || 'پست ردیت'),
    caption: String(post.title || ''),
    uploader: String(post.author || 'Reddit'),
    thumbnail: typeof post.thumbnail === 'string' && post.thumbnail.startsWith('http') ? post.thumbnail : '',
    duration,
    durationFormatted: formatDuration(duration),
    streams,
    availableFormats: [
      {
        id: streams[0].qualityId,
        label: streams[0].labelFa,
        labelFa: streams[0].labelFa,
        resolution: 'Original',
        ext: streams[0].ext,
        qualityRank: 1,
      },
    ],
  };
}

let cachedSoundCloudClientId: { id: string; fetchedAt: number } | null = null;

async function getSoundCloudClientId(forceRefresh = false): Promise<string | null> {
  if (!forceRefresh && cachedSoundCloudClientId && Date.now() - cachedSoundCloudClientId.fetchedAt < 6 * 3600_000) {
    return cachedSoundCloudClientId.id;
  }
  try {
    const homeRes = await fetch('https://soundcloud.com', {
      headers: { 'User-Agent': BROWSER_USER_AGENT },
      signal: AbortSignal.timeout(10_000),
    });
    if (!homeRes.ok) return null;
    const html = await homeRes.text();
    const jsUrls = Array.from(html.matchAll(/src="(https:\/\/a-v2\.sndcdn\.com\/assets\/[^"]+\.js)"/g)).map((m) => m[1]);

    for (const jsUrl of jsUrls.slice(-6).reverse()) {
      try {
        const jsRes = await fetch(validatePublicHttpUrl(jsUrl), {
          headers: { 'User-Agent': BROWSER_USER_AGENT },
          signal: AbortSignal.timeout(10_000),
        });
        if (!jsRes.ok) continue;
        const js = await jsRes.text();
        const match = js.match(/client_id\s*:\s*"([a-zA-Z0-9]{20,40})"/);
        if (match?.[1]) {
          cachedSoundCloudClientId = { id: match[1], fetchedAt: Date.now() };
          return match[1];
        }
      } catch {}
    }
  } catch {}
  return null;
}

/**
 * Pure-HTTP SoundCloud extractor:
 *   1. Follows on.soundcloud.com short redirects cleanly
 *   2. Extracts direct progressive MP3 or HLS fMP4 (M4A) stream via SoundCloud public API v2
 *   3. Falls back to oEmbed + YouTube audio resolver if SoundCloud restricts the track
 */
export async function resolveSoundCloudMedia(rawUrl: string): Promise<ResolvedMediaPackage> {
  let cleanUrl = validatePublicHttpUrl(identifyPlatform(rawUrl).cleanUrl);

  // Follow short redirect links like on.soundcloud.com/...
  if (/on\.soundcloud\.com|soundcloud\.app\.goo\.gl/i.test(cleanUrl)) {
    try {
      const redir = await fetch(cleanUrl, {
        method: 'GET',
        redirect: 'follow',
        headers: { 'User-Agent': BROWSER_USER_AGENT },
        signal: AbortSignal.timeout(10_000),
      });
      if (redir.url) {
        cleanUrl = validatePublicHttpUrl(redir.url.split('?')[0]);
      }
    } catch {}
  }

  let title = 'قطعه ساندکلود';
  let uploader = 'SoundCloud';
  let thumbnail = '';
  let duration = 0;
  const streams: DirectMediaStream[] = [];

  // Tier 1: Native SoundCloud API v2 (direct from SoundCloud CDN — works for Persian tracks & remixes too!)
  for (let attempt = 0; attempt < 2; attempt++) {
    const clientId = await getSoundCloudClientId(attempt > 0);
    if (!clientId) break;
    try {
      const apiUrl = `https://api-v2.soundcloud.com/resolve?url=${encodeURIComponent(cleanUrl)}&client_id=${encodeURIComponent(clientId)}`;
      const res = await fetch(apiUrl, {
        headers: { 'User-Agent': BROWSER_USER_AGENT },
        signal: AbortSignal.timeout(12_000),
      });
      if ((res.status === 401 || res.status === 403) && attempt === 0) {
        continue; // Refresh client_id and retry once
      }
      if (!res.ok) break;
      const track: any = await res.json();
      if (track?.title) title = String(track.title);
      if (track?.user?.username) uploader = String(track.user.username);
      if (track?.artwork_url) thumbnail = String(track.artwork_url).replace('-large', '-t500x500');
      if (typeof track?.duration === 'number') duration = Math.round(track.duration / 1000);

      const transcodings: any[] = Array.isArray(track?.media?.transcodings) ? track.media.transcodings : [];
      const isSnippedTrack = track?.policy === 'SNIP' || track?.monetization_model === 'SUB_HIGH_TIER';
      const ordered = rankSoundCloudTranscodings(transcodings, !isSnippedTrack);

      const authSuffix = track?.track_authorization
        ? `&track_authorization=${encodeURIComponent(String(track.track_authorization))}`
        : '';

      for (const tc of ordered) {
        if (!tc?.url) continue;
        try {
          const smRes = await fetch(
            `${tc.url}?client_id=${encodeURIComponent(clientId)}${authSuffix}`,
            { headers: { 'User-Agent': BROWSER_USER_AGENT }, signal: AbortSignal.timeout(10_000) }
          );
          if (!smRes.ok) continue;
          const sm: any = await smRes.json();
          if (typeof sm?.url === 'string' && sm.url.startsWith('http')) {
            const isMp4 = String(tc?.format?.mime_type || '').includes('audio/mp4');
            streams.push({
              url: validatePublicHttpUrl(sm.url),
              type: 'audio',
              ext: isMp4 ? 'm4a' : 'mp3',
              mimeType: isMp4 ? 'audio/mp4' : 'audio/mpeg',
              qualityId: 'best_audio',
              labelFa: '🎵 دانلود فایل صوتی بالاترین کیفیت ساندکلود',
              headers: { 'User-Agent': BROWSER_USER_AGENT },
              requiresProxyUpload: true,
            });
            break;
          }
        } catch {}
      }
      break;
    } catch {
      break;
    }
  }

  // Tier 2: oEmbed + YouTube audio fallback if SoundCloud direct stream wasn't available
  if (streams.length === 0) {
    try {
      const oembed = await fetch(`https://soundcloud.com/oembed?format=json&url=${encodeURIComponent(cleanUrl)}`, {
        signal: AbortSignal.timeout(10_000),
      });
      if (oembed.ok) {
        const data: any = await oembed.json();
        if (data.title) title = String(data.title);
        if (data.author_name) uploader = String(data.author_name);
        if (data.thumbnail_url) thumbnail = String(data.thumbnail_url);
      }
    } catch {}

    if (title !== 'قطعه ساندکلود') {
      const ytVideoId = await searchYouTubePureHttp(`${title} ${uploader} audio`);
      if (ytVideoId) {
        try {
          const ytPkg = await resolveYouTubeMedia(`https://www.youtube.com/watch?v=${ytVideoId}`);
          const audioStream = ytPkg.streams.find((s) => s.type === 'audio');
          if (audioStream) {
            streams.push({ ...audioStream, qualityId: 'best_audio' });
            if (!duration) duration = ytPkg.duration;
          }
        } catch {}
      }
    }
  }

  if (streams.length === 0) {
    throw new Error('فایل صوتی این قطعه ساندکلود به‌صورت مستقیم یافت نشد.');
  }

  return {
    url: cleanUrl,
    platform: 'soundcloud',
    platformNameFa: 'ساندکلود',
    platformNameEn: 'SoundCloud',
    title,
    caption: title,
    uploader,
    thumbnail,
    duration,
    durationFormatted: formatDuration(duration),
    track: title,
    artist: uploader,
    streams,
    availableFormats: [
      {
        id: 'best_audio',
        label: '🎵 Original Audio',
        labelFa: '🎵 دانلود فایل صوتی اورجینال',
        resolution: 'Audio',
        ext: streams[0].ext,
        isAudioOnly: true,
        qualityRank: 1,
      },
    ],
  };
}

/**
 * Pure-HTTP Generic / Pinterest / Facebook OpenGraph extractor
 */
export async function resolveGenericOpenGraphMedia(rawUrl: string): Promise<ResolvedMediaPackage> {
  const platform = identifyPlatform(rawUrl);
  const cleanUrl = validatePublicHttpUrl(platform.cleanUrl);

  const res = await fetch(cleanUrl, {
    headers: {
      'User-Agent': BROWSER_USER_AGENT,
      'Accept': 'text/html,application/xhtml+xml,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) {
    throw new Error(`امکان باز کردن لینک وجود نداشت (HTTP ${res.status}).`);
  }

  const finalUrl = res.url ? validatePublicHttpUrl(res.url) : cleanUrl;
  const contentType = (res.headers.get('content-type') || '').toLowerCase();

  // Direct media link (.mp4 / .mp3 / .jpg)
  if (contentType.startsWith('video/') || contentType.startsWith('audio/') || contentType.startsWith('image/')) {
    const type: 'video' | 'audio' | 'photo' = contentType.startsWith('video/')
      ? 'video'
      : contentType.startsWith('audio/')
      ? 'audio'
      : 'photo';
    const ext = type === 'video' ? 'mp4' : type === 'audio' ? 'mp3' : 'jpg';
    return {
      url: finalUrl,
      platform: platform.platform,
      platformNameFa: platform.platformNameFa,
      platformNameEn: platform.platformNameEn,
      title: 'رسانه مستقیم',
      caption: '',
      uploader: platform.platformNameFa,
      thumbnail: type === 'photo' ? finalUrl : '',
      duration: 0,
      durationFormatted: 'نامشخص',
      streams: [
        {
          url: finalUrl,
          type,
          ext,
          mimeType: contentType.split(';')[0],
          qualityId: type === 'audio' ? 'best_audio' : 'best_720',
          labelFa: type === 'video' ? '🎬 دانلود ویدیو' : type === 'audio' ? '🎧 دانلود صوت' : '🖼 دانلود تصویر',
        },
      ],
      availableFormats: [
        {
          id: type === 'audio' ? 'best_audio' : 'best_720',
          label: type === 'video' ? '🎬 Direct Video' : type === 'audio' ? '🎧 Direct Audio' : '🖼 Direct Image',
          labelFa: type === 'video' ? '🎬 دانلود مستقیم ویدیو' : type === 'audio' ? '🎧 دانلود مستقیم صوت' : '🖼 دانلود مستقیم تصویر',
          resolution: 'Original',
          ext,
          isAudioOnly: type === 'audio',
          qualityRank: 1,
        },
      ],
    };
  }

  const html = await res.text();
  const parsed = parsePreviewMirrorMetaHtml(html, new URL(finalUrl).origin);

  // Also check JSON-LD contentUrl (.mp4) commonly used by Pinterest / Facebook
  const mp4Matches = Array.from(html.matchAll(/"(?:contentUrl|playable_url_quality_hd|playable_url|browser_native_hd_url|browser_native_sd_url)"\s*:\s*"(https?:[^"\\]+\.mp4[^"]*)"/gi));
  for (const m of mp4Matches) {
    try {
      const cleaned = validatePublicHttpUrl(m[1].replace(/\\u0026/gi, '&').replace(/\\\//g, '/'));
      if (!parsed.videos.includes(cleaned)) parsed.videos.push(cleaned);
    } catch {}
  }

  const streams: DirectMediaStream[] = [];
  for (const v of parsed.videos.slice(0, 3)) {
    streams.push({
      url: v,
      type: 'video',
      ext: 'mp4',
      mimeType: 'video/mp4',
      qualityId: 'best_720',
      labelFa: `🎬 دانلود ویدیو ${platform.platformNameFa}`,
    });
  }
  if (streams.length === 0) {
    for (const img of parsed.images.slice(0, 3)) {
      streams.push({
        url: img,
        type: 'photo',
        ext: 'jpg',
        mimeType: 'image/jpeg',
        qualityId: 'photo',
        labelFa: `🖼 دانلود تصویر ${platform.platformNameFa}`,
      });
    }
  }

  if (streams.length === 0) {
    throw new Error(`فایل قابل دانلود مستقیم برای این لینک از ${platform.platformNameFa} یافت نشد.`);
  }

  return {
    url: cleanUrl,
    platform: platform.platform,
    platformNameFa: platform.platformNameFa,
    platformNameEn: platform.platformNameEn,
    title: parsed.title || platform.platformNameFa,
    caption: parsed.caption,
    uploader: parsed.uploader || platform.platformNameFa,
    thumbnail: parsed.images[0] || '',
    duration: 0,
    durationFormatted: 'نامشخص',
    streams,
    availableFormats: [
      {
        id: streams[0].qualityId,
        label: streams[0].labelFa,
        labelFa: streams[0].labelFa,
        resolution: 'Original',
        ext: streams[0].ext,
        qualityRank: 1,
      },
    ],
  };
}

/**
 * Unified pure-HTTP media resolver for all supported platforms
 */
export async function resolveServerlessMedia(rawUrl: string): Promise<ResolvedMediaPackage> {
  const safeUrl = validatePublicHttpUrl(rawUrl);
  const platform = identifyPlatform(safeUrl);

  switch (platform.platform) {
    case 'youtube':
      return resolveYouTubeMedia(safeUrl);
    case 'instagram':
      return resolveInstagramMedia(safeUrl);
    case 'tiktok':
      return resolveTikTokMedia(safeUrl);
    case 'twitter':
      return resolveTwitterMedia(safeUrl);
    case 'reddit':
      return resolveRedditMedia(safeUrl);
    case 'soundcloud':
      return resolveSoundCloudMedia(safeUrl);
    default:
      return resolveGenericOpenGraphMedia(safeUrl);
  }
}

/**
 * Rank SoundCloud API v2 transcodings from highest effective audio quality downward.
 * Excludes Go+ 30-second snipped streams when excludeSnipped=true so full-track fallback can run.
 */
export function rankSoundCloudTranscodings(transcodings: any[], excludeSnipped = true): any[] {
  const usable = (Array.isArray(transcodings) ? transcodings : []).filter((t) => {
    if (!t?.url) return false;
    if (excludeSnipped && t.snipped === true) return false;
    const mime = String(t?.format?.mime_type || '').toLowerCase();
    const protocol = String(t?.format?.protocol || '').toLowerCase();
    if (protocol !== 'progressive' && protocol !== 'hls') return false;
    return mime.includes('audio/mp4') || mime.includes('mpeg');
  });

  const score = (t: any): number => {
    const preset = String(t?.preset || '').toLowerCase();
    const quality = String(t?.quality || '').toLowerCase();
    const mime = String(t?.format?.mime_type || '').toLowerCase();
    const protocol = String(t?.format?.protocol || '').toLowerCase();

    if (quality === 'hq' || /320k|256k/.test(preset)) return 100 + (mime.includes('audio/mp4') ? 5 : 0);
    if (mime.includes('audio/mp4') && /160k/.test(preset)) return 90;
    if (mime.includes('audio/mp4') && !/96k|64k/.test(preset) && quality !== 'lq') return 85;
    if (protocol === 'progressive' && mime.includes('mpeg')) return 80;
    if (protocol === 'hls' && mime.includes('mpeg')) return 70;
    if (mime.includes('audio/mp4')) return 60;
    return 50;
  };

  return [...usable].sort((a, b) => score(b) - score(a));
}

/**
 * Pick the best matching stream from a resolved media package for a requested qualityId
 */
export function selectStreamForQuality(pkg: ResolvedMediaPackage, qualityId: string): DirectMediaStream | null {
  const wantsAudio = qualityId === 'best_audio' || qualityId === 'standard_audio' || qualityId === 'find_song';
  if (wantsAudio) {
    return pkg.streams.find((s) => s.type === 'audio') || pkg.streams.find((s) => s.type === 'video') || null;
  }

  const exact = pkg.streams.find((s) => s.qualityId === qualityId);
  if (exact) return exact;

  const videoStreams = pkg.streams.filter((s) => s.type === 'video');
  if (videoStreams.length > 0) {
    if (qualityId === 'best_360' || qualityId === 'best_240' || qualityId === 'best_480') {
      return videoStreams[videoStreams.length - 1];
    }
    return videoStreams[0];
  }

  return pkg.streams[0] || null;
}

/**
 * Return candidate playable streams ordered from highest quality downward, filtering out streams
 * whose known sizeBytes exceed maxBytes (Telegram Bot API 48MB safe cap).
 */
export function selectBestPlayableStreams(
  pkg: ResolvedMediaPackage,
  maxBytes = 48 * 1024 * 1024
): DirectMediaStream[] {
  const qualityScore = (s: DirectMediaStream): number => {
    if (s.type === 'video') {
      if (s.qualityId === 'best_1080') return 100;
      if (s.qualityId === 'best_720') return 90;
      if (s.qualityId === 'best_480') return 80;
      if (s.qualityId === 'best_360') return 70;
      return 85;
    }
    if (s.type === 'photo') return 60;
    if (s.type === 'audio') return 40;
    return 10;
  };

  const ordered = [...pkg.streams].sort((a, b) => qualityScore(b) - qualityScore(a));
  const fitting = ordered.filter((s) => !s.sizeBytes || s.sizeBytes <= maxBytes);
  return fitting.length > 0 ? fitting : ordered;
}
