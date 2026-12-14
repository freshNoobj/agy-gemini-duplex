// SPDX-License-Identifier: GPL-3.0-or-later
// @ts-check

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

/**
 * @typedef {Object} CustomInboundCommand
 * @property {string} name
 * @property {string} command
 * @property {string[]} args
 * @property {string} description
 * @property {boolean} allowExtraArgs
 * @property {number} [timeoutMs]
 */

/**
 * @typedef {Object} DuplexConfig
 * @property {string} homeDir
 * @property {number} sidecarPort
 * @property {number} cdpPort
 * @property {number | null} musicCdpPort
 * @property {'review' | 'auto'} sendMode
 * @property {string} outputDir
 * @property {string} flowOutputDir
 * @property {string} flowMusicOutputDir
 * @property {string} mediaSubdir
 * @property {string} driveFolder
 * @property {string} repoSlug
 * @property {string[]} allowedInboundProjects
 * @property {CustomInboundCommand[]} customInboundCommands
 * @property {boolean} inboundAutoStart
 * @property {boolean} tunnelAutoStart
 * @property {'zh' | 'en'} lang
 * @property {'quick' | 'named' | 'ssh'} tunnelMode
 * @property {'http2' | 'quic' | 'auto'} tunnelProtocol
 * @property {string} namedTunnelHostname
 * @property {string} namedTunnelToken
 * @property {string} sshHost
 * @property {number} sshRemotePort
 * @property {string} customOriginUrl
 */

