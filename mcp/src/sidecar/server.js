// SPDX-License-Identifier: GPL-3.0-or-later
// @ts-check

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  loadConfig,
  saveConfig,
  validateCustomOutputDir,
  normalizeTunnelMode,
  normalizeTunnelProtocol,
  validateNamedTunnelHostname,
  validateSshRemoteBind,
  detectForeignInboundOwner,
  inboundOwnershipError,
  hardenSensitiveFilePermissions
} from '../core/config.js';
// Namespace import for the SSH reverse-tunnel contract that core/config.js is
// growing in parallel; optionalExport() keeps the sidecar bootable either way.
import * as configExtras from '../core/config.js';
import { buildSanitizedDiagnostics } from '../core/diagnostics.js';
import { WorkspaceLockBroker } from '../core/lock-broker.js';
import { summarizeUsageLedger, resetUsageLedger } from '../core/usage-ledger.js';
// The real Outbound WebSocket hub is owned by mcp/src/index.js and started
// lazily there. The sidecar must never build a second (never-started) hub, so it
// only imports the pure token-store resolver to report whether the hub has been
// paired, without ever reading or exposing the token itself.
import { resolveOutboundTokenPath } from '../outbound-gemini/ws-hub.js';
import { OutboundGeminiCoordinator } from '../outbound-gemini/coordinator.js';
import { GoogleFlowAdapter } from '../outbound-media/flow-adapter.js';
import { ApprovalEngine } from '../inbound/approval-engine.js';
import { InboundRemoteMcpServer } from '../inbound/remote-mcp.js';
import { QuickTunnelManager } from '../inbound/tunnel.js';
import * as tunnelExtras from '../inbound/tunnel.js';
import { PANEL_HTML, renderPanelHtml } from './panel-html.js';

// Re-exported so existing importers keep working after the markup moved out.
export { PANEL_HTML, renderPanelHtml };

const LOOPBACK_HOST = '127.0.0.1';
const SERVICE_NAME = 'agy-gemini-duplex-sidecar';
const DEFAULT_SIDECAR_PORT = 8789;
const DEFAULT_CDP_PORT = 9333;
const DEFAULT_OUTBOUND_WS_PORT = 8791;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_CONFIG_STRING = 2048;
const MAX_TUNNEL_TOKEN_LENGTH = 4096;
const MAX_ALLOWED_PROJECTS = 100;
const MAX_LOCK_TTL_MS = 60 * 60_000;
const MIN_LOCK_TTL_MS = 1_000;
const UPDATE_TIMEOUT_MS = 5_000;
/** @type {readonly ['quick', 'named', 'ssh']} */
const TUNNEL_MODES = ['quick', 'named', 'ssh'];
const DEFAULT_SSH_REMOTE_PORT = 18080;
const MIN_SSH_REMOTE_PORT = 1024;
const MAX_SSH_REMOTE_PORT = 65535;
const SSH_HOST_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._@:-]{0,127}$/;
const MAX_SSH_HOST_SUGGESTIONS = 200;
const MAX_SSH_HOST_ALIAS_LENGTH = 128;

/** Bytes of entropy for the per-run local control-plane token (64 hex chars). */
const SIDECAR_TOKEN_BYTES = 32;
/**
 * Shape accepted both for generated tokens and for injected test tokens: no
 * underscore or whitespace, so the un-rendered `__DUPLEX_SIDECAR_TOKEN__`
 * placeholder can never be mistaken for a real credential.
 */
const SIDECAR_TOKEN_PATTERN = /^[A-Za-z0-9-]{16,256}$/;
/** Runtime handoff file for a standalone sidecar another process may reuse. */
const SIDECAR_RUNTIME_FILE = 'sidecar-runtime.json';
const SIDECAR_RUNTIME_VERSION = 1;
const OUTBOUND_HUB_PATH = '/bridge';
const OUTBOUND_HUB_HOST = '127.0.0.1';

/** @typedef {import('../core/config.js').DuplexConfig & { inboundPort?: number, outboundPort?: number }} SidecarConfig */

/**
 * Read the local package version without introducing any dependency.
 * @returns {string}
 */
function readVersion() {
  try {
    const pkgPath = fileURLToPath(new URL('../../package.json', import.meta.url));
    const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    return typeof parsed?.version === 'string' && parsed.version ? parsed.version : '0.1.0';
  } catch {
    return '0.1.0';
  }
}

const VERSION = readVersion();

/**
 * Remove credential-shaped keys from any JSON payload before it leaves the
 * sidecar. This is a defence-in-depth layer on top of explicit field mapping.
 * @param {unknown} value
 * @param {number} [depth]
 * @returns {any}
 */
function stripSecrets(value, depth = 0) {
  if (value === null || typeof value !== 'object') return value;
  if (depth > 12) return null;
  if (Array.isArray(value)) return value.map((item) => stripSecrets(item, depth + 1));
  /** @type {Record<string, any>} */
  const out = {};
  for (const [key, item] of Object.entries(/** @type {Record<string, any>} */ (value))) {
    if (/token|secret|password|passwd|authorization|apikey|api[_-]?key|cookie/i.test(key)) continue;
    out[key] = stripSecrets(item, depth + 1);
  }
  return out;
}

/**
 * Restrict inbound HTTP requests to loopback Host headers (DNS-rebinding defence).
 * @param {http.IncomingMessage} req
 * @returns {boolean}
 */
function isLoopbackHostHeader(req) {
  const host = String(req.headers.host || '').trim();
  if (!host) return false;
  return /^(127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i.test(host);
}

/**
 * Accept same-user browser POSTs only from the exact loopback origin that serves
 * this panel: scheme `http:`, host `127.0.0.1` / `localhost` / `[::1]`, and the
 * port this instance is actually listening on.
 *
 * A missing Origin is allowed because non-browser loopback callers (the
 * Antigravity `entry.mjs` proxy, `fetch` in tests, curl) do not send one — those
 * paths are gated by the mandatory `x-sidecar-token` header instead. A foreign
 * website origin, or any other local port (e.g. `http://127.0.0.1:9999`), is
 * rejected so a malicious local page cannot drive the control plane.
 * @param {http.IncomingMessage} req
 * @param {number} allowedPort
 * @returns {boolean}
 */
function isLoopbackOrigin(req, allowedPort) {
  const raw = req.headers.origin;
  if (!raw) return true;
  let parsed;
  try {
    parsed = new URL(String(raw));
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:') return false;
  if (parsed.username || parsed.password) return false;
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname.toLowerCase())) return false;
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port <= 0) return false;
  return port === Number(allowedPort);
}

/**
 * Generate the per-run local control-plane token.
 * @param {unknown} injected
 * @returns {string}
 */
function resolveSidecarToken(injected) {
  if (typeof injected === 'string') {
    const candidate = injected.trim();
    if (SIDECAR_TOKEN_PATTERN.test(candidate)) return candidate;
  }
  return crypto.randomBytes(SIDECAR_TOKEN_BYTES).toString('hex');
}

/**
 * Constant-time comparison of the presented `x-sidecar-token` header with the
 * token minted for this run. Missing, malformed, or wrong-length values fail
 * before `timingSafeEqual` is reached (it throws on unequal buffer lengths).
 * @param {http.IncomingMessage} req
 * @param {string} expected
 * @returns {boolean}
 */
function hasValidSidecarToken(req, expected) {
  const raw = req.headers['x-sidecar-token'];
  const provided = Array.isArray(raw) ? raw[0] : raw;
  if (typeof provided !== 'string' || !provided) return false;
  if (typeof expected !== 'string' || !expected) return false;
  const presented = Buffer.from(provided, 'utf8');
  const secret = Buffer.from(expected, 'utf8');
  if (presented.length !== secret.length) return false;
  try {
    return crypto.timingSafeEqual(presented, secret);
  } catch {
    return false;
  }
}

/**
 * @param {http.ServerResponse} res
 * @param {number} status
 * @param {Record<string, any>} payload
 * @param {Record<string, string>} [extraHeaders]
 */
function sendJson(res, status, payload, extraHeaders) {
  if (res.writableEnded) return;
  let body;
  try {
    body = `${JSON.stringify(stripSecrets(payload))}\n`;
  } catch {
    body = '{"ok":false,"code":"SERIALIZATION_ERROR"}\n';
    status = 500;
  }
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY',
    ...(extraHeaders || {})
  });
  res.end(body);
}

/**
 * Send JSON built purely from fixed numeric counters without the key-based
 * secret scrubber. The usage ledger legitimately carries `est*Tokens` counters,
 * which the generic `/token/i` key filter would otherwise strip.
 * @param {http.ServerResponse} res
 * @param {number} status
 * @param {Record<string, any>} payload
 */
function sendCounterJson(res, status, payload) {
  if (res.writableEnded) return;
  const body = `${JSON.stringify(payload)}\n`;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY'
  });
  res.end(body);
}

/**
 * Bounded JSON body reader.
 * @param {http.IncomingMessage} req
 * @returns {Promise<Record<string, any>>}
 */
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (code, message) => {
      if (settled) return;
      settled = true;
      const error = /** @type {Error & { code: string }} */ (new Error(message));
      error.code = code;
      reject(error);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        fail('BODY_TOO_LARGE', `Request body exceeds ${MAX_BODY_BYTES} bytes`);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          const error = /** @type {Error & { code: string }} */ (new Error('JSON body must be an object'));
          error.code = 'INVALID_JSON';
          reject(error);
          return;
        }
        resolve(parsed);
      } catch {
        const error = /** @type {Error & { code: string }} */ (new Error('Invalid JSON body'));
        error.code = 'INVALID_JSON';
        reject(error);
      }
    });
    req.on('error', (error) => fail('REQUEST_ABORTED', String(/** @type {any} */ (error)?.message || error)));
  });
}

/**
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
function boundedTtl(value, fallback) {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(MAX_LOCK_TTL_MS, Math.max(MIN_LOCK_TTL_MS, Math.floor(Number(value))));
}

/**
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function isNewerVersion(a, b) {
  const clean = (/** @type {string} */ value) => String(value || '').replace(/^v/i, '').split(/[.+-]/).slice(0, 3);
  const left = clean(a).map((part) => Number.parseInt(part, 10) || 0);
  const right = clean(b).map((part) => Number.parseInt(part, 10) || 0);
  for (let i = 0; i < 3; i += 1) {
    if (left[i] > right[i]) return true;
    if (left[i] < right[i]) return false;
  }
  return false;
}

/* ------------------------------------------------------------------ *
 * SSH reverse tunnel (mode: 'ssh') helpers
 *
 * core/config.js and inbound/tunnel.js are being extended with the same
 * contract in parallel. Every helper below prefers the exported
 * implementation and falls back to a local equivalent, so the sidecar keeps
 * booting and the panel keeps working whichever side lands first.
 * ------------------------------------------------------------------ */

/**
 * @param {any} module
 * @param {string} name
 * @returns {((...args: any[]) => any) | null}
 */
function optionalExport(module, name) {
  const candidate = module ? module[name] : null;
  return typeof candidate === 'function' ? candidate : null;
}

const externalValidateSshHost = optionalExport(configExtras, 'validateSshHost');
const externalNormalizeSshRemotePort = optionalExport(configExtras, 'normalizeSshRemotePort');
const externalValidateCustomOriginUrl = optionalExport(configExtras, 'validateCustomOriginUrl');
const externalBuildNginxSiteConfig = optionalExport(tunnelExtras, 'buildNginxSiteConfig');
const externalSetupRemoteNginx = optionalExport(tunnelExtras, 'setupRemoteNginx');
// Local SSH conveniences (host-alias discovery, opening ~/.ssh/config, opening a
// local terminal). Also landing in inbound/tunnel.js in parallel.
const externalListLocalSshHosts = optionalExport(tunnelExtras, 'listLocalSshHosts');
const externalOpenSshConfigFile = optionalExport(tunnelExtras, 'openSshConfigFile');
const externalOpenLocalSshTerminal = optionalExport(tunnelExtras, 'openLocalSshTerminal');

