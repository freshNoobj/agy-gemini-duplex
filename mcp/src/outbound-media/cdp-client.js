// SPDX-License-Identifier: GPL-3.0-or-later
// Upstream ISC attribution: Copyright (c) 2026 GTAI-1 (original flow-mcp); Copyright (c) 2026 Muntasir Malek (google_flow_on_antigravity). See LICENSES/ISC-flow-mcp.txt and NOTICE.
// Modified 2026-12-10 for agy-gemini-duplex: dependency-free CDP client for an isolated Chrome profile, including event-driven download monitoring with stall detection.
// Modified 2026-12-14: verify that the Chrome behind the CDP port owns this isolated profile before attaching, and absorb gemini-web-bot stealth/anti-throttling launch flags.
// @ts-check

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveDuplexHome } from '../core/config.js';

const DEFAULT_PORT = 9333;
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_START_URL = 'https://flow.google.com/?hl=en';
const CDP_HTTP_TIMEOUT_MS = 2000;
const CONNECT_TIMEOUT_MS = 10000;

/** @typedef {{ code: string, details?: Record<string, any> }} CdpErrorInit */

export class CdpError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {Record<string, any>} [details]
   */
  constructor(code, message, details = {}) {
    super(message || code);
    this.name = 'CdpError';
    this.code = code;
    this.details = details;
  }
}

/**
 * @param {string} value
 * @returns {boolean}
 */