const BUILTIN_INBOUND_TOOLS = new Set([
  'list_directory',
  'read_file',
  'read_files',
  'write_file',
  'run_command'
]);
const CUSTOM_TOOL_NAME_PATTERN = /^[a-z][a-z0-9_-]{1,63}$/;
const CUSTOM_CMD_SHELL_META = /[|&;`><\u0000-\u001f\u007f]|\$\(/;
const MAX_CUSTOM_INBOUND_COMMANDS = 50;
const MAX_CUSTOM_COMMAND_TIMEOUT_MS = 10 * 60_000;

/**
 * Validate and normalize a single custom inbound CLI command entry.
 * @param {unknown} raw
 * @param {string} [fallbackName]
 * @returns {{ ok: true, value: CustomInboundCommand } | { ok: false, error: string }}
 */
function validateCustomInboundEntry(raw, fallbackName) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Custom inbound command entry must be an object' };
  }
  const entry = /** @type {Record<string, any>} */ (raw);
  const name = typeof entry.name === 'string' && entry.name.trim()
    ? entry.name.trim()
    : typeof fallbackName === 'string'
      ? fallbackName.trim()
      : '';
  if (!CUSTOM_TOOL_NAME_PATTERN.test(name)) {
    return {
      ok: false,
      error: `Invalid custom tool name "${name}": must match ${CUSTOM_TOOL_NAME_PATTERN.source}`
    };
  }
  if (BUILTIN_INBOUND_TOOLS.has(name)) {
    return { ok: false, error: `Custom tool name "${name}" conflicts with a built-in inbound tool` };
  }
  const command = typeof entry.command === 'string' ? entry.command.trim() : '';
  if (!command || CUSTOM_CMD_SHELL_META.test(command)) {
    return { ok: false, error: `Custom tool "${name}" has an invalid or unsafe command executable` };
  }
  let args = [];
  if (entry.args !== undefined) {
    if (!Array.isArray(entry.args) || entry.args.some((item) => typeof item !== 'string' || item.includes('\0'))) {
      return { ok: false, error: `Custom tool "${name}" args must be an array of strings` };
    }
    args = entry.args.slice();
  }
  const description = typeof entry.description === 'string' && entry.description.trim()
    ? entry.description.trim().slice(0, 500)
    : `Run allow-listed command: ${command}`;
  const allowExtraArgs = entry.allowExtraArgs === true;
  /** @type {CustomInboundCommand} */
  const normalized = {
    name,
    command,
    args,
    description,
    allowExtraArgs
  };
  if (entry.timeoutMs !== undefined) {
    const t = Number(entry.timeoutMs);
    if (!Number.isFinite(t) || t <= 0) {
      return { ok: false, error: `Custom tool "${name}" timeoutMs must be a positive number` };
    }
    normalized.timeoutMs = Math.min(Math.max(1000, Math.floor(t)), MAX_CUSTOM_COMMAND_TIMEOUT_MS);
  }
  return { ok: true, value: normalized };
}

/**
 * Validate a customInboundCommands configuration (array of entries or { [name]: entry } map).
 * @param {unknown} raw
 * @returns {{ ok: true, value: CustomInboundCommand[] } | { ok: false, error: string }}
 */
export function validateCustomInboundCommands(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: [] };
  /** @type {Array<{ item: unknown, fallbackName?: string }>} */
  const candidates = [];
  if (Array.isArray(raw)) {
    for (const item of raw) candidates.push({ item });
  } else if (typeof raw === 'object') {
    for (const [key, item] of Object.entries(/** @type {Record<string, unknown>} */ (raw))) {
      candidates.push({ item, fallbackName: key });
    }
  } else {
    return { ok: false, error: 'customInboundCommands must be an array or object map' };
  }

  if (candidates.length > MAX_CUSTOM_INBOUND_COMMANDS) {
    return {
      ok: false,
      error: `customInboundCommands cannot exceed ${MAX_CUSTOM_INBOUND_COMMANDS} entries`
    };
  }

  /** @type {CustomInboundCommand[]} */
  const list = [];
  /** @type {Set<string>} */
  const seen = new Set();
  for (const { item, fallbackName } of candidates) {
    const res = validateCustomInboundEntry(item, fallbackName);
    if (!res.ok) return res;
    if (seen.has(res.value.name)) {
      return { ok: false, error: `Duplicate custom inbound tool name "${res.value.name}"` };
    }
    seen.add(res.value.name);
    list.push(res.value);
  }
  return { ok: true, value: list };
}

/**
 * Best-effort normalization for customInboundCommands: skips invalid entries so a single
 * typo in config.json never crashes Sidecar/MCP startup.
 * @param {unknown} raw
 * @returns {CustomInboundCommand[]}
 */
export function normalizeCustomInboundCommands(raw) {
  if (!raw) return [];
  /** @type {Array<{ item: unknown, fallbackName?: string }>} */
  const candidates = [];
  if (Array.isArray(raw)) {
    for (const item of raw) candidates.push({ item });
  } else if (typeof raw === 'object') {
    for (const [key, item] of Object.entries(/** @type {Record<string, unknown>} */ (raw))) {
      candidates.push({ item, fallbackName: key });
    }
  } else {
    return [];
  }

  /** @type {CustomInboundCommand[]} */
  const list = [];
  /** @type {Set<string>} */
  const seen = new Set();
  for (const { item, fallbackName } of candidates.slice(0, MAX_CUSTOM_INBOUND_COMMANDS)) {
    const res = validateCustomInboundEntry(item, fallbackName);
    if (!res.ok || seen.has(res.value.name)) continue;
    seen.add(res.value.name);
    list.push(res.value);
  }
  return list;
}

/**
 * Normalize the UI language: only 'zh' and 'en' are accepted, anything else falls back to 'zh'.
 * @param {unknown} raw
 * @returns {'zh' | 'en'}
 */
export function normalizeLang(raw) {
  return raw === 'en' ? 'en' : 'zh';
}

/**
 * Normalize the Inbound tunnel mode:
 * - 'quick': login-free Cloudflare Quick Tunnel;
 * - 'named': own Cloudflare subdomain (Tunnel Token);
 * - 'ssh': SSH reverse tunnel to a user-owned host with optional remote Nginx.
 * Anything else falls back to 'quick'.
 * @param {unknown} raw
 * @returns {'quick' | 'named' | 'ssh'}
 */
export function normalizeTunnelMode(raw) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (value === 'named' || value === 'ssh') return value;
  return 'quick';
}

const SSH_HOST_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._@:-]{0,127}$/;
const SSH_REMOTE_PORT_MIN = 1024;
const SSH_REMOTE_PORT_MAX = 65535;
const TCP_PORT_MIN = 1;
const TCP_PORT_MAX = 65535;
/** Public upstream, used only when the slug is left unset. */
const DEFAULT_REPO_SLUG = 'freshNoobj/agy-gemini-duplex';

/**
 * Normalize the public repository slug used by release checks and Issue links.
 * An explicit empty string is a *valid, deliberate* value: private or unpublished
 * forks disable the public GitHub links instead of pointing them at a 404.
 * `undefined` / `null` (i.e. never configured) keeps the upstream default.
 * Anything else is only trimmed; owner/name validation stays with the consumer
 * (`sidecar` reports `INVALID_REPO_SLUG`) so this helper never rewrites input.
 * @param {unknown} raw
 * @returns {string}
 */
export function normalizeRepoSlug(raw) {
  if (raw === undefined || raw === null) return DEFAULT_REPO_SLUG;
  if (typeof raw !== 'string') return DEFAULT_REPO_SLUG;
  return raw.trim();
}

/**
 * Normalize an optional TCP port (1-65535). `null`, empty, and out-of-range input
 * all mean "not configured", so the channel keeps its own built-in default.
 * @param {unknown} raw
 * @returns {number | null}
 */
export function normalizeOptionalPort(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'string' && !raw.trim()) return null;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < TCP_PORT_MIN || value > TCP_PORT_MAX) return null;
  return value;
}

/**
 * Resolve the Windows account an ACL grant should target.
 * `DOMAIN\user` is preferred (local/SMB accounts); a bare domain-less `user` is
 * used for WORKGROUP machines, where a domain prefix would fail SID translation.
 * @param {NodeJS.ProcessEnv} env
 * @returns {string}
 */
function resolveWindowsAclUser(env) {
  const username = typeof env.USERNAME === 'string' ? env.USERNAME.trim() : '';
  if (!username) return '';
  const domain = typeof env.USERDOMAIN === 'string' ? env.USERDOMAIN.trim() : '';
  if (!domain || /^workgroup$/i.test(domain)) return username;
  return `${domain}\\${username}`;
}

/**
 * Tighten a secret-bearing file (config.json, tokens) to owner-only access.
 * - POSIX: `chmod 0600`.
 * - Windows: argv-only `icacls <file> /inheritance:r /grant:r <user>:(R,W)`.
 *   `shell: false` is mandatory here: a path with `&` / `|` / quotes would
 *   otherwise be re-parsed by cmd.exe and could execute a second command.
 * Never throws — permission hardening is best-effort, so a refused or missing
 * `icacls` (locked-down hosts, PATH-less services) degrades silently and the
 * caller keeps its already-written file.
 * @param {string} filePath
 * @param {{
 *   platform?: string,
 *   env?: NodeJS.ProcessEnv,
 *   user?: string,
 *   chmodSync?: (target: string, mode: number) => void,
 *   runner?: (command: string, args: string[], options: Record<string, any>) => any
 * }} [options]
 * @returns {boolean} true when the file was hardened, false when skipped or refused.
 */
export function hardenSensitiveFilePermissions(filePath, options = {}) {
  const target = typeof filePath === 'string' ? filePath.trim() : '';
  if (!target) return false;
  const platform = typeof options.platform === 'string' ? options.platform : process.platform;

  if (platform !== 'win32') {
    const chmod = typeof options.chmodSync === 'function' ? options.chmodSync : fs.chmodSync;
    try {
      chmod(target, 0o600);
      return true;
    } catch {
      return false;
    }
  }

  const env = options.env && typeof options.env === 'object' ? options.env : process.env;
  const user = typeof options.user === 'string' && options.user.trim()
    ? options.user.trim()
    : resolveWindowsAclUser(env);
  // Without an account name the DACL must be left alone: guessing here would
  // either fail or, worse, grant access to an unrelated principal.
  if (!user) return false;

  const runner = typeof options.runner === 'function' ? options.runner : spawnSync;
  try {
    const result = runner(
      'icacls',
      [target, '/inheritance:r', '/grant:r', `${user}:(R,W)`],
      { shell: false, windowsHide: true, stdio: 'ignore', timeout: 10_000 }
    );
    if (!result || result.error) return false;
    return Number(result.status ?? result.statusCode ?? 1) === 0;
  } catch {
    return false;
  }
}

/**
 * Validate an SSH destination (host alias or user@host). Empty string is allowed
 * and clears the value. Rejects leading '-' (option injection), whitespace,
 * semicolons, quotes, and control characters.
 * @param {unknown} raw
 * @returns {{ ok: boolean, value: string, error?: string }}
 */
export function validateSshHost(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: '' };
  if (typeof raw !== 'string') {
    return { ok: false, value: '', error: 'SSH host must be a string' };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: '' };
  if (/[\u0000-\u001f\u007f\s;'"`$\\|&<>]/.test(trimmed)) {
    return { ok: false, value: '', error: 'SSH host must not contain whitespace, quotes, or control characters' };
  }
  if (!SSH_HOST_PATTERN.test(trimmed)) {
    return { ok: false, value: '', error: 'SSH host must start with a letter/digit and contain only letters, digits, ".", "_", "@", ":", or "-"' };
  }
  return { ok: true, value: trimmed };
}

