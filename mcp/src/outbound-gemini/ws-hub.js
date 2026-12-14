// SPDX-License-Identifier: GPL-3.0-or-later
// Upstream copyright (C) 2026 Eyad / Trignod.ai; MarkDonish (agy-gemini-mcp). See NOTICE.
// Modified 2026-12-10 for agy-gemini-duplex: standalone dependency-free RFC 6455 loopback hub that replaces the upstream `ws` WebSocketServer for Outbound Web Gemini dispatch.
// @ts-check

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { resolveDuplexHome, hardenSensitiveFilePermissions } from '../core/config.js';

/** RFC 6455 handshake magic GUID. */
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** File name of the persistent Outbound bridge token inside `$DUPLEX_HOME`. */
export const OUTBOUND_TOKEN_FILE = 'outbound-hub-token.json';

/** A bridge token is exactly 32 bytes rendered as lowercase hex. */
const TOKEN_HEX_RE = /^[0-9a-f]{64}$/;

/** POSIX permissions: token file is owner read/write only, its directory owner-only. */
const TOKEN_FILE_MODE = 0o600;
const TOKEN_DIR_MODE = 0o700;

/** Hard ceiling for a single (reassembled) WebSocket message, matching the upstream bridge. */
const MAX_PAYLOAD = 256 * 1024;

/** Any frame carrying inline base64 imagery above this size is refused outright. */
const IMAGE_DATA_PREFIX = 'data:image/';
const IMAGE_INLINE_MIN_BYTES = 1024;

const HEARTBEAT_INTERVAL_MS = 15_000;
const MAX_MISSED_PONGS = 3;
/**
 * Unified Channel-1 reply budget, shared with `coordinator.js` (`DEFAULT_TIMEOUT_MS`), the MV3
 * worker (`DEFAULT_COMMAND_TIMEOUT_MS`) and the content script (`DEFAULT_TIMEOUT_MS`).
 */
const DEFAULT_REQUEST_TIMEOUT_MS = 180_000;
/**
 * The hub is the outermost waiter: it adds a margin over the budget it forwarded to the
 * extension so the inner layers (content script, then worker) report the precise failure code
 * instead of the hub racing them to the same deadline.
 */
const HUB_RESPONSE_MARGIN_MS = 60_000;

const OPCODE_CONTINUATION = 0x0;
const OPCODE_TEXT = 0x1;
const OPCODE_BINARY = 0x2;
const OPCODE_CLOSE = 0x8;
const OPCODE_PING = 0x9;
const OPCODE_PONG = 0xa;

/** Origins allowed to open the loopback bridge. A missing Origin (native Node client) is tolerated. */
const ALLOWED_ORIGIN_PATTERNS = [/^https:\/\/gemini\.google\.com$/i, /^chrome-extension:\/\/[a-z0-9]+$/i];

/**
 * Build a typed error carrying a stable machine-readable `code`.
 * @param {string} code
 * @param {string} message
 * @param {unknown} [details]
 * @returns {Error & { code: string, details?: unknown }}
 */
function hubError(code, message, details) {
  const err = /** @type {Error & { code: string, details?: unknown }} */ (new Error(message || code));
  err.code = code;
  if (details !== undefined) err.details = details;
  return err;
}

/**
 * @typedef {Object} BridgeConnection
 * @property {import('node:net').Socket} socket
 * @property {Buffer} buffer
 * @property {string | null} sessionKey
 * @property {number} connectedAt
 * @property {string} remote
 * @property {number} fragOpcode
 * @property {Buffer[]} fragParts
 * @property {number} fragLength
 * @property {number} missedPongs
 * @property {boolean} closed
 */

/**
 * @typedef {Object} PendingRequest
 * @property {(value: any) => void} resolve
 * @property {(reason: any) => void} reject
 * @property {NodeJS.Timeout} timer
 * @property {BridgeConnection} conn
 * @property {string} type
 */

/**
 * Encode a single unmasked server frame (RFC 6455 §5.2).
 * @param {number} opcode
 * @param {Buffer} payload
 * @param {boolean} [fin]
 * @returns {Buffer}
 */