/**
 * Normalize the tunnel mode including the third 'ssh' (reverse proxy) mode.
 * @param {unknown} raw
 * @returns {'quick' | 'named' | 'ssh'}
 */
function normalizeTunnelModeValue(raw) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (value === 'ssh') return 'ssh';
  return normalizeTunnelMode(value);
}

/**
 * @param {unknown} raw
 * @returns {{ ok: boolean, value: string, error?: string }}
 */
function fallbackValidateSshHost(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: '' };
  if (typeof raw !== 'string') return { ok: false, value: '', error: 'SSH host alias must be a string' };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: '' };
  if (/[\u0000-\u001f\u007f\s]/.test(trimmed)) {
    return { ok: false, value: '', error: 'SSH host alias must not contain whitespace or control characters' };
  }
  if (!SSH_HOST_PATTERN.test(trimmed)) {
    return { ok: false, value: '', error: 'SSH host alias may only contain letters, digits, dot, underscore and dash' };
  }
  return { ok: true, value: trimmed };
}

/**
 * @param {unknown} raw
 * @returns {{ ok: boolean, value: string, error?: string }}
 */
function fallbackValidateCustomOriginUrl(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: '' };
  if (typeof raw !== 'string') return { ok: false, value: '', error: 'Public origin URL must be a string' };
  let trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: '' };
  if (/[\u0000-\u001f\u007f\s]/.test(trimmed)) {
    return { ok: false, value: '', error: 'Public origin URL must not contain whitespace or control characters' };
  }
  if (!/^https?:\/\//i.test(trimmed)) trimmed = `https://${trimmed}`;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, value: '', error: 'Public origin URL must be a valid URL (e.g. https://mcp.example.com)' };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, value: '', error: 'Public origin URL must start with https:// or http://' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, value: '', error: 'Public origin URL must not embed credentials' };
  }
  if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    return { ok: false, value: '', error: 'Public origin URL must be a bare origin without path, query or hash' };
  }
  if (!parsed.hostname || !parsed.hostname.includes('.')) {
    return { ok: false, value: '', error: 'Public origin URL needs a fully qualified domain (e.g. https://mcp.example.com)' };
  }
  return { ok: true, value: `${parsed.protocol}//${parsed.host}` };
}

/**
 * @param {unknown} raw
 * @param {number} [fallback]
 * @returns {number}
 */
function fallbackNormalizeSshRemotePort(raw, fallback = DEFAULT_SSH_REMOTE_PORT) {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < MIN_SSH_REMOTE_PORT || value > MAX_SSH_REMOTE_PORT) return fallback;
  return value;
}

/**
 * @param {{ hostname?: string, remotePort?: number, sslCertPath?: string, sslKeyPath?: string }} params
 * @returns {string}
 */
function fallbackBuildNginxSiteConfig({ hostname, remotePort, sslCertPath, sslKeyPath }) {
  const host = String(hostname || '').trim();
  const port = Number(remotePort) || DEFAULT_SSH_REMOTE_PORT;
  const certPath = String(sslCertPath || `/etc/letsencrypt/live/${host}/fullchain.pem`);
  const keyPath = String(sslKeyPath || `/etc/letsencrypt/live/${host}/privkey.pem`);
  return [
    'server {',
    '    listen 80;',
    `    server_name ${host};`,
    '    return 301 https://$host$request_uri;',
    '}',
    '',
    'server {',
    '    listen 443 ssl http2;',
    `    server_name ${host};`,
    '',
    `    ssl_certificate     ${certPath};`,
    `    ssl_certificate_key ${keyPath};`,
    '',
    '    location / {',
    `        proxy_pass http://127.0.0.1:${port};`,
    '        proxy_http_version 1.1;',
    '        proxy_set_header Host $host;',
    '        proxy_set_header X-Real-IP $remote_addr;',
    '        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;',
    '        proxy_set_header X-Forwarded-Proto $scheme;',
    '        proxy_set_header Upgrade $http_upgrade;',
    '        proxy_set_header Connection "upgrade";',
    '        proxy_buffering off;',
    '        proxy_read_timeout 3600s;',
    '        proxy_send_timeout 3600s;',
    '    }',
    '}',
    ''
  ].join('\n');
}

/**
 * @param {unknown} raw
 * @returns {{ ok: boolean, value: string, error?: string }}
 */
function validateSshHostSafe(raw) {
  if (!externalValidateSshHost) return fallbackValidateSshHost(raw);
  try {
    const result = externalValidateSshHost(raw);
    if (result && typeof result === 'object' && typeof result.ok === 'boolean') {
      return {
        ok: result.ok,
        value: typeof result.value === 'string' ? result.value : '',
        error: typeof result.error === 'string' ? result.error : undefined
      };
    }
    return { ok: false, value: '', error: 'validateSshHost returned an unexpected result' };
  } catch (error) {
    return { ok: false, value: '', error: String(/** @type {any} */ (error)?.message || error) };
  }
}

/**
 * @param {unknown} raw
 * @returns {{ ok: boolean, value: string, error?: string }}
 */
function validateCustomOriginUrlSafe(raw) {
  if (!externalValidateCustomOriginUrl) return fallbackValidateCustomOriginUrl(raw);
  try {
    const result = externalValidateCustomOriginUrl(raw);
    if (result && typeof result === 'object' && typeof result.ok === 'boolean') {
      return {
        ok: result.ok,
        value: typeof result.value === 'string' ? result.value : '',
        error: typeof result.error === 'string' ? result.error : undefined
      };
    }
    return { ok: false, value: '', error: 'validateCustomOriginUrl returned an unexpected result' };
  } catch (error) {
    return { ok: false, value: '', error: String(/** @type {any} */ (error)?.message || error) };
  }
}

/**
 * @param {unknown} raw
 * @param {number} [fallback]
 * @returns {number}
 */
function normalizeSshRemotePortSafe(raw, fallback = DEFAULT_SSH_REMOTE_PORT) {
  if (!externalNormalizeSshRemotePort) return fallbackNormalizeSshRemotePort(raw, fallback);
  try {
    return fallbackNormalizeSshRemotePort(externalNormalizeSshRemotePort(raw, fallback), fallback);
  } catch {
    return fallbackNormalizeSshRemotePort(raw, fallback);
  }
}

/**
 * @param {{ hostname?: string, remotePort?: number, sslCertPath?: string, sslKeyPath?: string }} params
 * @returns {string}
 */
function buildNginxSiteConfigSafe(params) {
  if (externalBuildNginxSiteConfig) {
    try {
      const rendered = externalBuildNginxSiteConfig(params);
      if (typeof rendered === 'string' && rendered.trim()) return rendered;
    } catch {
      /* fall through to the local template */
    }
  }
  return fallbackBuildNginxSiteConfig(params);
}

/**
 * @param {{ sshHost: string, customOriginUrl: string, remotePort: number, sslCertPath?: string, sslKeyPath?: string, hostname?: string }} params
 * @returns {Promise<Record<string, any>>}
 */
async function setupRemoteNginxSafe(params) {
  const fallbackConfig = () => buildNginxSiteConfigSafe(params);
  if (!externalSetupRemoteNginx) {
    return {
      ok: false,
      code: 'SSH_SETUP_UNAVAILABLE',
      error: 'The SSH reverse-tunnel installer is not exported by inbound/tunnel.js yet.',
      nginxConfig: fallbackConfig()
    };
  }
  try {
    const result = await externalSetupRemoteNginx(params);
    if (result && typeof result === 'object') {
      const nginxConfig =
        typeof result.nginxConfig === 'string' && result.nginxConfig.trim() ? result.nginxConfig : fallbackConfig();
      return { ...result, nginxConfig };
    }
    return {
      ok: false,
      code: 'SSH_SETUP_FAILED',
      error: 'setupRemoteNginx returned an unexpected result',
      nginxConfig: fallbackConfig()
    };
  } catch (error) {
    return {
      ok: false,
      code: String(/** @type {any} */ (error)?.code || 'SSH_SETUP_FAILED'),
      error: String(/** @type {any} */ (error)?.message || error),
      nginxConfig: fallbackConfig()
    };
  }
}

/**
 * List the Host aliases declared in the local ~/.ssh/config.
 * Hard contract: only alias strings leave this function — never keys, ports,
 * user names or any other directive.
 * @returns {Promise<{ ok: boolean, exists: boolean, configPath: string, hosts: string[], code?: string, message?: string }>}
 */
async function listLocalSshHostsSafe() {
  if (!externalListLocalSshHosts) {
    return {
      ok: false,
      exists: false,
      configPath: '',
      hosts: [],
      code: 'SSH_HOSTS_UNAVAILABLE',
      message: 'listLocalSshHosts() is not exported by inbound/tunnel.js yet.'
    };
  }
  try {
    const result = await externalListLocalSshHosts();
    if (result && typeof result === 'object' && result.ok === false) {
      return {
        ok: false,
        exists: Boolean(result.exists),
        configPath: typeof result.configPath === 'string' ? result.configPath : '',
        hosts: [],
        code: String(result.code || 'SSH_HOSTS_FAILED'),
        message: String(result.error || result.message || 'Unable to read the local SSH config')
      };
    }
    const rawHosts = result && Array.isArray(result.hosts) ? result.hosts : [];
    /** @type {string[]} */
    const hosts = [];
    for (const item of rawHosts) {
      if (typeof item !== 'string') continue;
      const alias = item.trim();
      if (!alias || alias.length > MAX_SSH_HOST_ALIAS_LENGTH) continue;
      if (/[\u0000-\u001f\u007f\s]/.test(alias)) continue;
      if (hosts.includes(alias)) continue;
      hosts.push(alias);
      if (hosts.length >= MAX_SSH_HOST_SUGGESTIONS) break;
    }
    return {
      ok: true,
      exists: Boolean(result && result.exists),
      configPath: typeof result?.configPath === 'string' ? result.configPath : '',
      hosts
    };
  } catch (error) {
    return {
      ok: false,
      exists: false,
      configPath: '',
      hosts: [],
      code: String(/** @type {any} */ (error)?.code || 'SSH_HOSTS_FAILED'),
      message: String(/** @type {any} */ (error)?.message || error)
    };
  }
}

/**
 * Open ~/.ssh/config with the OS default handler.
 * @returns {Promise<{ ok: boolean, target?: string, code?: string, message?: string }>}
 */
async function openSshConfigFileSafe() {
  if (!externalOpenSshConfigFile) {
    return {
      ok: false,
      code: 'SSH_CONFIG_UNAVAILABLE',
      message: 'openSshConfigFile() is not exported by inbound/tunnel.js yet.'
    };
  }
  try {
    const result = await externalOpenSshConfigFile();
    const target =
      typeof result?.target === 'string'
        ? result.target
        : typeof result?.configPath === 'string'
          ? result.configPath
          : '';
    if (result && typeof result === 'object' && result.ok === false) {
      return {
        ok: false,
        target,
        code: String(result.code || 'SSH_CONFIG_OPEN_FAILED'),
        message: String(result.error || result.message || 'Unable to open the SSH config file')
      };
    }
    return { ok: true, target };
  } catch (error) {
    return {
      ok: false,
      code: String(/** @type {any} */ (error)?.code || 'SSH_CONFIG_OPEN_FAILED'),
      message: String(/** @type {any} */ (error)?.message || error)
    };
  }
}

