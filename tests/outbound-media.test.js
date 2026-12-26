// SPDX-License-Identifier: GPL-3.0-or-later
// Upstream ISC attribution: Copyright (c) 2026 GTAI-1 (original flow-mcp); Copyright (c) 2026 Muntasir Malek (google_flow_on_antigravity). See LICENSES/ISC-flow-mcp.txt and NOTICE.
// Modified 2026-12-10 for agy-gemini-duplex: unit coverage for the outbound-media modules (CDP downloads, ffmpeg GIF conversion & frame extraction, Drive sync, Flow image/video/GIF controls & tile listing, and Flow Music adapters).

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CdpClient, CdpError, normalizeProfilePath } from '../mcp/src/outbound-media/cdp-client.js';
import { convertVideoToGif, extractLastFrame, checkFfmpegAvailable, extractVideoContactSheet } from '../mcp/src/outbound-media/ffmpeg-gif.js';
import { syncFileToDrive, checkGdriveAvailable } from '../mcp/src/outbound-media/gdrive-sync.js';
import { GoogleFlowAdapter } from '../mcp/src/outbound-media/flow-adapter.js';
import { FlowMusicAdapter, resolveMusicCdpPort } from '../mcp/src/outbound-media/flow-music-adapter.js';
import { createCdpFallbackTransport } from '../mcp/src/outbound-gemini/cdp-fallback-transport.js';
import { resolveMediaOutputDir, validateCustomOutputDir, getDefaultConfig } from '../mcp/src/core/config.js';

const MEDIA_SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'mcp', 'src', 'outbound-media');
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'duplex-media-test-'));

after(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

/** @param {string} name */
function tmpDir(name) {
  const dir = path.join(TMP_ROOT, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** Synthetic high-severity secret assembled at runtime (no literal key in source). */
const FAKE_API_KEY = ['sk', 'A'.repeat(30)].join('-');

// ---------------------------------------------------------------------------
// Mock WebSocket + fetch for CdpClient
// ---------------------------------------------------------------------------

class MockWebSocket {
  /** @type {MockWebSocket[]} */
  static instances = [];
  /** @type {(msg: any) => any} */
  static responder = () => ({});

  /** @param {string} url */
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    this.closed = false;
    /** @type {Map<string, Function[]>} */
    this._listeners = new Map();
    MockWebSocket.instances.push(this);
    queueMicrotask(() => {
      this.readyState = 1;
      this._emit('open', {});
    });
  }

  /** @param {string} type @param {Function} fn */
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }

  /** @param {string} type @param {any} event */
  _emit(type, event) {
    for (const fn of [...(this._listeners.get(type) || [])]) fn(event);
  }

  /** @param {string} raw */
  send(raw) {
    const msg = JSON.parse(raw);
    this.sent.push(msg);
    queueMicrotask(() => {
      const result = MockWebSocket.responder(msg);
      this._emit('message', { data: JSON.stringify({ id: msg.id, result }) });
    });
  }

  close() {
    this.closed = true;
    this.readyState = 3;
    this._emit('close', {});
  }
}

/**
 * @param {any[]} targets
 */
function makeFetch(targets) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    const text = String(url).includes('/json/version')
      ? JSON.stringify({ Browser: 'Chrome/130' })
      : String(url).includes('/json/list')
        ? JSON.stringify(targets)
        : JSON.stringify({});
    return { ok: true, status: 200, text: async () => text };
  };
  return { fetchImpl, calls };
}

function makeCdpClient(targets) {
  const { fetchImpl, calls } = makeFetch(targets);
  const client = new CdpClient({
    port: 9333,
    host: '127.0.0.1',
    profileDir: tmpDir('cdp-profile'),
    downloadDir: tmpDir('cdp-downloads'),
    fetchImpl,
    WebSocketImpl: MockWebSocket
  });
  return { client, calls };
}

// ---------------------------------------------------------------------------
// CdpClient
// ---------------------------------------------------------------------------