export function encodeFrame(opcode, payload, fin = true) {
  const length = payload.length;
  /** @type {Buffer} */
  let header;
  if (length < 126) {
    header = Buffer.alloc(2);
    header[1] = length;
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  header[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  return Buffer.concat([header, payload]);
}

/**
 * Parse a comma separated `Sec-WebSocket-Protocol` header into trimmed tokens.
 * @param {string | string[] | undefined} header
 * @returns {string[]}
 */
function parseProtocols(header) {
  if (typeof header !== 'string' || !header) return [];
  return header
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * Depth-first search for an oversized inline `data:image/` string inside any payload value.
 * @param {unknown} value
 * @param {number} [depth]
 * @returns {boolean}
 */
export function containsInlineImage(value, depth = 0) {
  if (value === null || value === undefined || depth > 8) return false;
  if (typeof value === 'string') {
    return value.includes(IMAGE_DATA_PREFIX) && Buffer.byteLength(value, 'utf8') > IMAGE_INLINE_MIN_BYTES;
  }
  if (Array.isArray(value)) return value.some((item) => containsInlineImage(item, depth + 1));
  if (typeof value === 'object') {
    return Object.values(/** @type {Record<string, unknown>} */ (value)).some((item) =>
      containsInlineImage(item, depth + 1)
    );
  }
  return false;
}

/**
 * Resolve the default persistent bridge-token path inside `$DUPLEX_HOME`
 * (`~/.agy-gemini-duplex/outbound-hub-token.json` unless `DUPLEX_HOME` overrides it).
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function resolveOutboundTokenPath(env = process.env) {
  return path.join(resolveDuplexHome(env), OUTBOUND_TOKEN_FILE);
}

/**
 * Load the persisted Outbound bridge token, minting and persisting a fresh 32-byte
 * hex token when the file is missing, empty, corrupt, or shaped unexpectedly.
 *
 * The file is written with `0o600` (owner read/write only) via a temp file + rename so
 * a crash mid-write can never leave a truncated token behind.
 *
 * @param {string} tokenPath absolute path of the token store
 * @returns {{ token: string, created: boolean, error: string | null }}
 */
export function loadOrCreateOutboundToken(tokenPath) {
  const file = path.resolve(String(tokenPath));

  /** @type {string | null} */
  let existing = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const candidate = typeof parsed === 'string' ? parsed : parsed?.token;
    if (typeof candidate === 'string' && TOKEN_HEX_RE.test(candidate.trim())) {
      existing = candidate.trim();
    }
  } catch {
    existing = null; // missing or corrupt -> regenerate below
  }

  if (existing) {
    // Best-effort hardening of a pre-existing store that may have been created looser.
    try {
      fs.chmodSync(file, TOKEN_FILE_MODE);
    } catch {
      /* Windows / read-only mounts: permissions are advisory there */
    }
    return { token: existing, created: false, error: null };
  }

  const token = crypto.randomBytes(32).toString('hex');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: TOKEN_DIR_MODE });
    const payload = `${JSON.stringify({ version: 1, token, createdAt: new Date().toISOString() }, null, 2)}\n`;
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, payload, { mode: TOKEN_FILE_MODE, encoding: 'utf8' });
    try {
      fs.chmodSync(tmp, TOKEN_FILE_MODE);
    } catch {
      /* advisory only */
    }
    fs.renameSync(tmp, file);
    hardenSensitiveFilePermissions(file);
    return { token, created: true, error: null };
  } catch (error) {
    // Never block hub startup on an unwritable $DUPLEX_HOME: fall back to an in-memory
    // token and surface the failure through `lastError` / `tokenPersistError`.
    return {
      token,
      created: true,
      error: `TOKEN_PERSIST_FAILED: ${/** @type {Error} */ (error)?.message || String(error)}`
    };
  }
}

/**
 * Surface the MV3 worker's tab-recycling notice (`tabRecycled` / `previousSessionKey`) so the
 * coordinator can tell the caller that a reused `#agy-out=` tab dropped the previous context.
 * @param {any} result
 * @returns {Record<string, unknown>}
 */
function recycledMeta(result) {
  if (!result || result.tabRecycled !== true) return {};
  return { tabRecycled: true, previousSessionKey: result.previousSessionKey ?? null };
}

/**
 * Minimal, dependency-free RFC 6455 WebSocket server for the Outbound Web Gemini bridge.
 *
 * Security posture:
 * - binds `127.0.0.1` only, never a routable interface;
 * - mints a 32-byte hex token that is persisted to `$DUPLEX_HOME/outbound-hub-token.json`
 *   (`0o600`) and reused across restarts, so the paired extension keeps working; an
 *   explicit `token` / `tokenPath` option still wins (tests, ephemeral hubs);
 * - the token is compared with `crypto.timingSafeEqual` during the HTTP Upgrade;
 * - rejects unknown origins with 403 and bad tokens with 401 before any frame is parsed;
 * - refuses any inbound or outbound payload that smuggles base64 imagery (`IMAGE_BASE64_FORBIDDEN`);
 * - `getConnectionInfo()` is sanitized by default: no token and no `?token=` URL ever leaves
 *   the hub, so MCP tool responses cannot leak the bridge secret into an LLM context.
 *   Local, non-LLM callers may opt in with `{ includeToken: true }`.
 */
