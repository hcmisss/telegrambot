/**
 * 100% Pure Web-Standard Spotify Core (Zero Node built-ins, Zero Disk, Zero yt-dlp/ffmpeg)
 * Runs identically in Cloudflare Workers, Edge runtimes, and Node.js 22+.
 */

import { formatFileSize } from './mediaParser.ts';
import {
  validatePublicHttpUrl,
  searchYouTubePureHttp,
  resolveYouTubeMedia,
  fetchMediaBytes,
  BROWSER_USER_AGENT,
} from './serverlessMedia.ts';

export interface SpotifyTrackInfo {
  url: string;
  id?: string;
  title: string;
  artist: string;
  album: string;
  year?: string;
  thumbnail: string;
  previewUrl?: string;
}

export interface SpotifyCollectionTrack {
  index: number;
  id?: string;
  title: string;
  artist: string;
  durationMs?: number;
  url: string;
}

export interface SpotifyCollectionInfo {
  type: 'album' | 'playlist';
  id: string;
  url: string;
  title: string;
  creator: string;
  thumbnail: string;
  totalTracks: number;
  tracks: SpotifyCollectionTrack[];
}

export interface SpotifyDownloadResult {
  id: string;
  filePath?: string;
  bytes?: Uint8Array;
  directUrl?: string;
  mimeType: string;
  ext: string;
  fileName: string;
  fileSizeBytes: number;
  fileSizeFormatted: string;
  title: string;
  artist: string;
  album: string;
  thumbnail: string;
  isAudioPreviewOnly?: boolean;
}

export function isSpotifyUrl(url: string): boolean {
  return /open\.spotify\.com\/(?:intl-[^/]+\/)?(?:track|album|playlist)\/|spotify\.link\/|spoti\.fi\//i.test(url.trim());
}

export function extractSpotifyTrackId(url: string): string | null {
  const match = url.match(/(?:track)[/:]([a-zA-Z0-9]{15,30})/i);
  return match ? match[1] : null;
}

export function extractSpotifyCollectionTarget(url: string): { type: 'album' | 'playlist'; id: string } | null {
  const typeMatch = url.match(/(album|playlist)[/:]([a-zA-Z0-9]{15,30})/i);
  if (!typeMatch) return null;
  const kind = typeMatch[1].toLowerCase() === 'playlist' ? 'playlist' : 'album';
  return { type: kind, id: typeMatch[2] };
}

export function parseSpotifyCollectionEmbedJson(
  nextDataJson: any,
  type: 'album' | 'playlist',
  id: string,
  cleanUrl: string
): SpotifyCollectionInfo | null {
  const entity = nextDataJson?.props?.pageProps?.state?.data?.entity;
  if (!entity || !Array.isArray(entity.trackList)) {
    return null;
  }

  const tracks: SpotifyCollectionTrack[] = entity.trackList
    .slice(0, 25)
    .map((item: any, index: number) => {
      const uri: string = String(item?.uri || '');
      const trackIdMatch = uri.match(/spotify:track:([a-zA-Z0-9]+)/);
      const trackId = trackIdMatch ? trackIdMatch[1] : undefined;
      return {
        index: index + 1,
        id: trackId,
        title: String(item?.title || `Track ${index + 1}`),
        artist: String(item?.subtitle || entity?.subtitle || 'Unknown Artist'),
        durationMs: typeof item?.duration === 'number' ? item.duration : undefined,
        url: trackId ? `https://open.spotify.com/track/${trackId}` : cleanUrl,
      };
    })
    .filter((t: SpotifyCollectionTrack) => Boolean(t.title));

  return {
    type,
    id,
    url: cleanUrl,
    title: String(entity.name || entity.title || (type === 'album' ? 'آلبوم اسپاتیفای' : 'پلی‌لیست اسپاتیفای')),
    creator: String(entity.subtitle || 'Spotify'),
    thumbnail: String(entity.coverArt?.sources?.[0]?.url || entity.images?.[0]?.url || ''),
    totalTracks: entity.trackList.length,
    tracks,
  };
}

