/**
 * Pure Web-Standard Python Backend Bridge (runs in both Node.js and Cloudflare Workers)
 * Connects the Telegram Bot to the user's Ubuntu Python server (yt-dlp + ffmpeg).
 */

import { formatFileSize } from './mediaParser.ts';
import { validatePublicHttpUrl } from './serverlessMedia.ts';

export interface PythonBackendConfig {
  backendUrl: string;
  backendSecret: string;
}

export interface PythonBackendDownloadResult {
  bytes: Uint8Array;
  fileName: string;
  fileSizeBytes: number;
  fileSizeFormatted: string;
  mimeType: string;
  ext: string;
  title: string;
  uploader: string;
  duration: number;
}

let runtimeBackendConfig: Partial<PythonBackendConfig> | null = null;

/**
 * Set or clear the in-memory runtime Python backend config (loaded from DB or paired via Telegram /admin).
 */
export function setRuntimePythonBackendConfig(cfg: Partial<PythonBackendConfig> | null): void {
  if (!cfg || (!cfg.backendUrl?.trim() && !cfg.backendSecret?.trim())) {
    runtimeBackendConfig = null;
    return;
  }
  runtimeBackendConfig = {
    backendUrl: (cfg.backendUrl || '').trim(),
    backendSecret: (cfg.backendSecret || '').trim(),
  };
}

/**
 * Parse a one-line pairing input sent by the admin in Telegram:
 * Supports formats:
 *   - "http://203.0.113.10:8000|SECRET_KEY"
 *   - "https://my-ubuntu.example.com|SECRET_KEY"
 *   - "http://203.0.113.10:8000 SECRET_KEY"
 */
export function parsePythonBackendPairingInput(raw: string): {
  valid: boolean;
  backendUrl?: string;
  backendSecret?: string;
  error?: string;
} {
  const trimmed = (raw || '').trim();
  if (!trimmed) {
    return { valid: false, error: 'ورودی خالی است. فرمت صحیح: http://IP:8000|SECRET' };
  }

  let urlPart = '';
  let secretPart = '';

  if (trimmed.includes('|')) {
    const idx = trimmed.indexOf('|');
    urlPart = trimmed.slice(0, idx).trim();
    secretPart = trimmed.slice(idx + 1).trim();
  } else {
    const parts = trimmed.split(/\s+/);
    if (parts.length >= 2) {
      urlPart = parts[0].trim();
      secretPart = parts.slice(1).join(' ').trim();
    }
  }

  if (!urlPart || !secretPart) {
    return {
      valid: false,
      error: 'فرمت کد اتصال نامعتبر است. لطفاً به صورت http://IP:8000|SECRET ارسال کنید.',
    };
  }

  if (secretPart.length < 6) {
    return {
      valid: false,
      error: 'کلید امنیتی (SECRET) بسیار کوتاه است (حداقل ۶ کاراکتر).',
    };
  }

  const resolved = resolvePythonBackendConfig({
    backendUrl: urlPart,
    backendSecret: secretPart,
  });

  if (!resolved.backendUrl) {
    return {
      valid: false,
      error: 'آدرس سرور نامعتبر است. آدرس باید با http:// یا https:// شروع شود (مثلاً http://1.2.3.4:8000).',
    };
  }

  return {
    valid: true,
    backendUrl: resolved.backendUrl,
    backendSecret: resolved.backendSecret,
  };
}

/**
 * Resolve operator-configured backend URL/secret safely in both Node.js and Workers.
 * Priority: explicit override -> runtimeBackendConfig (paired via /admin) -> process.env.
 * Allows http://127.0.0.1:8000 when bot & Python backend run together on the same Ubuntu server.
 */
