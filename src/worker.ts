/**
 * Telegram-boy — 100% Serverless Cloudflare Workers Entrypoint
 * Zero VPS, Zero AWS EC2, Zero yt-dlp, Zero ffmpeg, Zero Disk!
 * Uses only Web-Standard APIs (fetch, FormData, Blob, Web Crypto, URL, Uint8Array).
 *
 * Free Always-On Hosting:
 *   Cloudflare Workers Free Tier (100,000 requests/day, never sleeps, 24/7).
 */

import {
  extractUrl,
  identifyPlatform,
  normalizeChannelIdentifier,
  isTelegramChatMemberStatusJoined,
  isChannelAdminConfigError,
} from './services/mediaParser.ts';
import {
  resolveServerlessMedia,
  resolveYouTubeMedia,
  resolveInstagramMedia,
  selectStreamForQuality,
  selectBestPlayableStreams,
  fetchMediaBytes,
  type DirectMediaStream,
} from './services/serverlessMedia.ts';
import {
  isSpotifyUrl,
  extractSpotifyCollectionTarget,
  extractSpotifyCollection,
  extractSpotifyInfo,
  downloadSpotifyTrackPure,
  type SpotifyCollectionTrack,
} from './services/spotifyCore.ts';
import {
  isPythonBackendConfigured,
  downloadViaPythonBackend,
  checkPythonBackendHealth,
  parsePythonBackendPairingInput,
  resolvePythonBackendConfig,
  type PythonBackendConfig,
} from './services/pythonBackendBridge.ts';

export interface KVNamespaceLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

export interface WorkerEnv {
  TELEGRAM_BOT_TOKEN: string;
  SUPER_ADMIN_ID?: string;
  ADMIN_IDS?: string;
  WEBHOOK_SECRET?: string;
  MAIN_CHANNEL_URL?: string;
  SUPPORT_USERNAME?: string;
  PYTHON_BACKEND_URL?: string;
  PYTHON_BACKEND_SECRET?: string;
  BOT_KV?: KVNamespaceLike;
}

interface WorkerChannel {
  id: string;
  title: string;
  username: string;
  url: string;
}

interface WorkerBotConfig {
  botEnabled: boolean;
  maintenanceMode: boolean;
  downloadsEnabled: boolean;
  forceJoinEnabled: boolean;
  channels: WorkerChannel[];
  adminIds: number[];
  mainChannelUrl: string;
  supportUsername: string;
  pythonBackendUrl?: string;
  pythonBackendSecret?: string;
}

interface WorkerStats {
  totalRequests: number;
  totalDownloads: number;
  userIds: number[];
}

interface PendingAction {
  url: string;
  platform: string;
  title: string;
  uploader: string;
  createdAt: number;
  tracks?: SpotifyCollectionTrack[];
}

interface AdminWizardStep {
  action: 'add_channel' | 'add_admin' | 'broadcast' | 'set_ubuntu';
  createdAt: number;
}

const MAX_UPLOAD_BYTES = 48 * 1024 * 1024; // Telegram Bot API 50MB limit with margin

// In-memory fallback store when Cloudflare KV is not bound
const memoryStore = new Map<string, string>();