async function resolveRedirectUrl(url: string): Promise<string> {
  const safeUrl = validatePublicHttpUrl(url);
  if (safeUrl.includes('spotify.link') || safeUrl.includes('spoti.fi')) {
    try {
      const resp = await fetch(safeUrl, {
        method: 'HEAD',
        redirect: 'follow',
        headers: { 'User-Agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(12_000),
      });
      if (resp.url) {
        return validatePublicHttpUrl(resp.url);
      }
    } catch {}
  }
  return safeUrl;
}

export async function extractSpotifyCollection(rawUrl: string): Promise<SpotifyCollectionInfo | null> {
  const resolvedUrl = await resolveRedirectUrl(rawUrl.trim());
  const cleanUrl = resolvedUrl.split('?')[0];
  const target = extractSpotifyCollectionTarget(cleanUrl);
  if (!target) return null;

  try {
    const embedUrl = `https://open.spotify.com/embed/${target.type}/${target.id}`;
    const res = await fetch(embedUrl, {
      headers: {
        'User-Agent': BROWSER_USER_AGENT,
        'Accept-Language': 'en-US,en;q=0.9',
      },
      signal: AbortSignal.timeout(15_000),
    });

    if (!res.ok) return null;
    const html = await res.text();
    const scriptMatch = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i);
    if (!scriptMatch || !scriptMatch[1]) return null;

    const json = JSON.parse(scriptMatch[1]);
    return parseSpotifyCollectionEmbedJson(json, target.type, target.id, cleanUrl);
  } catch {
    return null;
  }
}

export async function extractSpotifyInfo(rawUrl: string): Promise<SpotifyTrackInfo> {
  const resolvedUrl = await resolveRedirectUrl(rawUrl.trim());
  const cleanUrl = resolvedUrl.split('?')[0];
  const trackId = extractSpotifyTrackId(cleanUrl);

  let title = 'قطعه اسپاتیفای';
  let artist = '';
  let album = 'Single';
  let year = '';
  let thumbnail = '';
  let previewUrl = '';

  if (trackId) {
    try {
      const embedUrl = `https://open.spotify.com/embed/track/${trackId}`;
      const res = await fetch(embedUrl, {
        headers: {
          'User-Agent': BROWSER_USER_AGENT,
          'Accept-Language': 'en-US,en;q=0.9',
        },
        signal: AbortSignal.timeout(15_000),
      });

      if (res.ok) {
        const html = await res.text();
        const scriptMatch = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i);
        if (scriptMatch && scriptMatch[1]) {
          const json = JSON.parse(scriptMatch[1]);
          const entity = json?.props?.pageProps?.state?.data?.entity;
          if (entity) {
            if (entity.name) title = entity.name;
            if (Array.isArray(entity.artists) && entity.artists.length > 0) {
              artist = entity.artists.map((a: any) => a.name).filter(Boolean).join(', ');
            }
            if (entity.album?.name) album = entity.album.name;
            if (entity.album?.images?.[0]?.url) thumbnail = entity.album.images[0].url;
            if (entity.audioPreview?.url) previewUrl = entity.audioPreview.url;
            if (typeof entity.releaseDate === 'string') {
              year = entity.releaseDate.slice(0, 4);
            } else if (entity.releaseDate?.isoString) {
              year = String(entity.releaseDate.isoString).slice(0, 4);
            }
          }
        }
      }
    } catch {}
  }

  if (!artist || !thumbnail || title === 'قطعه اسپاتیفای') {
    try {
      const oembedUrl = `https://open.spotify.com/oembed?url=${encodeURIComponent(cleanUrl)}`;
      const oembedRes = await fetch(oembedUrl, { signal: AbortSignal.timeout(12_000) });
      if (oembedRes.ok) {
        const oembedData = (await oembedRes.json()) as { title?: string; thumbnail_url?: string };
        if (oembedData.title && title === 'قطعه اسپاتیفای') {
          title = oembedData.title;
        }
        if (!thumbnail && oembedData.thumbnail_url) {
          thumbnail = oembedData.thumbnail_url;
        }
      }
    } catch {}
  }

  if (!artist) {
    try {
      const pageRes = await fetch(cleanUrl, {
        headers: {
          'User-Agent': BROWSER_USER_AGENT,
          'Accept-Language': 'en-US,en;q=0.9',
        },
        signal: AbortSignal.timeout(15_000),
      });
      if (pageRes.ok) {
        const html = await pageRes.text();
        const descMatch = html.match(/<meta property="og:description" content="([^"]+)"/i);
        if (descMatch) {
          const parts = descMatch[1].split('·').map((p) => p.trim());
          if (parts.length >= 2) {
            artist = parts[0];
            if (title === 'قطعه اسپاتیفای') title = parts[1] || title;
            year = parts[3] || parts[2] || year;
          }
        }
        const imgMatch = html.match(/<meta property="og:image" content="([^"]+)"/i);
        if (imgMatch && imgMatch[1] && !thumbnail) {
          thumbnail = imgMatch[1];
        }
      }
    } catch {}
  }

  if (!artist || artist === 'Spotify') {
    artist = 'Unknown Artist';
  }

  return {
    url: cleanUrl,
    id: trackId || undefined,
    title,
    artist,
    album: album || 'Single',
    year,
    thumbnail,
    previewUrl: previewUrl || undefined,
  };
}

