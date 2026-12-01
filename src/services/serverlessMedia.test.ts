import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validatePublicHttpUrl,
  extractYouTubeVideoId,
  extractTwitterStatusTarget,
  parseYouTubePlayerResponse,
  parsePreviewMirrorMetaHtml,
  parseHlsPlaylistUrls,
  parseNotubeDownloadLink,
  selectStreamForQuality,
} from './serverlessMedia.ts';
import { identifyPlatform } from './mediaParser.ts';
import worker, { deriveWebhookSecret, timingSafeEqualStr, type WorkerEnv } from '../worker.ts';

test('validatePublicHttpUrl blocks private/loopback/metadata/non-HTTP URLs and allows public HTTPS', () => {
  assert.equal(
    validatePublicHttpUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ'),
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ'
  );
  assert.throws(() => validatePublicHttpUrl('http://127.0.0.1:3000/health'));
  assert.throws(() => validatePublicHttpUrl('http://localhost/admin'));
  assert.throws(() => validatePublicHttpUrl('http://169.254.169.254/latest/meta-data/'));
  assert.throws(() => validatePublicHttpUrl('http://10.0.0.1/internal'));
  assert.throws(() => validatePublicHttpUrl('http://192.168.1.5/'));
  assert.throws(() => validatePublicHttpUrl('file:///etc/passwd'));
  assert.throws(() => validatePublicHttpUrl('javascript:alert(1)'));
});

test('extractYouTubeVideoId parses watch, shorts, youtu.be and rejects non-YouTube URLs', () => {
  assert.equal(extractYouTubeVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(extractYouTubeVideoId('https://youtu.be/dQw4w9WgXcQ?t=10'), 'dQw4w9WgXcQ');
  assert.equal(extractYouTubeVideoId('https://www.youtube.com/shorts/abcDEF12345'), 'abcDEF12345');
  assert.equal(extractYouTubeVideoId('https://www.instagram.com/reel/DZ5hnsPNjRo/'), null);
});

test('extractTwitterStatusTarget parses x.com and twitter.com status links', () => {
  assert.deepEqual(extractTwitterStatusTarget('https://x.com/elonmusk/status/1234567890'), {
    username: 'elonmusk',
    statusId: '1234567890',
  });
  assert.deepEqual(extractTwitterStatusTarget('https://twitter.com/nasa/status/999888777'), {
    username: 'nasa',
    statusId: '999888777',
  });
  assert.equal(extractTwitterStatusTarget('https://example.com/status/123'), null);
});

test('parseYouTubePlayerResponse extracts muxed MP4 video and adaptive M4A audio streams', () => {
  const sampleJson = {
    playabilityStatus: { status: 'OK' },
    videoDetails: {
      title: 'Test Song Official Video',
      author: 'Test Channel',
      lengthSeconds: '213',
      viewCount: '123456',
      thumbnail: { thumbnails: [{ url: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg' }] },
    },
    streamingData: {
      formats: [
        {
          itag: 18,
          height: 360,
          mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"',
          contentLength: '11800000',
          url: 'https://rr1---sn-example.googlevideo.com/videoplayback?itag=18',
        },
      ],
      adaptiveFormats: [
        {
          itag: 140,
          bitrate: 130000,
          mimeType: 'audio/mp4; codecs="mp4a.40.2"',
          contentLength: '3400000',
          url: 'https://rr1---sn-example.googlevideo.com/videoplayback?itag=140',
        },
      ],
    },
  };

  const pkg = parseYouTubePlayerResponse(sampleJson, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'dQw4w9WgXcQ');
  assert.ok(pkg);
  assert.equal(pkg.platform, 'youtube');
  assert.equal(pkg.title, 'Test Song Official Video');
  assert.equal(pkg.streams.length, 2);

  const video = selectStreamForQuality(pkg, 'best_360');
  assert.ok(video);
  assert.equal(video.type, 'video');
  assert.equal(video.ext, 'mp4');
  assert.equal(video.requiresProxyUpload, true);

  const audio = selectStreamForQuality(pkg, 'best_audio');
  assert.ok(audio);
  assert.equal(audio.type, 'audio');
  assert.equal(audio.ext, 'm4a');

  assert.equal(parseYouTubePlayerResponse({ playabilityStatus: { status: 'LOGIN_REQUIRED' } }, 'https://youtu.be/abc12345678', 'abc12345678'), null);
});

test('parsePreviewMirrorMetaHtml resolves relative eeinstagram video URLs and Persian caption', () => {
  const html = `<!doctype html><html><head>
    <meta name="twitter:title" content="@reliefpain2023" />
    <meta property="og:description" content="کپشن فارسی &amp; تست ریلز" />
    <meta property="og:video" content="/videos/DZ5hnsPNjRo/1?audio=1" />
    <meta property="og:image" content="/images/DZ5hnsPNjRo/1" />
  </head><body></body></html>`;

  const parsed = parsePreviewMirrorMetaHtml(html, 'https://www.eeinstagram.com');
  assert.equal(parsed.uploader, '@reliefpain2023');
  assert.equal(parsed.caption, 'کپشن فارسی & تست ریلز');
  assert.deepEqual(parsed.videos, ['https://www.eeinstagram.com/videos/DZ5hnsPNjRo/1?audio=1']);
  assert.deepEqual(parsed.images, ['https://www.eeinstagram.com/images/DZ5hnsPNjRo/1']);
});

test('Cloudflare Worker endpoints enforce health, webhook secret verification, and setup-webhook auth', async () => {
  const env: WorkerEnv = {
    TELEGRAM_BOT_TOKEN: '123456:TEST_TOKEN_VALUE',
    SUPER_ADMIN_ID: '123456789',
    WEBHOOK_SECRET: 'super-strong-test-secret-12345',
  };

  assert.equal(timingSafeEqualStr('abc', 'abc'), true);
  assert.equal(timingSafeEqualStr('abc', 'abd'), false);
  assert.equal(timingSafeEqualStr('abc', 'abcd'), false);

  // GET /health (configured)
  const healthRes = await worker.fetch(new Request('https://bot.example.workers.dev/health'), env);
  assert.equal(healthRes.status, 200);
  const healthJson: any = await healthRes.json();
  assert.equal(healthJson.status, 'ok');
  assert.equal(healthJson.runtime, 'cloudflare-workers');
  assert.equal(healthJson.serverless, true);
  assert.equal(healthJson.configured, true);
  assert.equal(healthJson.hasTelegramToken, true);
  assert.equal(healthJson.hasSuperAdminId, true);
  assert.equal(healthJson.hasWebhookSecret, true);
  assert.deepEqual(healthJson.missingVariables, []);

  // GET /health (unconfigured)
  const unconfRes = await worker.fetch(new Request('https://bot.example.workers.dev/health'), { TELEGRAM_BOT_TOKEN: '' });
  const unconfJson: any = await unconfRes.json();
  assert.equal(unconfJson.configured, false);
  assert.deepEqual(unconfJson.missingVariables, ['TELEGRAM_BOT_TOKEN', 'SUPER_ADMIN_ID', 'WEBHOOK_SECRET']);

  // POST /webhook without secret -> 403
  const unauthWh = await worker.fetch(
    new Request('https://bot.example.workers.dev/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ update_id: 1 }),
    }),
    env
  );
  assert.equal(unauthWh.status, 403);

  // POST /webhook with wrong secret -> 403
  const wrongWh = await worker.fetch(
    new Request('https://bot.example.workers.dev/webhook', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Telegram-Bot-Api-Secret-Token': 'wrong-secret',
      },
      body: JSON.stringify({ update_id: 2 }),
    }),
    env
  );
  assert.equal(wrongWh.status, 403);

  // POST /webhook with valid derived secret -> 200 OK
  const validSecret = await deriveWebhookSecret(env);
  let waitUntilCalled = false;
  const okWh = await worker.fetch(
    new Request('https://bot.example.workers.dev/webhook', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Telegram-Bot-Api-Secret-Token': validSecret,
      },
      body: JSON.stringify({ update_id: 3 }),
    }),
    env,
    {
      waitUntil: (p) => {
        waitUntilCalled = true;
        void p;
      },
    }
  );
  assert.equal(okWh.status, 200);
  assert.equal(waitUntilCalled, true);

  // GET /setup-webhook without valid secret -> 403
  const unauthSetup = await worker.fetch(
    new Request('https://bot.example.workers.dev/setup-webhook?secret=wrong'),
    env
  );
  assert.equal(unauthSetup.status, 403);
});

