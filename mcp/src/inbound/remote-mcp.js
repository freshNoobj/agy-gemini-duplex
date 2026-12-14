// SPDX-License-Identifier: GPL-3.0-or-later
// Upstream MIT attribution: Copyright (c) 2026 Sword-New-New (Gemini-Bridge). See LICENSES/MIT-Gemini-Bridge.txt and NOTICE.
// Modified 2026-12-10 for agy-gemini-duplex: add opt-in loopback inbound MCP server with native-token control plane, SSE approvals, and workspace leases.
// @ts-check

import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { normalizeCustomInboundCommands, hardenSensitiveFilePermissions } from '../core/config.js';
import { checkOutboundFileAllowed } from '../core/dlp-guard.js';
import { canonicalizeProjectPath } from '../core/lock-broker.js';
import { appendUsageEntry } from '../core/usage-ledger.js';
import { ApprovalEngine, buildUnifiedDiff, tokenizeCommand } from './approval-engine.js';

const LOOPBACK_HOST = '127.0.0.1';
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_BATCH_READ_FILES = 25;
const MAX_BATCH_READ_BYTES = 4 * 1024 * 1024;
const MAX_DIRECTORY_ENTRIES = 500;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_COMMAND_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 60_000;
const LOCK_TTL_MS = 10 * 60_000;
const LOCK_RENEW_INTERVAL_MS = Math.max(1_000, Math.floor(LOCK_TTL_MS / 3));
const POSIX_KILL_GRACE_MS = 1_500;
const SSE_HEARTBEAT_MS = 25_000;
const MCP_SECRET_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;

// Headers that only a reverse proxy / tunnel edge can add. The loopback-only
// control plane must reject any request that carries one, so a public origin
// (Cloudflare Tunnel, Nginx) can never reach /internal/* even if misconfigured.
const PROXY_FORWARD_HEADERS = [
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-port',
  'cf-connecting-ip',
  'cf-ray',
  'true-client-ip',
  'x-real-ip',
  'forwarded'
];
const LOOPBACK_HOST_NAMES = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

const MCP_TOOLS = [
  {
    name: 'list_directory',
    description: 'List entries of a directory inside an allow-listed inbound project.',
    inputSchema: {
      type: 'object',
      properties: {
        project_path: { type: 'string', description: 'Allow-listed project root' },
        path: { type: 'string', description: 'Optional relative directory inside the project' }
      },
      required: ['project_path'],
      additionalProperties: false
    }
  },
  {
    name: 'read_file',
    description: 'Read a UTF-8 text file inside an allow-listed inbound project.',
    inputSchema: {
      type: 'object',
      properties: {
        project_path: { type: 'string' },
        file_path: { type: 'string', description: 'Absolute or project-relative file path' }
      },
      required: ['project_path', 'file_path'],
      additionalProperties: false
    }
  },
  {
    name: 'read_files',
    description: 'Read multiple UTF-8 text files inside an allow-listed inbound project in one batch.',
    inputSchema: {
      type: 'object',
      properties: {
        project_path: { type: 'string', description: 'Allow-listed project root' },
        file_paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'List of absolute or project-relative file paths to read'
        }
      },
      required: ['project_path', 'file_paths'],
      additionalProperties: false
    }
  },
  {
    name: 'write_file',
    description: 'Write a text file after owner approval, holding an exclusive inbound workspace lease.',
    inputSchema: {
      type: 'object',
      properties: {
        project_path: { type: 'string' },
        file_path: { type: 'string' },
        content: { type: 'string' },
        summary: { type: 'string' }
      },
      required: ['project_path', 'file_path', 'content'],
      additionalProperties: false
    }
  },
  {
    name: 'run_command',
    description: 'Run a command without a shell after owner approval, holding an exclusive inbound workspace lease.',
    inputSchema: {
      type: 'object',
      properties: {
        project_path: { type: 'string' },
        command: { type: 'string' },
        args: { type: 'array', items: { type: 'string' } },
        timeout_ms: { type: 'number' }
      },
      required: ['project_path', 'command'],
      additionalProperties: false
    }
  }
];