export async function downloadSpotifyTrackPure(
  spotifyInfo: SpotifyTrackInfo,
  options?: { maxFileSizeMb?: number; timeoutSec?: number }
): Promise<SpotifyDownloadResult> {
  const maxMb = Math.min(49, Math.max(5, options?.maxFileSizeMb ?? 49));
  const timeoutMs = Math.max(10, options?.timeoutSec ?? 60) * 1000;
  const maxBytes = maxMb * 1024 * 1024;
  const fileId = crypto.randomUUID();
  const cleanTitle = spotifyInfo.title.replace(/[^\w\s\u0600-\u06FF-]/g, ' ').replace(/\s+/g, ' ').trim();
  const cleanArtist = spotifyInfo.artist.split(',')[0].replace(/[^\w\s\u0600-\u06FF-]/g, ' ').replace(/\s+/g, ' ').trim();

  const searchQuery =
    cleanArtist && cleanArtist !== 'Unknown Artist'
      ? `${cleanArtist} - ${cleanTitle} official audio`
      : `${cleanTitle} audio`;

  try {
    const ytId = await searchYouTubePureHttp(searchQuery);
    if (ytId) {
      const ytPkg = await resolveYouTubeMedia(`https://www.youtube.com/watch?v=${ytId}`);
      const audioStream = ytPkg.streams.find((s) => s.type === 'audio');
      if (audioStream) {
        const fetched = await fetchMediaBytes(audioStream.url, {
          maxBytes,
          timeoutMs,
          headers: audioStream.headers,
        });
        if (fetched.bytes.byteLength > 20_000) {
          const safeName =
            `${cleanArtist && cleanArtist !== 'Unknown Artist' ? cleanArtist + ' - ' : ''}${cleanTitle || 'track'}`
              .replace(/[^a-zA-Z0-9\u0600-\u06FF _-]/g, '')
              .trim()
              .slice(0, 60) || fileId;
          return {
            id: fileId,
            bytes: fetched.bytes,
            directUrl: audioStream.url,
            mimeType: audioStream.mimeType,
            ext: audioStream.ext,
            fileName: `${safeName}.${audioStream.ext}`,
            fileSizeBytes: fetched.bytes.byteLength,
            fileSizeFormatted: formatFileSize(fetched.bytes.byteLength),
            title: spotifyInfo.title,
            artist: spotifyInfo.artist,
            album: spotifyInfo.album,
            thumbnail: spotifyInfo.thumbnail,
            isAudioPreviewOnly: false,
          };
        }
      }
    }
  } catch {}

  if (spotifyInfo.previewUrl) {
    const safePreview = validatePublicHttpUrl(spotifyInfo.previewUrl);
    const fetched = await fetchMediaBytes(safePreview, { maxBytes, timeoutMs: Math.min(timeoutMs, 25_000) });
    return {
      id: fileId,
      bytes: fetched.bytes,
      directUrl: safePreview,
      mimeType: 'audio/mpeg',
      ext: 'mp3',
      fileName: `${fileId}.mp3`,
      fileSizeBytes: fetched.bytes.byteLength,
      fileSizeFormatted: formatFileSize(fetched.bytes.byteLength),
      title: spotifyInfo.title,
      artist: spotifyInfo.artist,
      album: spotifyInfo.album,
      thumbnail: spotifyInfo.thumbnail,
      isAudioPreviewOnly: true,
    };
  }

  throw new Error('فایل صوتی این قطعه از منابع عمومی در دسترس نیست. لطفاً عنوان آهنگ یا لینک یوتیوب آن را ارسال فرمایید.');
}