export function resolvePythonBackendConfig(override?: Partial<PythonBackendConfig>): PythonBackendConfig {
  const procEnv = typeof process !== 'undefined' && process?.env ? process.env : undefined;
  const forceLocal = procEnv?.FORCE_LOCAL_PYTHON_BACKEND === 'true';
  const rawUrl = (
    override?.backendUrl?.trim() ||
    (forceLocal ? procEnv?.PYTHON_BACKEND_URL : runtimeBackendConfig?.backendUrl?.trim()) ||
    procEnv?.PYTHON_BACKEND_URL ||
    runtimeBackendConfig?.backendUrl?.trim() ||
    ''
  )
    .trim()
    .replace(/\/+$/, '');
  const rawSecret = (
    override?.backendSecret?.trim() ||
    (forceLocal ? procEnv?.PYTHON_BACKEND_SECRET : runtimeBackendConfig?.backendSecret?.trim()) ||
    procEnv?.PYTHON_BACKEND_SECRET ||
    runtimeBackendConfig?.backendSecret?.trim() ||
    ''
  ).trim();

  if (!rawUrl) {
    return { backendUrl: '', backendSecret: rawSecret };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { backendUrl: '', backendSecret: rawSecret };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { backendUrl: '', backendSecret: rawSecret };
  }

  return {
    backendUrl: `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, ''),
    backendSecret: rawSecret,
  };
}

export function isPythonBackendConfigured(override?: Partial<PythonBackendConfig>): boolean {
  const cfg = resolvePythonBackendConfig(override);
  return Boolean(cfg.backendUrl && cfg.backendSecret);
}

export interface PythonBackendInfoResult {
  engine: 'yt-dlp' | 'gallery-dl';
  title: string;
  uploader: string;
  thumbnail: string;
  duration: number;
  extractor: string;
  isGallery: boolean;
  galleryCount: number;
  formats: Array<{
    format_id: string;
    ext: string;
    height: number | null;
    width: number | null;
    vcodec: string;
    acodec: string;
    filesize?: number | null;
    filesize_approx?: number | null;
    tbr?: number | null;
    abr?: number | null;
    format_note?: string;
  }>;
}

export async function checkPythonBackendHealth(
  override?: Partial<PythonBackendConfig>
): Promise<{
  ok: boolean;
  authConfigured?: boolean;
  ffmpegAvailable?: boolean;
  version?: string;
  galleryDlVersion?: string;
  maxFileSizeMb?: number;
}> {
  const cfg = resolvePythonBackendConfig(override);
  if (!cfg.backendUrl) return { ok: false };

  try {
    const res = await fetch(`${cfg.backendUrl}/health`, {
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return { ok: false };
    const json: any = await res.json();
    return {
      ok: json?.status === 'ok',
      authConfigured: Boolean(json?.auth_configured),
      ffmpegAvailable: Boolean(json?.ffmpeg_available),
      version: typeof json?.yt_dlp_version === 'string' ? json.yt_dlp_version : undefined,
      galleryDlVersion: typeof json?.gallery_dl_version === 'string' ? json.gallery_dl_version : undefined,
      maxFileSizeMb: typeof json?.max_file_size_mb === 'number' ? json.max_file_size_mb : undefined,
    };
  } catch {
    return { ok: false };
  }
}

export async function fetchMediaInfoViaPythonBackend(
  mediaUrl: string,
  options?: {
    timeoutMs?: number;
    config?: Partial<PythonBackendConfig>;
  }
): Promise<PythonBackendInfoResult> {
  const cfg = resolvePythonBackendConfig(options?.config);
  if (!cfg.backendUrl || !cfg.backendSecret) {
    throw new Error('سرور پایتون پیکربندی نشده است (PYTHON_BACKEND_URL / PYTHON_BACKEND_SECRET).');
  }

  const safeMediaUrl = validatePublicHttpUrl(mediaUrl);
  const timeoutMs = Math.max(10_000, options?.timeoutMs ?? 35_000);

  const res = await fetch(`${cfg.backendUrl}/info`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cfg.backendSecret}`,
    },
    body: JSON.stringify({ url: safeMediaUrl }),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!res.ok) {
    const errText = (await res.text()).slice(0, 200);
    throw new Error(`خطای آنالیز در سرور پایتون (HTTP ${res.status}): ${errText}`);
  }

  const json: any = await res.json();
  if (!json?.success) {
    throw new Error('سرور پایتون نتوانست اطلاعات لینک را استخراج کند.');
  }

  return {
    engine: json.engine === 'gallery-dl' ? 'gallery-dl' : 'yt-dlp',
    title: String(json.title || 'Downloaded Media').slice(0, 200),
    uploader: String(json.uploader || 'Unknown').slice(0, 120),
    thumbnail: typeof json.thumbnail === 'string' && /^https?:\/\//i.test(json.thumbnail) ? json.thumbnail : '',
    duration: Number(json.duration || 0) || 0,
    extractor: String(json.extractor || ''),
    isGallery: Boolean(json.is_gallery),
    galleryCount: Number(json.gallery_count || 0) || 0,
    formats: Array.isArray(json.formats) ? json.formats : [],
  };
}

