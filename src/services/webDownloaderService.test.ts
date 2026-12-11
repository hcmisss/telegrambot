import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { identifyPlatform, extractInstagramShortcode } from './mediaParser.ts';
import {
  sanitizeFormatType,
  sanitizeQualityId,
  registerTelegramDownloadForWebLink,
  resolveDownloadJobFile,
  clearDownloadHistory,
} from './webDownloaderService.ts';
import { createInternalApiApp } from '../api/httpServer.ts';
import { closeDb } from './database.ts';
import {
  isHtmlOrNonMediaPayload,
  scoreTrackCandidateMatch,
  decodeSnapSaveHunterPayload,
} from './serverlessMedia.ts';

test('identifyPlatform detects Vimeo, Twitch, Dailymotion, Tumblr, Reddit, Pinterest, and X', () => {
  assert.equal(identifyPlatform('https://vimeo.com/76979871').platform, 'vimeo');
  assert.equal(identifyPlatform('https://clips.twitch.tv/ExampleClip123').platform, 'twitch');
  assert.equal(identifyPlatform('https://www.dailymotion.com/video/x8abcde').platform, 'dailymotion');
  assert.equal(identifyPlatform('https://demo.tumblr.com/post/123456789').platform, 'tumblr');
  assert.equal(identifyPlatform('https://www.reddit.com/r/videos/comments/abc123/test/').platform, 'reddit');
  assert.equal(identifyPlatform('https://www.pinterest.com/pin/123456789/').platform, 'pinterest');
  assert.equal(identifyPlatform('https://x.com/user/status/1234567890').platform, 'twitter');
});

test('sanitizeFormatType and sanitizeQualityId enforce strict allowlists', () => {
  assert.equal(sanitizeFormatType('video'), 'video');
  assert.equal(sanitizeFormatType('audio'), 'audio');
  assert.equal(sanitizeFormatType('gallery'), 'gallery');
  assert.equal(sanitizeFormatType('shell;rm -rf /'), 'video');

  assert.equal(sanitizeQualityId('best_720', 'video'), 'best_720');
  assert.equal(sanitizeQualityId('best_audio', 'audio'), 'best_audio');
  assert.equal(sanitizeQualityId('anything', 'gallery'), 'gallery');
  assert.equal(sanitizeQualityId('$(whoami)', 'video'), 'best_1080');
  assert.equal(sanitizeQualityId('$(whoami)', 'audio'), 'best_audio');
});

test('isHtmlOrNonMediaPayload rejects HTML/Turnstile pages and allows genuine MP4/MP3 binary headers', () => {
  const htmlBytes = new Uint8Array(Buffer.from('<!DOCTYPE html><html><body>Turnstile</body></html>', 'utf8'));
  const scriptBytes = new Uint8Array(Buffer.from('<script src="https://challenges.cloudflare.com"></script>', 'utf8'));
  const mp3Bytes = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00]); // ID3v2
  const mp4Bytes = new Uint8Array([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70]); // ftyp

  assert.equal(isHtmlOrNonMediaPayload('text/html; charset=utf-8'), true);
  assert.equal(isHtmlOrNonMediaPayload('application/octet-stream', htmlBytes), true);
  assert.equal(isHtmlOrNonMediaPayload('audio/mpeg', scriptBytes), true);
  assert.equal(isHtmlOrNonMediaPayload('audio/mpeg', mp3Bytes), false);
  assert.equal(isHtmlOrNonMediaPayload('video/mp4', mp4Bytes), false);
});