export class OutboundGeminiWsHub {
  /** @type {import('node:http').Server | null} */
  #server = null;
  /** @type {Set<BridgeConnection>} */
  #clients = new Set();
  /** @type {Map<string, BridgeConnection>} */
  #sessions = new Map();
  /** @type {Map<string, PendingRequest>} */
  #pending = new Map();
  /** @type {NodeJS.Timeout | null} */
  #heartbeat = null;
  #started = false;

  /**
   * @param {{
   *   port?: number,
   *   path?: string,
   *   token?: string,
   *   tokenPath?: string,
   *   maxPayload?: number,
   *   requestTimeoutMs?: number
   * }} [options]
   */
  constructor(options = {}) {
    this.host = '127.0.0.1';
    this.port = Number.isInteger(options.port) ? Number(options.port) : 0;
    this.path = typeof options.path === 'string' && options.path ? options.path : '/bridge';

    const explicitToken =
      typeof options.token === 'string' && options.token.trim().length > 0 ? options.token.trim() : null;
    const explicitPath =
      typeof options.tokenPath === 'string' && options.tokenPath.trim() ? options.tokenPath.trim() : null;

    /** @type {string | null} */
    let persistError = null;

    if (explicitToken) {
      // Explicit injection always wins and never touches the persistent store.
      this.token = explicitToken;
      this.tokenFile = explicitPath;
      this.tokenPersisted = false;
    } else {
      const tokenPath = explicitPath ?? resolveOutboundTokenPath();
      const loaded = loadOrCreateOutboundToken(tokenPath);
      this.token = loaded.token;
      this.tokenFile = tokenPath;
      this.tokenPersisted = loaded.error === null;
      persistError = loaded.error;
    }

    this.maxPayload = Number.isInteger(options.maxPayload) ? Number(options.maxPayload) : MAX_PAYLOAD;
    this.requestTimeoutMs = Number.isInteger(options.requestTimeoutMs)
      ? Number(options.requestTimeoutMs)
      : DEFAULT_REQUEST_TIMEOUT_MS;
    /** @type {string | null} */
    this.lastError = persistError;
  }