export async function downloadViaPythonBackend(
  mediaUrl: string,
  options?: {
    quality?: string;
    engine?: 'auto' | 'yt-dlp' | 'gallery-dl';
    searchQuery?: string;
    expectedTitle?: string;
    expectedArtist?: string;
    expectedDurationSec?: number;
    maxBytes?: number;
    timeoutMs?: number;
    config?: Partial<PythonBackendConfig>;
  }
): Promise<PythonBackendDownloadResult & { engine?: string }> {
  const cfg = resolvePythonBackendConfig(options?.config);
  if (!cfg.backendUrl || !cfg.backendSecret) {
    throw new Error('سرور پایتون پیکربندی نشده است (PYTHON_BACKEND_URL / PYTHON_BACKEND_SECRET).');
  }

  const cleanSearchQuery = (options?.searchQuery || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 140);
  // Strictly validate the untrusted user media URL unless using an explicit sanitized ytsearch query
  const safeMediaUrl = cleanSearchQuery ? '' : validatePublicHttpUrl(mediaUrl);
  const maxBytes = Math.min(250 * 1024 * 1024, Math.max(5 * 1024 * 1024, options?.maxBytes ?? 48 * 1024 * 1024));
  const maxSizeMb = Math.floor(maxBytes / (1024 * 1024));
  const timeoutMs = Math.max(15_000, options?.timeoutMs ?? 150_000);

  const authHeaders = {
    Authorization: `Bearer ${cfg.backendSecret}`,
  };

  const res = await fetch(`${cfg.backendUrl}/download`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders,
    },
    body: JSON.stringify({
      url: safeMediaUrl,
      search_query: cleanSearchQuery || undefined,
      expected_title: options?.expectedTitle?.slice(0, 140) || undefined,
      expected_artist: options?.expectedArtist?.slice(0, 120) || undefined,
      expected_duration_sec:
        typeof options?.expectedDurationSec === 'number' && options.expectedDurationSec > 0
          ? Math.round(options.expectedDurationSec)
          : undefined,
      quality: options?.quality || 'best',
      engine: options?.engine || 'auto',
      max_size_mb: maxSizeMb,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!res.ok) {
    const errText = (await res.text()).slice(0, 200);
    throw new Error(`خطای سرور اوبونتو (HTTP ${res.status}): ${errText}`);
  }

  const json: any = await res.json();
  if (!json?.success || typeof json?.download_url !== 'string') {
    throw new Error('سرور اوبونتو فایل دانلودشده را برنگرداند.');
  }

  // Keep file fetch strictly pinned to the configured backend origin
  const backendOrigin = new URL(cfg.backendUrl).origin;
  const resolvedFileUrl = new URL(json.download_url, `${cfg.backendUrl}/`);
  if (resolvedFileUrl.origin !== backendOrigin || !resolvedFileUrl.pathname.startsWith('/files/')) {
    throw new Error('آدرس فایل بازگشتی از سرور معتبر نیست.');
  }

  const fileRes = await fetch(resolvedFileUrl.toString(), {
    headers: authHeaders,
    signal: AbortSignal.timeout(90_000),
  });
  if (!fileRes.ok) {
    throw new Error(`خطا در دریافت فایل از سرور اوبونتو (HTTP ${fileRes.status}).`);
  }

  const contentLength = Number(fileRes.headers.get('content-length') || '0') || 0;
  if (contentLength > maxBytes) {
    throw new Error(`حجم فایل (${formatFileSize(contentLength)}) بیش از سقف مجاز است.`);
  }

  const bytes = new Uint8Array(await fileRes.arrayBuffer());
  if (bytes.byteLength === 0) {
    throw new Error('فایل دریافتی از سرور خالی بود.');
  }
  if (bytes.byteLength > maxBytes) {
    throw new Error(`حجم فایل (${formatFileSize(bytes.byteLength)}) بیش از سقف مجاز است.`);
  }

  const ext = String(json.ext || String(json.filename || '').split('.').pop() || 'mp4')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '') || 'mp4';
  const mimeType =
    ext === 'mp3'
      ? 'audio/mpeg'
      : ext === 'm4a'
      ? 'audio/mp4'
      : ext === 'zip'
      ? 'application/zip'
      : ext === 'jpg' || ext === 'jpeg'
      ? 'image/jpeg'
      : ext === 'png'
      ? 'image/png'
      : ext === 'webp'
      ? 'image/webp'
      : 'video/mp4';

  const title = String(json.title || 'Downloaded Media').slice(0, 140);
  const uploader = String(json.uploader || 'Ubuntu Server').slice(0, 80);
  const safeBase =
    title
      .replace(/[^a-zA-Z0-9\u0600-\u06FF _-]/g, '')
      .trim()
      .slice(0, 50) || 'media';

  return {
    bytes,
    fileName: `${safeBase}.${ext}`,
    fileSizeBytes: bytes.byteLength,
    fileSizeFormatted: formatFileSize(bytes.byteLength),
    mimeType,
    ext,
    title,
    uploader,
    duration: Number(json.duration || 0) || 0,
    engine: typeof json.engine === 'string' ? json.engine : 'yt-dlp',
  };
}