/**
 * Normalize the remote SSH forwarding port (1024-65535). Invalid input falls
 * back to `fallback` (18080 by default).
 * @param {unknown} raw
 * @param {number} [fallback]
 * @returns {number}
 */
export function normalizeSshRemotePort(raw, fallback = 18080) {
  const safeFallback =
    Number.isInteger(Number(fallback)) &&
    Number(fallback) >= SSH_REMOTE_PORT_MIN &&
    Number(fallback) <= SSH_REMOTE_PORT_MAX
      ? Number(fallback)
      : 18080;
  const value = typeof raw === 'string' && raw.trim() ? Number(raw.trim()) : Number(raw);
  if (!Number.isInteger(value) || value < SSH_REMOTE_PORT_MIN || value > SSH_REMOTE_PORT_MAX) {
    return safeFallback;
  }
  return value;
}

/**
 * Validate the remote bind address used for SSH reverse port forwarding
 * (defaults to "127.0.0.1"; e.g. "172.18.0.1" for a Docker bridge gateway).
 * Rejects wildcard 0.0.0.0 / :: / * so the port is never exposed publicly.
 * @param {unknown} raw
 * @returns {{ ok: boolean, value: string, error?: string }}
 */
export function validateSshRemoteBind(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: '127.0.0.1' };
  if (typeof raw !== 'string') {
    return { ok: false, value: '127.0.0.1', error: 'sshRemoteBind must be a string' };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: '127.0.0.1' };
  if (trimmed === '0.0.0.0' || trimmed === '::' || trimmed === '*') {
    return { ok: false, value: '127.0.0.1', error: 'sshRemoteBind must not bind publicly (0.0.0.0 / :: / *)' };
  }
  if (!/^(localhost|\d{1,3}(?:\.\d{1,3}){3})$/.test(trimmed)) {
    return { ok: false, value: '127.0.0.1', error: 'sshRemoteBind must be localhost or an IPv4 address (e.g. 127.0.0.1)' };
  }
  if (trimmed !== 'localhost') {
    const octets = trimmed.split('.').map(Number);
    if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return { ok: false, value: '127.0.0.1', error: 'sshRemoteBind contains an out-of-range IPv4 octet' };
    }
  }
  return { ok: true, value: trimmed };
}

