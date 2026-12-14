// SPDX-License-Identifier: GPL-3.0-or-later
// Upstream MIT attribution: Copyright (c) 2026 Sword-New-New (Gemini-Bridge). See LICENSES/MIT-Gemini-Bridge.txt and NOTICE.
// Modified 2026-12-10 for agy-gemini-duplex: add Native Messaging v1 stdio bridge that proxies the loopback inbound control plane.
// @ts-check

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const NATIVE_HOST_NAME = 'com.agy_gemini_duplex.inbound_host';
export const MAX_NATIVE_MESSAGE_BYTES = 1024 * 1024;
// Leave head-room below the 1 MiB Native Messaging ceiling so a truncated frame
// still fits after JSON re-serialization and the 4-byte length prefix.
export const SAFE_NATIVE_FRAME_BYTES = 900 * 1024;
export const FRAME_TRUNCATION_HINT =
  'Payload exceeded the 1 MiB Native Messaging frame limit and was truncated before delivery';

const TRUNCATED_DIFF_CHARS = 64 * 1024;
const TRUNCATED_FIELD_CHARS = 16 * 1024;
const MAX_EVENT_NAME_CHARS = 64;
const PROXY_TIMEOUT_MS = 10_000;
const SSE_RETRY_MS = 2_000;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * @param {string} code
 * @param {string} message
 * @returns {Error & { code: string }}
 */
function codedError(code, message) {
  const error = /** @type {Error & { code: string }} */ (new Error(message));
  error.code = code;
  return error;
}

/**
 * Encode a Native Messaging v1 frame: uint32 LE length + UTF-8 JSON.
 * @param {unknown} obj
 * @returns {Buffer}
 */
export function encodeNativeMessage(obj) {
  const json = JSON.stringify(obj);
  if (typeof json !== 'string') {
    throw codedError('ENCODE_FAILED', 'Message is not JSON serializable');
  }
  const payload = Buffer.from(json, 'utf8');
  if (payload.length > MAX_NATIVE_MESSAGE_BYTES) {
    throw codedError('MESSAGE_TOO_LARGE', `Native message exceeds ${MAX_NATIVE_MESSAGE_BYTES} bytes`);
  }
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32LE(payload.length, 0);
  return Buffer.concat([header, payload]);
}

/**
 * Encode without ever throwing: oversized or unserializable payloads yield null.
 * @param {unknown} obj
 * @returns {Buffer | null}
 */