/**
 * Open a local terminal that runs `ssh <alias>` so the user can confirm the host
 * fingerprint, type a sudo password, or debug by hand.
 * @param {{ sshHost: string }} params
 * @returns {Promise<{ ok: boolean, sshHost?: string, code?: string, message?: string }>}
 */
async function openLocalSshTerminalSafe(params) {
  if (!externalOpenLocalSshTerminal) {
    return {
      ok: false,
      code: 'SSH_TERMINAL_UNAVAILABLE',
      message: 'openLocalSshTerminal() is not exported by inbound/tunnel.js yet.'
    };
  }
  try {
    const result = await externalOpenLocalSshTerminal(params);
    if (result && typeof result === 'object' && result.ok === false) {
      return {
        ok: false,
        code: String(result.code || 'SSH_TERMINAL_OPEN_FAILED'),
        message: String(result.error || result.message || 'Unable to open a local terminal')
      };
    }
    return { ok: true, sshHost: params.sshHost };
  } catch (error) {
    return {
      ok: false,
      code: String(/** @type {any} */ (error)?.code || 'SSH_TERMINAL_OPEN_FAILED'),
      message: String(/** @type {any} */ (error)?.message || error)
    };
  }
}

/**
 * Resolve SSH reverse-tunnel parameters from the request body, falling back to
 * the persisted configuration. Body values always win when present.
 * @param {Record<string, any>} body
 * @param {Record<string, any>} config
 * @returns {{ ok: true, sshHost: string, customOriginUrl: string, remotePort: number } | { ok: false, code: string, message: string }}
 */
function resolveSshTunnelParams(body, config) {
  const source = body && typeof body === 'object' ? body : {};
  const has = (/** @type {string} */ key) => Object.prototype.hasOwnProperty.call(source, key);

  const hostCheck = validateSshHostSafe(has('sshHost') ? source.sshHost : config.sshHost);
  if (!hostCheck.ok) {
    return { ok: false, code: 'INVALID_SSH_HOST', message: hostCheck.error || 'sshHost is not a valid SSH host alias' };
  }

  const originCheck = validateCustomOriginUrlSafe(
    has('customOriginUrl') ? source.customOriginUrl : config.customOriginUrl
  );
  if (!originCheck.ok) {
    return {
      ok: false,
      code: 'INVALID_CUSTOM_ORIGIN_URL',
      message: originCheck.error || 'customOriginUrl is not a valid public HTTPS origin'
    };
  }

  const portInput = has('sshRemotePort') ? source.sshRemotePort : config.sshRemotePort;
  if (portInput !== undefined && portInput !== null && String(portInput).trim() !== '') {
    const portNum = Number(portInput);
    if (!Number.isInteger(portNum) || portNum < MIN_SSH_REMOTE_PORT || portNum > MAX_SSH_REMOTE_PORT) {
      return {
        ok: false,
        code: 'INVALID_SSH_REMOTE_PORT',
        message: `sshRemotePort must be an integer between ${MIN_SSH_REMOTE_PORT} and ${MAX_SSH_REMOTE_PORT}`
      };
    }
  }

  return {
    ok: true,
    sshHost: hostCheck.value,
    customOriginUrl: originCheck.value,
    remotePort: normalizeSshRemotePortSafe(portInput, DEFAULT_SSH_REMOTE_PORT)
  };
}

/**
 * Map a tunnel error code to an HTTP status code.
 * @param {string} code
 * @returns {number}
 */
function tunnelErrorStatus(code) {
  if (code === 'QUICK_TUNNEL_RATE_LIMITED') return 429;
  if (code === 'NAMED_TUNNEL_AUTH_FAILED') return 401;
  if (code === 'CLOUDFLARED_NOT_FOUND') return 503;
  if (code === 'QUICK_TUNNEL_EDGE_UNREACHABLE') return 502;
  if (code === 'QUICK_TUNNEL_TIMEOUT') return 504;
  if (code.startsWith('SSH_')) return 502;
  if (
    code === 'INVALID_PORT' ||
    code === 'INVALID_HOSTNAME' ||
    code === 'NAMED_TUNNEL_TOKEN_REQUIRED' ||
    code === 'INVALID_SSH_HOST' ||
    code === 'INVALID_CUSTOM_ORIGIN_URL' ||
    code === 'INVALID_SSH_REMOTE_PORT' ||
    code === 'SSH_HOST_REQUIRED' ||
    code === 'CUSTOM_ORIGIN_URL_REQUIRED'
  ) {
    return 400;
  }
  if (code === 'INBOUND_NOT_RUNNING' || code === 'MCP_PATH_UNAVAILABLE') return 409;
  return 500;
}

/**
 * Read the Outbound hub state from `$DUPLEX_HOME` only: the configured port and
 * whether a bridge token file has already been minted. The token itself is never
 * read into this process, never returned, and no `?token=` URL is ever built.
 * @param {string} homeDir
 * @param {number} [configuredPort]
 * @returns {{ port: number, authFile: string, authConfigured: boolean }}
 */
function readOutboundHubConfigState(homeDir, configuredPort) {
  const authFile = path.basename(resolveOutboundTokenPath({ DUPLEX_HOME: homeDir }));
  let authConfigured = false;
  try {
    const tokenPath = resolveOutboundTokenPath({ DUPLEX_HOME: homeDir });
    const stat = fs.statSync(tokenPath);
    authConfigured = stat.isFile() && stat.size > 0;
  } catch {
    authConfigured = false;
  }
  return {
    port: Number.isInteger(configuredPort) && Number(configuredPort) > 0 ? Number(configuredPort) : DEFAULT_OUTBOUND_WS_PORT,
    authFile,
    authConfigured
  };
}

/**
 * Transport surface handed to OutboundGeminiCoordinator when this process does
 * not own the hub (the real hub lives in mcp/src/index.js).
 *
 * It reports the configured endpoint and pairing state and refuses to dispatch:
 * building a throwaway hub here would bind nothing, so the previous code only
 * leaked an unreferenced object that never accepted a single connection.
 * @param {{ port: number, authConfigured: boolean, authFile: string }} state
 * @returns {Record<string, any>}
 */
function createDormantOutboundTransport(state) {
  /** @param {string} message */
  const unavailable = (message) => {
    const error = /** @type {Error & { code: string }} */ (new Error(message));
    error.code = 'OUTBOUND_HUB_NOT_RUNNING';
    return error;
  };
  return {
    /**
     * @returns {Record<string, any>}
     */
    status() {
      return {
        available: true,
        running: false,
        host: OUTBOUND_HUB_HOST,
        port: Number(state.port) || DEFAULT_OUTBOUND_WS_PORT,
        path: OUTBOUND_HUB_PATH,
        clients: [],
        clientsCount: 0,
        pendingRequests: 0,
        authConfigured: Boolean(state.authConfigured),
        authFile: state.authFile,
        managedExternally: true,
        lastError: null
      };
    },
    async dispatchPrompt() {
      throw unavailable('The Outbound hub is owned by the MCP server process; start it there before asking Web Gemini.');
    },
    async dispatchImage() {
      throw unavailable('The Outbound hub is owned by the MCP server process; start it there before generating media.');
    },
    cancel() {
      return false;
    }
  };
}

/**
 * Loopback-only local control panel for the three-channel Duplex architecture.
 */
export class DuplexSidecarServer {
  /** @type {http.Server | null} */
  #server = null;
  /** @type {Set<import('node:net').Socket>} */
  #sockets = new Set();
  /** @type {QuickTunnelManager} */
  #tunnelManager;
  /** @type {string} */
  #sidecarToken;
  /**
   * P1-11: refuse to start a second Inbound instance when another live process
   * already owns `$DUPLEX_HOME/inbound-runtime.json`. Disabled automatically when
   * a caller injects its own `inboundServer` (the caller then owns lifecycle).
   * @type {boolean}
   */
  #checkInboundOwnership;

  /**
   * @param {{
   *   config?: SidecarConfig,
   *   host?: string,
   *   port?: number,
   *   lockBroker?: any,
   *   outboundCoordinator?: any,
   *   flowAdapter?: any,
   *   inboundServer?: any,
   *   approvalEngine?: any,
   *   tunnelManager?: any,
   *   fetchImpl?: typeof fetch,
   *   persistConfig?: boolean,
   *   sidecarToken?: string,
   *   inboundOwnershipCheck?: boolean
   * }} [options]
   */
  constructor(options = {}) {
    if (options.host && options.host !== LOOPBACK_HOST) {
      throw new Error('SIDECAR_LOOPBACK_ONLY: the sidecar may only bind 127.0.0.1');
    }
    if (options.config && !options.config.homeDir) {
      throw new TypeError('config.homeDir is required');
    }

    this.host = LOOPBACK_HOST;
    this.config = /** @type {SidecarConfig} */ (options.config || loadConfig());
    this.port =
      Number.isInteger(options.port) && Number(options.port) >= 0
        ? Number(options.port)
        : Number.isInteger(this.config.sidecarPort) && Number(this.config.sidecarPort) > 0
          ? Number(this.config.sidecarPort)
          : DEFAULT_SIDECAR_PORT;
    this.boundPort = 0;
    this.version = VERSION;
    /**
     * Single-run local control-plane credential. Every `POST /api/*` must echo it
     * in `x-sidecar-token`; it is injected into the served panel markup and is
     * never part of any JSON response. Injectable so tests can pin a value.
     */
    this.#sidecarToken = resolveSidecarToken(options.sidecarToken);
    this.#checkInboundOwnership =
      typeof options.inboundOwnershipCheck === 'boolean'
        ? options.inboundOwnershipCheck
        : !options.inboundServer;
    this.persistConfig = options.persistConfig !== false;
    this.fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : globalThis.fetch;
    this.createdAt = Date.now();
    this.startedAt = 0;

    this.inboundServer =
      options.inboundServer ||
      null;
    this.lockBroker = options.lockBroker || this.inboundServer?.lockBroker || new WorkspaceLockBroker({
      storePath: path.join(this.config.homeDir, 'workspace-locks.json')
    });
    this.approvalEngine =
      options.approvalEngine || this.inboundServer?.approvalEngine || new ApprovalEngine();

    if (!this.inboundServer) {
      this.inboundServer = new InboundRemoteMcpServer({
        config: this.config,
        lockBroker: this.lockBroker,
        approvalEngine: this.approvalEngine,
        port: Number.isInteger(this.config.inboundPort) ? Number(this.config.inboundPort) : Number(process.env.DUPLEX_INBOUND_PORT || 8792)
      });
    }

    this.#tunnelManager = options.tunnelManager || new QuickTunnelManager();

    this.flowAdapter =
      options.flowAdapter ||
      new GoogleFlowAdapter({ config: /** @type {any} */ (this.config) });

    if (options.outboundCoordinator) {
      this.outboundCoordinator = options.outboundCoordinator;
    } else {
      // P0-1: no OutboundGeminiWsHub is constructed here. The old local `hub`
      // was never started and immediately dropped, so it held no listener, no
      // token, and no clients — only a coordinator wired to a dead transport.
      const hubState = readOutboundHubConfigState(this.config.homeDir, Number(this.config.outboundPort));
      this.outboundCoordinator = new OutboundGeminiCoordinator({
        config: /** @type {any} */ (this.config),
        transport: createDormantOutboundTransport(hubState)
      });
    }
  }