function isFile(value) {
  try {
    return fs.statSync(value).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolve a Chrome/Chromium executable without launching anything.
 * Checks DUPLEX_CHROME_PATH first, then platform-specific install locations.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function findChromeExecutable(env = process.env) {
  const candidates = [];
  const override = env.DUPLEX_CHROME_PATH && env.DUPLEX_CHROME_PATH.trim();
  if (override) candidates.push(path.resolve(override));

  if (process.platform === 'win32') {
    const roots = [
      env.ProgramFiles || 'C:\\Program Files',
      env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
      env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
    ];
    for (const root of roots) {
      candidates.push(path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'));
      candidates.push(path.join(root, 'Chromium', 'Application', 'chrome.exe'));
      candidates.push(path.join(root, 'Google', 'Chrome Beta', 'Application', 'chrome.exe'));
    }
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      path.join(os.homedir(), 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome')
    );
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/snap/bin/chromium',
      '/opt/google/chrome/chrome',
      '/usr/local/bin/google-chrome'
    );
  }

  for (const candidate of candidates) {
    if (candidate && isFile(candidate)) return candidate;
  }
  throw new CdpError(
    'CHROME_NOT_FOUND',
    override
      ? `Chrome not found at DUPLEX_CHROME_PATH (${override}) or in standard install locations.`
      : 'Google Chrome or Chromium was not found. Set DUPLEX_CHROME_PATH to the browser executable.',
    { checked: candidates }
  );
}

/**
 * @param {any} value
 * @returns {boolean}
 */
function isThenable(value) {
  return Boolean(value) && typeof value.then === 'function';
}

/**
 * Normalize a Chrome `--user-data-dir` value for ownership comparison.
 * Windows/drive-letter paths are compared case-insensitively, separators are
 * unified, and trailing separators are dropped.
 * @param {string} value
 * @returns {string}
 */
export function normalizeProfilePath(value) {
  let out = String(value || '').trim();
  if (!out) return '';
  if ((out.startsWith('"') && out.endsWith('"')) || (out.startsWith("'") && out.endsWith("'"))) {
    out = out.slice(1, -1).trim();
  }
  out = out.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  const normalized = path.posix.normalize(out);
  const trimmed = normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
  if (/^[a-zA-Z]:\//.test(trimmed)) return trimmed.toLowerCase();
  return trimmed;
}

export class CdpClient {
  /**
   * @param {{
   *   port?: number,
   *   host?: string,
   *   profileDir?: string,
   *   chromePath?: string,
   *   downloadDir?: string,
   *   requireProfileMatch?: boolean,
   *   fetchImpl?: typeof fetch,
   *   WebSocketImpl?: any
   * }} [options]
   */
  constructor(options = {}) {
    const port = Number(options.port ?? DEFAULT_PORT);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new CdpError('INVALID_PORT', `Invalid CDP port: ${options.port}`);
    }
    const host = String(options.host ?? DEFAULT_HOST).trim() || DEFAULT_HOST;
    if (!/^[A-Za-z0-9.:[\]_-]+$/.test(host)) {
      throw new CdpError('INVALID_HOST', `Invalid CDP host: ${host}`);
    }
    const homeDir = resolveDuplexHome();
    this.port = port;
    this.host = host;
    this.profileDir = path.resolve(options.profileDir || path.join(homeDir, 'chrome-profile'));
    this.downloadDir = path.resolve(options.downloadDir || path.join(homeDir, 'downloads'));
    this.chromePath = options.chromePath || '';
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.WebSocketImpl = options.WebSocketImpl || globalThis.WebSocket;
    this.connectTimeoutMs = CONNECT_TIMEOUT_MS;
    // Default is deny-on-evidence: only a positive mismatch blocks attaching. Strict mode
    // additionally refuses when ownership cannot be proven at all.
    this.requireProfileMatch = typeof options.requireProfileMatch === 'boolean'
      ? options.requireProfileMatch
      : /^(?:1|true|yes|on)$/i.test(String(process.env.DUPLEX_CDP_REQUIRE_PROFILE_MATCH || '').trim());
    /** @type {{ verified: boolean, source: string | null, chromeUserDataDir?: string } | null} */
    this._profileOwnership = null;

    /** @type {any} */
    this._ws = null;
    /** @type {any} */
    this._chromeProcess = null;
    /** @type {string} */
    this._targetUrl = '';
    /** @type {any} */
    this._target = null;
    /** @type {number} */
    this._nextId = 0;
    /** @type {Map<number, { resolve: (v: any) => void, reject: (e: any) => void, timer: NodeJS.Timeout, method: string }>} */
    this._pending = new Map();
    /** @type {Map<string, Set<(...args: any[]) => void>>} */
    this._listeners = new Map();
    this._connected = false;
    this._closing = false;
  }

  /**
   * @param {string} eventName
   * @param {(...args: any[]) => void} listener
   * @returns {this}
   */
  on(eventName, listener) {
    if (typeof listener !== 'function') throw new TypeError('listener must be a function');
    if (!this._listeners.has(eventName)) this._listeners.set(eventName, new Set());
    this._listeners.get(eventName).add(listener);
    return this;
  }

  /**
   * @param {string} eventName
   * @param {(...args: any[]) => void} listener
   * @returns {this}
   */
  off(eventName, listener) {
    const set = this._listeners.get(eventName);
    if (set) {
      set.delete(listener);
      if (set.size === 0) this._listeners.delete(eventName);
    }
    return this;
  }

  /**
   * @param {string} eventName
   * @param {any} payload
   */
  _emit(eventName, payload) {
    const set = this._listeners.get(eventName);
    if (!set) return;
    for (const listener of [...set]) {
      try {
        listener(payload);
      } catch {
        // Listener failures must never break the CDP message loop.
      }
    }
  }

  /**
   * @param {string} pathname
   * @param {{ method?: string, timeoutMs?: number }} [options]
   * @returns {Promise<any>}
   */
  async _httpJson(pathname, options = {}) {
    const fetchImpl = this.fetchImpl || globalThis.fetch;
    if (typeof fetchImpl !== 'function') {
      throw new CdpError('FETCH_UNAVAILABLE', 'No fetch implementation is available.');
    }
    const url = `http://${this.host}:${this.port}${pathname}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? CDP_HTTP_TIMEOUT_MS);
    try {
      const res = await fetchImpl(url, { method: options.method || 'GET', signal: controller.signal });
      if (!res || !res.ok) {
        throw new CdpError('CDP_HTTP_ERROR', `CDP endpoint ${pathname} returned HTTP ${res ? res.status : 'unknown'}.`, {
          status: res ? res.status : null,
          url
        });
      }
      const text = await res.text();
      if (!text) return {};
      try {
        return JSON.parse(text);
      } catch {
        throw new CdpError('CDP_HTTP_BAD_JSON', `CDP endpoint ${pathname} returned invalid JSON.`, { url });
      }
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Patch the dedicated profile so downloads never open a Save-As dialog and
   * automatic downloads are allowed.
   * @param {string} downloadDir
   */
  _patchProfilePreferences(downloadDir) {
    const prefsDir = path.join(this.profileDir, 'Default');
    fs.mkdirSync(prefsDir, { recursive: true });
    const prefsFile = path.join(prefsDir, 'Preferences');
    /** @type {Record<string, any>} */
    let prefs = {};
    if (fs.existsSync(prefsFile)) {
      try {
        prefs = JSON.parse(fs.readFileSync(prefsFile, 'utf8'));
      } catch {
        prefs = {};
      }
    }
    prefs.download = {
      ...(prefs.download || {}),
      prompt_for_download: false,
      default_directory: downloadDir,
      directory_upgrade: true
    };
    const profile = { ...(prefs.profile || {}) };
    const contentSettings = { ...(profile.default_content_setting_values || {}) };
    contentSettings.automatic_downloads = 1;
    profile.default_content_setting_values = contentSettings;
    const exceptions = { ...((profile.content_settings && profile.content_settings.exceptions) || {}) };
    const autoDownloads = { ...(exceptions.automatic_downloads || {}) };
    autoDownloads['https://flow.google.com:443,*'] = { setting: 1 };
    autoDownloads['https://www.flowmusic.app:443,*'] = { setting: 1 };
    exceptions.automatic_downloads = autoDownloads;
    profile.content_settings = { ...(profile.content_settings || {}), exceptions };
    // The isolated Chrome is a child of the MCP server, so Antigravity's Job Object kills it whenever the
    // plugin is toggled or the host exits. Mark the last session as clean so Chrome does not show the
    // "Restore pages? Chrome didn't shut down correctly" bubble on the next launch.
    profile.exit_type = 'Normal';
    profile.exited_cleanly = true;
    prefs.profile = profile;
    try {
      fs.writeFileSync(prefsFile, JSON.stringify(prefs), 'utf8');
    } catch {
      // A locked Preferences file is not fatal; CDP download behavior still applies.
    }
  }

  /**
   * Send one browser-level CDP command over a throwaway socket to the browser endpoint
   * (the page target is not used for `Browser.*` ownership questions).
   * Returns null when the endpoint does not expose a browser websocket or the command
   * is unsupported, so callers can fall back to DevToolsActivePort.
   * @param {string} wsUrl
   * @param {string} method
   * @param {Record<string, any>} [params]
   * @param {number} [timeoutMs]
   * @returns {Promise<any>}
   */
  async _sendOnBrowserSocket(wsUrl, method, params = {}, timeoutMs = 2000) {
    const WebSocketCtor = this.WebSocketImpl || globalThis.WebSocket;
    if (!wsUrl || typeof WebSocketCtor !== 'function') return null;
    /** @type {any} */
    let ws;
    try {
      ws = new WebSocketCtor(String(wsUrl));
    } catch {
      return null;
    }
    /** @type {() => void} */
    const closeQuietly = () => {
      try {
        if (ws && typeof ws.close === 'function') ws.close();
      } catch {
        // Already closed.
      }
    };
    return new Promise((resolve) => {
      let settled = false;
      /** @param {any} value */
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        closeQuietly();
        resolve(value);
      };
      const timer = setTimeout(() => finish(null), Math.max(200, Number(timeoutMs) || 2000));
      const onMessage = (/** @type {any} */ raw) => {
        let data = raw;
        try {
          if (data && typeof data === 'object' && 'data' in data) data = data.data;
          if (typeof data !== 'string') return;
          const message = JSON.parse(data);
          if (!message || message.id !== 1) return;
          if (message.error) {
            finish(null);
            return;
          }
          finish(message.result || {});
        } catch {
          // Ignore malformed frames; the timeout still applies.
        }
      };
      const onOpen = () => {
        try {
          ws.send(JSON.stringify({ id: 1, method, params }));
        } catch {
          finish(null);
        }
      };
      const onFailure = () => finish(null);
      const add = (/** @type {string} */ type, /** @type {Function} */ fn) => {
        if (typeof ws.addEventListener === 'function') ws.addEventListener(type, fn);
        else if (typeof ws.on === 'function') ws.on(type, fn);
        else ws[`on${type}`] = fn;
      };
      add('open', onOpen);
      add('message', onMessage);
      add('error', onFailure);
      add('close', onFailure);
    });
  }

  /**
   * Ask the running browser for its own command line and extract `--user-data-dir`.
   * @param {any} version
   * @returns {Promise<string | null>}
   */
  async _readChromeUserDataDir(version) {
    const wsUrl = version && version.webSocketDebuggerUrl ? String(version.webSocketDebuggerUrl) : '';
    if (!wsUrl) return null;
    const result = await this._sendOnBrowserSocket(wsUrl, 'Browser.getBrowserCommandLine');
    const argv = result && Array.isArray(result.arguments) ? result.arguments : [];
    for (const entry of argv) {
      const match = /^--user-data-dir=(.+)$/i.exec(String(entry || '').trim());
      if (match) return match[1];
    }
    return null;
  }

  /**
   * Read `<profileDir>/DevToolsActivePort` (Chrome writes the live debug port there).
   * @returns {{ port: number, wsPath: string } | null}
   */
  _readDevToolsActivePort() {
    try {
      const file = path.join(this.profileDir, 'DevToolsActivePort');
      const text = fs.readFileSync(file, 'utf8');
      const lines = text.split(/\r?\n/);
      const port = Number.parseInt(String(lines[0] || '').trim(), 10);
      if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
      return { port, wsPath: String(lines[1] || '').trim() };
    } catch {
      return null;
    }
  }

  /**
   * Make sure the Chrome listening on this CDP port really owns the isolated profile,
   * so a forgotten daily-driver Chrome on the same port can never be hijacked.
   * Evidence order: `Browser.getBrowserCommandLine` -> `DevToolsActivePort`.
   * Only a positive mismatch (or strict mode) blocks the attach.
   * @param {any} version
   * @returns {Promise<{ verified: boolean, source: string | null, chromeUserDataDir?: string }>}
   */
  async _verifyProfileOwnership(version) {
    let chromeUserDataDir = null;
    try {
      chromeUserDataDir = await this._readChromeUserDataDir(version);
    } catch {
      chromeUserDataDir = null;
    }

    if (chromeUserDataDir) {
      const expected = normalizeProfilePath(this.profileDir);
      const actual = normalizeProfilePath(chromeUserDataDir);
      if (expected && actual && expected !== actual) {
        throw new CdpError(
          'CDP_PROFILE_MISMATCH',
          `Refusing to attach to Chrome on port ${this.port}: its --user-data-dir (${chromeUserDataDir}) is not the isolated profile (${this.profileDir}).`,
          { source: 'Browser.getBrowserCommandLine', chromeUserDataDir, profileDir: this.profileDir, port: this.port }
        );
      }
      this._profileOwnership = { verified: true, source: 'Browser.getBrowserCommandLine', chromeUserDataDir };
      return this._profileOwnership;
    }

    const active = this._readDevToolsActivePort();
    if (active) {
      if (active.port !== this.port) {
        throw new CdpError(
          'CDP_PROFILE_MISMATCH',
          `Refusing to attach to port ${this.port}: the isolated profile ${this.profileDir} is bound to CDP port ${active.port} (DevToolsActivePort), so this port belongs to a different Chrome instance.`,
          { source: 'DevToolsActivePort', activePort: active.port, profileDir: this.profileDir, port: this.port }
        );
      }
      this._profileOwnership = { verified: true, source: 'DevToolsActivePort' };
      return this._profileOwnership;
    }

    if (this.requireProfileMatch) {
      throw new CdpError(
        'CDP_PROFILE_MISMATCH',
        `Refusing to attach to port ${this.port}: could not confirm that this Chrome owns the isolated profile ${this.profileDir} (strict profile verification is enabled).`,
        { source: null, profileDir: this.profileDir, port: this.port }
      );
    }

    this._profileOwnership = { verified: false, source: null };
    return this._profileOwnership;
  }

  /**
   * Build the isolated-Chrome argv. Deliberately omits `--enable-automation` and disables
   * background/occlusion throttling so a covered window still renders generations.
   * @param {string} startUrl
   * @returns {string[]}
   */
  _buildLaunchArgs(startUrl) {
    return [
      `--user-data-dir=${this.profileDir}`,
      `--remote-debugging-port=${this.port}`,
      '--no-first-run',
      '--hide-crash-restore-bubble',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-background-timer-throttling',
      '--mute-audio',
      '--disable-extensions',
      '--window-size=1280,820',
      startUrl
    ];
  }

  /**
   * Launch Chrome with an isolated profile and wait for the CDP endpoint.
   * @param {{ startUrl?: string }} [options]
   * @returns {Promise<{ launched: true, chromePath: string, port: number, profileDir: string, startUrl: string, version: any }>}
   */
  async launchChrome({ startUrl = DEFAULT_START_URL } = {}) {
    const chromePath = this.chromePath || findChromeExecutable();
    this.chromePath = chromePath;
    fs.mkdirSync(this.profileDir, { recursive: true });
    fs.mkdirSync(this.downloadDir, { recursive: true });
    this._patchProfilePreferences(this.downloadDir);

    const args = this._buildLaunchArgs(startUrl);
    const child = spawn(chromePath, args, {
      detached: true,
      stdio: 'ignore',
      shell: false,
      windowsHide: false
    });
    child.unref();
    this._chromeProcess = child;

    let lastError = null;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      try {
        const version = await this._httpJson('/json/version', { timeoutMs: 1500 });
        return {
          launched: true,
          chromePath,
          port: this.port,
          profileDir: this.profileDir,
          startUrl,
          version
        };
      } catch (err) {
        lastError = err;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
    throw new CdpError('CDP_LAUNCH_TIMEOUT', `Chrome started but CDP port ${this.port} never came up.`, {
      chromePath,
      lastError: lastError ? String(/** @type {any} */ (lastError).message || lastError) : null
    });
  }

  /**
   * @param {any} target
   * @param {{ targetUrlPattern?: string | RegExp | ((url: string) => boolean) }} [options]
   * @returns {boolean}
   */
  _matchesTarget(target, options) {
    if (!target || target.type !== 'page' || typeof target.url !== 'string') return false;
    const pattern = options.targetUrlPattern;
    if (pattern === undefined || pattern === null) return true;
    if (pattern instanceof RegExp) return pattern.test(target.url);
    if (typeof pattern === 'function') return Boolean(pattern(target.url));
    return target.url.includes(String(pattern));
  }

  /**
   * Select the best matching page target: prefer one matching `preferUrlPattern`
   * (e.g. an already-open `/project/` or `/session/` tab) before falling back to
   * the first target matching `targetUrlPattern`.
   * @param {any[]} targets
   * @param {{ targetUrlPattern?: string | RegExp | ((url: string) => boolean), preferUrlPattern?: string | RegExp | ((url: string) => boolean) }} options
   * @returns {any}
   */
  _pickTarget(targets, options) {
    if (!Array.isArray(targets)) return undefined;
    const matched = targets.filter((item) => this._matchesTarget(item, options));
    if (matched.length === 0) return undefined;
    if (options && options.preferUrlPattern !== undefined && options.preferUrlPattern !== null) {
      const preferred = matched.find((item) =>
        this._matchesTarget(item, { targetUrlPattern: options.preferUrlPattern })
      );
      if (preferred) return preferred;
    }
    return matched[0];
  }

  /**
   * Connect to a page target over raw CDP WebSocket.
   * @param {{
   *   targetUrlPattern?: string | RegExp | ((url: string) => boolean),
   *   preferUrlPattern?: string | RegExp | ((url: string) => boolean),
   *   startUrl?: string,
   *   autoLaunch?: boolean
   * }} [options]
   * @returns {Promise<this>}
   */
  async connect({ targetUrlPattern, preferUrlPattern, startUrl = DEFAULT_START_URL, autoLaunch = false } = {}) {
    if (this.isConnected()) return this;

    let version = null;
    let launched = false;
    try {
      version = await this._httpJson('/json/version');
    } catch {
      if (!autoLaunch) {
        throw new CdpError('CDP_UNREACHABLE', `Chrome CDP endpoint is not reachable at http://${this.host}:${this.port}.`, {
          port: this.port
        });
      }
      await this.launchChrome({ startUrl });
      launched = true;
    }
    if (!launched) {
      // Never attach to a browser that does not own our isolated profile.
      await this._verifyProfileOwnership(version);
    } else {
      this._profileOwnership = { verified: true, source: 'launchChrome' };
    }

    const matchOptions = { targetUrlPattern, preferUrlPattern };
    let targets = await this._httpJson('/json/list');
    /** @type {any} */
    let target = this._pickTarget(targets, matchOptions);

    if (!target && startUrl) {
      // Newer Chrome builds require PUT for /json/new.
      let created = null;
      try {
        created = await this._httpJson(`/json/new?${encodeURIComponent(startUrl)}`, { method: 'PUT' });
      } catch {
        try {
          created = await this._httpJson(`/json/new?${encodeURIComponent(startUrl)}`, { method: 'GET' });
        } catch {
          created = null;
        }
      }
      if (created && created.webSocketDebuggerUrl) {
        target = created;
      } else {
        targets = await this._httpJson('/json/list');
        target = this._pickTarget(targets, matchOptions);
        if (!target && Array.isArray(targets)) {
          target = targets.find((item) => item && item.type === 'page');
        }
      }
    }

    if (!target || !target.webSocketDebuggerUrl) {
      throw new CdpError('CDP_TARGET_NOT_FOUND', 'No debuggable page target matched the requested pattern.', {
        targetUrlPattern: String(targetUrlPattern || ''),
        startUrl
      });
    }

    await this._openSocket(String(target.webSocketDebuggerUrl));
    this._target = target;
    this._targetUrl = String(target.url || startUrl);

    await this.send('Page.enable');
    await this.send('Runtime.enable');
    return this;
  }

  /**
   * @param {string} wsUrl
   * @returns {Promise<void>}
   */
  async _openSocket(wsUrl) {
    const WebSocketCtor = this.WebSocketImpl || globalThis.WebSocket;
    if (typeof WebSocketCtor !== 'function') {
      throw new CdpError('WEBSOCKET_UNAVAILABLE', 'No WebSocket implementation is available (Node.js 22+ provides a global WebSocket).');
    }

    /** @type {any} */
    let ws;
    try {
      ws = new WebSocketCtor(wsUrl);
    } catch (err) {
      throw new CdpError('CDP_CONNECT_FAILED', `Failed to create CDP WebSocket: ${String(/** @type {any} */ (err).message || err)}`, {
        wsUrl
      });
    }

    const messageHandler = (/** @type {any} */ raw) => {
      void this._handleMessage(raw);
    };
    const closeHandler = () => {
      this._handleSocketClosed();
    };

    await new Promise((resolve, reject) => {
      let settled = false;
      const finish = (/** @type {any} */ err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(undefined);
      };
      const timer = setTimeout(() => {
        finish(new CdpError('CDP_CONNECT_TIMEOUT', `Timed out connecting to CDP WebSocket after ${this.connectTimeoutMs}ms.`, { wsUrl }));
      }, this.connectTimeoutMs);

      const onOpen = () => {
        this._ws = ws;
        this._connected = true;
        this._closing = false;
        finish(null);
      };
      const onError = (/** @type {any} */ event) => {
        const message = event && (event.message || (event.error && event.error.message));
        finish(new CdpError('CDP_CONNECT_FAILED', `CDP WebSocket error: ${message || 'connection failed'}`, { wsUrl }));
      };

      if (typeof ws.addEventListener === 'function') {
        ws.addEventListener('open', onOpen);
        ws.addEventListener('error', onError);
        ws.addEventListener('message', messageHandler);
        ws.addEventListener('close', closeHandler);
      } else if (typeof ws.on === 'function') {
        ws.on('open', onOpen);
        ws.on('error', onError);
        ws.on('message', messageHandler);
        ws.on('close', closeHandler);
      } else {
        ws.onopen = onOpen;
        ws.onerror = onError;
        ws.onmessage = messageHandler;
        ws.onclose = closeHandler;
      }
    });
  }

  /**
   * Feed a raw CDP frame (used by the socket handler and deterministic tests).
   * @param {any} raw
   * @returns {Promise<void>}
   */
  async _handleMessage(raw) {
    let data = raw;
    try {
      if (data && typeof data === 'object' && 'data' in data) data = data.data;
      if (data && typeof data === 'object' && typeof data.text === 'function') data = await data.text();
      if (data instanceof ArrayBuffer) data = Buffer.from(data).toString('utf8');
      else if (ArrayBuffer.isView(data)) data = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
      if (typeof data !== 'string') return;

      let message;
      try {
        message = JSON.parse(data);
      } catch {
        return;
      }
      if (!message || typeof message !== 'object') return;

      if (message.id !== undefined) {
        const pending = this._pending.get(message.id);
        if (!pending) return;
        this._pending.delete(message.id);
        clearTimeout(pending.timer);
        if (message.error) {
          pending.reject(
            new CdpError('CDP_ERROR', message.error.message || `CDP command ${pending.method} failed.`, {
              method: pending.method,
              code: message.error.code,
              data: message.error.data
            })
          );
        } else {
          pending.resolve(message.result || {});
        }
        return;
      }

      if (typeof message.method === 'string') {
        this._emit(message.method, message.params || {});
      }
    } catch {
      // Malformed frames are ignored; the protocol keeps flowing.
    }
  }

  _handleSocketClosed() {
    this._connected = false;
    const pending = [...this._pending.entries()];
    this._pending.clear();
    for (const [, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(new CdpError('CDP_DISCONNECTED', `CDP connection closed before ${entry.method} completed.`));
    }
  }

  /**
   * Send a CDP command and await its result.
   * @param {string} method
   * @param {Record<string, any>} [params]
   * @param {number} [timeoutMs]
   * @returns {Promise<any>}
   */
  send(method, params = {}, timeoutMs = 30000) {
    if (typeof method !== 'string' || !method) {
      return Promise.reject(new CdpError('INVALID_METHOD', 'CDP method must be a non-empty string.'));
    }
    if (!this._ws || !this._connected) {
      return Promise.reject(new CdpError('CDP_NOT_CONNECTED', 'CDP client is not connected. Call connect() first.'));
    }
    const id = ++this._nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this._pending.has(id)) return;
        this._pending.delete(id);
        reject(new CdpError('CDP_TIMEOUT', `CDP command ${method} timed out after ${timeoutMs}ms.`, { method, timeoutMs }));
      }, timeoutMs);
      this._pending.set(id, { resolve, reject, timer, method });
      try {
        this._ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        this._pending.delete(id);
        clearTimeout(timer);
        reject(new CdpError('CDP_SEND_FAILED', `Failed to send CDP command ${method}: ${String(/** @type {any} */ (err).message || err)}`, { method }));
      }
    });
  }

  /**
   * @param {string} expression
   * @param {{ awaitPromise?: boolean, returnByValue?: boolean, timeoutMs?: number }} [options]
   * @returns {Promise<any>}
   */
  async evaluate(expression, { awaitPromise = true, returnByValue = true, timeoutMs = 30000 } = {}) {
    if (typeof expression !== 'string' || !expression.trim()) {
      throw new CdpError('INVALID_EXPRESSION', 'evaluate() requires a non-empty expression string.');
    }
    const response = await this.send(
      'Runtime.evaluate',
      { expression, awaitPromise, returnByValue, userGesture: true },
      timeoutMs
    );
    if (response.exceptionDetails) {
      const details = response.exceptionDetails;
      const description =
        (details.exception && (details.exception.description || details.exception.value)) ||
        details.text ||
        'Runtime.evaluate threw an exception.';
      throw new CdpError('EVALUATION_ERROR', String(description), details);
    }
    if (!response.result) return undefined;
    if (Object.prototype.hasOwnProperty.call(response.result, 'value')) return response.result.value;
    if (response.result.unserializableValue !== undefined) return response.result.unserializableValue;
    return response.result;
  }

  /**
   * Move the pointer to page coordinates using a browser-trusted CDP input event.
   * @param {number} x
   * @param {number} y
   * @returns {Promise<void>}
   */
  async moveMouse(x, y) {
    const px = Number(x);
    const py = Number(y);
    if (!Number.isFinite(px) || !Number.isFinite(py)) return;
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: px, y: py, button: 'none', buttons: 0 });
  }

  /**
   * Perform a browser-trusted left click at page coordinates via CDP Input.dispatchMouseEvent.
   * Required for UI actions (e.g. Google Flow Start generation) that ignore synthetic JS .click().
   * @param {number} x
   * @param {number} y
   * @returns {Promise<void>}
   */
  async clickAt(x, y) {
    const px = Number(x);
    const py = Number(y);
    if (!Number.isFinite(px) || !Number.isFinite(py)) return;
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: px, y: py, button: 'none', buttons: 0 });
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: px, y: py, button: 'left', buttons: 1, clickCount: 1 });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: px, y: py, button: 'left', buttons: 0, clickCount: 1 });
  }

  /**
   * @param {string} url
   * @returns {Promise<any>}
   */
  async navigate(url) {
    let parsed;
    try {
      parsed = new URL(String(url));
    } catch {
      throw new CdpError('INVALID_URL', `Invalid navigation URL: ${url}`);
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new CdpError('INVALID_URL', `Refusing to navigate to non-HTTP(S) URL: ${parsed.protocol}`);
    }
    const result = await this.send('Page.navigate', { url: parsed.toString() });
    this._targetUrl = parsed.toString();
    return result;
  }

  /**
   * Point Chrome's downloads at a directory. Browser domain first, Page fallback.
   * @param {string} downloadPath
   * @returns {Promise<{ domain: 'Browser' | 'Page', behavior: string, downloadPath: string }>}
   */
  async setDownloadBehavior(downloadPath) {
    if (typeof downloadPath !== 'string' || !downloadPath.trim()) {
      throw new CdpError('INVALID_DOWNLOAD_PATH', 'setDownloadBehavior() requires a non-empty downloadPath.');
    }
    const resolved = path.resolve(downloadPath);
    fs.mkdirSync(resolved, { recursive: true });
    try {
      await this.send('Browser.setDownloadBehavior', {
        behavior: 'allowAndName',
        downloadPath: resolved,
        eventsEnabled: true
      });
      return { domain: 'Browser', behavior: 'allowAndName', downloadPath: resolved };
    } catch (browserError) {
      try {
        await this.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: resolved });
        return { domain: 'Page', behavior: 'allow', downloadPath: resolved };
      } catch (pageError) {
        throw new CdpError('DOWNLOAD_BEHAVIOR_FAILED', 'Unable to set download behavior via Browser or Page CDP domains.', {
          browserError: String(/** @type {any} */ (browserError).message || browserError),
          pageError: String(/** @type {any} */ (pageError).message || pageError)
        });
      }
    }
  }

  /**
   * @param {string} dir
   * @returns {string[]}
   */
  _listFiles(dir) {
    try {
      return fs.readdirSync(dir);
    } catch {
      return [];
    }
  }

  /**
   * @param {string} name
   * @returns {string}
   */
  _safeFilename(name) {
    const base = path.basename(String(name || '')).replace(/[\u0000-\u001f]/g, '').trim();
    if (!base || base === '.' || base === '..') return '';
    return base;
  }

  /**
   * @param {string} dir
   * @param {string} candidate
   * @returns {string | null}
   */
  _containedPath(dir, candidate) {
    const resolved = path.resolve(dir, candidate);
    const root = path.resolve(dir);
    if (resolved !== root && !resolved.startsWith(root + path.sep)) return null;
    return resolved;
  }

  /**
   * Wait for one download, tracking Browser.downloadWillBegin / Browser.downloadProgress
   * plus disk state so a silent (event-less) fallback still completes.
   * @param {{
   *   downloadDir?: string,
   *   timeoutMs?: number,
   *   stallTimeoutMs?: number,
   *   triggerFn?: () => any
   * }} [options]
   * @returns {Promise<{ localPath: string, guid: string | null, suggestedFilename: string, size: number }>}
   */
  async waitForDownload({ downloadDir, timeoutMs = 120000, stallTimeoutMs = 25000, triggerFn } = {}) {
    const dir = path.resolve(downloadDir || this.downloadDir);
    fs.mkdirSync(dir, { recursive: true });
    const totalMs = Math.max(1000, Number(timeoutMs) || 120000);
    const stallMs = Math.max(500, Math.min(Number(stallTimeoutMs) || 25000, totalMs));

    const before = new Set(this._listFiles(dir));
    await this.setDownloadBehavior(dir);

    return new Promise((resolve, reject) => {
      let settled = false;
      /** @type {any} */
      let record = null;
      let lastActivity = Date.now();
      /** @type {Map<string, number>} */
      const sizeHistory = new Map();

      const cleanup = () => {
        clearTimeout(totalTimer);
        clearInterval(stallTimer);
        this.off('Browser.downloadWillBegin', onBegin);
        this.off('Browser.downloadProgress', onProgress);
      };

      /** @param {any} err */
      const fail = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      /**
       * @param {string} filePath
       * @param {any} source
       */
      const complete = async (filePath, source) => {
        if (settled) return;
        let lastSize = -1;
        let stableCount = 0;
        for (let attempt = 0; attempt < 100; attempt += 1) {
          let stat = null;
          try {
            stat = fs.statSync(filePath);
          } catch {
            stat = null;
          }
          if (stat && stat.isFile() && stat.size > 0) {
            if (stat.size === lastSize) stableCount += 1;
            else {
              lastSize = stat.size;
              stableCount = 0;
            }
            if (stableCount >= 1) {
              if (settled) return;
              settled = true;
              cleanup();
              resolve({
                localPath: filePath,
                guid: source && source.guid ? String(source.guid) : null,
                suggestedFilename: this._safeFilename(source && source.suggestedFilename) || path.basename(filePath),
                size: stat.size
              });
              return;
            }
          }
          await new Promise((r) => setTimeout(r, 150));
        }
        fail(
          new CdpError('DOWNLOAD_FILE_MISSING', 'Download completed but no stable non-zero file appeared on disk.', {
            downloadDir: dir,
            expected: path.basename(filePath)
          })
        );
      };

      /**
       * @param {any} source
       */
      const resolveCandidate = (source) => {
        const candidates = [];
        if (source && source.guid) candidates.push(String(source.guid));
        if (source && source.suggestedFilename) {
          const safe = this._safeFilename(source.suggestedFilename);
          if (safe) candidates.push(safe);
        }
        for (const name of candidates) {
          const filePath = this._containedPath(dir, name);
          if (filePath && isFile(filePath)) {
            void complete(filePath, source);
            return true;
          }
        }
        return false;
      };

      const onBegin = (/** @type {any} */ event) => {
        if (settled) return;
        lastActivity = Date.now();
        record = {
          guid: event && event.guid ? String(event.guid) : '',
          suggestedFilename: event && event.suggestedFilename ? String(event.suggestedFilename) : '',
          state: 'inProgress',
          receivedBytes: 0,
          totalBytes: 0
        };
      };

      const onProgress = (/** @type {any} */ event) => {
        if (settled || !event) return;
        lastActivity = Date.now();
        if (!record || (event.guid && record.guid !== String(event.guid))) {
          record = {
            guid: event.guid ? String(event.guid) : '',
            suggestedFilename: '',
            state: 'inProgress',
            receivedBytes: 0,
            totalBytes: 0
          };
        }
        record.state = event.state || record.state;
        if (typeof event.receivedBytes === 'number') record.receivedBytes = event.receivedBytes;
        if (typeof event.totalBytes === 'number') record.totalBytes = event.totalBytes;
        if (event.state === 'canceled') {
          fail(new CdpError('DOWNLOAD_CANCELED', 'Chrome reported the download as canceled.', { guid: record.guid }));
          return;
        }
        if (event.state === 'completed') {
          if (!resolveCandidate(record)) {
            // allowAndName may expose the file under the GUID only after a tick.
            setTimeout(() => {
              if (!settled && !resolveCandidate(record)) {
                fail(new CdpError('DOWNLOAD_FILE_MISSING', 'Download completed but its file was not found on disk.', { downloadDir: dir, guid: record.guid }));
              }
            }, 750);
          }
        }
      };

      const totalTimer = setTimeout(() => {
        fail(new CdpError('DOWNLOAD_TIMEOUT', `Download did not finish within ${totalMs}ms.`, { downloadDir: dir, guid: record && record.guid }));
      }, totalMs);

      const stallTimer = setInterval(() => {
        if (settled) return;
        const now = Date.now();
        if (now - lastActivity > stallMs) {
          fail(
            new CdpError('DOWNLOAD_STALLED', `Download stalled: no progress for ${stallMs}ms.`, {
              downloadDir: dir,
              guid: record && record.guid
            })
          );
          return;
        }
        if (!record) {
          // Event-less fallback: detect a newly arrived file and require two stable size reads.
          const fresh = this._listFiles(dir).filter((name) => !before.has(name));
          for (const name of fresh) {
            const filePath = this._containedPath(dir, name);
            if (!filePath) continue;
            let size = 0;
            try {
              const stat = fs.statSync(filePath);
              if (!stat.isFile()) continue;
              size = stat.size;
            } catch {
              continue;
            }
            if (size <= 0) continue;
            if (sizeHistory.get(name) === size) {
              void complete(filePath, { guid: name, suggestedFilename: name });
              return;
            }
            sizeHistory.set(name, size);
          }
        }
      }, 500);

      this.on('Browser.downloadWillBegin', onBegin);
      this.on('Browser.downloadProgress', onProgress);

      if (typeof triggerFn === 'function') {
        Promise.resolve()
          .then(() => triggerFn())
          .catch((err) => {
            fail(
              new CdpError('DOWNLOAD_TRIGGER_FAILED', `Download trigger failed: ${String(/** @type {any} */ (err).message || err)}`, {
                cause: String(err)
              })
            );
          });
      }
    });
  }

  /**
   * @returns {boolean}
   */
  isConnected() {
    if (!this._connected || !this._ws) return false;
    if (typeof this._ws.readyState === 'number' && this._ws.readyState !== 1) return false;
    return true;
  }

  /**
   * @returns {{ connected: boolean, host: string, port: number, profileDir: string, downloadDir: string, chromePath: string, targetUrl: string, pendingRequests: number, chromePid: number | null, profileOwnership: any }}
   */
  status() {
    return {
      connected: this.isConnected(),
      host: this.host,
      port: this.port,
      profileDir: this.profileDir,
      downloadDir: this.downloadDir,
      chromePath: this.chromePath,
      targetUrl: this._targetUrl,
      pendingRequests: this._pending.size,
      chromePid: this._chromeProcess && this._chromeProcess.pid ? this._chromeProcess.pid : null,
      profileOwnership: this._profileOwnership
    };
  }

  /**
   * Close the CDP socket only; Chrome keeps running.
   * @returns {Promise<void>}
   */
  async disconnect() {
    this._closing = true;
    const ws = this._ws;
    this._ws = null;
    this._connected = false;
    this._handleSocketClosed();
    if (ws) {
      try {
        if (typeof ws.close === 'function') ws.close();
      } catch {
        // Already closed.
      }
    }
    this._closing = false;
  }

  /**
   * Ask Chrome to exit, then drop the socket.
   * @returns {Promise<{ closed: boolean }>}
   */
  async closeBrowser() {
    if (this.isConnected()) {
      try {
        await this.send('Browser.close', {}, 3000);
      } catch {
        // Chrome may close the socket before replying.
      }
    }
    await this.disconnect();
    const child = this._chromeProcess;
    this._chromeProcess = null;
    if (child && !child.killed) {
      try {
        child.kill();
      } catch {
        // Process already gone.
      }
    }
    return { closed: true };
  }
}

export default CdpClient;