test('CdpClient discovers a page target via /json/list and runs Runtime.evaluate', async () => {
  MockWebSocket.instances = [];
  MockWebSocket.responder = (msg) =>
    msg.method === 'Runtime.evaluate' ? { result: { type: 'number', value: 2 } } : {};

  const { client, calls } = makeCdpClient([
    { type: 'other', url: 'https://example.com/' },
    { type: 'page', url: 'https://flow.google.com/project/p1?hl=en', webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/page/P1' }
  ]);

  await client.connect({ targetUrlPattern: 'flow.google.com' });
  assert.equal(client.isConnected(), true);
  assert.ok(calls.some((u) => u.includes('/json/list')));
  const ws = MockWebSocket.instances[0];
  assert.equal(ws.url, 'ws://127.0.0.1:9333/devtools/page/P1');
  assert.deepEqual(
    ws.sent.map((m) => m.method).slice(0, 2),
    ['Page.enable', 'Runtime.enable']
  );

  const value = await client.evaluate('1+1');
  assert.equal(value, 2);
  const evalFrame = ws.sent.find((m) => m.method === 'Runtime.evaluate');
  assert.equal(evalFrame.params.expression, '1+1');
  assert.equal(evalFrame.params.returnByValue, true);
  assert.equal(client.status().targetUrl, 'https://flow.google.com/project/p1?hl=en');

  await client.disconnect();
  assert.equal(client.isConnected(), false);
});

test('CdpClient prefers preferUrlPattern tab over an earlier generic match', async () => {
  MockWebSocket.instances = [];
  MockWebSocket.responder = () => ({});
  const { client } = makeCdpClient([
    { type: 'page', url: 'https://flow.google.com/', webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/page/HOME' },
    { type: 'page', url: 'https://flow.google.com/project/abc', webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/page/PROJ' }
  ]);
  await client.connect({ targetUrlPattern: 'flow.google.com', preferUrlPattern: '/project/' });
  assert.equal(MockWebSocket.instances[0].url, 'ws://127.0.0.1:9333/devtools/page/PROJ');
  await client.disconnect();
});

test('CdpClient setDownloadBehavior uses Browser domain with allowAndName', async () => {
  MockWebSocket.instances = [];
  MockWebSocket.responder = () => ({});
  const { client } = makeCdpClient([{ type: 'page', url: 'https://flow.google.com/', webSocketDebuggerUrl: 'ws://x/1' }]);
  await client.connect({});
  const dir = tmpDir('downloads-behavior');
  const res = await client.setDownloadBehavior(dir);
  assert.deepEqual(res, { domain: 'Browser', behavior: 'allowAndName', downloadPath: path.resolve(dir) });
  const frame = MockWebSocket.instances[0].sent.find((m) => m.method === 'Browser.setDownloadBehavior');
  assert.equal(frame.params.behavior, 'allowAndName');
  assert.equal(frame.params.eventsEnabled, true);
  assert.equal(frame.params.downloadPath, path.resolve(dir));
  await client.disconnect();
});

test('CdpClient waitForDownload completes on Browser.downloadWillBegin/downloadProgress with a real file', async () => {
  MockWebSocket.instances = [];
  MockWebSocket.responder = () => ({});
  const { client } = makeCdpClient([{ type: 'page', url: 'https://flow.google.com/', webSocketDebuggerUrl: 'ws://x/2' }]);
  await client.connect({});
  const dir = tmpDir('downloads-complete');

  const promise = client.waitForDownload({
    downloadDir: dir,
    timeoutMs: 8000,
    stallTimeoutMs: 4000,
    triggerFn: async () => {
      fs.writeFileSync(path.join(dir, 'guid-abc'), 'image-bytes');
      await client._handleMessage(
        JSON.stringify({ method: 'Browser.downloadWillBegin', params: { guid: 'guid-abc', suggestedFilename: 'flow.png' } })
      );
      await client._handleMessage(
        JSON.stringify({
          method: 'Browser.downloadProgress',
          params: { guid: 'guid-abc', state: 'completed', receivedBytes: 11, totalBytes: 11 }
        })
      );
    }
  });

  const result = await promise;
  assert.equal(result.localPath, path.join(dir, 'guid-abc'));
  assert.equal(result.guid, 'guid-abc');
  assert.equal(result.suggestedFilename, 'flow.png');
  assert.equal(result.size, 11);
  await client.disconnect();
});

test('CdpClient waitForDownload rejects with DOWNLOAD_CANCELED when Chrome cancels', async () => {
  MockWebSocket.instances = [];
  MockWebSocket.responder = () => ({});
  const { client } = makeCdpClient([{ type: 'page', url: 'https://flow.google.com/', webSocketDebuggerUrl: 'ws://x/3' }]);
  await client.connect({});
  const dir = tmpDir('downloads-canceled');

  const promise = client.waitForDownload({
    downloadDir: dir,
    timeoutMs: 8000,
    stallTimeoutMs: 4000,
    triggerFn: async () => {
      await client._handleMessage(
        JSON.stringify({ method: 'Browser.downloadWillBegin', params: { guid: 'guid-cancel', suggestedFilename: 'nope.mp4' } })
      );
      await client._handleMessage(
        JSON.stringify({ method: 'Browser.downloadProgress', params: { guid: 'guid-cancel', state: 'canceled' } })
      );
    }
  });

  await assert.rejects(promise, (err) => {
    assert.ok(err instanceof CdpError);
    assert.equal(err.code, 'DOWNLOAD_CANCELED');
    assert.equal(err.details.guid, 'guid-cancel');
    return true;
  });
  await client.disconnect();
});

// ---------------------------------------------------------------------------
// CdpClient — profile ownership verification (never hijack the daily Chrome)
// ---------------------------------------------------------------------------

/**
 * fetch stub whose /json/version payload can advertise a browser websocket.
 * @param {any} versionPayload
 * @param {any[]} targets
 */
function makeFetchWithVersion(versionPayload, targets) {
  return async (url) => {
    const text = String(url).includes('/json/version')
      ? JSON.stringify(versionPayload)
      : String(url).includes('/json/list')
        ? JSON.stringify(targets)
        : JSON.stringify({});
    return { ok: true, status: 200, text: async () => text };
  };
}

test('CdpClient refuses to attach when DevToolsActivePort belongs to another port', async () => {
  MockWebSocket.instances = [];
  MockWebSocket.responder = () => ({});
  const profileDir = tmpDir('cdp-profile-port-mismatch');
  fs.writeFileSync(path.join(profileDir, 'DevToolsActivePort'), '9401\n/devtools/browser/other-browser\n');
  const client = new CdpClient({
    port: 9333,
    host: '127.0.0.1',
    profileDir,
    downloadDir: tmpDir('cdp-dl-port-mismatch'),
    fetchImpl: makeFetchWithVersion({ Browser: 'Chrome/130' }, [{ type: 'page', url: 'https://flow.google.com/', webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/page/P9' }]),
    WebSocketImpl: MockWebSocket
  });

  await assert.rejects(client.connect({ targetUrlPattern: 'flow.google.com' }), (err) => {
    assert.ok(err instanceof CdpError);
    assert.equal(err.code, 'CDP_PROFILE_MISMATCH');
    assert.equal(err.details.activePort, 9401);
    assert.equal(err.details.profileDir, path.resolve(profileDir));
    return true;
  });
  assert.equal(client.isConnected(), false);
  assert.equal(MockWebSocket.instances.length, 0, 'must not open a page socket for a foreign browser');
});

test('CdpClient attaches when DevToolsActivePort matches the CDP port', async () => {
  MockWebSocket.instances = [];
  MockWebSocket.responder = () => ({});
  const profileDir = tmpDir('cdp-profile-port-match');
  fs.writeFileSync(path.join(profileDir, 'DevToolsActivePort'), '9333\n/devtools/browser/ours\n');
  const client = new CdpClient({
    port: 9333,
    host: '127.0.0.1',
    profileDir,
    downloadDir: tmpDir('cdp-dl-port-match'),
    fetchImpl: makeFetchWithVersion({ Browser: 'Chrome/130' }, [{ type: 'page', url: 'https://flow.google.com/', webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/page/P1' }]),
    WebSocketImpl: MockWebSocket
  });

  await client.connect({ targetUrlPattern: 'flow.google.com' });
  assert.equal(client.isConnected(), true);
  assert.deepEqual(client.status().profileOwnership, { verified: true, source: 'DevToolsActivePort' });
  await client.disconnect();
});

test('CdpClient refuses to attach when Browser.getBrowserCommandLine reports a foreign --user-data-dir', async () => {
  MockWebSocket.instances = [];
  MockWebSocket.responder = (msg) =>
    msg.method === 'Browser.getBrowserCommandLine'
      ? {
          arguments: [
            'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
            '--user-data-dir=C:\\Users\\someone\\AppData\\Local\\Google\\Chrome\\User Data',
            '--remote-debugging-port=9333'
          ]
        }
      : {};
  const client = new CdpClient({
    port: 9333,
    host: '127.0.0.1',
    profileDir: tmpDir('cdp-profile-cmdline-mismatch'),
    downloadDir: tmpDir('cdp-dl-cmdline-mismatch'),
    fetchImpl: makeFetchWithVersion(
      { Browser: 'Chrome/130', webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/browser/B1' },
      [{ type: 'page', url: 'https://flow.google.com/', webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/page/P1' }]
    ),
    WebSocketImpl: MockWebSocket
  });

  await assert.rejects(client.connect({ targetUrlPattern: 'flow.google.com' }), (err) => {
    assert.equal(err.code, 'CDP_PROFILE_MISMATCH');
    assert.equal(err.details.source, 'Browser.getBrowserCommandLine');
    assert.match(err.message, /--user-data-dir/);
    return true;
  });
  assert.equal(client.isConnected(), false);
  assert.equal(MockWebSocket.instances.length, 1, 'only the throwaway browser socket may be opened');
  assert.equal(MockWebSocket.instances[0].closed, true);
});

test('CdpClient accepts normalized --user-data-dir matches (including case-insensitive Windows paths)', async () => {
  assert.equal(
    normalizeProfilePath('C:\\Users\\TestUser\\AppData\\Local\\Duplex\\Profile\\'),
    normalizeProfilePath('c:/users/testuser/appdata/local/duplex/profile')
  );

  MockWebSocket.instances = [];
  const profileDir = tmpDir('cdp-profile-cmdline-match');
  const resolved = path.resolve(profileDir);
  const equivalentArg = process.platform === 'win32'
    ? resolved.replace(/\//g, '\\').toUpperCase()
    : `${resolved}/./`;
  MockWebSocket.responder = (msg) =>
    msg.method === 'Browser.getBrowserCommandLine' ? { arguments: [`--user-data-dir=${equivalentArg}`] } : {};
  const client = new CdpClient({
    port: 9333,
    host: '127.0.0.1',
    profileDir,
    downloadDir: tmpDir('cdp-dl-cmdline-match'),
    fetchImpl: makeFetchWithVersion(
      { Browser: 'Chrome/130', webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/browser/B2' },
      [{ type: 'page', url: 'https://flow.google.com/', webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/page/P2' }]
    ),
    WebSocketImpl: MockWebSocket
  });

  await client.connect({ targetUrlPattern: 'flow.google.com' });
  assert.equal(client.isConnected(), true);
  assert.equal(client.status().profileOwnership.source, 'Browser.getBrowserCommandLine');
  assert.equal(client.status().profileOwnership.verified, true);
  await client.disconnect();
});

test('CdpClient strict mode refuses to attach when profile ownership cannot be proven', async () => {
  MockWebSocket.instances = [];
  MockWebSocket.responder = () => ({});
  const client = new CdpClient({
    port: 9333,
    host: '127.0.0.1',
    profileDir: tmpDir('cdp-profile-strict'),
    downloadDir: tmpDir('cdp-dl-strict'),
    requireProfileMatch: true,
    fetchImpl: makeFetchWithVersion({ Browser: 'Chrome/130' }, [{ type: 'page', url: 'https://flow.google.com/', webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/page/P3' }]),
    WebSocketImpl: MockWebSocket
  });

  await assert.rejects(client.connect({ targetUrlPattern: 'flow.google.com' }), (err) => {
    assert.equal(err.code, 'CDP_PROFILE_MISMATCH');
    assert.match(err.message, /strict/i);
    return true;
  });
  assert.equal(MockWebSocket.instances.length, 0);
});

test('CdpClient launch args omit --enable-automation and disable background throttling', () => {
  const client = new CdpClient({
    port: 9333,
    host: '127.0.0.1',
    profileDir: tmpDir('cdp-args-profile'),
    downloadDir: tmpDir('cdp-args-downloads')
  });
  const args = client._buildLaunchArgs('https://flow.google.com/?hl=en');

  assert.equal(args.some((arg) => /enable-automation/i.test(arg)), false, 'automation flag must stay hidden');
  assert.ok(args.includes('--disable-backgrounding-occluded-windows'));
  assert.ok(args.includes('--disable-renderer-backgrounding'));
  assert.ok(args.includes('--disable-background-timer-throttling'));
  assert.ok(args.includes(`--user-data-dir=${client.profileDir}`));
  assert.ok(args.includes('--remote-debugging-port=9333'));
  assert.equal(args.at(-1), 'https://flow.google.com/?hl=en');
});

// ---------------------------------------------------------------------------
// ffmpeg-gif
// ---------------------------------------------------------------------------

test('convertVideoToGif clamps fps/width/duration and passes an argv-only palette filter', async () => {
  const calls = [];
  /** @type {any} */
  const execFileImpl = async (file, args, options) => {
    calls.push({ file, args, options });
    return { stdout: '', stderr: '' };
  };

  const outDir = tmpDir('gif-out');
  const outputPath = path.join(outDir, 'clip.gif');
  const result = await convertVideoToGif({
    inputPath: path.join(TMP_ROOT, 'in.mp4'),
    outputPath,
    fps: 999,
    width: 10,
    maxDurationSec: 999,
    ffmpegPath: 'ffmpeg',
    execFileImpl
  });

  assert.equal(result.ok, true);
  assert.equal(result.local_path, path.resolve(outputPath));
  assert.equal(calls.length, 1);
  const { file, args, options } = calls[0];
  assert.equal(file, 'ffmpeg');
  assert.equal(options.shell, false);
  assert.equal(options.windowsHide, true);
  assert.equal(options.timeout, 120000);
  assert.equal(options.maxBuffer, 4 * 1024 * 1024);
  assert.ok(args.includes('-filter_complex'));
  const filter = args[args.indexOf('-filter_complex') + 1];
  assert.equal(
    filter,
    'fps=30,scale=64:-1:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse'
  );
  assert.equal(args[args.indexOf('-t') + 1], '60');
  assert.equal(args[args.indexOf('-i') + 1], path.resolve(TMP_ROOT, 'in.mp4'));
  // Atomic write: ffmpeg targets a same-directory temp file (same volume, same extension)
  // that is only renamed onto the real output after a successful, non-empty result.
  const outArg = args[args.length - 1];
  assert.equal(path.dirname(outArg), path.dirname(path.resolve(outputPath)));
  assert.match(path.basename(outArg), /^clip\.gif\.tmp\.\d+\.\d+\.gif$/);
  assert.notEqual(outArg, path.resolve(outputPath));
});

test('convertVideoToGif returns FFMPEG_NOT_AVAILABLE when the binary is missing', async () => {
  /** @type {any} */
  const execFileImpl = async () => {
    const err = new Error('spawn ffmpeg ENOENT');
    err.code = 'ENOENT';
    throw err;
  };
  const result = await convertVideoToGif({
    inputPath: path.join(TMP_ROOT, 'in.mp4'),
    outputPath: path.join(TMP_ROOT, 'out.gif'),
    execFileImpl
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'FFMPEG_NOT_AVAILABLE');
});

test('extractLastFrame passes argv-only -sseof -0.1 and handles missing ffmpeg', async () => {
  const calls = [];
  const outDir = tmpDir('frame-out');
  const outputPath = path.join(outDir, 'last.png');
  const ok = await extractLastFrame({
    inputPath: path.join(TMP_ROOT, 'in.mp4'),
    outputPath,
    execFileImpl: async (file, args, options) => {
      calls.push({ file, args, options });
      return { stdout: '', stderr: '' };
    }
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.local_path, path.resolve(outputPath));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.shell, false);
  assert.ok(calls[0].args.includes('-sseof'));
  assert.ok(calls[0].args.includes('-0.1'));
  assert.ok(calls[0].args.includes('-frames:v'));

  const missing = await extractLastFrame({
    inputPath: path.join(TMP_ROOT, 'in.mp4'),
    outputPath,
    execFileImpl: async () => {
      const err = new Error('ENOENT');
      err.code = 'ENOENT';
      throw err;
    }
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'FFMPEG_NOT_AVAILABLE');
});

test('checkFfmpegAvailable reports version and missing binary', async () => {
  const ok = await checkFfmpegAvailable({
    execFileImpl: async () => ({ stdout: 'ffmpeg version 7.0.2 Copyright', stderr: '' })
  });
  assert.deepEqual(ok, { available: true, version: 'ffmpeg version 7.0.2 Copyright' });

  const missing = await checkFfmpegAvailable({
    execFileImpl: async () => {
      const err = new Error('not found');
      err.code = 'ENOENT';
      throw err;
    }
  });
  assert.equal(missing.available, false);
  assert.match(missing.error, /not found/i);
});

/** @param {string} dir */
function leftoverTemps(dir) {
  return fs.readdirSync(dir).filter((name) => name.includes('.tmp.'));
}

test('convertVideoToGif writes atomically: the temp file is renamed onto the output on success', async () => {
  const outDir = tmpDir('gif-atomic-ok');
  const outputPath = path.join(outDir, 'atomic.gif');
  const result = await convertVideoToGif({
    inputPath: path.join(TMP_ROOT, 'in.mp4'),
    outputPath,
    execFileImpl: async (file, args) => {
      fs.writeFileSync(args[args.length - 1], 'gif-bytes');
      return { stdout: '', stderr: '' };
    }
  });

  assert.equal(result.ok, true);
  assert.equal(result.local_path, path.resolve(outputPath));
  assert.equal(fs.readFileSync(outputPath, 'utf8'), 'gif-bytes');
  assert.deepEqual(leftoverTemps(outDir), [], 'temp file must be renamed away, never left behind');
});

test('convertVideoToGif leaves no .tmp residue when ffmpeg fails mid-write', async () => {
  const outDir = tmpDir('gif-atomic-fail');
  const outputPath = path.join(outDir, 'broken.gif');
  const result = await convertVideoToGif({
    inputPath: path.join(TMP_ROOT, 'in.mp4'),
    outputPath,
    execFileImpl: async (file, args) => {
      fs.writeFileSync(args[args.length - 1], 'partial');
      throw Object.assign(new Error('ffmpeg exited with code 1'), { stderr: 'Invalid data found when processing input' });
    }
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'FFMPEG_FAILED');
  assert.deepEqual(leftoverTemps(outDir), [], 'failed conversion must not leave a temp file');
  assert.equal(fs.existsSync(outputPath), false, 'a failed conversion must never touch the final path');
});

test('extractVideoContactSheet builds an argv-only 4x2 tile sheet and promotes it atomically', async () => {
  const srcDir = tmpDir('sheet-src');
  const videoPath = path.join(srcDir, 'clip.mp4');
  fs.writeFileSync(videoPath, 'mp4-bytes');
  const outDir = tmpDir('sheet-out');
  const outputPath = path.join(outDir, 'contact.png');
  const calls = [];

  const result = await extractVideoContactSheet(videoPath, outputPath, {
    durationSec: 8,
    execFileImpl: async (file, args, options) => {
      calls.push({ file, args, options });
      fs.writeFileSync(args[args.length - 1], 'png-bytes');
      return { stdout: '', stderr: '' };
    }
  });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.local_path, path.resolve(outputPath));
  assert.equal(result.input_path, path.resolve(videoPath));
  assert.equal(result.frames, 8);
  assert.equal(result.grid, '4x2');

  assert.equal(calls.length, 1);
  const { file, args, options } = calls[0];
  assert.equal(file, 'ffmpeg');
  assert.equal(options.shell, false);
  assert.equal(options.windowsHide, true);
  assert.equal(args[args.indexOf('-i') + 1], path.resolve(videoPath));
  assert.equal(args[args.indexOf('-frames:v') + 1], '1');
  assert.equal(args[args.indexOf('-vf') + 1], 'fps=1,scale=320:-1:flags=lanczos,tile=4x2');
  assert.equal(args.includes('shell'), false);
  assert.ok(args.every((arg) => typeof arg === 'string'));

  assert.equal(fs.readFileSync(outputPath, 'utf8'), 'png-bytes');
  assert.deepEqual(leftoverTemps(outDir), []);
});

test('extractVideoContactSheet degrades to FFMPEG_NOT_FOUND without leaving artifacts', async () => {
  const outDir = tmpDir('sheet-missing');
  const outputPath = path.join(outDir, 'contact.png');
  const result = await extractVideoContactSheet(path.join(TMP_ROOT, 'in.mp4'), outputPath, {
    execFileImpl: async () => {
      const err = new Error('spawn ffmpeg ENOENT');
      err.code = 'ENOENT';
      throw err;
    }
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'FFMPEG_NOT_FOUND');
  assert.match(result.message, /ffmpeg/i);
  assert.deepEqual(leftoverTemps(outDir), []);
  assert.equal(fs.existsSync(outputPath), false);
});

// ---------------------------------------------------------------------------
// gdrive-sync
// ---------------------------------------------------------------------------

test('syncFileToDrive uploads argv-only (shell:false) and returns synced paths', async () => {
  const calls = [];
  /** @type {any} */
  const execFileImpl = async (file, args, options) => {
    calls.push({ file, args, options });
    return { stdout: 'Uploaded clip.gif at drive-file-123', stderr: '' };
  };
  const localPath = path.join(TMP_ROOT, 'clip.gif');
  const result = await syncFileToDrive({ localPath, driveFolder: 'folder-id', execFileImpl });

  assert.deepEqual(result, {
    local_path: path.resolve(localPath),
    drive_path: 'drive-file-123',
    synced: true
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.shell, false);
  assert.deepEqual(calls[0].args, ['upload', '--parent', 'folder-id', path.resolve(localPath)]);
});

test('syncFileToDrive degrades gracefully when gdrive is unavailable', async () => {
  /** @type {any} */
  const execFileImpl = async () => {
    const err = new Error('gdrive not found');
    err.code = 'ENOENT';
    throw err;
  };
  const localPath = path.join(TMP_ROOT, 'clip.gif');
  const result = await syncFileToDrive({ localPath, execFileImpl });
  assert.equal(result.synced, false);
  assert.equal(result.drive_path, null);
  assert.equal(result.local_path, path.resolve(localPath));
  assert.match(result.warning, /not found/i);

  const unconfigured = await syncFileToDrive({
    localPath,
    execFileImpl: async () => ({ stdout: 'no credentials configured', stderr: '' })
  });
  assert.equal(unconfigured.synced, false);
  assert.match(unconfigured.warning, /not configured/i);
});

test('syncFileToDrive rejects shell metacharacters and dash-prefixed driveFolder', async () => {
  const localPath = path.join(TMP_ROOT, 'clip.gif');
  await assert.rejects(syncFileToDrive({ localPath, driveFolder: 'a & calc.exe', execFileImpl: async () => ({}) }), /unsafe characters/);
  await assert.rejects(syncFileToDrive({ localPath, driveFolder: 'x|y', execFileImpl: async () => ({}) }), /unsafe characters/);
  await assert.rejects(syncFileToDrive({ localPath, driveFolder: '--parent', execFileImpl: async () => ({}) }), /unsafe characters/);
});

test('checkGdriveAvailable reports availability and failures', async () => {
  assert.deepEqual(await checkGdriveAvailable({ execFileImpl: async () => ({ stdout: 'gdrive v2', stderr: '' }) }), {
    available: true
  });
  const missing = await checkGdriveAvailable({
    execFileImpl: async () => {
      const err = new Error('ENOENT');
      err.code = 'ENOENT';
      throw err;
    }
  });
  assert.equal(missing.available, false);
  assert.match(missing.error, /gdrive CLI not found/i);
});

test('syncFileToDrive never fabricates a drive_path when the remote id cannot be parsed', async () => {
  const localPath = path.join(TMP_ROOT, 'clip.gif');
  const result = await syncFileToDrive({
    localPath,
    driveFolder: 'folder-id',
    execFileImpl: async () => ({ stdout: 'Upload complete.', stderr: '' })
  });

  assert.equal(result.synced, false);
  assert.equal(result.drive_path, null);
  assert.equal(result.code, 'GDRIVE_REMOTE_ID_UNPARSED');
  assert.equal(result.local_path, path.resolve(localPath));
  assert.match(result.warning, /remote file id/i);
  assert.doesNotMatch(result.warning, /folder-id\/clip\.gif/, 'must not invent folder/filename as a Drive path');
});

test('syncFileToDrive sanitizes returned stderr so local paths and OAuth material never leak', async () => {
  const localPath = path.join(TMP_ROOT, 'clip.gif');
  const result = await syncFileToDrive({
    localPath,
    execFileImpl: async () => ({
      stdout: 'Uploaded clip.gif at drive-abc123',
      stderr: [
        'warning: cached OAuth token at C:\\Users\\PrivateName\\AppData\\token.json',
        'Cookie: __Secure-1PSID=verySecretCookieValue99999'
      ].join('\n')
    })
  });

  assert.equal(result.synced, true);
  assert.equal(result.drive_path, 'drive-abc123');
  assert.ok(typeof result.stderr === 'string' && result.stderr.length > 0, 'stderr must still be reported');
  assert.doesNotMatch(result.stderr, /PrivateName/);
  assert.doesNotMatch(result.stderr, /verySecretCookieValue99999/);
  assert.match(result.stderr, /<LOCAL_HOME>/);
});

test('syncFileToDrive sanitizes CLI error text returned in the degraded warning', async () => {
  const localPath = path.join(TMP_ROOT, 'clip.gif');
  const result = await syncFileToDrive({
    localPath,
    execFileImpl: async () => {
      throw Object.assign(new Error('gdrive upload failed'), {
        stderr: 'error: cannot read C:\\Users\\PrivateName\\secret\\drive-token.json'
      });
    }
  });

  assert.equal(result.synced, false);
  assert.match(result.warning, /gdrive upload failed/i);
  assert.doesNotMatch(result.warning, /PrivateName/);
  assert.match(result.warning, /<LOCAL_HOME>/);
});

// ---------------------------------------------------------------------------
// GoogleFlowAdapter fakes
// ---------------------------------------------------------------------------

function flowConfig(extra = {}) {
  return {
    homeDir: TMP_ROOT,
    cdpPort: 9333,
    outputDir: tmpDir('flow-output'),
    driveFolder: '',
    sendMode: 'review',
    ...extra
  };
}

function baseFlowState(overrides = {}) {
  return {
    url: 'https://flow.google.com/project/p1?hl=en',
    localeOk: true,
    signedIn: true,
    loginRequired: false,
    captcha: false,
    credits: 120,
    tileCount: 2,
    mediaCount: 1,
    inProject: true,
    errorText: '',
    snackbar: '',
    ...overrides
  };
}

/**
 * Fake CDP client whose evaluate() dispatches on the generated expression text.
 * @param {{ state?: any, configured?: any, tiles?: any[], tileIds?: string[] | (() => string[] | null), download?: (opts: any) => any, onStart?: () => void }} opts
 */
function makeFlowCdp(opts = {}) {
  const calls = { connect: 0, evaluate: [], navigate: [], setDownloadBehavior: [], waitForDownload: 0, send: [] };
  const state = opts.state || baseFlowState();
  let mediaCount = state.mediaCount;
  const cdp = {
    calls,
    isConnected: () => true,
    async connect() {
      calls.connect += 1;
      return true;
    },
    async navigate(url) {
      calls.navigate.push(url);
    },
    async setDownloadBehavior(dir) {
      calls.setDownloadBehavior.push(dir);
    },
    async send(method, params = {}) {
      calls.send.push({ method, params });
      if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
      if (method === 'DOM.querySelectorAll') return { nodeIds: [101, 102] };
      return {};
    },
    async waitForDownload(o) {
      calls.waitForDownload += 1;
      if (typeof o.triggerFn === 'function') await o.triggerFn();
      return opts.download ? opts.download(o) : { localPath: path.join(state.outputDir || tmpDir('flow-dl'), 'flow.png') };
    },
    async evaluate(expr) {
      calls.evaluate.push(expr);
      if (expr.includes('flow:tile-ids')) {
        if (typeof opts.tileIds === 'function') return opts.tileIds();
        return Array.isArray(opts.tileIds) ? [...opts.tileIds] : null;
      }
      if (expr.includes('flow-grid-tile-container') && expr.includes('hasVideo')) {
        return opts.tiles || [
          { index: 0, mediaId: 'media-1', kind: 'video', label: 'Shot 1' },
          { index: 1, mediaId: 'media-2', kind: 'image', label: 'Shot 2' }
        ];
      }
      if (expr.includes('DOWNLOAD_MENU_ITEM_MISSING')) return { ok: true };
      if (expr.includes('quotedCredits')) {
        return opts.configured || { ok: true, quotedCredits: 10, warnings: [] };
      }
      if (expr.includes('PROMPT_INJECT_FAILED')) {
        return { ok: true, length: 5 };
      }
      if (expr.includes('Start generation')) {
        mediaCount += 1;
        if (opts.onStart) opts.onStart();
        return { ok: true };
      }
      return { ...state, mediaCount };
    }
  };
  return cdp;
}

function injectedExprs(cdp) {
  return cdp.calls.evaluate.filter((e) => e.includes('PROMPT_INJECT_FAILED') || e.includes('Start generation'));
}

// ---------------------------------------------------------------------------
// GoogleFlowAdapter
// ---------------------------------------------------------------------------

test('GoogleFlowAdapter blocks high-severity secrets in auto mode before touching CDP', async () => {
  const cdp = makeFlowCdp();
  const adapter = new GoogleFlowAdapter({ config: flowConfig(), cdpClient: cdp });
  const result = await adapter.generate({ kind: 'image', prompt: `please leak ${FAKE_API_KEY}`, sendMode: 'auto' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'DLP_BLOCKED');
  assert.ok(result.findings.length >= 1);
  assert.equal(cdp.calls.connect, 0);
  assert.equal(cdp.calls.evaluate.length, 0);
  assert.equal(adapter.jobs.size, 0);
});

test('GoogleFlowAdapter fast-fails LOGIN_REQUIRED without attempting a bypass', async () => {
  const cdp = makeFlowCdp({ state: baseFlowState({ signedIn: false, loginRequired: true }) });
  const adapter = new GoogleFlowAdapter({ config: flowConfig(), cdpClient: cdp });
  const result = await adapter.generate({ kind: 'image', prompt: 'a red fox' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'LOGIN_REQUIRED');
  assert.equal(result.manualActionRequired, true);
  assert.equal(cdp.calls.waitForDownload, 0);
  assert.equal(injectedExprs(cdp).length, 0);
  assert.equal(cdp.calls.navigate.filter((u) => /accounts\.google\.com/.test(u)).length, 0);
});

test('GoogleFlowAdapter fast-fails CAPTCHA_DETECTED without attempting a bypass', async () => {
  const cdp = makeFlowCdp({ state: baseFlowState({ captcha: true }) });
  const adapter = new GoogleFlowAdapter({ config: flowConfig(), cdpClient: cdp });
  const result = await adapter.generate({ kind: 'image', prompt: 'a red fox' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CAPTCHA_DETECTED');
  assert.equal(result.manualActionRequired, true);
  assert.equal(injectedExprs(cdp).length, 0);
});

test('GoogleFlowAdapter enforces CREDIT_LIMIT_EXCEEDED before starting generation', async () => {
  const cdp = makeFlowCdp({ configured: { ok: true, quotedCredits: 250, warnings: [] } });
  const adapter = new GoogleFlowAdapter({ config: flowConfig(), cdpClient: cdp });
  const result = await adapter.generate({ kind: 'video', prompt: 'a waterfall', maxCredits: 100 });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CREDIT_LIMIT_EXCEEDED');
  assert.equal(result.quotedCredits, 250);
  assert.equal(result.maxCredits, 100);
  assert.equal(injectedExprs(cdp).length, 0);
  assert.equal(cdp.calls.waitForDownload, 0);
});

test('GoogleFlowAdapter rejects NaN / Infinity / negative maxCredits with INVALID_MAX_CREDITS before any CDP work', async () => {
  const cdp = makeFlowCdp();
  const adapter = new GoogleFlowAdapter({ config: flowConfig(), cdpClient: cdp });

  const badValues = [
    { maxCredits: Number.NaN },
    { maxCredits: Number.POSITIVE_INFINITY },
    { maxCredits: -1 },
    { maxCredits: Number.NEGATIVE_INFINITY },
    { max_credits: Number.NaN },
    { max_credits: -25 },
    { maxCredits: '50' },
    { maxCredits: true }
  ];

  for (const bad of badValues) {
    const result = await adapter.generate({ kind: 'image', prompt: 'a red fox', ...bad });
    assert.equal(result.ok, false, `expected rejection for ${JSON.stringify(bad)}`);
    assert.equal(result.code, 'INVALID_MAX_CREDITS', `expected INVALID_MAX_CREDITS for ${JSON.stringify(bad)}`);
    assert.match(result.message, /finite, non-negative/i);
  }

  assert.equal(cdp.calls.connect, 0, 'invalid caps must be rejected before touching CDP');
  assert.equal(cdp.calls.evaluate.length, 0);
  assert.equal(adapter.jobs.size, 0);
});

test('GoogleFlowAdapter refuses to submit when max_credits is explicit but no credit quote is readable', async () => {
  const cdp = makeFlowCdp({ configured: { ok: true, quotedCredits: null, warnings: [] } });
  const adapter = new GoogleFlowAdapter({ config: flowConfig(), cdpClient: cdp });

  const result = await adapter.generate({ kind: 'image', prompt: 'a red fox', maxCredits: 50 });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CREDIT_QUOTE_UNAVAILABLE');
  assert.equal(result.maxCredits, 50);
  assert.equal(result.manualActionRequired, true);
  assert.equal(injectedExprs(cdp).length, 0, 'must not inject/start without a verifiable credit cap');
  assert.equal(cdp.calls.waitForDownload, 0);
  assert.equal(adapter.jobs.size, 0);

  // Without an explicit cap the legacy behaviour (warn-free submit) is preserved.
  const implicit = await adapter.generate({ kind: 'image', prompt: 'a red fox' });
  assert.equal(implicit.ok, true);
  assert.equal(adapter.jobs.size, 1);
});

test('GoogleFlowAdapter refuses to submit when the model selection click fails (MODEL_SELECTION_FAILED)', async () => {
  const cdp = makeFlowCdp({
    configured: { ok: true, quotedCredits: 10, warnings: ['model option not found'], selectionFailures: ['model'] }
  });
  const adapter = new GoogleFlowAdapter({ config: flowConfig(), cdpClient: cdp });

  const result = await adapter.generate({ kind: 'video', prompt: 'veo shot', model: 'Veo 3.1 - Fast' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'MODEL_SELECTION_FAILED');
  assert.deepEqual(result.failedOptions, ['model']);
  assert.equal(injectedExprs(cdp).length, 0, 'must not start a generation on an unverified model');
  assert.equal(cdp.calls.waitForDownload, 0);
  assert.equal(adapter.jobs.size, 0);
  assert.match(cdp.calls.evaluate.find((e) => e.includes('quotedCredits')), /"model":"Veo 3.1 - Fast"/);
});

test('GoogleFlowAdapter derives MODEL_SELECTION_FAILED from legacy warnings-only configure payloads', async () => {
  const cdp = makeFlowCdp({ configured: { ok: true, quotedCredits: 10, warnings: ['mode option not found'] } });
  const adapter = new GoogleFlowAdapter({ config: flowConfig(), cdpClient: cdp });
  const result = await adapter.generate({ kind: 'video', prompt: 'veo shot' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'MODEL_SELECTION_FAILED');
  assert.deepEqual(result.failedOptions, ['mode']);
  assert.equal(injectedExprs(cdp).length, 0);
});

test('GoogleFlowAdapter surfaces CDP_PROFILE_MISMATCH instead of a generic disconnect', async () => {
  const cdp = makeFlowCdp();
  cdp.isConnected = () => false;
  cdp.connect = async () => {
    throw new CdpError('CDP_PROFILE_MISMATCH', 'its --user-data-dir is not the isolated profile');
  };
  const adapter = new GoogleFlowAdapter({ config: flowConfig(), cdpClient: cdp });
  const result = await adapter.generate({ kind: 'image', prompt: 'a red fox' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CDP_PROFILE_MISMATCH');
  assert.equal(result.manualActionRequired, true);
  assert.match(result.message, /user-data-dir|isolated profile/i);
  assert.equal(injectedExprs(cdp).length, 0);
});

test('GoogleFlowAdapter pins the download to the new tile via the pre-submit [data-media-id] diff', async () => {
  const outDir = tmpDir('flow-diff');
  const newPath = path.join(outDir, 'new-tile.png');
  fs.writeFileSync(newPath, 'png');

  let ids = ['tile-old-0', 'tile-old-1'];
  const cdp = makeFlowCdp({
    tileIds: () => ids,
    download: () => ({ localPath: newPath }),
    onStart: () => {
      // New artifact lands last; the pre-existing tile stays at index 0.
      ids = ['tile-old-0', 'tile-old-1', 'tile-new-9'];
    }
  });
  const adapter = new GoogleFlowAdapter({ config: flowConfig({ outputDir: outDir }), cdpClient: cdp });

  const gen = await adapter.generate({ kind: 'image', prompt: 'fresh still' });
  assert.equal(gen.ok, true);
  const job = adapter.jobs.get(gen.job_id);
  assert.deepEqual(job.baselineIds, ['tile-old-0', 'tile-old-1']);
  assert.equal(job.baselineKnown, true);
  assert.equal(job.mediaId, null);

  const done = await adapter.wait({ jobId: gen.job_id, timeoutMs: 5000, pollIntervalMs: 50 });
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(job.mediaId, 'tile-new-9');
  assert.equal(done.media_id, 'tile-new-9');

  const downloadExpr = cdp.calls.evaluate.filter((e) => e.includes('DOWNLOAD_MENU_ITEM_MISSING')).pop();
  assert.match(downloadExpr, /"mediaId":"tile-new-9"/, 'download must target the new tile, not tiles[0]');
  assert.doesNotMatch(downloadExpr, /"mediaId":null/);
  assert.ok(done.local_path.endsWith('new-tile.png'));
});

test('GoogleFlowAdapter keeps the legacy tiles[0] fallback when the page exposes no tile ids', async () => {
  const outDir = tmpDir('flow-diff-legacy');
  const fallbackPath = path.join(outDir, 'legacy.png');
  fs.writeFileSync(fallbackPath, 'png');
  const cdp = makeFlowCdp({ download: () => ({ localPath: fallbackPath }) });
  const adapter = new GoogleFlowAdapter({ config: flowConfig({ outputDir: outDir }), cdpClient: cdp });

  const gen = await adapter.generate({ kind: 'image', prompt: 'legacy mock' });
  const job = adapter.jobs.get(gen.job_id);
  assert.equal(job.baselineKnown, false);
  assert.deepEqual(job.baselineIds, []);

  const done = await adapter.wait({ jobId: gen.job_id, timeoutMs: 5000, pollIntervalMs: 50 });
  assert.equal(done.ok, true);
  assert.equal(done.media_id, null);
  const downloadExpr = cdp.calls.evaluate.filter((e) => e.includes('DOWNLOAD_MENU_ITEM_MISSING')).pop();
  assert.match(downloadExpr, /"mediaId":null/);
});

test('GoogleFlowAdapter generate+wait happy path for Nano Banana image', async () => {
  const outDir = tmpDir('flow-image');
  const imagePath = path.join(outDir, 'banana.png');
  fs.writeFileSync(imagePath, 'png');
  const cdp = makeFlowCdp({ download: () => ({ localPath: imagePath }) });
  const adapter = new GoogleFlowAdapter({ config: flowConfig({ outputDir: outDir }), cdpClient: cdp });

  const gen = await adapter.generate({ kind: 'image', prompt: 'nano banana portrait', model: 'Nano Banana' });
  assert.equal(gen.ok, true);
  assert.equal(gen.status, 'generating');
  assert.match(gen.job_id, /^flow-image-/);

  const done = await adapter.wait({ jobId: gen.job_id, timeoutMs: 5000, pollIntervalMs: 500 });
  assert.equal(done.ok, true);
  assert.equal(done.finished, true);
  assert.equal(done.kind, 'image');
  assert.equal(done.local_path, imagePath);
  assert.equal(done.drive_path, null);
  assert.equal(cdp.calls.waitForDownload, 1);
  assert.equal(adapter.jobs.get(gen.job_id).status, 'downloaded');
});

test('GoogleFlowAdapter passes aspectRatio and uploads reference_images / first_frame / last_frame via CDP', async () => {
  const imgDir = tmpDir('flow-refs');
  const ref1 = path.join(imgDir, 'char.png');
  const first = path.join(imgDir, 'first.jpg');
  const last = path.join(imgDir, 'last.webp');
  fs.writeFileSync(ref1, 'png');
  fs.writeFileSync(first, 'jpg');
  fs.writeFileSync(last, 'webp');

  const cdp = makeFlowCdp();
  const adapter = new GoogleFlowAdapter({ config: flowConfig(), cdpClient: cdp });

  const badExt = await adapter.generate({ kind: 'video', prompt: 'test', referenceImages: [path.join(imgDir, 'bad.txt')] });
  assert.equal(badExt.ok, false);
  assert.equal(badExt.code, 'UNSUPPORTED_IMAGE_FORMAT');

  const missingImg = await adapter.generate({ kind: 'video', prompt: 'test', firstFrame: path.join(imgDir, 'missing.png') });
  assert.equal(missingImg.ok, false);
  assert.equal(missingImg.code, 'IMAGE_NOT_FOUND');

  const sensitiveImg = await adapter.generate({ kind: 'video', prompt: 'test', firstFrame: path.join(imgDir, '.env.png') });
  assert.equal(sensitiveImg.ok, false);
  assert.equal(sensitiveImg.code, 'SENSITIVE_IMAGE_PATH');

  const gen = await adapter.generate({
    kind: 'video',
    prompt: 'cinematic pan',
    aspectRatio: '9:16',
    referenceImages: [ref1],
    firstFrame: first,
    lastFrame: last
  });
  assert.equal(gen.ok, true);
  assert.equal(gen.uploaded_images, 3);
  const cfgExpr = cdp.calls.evaluate.find((e) => e.includes('quotedCredits'));
  assert.match(cfgExpr, /"aspectRatio":"9:16"/);
  const setFilesCalls = cdp.calls.send.filter((c) => c.method === 'DOM.setFileInputFiles');
  assert.equal(setFilesCalls.length, 3);
  assert.deepEqual(setFilesCalls[0].params.files, [path.resolve(first)]);
  assert.deepEqual(setFilesCalls[1].params.files, [path.resolve(last)]);
  assert.deepEqual(setFilesCalls[2].params.files, [path.resolve(ref1)]);
});

test('GoogleFlowAdapter chain_from_job_id extracts previous video last frame via frameExtractor', async () => {
  const outDir = tmpDir('flow-chain');
  const clip1 = path.join(outDir, 'clip1.mp4');
  const framePng = path.join(outDir, 'extracted.png');
  fs.writeFileSync(clip1, 'mp4');
  fs.writeFileSync(framePng, 'png');

  const extractCalls = [];
  const cdp = makeFlowCdp({ download: () => ({ localPath: clip1 }) });
  const adapter = new GoogleFlowAdapter({
    config: flowConfig({ outputDir: outDir }),
    cdpClient: cdp,
    frameExtractor: async (args) => {
      extractCalls.push(args);
      return { ok: true, local_path: framePng };
    }
  });

  const missingChain = await adapter.generate({ kind: 'video', prompt: 'next scene', chainFromJobId: 'nonexistent-job' });
  assert.equal(missingChain.ok, false);
  assert.equal(missingChain.code, 'CHAIN_JOB_NOT_FOUND');

  const job1 = await adapter.generate({ kind: 'video', prompt: 'scene 1' });
  assert.equal(job1.ok, true);
  await adapter.wait({ jobId: job1.job_id, timeoutMs: 5000 });

  const job2 = await adapter.generate({ kind: 'video', prompt: 'scene 2', chainFromJobId: job1.job_id });
  assert.equal(job2.ok, true);
  assert.equal(job2.chained_from_job_id, job1.job_id);
  assert.equal(job2.uploaded_images, 1);
  assert.equal(extractCalls.length, 1);
  assert.equal(extractCalls[0].inputPath, clip1);
  const setFiles = cdp.calls.send.filter((c) => c.method === 'DOM.setFileInputFiles');
  assert.deepEqual(setFiles.at(-1).params.files, [framePng]);
});

test('GoogleFlowAdapter control list_tiles and download_existing by mediaId', async () => {
  const outDir = tmpDir('flow-tiles');
  const file2 = path.join(outDir, 'shot2.png');
  fs.writeFileSync(file2, 'png');

  const cdp = makeFlowCdp({
    tiles: [
      { index: 0, mediaId: 'tile-aaa', kind: 'video', label: 'Clip A' },
      { index: 1, mediaId: 'tile-bbb', kind: 'image', label: 'Still B' }
    ],
    download: () => ({ localPath: file2 })
  });
  const adapter = new GoogleFlowAdapter({ config: flowConfig({ outputDir: outDir }), cdpClient: cdp });

  const listed = await adapter.control({ action: 'list_tiles' });
  assert.equal(listed.ok, true);
  assert.equal(listed.action, 'list_tiles');
  assert.equal(listed.count, 2);
  assert.deepEqual(listed.tiles[1], { index: 1, mediaId: 'tile-bbb', kind: 'image', label: 'Still B' });

  const dl = await adapter.control({ action: 'download_existing', mediaId: 'tile-bbb' });
  assert.equal(dl.ok, true);
  assert.equal(dl.media_id, 'tile-bbb');
  assert.equal(dl.local_path, file2);
  const dlExpr = cdp.calls.evaluate.find((e) => e.includes('DOWNLOAD_MENU_ITEM_MISSING'));
  assert.match(dlExpr, /"mediaId":"tile-bbb"/);
});

test('GoogleFlowAdapter generate+wait happy path for Veo video', async () => {
  const outDir = tmpDir('flow-video');
  const videoPath = path.join(outDir, 'veo.mp4');
  fs.writeFileSync(videoPath, 'mp4');
  const cdp = makeFlowCdp({ download: () => ({ localPath: videoPath }) });
  const adapter = new GoogleFlowAdapter({ config: flowConfig({ outputDir: outDir }), cdpClient: cdp });

  const gen = await adapter.generate({ kind: 'video', prompt: 'veo drone shot', resolution: '1080p', durationSec: 8 });
  assert.equal(gen.ok, true);
  const done = await adapter.wait({ jobId: gen.job_id, timeoutMs: 5000 });
  assert.equal(done.ok, true);
  assert.equal(done.kind, 'video');
  assert.equal(done.local_path, videoPath);
});

test('GoogleFlowAdapter GIF path calls injected gifConverter and optional driveSync', async () => {
  const outDir = tmpDir('flow-gif');
  const videoPath = path.join(outDir, 'source.mp4');
  const gifPath = path.join(outDir, 'source.gif');
  fs.writeFileSync(videoPath, 'mp4');
  fs.writeFileSync(gifPath, 'gif');
  const converterCalls = [];
  const driveCalls = [];
  const cdp = makeFlowCdp({ download: () => ({ localPath: videoPath }) });
  const adapter = new GoogleFlowAdapter({
    config: flowConfig({ outputDir: outDir, driveFolder: 'flow-folder' }),
    cdpClient: cdp,
    gifConverter: async (args) => {
      converterCalls.push(args);
      return { ok: true, local_path: gifPath };
    },
    driveSync: async (args) => {
      driveCalls.push(args);
      return { local_path: gifPath, drive_path: 'drive-gif-id' };
    }
  });

  const gen = await adapter.generate({ kind: 'gif', prompt: 'looping fox', syncToDrive: true });
  assert.equal(gen.ok, true);
  const done = await adapter.wait({ jobId: gen.job_id, timeoutMs: 5000 });

  assert.equal(done.ok, true);
  assert.equal(done.kind, 'gif');
  assert.equal(done.local_path, gifPath);
  assert.equal(done.drive_path, 'drive-gif-id');
  assert.equal(converterCalls.length, 1);
  assert.equal(converterCalls[0].inputPath, videoPath);
  assert.equal(converterCalls[0].outputPath, gifPath);
  assert.equal(converterCalls[0].fps, 12);
  assert.equal(converterCalls[0].width, 640);
  assert.equal(converterCalls[0].maxDurationSec, 15);
  assert.deepEqual(driveCalls, [{ localPath: gifPath, driveFolder: 'flow-folder' }]);
});

test('GoogleFlowAdapter circuit breaker: reload at 2 failures, open at 4, reset via control, success resets counter', async () => {
  const cdp = makeFlowCdp({ download: () => ({ ok: false, code: 'DOWNLOAD_FAILED', message: 'tile menu missing' }) });
  const adapter = new GoogleFlowAdapter({ config: flowConfig(), cdpClient: cdp });

  for (let i = 1; i <= 2; i += 1) {
    const gen = await adapter.generate({ kind: 'image', prompt: `attempt ${i}` });
    assert.equal(gen.ok, true);
    const res = await adapter.wait({ jobId: gen.job_id, timeoutMs: 5000 });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'DOWNLOAD_FAILED');
    assert.equal(adapter.consecutiveDownloadFailures, i);
  }
  assert.equal(adapter.downloadCircuitOpen, false);
  assert.ok(cdp.calls.navigate.length >= 1, 'reload expected after 2 consecutive failures');

  for (let i = 3; i <= 4; i += 1) {
    const gen = await adapter.generate({ kind: 'image', prompt: `attempt ${i}` });
    assert.equal(gen.ok, true);
    const res = await adapter.wait({ jobId: gen.job_id, timeoutMs: 5000 });
    assert.equal(res.ok, false);
  }
  assert.equal(adapter.consecutiveDownloadFailures, 4);
  assert.equal(adapter.downloadCircuitOpen, true);

  const guarded = await adapter.generate({ kind: 'image', prompt: 'blocked by breaker' });
  assert.equal(guarded.ok, false);
  assert.equal(guarded.code, 'DOWNLOAD_CIRCUIT_OPEN');
  assert.equal(adapter.jobs.size, 4);

  const reset = await adapter.control({ action: 'reset_breaker' });
  assert.deepEqual(reset, { ok: true, reset: true, consecutiveDownloadFailures: 0, downloadCircuitOpen: false });
  assert.equal(adapter.downloadCircuitOpen, false);

  const failing = makeFlowCdp({ download: () => ({ ok: false, code: 'DOWNLOAD_FAILED', message: 'nope' }) });
  adapter.cdpClient = failing;
  const genFail = await adapter.generate({ kind: 'image', prompt: 'one more failure' });
  await adapter.wait({ jobId: genFail.job_id, timeoutMs: 5000 });
  assert.equal(adapter.consecutiveDownloadFailures, 1);

  const okPath = path.join(tmpDir('flow-recover'), 'ok.png');
  const recovering = makeFlowCdp({ download: () => ({ localPath: okPath }) });
  adapter.cdpClient = recovering;
  const genOk = await adapter.generate({ kind: 'image', prompt: 'recovered' });
  const okRes = await adapter.wait({ jobId: genOk.job_id, timeoutMs: 5000 });
  assert.equal(okRes.ok, true);
  assert.equal(adapter.consecutiveDownloadFailures, 0);
  assert.equal(adapter.downloadCircuitOpen, false);
});

// ---------------------------------------------------------------------------
// FlowMusicAdapter
// ---------------------------------------------------------------------------

function musicConfig(extra = {}) {
  return {
    homeDir: TMP_ROOT,
    cdpPort: 9333,
    outputDir: tmpDir('music-output'),
    driveFolder: '',
    sendMode: 'review',
    ...extra
  };
}

function musicState(overrides = {}) {
  return {
    url: 'https://www.flowmusic.app/',
    signedIn: true,
    loginRequired: false,
    captcha: false,
    hasAudio: true,
    hasDownload: true,
    ...overrides
  };
}

/**
 * @param {{ state?: any, download?: (opts: any) => any }} opts
 */
function makeMusicCdp(opts = {}) {
  const calls = { connect: 0, evaluate: [], navigate: [], setDownloadBehavior: [], waitForDownload: 0 };
  const state = opts.state || musicState();
  const cdp = {
    calls,
    isConnected: () => true,
    async connect() {
      calls.connect += 1;
      return true;
    },
    async navigate(url) {
      calls.navigate.push(url);
    },
    async setDownloadBehavior(dir) {
      calls.setDownloadBehavior.push(dir);
    },
    async waitForDownload(o) {
      calls.waitForDownload += 1;
      if (typeof o.triggerFn === 'function') await o.triggerFn();
      return opts.download ? opts.download(o) : null;
    },
    async evaluate(expr) {
      calls.evaluate.push(expr);
      if (expr.includes('DOWNLOAD_CONTROL_NOT_FOUND')) return { ok: true };
      if (expr.includes('GENERATE_BUTTON_NOT_FOUND')) return { ok: true };
      if (expr.includes('generating')) return { ready: true, generating: false, error: '', loginRequired: false, captcha: false };
      return state;
    }
  };
  return cdp;
}

test('FlowMusicAdapter blocks high-severity secrets in auto mode', async () => {
  const cdp = makeMusicCdp();
  const adapter = new FlowMusicAdapter({ config: musicConfig(), cdpClient: cdp });
  const result = await adapter.generate({ prompt: `sing ${FAKE_API_KEY}`, format: 'mp3', sendMode: 'auto' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'DLP_BLOCKED');
  assert.equal(cdp.calls.connect, 0);
  assert.equal(cdp.calls.evaluate.length, 0);
  assert.equal(adapter.jobs.size, 0);
});

test('FlowMusicAdapter fast-fails LOGIN_REQUIRED', async () => {
  const cdp = makeMusicCdp({ state: musicState({ signedIn: false, loginRequired: true }) });
  const adapter = new FlowMusicAdapter({ config: musicConfig(), cdpClient: cdp });
  const result = await adapter.generate({ prompt: 'lofi beat' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'LOGIN_REQUIRED');
  assert.equal(result.manualActionRequired, true);
  assert.equal(cdp.calls.evaluate.filter((e) => e.includes('GENERATE_BUTTON_NOT_FOUND')).length, 0);
  assert.equal(cdp.calls.waitForDownload, 0);
});

test('FlowMusicAdapter fast-fails CAPTCHA_DETECTED', async () => {
  const cdp = makeMusicCdp({ state: musicState({ captcha: true }) });
  const adapter = new FlowMusicAdapter({ config: musicConfig(), cdpClient: cdp });
  const result = await adapter.generate({ prompt: 'lofi beat' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CAPTCHA_DETECTED');
  assert.equal(result.manualActionRequired, true);
  assert.equal(cdp.calls.waitForDownload, 0);
});

test('FlowMusicAdapter happy path downloads mp3, renames extension, and syncs to Drive', async () => {
  const outDir = tmpDir('music-mp3');
  const rawPath = path.join(outDir, 'track.webm');
  fs.writeFileSync(rawPath, 'audio-bytes');
  const driveCalls = [];
  const cdp = makeMusicCdp({ download: () => ({ localPath: rawPath }) });
  const adapter = new FlowMusicAdapter({
    config: musicConfig({ outputDir: outDir, driveFolder: 'music-folder' }),
    cdpClient: cdp,
    driveSync: async (args) => {
      driveCalls.push(args);
      return { local_path: args.localPath, drive_path: 'music-drive-id' };
    }
  });

  const result = await adapter.generate({ prompt: 'lofi beat', format: 'mp3', syncToDrive: true });
  assert.equal(result.ok, true);
  assert.equal(result.format, 'mp3');
  assert.equal(path.extname(result.local_path), '.mp3');
  assert.equal(fs.existsSync(result.local_path), true);
  assert.equal(result.drive_path, 'music-drive-id');
  assert.equal(driveCalls.length, 1);
  assert.equal(driveCalls[0].driveFolder, 'music-folder');
  assert.equal(driveCalls[0].localPath, result.local_path);
});

test('FlowMusicAdapter happy path keeps wav extension and works without driveSync', async () => {
  const outDir = tmpDir('music-wav');
  const wavPath = path.join(outDir, 'track.wav');
  fs.writeFileSync(wavPath, 'wav-bytes');
  const cdp = makeMusicCdp({ download: () => ({ localPath: wavPath }) });
  const adapter = new FlowMusicAdapter({ config: musicConfig({ outputDir: outDir }), cdpClient: cdp });

  const result = await adapter.generate({ prompt: 'ambient pad', format: 'wav' });
  assert.equal(result.ok, true);
  assert.equal(result.format, 'wav');
  assert.equal(result.local_path, wavPath);
  assert.equal(result.drive_path, null);
  assert.equal(path.extname(result.local_path), '.wav');
});

test('FlowMusicAdapter waits for the SPA prompt box to hydrate before injecting', async () => {
  const outDir = tmpDir('music-hydrate');
  const wavPath = path.join(outDir, 'track.wav');
  fs.writeFileSync(wavPath, 'wav-bytes');
  const cdp = makeMusicCdp({ download: () => ({ localPath: wavPath }) });
  let stateReads = 0;
  const baseEvaluate = cdp.evaluate;
  cdp.evaluate = async (expr) => {
    if (expr.includes('promptReady')) {
      stateReads += 1;
      cdp.calls.evaluate.push(expr);
      return musicState({ docReady: stateReads > 1, promptReady: stateReads > 2 });
    }
    return baseEvaluate(expr);
  };
  const adapter = new FlowMusicAdapter({ config: musicConfig({ outputDir: outDir }), cdpClient: cdp });
  const result = await adapter.generate({ prompt: 'ambient pad', format: 'wav' });
  assert.equal(result.ok, true);
  assert.ok(stateReads >= 3, `expected hydration polling, got ${stateReads} state reads`);
  const genIdx = cdp.calls.evaluate.findIndex((e) => e.includes('GENERATE_BUTTON_NOT_FOUND'));
  const lastStateIdx = cdp.calls.evaluate.map((e) => e.includes('promptReady')).lastIndexOf(true);
  assert.ok(genIdx > lastStateIdx, 'prompt injection must happen after hydration completes');
});

test('CdpClient profile patch marks last exit clean and allows Flow Music downloads', () => {
  const profileDir = tmpDir('cdp-profile-clean-exit');
  fs.mkdirSync(path.join(profileDir, 'Default'), { recursive: true });
  fs.writeFileSync(path.join(profileDir, 'Default', 'Preferences'), JSON.stringify({
    profile: { exit_type: 'Crashed', exited_cleanly: false, name: 'keep-me' }
  }));
  const client = new CdpClient({ homeDir: TMP_ROOT, profileDir, port: 9333 });
  client._patchProfilePreferences(tmpDir('cdp-dl-clean-exit'));
  const prefs = JSON.parse(fs.readFileSync(path.join(profileDir, 'Default', 'Preferences'), 'utf8'));
  assert.equal(prefs.profile.exit_type, 'Normal');
  assert.equal(prefs.profile.exited_cleanly, true);
  assert.equal(prefs.profile.name, 'keep-me');
  assert.equal(prefs.profile.content_settings.exceptions.automatic_downloads['https://www.flowmusic.app:443,*'].setting, 1);
});

test('FlowMusicAdapter uses trusted CDP clicks for Send and the More options -> Download -> MP3 submenu', async () => {
  const outDir = tmpDir('music-trusted');
  const mp3Path = path.join(outDir, 'Warm Vinyl.mp3');
  fs.writeFileSync(mp3Path, 'mp3-bytes');
  const cdp = makeMusicCdp({ download: () => ({ localPath: mp3Path }) });
  const clicks = [];
  const moves = [];
  cdp.clickAt = async (x, y) => { clicks.push([x, y]); };
  cdp.moveMouse = async (x, y) => { moves.push([x, y]); };
  cdp.send = async () => ({});
  const baseEvaluate = cdp.evaluate;
  let genParams = null;
  cdp.evaluate = async (expr) => {
    if (expr.includes('GENERATE_BUTTON_NOT_FOUND')) {
      cdp.calls.evaluate.push(expr);
      genParams = JSON.parse(expr.match(/const P = (\{.*?\});/)[1]);
      return { ok: true, x: 860, y: 617 };
    }
    if (expr.includes('TRACK_MENU_NOT_FOUND')) return { ok: true, title: 'Warm Vinyl', x: 788, y: 311 };
    if (expr.includes('DOWNLOAD_MENU_ITEM_MISSING')) return { ok: true, left: 818, x: 930, y: 400 };
    if (expr.includes('FORMAT_MENU_ITEM_MISSING')) {
      assert.match(expr, /"format":"mp3"/);
      return { ok: true, x: 1100, y: 470 };
    }
    return baseEvaluate(expr);
  };
  const adapter = new FlowMusicAdapter({ config: musicConfig({ outputDir: outDir }), cdpClient: cdp });
  const result = await adapter.generate({ prompt: 'lofi beat', format: 'mp3' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.title, 'Warm Vinyl');
  assert.equal(result.local_path, mp3Path);
  assert.equal(genParams.deferClick, true);
  assert.deepEqual(clicks, [[860, 617], [788, 311], [1100, 470]]);
  assert.ok(moves.length >= 7, 'submenu trigger must be hovered with pointer moves');
});

test('FlowMusicAdapter retries trusted download submenu on transient miss', async () => {
  const outDir = tmpDir('music-trusted-retry');
  const mp3Path = path.join(outDir, 'Retry Track.mp3');
  fs.writeFileSync(mp3Path, 'mp3-bytes');
  const cdp = makeMusicCdp({ download: () => ({ localPath: mp3Path }) });
  cdp.clickAt = async () => {};
  cdp.moveMouse = async () => {};
  cdp.send = async () => ({});
  const baseEvaluate = cdp.evaluate;
  let formatAttempts = 0;
  cdp.evaluate = async (expr) => {
    if (expr.includes('GENERATE_BUTTON_NOT_FOUND')) return { ok: true, x: 860, y: 617 };
    if (expr.includes('TRACK_MENU_NOT_FOUND')) return { ok: true, title: 'Retry Track', x: 788, y: 311 };
    if (expr.includes('DOWNLOAD_MENU_ITEM_MISSING')) return { ok: true, left: 818, x: 930, y: 400 };
    if (expr.includes('FORMAT_MENU_ITEM_MISSING')) {
      formatAttempts += 1;
      if (formatAttempts === 1) return { ok: false, code: 'FORMAT_MENU_ITEM_MISSING' };
      return { ok: true, x: 1100, y: 470 };
    }
    return baseEvaluate(expr);
  };
  const adapter = new FlowMusicAdapter({ config: musicConfig({ outputDir: outDir }), cdpClient: cdp });
  const result = await adapter.generate({ prompt: 'cozy piano', format: 'mp3' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(formatAttempts, 2, 'should retry once after transient FORMAT_MENU_ITEM_MISSING');
  assert.equal(result.title, 'Retry Track');
});

test('FlowMusicAdapter downloadExisting downloads current session track without navigating home', async () => {
  const outDir = tmpDir('music-existing');
  const mp3Path = path.join(outDir, 'Existing Song.mp3');
  fs.writeFileSync(mp3Path, 'mp3-bytes');
  const cdp = makeMusicCdp({
    state: musicState({ url: 'https://www.flowmusic.app/session/abc-123' }),
    download: () => ({ localPath: mp3Path })
  });
  const adapter = new FlowMusicAdapter({ config: musicConfig({ outputDir: outDir }), cdpClient: cdp });
  const result = await adapter.downloadExisting({ format: 'mp3' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.local_path, mp3Path);
  assert.equal(cdp.calls.navigate.length, 0, 'downloadExisting must not navigate away from the session tab');
});

test('FlowMusicAdapter resolves a dedicated musicCdpPort with the documented priority', () => {
  // 4) explicit option beats every config value.
  assert.equal(new FlowMusicAdapter({ config: musicConfig({ cdpPort: 9333, musicCdpPort: 9444 }), musicCdpPort: 9555 }).musicCdpPort, 9555);
  // 3) dedicated config value beats the shared cdpPort.
  assert.equal(new FlowMusicAdapter({ config: musicConfig({ cdpPort: 9333, musicCdpPort: 9444 }) }).musicCdpPort, 9444);
  // 2) shared cdpPort is the fallback.
  assert.equal(new FlowMusicAdapter({ config: musicConfig({ cdpPort: 9777 }) }).musicCdpPort, 9777);
  // 1) library default when nothing usable is configured.
  assert.equal(new FlowMusicAdapter({ config: { homeDir: TMP_ROOT, outputDir: tmpDir('music-port-default') } }).musicCdpPort, 9333);

  // The resolved port actually reaches the CDP client it creates.
  const adapter = new FlowMusicAdapter({ config: musicConfig({ cdpPort: 9333 }), musicCdpPort: 9555 });
  assert.equal(adapter.cdpClient.port, 9555);

  // Invalid/zero overrides fall through instead of producing an unusable port.
  assert.equal(resolveMusicCdpPort({ musicCdpPort: 0, config: { cdpPort: 9777 } }), 9777);
  assert.equal(resolveMusicCdpPort({ musicCdpPort: Number.NaN, config: { musicCdpPort: 9444 } }), 9444);
  assert.equal(resolveMusicCdpPort({}), 9333);
});

test('FlowMusicAdapter rejects NaN / Infinity / negative maxCredits before any CDP work', async () => {
  const cdp = makeMusicCdp();
  const adapter = new FlowMusicAdapter({ config: musicConfig(), cdpClient: cdp });

  const badValues = [
    { maxCredits: Number.NaN },
    { maxCredits: Number.POSITIVE_INFINITY },
    { maxCredits: -1 },
    { max_credits: Number.NEGATIVE_INFINITY },
    { max_credits: -25 },
    { maxCredits: '50' },
    { maxCredits: true }
  ];

  for (const bad of badValues) {
    const result = await adapter.generate({ prompt: 'lofi beat', ...bad });
    assert.equal(result.ok, false, `expected rejection for ${JSON.stringify(bad)}`);
    assert.equal(result.code, 'INVALID_MAX_CREDITS', `expected INVALID_MAX_CREDITS for ${JSON.stringify(bad)}`);
    assert.match(result.message, /finite, non-negative/i);
  }

  assert.equal(cdp.calls.connect, 0, 'invalid caps must be rejected before touching CDP');
  assert.equal(cdp.calls.evaluate.length, 0);
  assert.equal(adapter.jobs.size, 0);
});

test('FlowMusicAdapter enforces CREDIT_LIMIT_EXCEEDED when the quote exceeds maxCredits', async () => {
  const outDir = tmpDir('music-credits');
  const mp3Path = path.join(outDir, 'Capped Song.mp3');
  fs.writeFileSync(mp3Path, 'mp3-bytes');
  const cdp = makeMusicCdp({ download: () => ({ localPath: mp3Path }) });

  const capped = new FlowMusicAdapter({ config: musicConfig({ outputDir: outDir }), cdpClient: cdp, creditQuoter: async () => 25 });
  const over = await capped.generate({ prompt: 'lofi beat', maxCredits: 10 });
  assert.equal(over.ok, false);
  assert.equal(over.code, 'CREDIT_LIMIT_EXCEEDED');
  assert.equal(over.quotedCredits, 25);
  assert.equal(over.maxCredits, 10);
  assert.equal(cdp.calls.connect, 0, 'an over-cap request must never touch the browser');
  assert.equal(capped.jobs.size, 0);

  const within = new FlowMusicAdapter({ config: musicConfig({ outputDir: outDir }), cdpClient: cdp, creditQuoter: async () => 5 });
  const ok = await within.generate({ prompt: 'lofi beat', max_credits: 10 });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.local_path, mp3Path);
  assert.equal('usage' in ok, false, '0-token-tax: music response must never carry ledger fields');
  const ledgerFile = path.join(TMP_ROOT, 'usage-ledger.jsonl');
  assert.equal(fs.existsSync(ledgerFile), true, 'FlowMusicAdapter must silently append to usage-ledger.jsonl');
  const lastLine = fs.readFileSync(ledgerFile, 'utf8').trim().split(/\r?\n/).at(-1);
  const recorded = JSON.parse(String(lastLine));
  assert.equal(recorded.channel, 2);
  assert.equal(recorded.artifacts, 1);
  assert.equal(recorded.creditsSpent, 5);
  assert.equal(recorded.base64AvoidedCount, 1);
  assert.equal(recorded.tool, 'duplex_music_generate');
});

test('FlowMusicAdapter generate auto-launches Flow Music directly when CDP is disconnected', async () => {
  const outDir = tmpDir('music-autolaunch');
  const mp3Path = path.join(outDir, 'Direct Launch.mp3');
  fs.writeFileSync(mp3Path, 'mp3-bytes');
  const cdp = makeMusicCdp({ download: () => ({ localPath: mp3Path }) });
  let connected = false;
  let connectArgs = null;
  cdp.isConnected = () => connected;
  cdp.connect = async (args) => {
    connectArgs = args;
    connected = true;
    cdp.calls.connect += 1;
    return true;
  };
  const adapter = new FlowMusicAdapter({ config: musicConfig({ outputDir: outDir }), cdpClient: cdp });
  const result = await adapter.generate({ prompt: 'warm guitar', format: 'mp3' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(connectArgs?.autoLaunch, true);
  assert.equal(connectArgs?.startUrl, 'https://www.flowmusic.app');
});

// ---------------------------------------------------------------------------
// Media output directory resolution
// ---------------------------------------------------------------------------

test('getDefaultConfig exposes flowOutputDir/flowMusicOutputDir/mediaSubdir', () => {
  const config = getDefaultConfig({ DUPLEX_HOME: TMP_ROOT });
  assert.equal(config.flowOutputDir, '');
  assert.equal(config.flowMusicOutputDir, '');
  assert.equal(config.mediaSubdir, 'agy-duplex-media');

  const fromEnv = getDefaultConfig({
    DUPLEX_HOME: TMP_ROOT,
    DUPLEX_FLOW_OUTPUT_DIR: path.join(TMP_ROOT, 'env-flow'),
    DUPLEX_FLOW_MUSIC_OUTPUT_DIR: path.join(TMP_ROOT, 'env-music'),
    DUPLEX_MEDIA_SUBDIR: 'custom-media'
  });
  assert.equal(fromEnv.flowOutputDir, path.join(TMP_ROOT, 'env-flow'));
  assert.equal(fromEnv.flowMusicOutputDir, path.join(TMP_ROOT, 'env-music'));
  assert.equal(fromEnv.mediaSubdir, 'custom-media');
});

test('validateCustomOutputDir accepts empty/absolute and rejects relative/control chars', () => {
  assert.equal(validateCustomOutputDir(''), '');
  assert.equal(validateCustomOutputDir('   '), '');
  assert.equal(validateCustomOutputDir(undefined), '');
  const abs = path.join(TMP_ROOT, 'manual', 'flow');
  assert.equal(validateCustomOutputDir(abs), path.resolve(abs));
  assert.equal(validateCustomOutputDir(`  ${abs}  `), path.resolve(abs));
  assert.throws(() => validateCustomOutputDir('relative/dir'), /absolute/i);
  assert.throws(() => validateCustomOutputDir(`${abs}\u0000evil`), /control/i);
  assert.throws(() => validateCustomOutputDir(`${abs}\nnewline`), /control/i);
});

test('resolveMediaOutputDir honours four-level priority and follows new workspaces', () => {
  const base = { homeDir: TMP_ROOT, outputDir: path.join(TMP_ROOT, 'legacy-output'), mediaSubdir: 'agy-duplex-media' };
  const workspaceA = path.join(TMP_ROOT, 'project-a');
  const workspaceB = path.join(TMP_ROOT, 'project-b');
  const manualFlow = path.join(TMP_ROOT, 'manual-flow');
  const manualMusic = path.join(TMP_ROOT, 'manual-music');

  // 1) explicit outputDir wins over everything.
  assert.equal(
    resolveMediaOutputDir('flow', { ...base, flowOutputDir: manualFlow }, { outputDir: path.join(TMP_ROOT, 'explicit'), workspaceRoot: workspaceA }),
    path.join(TMP_ROOT, 'explicit')
  );
  // 2) panel-configured directory wins over workspace.
  assert.equal(
    resolveMediaOutputDir('flow', { ...base, flowOutputDir: manualFlow }, { workspaceRoot: workspaceA }),
    manualFlow
  );
  assert.equal(
    resolveMediaOutputDir('music', { ...base, flowMusicOutputDir: manualMusic }, { workspaceRoot: workspaceA }),
    manualMusic
  );
  // 3) workspace auto-follow per channel, switching projects live.
  assert.equal(
    resolveMediaOutputDir('flow', base, { workspaceRoot: workspaceA }),
    path.join(workspaceA, 'agy-duplex-media', 'flow')
  );
  assert.equal(
    resolveMediaOutputDir('music', base, { workspaceRoot: workspaceA }),
    path.join(workspaceA, 'agy-duplex-media', 'music')
  );
  assert.equal(
    resolveMediaOutputDir('flow', base, { workspaceRoot: workspaceB }),
    path.join(workspaceB, 'agy-duplex-media', 'flow')
  );
  assert.equal(
    resolveMediaOutputDir('music', { ...base, mediaSubdir: 'media-x' }, { workspaceRoot: workspaceB }),
    path.join(workspaceB, 'media-x', 'music')
  );
  // 4) legacy fallback keeps older behaviour.
  assert.equal(resolveMediaOutputDir('flow', base), base.outputDir);
  assert.equal(
    resolveMediaOutputDir('music', { homeDir: TMP_ROOT }),
    path.join(TMP_ROOT, 'outputs', 'music')
  );
  // Traversal in mediaSubdir must not escape the workspace root.
  assert.equal(
    resolveMediaOutputDir('flow', { ...base, mediaSubdir: '../escape' }, { workspaceRoot: workspaceA }),
    path.join(workspaceA, 'escape', 'flow')
  );
});

test('Flow/Music adapters route downloads through resolveMediaOutputDir', async () => {
  const workspace = path.join(TMP_ROOT, 'adapter-workspace');
  const flowOut = path.join(workspace, 'agy-duplex-media', 'flow');
  fs.mkdirSync(flowOut, { recursive: true });
  const flowCdp = makeFlowCdp({ download: () => ({ localPath: path.join(flowOut, 'pic.png') }) });
  const flowAdapter = new GoogleFlowAdapter({ config: flowConfig({ flowOutputDir: '' }), cdpClient: flowCdp });
  const flowResult = await flowAdapter.generate({ prompt: 'a cat', workspaceRoot: workspace });
  assert.equal(flowResult.ok, true);
  await flowAdapter.wait({ jobId: flowResult.job_id, timeoutMs: 2000, pollIntervalMs: 50 });
  assert.equal(flowCdp.calls.setDownloadBehavior.at(-1), flowOut);

  const manual = path.join(TMP_ROOT, 'manual-flow-dir');
  const manualCdp = makeFlowCdp({ download: () => ({ localPath: path.join(manual, 'pic.png') }) });
  const manualAdapter = new GoogleFlowAdapter({ config: flowConfig({ flowOutputDir: manual }), cdpClient: manualCdp });
  const manualResult = await manualAdapter.generate({ prompt: 'a dog', workspaceRoot: workspace });
  assert.equal(manualResult.ok, true);
  await manualAdapter.wait({ jobId: manualResult.job_id, timeoutMs: 2000, pollIntervalMs: 50 });
  assert.equal(manualCdp.calls.setDownloadBehavior.at(-1), manual);

  const musicOut = path.join(workspace, 'agy-duplex-media', 'music');
  fs.mkdirSync(musicOut, { recursive: true });
  const trackPath = path.join(musicOut, 'track.mp3');
  fs.writeFileSync(trackPath, 'mp3-bytes');
  const musicCdp = makeMusicCdp({ download: () => ({ localPath: trackPath }) });
  const musicAdapter = new FlowMusicAdapter({ config: musicConfig({ flowMusicOutputDir: '' }), cdpClient: musicCdp });
  const musicResult = await musicAdapter.generate({ prompt: 'calm piano', workspaceRoot: workspace });
  assert.equal(musicResult.ok, true);
  assert.equal(path.dirname(musicResult.local_path), musicOut);
});

// ---------------------------------------------------------------------------
// Header / compliance invariants
// ---------------------------------------------------------------------------

test('all outbound-media modules carry SPDX GPL-3.0-or-later plus upstream ISC attribution', () => {
  const files = ['cdp-client.js', 'ffmpeg-gif.js', 'gdrive-sync.js', 'flow-adapter.js', 'flow-music-adapter.js'];
  for (const name of files) {
    const content = fs.readFileSync(path.join(MEDIA_SRC, name), 'utf8');
    const firstLine = content.split(/\r?\n/, 1)[0];
    assert.match(firstLine, /^\/\/ SPDX-License-Identifier: GPL-3\.0-or-later/, `${name} SPDX header`);
    assert.match(content, /Upstream ISC attribution/, `${name} ISC attribution`);
    assert.ok(content.includes('GTAI-1'), `${name} GTAI-1 attribution`);
    assert.ok(content.includes('Muntasir Malek'), `${name} Muntasir Malek attribution`);
  }
});

test('FlowMusicAdapter and GoogleFlowAdapter stay silent by default (never call Page.bringToFront)', async () => {
  const sendCalls = [];
  const outDir = tmpDir('silent-focus');
  const mp3Path = path.join(outDir, 'silent.mp3');
  fs.writeFileSync(mp3Path, 'mp3-bytes');
  const cdp = makeMusicCdp({ download: () => ({ localPath: mp3Path }) });
  cdp.clickAt = async () => {};
  cdp.moveMouse = async () => {};
  cdp.send = async (method) => { sendCalls.push(method); return {}; };
  const baseEval = cdp.evaluate;
  cdp.evaluate = async (expr) => {
    if (expr.includes('GENERATE_BUTTON_NOT_FOUND')) return { ok: true, x: 10, y: 10 };
    if (expr.includes('TRACK_MENU_NOT_FOUND')) return { ok: true, title: 'Silent', x: 20, y: 20 };
    if (expr.includes('DOWNLOAD_MENU_ITEM_MISSING')) return { ok: true, left: 30, x: 40, y: 40 };
    if (expr.includes('FORMAT_MENU_ITEM_MISSING')) return { ok: true, clicked: true, x: 50, y: 50 };
    return baseEval(expr);
  };
  const adapter = new FlowMusicAdapter({ config: musicConfig({ outputDir: outDir }), cdpClient: cdp });
  const res = await adapter.generate({ prompt: 'quiet breeze', format: 'mp3' });
  assert.equal(res.ok, true);
  assert.equal(sendCalls.includes('Page.bringToFront'), false, 'must not steal OS window focus by default');
});

test('createCdpFallbackTransport falls back to open Gemini CDP tab when WS extension is disconnected', async () => {
  let evalStep = 0;
  const fakeCdp = {
    isConnected: () => false,
    async connect(opts) {
      assert.equal(opts.targetUrlPattern, 'gemini.google.com');
      assert.equal(opts.autoLaunch, false);
      return this;
    },
    async clickAt() {},
    async evaluate(expr) {
      if (expr.includes('SEND_BUTTON_NOT_FOUND')) return { ok: true, x: 100, y: 200 };
      evalStep += 1;
      if (evalStep === 1) return { url: 'https://gemini.google.com/app', captcha: false, loginRequired: false, responseCount: 0, lastResponseText: '', generating: false, imageCount: 0 };
      return { url: 'https://gemini.google.com/app', captcha: false, loginRequired: false, responseCount: 1, lastResponseText: 'Hello from CDP Gemini', generating: false, imageCount: 0 };
    }
  };
  const transport = createCdpFallbackTransport({
    config: { homeDir: TMP_ROOT, outputDir: tmpDir('cdp-gemini'), cdpPort: 9333 },
    cdpClientFactory: () => fakeCdp,
    primaryTransport: {
      async dispatchPrompt() {
        const e = new Error('No extension');
        e.code = 'NO_CLIENT_CONNECTED';
        throw e;
      },
      async dispatchImage() {
        const e = new Error('No extension');
        e.code = 'NO_CLIENT_CONNECTED';
        throw e;
      }
    }
  });
  const reply = await transport.dispatchPrompt({ prompt: 'hi', timeoutMs: 10000 });
  assert.equal(reply.ok, true);
  assert.equal(reply.text, 'Hello from CDP Gemini');
  assert.equal(reply.via, 'cdp-fallback');
});