  /** True while the loopback HTTP listener is bound. */
  get running() {
    return Boolean(this.#server);
  }

  /**
   * Read-only view of the per-run control-plane token, for the in-process
   * launcher (`sidecars/duplex_panel/entry.mjs`) that proxies POSTs. It is never
   * serialized into any JSON response.
   * @returns {string}
   */
  get sidecarToken() {
    return this.#sidecarToken;
  }

  /* ------------------------------------------------------------------ *
   * Lifecycle
   * ------------------------------------------------------------------ */

  /**
   * Bind the loopback listener and honor opt-in auto-start preferences.
   * @returns {Promise<{ host: string, port: number, url: string }>}
   */
  async start() {
    if (this.#server) return this.getAddress();

    const server = http.createServer((req, res) => {
      void this.#handle(req, res).catch((error) => {
        if (!res.headersSent) {
          sendJson(res, 500, {
            ok: false,
            code: 'INTERNAL_ERROR',
            message: 'The sidecar could not process this request.'
          });
        } else if (!res.writableEnded) {
          res.end();
        }
        void error;
      });
    });
    server.keepAliveTimeout = 5_000;
    server.requestTimeout = 30_000;
    server.headersTimeout = 15_000;
    server.on('connection', (socket) => {
      this.#sockets.add(socket);
      socket.on('close', () => this.#sockets.delete(socket));
    });
    server.on('clientError', (_error, socket) => {
      if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    });
    this.#server = server;

    await new Promise((resolve, reject) => {
      const onError = (error) => {
        server.removeListener('listening', onListening);
        this.#server = null;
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
    this.port = this.boundPort;
    this.startedAt = Date.now();
    this.#publishRuntimeState();

    if (this.config.inboundAutoStart) {
      try {
        await this.#startInboundServer();
      } catch {
        /* auto-start failure must not prevent the sidecar panel from booting */
      }
    }
    if (this.config.tunnelAutoStart && this.#inboundSnapshot().running) {
      try {
        await this.#startConfiguredTunnel({});
      } catch {
        /* tunnel auto-start failure must not prevent the sidecar panel from booting */
      }
    }

    return this.getAddress();
  }

  /** Stop the HTTP listener and any opt-in Inbound MCP server it started. */
  async stop() {
    const server = this.#server;
    this.#server = null;
    if (server) {
      await new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          resolve(undefined);
        };
        server.close(finish);
        server.closeIdleConnections?.();
        const timer = setTimeout(() => {
          for (const socket of this.#sockets) {
            try {
              socket.destroy();
            } catch {
              /* already closed */
            }
          }
          finish();
        }, 1500);
        timer.unref?.();
      });
    }
    this.#sockets.clear();
    try {
      await this.#tunnelManager.stop();
    } catch {
      /* tunnel teardown is best effort */
    }
    try {
      await this.inboundServer?.stop?.();
    } catch {
      /* inbound teardown is best effort */
    }
    this.#clearRuntimeState();
    this.boundPort = 0;
  }

  /** @returns {{ host: string, port: number, url: string }} */
  getAddress() {
    const port = this.boundPort || this.port;
    return {
      host: LOOPBACK_HOST,
      port,
      url: `http://${LOOPBACK_HOST}:${port}`
    };
  }

  /* ------------------------------------------------------------------ *
   * Runtime handoff ($DUPLEX_HOME/sidecar-runtime.json)
   * ------------------------------------------------------------------ */

  /** @returns {string} */
  #runtimeFilePath() {
    return path.join(this.config.homeDir, SIDECAR_RUNTIME_FILE);
  }