function encodeFrameOrNull(obj) {
  try {
    return encodeNativeMessage(obj);
  } catch {
    return null;
  }
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function stringifyPayload(value) {
  try {
    const json = JSON.stringify(value);
    return typeof json === 'string' ? json : null;
  } catch {
    return null;
  }
}

/**
 * UTF-8 byte size of the serialized payload, or 0 when it cannot be serialized.
 * @param {unknown} payload
 * @returns {number}
 */
export function measurePayloadBytes(payload) {
  const json = stringifyPayload(payload);
  return json === null ? 0 : Buffer.byteLength(json, 'utf8');
}

/**
 * @param {any} node
 * @param {Set<unknown>} seen
 */
function truncateOversizedStrings(node, seen) {
  if (!node || typeof node !== 'object' || seen.has(node)) return;
  seen.add(node);
  for (const key of Object.keys(node)) {
    const value = node[key];
    if (typeof value === 'string') {
      const limit = key === 'diff' ? TRUNCATED_DIFF_CHARS : TRUNCATED_FIELD_CHARS;
      if (value.length > limit) {
        const dropped = value.length - limit;
        node[key] = `${value.slice(0, limit)}\n…[agy-gemini-duplex truncated ${dropped} chars]`;
      }
    } else if (value && typeof value === 'object') {
      truncateOversizedStrings(value, seen);
    }
  }
}

/**
 * Minimal, always-encodable frame used when the truncated payload is still over budget.
 * @param {any} payload
 * @param {number} originalBytes
 * @returns {Record<string, any>}
 */
function buildDegradedFrame(payload, originalBytes) {
  const source = payload && typeof payload === 'object' ? payload : {};
  const rawEvent = typeof source.event === 'string' ? source.event.trim() : '';
  /** @type {Record<string, any>} */
  const frame = {
    v: 1,
    event: (rawEvent || 'status_changed').slice(0, MAX_EVENT_NAME_CHARS),
    data: {
      code: 'FRAME_TRUNCATED',
      message: FRAME_TRUNCATION_HINT,
      diffTruncated: true,
      truncated: true,
      originalBytes: Number.isFinite(originalBytes) && originalBytes > 0 ? originalBytes : 0
    }
  };
  if (source.id !== undefined) frame.id = source.id;
  return frame;
}

/**
 * Shrink an oversized outbound payload below the Native Messaging ceiling.
 * Large `diff`/text fields are cut first; if the payload is still too big (e.g. a
 * huge non-string structure) a compact degraded frame with `diffTruncated: true`
 * is returned instead. Never throws, so callers cannot reject on a fat frame.
 * @param {any} payload
 * @returns {any}
 */
export function truncateNativeFramePayload(payload) {
  const json = stringifyPayload(payload);
  if (json === null) return buildDegradedFrame(payload, 0);
  const originalBytes = Buffer.byteLength(json, 'utf8');
  if (originalBytes <= SAFE_NATIVE_FRAME_BYTES) return payload;
  let clone;
  try {
    clone = JSON.parse(json);
  } catch {
    return buildDegradedFrame(payload, originalBytes);
  }
  if (!clone || typeof clone !== 'object') return buildDegradedFrame(payload, originalBytes);
  truncateOversizedStrings(clone, new Set());
  const data = clone.data && typeof clone.data === 'object' ? clone.data : (clone.data = {});
  data.diffTruncated = true;
  data.truncated = true;
  data.originalBytes = originalBytes;
  data.truncationHint = FRAME_TRUNCATION_HINT;
  const shrunk = stringifyPayload(clone);
  if (shrunk !== null && Buffer.byteLength(shrunk, 'utf8') <= SAFE_NATIVE_FRAME_BYTES) return clone;
  return buildDegradedFrame(payload, originalBytes);
}

/**
 * Incremental Native Messaging v1 frame reader.
 * @param {NodeJS.ReadableStream} stream
 * @param {(message: any) => void} onMessage
 * @param {(error: Error) => void} [onError]
 * @returns {() => void} detach function
 */
export function createNativeMessageReader(stream, onMessage, onError) {
  if (!stream || typeof stream.on !== 'function') {
    throw new TypeError('input stream is required');
  }
  /** @type {Buffer} */
  let buffer = Buffer.alloc(0);
  let closed = false;

  /** @param {Error} error */
  const report = (error) => {
    if (closed) return;
    if (typeof onError === 'function') onError(error);
  };

  /** @param {Buffer} chunk */
  const onData = (chunk) => {
    if (closed) return;
    buffer = buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([buffer, chunk]);
    for (;;) {
      if (buffer.length < 4) return;
      const length = buffer.readUInt32LE(0);
      if (length === 0) {
        report(codedError('BAD_LENGTH', 'Native message length must be positive'));
        return;
      }
      if (length > MAX_NATIVE_MESSAGE_BYTES) {
        report(codedError('MESSAGE_TOO_LARGE', `Native message exceeds ${MAX_NATIVE_MESSAGE_BYTES} bytes`));
        return;
      }
      if (buffer.length < 4 + length) return;
      const payload = buffer.subarray(4, 4 + length);
      buffer = buffer.subarray(4 + length);
      let parsed;
      try {
        parsed = JSON.parse(payload.toString('utf8'));
      } catch {
        report(codedError('INVALID_JSON', 'Native message is not valid JSON'));
        continue;
      }
      try {
        onMessage(parsed);
      } catch (error) {
        report(/** @type {Error} */ (error));
      }
    }
  };

  const onEnd = () => {
    if (closed) return;
    if (buffer.length > 0) {
      report(codedError('TRUNCATED_FRAME', 'Native message stream ended mid-frame'));
    }
    detach();
  };

  const onStreamError = (error) => report(/** @type {Error} */ (error));

  stream.on('data', onData);
  stream.on('end', onEnd);
  stream.on('error', onStreamError);

  function detach() {
    if (closed) return;
    closed = true;
    stream.removeListener('data', onData);
    stream.removeListener('end', onEnd);
    stream.removeListener('error', onStreamError);
  }

  return detach;
}

/**
 * @param {any} data
 * @param {string} [message]
 * @returns {{ v: 1, ok: false, error: { code: string, message: string } }}
 */
function errorEnvelope(data, message) {
  return { v: 1, ok: false, error: { code: data, message: message || data } };
}

/**
 * Resolve the loopback base URL from an explicit URL or the runtime file.
 * @param {string | undefined} serverUrl
 * @param {string} runtimeFilePath
 * @returns {Promise<{ baseUrl: string, nativeToken: string }>}
 */
async function resolveRuntime(serverUrl, runtimeFilePath) {
  let baseUrl = typeof serverUrl === 'string' ? serverUrl.trim() : '';
  let token = '';
  if (!baseUrl) {
    let raw;
    try {
      raw = await fs.promises.readFile(runtimeFilePath, 'utf8');
    } catch {
      throw codedError('RUNTIME_NOT_FOUND', `Inbound runtime file not found: ${runtimeFilePath}`);
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw codedError('RUNTIME_INVALID', 'Inbound runtime file is not valid JSON');
    }
    if (!parsed || typeof parsed.host !== 'string' || !Number.isInteger(parsed.port)) {
      throw codedError('RUNTIME_INVALID', 'Inbound runtime file is missing host/port');
    }
    baseUrl = `http://${parsed.host}:${parsed.port}`;
    token = typeof parsed.nativeToken === 'string' ? parsed.nativeToken : '';
  }
  const url = new URL(baseUrl);
  if (url.protocol !== 'http:' || !LOOPBACK_HOSTS.has(url.hostname)) {
    throw codedError('LOOPBACK_ONLY', 'Inbound control plane must be a 127.0.0.1 loopback URL');
  }
  url.pathname = url.pathname.replace(/\/+$/, '');
  url.search = '';
  url.hash = '';
  return { baseUrl: url.toString().replace(/\/+$/, ''), nativeToken: token };
}

/**
 * Owner-side Native Messaging v1 bridge to the loopback inbound MCP server.
 */
export class InboundNativeHostBridge {
  /**
   * @param {{ serverUrl?: string, nativeToken?: string, runtimeFilePath?: string, inputStream?: NodeJS.ReadableStream, outputStream?: NodeJS.WritableStream, fetchImpl?: typeof fetch }} [options]
   */
  constructor(options = {}) {
    this.serverUrl = options.serverUrl;
    // Only an explicit serverUrl pins the bridge; otherwise the runtime file is hot-discovered.
    this.explicitServerUrl = typeof options.serverUrl === 'string' && options.serverUrl.trim() !== '';
    this.nativeToken = options.nativeToken || '';
    this.runtimeFilePath =
      options.runtimeFilePath || path.join(process.cwd(), 'inbound-runtime.json');
    this.inputStream = options.inputStream || process.stdin;
    this.outputStream = options.outputStream || process.stdout;
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.started = false;
    this.resolvedServerUrl = '';
    /** @type {AbortController | null} */
    this.sseAbort = null;
    /** @type {Promise<void> | null} */
    this.sseLoop = null;
    /** @type {(() => void) | null} */
    this.detachReader = null;
    this.writeQueue = Promise.resolve();
    this.closed = false;
  }

  /** Start reading stdio and stream control-plane events to the extension. */
  async start() {
    if (this.started) return;
    if (typeof this.fetchImpl !== 'function') {
      throw codedError('FETCH_UNAVAILABLE', 'globalThis.fetch is unavailable; Node.js 18+ is required');
    }
    if (this.explicitServerUrl) {
      const runtime = await resolveRuntime(this.serverUrl, this.runtimeFilePath);
      this.resolvedServerUrl = runtime.baseUrl;
      if (!this.nativeToken) this.nativeToken = runtime.nativeToken;
      if (!this.nativeToken) {
        throw codedError('NATIVE_TOKEN_MISSING', 'nativeToken is required (constructor or runtime file)');
      }
    } else {
      try {
        await this.#discoverRuntime();
      } catch (error) {
        const code = String(/** @type {any} */ (error)?.code || '');
        // The owner may not have published the runtime file yet: keep stdio attached
        // and let the SSE loop pick the runtime up as soon as it appears.
        if (code !== 'RUNTIME_NOT_FOUND' && code !== 'RUNTIME_INVALID') throw error;
        this.resolvedServerUrl = '';
        if (!this.nativeToken) this.nativeToken = '';
      }
    }

    this.detachReader = createNativeMessageReader(
      this.inputStream,
      (message) => {
        void this.handleMessage(message).catch(() => {});
      },
      (error) => {
        void this
          .sendFrame({ v: 1, event: 'error', data: { code: error.code || 'STREAM_ERROR', message: error.message } })
          .catch(() => {});
      }
    );
    this.started = true;
    this.sseAbort = new AbortController();
    this.sseLoop = this.#runSseLoop(this.sseAbort.signal).catch(() => {});
  }

  /** Stop the SSE stream and detach stdio listeners. */
  async stop() {
    if (this.closed) return;
    this.closed = true;
    this.started = false;
    if (this.sseAbort) {
      this.sseAbort.abort();
      this.sseAbort = null;
    }
    if (this.detachReader) {
      this.detachReader();
      this.detachReader = null;
    }
    if (this.sseLoop) {
      await this.sseLoop.catch(() => {});
      this.sseLoop = null;
    }
    await this.writeQueue.catch(() => {});
  }

  /**
   * Encode a frame, degrading oversized or unserializable payloads instead of
   * throwing, so a fat diff can never surface as an unhandled rejection.
   * @param {any} payload
   * @returns {Buffer | null}
   */
  #encodeFrame(payload) {
    const direct = encodeFrameOrNull(payload);
    if (direct) return direct;
    const truncated = encodeFrameOrNull(truncateNativeFramePayload(payload));
    if (truncated) return truncated;
    return encodeFrameOrNull(buildDegradedFrame(payload, measurePayloadBytes(payload)));
  }

  /**
   * Write one Native Messaging frame, serialized to keep frames intact.
   * Resolves (never rejects): a failed write is swallowed so the host process survives.
   * @param {any} payload
   * @returns {Promise<void>}
   */
  async sendFrame(payload) {
    if (this.closed) return;
    const frame = this.#encodeFrame(payload);
    if (!frame) return;
    const next = this.writeQueue.then(
      () =>
        new Promise((resolve, reject) => {
          try {
            this.outputStream.write(frame, (error) => (error ? reject(error) : resolve(undefined)));
          } catch (error) {
            reject(error);
          }
        })
    );
    this.writeQueue = next.catch(() => {});
    await next.catch(() => {});
  }

  /**
   * Re-read the runtime file (hot discovery) and refresh base URL/token.
   * @returns {Promise<{ baseUrl: string, nativeToken: string }>}
   */
  async #discoverRuntime() {
    const runtime = await resolveRuntime(undefined, this.runtimeFilePath);
    this.resolvedServerUrl = runtime.baseUrl;
    if (runtime.nativeToken) this.nativeToken = runtime.nativeToken;
    return runtime;
  }

  /**
   * @param {AbortSignal} signal
   * @returns {Promise<void>}
   */
  #sleepRetry(signal) {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, SSE_RETRY_MS);
      if (typeof timer.unref === 'function') timer.unref();
      signal.addEventListener('abort', () => {
        clearTimeout(timer);
        resolve(undefined);
      }, { once: true });
    });
  }

  /**
   * @param {string} route
   * @param {{ method?: string, body?: any }} [options]
   * @returns {Promise<any>}
   */
  async #proxy(route, options = {}) {
    if (!this.explicitServerUrl) {
      try {
        await this.#discoverRuntime();
      } catch (error) {
        throw codedError('RUNTIME_NOT_FOUND', `Inbound runtime unavailable: ${String(/** @type {any} */ (error)?.message || error)}`);
      }
    }
    const headers = { 'X-Duplex-Native-Token': this.nativeToken };
    /** @type {RequestInit} */
    const init = {
      method: options.method || 'GET',
      headers,
      signal: AbortSignal.timeout(PROXY_TIMEOUT_MS)
    };
    if (options.body !== undefined) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(options.body);
    }
    let response;
    try {
      response = await this.fetchImpl(`${this.resolvedServerUrl}${route}`, init);
    } catch (error) {
      throw codedError('UNAVAILABLE', `Inbound control plane unreachable: ${String(/** @type {any} */ (error)?.message || error)}`);
    }
    let payload;
    try {
      payload = await response.json();
    } catch {
      throw codedError('INVALID_RESPONSE', 'Inbound control plane returned non-JSON');
    }
    if (!response.ok || payload?.ok === false) {
      const code = payload?.code || payload?.error?.code || `HTTP_${response.status}`;
      throw codedError(String(code), String(payload?.message || payload?.error?.message || `HTTP ${response.status}`));
    }
    return payload?.data ?? payload;
  }

  /**
   * Dispatch one extension request.
   * @param {any} message
   */
  async handleMessage(message) {
    const id = message && typeof message === 'object' ? message.id : undefined;
    const reply = (payload) => this.sendFrame(id === undefined ? payload : { ...payload, id });
    if (!message || typeof message !== 'object' || message.v !== 1 || typeof message.op !== 'string') {
      await reply(errorEnvelope('INVALID_REQUEST', 'Expected { v: 1, op: <string> }'));
      return;
    }
    try {
      switch (message.op) {
        case 'ping': {
          await reply({ v: 1, ok: true, data: { host: NATIVE_HOST_NAME } });
          return;
        }
        case 'dashboard.get': {
          const [status, approvals] = await Promise.all([
            this.#proxy('/internal/status'),
            this.#proxy('/internal/approvals')
          ]);
          await reply({ v: 1, ok: true, data: { status, ...approvals } });
          return;
        }
        case 'approvals.list': {
          await reply({ v: 1, ok: true, data: await this.#proxy('/internal/approvals') });
          return;
        }
        case 'approvals.decide': {
          if (typeof message.ticketId !== 'string' || typeof message.decision !== 'string') {
            await reply(errorEnvelope('INVALID_REQUEST', 'ticketId and decision are required'));
            return;
          }
          const data = await this.#proxy('/internal/approvals/decide', {
            method: 'POST',
            body: { ticketId: message.ticketId, decision: message.decision }
          });
          await reply({ v: 1, ok: true, data });
          return;
        }
        default: {
          await reply(errorEnvelope('UNKNOWN_OP', `Unknown op: ${message.op}`));
        }
      }
    } catch (error) {
      const code = String(/** @type {any} */ (error)?.code || 'INTERNAL_ERROR');
      await reply(errorEnvelope(code, String(/** @type {any} */ (error)?.message || error)));
    }
  }

  /**
   * @param {AbortSignal} signal
   */
  async #runSseLoop(signal) {
    while (!signal.aborted && !this.closed) {
      if (!this.explicitServerUrl) {
        try {
          await this.#discoverRuntime();
        } catch {
          await this.#sleepRetry(signal);
          continue;
        }
      }
      if (!this.resolvedServerUrl || !this.nativeToken) {
        await this.#sleepRetry(signal);
        continue;
      }
      try {
        const response = await this.fetchImpl(`${this.resolvedServerUrl}/internal/events`, {
          method: 'GET',
          headers: {
            'X-Duplex-Native-Token': this.nativeToken,
            accept: 'text/event-stream'
          },
          signal
        });
        if (!response.ok || !response.body) {
          throw codedError('SSE_HTTP_ERROR', `SSE failed with HTTP ${response.status}`);
        }
        await this.#consumeSse(response.body, signal);
      } catch (error) {
        if (signal.aborted || this.closed) return;
        await this
          .sendFrame({
            v: 1,
            event: 'error',
            data: { code: String(/** @type {any} */ (error)?.code || 'SSE_ERROR'), message: String(/** @type {any} */ (error)?.message || error) }
          })
          .catch(() => {});
      }
      if (signal.aborted || this.closed) return;
      await this.#sleepRetry(signal);
    }
  }

  /**
   * @param {ReadableStream<Uint8Array>} body
   * @param {AbortSignal} signal
   */
  async #consumeSse(body, signal) {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf('\n\n');
        while (boundary !== -1) {
          const chunk = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          this.#handleSseChunk(chunk);
          boundary = buffer.indexOf('\n\n');
        }
        if (signal.aborted || this.closed) return;
      }
    } finally {
      reader.releaseLock?.();
    }
  }

  /** @param {string} chunk */
  #handleSseChunk(chunk) {
    let event = 'message';
    /** @type {string[]} */
    const dataLines = [];
    for (const line of chunk.split(/\r?\n/)) {
      if (line.startsWith(':')) continue;
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length === 0) return;
    let parsed;
    try {
      parsed = JSON.parse(dataLines.join('\n'));
    } catch {
      return;
    }
    const payload = parsed && typeof parsed === 'object' && parsed.event ? parsed : { v: 1, event, data: parsed };
    if (!['approval_created', 'approval_decided', 'status_changed'].includes(String(payload.event))) return;
    void this.sendFrame({ v: 1, event: payload.event, data: payload.data }).catch(() => {});
  }
}