  /**
   * Bind the loopback listener and resolve once the socket is accepting connections.
   * @returns {Promise<ReturnType<OutboundGeminiWsHub['getConnectionInfo']>>}
   */
  async start() {
    if (this.#started) return this.getConnectionInfo();

    const server = http.createServer((_req, res) => {
      res.writeHead(426, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' });
      res.end('WebSocket upgrade required');
    });
    server.on('upgrade', (req, socket, head) => this.#handleUpgrade(req, socket, head));

    await new Promise((resolve, reject) => {
      const onError = (err) => {
        server.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        resolve(undefined);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(this.port, this.host);
    });

    server.on('error', (err) => {
      this.lastError = `HTTP_SERVER_ERROR: ${err.message}`;
    });

    this.#server = server;
    const address = server.address();
    if (address && typeof address === 'object') this.port = address.port;
    this.#started = true;

    this.#heartbeat = setInterval(() => this.#sweep(), HEARTBEAT_INTERVAL_MS);
    this.#heartbeat.unref?.();

    return this.getConnectionInfo();
  }

  /**
   * Tear down the listener, every bridge client, and every in-flight request.
   * @returns {Promise<void>}
   */
  async stop() {
    if (this.#heartbeat) {
      clearInterval(this.#heartbeat);
      this.#heartbeat = null;
    }
    for (const [id, entry] of [...this.#pending.entries()]) {
      this.#pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(hubError('HUB_STOPPED', 'The loopback hub stopped before the extension replied.'));
    }
    for (const conn of [...this.#clients]) this.#destroy(conn);
    this.#clients.clear();
    this.#sessions.clear();

    const server = this.#server;
    this.#server = null;
    this.#started = false;
    if (server) {
      await new Promise((resolve) => server.close(() => resolve(undefined)));
    }
  }

  /**
   * Snapshot of the hub endpoint and currently paired extension clients.
   *
   * Desensitized by default: `token` is omitted and `url` / `wsUrl` never carry `?token=`,
   * so every MCP tool payload built from this snapshot stays LLM-safe.
   * Local tooling that genuinely needs the secret (pairing a browser profile) must pass
   * `{ includeToken: true }` explicitly.
   *
   * @param {{ includeToken?: boolean, includeSecrets?: boolean }} [options]
   */
  getConnectionInfo(options = {}) {
    const includeSecrets = options?.includeSecrets === true || options?.includeToken === true;
    const endpoint = `ws://${this.host}:${this.port}${this.path}`;
    const exposedEndpoint =
      includeSecrets && this.token ? `${endpoint}?token=${encodeURIComponent(this.token)}` : endpoint;

    /** @type {Record<string, any>} */
    const info = {
      host: this.host,
      port: this.port,
      path: this.path,
      url: exposedEndpoint,
      wsUrl: exposedEndpoint,
      tokenConfigured: Boolean(this.token),
      tokenFile: this.tokenFile,
      tokenPersisted: this.tokenPersisted,
      running: this.#started,
      clients: [...this.#clients]
        .filter((conn) => !conn.closed)
        .map((conn) => ({
          sessionKey: conn.sessionKey,
          connectedAt: conn.connectedAt,
          remote: conn.remote
        })),
      sessionKeys: [...this.#sessions.keys()],
      pendingRequests: this.#pending.size,
      lastError: this.lastError
    };
    if (includeSecrets) info.token = this.token;
    return info;
  }

  /**
   * Dispatch one request to a paired extension and await its `result` frame.
   *
   * Sticky routing: a matching `sessionKey` always wins, otherwise the oldest live client is used.
   *
   * @param {'prompt' | 'image' | 'cancel' | string} type
   * @param {Record<string, unknown>} [payload]
   * @param {number} [timeoutMs]
   * @returns {Promise<any>}
   */
  async sendRequest(type, payload = {}, timeoutMs) {
    if (!this.#started) {
      throw hubError('HUB_NOT_STARTED', 'Await OutboundGeminiWsHub.start() before calling sendRequest().');
    }
    if (containsInlineImage(payload)) {
      throw hubError(
        'IMAGE_BASE64_FORBIDDEN',
        'Inline base64 imagery is forbidden on the WebSocket bridge; return a local disk path instead.'
      );
    }

    const sessionKey = typeof payload.sessionKey === 'string' && payload.sessionKey ? payload.sessionKey : null;
    const conn = this.#pickConnection(sessionKey);
    if (!conn) {
      throw hubError('NO_CLIENT_CONNECTED', 'No paired Gemini extension is connected to the loopback hub.');
    }

    const id = crypto.randomUUID();
    const effectiveTimeout =
      (Number.isFinite(timeoutMs) && Number(timeoutMs) > 0 ? Number(timeoutMs) : this.requestTimeoutMs) +
      HUB_RESPONSE_MARGIN_MS;
    const message = { ...payload, type, id };

    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.#pending.has(id)) return;
        this.#pending.delete(id);
        reject(hubError('REQUEST_TIMEOUT', `Extension did not answer within ${effectiveTimeout}ms.`));
      }, effectiveTimeout);
      timer.unref?.();

      this.#pending.set(id, { resolve, reject, timer, conn, type });
      if (!this.#sendJson(conn, message)) {
        this.#pending.delete(id);
        clearTimeout(timer);
        reject(hubError('SEND_FAILED', 'Could not write the request frame to the paired extension.'));
      }
    });
  }

  /**
   * Abort an in-flight request and ask the extension to release the tab.
   * @param {string} id
   * @returns {boolean}
   */
  cancel(id) {
    const entry = this.#pending.get(String(id));
    if (!entry) return false;
    this.#pending.delete(String(id));
    clearTimeout(entry.timer);
    this.#sendJson(entry.conn, { type: 'cancel', id: String(id) });
    entry.reject(hubError('CANCELLED', 'The outbound request was cancelled.'));
    return true;
  }

  /**
   * Build the coordinator-facing transport surface.
   *
   * `timeoutMs` travels twice on purpose: as the hub-side wait budget and as an explicit field
   * in the frame so the MV3 worker and the content script honour the same server-issued budget
   * instead of their own hard-coded deadlines.
   * @returns {{
   *   dispatchPrompt: (input: { prompt: string, sessionKey?: string | null, sendMode?: string, tabHash?: string, model?: string, timeoutMs?: number }) => Promise<{ ok: true, text: string, sessionKey: string | null, tabHash: string | null, tabRecycled?: boolean, previousSessionKey?: string | null }>,
   *   dispatchImage: (input: { prompt: string, sessionKey?: string | null, outputDir?: string, sendMode?: string, tabHash?: string, timeoutMs?: number }) => Promise<{ ok: true, localPath: string, sessionKey: string | null, tabHash: string | null, tabRecycled?: boolean, previousSessionKey?: string | null }>,
   *   cancel: (id: string) => boolean,
   *   status: () => ReturnType<OutboundGeminiWsHub['getConnectionInfo']>
   * }}
   */
  createTransport() {
    const hub = this;
    return {
      async dispatchPrompt(input) {
        const result = await hub.sendRequest(
          'prompt',
          {
            prompt: input.prompt,
            sessionKey: input.sessionKey ?? null,
            sendMode: input.sendMode ?? 'review',
            tabHash: input.tabHash ?? null,
            ...(typeof input.model === 'string' && input.model.trim() ? { model: input.model.trim() } : {}),
            ...(Number.isFinite(Number(input.timeoutMs)) && Number(input.timeoutMs) > 0
              ? { timeoutMs: Math.floor(Number(input.timeoutMs)) }
              : {})
          },
          input.timeoutMs
        );
        return {
          ok: true,
          text: typeof result?.text === 'string' ? result.text : '',
          sessionKey: input.sessionKey ?? null,
          tabHash: input.tabHash ?? null,
          ...recycledMeta(result)
        };
      },
      async dispatchImage(input) {
        const result = await hub.sendRequest(
          'image',
          {
            prompt: input.prompt,
            sessionKey: input.sessionKey ?? null,
            outputDir: input.outputDir ?? '',
            sendMode: input.sendMode ?? 'review',
            tabHash: input.tabHash ?? null,
            ...(Number.isFinite(Number(input.timeoutMs)) && Number(input.timeoutMs) > 0
              ? { timeoutMs: Math.floor(Number(input.timeoutMs)) }
              : {})
          },
          input.timeoutMs
        );
        const localPath = result?.localPath;
        if (typeof localPath !== 'string' || !localPath.trim()) {
          throw hubError('IMAGE_LOCAL_PATH_REQUIRED', 'The extension did not return a local disk path for the image.');
        }
        if (localPath.trim().toLowerCase().startsWith(IMAGE_DATA_PREFIX)) {
          throw hubError('IMAGE_BASE64_FORBIDDEN', 'The extension returned base64 imagery instead of a localPath.');
        }
        return {
          ok: true,
          localPath: localPath.trim(),
          sessionKey: input.sessionKey ?? null,
          tabHash: input.tabHash ?? null,
          ...recycledMeta(result)
        };
      },
      cancel(id) {
        return hub.cancel(id);
      },
      status() {
        // Deliberately desensitized (no token, no `?token=` URL): this snapshot is surfaced
        // through `coordinator.status()` and the `duplex_gemini_status` MCP tool.
        return hub.getConnectionInfo();
      }
    };
  }

  /* ------------------------------------------------------------------ *
   * Handshake
   * ------------------------------------------------------------------ */

  /**
   * @param {string | undefined} origin
   * @returns {boolean}
   */
  #isOriginAllowed(origin) {
    if (!origin) return true;
    return ALLOWED_ORIGIN_PATTERNS.some((pattern) => pattern.test(origin));
  }

  /**
   * Constant-time comparison against the per-instance token.
   * @param {string} candidate
   * @returns {boolean}
   */
  #verifyToken(candidate) {
    const expected = Buffer.from(this.token, 'utf8');
    const provided = Buffer.from(String(candidate), 'utf8');
    if (expected.length !== provided.length) return false;
    return crypto.timingSafeEqual(expected, provided);
  }

  /**
   * Accept the token from `?token=`, `Authorization: Bearer`, or a `Sec-WebSocket-Protocol` entry.
   * @param {import('node:http').IncomingMessage} req
   * @param {URL} url
   * @returns {boolean}
   */
  #authenticate(req, url) {
    /** @type {string[]} */
    const candidates = [];
    const queryToken = url.searchParams.get('token');
    if (queryToken) candidates.push(queryToken);
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string') {
      const bearer = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
      if (bearer) candidates.push(bearer[1].trim());
    }
    for (const protocol of parseProtocols(req.headers['sec-websocket-protocol'])) {
      candidates.push(protocol);
    }
    return candidates.some((candidate) => this.#verifyToken(candidate));
  }

  /**
   * Write a bare HTTP rejection and drop the socket.
   * @param {import('node:net').Socket} socket
   * @param {number} status
   * @param {string} reason
   */
  #rejectUpgrade(socket, status, reason) {
    try {
      socket.write(
        `HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: 0\r\n\r\n`
      );
    } catch {
      /* socket already gone */
    }
    socket.destroy();
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:net').Socket} socket
   * @param {Buffer} head
   */
  #handleUpgrade(req, socket, head) {
    const url = new URL(req.url || '/', `http://${this.host}`);
    const origin = req.headers.origin;

    if (!this.#isOriginAllowed(origin)) {
      this.lastError = 'ORIGIN_REJECTED';
      this.#rejectUpgrade(socket, 403, 'Forbidden');
      return;
    }
    if (url.pathname !== this.path) {
      this.#rejectUpgrade(socket, 404, 'Not Found');
      return;
    }
    if (!this.#authenticate(req, url)) {
      this.lastError = 'TOKEN_REJECTED';
      this.#rejectUpgrade(socket, 401, 'Unauthorized');
      return;
    }

    const key = req.headers['sec-websocket-key'];
    if (typeof key !== 'string' || key.length === 0) {
      this.#rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }
    if (String(req.headers.upgrade || '').toLowerCase() !== 'websocket') {
      this.#rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }

    const accept = crypto.createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
    const requested = parseProtocols(req.headers['sec-websocket-protocol']);
    const token = this.token;
    const chosenProtocol = requested.find((item) => item !== token) || (requested.includes(token) ? token : null);

    const responseHeaders = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`
    ];
    if (chosenProtocol) responseHeaders.push(`Sec-WebSocket-Protocol: ${chosenProtocol}`);
    try {
      socket.write(`${responseHeaders.join('\r\n')}\r\n\r\n`);
    } catch {
      socket.destroy();
      return;
    }

    socket.setNoDelay?.(true);
    socket.setTimeout?.(0);

    /** @type {BridgeConnection} */
    const conn = {
      socket,
      buffer: Buffer.alloc(0),
      sessionKey: null,
      connectedAt: Date.now(),
      remote: `${socket.remoteAddress || 'unknown'}:${socket.remotePort || 0}`,
      fragOpcode: 0,
      fragParts: [],
      fragLength: 0,
      missedPongs: 0,
      closed: false
    };
    this.#clients.add(conn);

    socket.on('data', (chunk) => this.#onData(conn, chunk));
    socket.on('error', () => this.#destroy(conn));
    socket.on('close', () => this.#destroy(conn));
    socket.on('end', () => this.#destroy(conn));

    if (head && head.length > 0) this.#onData(conn, head);
  }

  /* ------------------------------------------------------------------ *
   * Frame decoding
   * ------------------------------------------------------------------ */

  /**
   * @param {BridgeConnection} conn
   * @param {Buffer} chunk
   */
  #onData(conn, chunk) {
    if (conn.closed) return;
    conn.buffer = conn.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([conn.buffer, chunk]);

    for (;;) {
      const buffer = conn.buffer;
      if (buffer.length < 2) return;

      const first = buffer[0];
      const second = buffer[1];
      const fin = (first & 0x80) !== 0;
      const reserved = first & 0x70;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let payloadLength = second & 0x7f;
      let offset = 2;

      if (reserved !== 0) {
        this.#closeWith(conn, 1002, 'Reserved bits must be zero');
        return;
      }

      if (payloadLength === 126) {
        if (buffer.length < 4) return;
        payloadLength = buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLength === 127) {
        if (buffer.length < 10) return;
        const big = buffer.readBigUInt64BE(2);
        if (big > BigInt(this.maxPayload)) {
          this.#closeWith(conn, 1009, 'Payload too large');
          return;
        }
        payloadLength = Number(big);
        offset = 10;
      }

      if (payloadLength > this.maxPayload) {
        this.#closeWith(conn, 1009, 'Payload too large');
        return;
      }

      /** @type {Buffer | null} */
      let maskKey = null;
      if (masked) {
        if (buffer.length < offset + 4) return;
        maskKey = buffer.subarray(offset, offset + 4);
        offset += 4;
      } else {
        // RFC 6455 §5.1: every client-to-server frame must be masked.
        this.#closeWith(conn, 1002, 'Client frames must be masked');
        return;
      }

      if (buffer.length < offset + payloadLength) return;

      const payload = Buffer.from(buffer.subarray(offset, offset + payloadLength));
      if (maskKey) {
        for (let i = 0; i < payload.length; i += 1) {
          payload[i] ^= maskKey[i % 4];
        }
      }
      conn.buffer = buffer.subarray(offset + payloadLength);

      this.#handleFrame(conn, fin, opcode, payload);
      if (conn.closed) return;
    }
  }

  /**
   * @param {BridgeConnection} conn
   * @param {boolean} fin
   * @param {number} opcode
   * @param {Buffer} payload
   */
  #handleFrame(conn, fin, opcode, payload) {
    if (opcode >= 0x8) {
      // Control frames must be unfragmented and short.
      if (!fin) {
        this.#closeWith(conn, 1002, 'Control frames must not be fragmented');
        return;
      }
      if (payload.length > 125) {
        this.#closeWith(conn, 1002, 'Control frame payload too long');
        return;
      }
      if (opcode === OPCODE_CLOSE) {
        this.#closeWith(conn, 1000, '');
        return;
      }
      if (opcode === OPCODE_PING) {
        this.#sendFrame(conn, OPCODE_PONG, payload);
        return;
      }
      if (opcode === OPCODE_PONG) {
        conn.missedPongs = 0;
        return;
      }
      this.#closeWith(conn, 1002, 'Unknown control opcode');
      return;
    }

    if (opcode === OPCODE_TEXT || opcode === OPCODE_BINARY) {
      if (conn.fragOpcode !== 0) {
        this.#closeWith(conn, 1002, 'Interleaved data frames');
        return;
      }
      if (fin) {
        this.#deliverMessage(conn, opcode, payload);
        return;
      }
      conn.fragOpcode = opcode;
      conn.fragParts = [payload];
      conn.fragLength = payload.length;
      return;
    }

    if (opcode === OPCODE_CONTINUATION) {
      if (conn.fragOpcode === 0) {
        this.#closeWith(conn, 1002, 'Unexpected continuation frame');
        return;
      }
      conn.fragLength += payload.length;
      if (conn.fragLength > this.maxPayload) {
        this.#closeWith(conn, 1009, 'Fragmented message too large');
        return;
      }
      conn.fragParts.push(payload);
      if (!fin) return;
      const assembled = Buffer.concat(conn.fragParts, conn.fragLength);
      const originalOpcode = conn.fragOpcode;
      conn.fragOpcode = 0;
      conn.fragParts = [];
      conn.fragLength = 0;
      this.#deliverMessage(conn, originalOpcode, assembled);
      return;
    }

    this.#closeWith(conn, 1002, 'Unsupported opcode');
  }

  /**
   * @param {BridgeConnection} conn
   * @param {number} opcode
   * @param {Buffer} payload
   */
  #deliverMessage(conn, opcode, payload) {
    if (opcode === OPCODE_BINARY) {
      this.#sendJson(conn, {
        type: 'error',
        code: 'BINARY_NOT_SUPPORTED',
        message: 'The bridge only accepts JSON text frames.'
      });
      return;
    }
    this.#onMessage(conn, payload.toString('utf8'));
  }

  /* ------------------------------------------------------------------ *
   * Message handling
   * ------------------------------------------------------------------ */

  /**
   * @param {BridgeConnection} conn
   * @param {string} text
   */
  #onMessage(conn, text) {
    const byteLength = Buffer.byteLength(text, 'utf8');
    if (byteLength > this.maxPayload) {
      this.#closeWith(conn, 1009, 'Payload too large');
      return;
    }

    /** @type {any} */
    let message = null;
    try {
      message = JSON.parse(text);
    } catch {
      message = null;
    }

    const id =
      message && typeof message.id === 'string' && message.id
        ? message.id
        : message && typeof message.requestId === 'string' && message.requestId
          ? message.requestId
          : null;
    const inlineImage = text.includes(IMAGE_DATA_PREFIX) && byteLength > IMAGE_INLINE_MIN_BYTES;

    if (inlineImage) {
      this.lastError = 'IMAGE_BASE64_FORBIDDEN';
      const detail =
        'Inline base64 imagery is forbidden; the extension must persist the file and return localPath only.';
      if (id && this.#pending.has(id)) {
        const entry = /** @type {PendingRequest} */ (this.#pending.get(id));
        this.#pending.delete(id);
        clearTimeout(entry.timer);
        entry.reject(hubError('IMAGE_BASE64_FORBIDDEN', detail));
      }
      this.#sendJson(conn, { type: 'error', id, code: 'IMAGE_BASE64_FORBIDDEN', message: detail });
      return;
    }

    if (!message || typeof message !== 'object') return;

    if (message.type === 'hello') {
      const sessionKey =
        typeof message.sessionKey === 'string' && message.sessionKey.trim() ? message.sessionKey.trim() : null;
      if (sessionKey) {
        conn.sessionKey = sessionKey;
        this.#sessions.set(sessionKey, conn);
      }
      this.#sendJson(conn, { type: 'ready', sessionKey: conn.sessionKey, hub: 'agy-gemini-duplex' });
      return;
    }

    if (message.type === 'result' || message.type === 'response' || message.type === 'error') {
      if (!id) return;
      const entry = this.#pending.get(id);
      if (!entry) return;
      this.#pending.delete(id);
      clearTimeout(entry.timer);
      if (message.type === 'error' || message.ok === false) {
        entry.reject(
          hubError(
            typeof message.code === 'string' && message.code ? message.code : 'EXTENSION_ERROR',
            typeof message.message === 'string' && message.message
              ? message.message
              : 'The extension reported an error.',
            message
          )
        );
      } else {
        entry.resolve(message);
      }
      return;
    }

    if (message.type === 'pong') {
      conn.missedPongs = 0;
    }
  }

  /* ------------------------------------------------------------------ *
   * Frame writing & lifecycle
   * ------------------------------------------------------------------ */

  /**
   * @param {BridgeConnection} conn
   * @param {number} opcode
   * @param {Buffer} payload
   * @returns {boolean}
   */
  #sendFrame(conn, opcode, payload) {
    if (!conn || conn.closed) return false;
    try {
      conn.socket.write(encodeFrame(opcode, payload));
      return true;
    } catch {
      this.#destroy(conn);
      return false;
    }
  }

  /**
   * @param {BridgeConnection} conn
   * @param {Record<string, unknown>} message
   * @returns {boolean}
   */
  #sendJson(conn, message) {
    if (!conn || conn.closed) return false;
    let payload;
    try {
      payload = Buffer.from(JSON.stringify(message), 'utf8');
    } catch {
      return false;
    }
    if (payload.length > this.maxPayload) {
      this.lastError = 'PAYLOAD_TOO_LARGE';
      return false;
    }
    return this.#sendFrame(conn, OPCODE_TEXT, payload);
  }

  /**
   * @param {BridgeConnection} conn
   * @param {number} code
   * @param {string} reason
   */
  #closeWith(conn, code, reason) {
    if (!conn || conn.closed) return;
    const reasonBuffer = Buffer.from(String(reason || ''), 'utf8').subarray(0, 123);
    const payload = Buffer.alloc(2 + reasonBuffer.length);
    payload.writeUInt16BE(code, 0);
    reasonBuffer.copy(payload, 2);
    this.#sendFrame(conn, OPCODE_CLOSE, payload);
    const timer = setTimeout(() => this.#destroy(conn), 50);
    timer.unref?.();
  }

  /**
   * @param {BridgeConnection} conn
   */
  #destroy(conn) {
    if (!conn || conn.closed) return;
    conn.closed = true;
    this.#clients.delete(conn);
    if (conn.sessionKey && this.#sessions.get(conn.sessionKey) === conn) {
      this.#sessions.delete(conn.sessionKey);
    }
    for (const [id, entry] of [...this.#pending.entries()]) {
      if (entry.conn !== conn) continue;
      this.#pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(hubError('CLIENT_DISCONNECTED', 'The paired Gemini extension disconnected mid-request.'));
    }
    try {
      conn.socket.destroy();
    } catch {
      /* already destroyed */
    }
  }

  /**
   * @param {string | null} sessionKey
   * @returns {BridgeConnection | null}
   */
  #pickConnection(sessionKey) {
    if (sessionKey) {
      const pinned = this.#sessions.get(String(sessionKey));
      if (pinned && !pinned.closed && this.#clients.has(pinned)) return pinned;
    }
    for (const conn of this.#clients) {
      if (!conn.closed) return conn;
    }
    return null;
  }

  /** Send a heartbeat ping to every live client and reap the unresponsive ones. */
  #sweep() {
    for (const conn of [...this.#clients]) {
      if (conn.closed) continue;
      if (conn.missedPongs > MAX_MISSED_PONGS) {
        this.#destroy(conn);
        continue;
      }
      conn.missedPongs += 1;
      this.#sendFrame(conn, OPCODE_PING, Buffer.alloc(0));
      // Also send a lightweight JSON ping frame so Chrome MV3 Service Worker idle timers reset (<30s).
      this.#sendJson(conn, { type: 'ping', ts: Date.now() });
    }
  }
}

export default OutboundGeminiWsHub;