/**
 * Validate a custom public origin URL used by SSH mode (e.g. "https://local.example.org").
 * Empty string is allowed. A missing scheme is upgraded to https://; the parsed URL
 * must be https with no credentials, path, query, hash, or control characters.
 * Returns the normalized origin without a trailing slash.
 * @param {unknown} raw
 * @returns {{ ok: boolean, value: string, error?: string }}
 */
export function validateCustomOriginUrl(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: '' };
  if (typeof raw !== 'string') {
    return { ok: false, value: '', error: 'Custom origin URL must be a string' };
  }
  let trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: '' };
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    return { ok: false, value: '', error: 'Custom origin URL must not contain control characters' };
  }
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    trimmed = `https://${trimmed}`;
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, value: '', error: 'Custom origin URL is not a valid URL' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, value: '', error: 'Custom origin URL must use https://' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, value: '', error: 'Custom origin URL must not contain credentials' };
  }
  if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    return { ok: false, value: '', error: 'Custom origin URL must not contain a path, query, or hash' };
  }
  if (!parsed.hostname) {
    return { ok: false, value: '', error: 'Custom origin URL must include a hostname' };
  }
  return { ok: true, value: parsed.origin };
}

/**
 * Normalize the Cloudflare tunnel transport protocol.
 * @param {unknown} raw
 * @returns {'http2' | 'quic' | 'auto'}
 */
export function normalizeTunnelProtocol(raw) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (value === 'quic' || value === 'auto') return value;
  return 'http2';
}

/**
 * Validate a custom Cloudflare Named Tunnel hostname (e.g. "mcp.example.com").
 * Empty string clears the hostname.
 * @param {unknown} raw
 * @returns {string}
 */