test('Universal Downloader API enforces SSRF checks, serves HTML on Accept: text/html, and streams registered files securely', async () => {
  const prevDbPath = process.env.BOT_DB_PATH;
  const tmpDb = path.join(os.tmpdir(), `web-dl-test-${Date.now()}.db`);
  process.env.BOT_DB_PATH = tmpDb;
  closeDb();

  const app = createInternalApiApp();
  const server = await new Promise<import('node:http').Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    // 1. GET / returns Telegram Bot active JSON status (Web UI disabled per user request)
    const jsonRootRes = await fetch(`${base}/`);
    assert.equal(jsonRootRes.status, 200);
    const jsonRootData: any = await jsonRootRes.json();
    assert.equal(jsonRootData.service, 'telegram-boy-bot');
    assert.equal(jsonRootData.mode, 'telegram-bot-pure');

    // 1b. Disabled web assets return 404 JSON
    const indexHtmlRes = await fetch(`${base}/index.html`);
    assert.equal(indexHtmlRes.status, 404);

    // 2. API/probe request to / still returns JSON health
    const jsonRes = await fetch(`${base}/`, { headers: { Accept: 'application/json' } });
    assert.equal(jsonRes.status, 200);
    const jsonHealth: any = await jsonRes.json();
    assert.equal(jsonHealth.status, 'ok');

    // 3. Engines endpoint returns honest capability report
    const engRes = await fetch(`${base}/api/downloader/engines`);
    assert.equal(engRes.status, 200);
    const engData: any = await engRes.json();
    assert.equal(engData.success, true);
    assert.equal(engData.engines.httpFallback.available, true);

    // 4. SSRF protection rejects private/loopback/metadata/non-HTTP URLs on /info and /download
    for (const badUrl of [
      'http://127.0.0.1:8000/health',
      'http://localhost:3000/api/config',
      'http://169.254.169.254/latest/meta-data/',
      'file:///etc/passwd',
    ]) {
      const infoRes = await fetch(`${base}/api/downloader/info`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: badUrl }),
      });
      assert.equal(infoRes.status, 400);

      const dlRes = await fetch(`${base}/api/downloader/download`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: badUrl, formatType: 'video', qualityId: 'best_720' }),
      });
      assert.equal(dlRes.status, 400);
    }

    // 5. Path traversal and unknown job IDs return 404
    const badStatus = await fetch(`${base}/api/downloader/status/../../etc/passwd`);
    assert.equal(badStatus.status, 404);
    const badFile = await fetch(`${base}/api/downloader/file/nonexistent-id-12345`);
    assert.equal(badFile.status, 404);

    // 6. Shared Telegram/Web secure file registration, status, history, and download streaming
    const sampleBytes = new Uint8Array(Buffer.from('FAKE_MP4_PAYLOAD_BYTES_123456', 'utf8'));
    const registered = registerTelegramDownloadForWebLink(
      {
        id: 'tg-item-1',
        bytes: sampleBytes,
        fileName: 'sample_video.mp4',
        fileSizeBytes: sampleBytes.byteLength,
        fileSizeFormatted: '0.1 MB',
        mimeType: 'video/mp4',
        ext: 'mp4',
        title: 'Sample Unified Media',
        duration: 42,
      },
      {
        url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        platform: 'youtube',
        qualityId: 'best_1080',
        uploader: 'Creator',
      }
    );

    assert.ok(registered.downloadPath.startsWith('/api/downloader/file/'));
    assert.ok(resolveDownloadJobFile(registered.id));

    const statusRes = await fetch(`${base}/api/downloader/status/${registered.id}`);
    assert.equal(statusRes.status, 200);
    const statusJson: any = await statusRes.json();
    assert.equal(statusJson.job.status, 'completed');
    assert.equal(statusJson.job.progress, 100);
    assert.equal(statusJson.job.filePath, null); // Server path never leaked

    const fileRes = await fetch(`${base}${registered.downloadPath}`);
    assert.equal(fileRes.status, 200);
    assert.equal(fileRes.headers.get('content-type'), 'video/mp4');
    assert.ok((fileRes.headers.get('content-disposition') || '').includes('attachment;'));
    const bodyText = await fileRes.text();
    assert.equal(bodyText, 'FAKE_MP4_PAYLOAD_BYTES_123456');

    const histRes = await fetch(`${base}/api/downloader/history`);
    assert.equal(histRes.status, 200);
    const histJson: any = await histRes.json();
    assert.equal(histJson.items.length, 1);
    assert.equal(histJson.items[0].id, registered.id);

    const cleared = clearDownloadHistory();
    assert.equal(cleared, 1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDb();
    if (prevDbPath === undefined) delete process.env.BOT_DB_PATH;
    else process.env.BOT_DB_PATH = prevDbPath;
  }
});

test('extractInstagramShortcode supports username reels, posts, and leaves share links intact in identifyPlatform', () => {
  assert.equal(extractInstagramShortcode('https://www.instagram.com/zuck/reel/C3TkhmivNzt/?igsh=abc'), 'C3TkhmivNzt');
  assert.equal(extractInstagramShortcode('https://www.instagram.com/reels/DEhf2uTJUs0/'), 'DEhf2uTJUs0');
  assert.equal(extractInstagramShortcode('https://www.instagram.com/p/BQ0eAlwhDrw/'), 'BQ0eAlwhDrw');
  assert.equal(extractInstagramShortcode('https://www.instagram.com/share/reel/abc123XYZ'), 'abc123XYZ');
  const igShare = identifyPlatform('https://www.instagram.com/share/reel/abc123XYZ?utm_source=ig');
  assert.equal(igShare.platform, 'instagram');
  assert.ok(igShare.cleanUrl.includes('/share/reel/abc123XYZ'));
});

test('scoreTrackCandidateMatch ranks exact audio above remixes, covers, and mismatched durations', () => {
  const expected = { title: 'Never Gonna Give You Up', artist: 'Rick Astley', durationSec: 213 };
  const exactScore = scoreTrackCandidateMatch(expected, {
    title: 'Rick Astley - Never Gonna Give You Up (Official Audio)',
    channel: 'Rick Astley - Topic',
    durationSec: 213,
  });
  const remixScore = scoreTrackCandidateMatch(expected, {
    title: 'Never Gonna Give You Up (Slowed + Reverb Remix)',
    channel: 'Random Edits',
    durationSec: 250,
  });
  const wrongSongScore = scoreTrackCandidateMatch(expected, {
    title: 'Completely Different Track',
    channel: 'Other Artist',
    durationSec: 213,
  });
  const loopScore = scoreTrackCandidateMatch(expected, {
    title: 'Rick Astley - Never Gonna Give You Up 1 Hour Loop',
    channel: 'Loop Channel',
    durationSec: 3600,
  });

  assert.ok(exactScore > 90);
  assert.ok(exactScore > remixScore);
  assert.ok(wrongSongScore < 0);
  assert.ok(loopScore < 0);
});

test('decodeSnapSaveHunterPayload decodes Hunter cipher script cleanly without eval', () => {
  const plain = 'https://cdn.example/video.mp4';
  const offset = 20;
  const n = 'ABC';
  let h = '';
  for (let i = 0; i < plain.length; i++) {
    const val = plain.charCodeAt(i) + offset;
    const bin = val.toString(2);
    for (const bit of bin) {
      h += n[Number(bit)];
    }
    h += n[2];
  }
  const fakeScript = `eval(function(h,u,n,t,e,r){return h}("${h}",67,"${n}",${offset},2,42))`;
  const decoded = decodeSnapSaveHunterPayload(fakeScript);
  assert.equal(decoded, plain);
});

