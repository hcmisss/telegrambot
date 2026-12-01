/**
 * Serverless Spotify Resolver Wrapper (connects pure Web-Standard spotifyCore with Node bot config)
 */

import { loadBotConfig } from './configManager.ts';
import {
  downloadSpotifyTrackPure,
  type SpotifyTrackInfo,
  type SpotifyDownloadResult,
} from './spotifyCore.ts';

export {
  isSpotifyUrl,
  extractSpotifyTrackId,
  extractSpotifyCollectionTarget,
  parseSpotifyCollectionEmbedJson,
  extractSpotifyCollection,
  extractSpotifyInfo,
  downloadSpotifyTrackPure,
  type SpotifyTrackInfo,
  type SpotifyCollectionTrack,
  type SpotifyCollectionInfo,
  type SpotifyDownloadResult,
} from './spotifyCore.ts';

/**
 * Pure-HTTP serverless Spotify audio download (respects Admin Panel Spotify settings)
 */
export async function downloadSpotifyTrack(
  spotifyInfo: SpotifyTrackInfo,
  options?: { maxFileSizeMb?: number; timeoutSec?: number; ignoreConfig?: boolean }
): Promise<SpotifyDownloadResult> {
  let maxFileSizeMb = options?.maxFileSizeMb ?? 49;
  let timeoutSec = options?.timeoutSec ?? 60;

  if (!options?.ignoreConfig) {
    try {
      const cfg = loadBotConfig().spotify;
      if (!cfg.enabled) {
        throw new Error('سرویس Spotify موقتاً توسط مدیر ربات غیرفعال شده است.');
      }
      maxFileSizeMb = Math.min(49, Math.max(5, cfg.maxFileSizeMb || 49));
      timeoutSec = Math.max(10, cfg.timeoutSec || 60);
    } catch (err: any) {
      if (String(err?.message || '').includes('غیرفعال')) throw err;
    }
  }

  return downloadSpotifyTrackPure(spotifyInfo, { maxFileSizeMb, timeoutSec });
}