export function validateNamedTunnelHostname(raw) {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') throw new Error('Named tunnel hostname must be a string');
  let trimmed = raw.trim().toLowerCase();
  if (!trimmed) return '';
  if (/[\u0000-\u001f\u007f\s]/.test(trimmed)) {
    throw new Error('Hostname must not contain whitespace or control characters');
  }
  trimmed = trimmed.replace(/^https?:\/\//, '').replace(/\/+$/, '');
  if (trimmed.includes('/') || trimmed.includes(':') || trimmed.includes('?') || trimmed.includes('#')) {
    throw new Error('Hostname must be a bare domain (e.g. mcp.example.com) without path or port');
  }
  if (trimmed.length > 253 || !trimmed.includes('.')) {
    throw new Error('Hostname must be a valid fully qualified domain name (e.g. mcp.example.com)');
  }
  const labels = trimmed.split('.');
  for (const label of labels) {
    if (!label || label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) {
      throw new Error('Hostname contains invalid domain labels');
    }
  }
  return trimmed;
}

/**
 * Resolve cross-platform Duplex home directory (Windows %USERPROFILE% / POSIX ~).
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function resolveDuplexHome(env = process.env) {
  if (env.DUPLEX_HOME && env.DUPLEX_HOME.trim()) {
    return path.resolve(env.DUPLEX_HOME.trim());
  }
  return path.join(os.homedir(), '.agy-gemini-duplex');
}

/**
 * Liveness probe for a recorded pid. `EPERM` means the process exists but is
 * owned by another user, so it still counts as alive.
 * @param {number} pid
 * @returns {boolean}
 */
export function isProcessAlive(pid) {
  const value = Number(pid);
  if (!Number.isInteger(value) || value <= 0) return false;
  if (value === process.pid) return true;
  try {
    process.kill(value, 0);
    return true;
  } catch (error) {
    return /** @type {any} */ (error)?.code === 'EPERM';
  }
}

/**
 * @typedef {Object} InboundOwnerDescriptor
 * @property {number} pid
 * @property {number} port
 * @property {string} runtimeFilePath
 */

/**
 * Detect a *foreign, still-running* Inbound owner recorded in
 * `$DUPLEX_HOME/inbound-runtime.json`. MCP and Sidecar both consult this before
 * starting `InboundRemoteMcpServer` so a second, split ApprovalEngine + Inbound
 * server pair is never spun up for the same DUPLEX_HOME.
 * A record is only honored when it names a different live pid AND a plausible port;
 * a missing, empty, corrupt, or stale registration reports "not owned".
 * @param {{ homeDir?: string, runtimeFilePath?: string, pid?: number, isAlive?: (pid: number) => boolean }} [options]
 * @returns {InboundOwnerDescriptor | null}
 */
export function detectForeignInboundOwner(options = {}) {
  const homeDir = typeof options.homeDir === 'string' && options.homeDir.trim() ? options.homeDir.trim() : '';
  const runtimeFilePath =
    typeof options.runtimeFilePath === 'string' && options.runtimeFilePath.trim()
      ? options.runtimeFilePath
      : homeDir
        ? path.join(homeDir, 'inbound-runtime.json')
        : '';
  if (!runtimeFilePath) return null;
  /** @type {any} */
  let parsed;
  try {
    const raw = fs.readFileSync(runtimeFilePath, 'utf8');
    if (!raw.trim()) return null;
    parsed = JSON.parse(raw);
  } catch {
    // Missing, unreadable, or corrupt registration is never treated as ownership.
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const selfPid = Number.isInteger(options.pid) ? Number(options.pid) : process.pid;
  const pid = Number(parsed.pid);
  if (!Number.isInteger(pid) || pid <= 0 || pid === selfPid) return null;
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  const isAlive = typeof options.isAlive === 'function' ? options.isAlive : isProcessAlive;
  if (!isAlive(pid)) return null;
  return { pid, port, runtimeFilePath };
}

/**
 * Build the structured single-instance ownership error used by MCP and Sidecar.
 * @param {InboundOwnerDescriptor} owner
 * @returns {Error & { code: string, pid: number, port: number }}
 */
export function inboundOwnershipError(owner) {
  const err = /** @type {Error & { code: string, pid: number, port: number }} */ (
    new Error(
      `Inbound is already owned by live process ${owner.pid} on port ${owner.port}; refusing to start a second, split Inbound instance`
    )
  );
  err.code = 'INBOUND_OWNED_BY_OTHER_PROCESS';
  err.pid = owner.pid;
  err.port = owner.port;
  return err;
}

/**
 * Build the known-config-key whitelist. `config.json` is a user-editable file, so
 * only keys that exist in the defaults may ever be merged into the live config.
 * @param {Record<string, any>} defaults
 * @returns {string[]}
 */
export function knownConfigKeys(defaults) {
  return Object.keys(defaults || {}).filter(
    (key) => key !== '__proto__' && key !== 'constructor' && key !== 'prototype'
  );
}

/**
 * Copy only whitelisted, own-property config fields out of a parsed config.json.
 * Unknown keys and prototype-pollution keys (`__proto__` / `constructor` /
 * `prototype`) are dropped so a tampered file can never inject config fields.
 * @param {unknown} parsed
 * @param {Record<string, any>} defaults
 * @returns {Record<string, any>}
 */
export function pickKnownConfigFields(parsed, defaults) {
  /** @type {Record<string, any>} */
  const picked = {};
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return picked;
  const source = /** @type {Record<string, any>} */ (parsed);
  for (const key of knownConfigKeys(defaults)) {
    if (!Object.prototype.hasOwnProperty.call(source, key)) continue;
    picked[key] = source[key];
  }
  return picked;
}

/**
 * Return default configuration.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {DuplexConfig}
 */
export function getDefaultConfig(env = process.env) {
  const homeDir = resolveDuplexHome(env);
  let envHostname = '';
  if (env.DUPLEX_CF_TUNNEL_HOSTNAME && env.DUPLEX_CF_TUNNEL_HOSTNAME.trim()) {
    try {
      envHostname = validateNamedTunnelHostname(env.DUPLEX_CF_TUNNEL_HOSTNAME);
    } catch {
      envHostname = '';
    }
  }
  return {
    homeDir,
    sidecarPort: Number(env.DUPLEX_PORT || 8789),
    cdpPort: Number(env.DUPLEX_CDP_PORT || 9333),
    // Optional second CDP port for the Flow Music channel; null keeps Channel 2's
    // shared 9333 profile (Flow + Music reuse one isolated Chrome by default).
    musicCdpPort: normalizeOptionalPort(env.DUPLEX_MUSIC_CDP_PORT),
    sendMode: env.DUPLEX_SEND_MODE === 'auto' ? 'auto' : 'review',
    outputDir: env.DUPLEX_OUTPUT_DIR
      ? path.resolve(env.DUPLEX_OUTPUT_DIR)
      : path.join(homeDir, 'outputs'),
    flowOutputDir: env.DUPLEX_FLOW_OUTPUT_DIR ? path.resolve(env.DUPLEX_FLOW_OUTPUT_DIR.trim()) : '',
    flowMusicOutputDir: env.DUPLEX_FLOW_MUSIC_OUTPUT_DIR ? path.resolve(env.DUPLEX_FLOW_MUSIC_OUTPUT_DIR.trim()) : '',
    mediaSubdir: env.DUPLEX_MEDIA_SUBDIR || 'agy-duplex-media',
    driveFolder: env.DUPLEX_DRIVE_FOLDER || '',
    repoSlug: normalizeRepoSlug(env.DUPLEX_REPO_SLUG),
    allowedInboundProjects: [],
    customInboundCommands: [],
    inboundAutoStart: env.DUPLEX_INBOUND_AUTO_START === '1' || env.DUPLEX_INBOUND_AUTO_START === 'true',
    tunnelAutoStart: env.DUPLEX_TUNNEL_AUTO_START === '1' || env.DUPLEX_TUNNEL_AUTO_START === 'true',
    lang: env.DUPLEX_LANG === 'en' ? 'en' : 'zh',
    tunnelMode: normalizeTunnelMode(env.DUPLEX_TUNNEL_MODE),
    tunnelProtocol: normalizeTunnelProtocol(env.DUPLEX_TUNNEL_PROTOCOL),
    namedTunnelHostname: envHostname,
    namedTunnelToken: typeof env.DUPLEX_CF_TUNNEL_TOKEN === 'string' ? env.DUPLEX_CF_TUNNEL_TOKEN.trim() : '',
    sshHost: validateSshHost(env.DUPLEX_SSH_HOST).ok ? validateSshHost(env.DUPLEX_SSH_HOST).value : '',
    sshRemoteBind: validateSshRemoteBind(env.DUPLEX_SSH_REMOTE_BIND).value,
    sshRemotePort: normalizeSshRemotePort(env.DUPLEX_SSH_REMOTE_PORT, 18080),
    customOriginUrl: validateCustomOriginUrl(env.DUPLEX_CUSTOM_ORIGIN_URL).ok
      ? validateCustomOriginUrl(env.DUPLEX_CUSTOM_ORIGIN_URL).value
      : ''
  };
}

/**
 * Sanitize a subdirectory segment so it can never escape the workspace root.
 * @param {string} raw
 * @returns {string}
 */
export function safeSubdir(raw) {
  const cleaned = String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .replace(/[\\/]+/g, '-')
    .replace(/^\.+$/, '')
    .replace(/^[-.]+|[-.]+$/g, '');
  return cleaned || 'agy-duplex-media';
}

/**
 * Validate a manually configured output directory.
 * Empty string means "auto-follow the current workspace project".
 * @param {unknown} raw
 * @returns {string}
 */
export function validateCustomOutputDir(raw) {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') throw new Error('Output directory must be a string');
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new Error('Output directory must not contain control characters');
  }
  if (!path.isAbsolute(trimmed)) {
    throw new Error('Output directory must be an absolute path');
  }
  return path.resolve(trimmed);
}

/**
 * Resolve the final download directory for a media channel.
 * Priority: explicit outputDir > panel-configured dir > workspace auto dir > legacy default.
 * @param {'flow' | 'music'} channel
 * @param {Partial<DuplexConfig>} [config]
 * @param {{ outputDir?: string, workspaceRoot?: string }} [options]
 * @returns {string}
 */
export function resolveMediaOutputDir(channel, config = {}, { outputDir, workspaceRoot } = {}) {
  const explicit = typeof outputDir === 'string' ? outputDir.trim() : '';
  if (explicit) return path.resolve(explicit);

  const configured = channel === 'music'
    ? config.flowMusicOutputDir
    : config.flowOutputDir;
  const configuredText = typeof configured === 'string' ? configured.trim() : '';
  if (configuredText) return path.resolve(configuredText);

  const workspaceText = typeof workspaceRoot === 'string' ? workspaceRoot.trim() : '';
  if (workspaceText) {
    return path.join(
      path.resolve(workspaceText),
      safeSubdir(config.mediaSubdir || 'agy-duplex-media'),
      channel
    );
  }

  if (config.outputDir) return config.outputDir;
  return path.join(config.homeDir || os.homedir(), 'outputs', channel);
}

/**
 * Load persisted config merged with defaults.
 * Only keys that exist in `getDefaultConfig()` are merged, so an unknown or
 * prototype-polluting key in config.json is ignored instead of injected.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {DuplexConfig}
 */
export function loadConfig(env = process.env) {
  const defaults = getDefaultConfig(env);
  const configPath = path.join(defaults.homeDir, 'config.json');
  if (!fs.existsSync(configPath)) {
    return defaults;
  }
  try {
    const raw = fs.readFileSync(configPath, 'utf8');
    const parsed = pickKnownConfigFields(JSON.parse(raw), defaults);
    let namedTunnelHostname = defaults.namedTunnelHostname;
    if (typeof parsed.namedTunnelHostname === 'string') {
      try {
        namedTunnelHostname = validateNamedTunnelHostname(parsed.namedTunnelHostname);
      } catch {
        namedTunnelHostname = defaults.namedTunnelHostname;
      }
    }
    const namedTunnelToken =
      typeof env.DUPLEX_CF_TUNNEL_TOKEN === 'string' && env.DUPLEX_CF_TUNNEL_TOKEN.trim()
        ? env.DUPLEX_CF_TUNNEL_TOKEN.trim()
        : typeof parsed.namedTunnelToken === 'string'
          ? parsed.namedTunnelToken.trim()
          : defaults.namedTunnelToken;
    let sshHost = defaults.sshHost;
    if (typeof parsed.sshHost === 'string') {
      const result = validateSshHost(parsed.sshHost);
      sshHost = result.ok ? result.value : defaults.sshHost;
    }
    let customOriginUrl = defaults.customOriginUrl;
    if (typeof parsed.customOriginUrl === 'string') {
      const result = validateCustomOriginUrl(parsed.customOriginUrl);
      customOriginUrl = result.ok ? result.value : defaults.customOriginUrl;
    }
    return {
      ...defaults,
      ...parsed,
      homeDir: defaults.homeDir,
      // An explicitly saved empty slug stays empty (public links disabled); a
      // missing / non-string value keeps whatever the defaults resolved.
      repoSlug: typeof parsed.repoSlug === 'string' ? normalizeRepoSlug(parsed.repoSlug) : defaults.repoSlug,
      musicCdpPort:
        'musicCdpPort' in parsed ? normalizeOptionalPort(parsed.musicCdpPort) : defaults.musicCdpPort,
      customInboundCommands: normalizeCustomInboundCommands(parsed.customInboundCommands),
      inboundAutoStart:
        typeof parsed.inboundAutoStart === 'boolean' ? parsed.inboundAutoStart : defaults.inboundAutoStart,
      tunnelAutoStart:
        typeof parsed.tunnelAutoStart === 'boolean' ? parsed.tunnelAutoStart : defaults.tunnelAutoStart,
      lang: normalizeLang(parsed.lang ?? defaults.lang),
      tunnelMode: normalizeTunnelMode(parsed.tunnelMode ?? defaults.tunnelMode),
      tunnelProtocol: normalizeTunnelProtocol(parsed.tunnelProtocol ?? defaults.tunnelProtocol),
      namedTunnelHostname,
      namedTunnelToken,
      sshHost,
      sshRemoteBind: validateSshRemoteBind(parsed.sshRemoteBind ?? defaults.sshRemoteBind).value,
      sshRemotePort: normalizeSshRemotePort(parsed.sshRemotePort ?? defaults.sshRemotePort, defaults.sshRemotePort),
      customOriginUrl
    };
  } catch {
    return defaults;
  }
}

/**
 * Save configuration atomically inside DUPLEX_HOME.
 * Uses a unique per-process temp file to avoid multi-process collisions.
 * @param {Partial<DuplexConfig>} patch
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {DuplexConfig}
 */
export function saveConfig(patch, env = process.env) {
  const next = { ...loadConfig(env), ...patch };
  if (patch && Object.prototype.hasOwnProperty.call(patch, 'customInboundCommands')) {
    const validated = validateCustomInboundCommands(patch.customInboundCommands);
    if (!validated.ok) {
      throw new Error(validated.error);
    }
    next.customInboundCommands = validated.value;
  } else {
    next.customInboundCommands = normalizeCustomInboundCommands(next.customInboundCommands);
  }
  next.inboundAutoStart = Boolean(next.inboundAutoStart);
  next.tunnelAutoStart = Boolean(next.tunnelAutoStart);
  next.lang = normalizeLang(next.lang);
  next.tunnelMode = normalizeTunnelMode(next.tunnelMode);
  next.tunnelProtocol = normalizeTunnelProtocol(next.tunnelProtocol);
  next.repoSlug = normalizeRepoSlug(next.repoSlug);
  next.musicCdpPort = normalizeOptionalPort(next.musicCdpPort);
  const sshHostResult = validateSshHost(next.sshHost);
  next.sshHost = sshHostResult.ok ? sshHostResult.value : '';
  next.sshRemoteBind = validateSshRemoteBind(next.sshRemoteBind).value;
  next.sshRemotePort = normalizeSshRemotePort(next.sshRemotePort, 18080);
  const customOriginResult = validateCustomOriginUrl(next.customOriginUrl);
  next.customOriginUrl = customOriginResult.ok ? customOriginResult.value : '';
  fs.mkdirSync(next.homeDir, { recursive: true });
  const configPath = path.join(next.homeDir, 'config.json');
  const tmpPath = `${configPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const payload = `${JSON.stringify(next, null, 2)}\n`;
  fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.renameSync(tmpPath, configPath);
  } catch {
    fs.writeFileSync(configPath, payload, { encoding: 'utf8', mode: 0o600 });
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      /* ignore */
    }
  }
  // config.json carries the tunnel token and other local secrets: restrict it to
  // the owner. Best-effort by contract, so a refused ACL never fails the save.
  hardenSensitiveFilePermissions(configPath);
  return next;
}