/**
 * @param {string} candidate
 * @param {string} main
 * @returns {boolean}
 */
function isSameModule(candidate, main) {
  if (!candidate || !main) return false;
  const a = path.resolve(candidate);
  const b = path.resolve(main);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
const thisPath = fileURLToPath(import.meta.url);

if (isSameModule(invokedPath, thisPath)) {
  const runtimeFilePath = process.env.DUPLEX_INBOUND_RUNTIME
    ? path.resolve(process.env.DUPLEX_INBOUND_RUNTIME)
    : path.join(process.env.DUPLEX_HOME || path.join(process.env.USERPROFILE || process.env.HOME || '.', '.agy-gemini-duplex'), 'inbound-runtime.json');
  const bridge = new InboundNativeHostBridge({ runtimeFilePath });
  const shutdown = async () => {
    await bridge.stop().catch(() => {});
    process.exit(0);
  };
  // Last-resort net: a rejected promise must never take the Native Host down.
  process.on('unhandledRejection', (reason) => {
    const error = /** @type {any} */ (reason);
    void bridge
      .sendFrame({
        v: 1,
        event: 'error',
        data: { code: String(error?.code || 'UNHANDLED_REJECTION'), message: String(error?.message || error) }
      })
      .catch(() => {});
  });
  bridge.start().catch(async (error) => {
    await bridge
      .sendFrame({ v: 1, ok: false, error: { code: error.code || 'START_FAILED', message: String(error.message || error) } })
      .catch(() => {});
    await bridge.stop().catch(() => {});
    process.exit(1);
  });
  bridge.inputStream.once?.('end', () => {
    void shutdown();
  });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      void shutdown();
    });
  }
}