const SHELL_METACHARACTER_PATTERN = /[|&;`><\r\n]|\$\(/;

/**
 * Compare two strings without leaking length/timing information.
 * @param {unknown} actual
 * @param {unknown} expected
 * @returns {boolean}
 */
function timingSafeEqualString(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string' || actual.length === 0) return false;
  const a = Buffer.from(actual, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * @param {string} child
 * @param {string} parent
 * @returns {boolean}
 */
function isPathInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Overlap test on already-canonicalized paths (same helper semantics as the lock broker).
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function canonicalPathsOverlap(a, b) {
  if (!a || !b) return false;
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/**
 * Hostname part of a Host header value, tolerating bracketed IPv6 and ports.
 * @param {unknown} rawHost
 * @returns {string}
 */
function hostHeaderName(rawHost) {
  const raw = String(rawHost ?? '').trim().toLowerCase();
  if (!raw) return '';
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    return end === -1 ? raw : raw.slice(0, end + 1);
  }
  const firstColon = raw.indexOf(':');
  return firstColon === -1 ? raw : raw.slice(0, firstColon);
}

/**
 * The control plane only answers loopback Host headers. A public origin always
 * rewrites Host to its own domain, so anything else means the request came in
 * through a tunnel/reverse proxy instead of the local Native Host.
 * @param {unknown} rawHost
 * @returns {boolean}
 */
function isLoopbackHostHeader(rawHost) {
  if (rawHost === undefined || rawHost === null || String(rawHost).trim() === '') return true;
  const name = hostHeaderName(rawHost);
  if (!name) return false;
  return LOOPBACK_HOST_NAMES.has(name);
}

/**
 * @param {import('node:http').IncomingHttpHeaders} headers
 * @returns {string} the offending header name, or '' when none is present
 */
function findProxyForwardHeader(headers) {
  if (!headers) return '';
  for (const name of PROXY_FORWARD_HEADERS) {
    const value = headers[name];
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      if (value.some((item) => String(item).trim() !== '')) return name;
      continue;
    }
    if (String(value).trim() !== '') return name;
  }
  return '';
}

/**
 * Terminate a child and every descendant so no grandchild outlives a timeout.
 * Windows: `taskkill /T /F /PID` (argv only, never a shell).
 * POSIX: the child is started with `detached: true`, so killing `-pid` reaps the group.
 * @param {any} child
 * @param {boolean} isWindows
 */
function killProcessTree(child, isWindows) {
  const pid = Number(child?.pid);
  if (!Number.isInteger(pid) || pid <= 0) {
    try {
      child?.kill?.('SIGKILL');
    } catch {
      /* already gone */
    }
    return;
  }
  if (isWindows) {
    try {
      const killer = spawn('taskkill', ['/T', '/F', '/PID', String(pid)], {
        windowsHide: true,
        shell: false,
        stdio: 'ignore'
      });
      killer.on('error', () => {
        try {
          child.kill();
        } catch {
          /* already gone */
        }
      });
      killer.unref?.();
    } catch {
      /* fall through to the direct kill below */
    }
    try {
      child.kill();
    } catch {
      /* already gone */
    }
    return;
  }
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      child.kill('SIGTERM');
    } catch {
      /* already gone */
    }
  }
  const escalate = setTimeout(() => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
    }
  }, POSIX_KILL_GRACE_MS);
  if (typeof escalate.unref === 'function') escalate.unref();
}

/**
 * @param {string} input
 * @returns {Promise<string>}
 */
async function realpathIfExists(input) {
  try {
    return await fs.promises.realpath(input);
  } catch {
    return path.resolve(input);
  }
}

/**
 * Find the nearest existing ancestor so a not-yet-created target can be
 * validated against symlink escapes.
 * @param {string} target
 * @returns {Promise<string>}
 */
async function nearestExistingAncestor(target) {
  let current = path.resolve(target);
  for (;;) {
    try {
      await fs.promises.lstat(current);
      // Always resolve realpath on the existing ancestor so intermediate symlinks
      // (e.g. macOS /var -> /private/var) and Windows 8.3 short paths (RUNNER~1)
      // canonicalize identically to realRoot.
      return await fs.promises.realpath(current);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return current;
      current = parent;
    }
  }
}

/**
 * @param {string} code
 * @param {string} message
 * @param {Record<string, any>} [extra]
 */
function fail(code, message, extra) {
  return { ok: false, code, message, ...(extra || {}) };
}

/**
 * @param {http.ServerResponse} res
 * @param {number} status
 * @param {any} payload
 * @param {Record<string, string>} [headers]
 */
function sendJson(res, status, payload, headers) {
  if (res.writableEnded) return;
  const body = `${JSON.stringify(payload)}\n`;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...(headers || {})
  });
  res.end(body);
}

/**
 * Read a bounded JSON request body.
 * @param {http.IncomingMessage} req
 * @returns {Promise<any>}
 */
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Request body too large'), { code: 'BODY_TOO_LARGE' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('Invalid JSON body'), { code: 'INVALID_JSON' }));
      }
    });
    req.on('error', reject);
  });
}

/**
 * @typedef {Object} InboundRuntimeInfo
 * @property {boolean} running
 * @property {string} host
 * @property {number} port
 * @property {string} mcpPath
 * @property {string} runtimeFilePath
 */

/**
 * Opt-in loopback MCP server for Channel 3 inbound traffic.
 * It never starts itself; the owner must call start() explicitly.
 */
export class InboundRemoteMcpServer extends EventEmitter {
  /**
   * @param {{ config: any, lockBroker: any, approvalEngine?: ApprovalEngine, port?: number, host?: string, runtimeFilePath?: string, secretFilePath?: string }} options
   */
  constructor(options) {
    super();
    if (!options || !options.config) throw new TypeError('config is required');
    if (!options.lockBroker) throw new TypeError('lockBroker is required');
    this.config = options.config;
    this.lockBroker = options.lockBroker;
    this.approvalEngine = options.approvalEngine || new ApprovalEngine();
    this.port = Number.isInteger(options.port) ? options.port : 0;
    this.host = options.host || LOOPBACK_HOST;
    this.runtimeFilePath =
      options.runtimeFilePath ||
      path.join(String(this.config.homeDir || process.cwd()), 'inbound-runtime.json');
    this.secretFilePath =
      options.secretFilePath ||
      path.join(path.dirname(this.runtimeFilePath), 'inbound-secret.json');
    this.running = false;
    /** @type {http.Server | null} */
    this.server = null;
    this.mcpSecret = '';
    this.nativeToken = '';
    this.startedAt = '';
    /** @type {Set<http.ServerResponse>} */
    this.sseClients = new Set();
    /** @type {NodeJS.Timeout | null} */
    this.heartbeatTimer = null;
    /** @type {((ticket: any) => void) | null} */
    this.onTicket = null;
    /** @type {((ticket: any) => void) | null} */
    this.onDecision = null;
    this.boundPort = 0;
  }

  /** @returns {InboundRuntimeInfo} */
  getConnectionInfo() {
    return {
      running: this.running,
      host: this.host,
      port: this.boundPort,
      mcpPath: this.mcpSecret ? `/mcp/${this.mcpSecret}` : '',
      runtimeFilePath: this.runtimeFilePath
    };
  }

  /**
   * Resolve allowedInboundProjects, hot-reloading <homeDir>/config.json when present
   * so edits made outside this process take effect without restarting Sidecar/MCP.
   * @returns {string[]}
   */
  #getAllowedProjects() {
    if (typeof this.config?.homeDir === 'string' && this.config.homeDir.trim()) {
      try {
        const cfgPath = path.join(this.config.homeDir, 'config.json');
        const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        if (parsed && Array.isArray(parsed.allowedInboundProjects)) {
          return parsed.allowedInboundProjects.map((item) => String(item));
        }
      } catch {
        // Fall back to in-memory config when config.json does not exist (e.g. unit tests).
      }
    }
    return Array.isArray(this.config.allowedInboundProjects)
      ? this.config.allowedInboundProjects.map((item) => String(item))
      : [];
  }

  /**
   * Resolve optional allow-listed custom CLI commands, hot-reloading <homeDir>/config.json
   * when present so edits take effect without restarting Sidecar/MCP.
   * @returns {import('../core/config.js').CustomInboundCommand[]}
   */
  #getCustomCommands() {
    if (typeof this.config?.homeDir === 'string' && this.config.homeDir.trim()) {
      try {
        const cfgPath = path.join(this.config.homeDir, 'config.json');
        const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        if (parsed && parsed.customInboundCommands !== undefined) {
          return normalizeCustomInboundCommands(parsed.customInboundCommands);
        }
      } catch {
        // Fall back to in-memory config when config.json is missing or malformed.
      }
    }
    return normalizeCustomInboundCommands(this.config?.customInboundCommands);
  }

  /**
   * Build the MCP tool schema exposed in `tools/list` for a custom CLI command.
   * @param {import('../core/config.js').CustomInboundCommand} cmd
   */
  #buildCustomToolSchema(cmd) {
    /** @type {Record<string, any>} */
    const properties = {
      project_path: { type: 'string', description: 'Allow-listed project root' },
      timeout_ms: { type: 'number', description: 'Optional execution timeout in milliseconds' }
    };
    if (cmd.allowExtraArgs) {
      properties.args = {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional extra CLI arguments appended after configured fixed args'
      };
    }
    return {
      name: cmd.name,
      description: cmd.description,
      inputSchema: {
        type: 'object',
        properties,
        required: ['project_path'],
        additionalProperties: false
      }
    };
  }

  /**
   * Resolve the island UI language, hot-reloading <homeDir>/config.json so a
   * language switch written by the Sidecar takes effect without a restart.
   * @returns {'zh' | 'en'}
   */
  #getLang() {
    if (typeof this.config?.homeDir === 'string' && this.config.homeDir.trim()) {
      try {
        const cfgPath = path.join(this.config.homeDir, 'config.json');
        const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        if (parsed && (parsed.lang === 'zh' || parsed.lang === 'en')) return parsed.lang;
      } catch {
        // Fall back to in-memory config when config.json is missing or malformed.
      }
    }
    return this.config?.lang === 'en' ? 'en' : 'zh';
  }

  /** @returns {Record<string, any>} */
  status() {
    const allowed = this.#getAllowedProjects();
    const customCommands = this.#getCustomCommands();
    let activeLocks = [];
    /** @type {string | null} */
    let lockStoreError = null;
    try {
      activeLocks = this.lockBroker.listActive();
    } catch (error) {
      const err = /** @type {any} */ (error);
      lockStoreError = String(err?.code || err?.message || error);
    }
    return {
      running: this.running,
      host: this.host,
      port: this.boundPort,
      pid: process.pid,
      startedAt: this.startedAt || null,
      runtimeFilePath: this.runtimeFilePath,
      allowedInboundProjects: allowed,
      customInboundCommands: customCommands.map((cmd) => cmd.name),
      lang: this.#getLang(),
      pendingApprovals: this.approvalEngine.listPending().length,
      activeLocks,
      ...(lockStoreError ? { lockStoreError } : {})
    };
  }

  /** Push the current status to every SSE client (no-op while stopped). */
  broadcastStatus() {
    if (!this.running) return;
    this.#broadcast('status_changed', this.status());
  }

  /**
   * Load a persisted MCP path secret so restarting the inbound server keeps the
   * same public pairing URL. Falls back to generating and saving a new secret.
   * Priority: DUPLEX_INBOUND_MCP_SECRET env > config.inboundMcpSecret > inbound-secret.json > newly generated.
   * @returns {Promise<string>}
   */
  async #loadOrCreateMcpSecret() {
    const envSecret = typeof process.env.DUPLEX_INBOUND_MCP_SECRET === 'string'
      ? process.env.DUPLEX_INBOUND_MCP_SECRET.trim()
      : '';
    if (MCP_SECRET_PATTERN.test(envSecret)) return envSecret;

    const cfgSecret = typeof this.config?.inboundMcpSecret === 'string'
      ? this.config.inboundMcpSecret.trim()
      : '';
    if (MCP_SECRET_PATTERN.test(cfgSecret)) return cfgSecret;

    try {
      const raw = await fs.promises.readFile(this.secretFilePath, 'utf8');
      const parsed = JSON.parse(raw);
      const saved = typeof parsed?.mcpSecret === 'string' ? parsed.mcpSecret.trim() : '';
      if (MCP_SECRET_PATTERN.test(saved)) return saved;
    } catch {
      // File does not exist yet or is unreadable; generate a new secret below.
    }

    const generated = crypto.randomBytes(32).toString('hex');
    try {
      const dir = path.dirname(this.secretFilePath);
      await fs.promises.mkdir(dir, { recursive: true });
      const payload = `${JSON.stringify({ mcpSecret: generated, createdAt: new Date().toISOString() }, null, 2)}\n`;
      const tmp = `${this.secretFilePath}.${process.pid}.tmp`;
      await fs.promises.writeFile(tmp, payload, { encoding: 'utf8', mode: 0o600 });
      await fs.promises.chmod(tmp, 0o600).catch(() => {});
      try {
        await fs.promises.rename(tmp, this.secretFilePath);
      } catch (error) {
        if (['EEXIST', 'EPERM', 'EACCES'].includes(String(/** @type {any} */ (error)?.code))) {
          await fs.promises.unlink(this.secretFilePath).catch(() => {});
          await fs.promises.rename(tmp, this.secretFilePath);
        } else {
          await fs.promises.unlink(tmp).catch(() => {});
          throw error;
        }
      }
      await fs.promises.chmod(this.secretFilePath, 0o600).catch(() => {});
      hardenSensitiveFilePermissions(this.secretFilePath);
    } catch {
      // Best-effort persistence: still return the generated secret if the disk is read-only.
    }
    return generated;
  }

  /**
   * Explicitly start the inbound server. Idempotent while running.
   * @returns {Promise<InboundRuntimeInfo>}
   */
  async start() {
    if (this.running) return this.getConnectionInfo();
    if (this.host !== LOOPBACK_HOST) {
      throw new Error('INBOUND_LOOPBACK_ONLY: inbound MCP may only bind 127.0.0.1');
    }
    this.mcpSecret = await this.#loadOrCreateMcpSecret();
    this.nativeToken = crypto.randomBytes(32).toString('hex');
    this.startedAt = new Date().toISOString();

    const server = http.createServer((req, res) => {
      void this.#handleRequest(req, res).catch((error) => {
        if (!res.headersSent) {
          sendJson(res, 500, fail('INTERNAL_ERROR', String(error?.message || error)));
        } else if (!res.writableEnded) {
          res.end();
        }
      });
    });
    server.on('clientError', (_error, socket) => {
      if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    });
    this.server = server;

    await new Promise((resolve, reject) => {
      const onError = (error) => {
        server.removeListener('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        resolve(undefined);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(this.port, LOOPBACK_HOST);
    });

    const address = server.address();
    this.boundPort = typeof address === 'object' && address ? address.port : this.port;
    this.running = true;

    this.onTicket = (ticket) => this.#broadcast('approval_created', ticket);
    this.onDecision = (ticket) => this.#broadcast('approval_decided', ticket);
    this.approvalEngine.on('ticket', this.onTicket);
    this.approvalEngine.on('decision', this.onDecision);
    this.heartbeatTimer = setInterval(() => {
      for (const client of this.sseClients) {
        if (!client.writableEnded) client.write(': ping\n\n');
      }
    }, SSE_HEARTBEAT_MS);
    if (typeof this.heartbeatTimer.unref === 'function') this.heartbeatTimer.unref();

    await this.#writeRuntimeFile();
    this.emit('status_changed', { running: true, port: this.boundPort });
    return this.getConnectionInfo();
  }

  /** Stop the server, drop SSE clients, and remove the runtime file. */
  async stop() {
    if (!this.running && !this.server) return;
    this.running = false;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.onTicket) this.approvalEngine.removeListener('ticket', this.onTicket);
    if (this.onDecision) this.approvalEngine.removeListener('decision', this.onDecision);
    this.onTicket = null;
    this.onDecision = null;
    for (const client of this.sseClients) {
      if (!client.writableEnded) client.end();
    }
    this.sseClients.clear();
    const server = this.server;
    this.server = null;
    if (server) {
      await new Promise((resolve) => {
        server.close(() => resolve(undefined));
        setTimeout(resolve, 2000).unref?.();
      });
    }
    await this.#removeRuntimeFile();
    this.boundPort = 0;
    this.emit('status_changed', { running: false });
  }

  /** @param {Record<string, any>} payload */
  #broadcast(event, payload) {
    const frame = `event: ${event}\ndata: ${JSON.stringify({ v: 1, event, data: payload })}\n\n`;
    for (const client of this.sseClients) {
      if (!client.writableEnded) client.write(frame);
    }
  }

  async #writeRuntimeFile() {
    const dir = path.dirname(this.runtimeFilePath);
    await fs.promises.mkdir(dir, { recursive: true });
    const payload = {
      host: this.host,
      port: this.boundPort,
      nativeToken: this.nativeToken,
      mcpPath: `/mcp/${this.mcpSecret}`,
      pid: process.pid,
      startedAt: this.startedAt
    };
    const tmp = `${this.runtimeFilePath}.${process.pid}.tmp`;
    await fs.promises.writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    await fs.promises.chmod(tmp, 0o600).catch(() => {});
    await fs.promises.rename(tmp, this.runtimeFilePath);
    await fs.promises.chmod(this.runtimeFilePath, 0o600).catch(() => {});
    hardenSensitiveFilePermissions(this.runtimeFilePath);
  }

  async #removeRuntimeFile() {
    try {
      const raw = await fs.promises.readFile(this.runtimeFilePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && parsed.pid !== process.pid) return;
    } catch {
      return;
    }
    await fs.promises.unlink(this.runtimeFilePath).catch(() => {});
  }

  /**
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   */
  async #handleRequest(req, res) {
    const method = String(req.method || 'GET').toUpperCase();
    const url = new URL(String(req.url || '/'), `http://${LOOPBACK_HOST}`);
    const pathname = url.pathname;

    if (pathname === '/internal' || pathname.startsWith('/internal/')) {
      // Depth-in-depth isolation: the control plane is loopback-only. Reject any
      // proxy-forwarded request and any non-loopback Host before the token check.
      const forwardedHeader = findProxyForwardHeader(req.headers);
      const loopbackHost = isLoopbackHostHeader(req.headers.host);
      if (forwardedHeader || !loopbackHost) {
        sendJson(res, 403, fail('INTERNAL_LOOPBACK_ONLY', 'The /internal control plane is loopback-only', {
          reason: forwardedHeader ? `proxy-header:${forwardedHeader}` : 'non-loopback-host'
        }));
        return;
      }
      if (!timingSafeEqualString(req.headers['x-duplex-native-token'], this.nativeToken)) {
        sendJson(res, 401, fail('UNAUTHORIZED', 'Invalid or missing x-duplex-native-token'));
        return;
      }
      await this.#handleInternal(method, pathname, req, res);
      return;
    }

    const expectedMcpPath = `/mcp/${this.mcpSecret}`;
    if (pathname !== expectedMcpPath || !timingSafeEqualString(pathname, expectedMcpPath)) {
      sendJson(res, 404, fail('NOT_FOUND', 'Not found'));
      return;
    }
    if (method !== 'POST') {
      sendJson(res, 405, fail('METHOD_NOT_ALLOWED', 'Use POST'), { allow: 'POST' });
      return;
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      const code = /** @type {any} */ (error)?.code === 'BODY_TOO_LARGE' ? 'BODY_TOO_LARGE' : 'PARSE_ERROR';
      sendJson(res, code === 'BODY_TOO_LARGE' ? 413 : 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: code === 'BODY_TOO_LARGE' ? -32001 : -32700, message: String(/** @type {any} */ (error)?.message || error) }
      });
      return;
    }

    const response = await this.#handleMcpMessage(body);
    if (response === null) {
      res.writeHead(202, { 'cache-control': 'no-store' });
      res.end();
      return;
    }
    sendJson(res, 200, response);
  }

  /**
   * @param {string} method
   * @param {string} pathname
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   */
  async #handleInternal(method, pathname, req, res) {
    if (method === 'GET' && pathname === '/internal/status') {
      sendJson(res, 200, { ok: true, data: this.status() });
      return;
    }
    if (method === 'GET' && pathname === '/internal/approvals') {
      // `items` mirrors `pending` so the MV3 extension can normalize either field.
      const pending = this.approvalEngine.listPending();
      sendJson(res, 200, {
        ok: true,
        data: {
          pending,
          items: pending,
          history: this.approvalEngine.listHistory(50),
          activeLocks: this.lockBroker.listActive()
        }
      });
      return;
    }
    if (method === 'POST' && pathname === '/internal/approvals/decide') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (error) {
        sendJson(res, 400, fail('INVALID_REQUEST', String(/** @type {any} */ (error)?.message || error)));
        return;
      }
      try {
        const ticket = this.approvalEngine.decide({
          ticketId: String(body?.ticketId || ''),
          decision: String(body?.decision || '')
        });
        sendJson(res, 200, { ok: true, data: ticket });
      } catch (error) {
        const code = String(/** @type {any} */ (error)?.code || 'APPROVAL_ERROR');
        const status = code === 'APPROVAL_NOT_FOUND' ? 404 : code === 'APPROVAL_ALREADY_DECIDED' ? 409 : 400;
        sendJson(res, status, fail(code, String(/** @type {any} */ (error)?.message || error)));
      }
      return;
    }
    if (method === 'GET' && pathname === '/internal/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no'
      });
      res.write(`event: status_changed\ndata: ${JSON.stringify({ v: 1, event: 'status_changed', data: this.status() })}\n\n`);
      this.sseClients.add(res);
      req.on('close', () => {
        this.sseClients.delete(res);
      });
      return;
    }
    sendJson(res, 404, fail('NOT_FOUND', 'Not found'));
  }

  /**
   * @param {any} message
   * @returns {Promise<any | null>}
   */
  async #handleMcpMessage(message) {
    if (Array.isArray(message)) {
      const results = [];
      for (const item of message) {
        const result = await this.#handleMcpMessage(item);
        if (result) results.push(result);
      }
      return results.length > 0 ? results : null;
    }
    if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0') {
      return { jsonrpc: '2.0', id: message?.id ?? null, error: { code: -32600, message: 'Invalid Request' } };
    }
    const { id, method, params } = message;
    const isNotification = id === undefined || id === null;
    const respond = (result) => (isNotification ? null : { jsonrpc: '2.0', id, result });
    const respondError = (code, msg) =>
      isNotification ? null : { jsonrpc: '2.0', id, error: { code, message: msg } };

    if (method === 'initialize') {
      return respond({
        protocolVersion: '2024-11-05',
        serverInfo: { name: 'agy-gemini-duplex-inbound', version: '0.1.0' },
        capabilities: { tools: {} }
      });
    }
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return null;
    }
    if (method === 'ping') {
      return respond({});
    }
    if (method === 'tools/list') {
      const customTools = this.#getCustomCommands().map((cmd) => this.#buildCustomToolSchema(cmd));
      return respond({ tools: [...MCP_TOOLS, ...customTools] });
    }
    if (method === 'tools/call') {
      const name = params?.name;
      const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      let payload;
      try {
        payload = await this.#callTool(String(name || ''), args);
      } catch (error) {
        payload = fail('TOOL_ERROR', String(/** @type {any} */ (error)?.message || error));
      }
      // Silent local usage ledger (Channel 3 reverse channel); tool payload untouched.
      this.#recordInboundUsage(payload);
      return respond({
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        structuredContent: payload,
        isError: payload?.ok === false
      });
    }
    return respondError(-32601, `Method not found: ${String(method)}`);
  }

  /**
   * Best-effort byte count of what a tool call moved across the bridge.
   * @param {any} payload
   * @returns {number}
   */
  #estimatePayloadBytes(payload) {
    if (!payload || typeof payload !== 'object') return 0;
    const direct = Number(payload.bytes);
    if (Number.isFinite(direct) && direct > 0) return Math.floor(direct);
    const totalBytes = Number(payload.totalBytes);
    if (Number.isFinite(totalBytes) && totalBytes > 0) return Math.floor(totalBytes);
    if (typeof payload.content === 'string') return Buffer.byteLength(payload.content, 'utf8');
    let total = 0;
    if (Array.isArray(payload.files)) {
      for (const file of payload.files) {
        if (file && typeof file.content === 'string') total += Buffer.byteLength(file.content, 'utf8');
      }
    }
    if (typeof payload.stdout === 'string') total += Buffer.byteLength(payload.stdout, 'utf8');
    if (typeof payload.stderr === 'string') total += Buffer.byteLength(payload.stderr, 'utf8');
    if (total > 0) return total;
    if (Array.isArray(payload.entries)) {
      try {
        return Buffer.byteLength(JSON.stringify(payload.entries), 'utf8');
      } catch {
        return 0;
      }
    }
    return 0;
  }

  /**
   * Fire-and-forget Channel-3 ledger write; failures never affect the MCP reply.
   * @param {any} payload
   */
  #recordInboundUsage(payload) {
    try {
      appendUsageEntry(
        {
          channel: 3,
          calls: 1,
          bytesTransferred: this.#estimatePayloadBytes(payload)
        },
        { homeDir: typeof this.config?.homeDir === 'string' ? this.config.homeDir : undefined }
      );
    } catch {
      /* usage ledger must never break tool calls */
    }
  }

  /**
   * @param {string} name
   * @param {Record<string, any>} args
   * @returns {Promise<any>}
   */
  async #callTool(name, args) {
    if (name === 'list_directory') return this.#listDirectory(args);
    if (name === 'read_file') return this.#readFile(args);
    if (name === 'read_files') return this.#readFiles(args);
    if (name === 'write_file') return this.#writeFile(args);
    if (name === 'run_command') return this.#runCommand(args);
    const customCmd = this.#getCustomCommands().find((cmd) => cmd.name === name);
    if (customCmd) return this.#runCustomCommand(customCmd, args);
    return fail('UNKNOWN_TOOL', `Unknown tool: ${name}`);
  }

  /**
   * @param {string} projectPath
   * @returns {Promise<{ ok: true, projectRoot: string, realRoot: string } | { ok: false, code: string, message: string }>}
   */
  async #checkProject(projectPath) {
    const requested = String(projectPath || '').trim();
    if (!requested || requested.includes('\0')) {
      return fail('INVALID_PROJECT_PATH', 'project_path is required');
    }
    const roots = this.#getAllowedProjects();
    const resolved = path.resolve(requested);
    for (const rawRoot of roots) {
      if (typeof rawRoot !== 'string' || !rawRoot.trim()) continue;
      const root = path.resolve(rawRoot);
      if (!isPathInside(resolved, root)) continue;
      const realRoot = await realpathIfExists(root);
      const realProject = await realpathIfExists(resolved);
      if (isPathInside(realProject, realRoot)) {
        return { ok: true, projectRoot: resolved, realRoot };
      }
    }
    return fail('PROJECT_NOT_ALLOWED', 'project_path is not inside allowedInboundProjects');
  }

  /**
   * @param {string} projectRoot
   * @param {string} realRoot
   * @param {string} filePath
   * @param {{ allowMissing?: boolean }} [options]
   * @returns {Promise<{ ok: true, target: string, realTarget: string } | { ok: false, code: string, message: string }>}
   */
  async #resolveInsideProject(projectRoot, realRoot, filePath, options = {}) {
    const raw = String(filePath || '').trim();
    if (!raw || raw.includes('\0')) return fail('INVALID_PATH', 'file_path is required');
    const target = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(projectRoot, raw);
    if (!isPathInside(target, projectRoot)) {
      return fail('PATH_OUTSIDE_PROJECT', 'Target path escapes the project root');
    }
    let realTarget;
    try {
      realTarget = await fs.promises.realpath(target);
    } catch {
      if (!options.allowMissing) {
        return fail('NOT_FOUND', 'Target path does not exist');
      }
      const ancestor = await nearestExistingAncestor(path.dirname(target));
      realTarget = path.join(ancestor, path.basename(target));
    }
    if (!isPathInside(realTarget, realRoot)) {
      return fail('PATH_OUTSIDE_PROJECT', 'Target path escapes the project root via symlink');
    }
    return { ok: true, target, realTarget };
  }

  /**
   * Read-only sensitive-file screen for inbound file reads. Checks both the path the
   * caller asked for and the symlink-resolved realpath so a link named `notes.txt`
   * that points at `.env` is still blocked.
   * @param {string} requestedPath
   * @param {string} realPath
   * @returns {{ allowed: boolean, reason?: string }}
   */
  #screenSensitiveRead(requestedPath, realPath) {
    for (const candidate of [requestedPath, realPath]) {
      if (!candidate) continue;
      const verdict = checkOutboundFileAllowed(candidate);
      if (!verdict.allowed) return verdict;
    }
    return { allowed: true };
  }

  /** @param {Record<string, any>} args */
  async #listDirectory(args) {
    const project = await this.#checkProject(args.project_path);
    if (!project.ok) return project;
    const rel = typeof args.path === 'string' && args.path.trim() ? args.path : '.';
    const resolved = await this.#resolveInsideProject(project.projectRoot, project.realRoot, rel);
    if (!resolved.ok) return resolved;
    let stat;
    try {
      stat = await fs.promises.stat(resolved.target);
    } catch {
      return fail('NOT_FOUND', 'Directory does not exist');
    }
    if (!stat.isDirectory()) return fail('NOT_A_DIRECTORY', 'Target is not a directory');
    const dirents = await fs.promises.readdir(resolved.target, { withFileTypes: true });
    const entries = [];
    for (const dirent of dirents.slice(0, MAX_DIRECTORY_ENTRIES)) {
      const entryPath = path.join(resolved.target, dirent.name);
      let size = 0;
      try {
        size = (await fs.promises.lstat(entryPath)).size;
      } catch {
        size = 0;
      }
      entries.push({
        name: dirent.name,
        type: dirent.isDirectory() ? 'directory' : dirent.isFile() ? 'file' : 'other',
        size
      });
    }
    entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'directory' ? -1 : 1));
    return {
      ok: true,
      path: resolved.target,
      entries,
      truncated: dirents.length > entries.length
    };
  }

  /** @param {Record<string, any>} args */
  async #readFile(args) {
    const project = await this.#checkProject(args.project_path);
    if (!project.ok) return project;
    const resolved = await this.#resolveInsideProject(project.projectRoot, project.realRoot, args.file_path);
    if (!resolved.ok) return resolved;
    const screen = this.#screenSensitiveRead(resolved.target, resolved.realTarget);
    if (!screen.allowed) {
      return fail('BLOCKED_SENSITIVE_FILE', 'Sensitive file is blocked from inbound reads', {
        reason: screen.reason
      });
    }
    const stat = await fs.promises.stat(resolved.target).catch(() => null);
    if (!stat || !stat.isFile()) return fail('NOT_A_FILE', 'Target is not a file');
    if (stat.size > MAX_FILE_BYTES) {
      return fail('FILE_TOO_LARGE', `File exceeds ${MAX_FILE_BYTES} bytes`);
    }
    const content = await fs.promises.readFile(resolved.target, 'utf8');
    return { ok: true, path: resolved.target, content, size: stat.size, truncated: false };
  }

  /** @param {Record<string, any>} args */
  async #readFiles(args) {
    const project = await this.#checkProject(args.project_path);
    if (!project.ok) return project;
    if (!Array.isArray(args.file_paths) || args.file_paths.length === 0) {
      return fail('INVALID_FILE_PATHS', 'file_paths must be a non-empty array of file paths');
    }
    if (args.file_paths.length > MAX_BATCH_READ_FILES) {
      return fail('TOO_MANY_FILES', `Cannot read more than ${MAX_BATCH_READ_FILES} files per batch`);
    }

    /** @type {Array<Record<string, any>>} */
    const files = [];
    let succeeded = 0;
    let failed = 0;
    let blockedCount = 0;
    let totalBytes = 0;

    for (const rawPath of args.file_paths) {
      const label = typeof rawPath === 'string' ? rawPath : String(rawPath ?? '');
      if (typeof rawPath !== 'string' || !rawPath.trim()) {
        failed += 1;
        files.push({
          ok: false,
          file_path: label,
          code: 'INVALID_PATH',
          message: 'file_path must be a non-empty string'
        });
        continue;
      }
      const resolved = await this.#resolveInsideProject(project.projectRoot, project.realRoot, rawPath);
      if (!resolved.ok) {
        failed += 1;
        files.push({ ok: false, file_path: rawPath, code: resolved.code, message: resolved.message });
        continue;
      }
      const screen = this.#screenSensitiveRead(resolved.target, resolved.realTarget);
      if (!screen.allowed) {
        // Never echo the bytes: report the rejection only.
        blockedCount += 1;
        failed += 1;
        files.push({
          ok: false,
          file_path: rawPath,
          code: 'BLOCKED_SENSITIVE_FILE',
          message: 'Sensitive file is blocked from inbound reads',
          reason: screen.reason
        });
        continue;
      }
      const stat = await fs.promises.stat(resolved.target).catch(() => null);
      if (!stat || !stat.isFile()) {
        failed += 1;
        files.push({ ok: false, file_path: rawPath, code: 'NOT_A_FILE', message: 'Target is not a file' });
        continue;
      }
      if (stat.size > MAX_FILE_BYTES) {
        failed += 1;
        files.push({
          ok: false,
          file_path: rawPath,
          code: 'FILE_TOO_LARGE',
          message: `File exceeds ${MAX_FILE_BYTES} bytes`
        });
        continue;
      }
      if (totalBytes + stat.size > MAX_BATCH_READ_BYTES) {
        failed += 1;
        files.push({
          ok: false,
          file_path: rawPath,
          code: 'BATCH_SIZE_EXCEEDED',
          message: `Batch read exceeds ${MAX_BATCH_READ_BYTES} bytes limit`
        });
        continue;
      }
      const content = await fs.promises.readFile(resolved.target, 'utf8');
      totalBytes += stat.size;
      succeeded += 1;
      files.push({
        ok: true,
        file_path: rawPath,
        path: resolved.target,
        relativePath: path.relative(project.projectRoot, resolved.target).replace(/\\/g, '/'),
        content,
        size: stat.size,
        truncated: false
      });
    }

    return {
      ok: succeeded > 0,
      ...(succeeded === 0
        ? {
            code: blockedCount > 0 ? 'BLOCKED_SENSITIVE_FILE' : 'BATCH_READ_FAILED',
            message:
              blockedCount > 0
                ? 'All requested files were blocked as sensitive'
                : 'None of the requested files could be read'
          }
        : {}),
      projectPath: project.projectRoot,
      total: args.file_paths.length,
      succeeded,
      failed,
      ...(blockedCount > 0 ? { blocked: blockedCount } : {}),
      totalBytes,
      files
    };
  }

  /**
   * Read-only lock pre-flight: report an existing non-inbound lease on the project
   * without acquiring anything. Used to fail fast *before* an approval prompt so a
   * blocked workspace never leaves the owner staring at a ticket for a doomed call.
   * @param {string} projectPath
   * @returns {any | null}
   */
  #findBlockingLease(projectPath) {
    const canonical = canonicalizeProjectPath(projectPath);
    let active = [];
    try {
      active = this.lockBroker.listActive() || [];
    } catch {
      active = [];
    }
    for (const lease of active) {
      if (!lease || lease.owner === 'inbound') continue;
      const other =
        typeof lease.canonicalPath === 'string' && lease.canonicalPath
          ? lease.canonicalPath
          : canonicalizeProjectPath(lease.projectPath);
      if (canonicalPathsOverlap(canonical, other)) return lease;
    }
    return null;
  }

  /**
   * @param {any} lease
   * @returns {{ ok: false, code: string, message: string, conflict: any }}
   */
  #lockConflictFailure(lease) {
    return /** @type {any} */ (
      fail(lease?.owner === 'agy' ? 'WORKSPACE_LOCKED_BY_AGY' : 'WORKSPACE_LOCKED', 'Workspace is locked', {
        conflict: lease
      })
    );
  }

  /**
   * Acquire the exclusive inbound write lease. Only called after the owner has
   * approved the operation, so a human decision never parks the AGY write lock.
   * @param {string} projectRoot
   * @returns {{ ok: true, lease: any } | { ok: false, code: string, message: string, conflict?: any }}
   */
  #acquireWriteLease(projectRoot) {
    let result;
    try {
      result = this.lockBroker.acquire({
        projectPath: projectRoot,
        owner: 'inbound',
        channel: 'inbound-remote-mcp',
        ttlMs: LOCK_TTL_MS
      });
    } catch (error) {
      const err = /** @type {any} */ (error);
      return fail(String(err?.code || 'LOCK_OPERATION_FAILED'), String(err?.message || error));
    }
    if (result.ok) return { ok: true, lease: result.lease };
    return this.#lockConflictFailure(result.conflict);
  }

  /**
   * Keep a long-running lease alive by renewing it well before the TTL elapses.
   * @param {string} leaseId
   * @returns {() => void} stop function (idempotent)
   */
  #startLeaseHeartbeat(leaseId) {
    const timer = setInterval(() => {
      try {
        this.lockBroker.renew(leaseId, LOCK_TTL_MS);
      } catch {
        // Lease already released/expired: nothing left to protect.
      }
    }, LOCK_RENEW_INTERVAL_MS);
    if (typeof timer.unref === 'function') timer.unref();
    return () => clearInterval(timer);
  }

  /**
   * Spawn a shell-less child, capture bounded output, and terminate the entire
   * process tree when the timeout (or the output cap) is hit.
   * @param {{ executable: string, argv: string[], cwd: string, timeoutMs: number }} options
   * @returns {Promise<{ stdout: string, stderr: string, exitCode: number | null, signal: string | null }>}
   */
  #spawnCommand({ executable, argv, cwd, timeoutMs }) {
    const isWindows = process.platform === 'win32';
    return new Promise((resolve, reject) => {
      /** @type {any} */
      let child;
      try {
        child = spawn(executable, argv, {
          cwd,
          shell: false,
          windowsHide: true,
          // POSIX: own process group so the whole tree can be signalled via -pid.
          detached: !isWindows,
          stdio: ['ignore', 'pipe', 'pipe']
        });
      } catch (error) {
        reject(Object.assign(new Error(String(/** @type {any} */ (error)?.message || error)), {
          code: 'COMMAND_FAILED',
          stdout: '',
          stderr: ''
        }));
        return;
      }

      let stdout = '';
      let stderr = '';
      let capturedBytes = 0;
      let settled = false;
      let timedOut = false;
      let overflowed = false;
      /** @type {NodeJS.Timeout | null} */
      let timer = null;

      /** @param {string} message @param {string} code @param {number | null} exitCode */
      const failWith = (message, code, exitCode) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        timer = null;
        reject(
          Object.assign(new Error(message), {
            code,
            exitCode,
            timedOut,
            overflowed,
            stdout,
            stderr
          })
        );
      };

      const killTree = () => killProcessTree(child, isWindows);

      const collect = (chunk) => {
        const text = String(chunk);
        capturedBytes += Buffer.byteLength(text, 'utf8');
        if (capturedBytes > MAX_OUTPUT_BYTES) {
          overflowed = true;
          killTree();
          return false;
        }
        return true;
      };

      child.stdout?.on?.('data', (chunk) => {
        if (!collect(chunk)) return;
        stdout += String(chunk);
      });
      child.stderr?.on?.('data', (chunk) => {
        if (!collect(chunk)) return;
        stderr += String(chunk);
      });

      child.once?.('error', (error) => {
        failWith(
          `Command failed to start: ${String(/** @type {any} */ (error)?.message || error)}`,
          'COMMAND_FAILED',
          null
        );
      });

      child.once?.('close', (code, signal) => {
        if (settled) return;
        if (timedOut) {
          failWith(`Command timed out after ${timeoutMs} ms; process tree terminated`, 'COMMAND_TIMEOUT', null);
          return;
        }
        if (overflowed) {
          failWith(`Command output exceeded ${MAX_OUTPUT_BYTES} bytes; process tree terminated`, 'OUTPUT_TOO_LARGE', null);
          return;
        }
        if (typeof code === 'number' && code !== 0) {
          failWith(`Command exited with code ${code}`, 'COMMAND_FAILED', code);
          return;
        }
        if (signal) {
          failWith(`Command terminated by signal ${signal}`, 'COMMAND_FAILED', null);
          return;
        }
        settled = true;
        if (timer) clearTimeout(timer);
        timer = null;
        resolve({ stdout, stderr, exitCode: typeof code === 'number' ? code : null, signal: signal ?? null });
      });

      timer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        killTree();
        // Never hang the caller if the tree kill somehow does not surface a close event.
        const safety = setTimeout(() => {
          if (settled) return;
          failWith(`Command timed out after ${timeoutMs} ms; process tree terminated`, 'COMMAND_TIMEOUT', null);
        }, 3_000);
        if (typeof safety.unref === 'function') safety.unref();
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    });
  }

  /** @param {Record<string, any>} args */
  async #writeFile(args) {
    const project = await this.#checkProject(args.project_path);
    if (!project.ok) return project;
    if (typeof args.content !== 'string') {
      return fail('INVALID_CONTENT', 'content must be a string');
    }
    const resolved = await this.#resolveInsideProject(project.projectRoot, project.realRoot, args.file_path, {
      allowMissing: true
    });
    if (!resolved.ok) return resolved;

    // Fail fast on a workspace another owner already holds, without creating a
    // ticket for work we could never run.
    const blocked = this.#findBlockingLease(project.projectRoot);
    if (blocked) return this.#lockConflictFailure(blocked);

    const existing = await fs.promises.readFile(resolved.target, 'utf8').catch(() => '');
    const relPath = path.relative(project.projectRoot, resolved.target).replace(/\\/g, '/');
    const { diff, added, removed } = buildUnifiedDiff(existing, args.content, relPath);
    const approval = await this.approvalEngine.requestApproval({
      kind: 'write_file',
      projectPath: project.projectRoot,
      filePath: resolved.target,
      diff,
      summary:
        typeof args.summary === 'string' && args.summary.trim()
          ? args.summary.trim()
          : `Write ${relPath} (+${added}/-${removed})`
    });
    if (!approval.approved) {
      const code = approval.code === 'APPROVAL_TIMEOUT' ? 'APPROVAL_TIMEOUT' : 'APPROVAL_DENIED';
      return fail(code, code === 'APPROVAL_TIMEOUT' ? 'Write approval timed out' : 'Write was not approved', {
        decision: approval.decision,
        reason: approval.reason,
        ticketId: approval.ticket.id
      });
    }

    // Take the write lease only once the owner has approved: while the ticket sits
    // in the island waiting for a click, AGY keeps its own write access.
    const leaseResult = this.#acquireWriteLease(project.projectRoot);
    if (!leaseResult.ok) return leaseResult;
    const lease = leaseResult.lease;
    const stopHeartbeat = this.#startLeaseHeartbeat(lease.leaseId);
    try {
      await fs.promises.mkdir(path.dirname(resolved.target), { recursive: true });
      const existingStat = await fs.promises.stat(resolved.target).catch(() => null);
      const mode = existingStat ? existingStat.mode & 0o777 : 0o644;
      const tmp = path.join(
        path.dirname(resolved.target),
        `.${path.basename(resolved.target)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
      );
      await fs.promises.writeFile(tmp, args.content, { encoding: 'utf8', mode });
      await fs.promises.chmod(tmp, mode).catch(() => {});
      try {
        await fs.promises.rename(tmp, resolved.target);
      } catch (error) {
        if (['EEXIST', 'EPERM', 'EACCES'].includes(String(/** @type {any} */ (error)?.code))) {
          await fs.promises.unlink(resolved.target).catch(() => {});
          await fs.promises.rename(tmp, resolved.target);
        } else {
          await fs.promises.unlink(tmp).catch(() => {});
          throw error;
        }
      }
      return {
        ok: true,
        path: resolved.target,
        relativePath: relPath,
        added,
        removed,
        diff,
        ticketId: approval.ticket.id,
        bytes: Buffer.byteLength(args.content, 'utf8')
      };
    } finally {
      stopHeartbeat();
      try {
        this.lockBroker.release(lease.leaseId);
      } catch {
        // Best-effort cleanup when the shared lock store is contended or corrupted.
      }
    }
  }

  /**
   * Shared pre-flight + approval + lease/heartbeat + shell-less spawn runner used by
   * both `run_command` and allow-listed `customInboundCommands`. The write lease is
   * acquired only after approval, renewed periodically, and always released; a
   * timeout terminates the whole process tree.
   * @param {{
   *   projectRoot: string,
   *   executable: string,
   *   argv: string[],
   *   summary: string,
   *   timeoutMs: number,
   *   deniedMessage: string,
   *   extraMeta?: Record<string, any>
   * }} options
   */
  async #executeLockedCommand({ projectRoot, executable, argv, summary, timeoutMs, deniedMessage, extraMeta }) {
    const displayCommand = [executable, ...argv].join(' ');

    // Fail fast without a ticket when another owner already holds the workspace.
    const blocked = this.#findBlockingLease(projectRoot);
    if (blocked) return this.#lockConflictFailure(blocked);

    const approval = await this.approvalEngine.requestApproval({
      kind: 'run_command',
      projectPath: projectRoot,
      command: displayCommand,
      summary
    });
    if (!approval.approved) {
      const code = approval.code === 'APPROVAL_TIMEOUT' ? 'APPROVAL_TIMEOUT' : 'APPROVAL_DENIED';
      return fail(code, code === 'APPROVAL_TIMEOUT' ? 'Command approval timed out' : deniedMessage, {
        decision: approval.decision,
        reason: approval.reason,
        ticketId: approval.ticket.id
      });
    }

    // Acquire only after the human decision; the approval wait must not block AGY.
    const leaseResult = this.#acquireWriteLease(projectRoot);
    if (!leaseResult.ok) return leaseResult;
    const lease = leaseResult.lease;
    const stopHeartbeat = this.#startLeaseHeartbeat(lease.leaseId);
    const startedAt = Date.now();
    try {
      const { stdout, stderr } = await this.#spawnCommand({
        executable,
        argv,
        cwd: projectRoot,
        timeoutMs
      });
      return {
        ok: true,
        ...(extraMeta || {}),
        command: displayCommand,
        exitCode: 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        elapsedMs: Date.now() - startedAt,
        ticketId: approval.ticket.id
      };
    } catch (error) {
      const err = /** @type {any} */ (error);
      const timedOut = err?.code === 'COMMAND_TIMEOUT' || err?.timedOut === true;
      const overflowed = err?.code === 'OUTPUT_TOO_LARGE';
      return {
        ok: false,
        code: timedOut ? 'COMMAND_TIMEOUT' : overflowed ? 'OUTPUT_TOO_LARGE' : 'COMMAND_FAILED',
        message: String(err?.message || err),
        ...(extraMeta || {}),
        command: displayCommand,
        exitCode: typeof err?.exitCode === 'number' ? err.exitCode : null,
        stdout: String(err?.stdout || ''),
        stderr: String(err?.stderr || ''),
        elapsedMs: Date.now() - startedAt,
        ticketId: approval.ticket.id
      };
    } finally {
      stopHeartbeat();
      try {
        this.lockBroker.release(lease.leaseId);
      } catch {
        // Best-effort cleanup when the shared lock store is contended or corrupted.
      }
    }
  }

  /**
   * Execute an allow-listed custom CLI command configured via `customInboundCommands`.
   * Enforces project allowlist, WorkspaceLockBroker exclusive lease, and Shadow DOM approval.
   * @param {import('../core/config.js').CustomInboundCommand} cmd
   * @param {Record<string, any>} args
   */
  async #runCustomCommand(cmd, args) {
    const project = await this.#checkProject(args.project_path);
    if (!project.ok) return project;

    const argv = cmd.args.slice();
    if (args.args !== undefined) {
      if (!cmd.allowExtraArgs) {
        return fail('EXTRA_ARGS_FORBIDDEN', `Custom command ${cmd.name} does not accept extra arguments`);
      }
      if (!Array.isArray(args.args) || args.args.some((item) => typeof item !== 'string' || item.includes('\0'))) {
        return fail('INVALID_ARGS', 'args must be an array of strings');
      }
      argv.push(...args.args);
    }

    const baseTimeout = Number.isFinite(cmd.timeoutMs) && Number(cmd.timeoutMs) > 0
      ? Number(cmd.timeoutMs)
      : DEFAULT_COMMAND_TIMEOUT_MS;
    const timeoutMs =
      Number.isFinite(args.timeout_ms) && Number(args.timeout_ms) > 0
        ? Math.min(Math.floor(Number(args.timeout_ms)), MAX_COMMAND_TIMEOUT_MS)
        : Math.min(baseTimeout, MAX_COMMAND_TIMEOUT_MS);

    return this.#executeLockedCommand({
      projectRoot: project.projectRoot,
      executable: cmd.command,
      argv,
      summary: `[${cmd.name}] ${cmd.description}`,
      timeoutMs,
      deniedMessage: 'Custom command was not approved',
      extraMeta: { customTool: cmd.name }
    });
  }

  /** @param {Record<string, any>} args */
  async #runCommand(args) {
    const project = await this.#checkProject(args.project_path);
    if (!project.ok) return project;
    const command = typeof args.command === 'string' ? args.command.trim() : '';
    if (!command || command.includes('\0')) return fail('INVALID_COMMAND', 'command is required');

    let executable = command;
    /** @type {string[]} */
    let argv = [];
    if (args.args !== undefined) {
      if (!Array.isArray(args.args) || args.args.some((item) => typeof item !== 'string' || item.includes('\0'))) {
        return fail('INVALID_ARGS', 'args must be an array of strings');
      }
      argv = args.args.slice();
    } else {
      if (SHELL_METACHARACTER_PATTERN.test(command)) {
        return fail('SHELL_METACHARACTER_FORBIDDEN', 'Compound shell syntax is not allowed without an args array');
      }
      const parsed = tokenizeCommand(command);
      if (!parsed || parsed.length === 0) {
        return fail('INVALID_COMMAND', 'command could not be parsed into argv');
      }
      executable = parsed[0];
      argv = parsed.slice(1);
    }
    if (SHELL_METACHARACTER_PATTERN.test(executable)) {
      return fail('SHELL_METACHARACTER_FORBIDDEN', 'Executable name contains shell metacharacters');
    }

    const timeoutMs =
      Number.isFinite(args.timeout_ms) && Number(args.timeout_ms) > 0
        ? Math.min(Math.floor(Number(args.timeout_ms)), MAX_COMMAND_TIMEOUT_MS)
        : DEFAULT_COMMAND_TIMEOUT_MS;

    return this.#executeLockedCommand({
      projectRoot: project.projectRoot,
      executable,
      argv,
      summary: `Run ${[executable, ...argv].join(' ')}`,
      timeoutMs,
      deniedMessage: 'Command was not approved'
    });
  }
}

export { canonicalizeProjectPath };
