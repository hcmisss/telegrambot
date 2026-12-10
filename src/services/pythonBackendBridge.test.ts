import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resolvePythonBackendConfig,
  isPythonBackendConfigured,
  downloadViaPythonBackend,
  parsePythonBackendPairingInput,
  setRuntimePythonBackendConfig,
} from './pythonBackendBridge.ts';

test('resolvePythonBackendConfig accepts local Ubuntu loopback and public HTTPS URLs and rejects invalid schemes', () => {
  const local = resolvePythonBackendConfig({
    backendUrl: 'http://127.0.0.1:8000/',
    backendSecret: 'secret-123',
  });
  assert.equal(local.backendUrl, 'http://127.0.0.1:8000');
  assert.equal(local.backendSecret, 'secret-123');
  assert.equal(isPythonBackendConfigured({ backendUrl: 'http://127.0.0.1:8000', backendSecret: 'secret-123' }), true);

  assert.equal(isPythonBackendConfigured({ backendUrl: 'http://127.0.0.1:8000', backendSecret: '' }), false);
  assert.equal(isPythonBackendConfigured({ backendUrl: 'file:///etc/passwd', backendSecret: 'secret-123' }), false);
  assert.equal(isPythonBackendConfigured({ backendUrl: 'not-a-url', backendSecret: 'secret-123' }), false);
});

test('parsePythonBackendPairingInput parses pipe-delimited and space-delimited Ubuntu pairing codes', () => {
  const pipe = parsePythonBackendPairingInput('http://203.0.113.45:8000/|my-ubuntu-secret-key');
  assert.equal(pipe.valid, true);
  assert.equal(pipe.backendUrl, 'http://203.0.113.45:8000');
  assert.equal(pipe.backendSecret, 'my-ubuntu-secret-key');

  const space = parsePythonBackendPairingInput('https://ubuntu.example.com:8443 superSecret999');
  assert.equal(space.valid, true);
  assert.equal(space.backendUrl, 'https://ubuntu.example.com:8443');
  assert.equal(space.backendSecret, 'superSecret999');

  const bad = parsePythonBackendPairingInput('ftp://203.0.113.45:8000|secret123');
  assert.equal(bad.valid, false);

  setRuntimePythonBackendConfig({ backendUrl: pipe.backendUrl, backendSecret: pipe.backendSecret });
  assert.equal(isPythonBackendConfigured(), true);
  assert.equal(resolvePythonBackendConfig().backendUrl, 'http://203.0.113.45:8000');
  setRuntimePythonBackendConfig(null);
});

test('downloadViaPythonBackend blocks private SSRF target media URLs before making any request', async () => {
  await assert.rejects(
    () =>
      downloadViaPythonBackend('http://127.0.0.1:8000/health', {
        config: {
          backendUrl: 'https://ubuntu-sandbox.example.com',
          backendSecret: 'top-secret',
        },
      }),
    /داخلی/
  );

  await assert.rejects(
    () =>
      downloadViaPythonBackend('http://169.254.169.254/latest/meta-data/', {
        config: {
          backendUrl: 'https://ubuntu-sandbox.example.com',
          backendSecret: 'top-secret',
        },
      }),
    /داخلی/
  );
});

test('FORCE_LOCAL_PYTHON_BACKEND=true prioritizes local env backend over stale runtime DB config', () => {
  const prevForce = process.env.FORCE_LOCAL_PYTHON_BACKEND;
  const prevUrl = process.env.PYTHON_BACKEND_URL;
  const prevSecret = process.env.PYTHON_BACKEND_SECRET;

  try {
    setRuntimePythonBackendConfig({
      backendUrl: 'http://172.20.0.6:8000',
      backendSecret: 'stale-db-secret',
    });
    process.env.FORCE_LOCAL_PYTHON_BACKEND = 'true';
    process.env.PYTHON_BACKEND_URL = 'http://127.0.0.1:8000';
    process.env.PYTHON_BACKEND_SECRET = 'local-ubuntu-secret';

    const resolved = resolvePythonBackendConfig();
    assert.equal(resolved.backendUrl, 'http://127.0.0.1:8000');
    assert.equal(resolved.backendSecret, 'local-ubuntu-secret');
  } finally {
    setRuntimePythonBackendConfig(null);
    if (prevForce === undefined) delete process.env.FORCE_LOCAL_PYTHON_BACKEND;
    else process.env.FORCE_LOCAL_PYTHON_BACKEND = prevForce;
    if (prevUrl === undefined) delete process.env.PYTHON_BACKEND_URL;
    else process.env.PYTHON_BACKEND_URL = prevUrl;
    if (prevSecret === undefined) delete process.env.PYTHON_BACKEND_SECRET;
    else process.env.PYTHON_BACKEND_SECRET = prevSecret;
  }
});

test('downloadViaPythonBackend supports sanitized searchQuery (Spotify MP3) without requiring mediaUrl', async () => {
  const originalFetch = globalThis.fetch;
  let capturedBody: any = null;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/download')) {
      capturedBody = JSON.parse(String(init?.body || '{}'));
      return new Response(
        JSON.stringify({
          success: true,
          download_url: '/files/abc123.mp3',
          filename: 'abc123.mp3',
          ext: 'mp3',
          title: 'Blinding Lights',
          uploader: 'The Weeknd',
          duration: 200,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    if (url.endsWith('/files/abc123.mp3')) {
      return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x03]), {
        status: 200,
        headers: { 'content-type': 'audio/mpeg', 'content-length': '4' },
      });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  try {
    const res = await downloadViaPythonBackend('', {
      quality: 'audio',
      searchQuery: 'The Weeknd - Blinding Lights official audio\n',
      config: {
        backendUrl: 'http://127.0.0.1:8000',
        backendSecret: 'local-secret-123',
      },
    });
    assert.equal(capturedBody.url, '');
    assert.equal(capturedBody.search_query, 'The Weeknd - Blinding Lights official audio');
    assert.equal(capturedBody.quality, 'audio');
    assert.equal(res.ext, 'mp3');
    assert.equal(res.mimeType, 'audio/mpeg');
    assert.equal(res.fileSizeBytes, 4);
    assert.equal(res.title, 'Blinding Lights');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