async function kvGetJson<T>(env: WorkerEnv, key: string): Promise<T | null> {
  try {
    const raw = env.BOT_KV ? await env.BOT_KV.get(key) : memoryStore.get(key) ?? null;
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

async function kvPutJson(env: WorkerEnv, key: string, value: unknown, ttlSec?: number): Promise<void> {
  const raw = JSON.stringify(value);
  if (env.BOT_KV) {
    await env.BOT_KV.put(key, raw, ttlSec ? { expirationTtl: ttlSec } : undefined);
  } else {
    memoryStore.set(key, raw);
  }
}

async function kvDelete(env: WorkerEnv, key: string): Promise<void> {
  if (env.BOT_KV) {
    await env.BOT_KV.delete(key);
  } else {
    memoryStore.delete(key);
  }
}

export function escapeHtml(str: unknown): string {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Constant-time string comparison using Web-Standard UTF-8 byte XOR
 */
export function timingSafeEqualStr(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  const maxLen = Math.max(ab.length, bb.length);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

async function sha256Hex(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const hashBuf = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hashBuf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function deriveWebhookSecret(env: WorkerEnv): Promise<string> {
  const explicit = (env.WEBHOOK_SECRET || '').trim();
  if (explicit) {
    return (await sha256Hex(`${explicit}:tg-wh`)).slice(0, 32);
  }
  const token = (env.TELEGRAM_BOT_TOKEN || '').trim();
  if (!token) return '';
  return (await sha256Hex(`${token}:cf-wh-secret`)).slice(0, 32);
}

function parseSuperAdminId(env: WorkerEnv): number {
  const n = Number((env.SUPER_ADMIN_ID || '').trim());
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

function parseEnvAdminIds(env: WorkerEnv): number[] {
  const ids = new Set<number>();
  const owner = parseSuperAdminId(env);
  if (owner > 0) ids.add(owner);
  for (const part of (env.ADMIN_IDS || '').split(',')) {
    const n = Number(part.trim());
    if (Number.isSafeInteger(n) && n > 0) ids.add(n);
  }
  return Array.from(ids);
}

async function loadConfig(env: WorkerEnv): Promise<WorkerBotConfig> {
  const saved = await kvGetJson<Partial<WorkerBotConfig>>(env, 'bot:config');
  const envAdmins = parseEnvAdminIds(env);
  const mergedAdmins = Array.from(
    new Set([
      ...envAdmins,
      ...(Array.isArray(saved?.adminIds) ? saved.adminIds.filter((n) => Number.isSafeInteger(n) && n > 0) : []),
    ])
  );

  return {
    botEnabled: saved?.botEnabled ?? true,
    maintenanceMode: saved?.maintenanceMode ?? false,
    downloadsEnabled: saved?.downloadsEnabled ?? true,
    forceJoinEnabled: saved?.forceJoinEnabled ?? false,
    channels: Array.isArray(saved?.channels) ? saved.channels : [],
    adminIds: mergedAdmins,
    mainChannelUrl: saved?.mainChannelUrl ?? (env.MAIN_CHANNEL_URL || '').trim(),
    supportUsername: saved?.supportUsername ?? (env.SUPPORT_USERNAME || 'admin').replace(/^@/, '').trim(),
    pythonBackendUrl: saved?.pythonBackendUrl ?? '',
    pythonBackendSecret: saved?.pythonBackendSecret ?? '',
  };
}

async function saveConfig(env: WorkerEnv, cfg: WorkerBotConfig): Promise<void> {
  await kvPutJson(env, 'bot:config', cfg);
}

async function loadStats(env: WorkerEnv): Promise<WorkerStats> {
  const saved = await kvGetJson<WorkerStats>(env, 'bot:stats');
  return {
    totalRequests: saved?.totalRequests ?? 0,
    totalDownloads: saved?.totalDownloads ?? 0,
    userIds: Array.isArray(saved?.userIds) ? saved.userIds : [],
  };
}

async function trackUserActivity(env: WorkerEnv, userId: number, incrementDownload = false): Promise<void> {
  try {
    const stats = await loadStats(env);
    stats.totalRequests += 1;
    if (incrementDownload) stats.totalDownloads += 1;
    if (userId > 0 && !stats.userIds.includes(userId) && stats.userIds.length < 5000) {
      stats.userIds.push(userId);
    }
    await kvPutJson(env, 'bot:stats', stats);
  } catch {}
}

function isOwner(env: WorkerEnv, userId: number): boolean {
  const owner = parseSuperAdminId(env);
  return owner > 0 && userId === owner;
}

function isAdmin(env: WorkerEnv, cfg: WorkerBotConfig, userId: number): boolean {
  if (!Number.isSafeInteger(userId) || userId <= 0) return false;
  return isOwner(env, userId) || cfg.adminIds.includes(userId);
}

/**
 * Minimal Web-Standard Telegram Bot API Client (zero Node dependencies)
 */
class WorkerTelegramApi {
  private baseUrl: string;

  constructor(token: string) {
    this.baseUrl = `https://api.telegram.org/bot${token}`;
  }

  async call(method: string, payload?: Record<string, unknown>, timeoutMs = 20_000): Promise<any> {
    const res = await fetch(`${this.baseUrl}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload ? JSON.stringify(payload) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data: any = await res.json();
    if (!data.ok) {
      throw new Error(data.description || `Telegram API error (${method})`);
    }
    return data.result;
  }

  async sendMessage(chatId: number | string, text: string, extra?: Record<string, unknown>) {
    return this.call('sendMessage', {
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      ...(extra || {}),
    });
  }

  async editMessageText(chatId: number | string, messageId: number, text: string, extra?: Record<string, unknown>) {
    try {
      return await this.call('editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        ...(extra || {}),
      });
    } catch {
      return null;
    }
  }

  async deleteMessage(chatId: number | string, messageId: number) {
    try {
      await this.call('deleteMessage', { chat_id: chatId, message_id: messageId });
    } catch {}
  }

  async answerCallbackQuery(callbackQueryId: string, text?: string, showAlert = false) {
    try {
      await this.call('answerCallbackQuery', {
        callback_query_id: callbackQueryId,
        text,
        show_alert: showAlert,
      });
    } catch {}
  }

  async sendChatAction(chatId: number | string, action: string) {
    try {
      await this.call('sendChatAction', { chat_id: chatId, action }, 5_000);
    } catch {}
  }

  async getChatMember(chatId: string | number, userId: number) {
    return this.call('getChatMember', { chat_id: chatId, user_id: userId }, 10_000);
  }

  async getChat(chatId: string | number) {
    return this.call('getChat', { chat_id: chatId }, 10_000);
  }

  async getMe() {
    return this.call('getMe', undefined, 10_000);
  }

  async sendVideoBytes(
    chatId: number | string,
    bytes: Uint8Array,
    fileName: string,
    caption: string,
    replyMarkup?: Record<string, unknown>
  ) {
    const form = new FormData();
    form.append('chat_id', String(chatId));
    form.append('caption', caption.slice(0, 1020));
    form.append('parse_mode', 'HTML');
    form.append('supports_streaming', 'true');
    if (replyMarkup) form.append('reply_markup', JSON.stringify(replyMarkup));
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    form.append('video', new Blob([copy], { type: 'video/mp4' }), fileName);

    const res = await fetch(`${this.baseUrl}/sendVideo`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(55_000),
    });
    const data: any = await res.json();
    if (!data.ok) throw new Error(data.description || 'sendVideo upload failed');
    return data.result;
  }

  async sendVideoUrl(
    chatId: number | string,
    videoUrl: string,
    caption: string,
    replyMarkup?: Record<string, unknown>
  ) {
    return this.call(
      'sendVideo',
      {
        chat_id: chatId,
        video: videoUrl,
        caption: caption.slice(0, 1020),
        parse_mode: 'HTML',
        supports_streaming: true,
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      },
      30_000
    );
  }

  async sendPhotoBytes(chatId: number | string, bytes: Uint8Array, fileName: string, caption: string) {
    const form = new FormData();
    form.append('chat_id', String(chatId));
    form.append('caption', caption.slice(0, 1020));
    form.append('parse_mode', 'HTML');
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    form.append('photo', new Blob([copy], { type: 'image/jpeg' }), fileName);

    const res = await fetch(`${this.baseUrl}/sendPhoto`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(35_000),
    });
    const data: any = await res.json();
    if (!data.ok) throw new Error(data.description || 'sendPhoto upload failed');
    return data.result;
  }

  async sendPhotoUrl(chatId: number | string, photoUrl: string, caption: string) {
    return this.call(
      'sendPhoto',
      {
        chat_id: chatId,
        photo: photoUrl,
        caption: caption.slice(0, 1020),
        parse_mode: 'HTML',
      },
      20_000
    );
  }

  async sendAudioBytes(
    chatId: number | string,
    bytes: Uint8Array,
    fileName: string,
    mimeType: string,
    caption: string,
    meta?: { title?: string; performer?: string }
  ) {
    const form = new FormData();
    form.append('chat_id', String(chatId));
    form.append('caption', caption.slice(0, 1020));
    form.append('parse_mode', 'HTML');
    if (meta?.title) form.append('title', meta.title.slice(0, 120));
    if (meta?.performer) form.append('performer', meta.performer.slice(0, 120));
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    form.append('audio', new Blob([copy], { type: mimeType || 'audio/mp4' }), fileName);

    const res = await fetch(`${this.baseUrl}/sendAudio`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(55_000),
    });
    const data: any = await res.json();
    if (!data.ok) throw new Error(data.description || 'sendAudio upload failed');
    return data.result;
  }

  async sendMediaGroupUrls(
    chatId: number | string,
    items: Array<{ type: 'video' | 'photo'; media: string }>,
    caption: string
  ) {
    const media = items.slice(0, 10).map((item, idx) => ({
      type: item.type,
      media: item.media,
      ...(idx === 0 && caption ? { caption: caption.slice(0, 1020), parse_mode: 'HTML' } : {}),
    }));
    return this.call('sendMediaGroup', { chat_id: chatId, media }, 35_000);
  }
}

async function checkUserForceJoin(
  api: WorkerTelegramApi,
  cfg: WorkerBotConfig,
  userId: number
): Promise<WorkerChannel[]> {
  if (!cfg.forceJoinEnabled || cfg.channels.length === 0) return [];
  const missing: WorkerChannel[] = [];

  for (const ch of cfg.channels) {
    try {
      const member = await api.getChatMember(ch.id, userId);
      if (!isTelegramChatMemberStatusJoined(member)) {
        missing.push(ch);
      }
    } catch (err: any) {
      const msg = String(err?.message || '');
      if (isChannelAdminConfigError(msg)) {
        // Do not permanently lock out users if a channel lost bot admin rights
        continue;
      }
      missing.push(ch);
    }
  }
  return missing;
}

async function sendForceJoinPrompt(api: WorkerTelegramApi, chatId: number, missing: WorkerChannel[]) {
  const rows = missing.map((ch) => [
    {
      text: `📢 عضویت در ${ch.title || ch.id}`,
      url: ch.url || (ch.username ? `https://t.me/${ch.username.replace(/^@/, '')}` : 'https://t.me/'),
    },
  ]);
  rows.push([{ text: '✅ عضو شدم — بررسی مجدد', callback_data: 'verify_sub' } as any]);

  await api.sendMessage(
    chatId,
    `🔒 <b>عضویت اجباری</b>\n\nبرای استفاده از ربات ابتدا در کانال(های) زیر عضو شوید و سپس دکمه <b>«عضو شدم — بررسی مجدد»</b> را بزنید:`,
    { reply_markup: { inline_keyboard: rows } }
  );
}

function resolveWorkerPythonConfig(env: WorkerEnv, cfg: WorkerBotConfig): Partial<PythonBackendConfig> {
  return {
    backendUrl: cfg.pythonBackendUrl || env.PYTHON_BACKEND_URL || '',
    backendSecret: cfg.pythonBackendSecret || env.PYTHON_BACKEND_SECRET || '',
  };
}

function buildAdminKeyboard(env: WorkerEnv, cfg: WorkerBotConfig, userId: number) {
  const ubuntuConnected = isPythonBackendConfigured(resolveWorkerPythonConfig(env, cfg));
  const rows: any[][] = [
    [
      {
        text: ubuntuConnected ? '🐧 سرور اوبونتو: متصل 🟢' : '🐧 اتصال سرور اوبونتو (Ubuntu)',
        callback_data: 'wa:ubuntu',
      },
    ],
    [
      { text: cfg.botEnabled ? '🟢 ربات: روشن' : '🔴 ربات: خاموش', callback_data: 'wa:toggle:bot' },
      { text: cfg.maintenanceMode ? '🛠 نگهداری: فعال' : '✅ نگهداری: خاموش', callback_data: 'wa:toggle:maint' },
    ],
    [
      { text: cfg.downloadsEnabled ? '📥 دانلودها: فعال' : '🚫 دانلودها: متوقف', callback_data: 'wa:toggle:dl' },
      { text: cfg.forceJoinEnabled ? '🔒 عضویت اجباری: فعال' : '🔓 عضویت اجباری: خاموش', callback_data: 'wa:toggle:fj' },
    ],
    [
      { text: `📢 کانال‌ها (${cfg.channels.length})`, callback_data: 'wa:channels' },
      { text: '📣 ارسال همگانی', callback_data: 'wa:broadcast' },
    ],
    [{ text: '📊 آمار و وضعیت ربات', callback_data: 'wa:stats' }],
  ];

  if (isOwner(env, userId)) {
    rows.push([{ text: `👑 مدیران (${cfg.adminIds.length})`, callback_data: 'wa:admins' }]);
  }

  return { inline_keyboard: rows };
}

async function sendAdminHome(
  api: WorkerTelegramApi,
  env: WorkerEnv,
  chatId: number,
  userId: number,
  editMessageId?: number
) {
  const cfg = await loadConfig(env);
  const stats = await loadStats(env);
  const text =
    `👑 <b>پنل مدیریت ربات (بدون سرور — ۲۴ ساعته)</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `⚡ وضعیت اجرا: <b>Cloudflare Workers (رایگان و دائمی)</b>\n` +
    `👥 کاربران ثبت‌شده: <b>${stats.userIds.length}</b>\n` +
    `📥 کل دانلودها: <b>${stats.totalDownloads}</b>\n` +
    `📢 کانال‌های اجباری: <b>${cfg.channels.length}</b>\n\n` +
    `گزینه مورد نظر را انتخاب کنید:`;

  const markup = buildAdminKeyboard(env, cfg, userId);
  if (editMessageId) {
    await api.editMessageText(chatId, editMessageId, text, { reply_markup: markup });
  } else {
    await api.sendMessage(chatId, text, { reply_markup: markup });
  }
}

async function deliverStreamToTelegram(
  api: WorkerTelegramApi,
  chatId: number,
  stream: DirectMediaStream,
  caption: string,
  meta: { title: string; uploader: string },
  replyMarkup?: Record<string, unknown>
): Promise<void> {
  const safeBase =
    (meta.title || 'media')
      .replace(/[^a-zA-Z0-9\u0600-\u06FF _-]/g, '')
      .trim()
      .slice(0, 48) || 'media';

  if (stream.type === 'photo') {
    if (!stream.requiresProxyUpload) {
      try {
        await api.sendPhotoUrl(chatId, stream.url, caption);
        return;
      } catch {}
    }
    const fetched = await fetchMediaBytes(stream.url, {
      maxBytes: MAX_UPLOAD_BYTES,
      timeoutMs: 30_000,
      headers: stream.headers,
    });
    await api.sendPhotoBytes(chatId, fetched.bytes, `${safeBase}.jpg`, caption);
    return;
  }

  if (stream.type === 'audio') {
    const fetched = await fetchMediaBytes(stream.url, {
      maxBytes: MAX_UPLOAD_BYTES,
      timeoutMs: 45_000,
      headers: stream.headers,
    });
    await api.sendAudioBytes(
      chatId,
      fetched.bytes,
      `${safeBase}.${stream.ext}`,
      stream.mimeType,
      caption,
      { title: meta.title, performer: meta.uploader }
    );
    return;
  }

  // Video delivery: try Telegram direct URL fetch first for CDN streams (Instagram/TikTok/Twitter)
  // to stay fast & light on Workers memory; fall back to streaming bytes -> Blob upload automatically.
  if (!stream.requiresProxyUpload) {
    try {
      await api.sendVideoUrl(chatId, stream.url, caption, replyMarkup);
      return;
    } catch {}
  }

  const fetched = await fetchMediaBytes(stream.url, {
    maxBytes: MAX_UPLOAD_BYTES,
    timeoutMs: 45_000,
    headers: stream.headers,
  });
  await api.sendVideoBytes(chatId, fetched.bytes, `${safeBase}.${stream.ext}`, caption, replyMarkup);
}

async function processMediaUrl(
  api: WorkerTelegramApi,
  env: WorkerEnv,
  chatId: number,
  userId: number,
  rawUrl: string
): Promise<void> {
  const platform = identifyPlatform(rawUrl);

  // 1. Spotify Track / Album / Playlist
  if (isSpotifyUrl(rawUrl)) {
    const statusMsg = await api.sendMessage(chatId, '🎵 <b>در حال استخراج اطلاعات از اسپاتیفای...</b>');
    try {
      const collectionTarget = extractSpotifyCollectionTarget(rawUrl);
      if (collectionTarget) {
        const col = await extractSpotifyCollection(rawUrl);
        if (!col || col.tracks.length === 0) {
          throw new Error('لیست قطعات این آلبوم یا پلی‌لیست قابل استخراج نبود.');
        }
        const reqId = crypto.randomUUID().slice(0, 10);
        await kvPutJson(
          env,
          `pending:${reqId}`,
          {
            url: col.url,
            platform: 'spotify',
            title: col.title,
            uploader: col.creator,
            createdAt: Date.now(),
            tracks: col.tracks,
          } satisfies PendingAction,
          3600
        );

        const rows = col.tracks.slice(0, 15).map((t) => [
          {
            text: `🎵 ${t.index}. ${t.title.slice(0, 32)} — ${t.artist.slice(0, 18)}`,
            callback_data: `wsp:${reqId}:${t.index - 1}`,
          },
        ]);

        await api.editMessageText(
          chatId,
          statusMsg.message_id,
          `🎧 <b>${escapeHtml(col.title)}</b>\n👤 ${escapeHtml(col.creator)}\n📀 تعداد قطعات: <b>${col.totalTracks}</b>\n\nقطعه مورد نظر را برای دانلود انتخاب کنید:`,
          { reply_markup: { inline_keyboard: rows } }
        );
        return;
      }

      const info = await extractSpotifyInfo(rawUrl);
      await api.editMessageText(
        chatId,
        statusMsg.message_id,
        `🎵 <b>${escapeHtml(info.title)}</b>\n👤 ${escapeHtml(info.artist)}\n⏳ در حال آماده‌سازی و ارسال فایل صوتی...`
      );
      await api.sendChatAction(chatId, 'upload_audio');
      const dl = await downloadSpotifyTrackPure(info);
      const caption =
        `🎵 <b>${escapeHtml(dl.title)}</b>\n` +
        `👤 خواننده: <b>${escapeHtml(dl.artist)}</b>\n` +
        `💿 آلبوم: ${escapeHtml(dl.album)}` +
        (dl.isAudioPreviewOnly ? '\n⚠️ <i>نسخه پیش‌نمایش ۳۰ ثانیه‌ای رسمی اسپاتیفای</i>' : '');

      if (dl.bytes) {
        await api.sendAudioBytes(chatId, dl.bytes, dl.fileName, dl.mimeType, caption, {
          title: dl.title,
          performer: dl.artist,
        });
      }
      await api.deleteMessage(chatId, statusMsg.message_id);
      await trackUserActivity(env, userId, true);
    } catch (err: any) {
      await api.editMessageText(
        chatId,
        statusMsg.message_id,
        `❌ <b>خطا در دانلود از اسپاتیفای:</b>\n${escapeHtml(err?.message || 'خطای نامشخص')}`
      );
    }
    return;
  }

  const savedCfg = await loadConfig(env);
  const pyCfg = resolveWorkerPythonConfig(env, savedCfg);
  const hasPyBackend = isPythonBackendConfigured(pyCfg);

  // 2. YouTube — Immediate highest-quality MP4 delivery (Ubuntu yt-dlp/ffmpeg first when connected, else pure-HTTP)
  if (platform.platform === 'youtube') {
    const statusMsg = await api.sendMessage(
      chatId,
      '🎬 <b>در حال دریافت ویدیو با بالاترین کیفیت از یوتیوب...</b>\n⏳ لطفاً چند لحظه صبر کنید...'
    );
    try {
      if (hasPyBackend) {
        try {
          const pyRes = await downloadViaPythonBackend(rawUrl, {
            quality: 'best',
            maxBytes: MAX_UPLOAD_BYTES,
            timeoutMs: 90_000,
            config: pyCfg,
          });
          const caption =
            `🎬 <b>${escapeHtml(pyRes.title)}</b>\n` +
            `👤 ${escapeHtml(pyRes.uploader)} | 📦 ${escapeHtml(pyRes.fileSizeFormatted)}`;
          await api.sendChatAction(chatId, pyRes.mimeType.startsWith('audio/') ? 'upload_audio' : 'upload_video');
          if (pyRes.mimeType.startsWith('audio/')) {
            await api.sendAudioBytes(chatId, pyRes.bytes, pyRes.fileName, pyRes.mimeType, caption, {
              title: pyRes.title,
              performer: pyRes.uploader,
            });
          } else {
            await api.sendVideoBytes(chatId, pyRes.bytes, pyRes.fileName, caption);
          }
          await api.deleteMessage(chatId, statusMsg.message_id);
          await trackUserActivity(env, userId, true);
          return;
        } catch {}
      }

      const pkg = await resolveYouTubeMedia(rawUrl);
      const candidates = selectBestPlayableStreams(pkg, MAX_UPLOAD_BYTES);
      if (candidates.length === 0) {
        throw new Error('استریم قابل پخش برای این ویدیو یوتیوب یافت نشد.');
      }

      const caption =
        `🎬 <b>${escapeHtml(pkg.title)}</b>\n` +
        `👤 ${escapeHtml(pkg.uploader)} | ⏱ ${escapeHtml(pkg.durationFormatted)}`;

      let delivered = false;
      let lastErr: any = null;
      for (const candidate of candidates) {
        try {
          await api.sendChatAction(chatId, candidate.type === 'audio' ? 'upload_audio' : 'upload_video');
          await deliverStreamToTelegram(
            api,
            chatId,
            candidate,
            caption,
            { title: pkg.title, uploader: pkg.uploader }
          );
          delivered = true;
          break;
        } catch (err) {
          lastErr = err;
        }
      }

      if (!delivered) {
        throw lastErr || new Error('ارسال فایل یوتیوب به تلگرام ناموفق بود.');
      }

      await api.deleteMessage(chatId, statusMsg.message_id);
      await trackUserActivity(env, userId, true);
    } catch (err: any) {
      await api.editMessageText(
        chatId,
        statusMsg.message_id,
        `❌ <b>خطا در دریافت ویدیو یوتیوب:</b>\n${escapeHtml(err?.message || 'خطای نامشخص')}`
      );
    }
    return;
  }

  // 3. Instagram Reels / Posts / Carousels — Instant auto-delivery
  if (platform.platform === 'instagram') {
    const statusMsg = await api.sendMessage(chatId, '📸 <b>در حال دریافت ریلز / پست اینستاگرام...</b>');
    try {
      const pkg = await resolveInstagramMedia(rawUrl);
      const captionParts = [
        pkg.uploader ? `👤 <b>${escapeHtml(pkg.uploader)}</b>` : '',
        pkg.caption ? escapeHtml(pkg.caption.slice(0, 750)) : '',
      ].filter(Boolean);
      const caption = captionParts.join('\n\n') || '📸 <b>اینستاگرام</b>';

      if (pkg.streams.length > 1) {
        await api.sendChatAction(chatId, 'upload_photo');
        try {
          await api.sendMediaGroupUrls(
            chatId,
            pkg.streams.map((s) => ({ type: s.type === 'video' ? 'video' : 'photo', media: s.url })),
            caption
          );
        } catch {
          for (let i = 0; i < Math.min(pkg.streams.length, 5); i++) {
            await deliverStreamToTelegram(
              api,
              chatId,
              pkg.streams[i],
              i === 0 ? caption : '',
              { title: pkg.title, uploader: pkg.uploader }
            );
          }
        }
      } else {
        const first = pkg.streams[0];
        await api.sendChatAction(chatId, first.type === 'video' ? 'upload_video' : 'upload_photo');
        await deliverStreamToTelegram(
          api,
          chatId,
          first,
          caption,
          { title: pkg.title, uploader: pkg.uploader }
        );
      }

      await api.deleteMessage(chatId, statusMsg.message_id);
      await trackUserActivity(env, userId, true);
    } catch (err: any) {
      await api.editMessageText(
        chatId,
        statusMsg.message_id,
        `❌ <b>خطا در دریافت از اینستاگرام:</b>\n${escapeHtml(err?.message || 'خطای نامشخص')}`
      );
    }
    return;
  }

  // 4. All other platforms (TikTok, Twitter/X, Reddit, SoundCloud, Pinterest, Facebook, Direct media)
  const statusMsg = await api.sendMessage(
    chatId,
    `⏳ <b>در حال دریافت رسانه از ${escapeHtml(platform.platformNameFa)}...</b>`
  );
  try {
    if (hasPyBackend) {
      try {
        const isAudioPlatform = platform.platform === 'soundcloud';
        const pyRes = await downloadViaPythonBackend(rawUrl, {
          quality: isAudioPlatform ? 'best_audio' : 'best',
          maxBytes: MAX_UPLOAD_BYTES,
          timeoutMs: 90_000,
          config: pyCfg,
        });
        const caption =
          `${isAudioPlatform ? '🎧' : '✨'} <b>${escapeHtml(pyRes.title.slice(0, 220))}</b>\n` +
          `🌐 ${escapeHtml(platform.platformNameFa)} | 👤 ${escapeHtml(pyRes.uploader)} | 📦 ${escapeHtml(pyRes.fileSizeFormatted)}`;
        if (pyRes.mimeType.startsWith('audio/')) {
          await api.sendChatAction(chatId, 'upload_audio');
          await api.sendAudioBytes(chatId, pyRes.bytes, pyRes.fileName, pyRes.mimeType, caption, {
            title: pyRes.title,
            performer: pyRes.uploader,
          });
        } else if (pyRes.mimeType.startsWith('image/')) {
          await api.sendChatAction(chatId, 'upload_photo');
          await api.sendPhotoBytes(chatId, pyRes.bytes, pyRes.fileName, caption);
        } else {
          await api.sendChatAction(chatId, 'upload_video');
          await api.sendVideoBytes(chatId, pyRes.bytes, pyRes.fileName, caption);
        }
        await api.deleteMessage(chatId, statusMsg.message_id);
        await trackUserActivity(env, userId, true);
        return;
      } catch {}
    }

    const pkg = await resolveServerlessMedia(rawUrl);
    const caption =
      `✨ <b>${escapeHtml(pkg.title.slice(0, 220))}</b>\n` +
      `🌐 ${escapeHtml(pkg.platformNameFa)} | 👤 ${escapeHtml(pkg.uploader)}`;

    const candidates = selectBestPlayableStreams(pkg, MAX_UPLOAD_BYTES);
    let delivered = false;
    let lastErr: any = null;
    for (const primary of candidates) {
      try {
        await api.sendChatAction(
          chatId,
          primary.type === 'audio' ? 'upload_audio' : primary.type === 'photo' ? 'upload_photo' : 'upload_video'
        );
        await deliverStreamToTelegram(
          api,
          chatId,
          primary,
          caption,
          { title: pkg.title, uploader: pkg.uploader }
        );
        delivered = true;
        break;
      } catch (err) {
        lastErr = err;
      }
    }

    if (!delivered) {
      throw lastErr || new Error('ارسال فایل به تلگرام ناموفق بود.');
    }

    await api.deleteMessage(chatId, statusMsg.message_id);
    await trackUserActivity(env, userId, true);
  } catch (err: any) {
    await api.editMessageText(
      chatId,
      statusMsg.message_id,
      `❌ <b>خطا در دریافت از ${escapeHtml(platform.platformNameFa)}:</b>\n${escapeHtml(err?.message || 'خطای نامشخص')}`
    );
  }
}

async function handleAdminCallback(
  api: WorkerTelegramApi,
  env: WorkerEnv,
  cb: any,
  data: string
): Promise<void> {
  const userId = Number(cb.from?.id || 0);
  const chatId = Number(cb.message?.chat?.id || 0);
  const msgId = Number(cb.message?.message_id || 0);
  const cfg = await loadConfig(env);

  if (!isAdmin(env, cfg, userId)) {
    await api.answerCallbackQuery(cb.id, '⛔ دسترسی غیرمجاز — فقط مدیران مجاز هستند.', true);
    return;
  }

  if (data === 'wa:home') {
    await kvDelete(env, `admin_step:${userId}`);
    await api.answerCallbackQuery(cb.id);
    await sendAdminHome(api, env, chatId, userId, msgId);
    return;
  }

  if (data.startsWith('wa:toggle:')) {
    const field = data.slice('wa:toggle:'.length);
    if (field === 'bot') cfg.botEnabled = !cfg.botEnabled;
    if (field === 'maint') cfg.maintenanceMode = !cfg.maintenanceMode;
    if (field === 'dl') cfg.downloadsEnabled = !cfg.downloadsEnabled;
    if (field === 'fj') cfg.forceJoinEnabled = !cfg.forceJoinEnabled;
    await saveConfig(env, cfg);
    await api.answerCallbackQuery(cb.id, '✅ تنظیمات ذخیره شد.');
    await sendAdminHome(api, env, chatId, userId, msgId);
    return;
  }

  if (data === 'wa:ubuntu' || data === 'wa:ubuntu:set' || data === 'wa:ubuntu:test' || data === 'wa:ubuntu:clear') {
    if (data === 'wa:ubuntu:clear') {
      cfg.pythonBackendUrl = '';
      cfg.pythonBackendSecret = '';
      await saveConfig(env, cfg);
      await api.answerCallbackQuery(cb.id, '🗑 اتصال سرور اوبونتو قطع شد.', true);
    } else if (data === 'wa:ubuntu:set') {
      await kvPutJson(env, `admin_step:${userId}`, { action: 'set_ubuntu', createdAt: Date.now() } satisfies AdminWizardStep, 600);
      await api.answerCallbackQuery(cb.id);
      await api.editMessageText(
        chatId,
        msgId,
        `🐧 <b>اتصال سرور جدید اوبونتو (Ubuntu)</b>\n` +
          `━━━━━━━━━━━━━━━━━━━━\n` +
          `۱️⃣ در ترمینال SSH سرور اوبونتو دستور زیر را اجرا کنید:\n` +
          `<code>bash scripts/ubuntu-setup.sh &amp;&amp; bash scripts/ubuntu-start.sh</code>\n\n` +
          `۲️⃣ کد اتصال چاپ‌شده در ترمینال (به فرمت <code>http://IP:8000|SECRET</code>) را کپی کرده و همینجا ارسال کنید:\n` +
          `🛡 <i>(پیام حاوی کلید امنیتی بلافاصله پس از ثبت حذف می‌شود)</i>`,
        { reply_markup: { inline_keyboard: [[{ text: '❌ انصراف', callback_data: 'wa:ubuntu' }]] } }
      );
      return;
    } else {
      await api.answerCallbackQuery(cb.id, data === 'wa:ubuntu:test' ? '🩺 در حال تست سرور اوبونتو...' : undefined);
    }

    await kvDelete(env, `admin_step:${userId}`);
    const pyCfg = resolvePythonBackendConfig(resolveWorkerPythonConfig(env, cfg));
    const configured = isPythonBackendConfigured(pyCfg);
    const health = configured ? await checkPythonBackendHealth(pyCfg) : { ok: false };

    const statusText = !configured
      ? '⚪ متصل نشده'
      : health.ok
      ? `🟢 متصل و آنلاین (yt-dlp: <code>${escapeHtml(health.version || 'OK')}</code> | ffmpeg: ${health.ffmpegAvailable ? '✅' : '⚠️'})`
      : '🔴 پیکربندی شده اما در دسترس نیست';

    const rows: any[][] = [
      [{ text: '🔗 ثبت کد اتصال سرور (URL|SECRET)', callback_data: 'wa:ubuntu:set' }],
    ];
    if (configured) {
      rows.push([
        { text: '🩺 تست اتصال', callback_data: 'wa:ubuntu:test' },
        { text: '🗑 قطع اتصال', callback_data: 'wa:ubuntu:clear' },
      ]);
    }
    rows.push([{ text: '🔙 بازگشت', callback_data: 'wa:home' }]);

    await api.editMessageText(
      chatId,
      msgId,
      `🐧 <b>مدیریت سرور اوبونتو (Ubuntu Python Server)</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `• وضعیت: <b>${statusText}</b>\n` +
        `• آدرس سرور: <code>${escapeHtml(pyCfg.backendUrl || 'تنظیم نشده')}</code>\n` +
        `• کلید امنیتی: <b>${pyCfg.backendSecret ? '🔐 تنظیم شده' : '⚪ تنظیم نشده'}</b>`,
      { reply_markup: { inline_keyboard: rows } }
    );
    return;
  }

  if (data === 'wa:stats') {
    const stats = await loadStats(env);
    await api.answerCallbackQuery(cb.id);
    await api.editMessageText(
      chatId,
      msgId,
      `📊 <b>آمار زنده ربات (Serverless)</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `⚡ زیرساخت: <b>Cloudflare Workers (بدون سرور)</b>\n` +
        `💾 فضای ذخیره‌سازی KV: <b>${env.BOT_KV ? 'متصل ✅' : 'حافظه موقت ⚠️'}</b>\n` +
        `👥 کاربران ثبت‌شده: <b>${stats.userIds.length}</b>\n` +
        `📨 کل درخواست‌ها: <b>${stats.totalRequests}</b>\n` +
        `📥 کل دانلودهای موفق: <b>${stats.totalDownloads}</b>\n` +
        `📢 کانال‌های اجباری: <b>${cfg.channels.length}</b>`,
      { reply_markup: { inline_keyboard: [[{ text: '🔙 بازگشت', callback_data: 'wa:home' }]] } }
    );
    return;
  }

  if (data === 'wa:channels') {
    await api.answerCallbackQuery(cb.id);
    const rows: any[][] = cfg.channels.map((ch, idx) => [
      { text: `🗑 حذف ${ch.title || ch.id}`, callback_data: `wa:delch:${idx}` },
    ]);
    rows.push([{ text: '➕ افزودن کانال جدید', callback_data: 'wa:addch' }]);
    rows.push([{ text: '🔙 بازگشت', callback_data: 'wa:home' }]);

    const listText =
      cfg.channels.length > 0
        ? cfg.channels.map((c, i) => `${i + 1}. <b>${escapeHtml(c.title)}</b> (<code>${escapeHtml(c.id)}</code>)`).join('\n')
        : 'هیچ کانالی ثبت نشده است.';

    await api.editMessageText(
      chatId,
      msgId,
      `📢 <b>مدیریت کانال‌های عضویت اجباری</b>\n━━━━━━━━━━━━━━━━━━━━\n${listText}`,
      { reply_markup: { inline_keyboard: rows } }
    );
    return;
  }

  if (data.startsWith('wa:delch:')) {
    const idx = Number(data.slice('wa:delch:'.length));
    if (Number.isInteger(idx) && idx >= 0 && idx < cfg.channels.length) {
      cfg.channels.splice(idx, 1);
      await saveConfig(env, cfg);
      await api.answerCallbackQuery(cb.id, '🗑 کانال حذف شد.');
    } else {
      await api.answerCallbackQuery(cb.id);
    }
    await handleAdminCallback(api, env, cb, 'wa:channels');
    return;
  }

  if (data === 'wa:addch') {
    await kvPutJson(env, `admin_step:${userId}`, { action: 'add_channel', createdAt: Date.now() } satisfies AdminWizardStep, 600);
    await api.answerCallbackQuery(cb.id);
    await api.editMessageText(
      chatId,
      msgId,
      `➕ <b>افزودن کانال عضویت اجباری</b>\n\nآیدی کانال (مثلاً <code>@mychannel</code>)، شناسه عددی (<code>-100...</code>) یا یک پست از کانال را همینجا <b>فوروارد</b> کنید.\n\n⚠️ ربات باید در کانال ادمین باشد.`,
      { reply_markup: { inline_keyboard: [[{ text: '❌ انصراف', callback_data: 'wa:home' }]] } }
    );
    return;
  }

  if (data === 'wa:broadcast') {
    await kvPutJson(env, `admin_step:${userId}`, { action: 'broadcast', createdAt: Date.now() } satisfies AdminWizardStep, 600);
    await api.answerCallbackQuery(cb.id);
    await api.editMessageText(
      chatId,
      msgId,
      `📣 <b>ارسال پیام همگانی</b>\n\nمتن پیامی که می‌خواهید برای همه کاربران ربات ارسال شود را بفرستید:`,
      { reply_markup: { inline_keyboard: [[{ text: '❌ انصراف', callback_data: 'wa:home' }]] } }
    );
    return;
  }

  if (data === 'wa:admins') {
    if (!isOwner(env, userId)) {
      await api.answerCallbackQuery(cb.id, '⛔ فقط مالک اصلی (Owner) دسترسی دارد.', true);
      return;
    }
    await api.answerCallbackQuery(cb.id);
    const ownerId = parseSuperAdminId(env);
    const rows: any[][] = cfg.adminIds
      .filter((id) => id !== ownerId)
      .map((id) => [{ text: `🗑 حذف مدیر ${id}`, callback_data: `wa:deladm:${id}` }]);
    rows.push([{ text: '➕ افزودن مدیر با User ID', callback_data: 'wa:addadm' }]);
    rows.push([{ text: '🔙 بازگشت', callback_data: 'wa:home' }]);

    const lines = cfg.adminIds.map((id) => `• <code>${id}</code> ${id === ownerId ? '(👑 Owner)' : '(🛡 Admin)'}`).join('\n');
    await api.editMessageText(
      chatId,
      msgId,
      `👑 <b>مدیریت مدیران ربات</b>\n━━━━━━━━━━━━━━━━━━━━\n${lines}`,
      { reply_markup: { inline_keyboard: rows } }
    );
    return;
  }

  if (data.startsWith('wa:deladm:')) {
    if (!isOwner(env, userId)) {
      await api.answerCallbackQuery(cb.id, '⛔ فقط مالک اصلی دسترسی دارد.', true);
      return;
    }
    const targetId = Number(data.slice('wa:deladm:'.length));
    if (targetId !== parseSuperAdminId(env)) {
      cfg.adminIds = cfg.adminIds.filter((id) => id !== targetId);
      await saveConfig(env, cfg);
    }
    await api.answerCallbackQuery(cb.id, '🗑 مدیر حذف شد.');
    await handleAdminCallback(api, env, cb, 'wa:admins');
    return;
  }

  if (data === 'wa:addadm') {
    if (!isOwner(env, userId)) {
      await api.answerCallbackQuery(cb.id, '⛔ فقط مالک اصلی دسترسی دارد.', true);
      return;
    }
    await kvPutJson(env, `admin_step:${userId}`, { action: 'add_admin', createdAt: Date.now() } satisfies AdminWizardStep, 600);
    await api.answerCallbackQuery(cb.id);
    await api.editMessageText(
      chatId,
      msgId,
      `➕ <b>افزودن مدیر جدید</b>\n\nشناسه عددی (Telegram User ID) فرد مورد نظر را ارسال کنید:`,
      { reply_markup: { inline_keyboard: [[{ text: '❌ انصراف', callback_data: 'wa:home' }]] } }
    );
  }
}

async function handleAdminWizardInput(
  api: WorkerTelegramApi,
  env: WorkerEnv,
  msg: any,
  userId: number,
  chatId: number
): Promise<boolean> {
  const step = await kvGetJson<AdminWizardStep>(env, `admin_step:${userId}`);
  if (!step) return false;

  const text = String(msg.text || '').trim();
  if (text === '/cancel') {
    await kvDelete(env, `admin_step:${userId}`);
    await api.sendMessage(chatId, '❌ عملیات لغو شد.');
    return true;
  }

  const cfg = await loadConfig(env);
  if (!isAdmin(env, cfg, userId)) {
    await kvDelete(env, `admin_step:${userId}`);
    return false;
  }

  if (step.action === 'add_channel') {
    let rawTarget = text;
    if (msg.forward_from_chat?.id) {
      rawTarget = String(msg.forward_from_chat.id);
    }
    const norm = normalizeChannelIdentifier(rawTarget);
    if (!norm.chatId) {
      await api.sendMessage(chatId, `❌ ${escapeHtml(norm.error || 'شناسه کانال نامعتبر است.')}`);
      return true;
    }

    try {
      const me = await api.getMe();
      const chatInfo = await api.getChat(norm.chatId);
      const member = await api.getChatMember(chatInfo.id, me.id);
      if (member.status !== 'administrator' && member.status !== 'creator') {
        await api.sendMessage(chatId, '⚠️ ربات در این کانال ادمین نیست! ابتدا ربات را ادمین کانال کنید و دوباره بفرستید.');
        return true;
      }

      const channelId = String(chatInfo.id);
      const username = chatInfo.username ? `@${chatInfo.username}` : '';
      const inviteUrl = chatInfo.username ? `https://t.me/${chatInfo.username}` : chatInfo.invite_link || '';
      const entry: WorkerChannel = {
        id: channelId,
        title: String(chatInfo.title || username || channelId),
        username,
        url: inviteUrl,
      };

      cfg.channels = cfg.channels.filter((c) => c.id !== channelId);
      cfg.channels.push(entry);
      await saveConfig(env, cfg);
      await kvDelete(env, `admin_step:${userId}`);
      await api.sendMessage(chatId, `✅ کانال <b>${escapeHtml(entry.title)}</b> با موفقیت اضافه شد و دسترسی ادمین تأیید شد.`);
      await sendAdminHome(api, env, chatId, userId);
    } catch (err: any) {
      await api.sendMessage(
        chatId,
        `❌ امکان بررسی کانال وجود نداشت:\n<code>${escapeHtml(err?.message || 'خطای نامشخص')}</code>\nمطمئن شوید ربات در کانال ادمین است.`
      );
    }
    return true;
  }

  if (step.action === 'add_admin') {
    if (!isOwner(env, userId)) {
      await kvDelete(env, `admin_step:${userId}`);
      return true;
    }
    const newId = Number(text);
    if (!Number.isSafeInteger(newId) || newId <= 0) {
      await api.sendMessage(chatId, '❌ لطفاً یک شناسه عددی معتبر (فقط عدد) ارسال کنید.');
      return true;
    }
    if (!cfg.adminIds.includes(newId)) {
      cfg.adminIds.push(newId);
      await saveConfig(env, cfg);
    }
    await kvDelete(env, `admin_step:${userId}`);
    await api.sendMessage(chatId, `✅ کاربر <code>${newId}</code> به لیست مدیران اضافه شد.`);
    await sendAdminHome(api, env, chatId, userId);
    return true;
  }

  if (step.action === 'broadcast') {
    await kvDelete(env, `admin_step:${userId}`);
    const stats = await loadStats(env);
    let sent = 0;
    let failed = 0;
    for (const targetUid of stats.userIds.slice(0, 500)) {
      try {
        await api.sendMessage(targetUid, `📣 <b>پیام مدیریت:</b>\n\n${escapeHtml(text)}`);
        sent++;
      } catch {
        failed++;
      }
    }
    await api.sendMessage(chatId, `✅ ارسال همگانی پایان یافت.\n📤 موفق: <b>${sent}</b> | ❌ ناموفق: <b>${failed}</b>`);
    return true;
  }

  if (step.action === 'set_ubuntu') {
    if (msg.message_id) {
      await api.deleteMessage(chatId, msg.message_id);
    }
    const parsed = parsePythonBackendPairingInput(text);
    if (!parsed.valid || !parsed.backendUrl || !parsed.backendSecret) {
      await api.sendMessage(
        chatId,
        `❌ ${escapeHtml(parsed.error || 'فرمت نامعتبر است.')}\nفرمت صحیح: <code>http://IP:8000|SECRET</code>`,
        { reply_markup: { inline_keyboard: [[{ text: '❌ انصراف', callback_data: 'wa:ubuntu' }]] } }
      );
      return true;
    }

    cfg.pythonBackendUrl = parsed.backendUrl;
    cfg.pythonBackendSecret = parsed.backendSecret;
    await saveConfig(env, cfg);
    await kvDelete(env, `admin_step:${userId}`);
    const health = await checkPythonBackendHealth({
      backendUrl: parsed.backendUrl,
      backendSecret: parsed.backendSecret,
    });

    await api.sendMessage(
      chatId,
      `✅ <b>سرور اوبونتو با موفقیت متصل شد!</b>\n` +
        `🌐 آدرس: <code>${escapeHtml(parsed.backendUrl)}</code>\n` +
        `🩺 وضعیت: <b>${health.ok ? '🟢 آنلاین و آماده دانلود' : '🟡 ذخیره شد (پورت ۸۰۰۰ پاسخ نداد)'}</b>\n` +
        `🛡 <i>پیام حاوی کلید امنیتی از چت حذف شد.</i>`
    );
    await sendAdminHome(api, env, chatId, userId);
    return true;
  }

  return false;
}

export async function handleTelegramUpdate(update: any, env: WorkerEnv): Promise<void> {
  const token = (env.TELEGRAM_BOT_TOKEN || '').trim();
  if (!token) return;

  const api = new WorkerTelegramApi(token);

  // 1. Callback Query handling
  if (update.callback_query) {
    const cb = update.callback_query;
    const data = String(cb.data || '');
    const userId = Number(cb.from?.id || 0);
    const chatId = Number(cb.message?.chat?.id || 0);

    if (data.startsWith('wa:')) {
      await handleAdminCallback(api, env, cb, data);
      return;
    }

    if (data === 'verify_sub') {
      const cfg = await loadConfig(env);
      const missing = await checkUserForceJoin(api, cfg, userId);
      if (missing.length > 0) {
        await api.answerCallbackQuery(cb.id, '❌ هنوز عضو تمام کانال‌های مورد نیاز نشده‌اید.', true);
        return;
      }
      await api.answerCallbackQuery(cb.id, '✅ عضویت شما تأیید شد!');
      if (cb.message?.message_id) {
        await api.deleteMessage(chatId, cb.message.message_id);
      }
      const blockedUrl = await kvGetJson<string>(env, `blocked_url:${userId}`);
      if (blockedUrl) {
        await kvDelete(env, `blocked_url:${userId}`);
        await processMediaUrl(api, env, chatId, userId, blockedUrl);
      } else {
        await api.sendMessage(chatId, '✅ عضویت شما تأیید شد! حالا لینک ویدیو یا موزیک خود را ارسال کنید.');
      }
      return;
    }

    // Download callback (wdl:{reqId}:{qualityId})
    if (data.startsWith('wdl:')) {
      const [, reqId, qualityId] = data.split(':');
      const pending = await kvGetJson<PendingAction>(env, `pending:${reqId}`);
      if (!pending) {
        await api.answerCallbackQuery(cb.id, '⏰ این درخواست منقضی شده؛ لطفاً لینک را دوباره بفرستید.', true);
        return;
      }
      await api.answerCallbackQuery(cb.id, '⏳ در حال آماده‌سازی فایل...');
      const statusMsg = await api.sendMessage(chatId, '⏳ <b>در حال دریافت و ارسال فایل...</b>');
      try {
        const pkg = await resolveServerlessMedia(pending.url);
        const stream = selectStreamForQuality(pkg, qualityId || 'best_audio');
        if (!stream) throw new Error('استریم انتخاب‌شده یافت نشد.');
        const caption =
          `${stream.type === 'audio' ? '🎧' : '🎬'} <b>${escapeHtml(pkg.title)}</b>\n` +
          `👤 ${escapeHtml(pkg.uploader)}`;
        await api.sendChatAction(chatId, stream.type === 'audio' ? 'upload_audio' : 'upload_video');
        await deliverStreamToTelegram(api, chatId, stream, caption, { title: pkg.title, uploader: pkg.uploader });
        await api.deleteMessage(chatId, statusMsg.message_id);
        await trackUserActivity(env, userId, true);
      } catch (err: any) {
        await api.editMessageText(
          chatId,
          statusMsg.message_id,
          `❌ <b>خطا در دانلود فایل:</b>\n${escapeHtml(err?.message || 'خطای نامشخص')}`
        );
      }
      return;
    }

    // Spotify track from album/playlist (wsp:{reqId}:{index})
    if (data.startsWith('wsp:')) {
      const [, reqId, idxStr] = data.split(':');
      const pending = await kvGetJson<PendingAction>(env, `pending:${reqId}`);
      const track = pending?.tracks?.[Number(idxStr)];
      if (!track) {
        await api.answerCallbackQuery(cb.id, '⏰ لیست منقضی شده؛ لطفاً لینک را مجدداً ارسال کنید.', true);
        return;
      }
      await api.answerCallbackQuery(cb.id, `🎵 در حال دانلود ${track.title.slice(0, 30)}...`);
      await processMediaUrl(api, env, chatId, userId, track.url);
      return;
    }

    await api.answerCallbackQuery(cb.id);
    return;
  }

  // 2. Message handling
  const msg = update.message;
  if (!msg || !msg.chat?.id) return;

  const chatId = Number(msg.chat.id);
  const userId = Number(msg.from?.id || 0);
  const text = String(msg.text || msg.caption || '').trim();
  const cfg = await loadConfig(env);
  const userIsAdmin = isAdmin(env, cfg, userId);

  // Admin wizard steps take priority (including forwarded channel posts)
  if (userIsAdmin) {
    const consumed = await handleAdminWizardInput(api, env, msg, userId, chatId);
    if (consumed) return;
  }

  if (text === '/admin' || text === '👑 پنل مدیریت') {
    if (!userIsAdmin) {
      await api.sendMessage(chatId, '⛔ شما دسترسی مدیریت ندارید.');
      return;
    }
    await sendAdminHome(api, env, chatId, userId);
    return;
  }

  if (text === '/status') {
    const stats = await loadStats(env);
    await api.sendMessage(
      chatId,
      `⚡ <b>وضعیت ربات (کاملاً بدون سرور)</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `🟢 حالت اجرا: <b>فعال ۲۴ ساعته (Cloudflare Workers)</b>\n` +
        `👥 کاربران: <b>${stats.userIds.length}</b>\n` +
        `📥 دانلودها: <b>${stats.totalDownloads}</b>`
    );
    return;
  }

  if (text === '/help') {
    await api.sendMessage(
      chatId,
      `📖 <b>راهنمای استفاده از ربات</b>\n\n` +
        `فقط کافیست لینک ویدیو، ریلز یا موزیک خود را ارسال کنید:\n` +
        `• 🎬 <b>یوتیوب</b> (ویدیوی قابل پخش MP4 + فایل صوتی)\n` +
        `• 📸 <b>اینستاگرام</b> (ریلز، پست، اسلاید و استخراج صدا)\n` +
        `• 🎵 <b>تیک‌تاک</b> (بدون واترمارک + صوت MP3)\n` +
        `• 🐦 <b>توییتر / ایکس</b> (ویدیو و عکس)\n` +
        `• 🎧 <b>اسپاتیفای و ساندکلود</b> (تک‌آهنگ، آلبوم و پلی‌لیست)\n` +
        `• 🌐 <b>ردیت، پینترست و فیس‌بوک</b>`
    );
    return;
  }

  if (text.startsWith('/start')) {
    await trackUserActivity(env, userId, false);
    const welcome =
      `👋 <b>خوش آمدید!</b>\n\n` +
      `لینک هر ویدیو یا موزیک از <b>یوتیوب، اینستاگرام (ریلز/پست)، تیک‌تاک، توییتر، اسپاتیفای، ساندکلود، ردیت و پینترست</b> را بفرستید تا فایل آن را مستقیماً در تلگرام تحویل بگیرید ⚡`;

    const extra: Record<string, unknown> = userIsAdmin
      ? {
          reply_markup: {
            inline_keyboard: [[{ text: '👑 ورود به پنل مدیریت', callback_data: 'wa:home' }]],
          },
        }
      : {};
    await api.sendMessage(chatId, welcome, extra);
    return;
  }

  // Bot status & maintenance checks for non-admins
  if (!userIsAdmin) {
    if (!cfg.botEnabled) {
      await api.sendMessage(chatId, '🔴 ربات موقتاً توسط مدیر خاموش شده است.');
      return;
    }
    if (cfg.maintenanceMode) {
      await api.sendMessage(chatId, '🛠 ربات در حال بروزرسانی است. لطفاً چند دقیقه دیگر مجدداً تلاش کنید.');
      return;
    }
  }

  const url = extractUrl(text);
  if (!url) {
    await api.sendMessage(
      chatId,
      '🔗 لطفاً یک لینک معتبر از <b>یوتیوب، اینستاگرام، تیک‌تاک، توییتر، اسپاتیفای</b> یا سایر شبکه‌های اجتماعی ارسال کنید.'
    );
    return;
  }

  if (!userIsAdmin && !cfg.downloadsEnabled) {
    await api.sendMessage(chatId, '🚫 بخش دانلود موقتاً توسط مدیر غیرفعال شده است.');
    return;
  }

  await trackUserActivity(env, userId, false);

  // Force-join check
  if (!userIsAdmin) {
    const missing = await checkUserForceJoin(api, cfg, userId);
    if (missing.length > 0) {
      await kvPutJson(env, `blocked_url:${userId}`, url, 1800);
      await sendForceJoinPrompt(api, chatId, missing);
      return;
    }
  }

  await processMediaUrl(api, env, chatId, userId, url);
}

/**
 * Cloudflare Workers HTTP Fetch Entrypoint
 */
export default {
  async fetch(request: Request, env: WorkerEnv, ctx?: ExecutionContextLike): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname;

    const jsonHeaders = {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
    };

    // 1. Health check (GET / or GET /health)
    if (request.method === 'GET' && (pathname === '/' || pathname === '/health')) {
      const hasTelegramToken = Boolean((env.TELEGRAM_BOT_TOKEN || '').trim());
      const hasSuperAdminId = Boolean((env.SUPER_ADMIN_ID || '').trim());
      const hasWebhookSecret = Boolean((env.WEBHOOK_SECRET || '').trim());
      const missingVariables: string[] = [];
      if (!hasTelegramToken) missingVariables.push('TELEGRAM_BOT_TOKEN');
      if (!hasSuperAdminId) missingVariables.push('SUPER_ADMIN_ID');
      if (!hasWebhookSecret) missingVariables.push('WEBHOOK_SECRET');

      return new Response(
        JSON.stringify({
          status: 'ok',
          service: 'telegram-boy-bot',
          runtime: 'cloudflare-workers',
          serverless: true,
          kvConnected: Boolean(env.BOT_KV),
          pythonBackendConfigured: isPythonBackendConfigured({
            backendUrl: env.PYTHON_BACKEND_URL,
            backendSecret: env.PYTHON_BACKEND_SECRET,
          }),
          configured: hasTelegramToken,
          hasTelegramToken,
          hasSuperAdminId,
          hasWebhookSecret,
          missingVariables,
          timestamp: new Date().toISOString(),
        }),
        { status: 200, headers: jsonHeaders }
      );
    }

    // 2. One-click secure webhook activation endpoint (/setup-webhook?secret=...)
    if ((request.method === 'GET' || request.method === 'POST') && pathname === '/setup-webhook') {
      const token = (env.TELEGRAM_BOT_TOKEN || '').trim();
      const expectedSetupSecret = (env.WEBHOOK_SECRET || '').trim();
      if (!token) {
        return new Response(JSON.stringify({ ok: false, error: 'TELEGRAM_BOT_TOKEN is not configured.' }), {
          status: 500,
          headers: jsonHeaders,
        });
      }
      if (!expectedSetupSecret) {
        return new Response(
          JSON.stringify({ ok: false, error: 'WEBHOOK_SECRET must be configured in Cloudflare Worker Variables.' }),
          { status: 403, headers: jsonHeaders }
        );
      }

      const provided = (url.searchParams.get('secret') || request.headers.get('x-setup-secret') || '').trim();
      if (!provided || !timingSafeEqualStr(provided, expectedSetupSecret)) {
        return new Response(JSON.stringify({ ok: false, error: 'Forbidden' }), { status: 403, headers: jsonHeaders });
      }

      const webhookUrl = `${url.origin}/webhook`;
      const secretToken = await deriveWebhookSecret(env);
      const api = new WorkerTelegramApi(token);
      try {
        const result = await api.call('setWebhook', {
          url: webhookUrl,
          secret_token: secretToken,
          allowed_updates: ['message', 'callback_query'],
          drop_pending_updates: false,
        });
        return new Response(
          JSON.stringify({
            ok: true,
            message: 'Webhook successfully activated! Your Telegram bot is now running 24/7 serverlessly.',
            webhookUrl,
            telegramResult: result,
          }),
          { status: 200, headers: jsonHeaders }
        );
      } catch (err: any) {
        return new Response(JSON.stringify({ ok: false, error: err?.message || 'setWebhook failed' }), {
          status: 502,
          headers: jsonHeaders,
        });
      }
    }

    // 3. Telegram Webhook receiver (POST /webhook)
    if (request.method === 'POST' && (pathname === '/webhook' || pathname === '/api/telegram/webhook')) {
      const expectedSecret = await deriveWebhookSecret(env);
      const headerSecret = (request.headers.get('x-telegram-bot-api-secret-token') || '').trim();
      if (!expectedSecret || !headerSecret || !timingSafeEqualStr(headerSecret, expectedSecret)) {
        return new Response('Forbidden', { status: 403 });
      }

      let update: any;
      try {
        update = await request.json();
      } catch {
        return new Response('Bad Request', { status: 400 });
      }

      const work = handleTelegramUpdate(update, env).catch((err) => {
        console.error('[Worker] Update handling error:', err?.message || err);
      });

      if (ctx && typeof ctx.waitUntil === 'function') {
        ctx.waitUntil(work);
      } else {
        await work;
      }

      return new Response('OK', { status: 200 });
    }

    return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404, headers: jsonHeaders });
  },
};