test('parseHlsPlaylistUrls extracts EXT-X-MAP init segment and media chunks while blocking private URLs', () => {
  const playlist = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-MAP:URI="https://cdn.soundcloud.cloud/init.mp4"
#EXTINF:10.0,
https://cdn.soundcloud.cloud/data000.m4s
#EXTINF:10.0,
http://127.0.0.1/evil.m4s
#EXTINF:10.0,
data001.m4s
`;
  const urls = parseHlsPlaylistUrls(playlist, 'https://cdn.soundcloud.cloud/playlist.m3u8');
  assert.deepEqual(urls, [
    'https://cdn.soundcloud.cloud/init.mp4',
    'https://cdn.soundcloud.cloud/data000.m4s',
    'https://cdn.soundcloud.cloud/data001.m4s',
  ]);
});

test('parseNotubeDownloadLink extracts signed download URL and identifies extended YouTube URLs', () => {
  const html = `<a id="downloadButton" href="https://s60.notube.net/download.php?token=abc123&amp;key=xyz789">Download</a>`;
  assert.equal(parseNotubeDownloadLink(html), 'https://s60.notube.net/download.php?token=abc123&key=xyz789');
  assert.equal(parseNotubeDownloadLink('<html>no link</html>'), null);

  const ytQueryOrder = identifyPlatform('https://m.youtube.com/watch?si=test123&v=_b8X7qknTn8');
  assert.equal(ytQueryOrder.platform, 'youtube');
  assert.equal(ytQueryOrder.cleanUrl, 'https://www.youtube.com/watch?v=_b8X7qknTn8');

  const ytLive = identifyPlatform('https://www.youtube.com/live/jNQXAC9IVRw?feature=share');
  assert.equal(ytLive.platform, 'youtube');
  assert.equal(ytLive.cleanUrl, 'https://www.youtube.com/watch?v=jNQXAC9IVRw');
});