  /**
   * Publish the bound port and the per-run control-plane token so a second
   * launcher that hits EADDRINUSE (Antigravity `entry.mjs`) can keep proxying
   * authenticated `POST /api/*` calls into this already-running instance.
   * The file is written atomically with mode 0o600; a failure here must never
   * stop the panel from booting.
   * @returns {void}
   */
  #publishRuntimeState() {
    const port = this.boundPort || this.port;
    if (!port) return;
    try {
      const file = this.#runtimeFilePath();
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const payload = `${JSON.stringify(
        {
          version: SIDECAR_RUNTIME_VERSION,
          pid: process.pid,
          port,
          sidecarToken: this.sidecarToken,
          startedAt: new Date(this.startedAt || Date.now()).toISOString()
        },
        null,
        2
      )}\n`;
      const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      fs.writeFileSync(tmp, payload, { mode: 0o600, encoding: 'utf8' });
      try {
        fs.chmodSync(tmp, 0o600);
      } catch {
        /* permissions are advisory on Windows */
      }
      fs.renameSync(tmp, file);
      hardenSensitiveFilePermissions(file);
    } catch {
      /* an unwritable $DUPLEX_HOME must not prevent the panel from booting */
    }
  }

  /**
   * Drop the handoff file on shutdown, but only when it still describes this
   * process so a reused-port sibling instance is never invalidated.
   * @returns {void}
   */
  #clearRuntimeState() {
    try {
      const file = this.#runtimeFilePath();
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Number(parsed?.pid) !== process.pid) return;
      fs.rmSync(file, { force: true });
    } catch {
      /* missing or unreadable handoff file is fine */
    }
  }

  /* ------------------------------------------------------------------ *
   * Inbound & tunnel orchestration helpers
   * ------------------------------------------------------------------ */

  /**
   * P1-11 single-instance ownership gate. Refuses to bind a second Inbound MCP
   * server (and therefore a second, split ApprovalEngine) when
   * `$DUPLEX_HOME/inbound-runtime.json` already names a different *live* process
   * with a plausible port. An isolated `DUPLEX_HOME`, an own-pid registration, a
   * stale/dead registration, or an injected `inboundServer` never trips this.
   * @returns {void}
   */
  #assertInboundOwnershipAvailable() {
    if (!this.#checkInboundOwnership) return;
    const owner = detectForeignInboundOwner({
      homeDir: this.config.homeDir,
      runtimeFilePath: this.inboundServer?.runtimeFilePath
    });
    if (!owner) return;
    throw inboundOwnershipError(owner);
  }

  /**
   * Start the Inbound Remote MCP server, falling back to an ephemeral port on EADDRINUSE.
   * @returns {Promise<{ port: number }>}
   */
  async #startInboundServer() {
    this.#assertInboundOwnershipAvailable();
    let info;
    try {
      info = await this.inboundServer.start();
    } catch (error) {
      const code = /** @type {any} */ (error)?.code;
      if (code !== 'EADDRINUSE' || !Number(this.inboundServer.port)) throw error;
      this.inboundServer.port = 0;
      info = await this.inboundServer.start();
    }
    return {
      port: Number(info?.port) || Number(this.inboundServer.boundPort) || 0
    };
  }

  /**
   * Start the configured tunnel (or override via body) against the running Inbound server.
   * @param {Record<string, any>} [body]
   * @returns {Promise<{ mode: 'quick' | 'named' | 'ssh', originUrl: string, mcpUrl: string }>}
   */
  async #startConfiguredTunnel(body = {}) {
    const inbound = this.#inboundSnapshot();
    if (!inbound.running || !Number(inbound.port)) {
      const err = /** @type {Error & { code: string }} */ (
        new Error('Start the Inbound Remote MCP server before using a tunnel')
      );
      err.code = 'INBOUND_NOT_RUNNING';
      throw err;
    }

    let mcpPath = '';
    try {
      const info = this.inboundServer?.getConnectionInfo?.() || {};
      mcpPath = typeof info.mcpPath === 'string' ? info.mcpPath : '';
    } catch {
      mcpPath = '';
    }
    if (!mcpPath) {
      const err = /** @type {Error & { code: string }} */ (
        new Error('Inbound is running but its MCP path is not available yet')
      );
      err.code = 'MCP_PATH_UNAVAILABLE';
      throw err;
    }

    let protocol = normalizeTunnelProtocol(this.config.tunnelProtocol);
    let mode = normalizeTunnelModeValue(this.config.tunnelMode);
    if (body && typeof body.protocol === 'string' && ['http2', 'quic', 'auto'].includes(body.protocol.trim().toLowerCase())) {
      protocol = /** @type {'http2' | 'quic' | 'auto'} */ (body.protocol.trim().toLowerCase());
    }
    if (body && typeof body.mode === 'string' && TUNNEL_MODES.includes(body.mode.trim().toLowerCase())) {
      mode = /** @type {'quick' | 'named' | 'ssh'} */ (body.mode.trim().toLowerCase());
    }

    /** @type {any} */
    let startParams;
    if (mode === 'ssh') {
      const ssh = resolveSshTunnelParams(body, /** @type {any} */ (this.config));
      if (!ssh.ok) {
        const err = /** @type {Error & { code: string }} */ (new Error(ssh.message));
        err.code = ssh.code;
        throw err;
      }
      if (!ssh.sshHost) {
        const err = /** @type {Error & { code: string }} */ (
          new Error('Configure an SSH host alias (e.g. my-vps) before starting the reverse tunnel')
        );
        err.code = 'SSH_HOST_REQUIRED';
        throw err;
      }
      if (!ssh.customOriginUrl) {
        const err = /** @type {Error & { code: string }} */ (
          new Error('Configure the public HTTPS origin URL before starting the reverse tunnel')
        );
        err.code = 'CUSTOM_ORIGIN_URL_REQUIRED';
        throw err;
      }
      startParams = {
        port: Number(inbound.port),
        mode: 'ssh',
        sshHost: ssh.sshHost,
        sshRemoteBind: validateSshRemoteBind(
          typeof body.sshRemoteBind === 'string' && body.sshRemoteBind.trim()
            ? body.sshRemoteBind
            : this.config.sshRemoteBind
        ).value,
        sshRemotePort: ssh.remotePort,
        customOriginUrl: ssh.customOriginUrl
      };
    }

    const resolvedParams =
      startParams ||
      (mode === 'named'
        ? {
            port: Number(inbound.port),
            protocol,
            mode: /** @type {const} */ ('named'),
            hostname:
              typeof body.hostname === 'string' && body.hostname.trim()
                ? body.hostname.trim()
                : String(this.config.namedTunnelHostname || ''),
            token:
              typeof body.token === 'string' && body.token.trim()
                ? body.token.trim()
                : String(this.config.namedTunnelToken || '')
          }
        : { port: Number(inbound.port), protocol });

    const result = await this.#tunnelManager.start(resolvedParams);
    let originUrl = String(result?.originUrl || '');
    if (!originUrl && mode === 'ssh') originUrl = String(resolvedParams.customOriginUrl || '');
    if (!originUrl) {
      const missing = /** @type {Error & { code: string }} */ (new Error('cloudflared did not report an origin URL'));
      missing.code = 'QUICK_TUNNEL_NO_URL';
      throw missing;
    }
    return { mode, originUrl, mcpUrl: `${originUrl}${mcpPath}` };
  }

  /* ------------------------------------------------------------------ *
   * Status snapshots
   * ------------------------------------------------------------------ */

  /** @returns {number} */
  #uptimeSec() {
    const since = this.startedAt || this.createdAt;
    return Math.max(0, Math.floor((Date.now() - since) / 1000));
  }

  /** @returns {Record<string, any>} */
  #outboundSnapshot() {
    try {
      const status =
        typeof this.outboundCoordinator?.status === 'function'
          ? this.outboundCoordinator.status() || {}
          : {};
      const transport =
        status.transport && typeof status.transport === 'object' ? status.transport : {};
      const queue =
        status.queue && typeof status.queue === 'object'
          ? status.queue
          : { activeCount: 0, queuedCount: 0, maxConcurrent: 0, maxQueueSize: 0 };
      const circuit =
        status.circuitBreaker && typeof status.circuitBreaker === 'object'
          ? status.circuitBreaker
          : { open: false, code: null, since: null };
      const clientCount = Array.isArray(transport.clients)
        ? transport.clients.length
        : Number(transport.clientsCount) || 0;
      // Pairing state only: never the bridge token, never a `?token=` URL.
      const persisted = readOutboundHubConfigState(this.config.homeDir, Number(this.config.outboundPort));
      const authConfigured =
        typeof transport.authConfigured === 'boolean' ? transport.authConfigured : persisted.authConfigured;
      return {
        available: true,
        running: Boolean(transport.running),
        connected: clientCount > 0,
        host: LOOPBACK_HOST,
        port: Number(transport.port) || persisted.port,
        path: typeof transport.path === 'string' ? transport.path : OUTBOUND_HUB_PATH,
        clients: clientCount,
        sessions: Array.isArray(status.sessions)
          ? status.sessions.length
          : Number(status.activeSessions) || 0,
        pendingRequests: Number(transport.pendingRequests) || 0,
        authConfigured,
        authFile: typeof transport.authFile === 'string' ? transport.authFile : persisted.authFile,
        managedExternally: transport.managedExternally !== false,
        queue: {
          activeCount: Number(queue.activeCount) || 0,
          queuedCount: Number(queue.queuedCount) || 0,
          maxConcurrent: Number(queue.maxConcurrent) || 0,
          maxQueueSize: Number(queue.maxQueueSize) || 0
        },
        circuitBreaker: {
          open: Boolean(circuit.open),
          code: typeof circuit.code === 'string' ? circuit.code : null,
          since: Number.isFinite(circuit.since) ? Number(circuit.since) : null,
          manualActionRequired: Boolean(status.manualActionRequired)
        }
      };
    } catch {
      return {
        available: false,
        running: false,
        connected: false,
        host: LOOPBACK_HOST,
        port: 0,
        path: OUTBOUND_HUB_PATH,
        clients: 0,
        sessions: 0,
        pendingRequests: 0,
        authConfigured: false,
        authFile: '',
        managedExternally: true,
        queue: { activeCount: 0, queuedCount: 0, maxConcurrent: 0, maxQueueSize: 0 },
        circuitBreaker: { open: false, code: null, since: null, manualActionRequired: false }
      };
    }
  }

  /** @returns {Record<string, any>} */
  #flowSnapshot() {
    let connected = false;
    try {
      connected = Boolean(this.flowAdapter?.cdpClient?.isConnected?.());
    } catch {
      connected = false;
    }
    return {
      available: Boolean(this.flowAdapter),
      connected,
      cdpPort: Number(this.config.cdpPort) || DEFAULT_CDP_PORT,
      driveFolder: typeof this.config.driveFolder === 'string' ? this.config.driveFolder : '',
      downloadCircuitOpen: Boolean(this.flowAdapter?.downloadCircuitOpen),
      consecutiveDownloadFailures: Number(this.flowAdapter?.consecutiveDownloadFailures) || 0,
      maxDownloadFailures: Number(this.flowAdapter?.MAX_DOWNLOAD_FAILURES) || 4,
      activeJobs: Number(this.flowAdapter?.jobs?.size) || 0
    };
  }

  /** @returns {Record<string, any>} */
  #inboundSnapshot() {
    let status = {};
    try {
      status = typeof this.inboundServer?.status === 'function' ? this.inboundServer.status() || {} : {};
    } catch {
      status = {};
    }
    const allowed = Array.isArray(this.config.allowedInboundProjects)
      ? this.config.allowedInboundProjects.map((item) => String(item))
      : [];
    return {
      optIn: true,
      running: Boolean(status.running),
      host: LOOPBACK_HOST,
      port: Number(status.port) || 0,
      allowedInboundProjects: allowed,
      pendingApprovals: Number(status.pendingApprovals) || 0
    };
  }

  /** @returns {Record<string, any>} */
  #tunnelSnapshot() {
    let status = {};
    try {
      status = typeof this.#tunnelManager?.status === 'function' ? this.#tunnelManager.status() || {} : {};
    } catch {
      status = {};
    }
    const originUrl =
      typeof status.originUrl === 'string' && /^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d{1,5})?$/i.test(status.originUrl)
        ? status.originUrl
        : null;
    return {
      running: Boolean(status.running) && Boolean(originUrl),
      available: Boolean(status.available),
      mode: status.mode === 'named' ? 'named' : status.mode === 'ssh' ? 'ssh' : 'quick',
      originUrl,
      errorCode: typeof status.errorCode === 'string' ? status.errorCode : null,
      errorMessage: typeof status.errorMessage === 'string' ? status.errorMessage : null,
      startedAt: typeof status.startedAt === 'string' ? status.startedAt : null
    };
  }

  /**
   * Read active leases for read-only snapshots. A corrupted/contended shared lock
   * store must not turn `/api/status` into a 500 — writes stay fail-closed.
   * @returns {any[]}
   */
  #readActiveLocks() {
    try {
      return this.lockBroker.listActive();
    } catch {
      return [];
    }
  }

  /** @returns {Record<string, any>} */
  getStatus() {
    const address = this.getAddress();
    return {
      ok: true,
      service: SERVICE_NAME,
      version: this.version,
      host: LOOPBACK_HOST,
      sidecarPort: address.port,
      cdpPort: Number(this.config.cdpPort) || DEFAULT_CDP_PORT,
      repoSlug: this.config.repoSlug,
      sendMode: this.config.sendMode === 'auto' ? 'auto' : 'review',
      lang: this.config.lang === 'en' ? 'en' : 'zh',
      inboundAutoStart: Boolean(this.config.inboundAutoStart),
      tunnelAutoStart: Boolean(this.config.tunnelAutoStart),
      tunnelMode: normalizeTunnelModeValue(this.config.tunnelMode),
      tunnelProtocol: normalizeTunnelProtocol(this.config.tunnelProtocol),
      namedTunnelHostname: typeof this.config.namedTunnelHostname === 'string' ? this.config.namedTunnelHostname : '',
      namedTunnelAuthConfigured: Boolean(typeof this.config.namedTunnelToken === 'string' && this.config.namedTunnelToken.trim()),
      sshHost: typeof this.config.sshHost === 'string' ? this.config.sshHost : '',
      sshRemotePort: normalizeSshRemotePortSafe(this.config.sshRemotePort, DEFAULT_SSH_REMOTE_PORT),
      customOriginUrl: typeof this.config.customOriginUrl === 'string' ? this.config.customOriginUrl : '',
      flowOutputDir: this.config.flowOutputDir || '',
      flowMusicOutputDir: this.config.flowMusicOutputDir || '',
      mediaSubdir: this.config.mediaSubdir || 'agy-duplex-media',
      uptimeSec: this.#uptimeSec(),
      outbound: this.#outboundSnapshot(),
      flow: this.#flowSnapshot(),
      inbound: this.#inboundSnapshot(),
      inboundTunnel: this.#tunnelSnapshot(),
      locks: this.#readActiveLocks().map((lease) => ({
        leaseId: lease.leaseId,
        projectPath: lease.projectPath,
        canonicalPath: lease.canonicalPath,
        owner: lease.owner,
        channel: lease.channel,
        acquiredAt: lease.acquiredAt,
        expiresAt: lease.expiresAt
      })),
      pendingApprovals: this.approvalEngine.listPending().length
    };
  }

  /* ------------------------------------------------------------------ *
   * HTTP routing
   * ------------------------------------------------------------------ */

  /**
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   */
  async #handle(req, res) {
    if (!isLoopbackHostHeader(req)) {
      sendJson(res, 403, { ok: false, code: 'INVALID_HOST', message: 'Loopback Host header required' });
      return;
    }
    const method = String(req.method || 'GET').toUpperCase();
    const url = new URL(String(req.url || '/'), `http://${LOOPBACK_HOST}`);
    const pathname = url.pathname;
    const listenPort = this.boundPort || this.port;

    if (method === 'POST') {
      // 1) Exact-port loopback Origin only: a page served from another local
      //    port (or any website) must not be able to drive the control plane.
      if (!isLoopbackOrigin(req, listenPort)) {
        sendJson(res, 403, {
          ok: false,
          code: 'ORIGIN_FORBIDDEN',
          message: `Only http://127.0.0.1:${listenPort} (or localhost/[::1] on the same port) may POST here`
        });
        return;
      }
      // 2) Mandatory control-plane token. Requests without an Origin header
      //    (entry.mjs proxy, fetch, curl) are covered by this check alone.
      if (!hasValidSidecarToken(req, this.sidecarToken)) {
        sendJson(res, 401, {
          ok: false,
          code: 'UNAUTHORIZED',
          message: 'A valid x-sidecar-token header is required for POST requests'
        });
        return;
      }
    }

    if (method === 'GET') {
      if (pathname === '/healthz') {
        const address = this.getAddress();
        sendJson(res, 200, {
          ok: true,
          service: SERVICE_NAME,
          version: this.version,
          host: LOOPBACK_HOST,
          port: address.port,
          uptimeSec: this.#uptimeSec()
        });
        return;
      }
      if (pathname === '/') {
        // The raw PANEL_HTML export keeps the placeholder (so unit tests can
        // parse it); only the served copy carries this run's token.
        const html = renderPanelHtml(this.sidecarToken);
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-length': Buffer.byteLength(html),
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'referrer-policy': 'no-referrer',
          'x-frame-options': 'DENY',
          'content-security-policy':
            "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
        });
        res.end(html);
        return;
      }
      if (pathname === '/api/status') {
        sendJson(res, 200, this.getStatus());
        return;
      }
      if (pathname === '/api/usage') {
        sendCounterJson(res, 200, {
          ok: true,
          ...summarizeUsageLedger({ homeDir: this.config.homeDir })
        });
        return;
      }
      if (pathname === '/api/diagnostics') {
        const diagnostics = buildSanitizedDiagnostics({
          pluginVersion: this.version,
          repoSlug: this.config.repoSlug,
          activeLocksCount: this.#readActiveLocks().length
        });
        sendJson(res, 200, {
          ok: true,
          repoSlug: this.config.repoSlug,
          ...diagnostics
        });
        return;
      }
      if (pathname === '/api/inbound/ssh-hosts') {
        const hostsInfo = await listLocalSshHostsSafe();
        if (!hostsInfo.ok) {
          sendJson(res, 503, {
            ok: false,
            code: hostsInfo.code || 'SSH_HOSTS_FAILED',
            message: hostsInfo.message || 'Unable to read the local SSH config'
          });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          exists: hostsInfo.exists,
          configPath: hostsInfo.configPath,
          hosts: hostsInfo.hosts
        });
        return;
      }
      if (pathname === '/api/check-update') {
        sendJson(res, 200, await this.#checkUpdate());
        return;
      }
      if (this.#isKnownPath(pathname)) {
        sendJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', message: 'Use POST' }, { allow: 'POST' });
        return;
      }
      sendJson(res, 404, { ok: false, code: 'NOT_FOUND', message: 'Not found' });
      return;
    }

    if (method !== 'POST') {
      if (this.#isKnownPath(pathname)) {
        sendJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', message: 'Use GET' }, { allow: 'GET' });
        return;
      }
      sendJson(res, 404, { ok: false, code: 'NOT_FOUND', message: 'Not found' });
      return;
    }

    if (pathname === '/api/inbound/start') {
      try {
        const info = await this.#startInboundServer();
        sendJson(res, 200, {
          ok: true,
          running: true,
          port: info.port
        });
      } catch (error) {
        const err = /** @type {any} */ (error);
        if (err?.code === 'INBOUND_OWNED_BY_OTHER_PROCESS') {
          sendJson(res, 409, {
            ok: false,
            running: false,
            code: err.code,
            message: String(err.message || error),
            pid: Number(err.pid) || 0,
            port: Number(err.port) || 0
          });
          return;
        }
        sendJson(res, 500, {
          ok: false,
          code: 'INBOUND_START_FAILED',
          message: String(err?.message || error)
        });
      }
      return;
    }

    if (pathname === '/api/inbound/stop') {
      try {
        await this.#tunnelManager.stop();
      } catch {
        /* tunnel teardown is best effort */
      }
      try {
        await this.inboundServer.stop();
        sendJson(res, 200, { ok: true, running: false, port: 0 });
      } catch (error) {
        sendJson(res, 500, {
          ok: false,
          code: 'INBOUND_STOP_FAILED',
          message: String(/** @type {any} */ (error)?.message || error)
        });
      }
      return;
    }

    if (pathname === '/api/inbound/start-all') {
      let body = {};
      try {
        body = await readJsonBody(req);
      } catch {
        /* optional body */
      }
      let inboundInfo;
      try {
        inboundInfo = await this.#startInboundServer();
      } catch (error) {
        const err = /** @type {any} */ (error);
        if (err?.code === 'INBOUND_OWNED_BY_OTHER_PROCESS') {
          sendJson(res, 409, {
            ok: false,
            code: err.code,
            inboundRunning: false,
            tunnelRunning: false,
            pid: Number(err.pid) || 0,
            port: Number(err.port) || 0,
            message: String(err.message || error)
          });
          return;
        }
        sendJson(res, 500, {
          ok: false,
          code: 'INBOUND_START_FAILED',
          inboundRunning: false,
          tunnelRunning: false,
          message: String(err?.message || error)
        });
        return;
      }
      try {
        const tunnelInfo = await this.#startConfiguredTunnel(body);
        sendJson(res, 200, {
          ok: true,
          inboundRunning: true,
          inboundPort: inboundInfo.port,
          tunnelRunning: true,
          mode: tunnelInfo.mode,
          originUrl: tunnelInfo.originUrl,
          mcpUrl: tunnelInfo.mcpUrl
        });
      } catch (error) {
        const code = String(/** @type {any} */ (error)?.code || 'QUICK_TUNNEL_FAILED');
        sendJson(res, tunnelErrorStatus(code), {
          ok: false,
          code,
          inboundRunning: true,
          inboundPort: inboundInfo.port,
          tunnelRunning: false,
          message: String(/** @type {any} */ (error)?.message || error)
        });
      }
      return;
    }

    if (pathname === '/api/inbound/stop-all') {
      try {
        await this.#tunnelManager.stop();
      } catch {
        /* tunnel teardown is best effort */
      }
      try {
        await this.inboundServer.stop();
        sendJson(res, 200, {
          ok: true,
          inboundRunning: false,
          tunnelRunning: false,
          port: 0
        });
      } catch (error) {
        sendJson(res, 500, {
          ok: false,
          code: 'INBOUND_STOP_FAILED',
          message: String(/** @type {any} */ (error)?.message || error)
        });
      }
      return;
    }

    if (pathname === '/api/inbound/tunnel/setup-nginx') {
      await this.#handleSetupRemoteNginx(req, res);
      return;
    }

    if (pathname === '/api/inbound/open-ssh-config') {
      const opened = await openSshConfigFileSafe();
      if (!opened.ok) {
        sendJson(res, 503, {
          ok: false,
          code: opened.code || 'SSH_CONFIG_OPEN_FAILED',
          message: opened.message || 'Unable to open the SSH config file'
        });
        return;
      }
      sendJson(res, 200, { ok: true, target: opened.target || '' });
      return;
    }

    if (pathname === '/api/inbound/open-ssh-terminal') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (error) {
        this.#sendBodyError(res, error);
        return;
      }
      const bodyHost = typeof body.sshHost === 'string' ? body.sshHost : '';
      const hostCheck = validateSshHostSafe(bodyHost.trim() ? bodyHost : this.config.sshHost);
      if (!hostCheck.ok) {
        sendJson(res, 400, {
          ok: false,
          code: 'INVALID_SSH_HOST',
          message: hostCheck.error || 'sshHost must be an SSH config host alias (e.g. my-vps)'
        });
        return;
      }
      if (!hostCheck.value) {
        sendJson(res, 400, {
          ok: false,
          code: 'SSH_HOST_REQUIRED',
          message: 'Configure an SSH host alias (e.g. my-vps) first'
        });
        return;
      }
      const opened = await openLocalSshTerminalSafe({ sshHost: hostCheck.value });
      if (!opened.ok) {
        sendJson(res, 503, {
          ok: false,
          code: opened.code || 'SSH_TERMINAL_OPEN_FAILED',
          message: opened.message || 'Unable to open a local terminal'
        });
        return;
      }
      sendJson(res, 200, { ok: true, sshHost: hostCheck.value });
      return;
    }

    if (
      pathname === '/api/inbound/tunnel/start' ||
      pathname === '/api/inbound/tunnel/stop' ||
      pathname === '/api/inbound/tunnel/pairing-url'
    ) {
      await this.#handleInboundTunnel(req, pathname, res);
      return;
    }

    if (pathname === '/api/flow/reset-breaker' || pathname === '/api/flow/launch-login') {
      const action = pathname.endsWith('reset-breaker') ? 'reset_breaker' : 'launch_login';
      try {
        const result = await this.flowAdapter.control({ action });
        sendJson(res, 200, { ...(result || {}), action });
      } catch (error) {
        sendJson(res, 502, {
          ok: false,
          code: 'FLOW_CONTROL_FAILED',
          action,
          message: String(/** @type {any} */ (error)?.message || error)
        });
      }
      return;
    }

    if (pathname === '/api/usage/reset') {
      const cleared = resetUsageLedger({ homeDir: this.config.homeDir });
      if (!cleared) {
        sendJson(res, 500, {
          ok: false,
          code: 'USAGE_RESET_FAILED',
          message: 'Could not clear the local usage ledger'
        });
        return;
      }
      sendCounterJson(res, 200, {
        ok: true,
        reset: true,
        ...summarizeUsageLedger({ homeDir: this.config.homeDir })
      });
      return;
    }

    if (pathname === '/api/config') {
      await this.#handleConfig(req, res);
      return;
    }
    if (pathname === '/api/locks/acquire-agy') {
      await this.#handleAcquireAgyLock(req, res);
      return;
    }
    if (pathname === '/api/locks/release') {
      await this.#handleReleaseLock(req, res);
      return;
    }

    if (this.#isKnownPath(pathname)) {
      sendJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', message: 'Use GET' }, { allow: 'GET' });
      return;
    }
    sendJson(res, 404, { ok: false, code: 'NOT_FOUND', message: 'Not found' });
  }

  /**
   * @param {string} pathname
   * @returns {boolean}
   */
  #isKnownPath(pathname) {
    return [
      '/',
      '/healthz',
      '/api/status',
      '/api/usage',
      '/api/usage/reset',
      '/api/diagnostics',
      '/api/check-update',
      '/api/config',
      '/api/inbound/start',
      '/api/inbound/stop',
      '/api/inbound/start-all',
      '/api/inbound/stop-all',
      '/api/inbound/tunnel/start',
      '/api/inbound/tunnel/stop',
      '/api/inbound/tunnel/pairing-url',
      '/api/inbound/tunnel/setup-nginx',
      '/api/inbound/ssh-hosts',
      '/api/inbound/open-ssh-config',
      '/api/inbound/open-ssh-terminal',
      '/api/locks/acquire-agy',
      '/api/locks/release',
      '/api/flow/reset-breaker',
      '/api/flow/launch-login'
    ].includes(pathname);
  }

  /**
   * Opt-in Cloudflare Tunnel control for Channel 3 (Quick Tunnel or Named Tunnel Plan B).
   * The pairing URL is only returned by these POST routes, never by GET /api/status.
   * @param {http.IncomingMessage} req
   * @param {string} pathname
   * @param {http.ServerResponse} res
   */
  async #handleInboundTunnel(req, pathname, res) {
    if (pathname === '/api/inbound/tunnel/stop') {
      try {
        await this.#tunnelManager.stop();
        sendJson(res, 200, { ok: true, running: false, originUrl: null });
      } catch (error) {
        sendJson(res, 500, {
          ok: false,
          code: 'TUNNEL_STOP_FAILED',
          message: String(/** @type {any} */ (error)?.message || error)
        });
      }
      return;
    }

    const inbound = this.#inboundSnapshot();
    if (!inbound.running || !Number(inbound.port)) {
      sendJson(res, 409, {
        ok: false,
        code: 'INBOUND_NOT_RUNNING',
        message: 'Start the Inbound Remote MCP server before using a tunnel'
      });
      return;
    }

    let mcpPath = '';
    try {
      const info = this.inboundServer?.getConnectionInfo?.() || {};
      mcpPath = typeof info.mcpPath === 'string' ? info.mcpPath : '';
    } catch {
      mcpPath = '';
    }
    if (!mcpPath) {
      sendJson(res, 409, {
        ok: false,
        code: 'MCP_PATH_UNAVAILABLE',
        message: 'Inbound is running but its MCP path is not available yet'
      });
      return;
    }

    if (pathname === '/api/inbound/tunnel/pairing-url') {
      const tunnel = this.#tunnelSnapshot();
      if (!tunnel.running || !tunnel.originUrl) {
        // SSH reverse mode: the public origin may be served by a tunnel the user
        // started by hand (plain ssh -R or frp), so the configured HTTPS origin
        // is still a valid pairing URL while the local Inbound listener is up.
        const manualOrigin = this.#configuredSshOrigin();
        if (manualOrigin) {
          sendJson(res, 200, {
            ok: true,
            mode: 'ssh',
            manual: true,
            originUrl: manualOrigin,
            mcpUrl: `${manualOrigin}${mcpPath}`
          });
          return;
        }
        sendJson(res, 409, {
          ok: false,
          code: 'TUNNEL_NOT_RUNNING',
          message: 'The tunnel is not running; start it first'
        });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        mode: tunnel.mode,
        originUrl: tunnel.originUrl,
        mcpUrl: `${tunnel.originUrl}${mcpPath}`
      });
      return;
    }

    let body = {};
    try {
      body = await readJsonBody(req);
    } catch {
      /* optional body */
    }

    try {
      const started = await this.#startConfiguredTunnel(body);
      sendJson(res, 200, { ok: true, mode: started.mode, originUrl: started.originUrl, mcpUrl: started.mcpUrl });
    } catch (error) {
      const code = String(/** @type {any} */ (error)?.code || 'QUICK_TUNNEL_FAILED');
      sendJson(res, tunnelErrorStatus(code), {
        ok: false,
        code,
        message: String(/** @type {any} */ (error)?.message || error)
      });
    }
  }

  /**
   * The configured SSH reverse-tunnel origin, when mode is 'ssh' and a valid
   * public HTTPS origin is stored. Never includes any credential.
   * @returns {string | null}
   */
  #configuredSshOrigin() {
    if (normalizeTunnelModeValue(this.config.tunnelMode) !== 'ssh') return null;
    const raw = typeof this.config.customOriginUrl === 'string' ? this.config.customOriginUrl.trim() : '';
    if (!raw) return null;
    const check = validateCustomOriginUrlSafe(raw);
    return check.ok && check.value ? check.value : null;
  }

  /**
   * One-click remote Nginx site deployment for the SSH reverse-tunnel mode.
   * Same loopback Host/Origin guard as the other POST routes (enforced in #handle).
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   */
  async #handleSetupRemoteNginx(req, res) {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      this.#sendBodyError(res, error);
      return;
    }

    const ssh = resolveSshTunnelParams(body, /** @type {any} */ (this.config));
    if (!ssh.ok) {
      sendJson(res, 400, { ok: false, code: ssh.code, message: ssh.message, nginxConfig: '' });
      return;
    }
    if (!ssh.sshHost) {
      sendJson(res, 400, {
        ok: false,
        code: 'SSH_HOST_REQUIRED',
        message: 'Configure an SSH host alias (e.g. my-vps) first',
        nginxConfig: ''
      });
      return;
    }
    if (!ssh.customOriginUrl) {
      sendJson(res, 400, {
        ok: false,
        code: 'CUSTOM_ORIGIN_URL_REQUIRED',
        message: 'Configure the public HTTPS origin URL first',
        nginxConfig: ''
      });
      return;
    }

    let hostname = '';
    try {
      hostname = new URL(ssh.customOriginUrl).hostname;
    } catch {
      hostname = '';
    }
    const sslCertPath = typeof body.sslCertPath === 'string' ? body.sslCertPath.trim() : '';
    const sslKeyPath = typeof body.sslKeyPath === 'string' ? body.sslKeyPath.trim() : '';
    const previewConfig = buildNginxSiteConfigSafe({
      hostname,
      remotePort: ssh.remotePort,
      sslCertPath,
      sslKeyPath
    });

    const result = await setupRemoteNginxSafe({
      sshHost: ssh.sshHost,
      customOriginUrl: ssh.customOriginUrl,
      remotePort: ssh.remotePort,
      sslCertPath,
      sslKeyPath,
      hostname
    });

    const ok = result?.ok === true;
    sendJson(res, ok ? 200 : 502, {
      ok,
      code: typeof result?.code === 'string' ? result.code : ok ? null : 'SSH_SETUP_FAILED',
      error: typeof result?.error === 'string' ? result.error : null,
      stderr: typeof result?.stderr === 'string' ? result.stderr : '',
      hostname: typeof result?.hostname === 'string' && result.hostname ? result.hostname : hostname,
      remotePort: Number(result?.remotePort) || ssh.remotePort,
      nginxConfig:
        typeof result?.nginxConfig === 'string' && result.nginxConfig.trim() ? result.nginxConfig : previewConfig
    });
  }

  /**
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   */
  async #handleConfig(req, res) {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      this.#sendBodyError(res, error);
      return;
    }

    /** @type {Record<string, any>} */
    const patch = {};
    if (Object.prototype.hasOwnProperty.call(body, 'sendMode')) {
      if (body.sendMode !== 'review' && body.sendMode !== 'auto') {
        sendJson(res, 400, {
          ok: false,
          code: 'INVALID_SEND_MODE',
          message: 'sendMode must be "review" or "auto"'
        });
        return;
      }
      patch.sendMode = body.sendMode;
    }
    if (Object.prototype.hasOwnProperty.call(body, 'inboundAutoStart')) {
      if (typeof body.inboundAutoStart !== 'boolean') {
        sendJson(res, 400, {
          ok: false,
          code: 'INVALID_INBOUND_AUTO_START',
          message: 'inboundAutoStart must be a boolean'
        });
        return;
      }
      patch.inboundAutoStart = body.inboundAutoStart;
    }
    if (Object.prototype.hasOwnProperty.call(body, 'tunnelAutoStart')) {
      if (typeof body.tunnelAutoStart !== 'boolean') {
        sendJson(res, 400, {
          ok: false,
          code: 'INVALID_TUNNEL_AUTO_START',
          message: 'tunnelAutoStart must be a boolean'
        });
        return;
      }
      patch.tunnelAutoStart = body.tunnelAutoStart;
    }
    if (Object.prototype.hasOwnProperty.call(body, 'tunnelMode')) {
      if (typeof body.tunnelMode !== 'string' || !TUNNEL_MODES.includes(body.tunnelMode.trim().toLowerCase())) {
        sendJson(res, 400, {
          ok: false,
          code: 'INVALID_TUNNEL_MODE',
          message: 'tunnelMode must be "quick", "named", or "ssh"'
        });
        return;
      }
      patch.tunnelMode = normalizeTunnelModeValue(body.tunnelMode);
    }
    if (Object.prototype.hasOwnProperty.call(body, 'tunnelProtocol')) {
      if (!['http2', 'quic', 'auto'].includes(body.tunnelProtocol)) {
        sendJson(res, 400, {
          ok: false,
          code: 'INVALID_TUNNEL_PROTOCOL',
          message: 'tunnelProtocol must be "http2", "quic", or "auto"'
        });
        return;
      }
      patch.tunnelProtocol = body.tunnelProtocol;
    }
    if (Object.prototype.hasOwnProperty.call(body, 'namedTunnelHostname')) {
      try {
        patch.namedTunnelHostname = validateNamedTunnelHostname(body.namedTunnelHostname);
      } catch (error) {
        sendJson(res, 400, {
          ok: false,
          code: 'INVALID_HOSTNAME',
          message: String(/** @type {any} */ (error)?.message || error)
        });
        return;
      }
    }
    if (Object.prototype.hasOwnProperty.call(body, 'namedTunnelToken')) {
      if (typeof body.namedTunnelToken !== 'string') {
        sendJson(res, 400, {
          ok: false,
          code: 'INVALID_TUNNEL_TOKEN',
          message: 'namedTunnelToken must be a string'
        });
        return;
      }
      const trimmedTok = body.namedTunnelToken.trim();
      if (trimmedTok.length > MAX_TUNNEL_TOKEN_LENGTH || /[\s\u0000-\u001f\u007f]/.test(trimmedTok)) {
        sendJson(res, 400, {
          ok: false,
          code: 'INVALID_TUNNEL_TOKEN',
          message: 'namedTunnelToken must be a single token string without whitespace or control characters'
        });
        return;
      }
      patch.namedTunnelToken = trimmedTok;
    }
    if (Object.prototype.hasOwnProperty.call(body, 'sshHost')) {
      const hostCheck = validateSshHostSafe(body.sshHost);
      if (!hostCheck.ok) {
        sendJson(res, 400, {
          ok: false,
          code: 'INVALID_SSH_HOST',
          message: hostCheck.error || 'sshHost must be an SSH config host alias (e.g. my-vps)'
        });
        return;
      }
      patch.sshHost = hostCheck.value;
    }
    if (Object.prototype.hasOwnProperty.call(body, 'sshRemotePort')) {
      const portNum = Number(body.sshRemotePort);
      if (!Number.isInteger(portNum) || portNum < MIN_SSH_REMOTE_PORT || portNum > MAX_SSH_REMOTE_PORT) {
        sendJson(res, 400, {
          ok: false,
          code: 'INVALID_SSH_REMOTE_PORT',
          message: `sshRemotePort must be an integer between ${MIN_SSH_REMOTE_PORT} and ${MAX_SSH_REMOTE_PORT}`
        });
        return;
      }
      patch.sshRemotePort = normalizeSshRemotePortSafe(portNum, DEFAULT_SSH_REMOTE_PORT);
    }
    if (Object.prototype.hasOwnProperty.call(body, 'sshRemoteBind')) {
      const bindCheck = validateSshRemoteBind(body.sshRemoteBind);
      if (!bindCheck.ok) {
        sendJson(res, 400, {
          ok: false,
          code: 'INVALID_SSH_REMOTE_BIND',
          message: bindCheck.error || 'sshRemoteBind must be localhost or a private IPv4 address'
        });
        return;
      }
      patch.sshRemoteBind = bindCheck.value;
    }
    if (Object.prototype.hasOwnProperty.call(body, 'customOriginUrl')) {
      const originCheck = validateCustomOriginUrlSafe(body.customOriginUrl);
      if (!originCheck.ok) {
        sendJson(res, 400, {
          ok: false,
          code: 'INVALID_CUSTOM_ORIGIN_URL',
          message: originCheck.error || 'customOriginUrl must be a public HTTPS origin (e.g. https://mcp.example.com)'
        });
        return;
      }
      patch.customOriginUrl = originCheck.value;
    }
    if (Object.prototype.hasOwnProperty.call(body, 'driveFolder')) {
      if (typeof body.driveFolder !== 'string' || body.driveFolder.length > MAX_CONFIG_STRING) {
        sendJson(res, 400, {
          ok: false,
          code: 'INVALID_DRIVE_FOLDER',
          message: 'driveFolder must be a short string'
        });
        return;
      }
      patch.driveFolder = body.driveFolder.trim();
    }
    if (Object.prototype.hasOwnProperty.call(body, 'flowOutputDir')) {
      try {
        patch.flowOutputDir = validateCustomOutputDir(body.flowOutputDir);
      } catch (error) {
        sendJson(res, 400, {
          ok: false,
          code: 'INVALID_FLOW_OUTPUT_DIR',
          message: String(/** @type {any} */ (error)?.message || error)
        });
        return;
      }
    }
    if (Object.prototype.hasOwnProperty.call(body, 'flowMusicOutputDir')) {
      try {
        patch.flowMusicOutputDir = validateCustomOutputDir(body.flowMusicOutputDir);
      } catch (error) {
        sendJson(res, 400, {
          ok: false,
          code: 'INVALID_FLOW_MUSIC_OUTPUT_DIR',
          message: String(/** @type {any} */ (error)?.message || error)
        });
        return;
      }
    }
    if (Object.prototype.hasOwnProperty.call(body, 'mediaSubdir')) {
      if (typeof body.mediaSubdir !== 'string' || !body.mediaSubdir.trim() || body.mediaSubdir.trim().length > MAX_CONFIG_STRING) {
        sendJson(res, 400, {
          ok: false,
          code: 'INVALID_MEDIA_SUBDIR',
          message: 'mediaSubdir must be a short non-empty folder name'
        });
        return;
      }
      const subdir = body.mediaSubdir.trim();
      if (/[\\/\u0000-\u001f\u007f]/.test(subdir) || subdir === '.' || subdir === '..') {
        sendJson(res, 400, {
          ok: false,
          code: 'INVALID_MEDIA_SUBDIR',
          message: 'mediaSubdir must be a single relative folder name without separators'
        });
        return;
      }
      patch.mediaSubdir = subdir;
    }
    if (Object.prototype.hasOwnProperty.call(body, 'lang')) {
      if (body.lang !== 'zh' && body.lang !== 'en') {
        sendJson(res, 400, {
          ok: false,
          code: 'INVALID_LANG',
          message: 'lang must be "zh" or "en"'
        });
        return;
      }
      patch.lang = body.lang;
    }
    if (Object.prototype.hasOwnProperty.call(body, 'allowedInboundProjects')) {
      if (!Array.isArray(body.allowedInboundProjects)) {
        sendJson(res, 400, {
          ok: false,
          code: 'INVALID_ALLOWED_PROJECTS',
          message: 'allowedInboundProjects must be an array of strings'
        });
        return;
      }
      if (body.allowedInboundProjects.length > MAX_ALLOWED_PROJECTS) {
        sendJson(res, 400, {
          ok: false,
          code: 'TOO_MANY_PROJECTS',
          message: `allowedInboundProjects is limited to ${MAX_ALLOWED_PROJECTS} entries`
        });
        return;
      }
      /** @type {string[]} */
      const projects = [];
      for (const entry of body.allowedInboundProjects) {
        if (typeof entry !== 'string') {
          sendJson(res, 400, {
            ok: false,
            code: 'INVALID_ALLOWED_PROJECTS',
            message: 'allowedInboundProjects must be an array of strings'
          });
          return;
        }
        const trimmed = entry.trim();
        if (!trimmed) continue;
        if (trimmed.length > MAX_CONFIG_STRING || trimmed.includes('\0')) {
          sendJson(res, 400, {
            ok: false,
            code: 'INVALID_PROJECT_PATH',
            message: 'Each allowedInboundProjects entry must be a short path without NUL bytes'
          });
          return;
        }
        if (!projects.includes(trimmed)) projects.push(trimmed);
      }
      patch.allowedInboundProjects = projects;
    }

    if (Object.keys(patch).length === 0) {
      sendJson(res, 400, {
        ok: false,
        code: 'NO_CONFIG_CHANGES',
        message: 'Provide at least one valid configuration field to update'
      });
      return;
    }

    try {
      if (this.persistConfig) {
        saveConfig(patch, { ...process.env, DUPLEX_HOME: this.config.homeDir });
      }
      this.#applyConfig(patch);
      if (patch.lang !== undefined && typeof this.inboundServer?.broadcastStatus === 'function') {
        try {
          this.inboundServer.broadcastStatus();
        } catch {
          /* status broadcast is best effort */
        }
      }
      sendJson(res, 200, {
        ok: true,
        sendMode: this.config.sendMode,
        lang: this.config.lang === 'en' ? 'en' : 'zh',
        inboundAutoStart: Boolean(this.config.inboundAutoStart),
        tunnelAutoStart: Boolean(this.config.tunnelAutoStart),
        tunnelMode: normalizeTunnelModeValue(this.config.tunnelMode),
        tunnelProtocol: normalizeTunnelProtocol(this.config.tunnelProtocol),
        namedTunnelHostname: this.config.namedTunnelHostname || '',
        namedTunnelAuthConfigured: Boolean(this.config.namedTunnelToken && this.config.namedTunnelToken.trim()),
        sshHost: this.config.sshHost || '',
        sshRemotePort: normalizeSshRemotePortSafe(this.config.sshRemotePort, DEFAULT_SSH_REMOTE_PORT),
        customOriginUrl: this.config.customOriginUrl || '',
        driveFolder: this.config.driveFolder,
        flowOutputDir: this.config.flowOutputDir || '',
        flowMusicOutputDir: this.config.flowMusicOutputDir || '',
        mediaSubdir: this.config.mediaSubdir || 'agy-duplex-media',
        allowedInboundProjects: this.config.allowedInboundProjects
      });
    } catch (error) {
      sendJson(res, 500, {
        ok: false,
        code: 'CONFIG_SAVE_FAILED',
        message: 'Configuration could not be saved'
      });
      void error;
    }
  }

  /**
   * Apply a validated config patch in memory and keep shared adapter configs in sync.
   * @param {Record<string, any>} patch
   */
  #applyConfig(patch) {
    const homeDir = this.config.homeDir;
    this.config = { ...this.config, ...patch, homeDir };
    const targets = [this.inboundServer?.config, this.flowAdapter?.config, this.outboundCoordinator?.config];
    for (const target of targets) {
      if (!target || typeof target !== 'object') continue;
      if (patch.sendMode !== undefined) target.sendMode = patch.sendMode;
      if (patch.lang !== undefined) target.lang = patch.lang;
      if (patch.inboundAutoStart !== undefined) target.inboundAutoStart = patch.inboundAutoStart;
      if (patch.tunnelAutoStart !== undefined) target.tunnelAutoStart = patch.tunnelAutoStart;
      if (patch.tunnelMode !== undefined) target.tunnelMode = patch.tunnelMode;
      if (patch.tunnelProtocol !== undefined) target.tunnelProtocol = patch.tunnelProtocol;
      if (patch.namedTunnelHostname !== undefined) target.namedTunnelHostname = patch.namedTunnelHostname;
      if (patch.namedTunnelToken !== undefined) target.namedTunnelToken = patch.namedTunnelToken;
      if (patch.sshHost !== undefined) target.sshHost = patch.sshHost;
      if (patch.sshRemotePort !== undefined) target.sshRemotePort = patch.sshRemotePort;
      if (patch.customOriginUrl !== undefined) target.customOriginUrl = patch.customOriginUrl;
      if (patch.driveFolder !== undefined) target.driveFolder = patch.driveFolder;
      if (patch.flowOutputDir !== undefined) target.flowOutputDir = patch.flowOutputDir;
      if (patch.flowMusicOutputDir !== undefined) target.flowMusicOutputDir = patch.flowMusicOutputDir;
      if (patch.mediaSubdir !== undefined) target.mediaSubdir = patch.mediaSubdir;
      if (patch.allowedInboundProjects !== undefined) {
        target.allowedInboundProjects = [...patch.allowedInboundProjects];
      }
      target.homeDir = target.homeDir || homeDir;
    }
  }

  /**
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   */
  async #handleAcquireAgyLock(req, res) {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      this.#sendBodyError(res, error);
      return;
    }
    const projectPath =
      typeof body.projectPath === 'string'
        ? body.projectPath
        : typeof body.project_path === 'string'
          ? body.project_path
          : '';
    if (!projectPath.trim() || projectPath.includes('\0') || projectPath.length > MAX_CONFIG_STRING) {
      sendJson(res, 400, {
        ok: false,
        code: 'INVALID_PROJECT_PATH',
        message: 'projectPath is required and must be a short filesystem path'
      });
      return;
    }
    const ttlMs = boundedTtl(body.ttlMs ?? body.ttl_ms, 60_000);
    /** @type {any} */
    let result;
    try {
      result = this.lockBroker.acquire({
        projectPath: projectPath.trim(),
        owner: 'agy',
        channel: 'agy-sidecar-panel',
        ttlMs
      });
    } catch (error) {
      this.#sendLockStoreError(res, error);
      return;
    }
    if (!result.ok) {
      sendJson(res, 409, {
        ok: false,
        code: 'LOCK_CONFLICT',
        message: 'Another owner already holds an overlapping workspace lease',
        conflict: result.conflict
      });
      return;
    }
    sendJson(res, 200, { ok: true, lease: result.lease });
  }

  /**
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   */
  async #handleReleaseLock(req, res) {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      this.#sendBodyError(res, error);
      return;
    }
    const leaseId =
      typeof body.leaseId === 'string'
        ? body.leaseId
        : typeof body.lease_id === 'string'
          ? body.lease_id
          : '';
    if (!leaseId.trim()) {
      sendJson(res, 400, {
        ok: false,
        code: 'INVALID_LEASE_ID',
        message: 'leaseId is required'
      });
      return;
    }
    /** @type {any[]} */
    let activeLeases;
    try {
      activeLeases = this.lockBroker.listActive();
    } catch (error) {
      this.#sendLockStoreError(res, error);
      return;
    }
    const lease = activeLeases.find((item) => item && item.leaseId === leaseId.trim());
    if (!lease) {
      sendJson(res, 404, {
        ok: false,
        code: 'LEASE_NOT_FOUND',
        message: 'No active lease matches this leaseId'
      });
      return;
    }
    if (lease.owner !== 'agy') {
      sendJson(res, 403, {
        ok: false,
        code: 'NOT_AGY_LEASE',
        message: 'The sidecar panel may only release owner=agy leases'
      });
      return;
    }
    let released;
    try {
      released = this.lockBroker.release(lease.leaseId);
    } catch (error) {
      this.#sendLockStoreError(res, error);
      return;
    }
    sendJson(res, 200, { ok: released, released, leaseId: lease.leaseId });
  }

  /**
   * Map a fail-closed lock-store fault (`LOCK_STORE_CONTENTION` /
   * `LOCK_STORE_CORRUPTED` / `LOCK_STORE_WRITE_FAILED`) onto a 503 so the panel can
   * surface the real reason instead of a generic internal error.
   * @param {http.ServerResponse} res
   * @param {unknown} error
   */
  #sendLockStoreError(res, error) {
    const err = /** @type {any} */ (error);
    sendJson(res, 503, {
      ok: false,
      code: String(err?.code || 'LOCK_STORE_UNAVAILABLE'),
      message: String(err?.message || error)
    });
  }

  /**
   * @param {http.ServerResponse} res
   * @param {unknown} error
   */
  #sendBodyError(res, error) {
    const code = String(/** @type {any} */ (error)?.code || 'INVALID_REQUEST');
    sendJson(res, code === 'BODY_TOO_LARGE' ? 413 : 400, {
      ok: false,
      code,
      message: code === 'BODY_TOO_LARGE' ? 'Request body too large' : 'Invalid JSON body'
    });
  }

  /**
   * Query the public GitHub releases API with a hard 5s timeout. Any network or
   * parsing failure degrades to a normal offline response instead of an error.
   * @returns {Promise<Record<string, any>>}
   */
  async #checkUpdate() {
    const rawSlug = this.config.repoSlug;
    if (typeof rawSlug === 'string' && rawSlug.trim() === '') {
      return {
        ok: false,
        code: 'UPDATE_CHECK_DISABLED',
        currentVersion: this.version,
        latestVersion: null,
        updateAvailable: false,
        message: 'Update checks are disabled because repoSlug is empty.'
      };
    }
    const repoSlug = String(rawSlug || 'freshNoobj/agy-gemini-duplex').trim();
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repoSlug)) {
      return {
        ok: false,
        code: 'INVALID_REPO_SLUG',
        currentVersion: this.version,
        latestVersion: null,
        updateAvailable: false,
        message: 'The configured repoSlug is not a valid owner/name pair.'
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), UPDATE_TIMEOUT_MS);
    timer.unref?.();
    try {
      const response = await this.fetchImpl(
        `https://api.github.com/repos/${repoSlug}/releases/latest`,
        {
          headers: {
            accept: 'application/vnd.github+json',
            'user-agent': 'agy-gemini-duplex-sidecar',
            'x-github-api-version': '2022-11-28'
          },
          signal: controller.signal
        }
      );
      if (!response || response.ok !== true) {
        return {
          ok: false,
          code: 'UPDATE_CHECK_HTTP_ERROR',
          currentVersion: this.version,
          latestVersion: null,
          updateAvailable: false,
          status: Number(response?.status) || null,
          message: 'GitHub did not return a release for this repository.'
        };
      }
      const release = await response.json();
      const latestVersion = String(release?.tag_name || release?.name || '')
        .trim()
        .replace(/^v/i, '');
      if (!latestVersion) {
        return {
          ok: false,
          code: 'UPDATE_CHECK_NO_RELEASE',
          currentVersion: this.version,
          latestVersion: null,
          updateAvailable: false,
          message: 'The latest GitHub release has no version tag.'
        };
      }
      const htmlUrl = typeof release?.html_url === 'string' ? release.html_url : '';
      return {
        ok: true,
        currentVersion: this.version,
        latestVersion,
        updateAvailable: isNewerVersion(latestVersion, this.version),
        releaseUrl: /^https:\/\/github\.com\//i.test(htmlUrl) ? htmlUrl : null
      };
    } catch (error) {
      const aborted = /** @type {any} */ (error)?.name === 'AbortError';
      return {
        ok: false,
        code: aborted ? 'UPDATE_CHECK_TIMEOUT' : 'UPDATE_CHECK_OFFLINE',
        currentVersion: this.version,
        latestVersion: null,
        updateAvailable: false,
        message: aborted
          ? 'GitHub release check timed out after 5s.'
          : 'GitHub release check is unavailable (offline or blocked).'
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

export default DuplexSidecarServer;

const invokedDirectly =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  const server = new DuplexSidecarServer({ config: loadConfig() });
  try {
    const address = await server.start();
    console.log(`AGY Gemini Duplex Sidecar listening on http://127.0.0.1:${address.port}`);
  } catch (error) {
    console.error(`AGY Gemini Duplex Sidecar failed to start: ${String(/** @type {any} */ (error)?.message || error)}`);
    process.exitCode = 1;
  }

  const shutdown = () => {
    void server.stop().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
