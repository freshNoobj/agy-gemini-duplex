// SPDX-License-Identifier: GPL-3.0-or-later
// Upstream MIT attribution: Copyright (c) 2026 Sword-New-New (Gemini-Bridge). See LICENSES/MIT-Gemini-Bridge.txt and NOTICE.
// Modified 2026-12-11 for agy-gemini-duplex: pure Node.js Cloudflare Quick & Named Tunnel supervisor for Channel 3 Inbound, with pipe draining to prevent buffer deadlock.

// @ts-check

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  normalizeSshRemotePort,
  validateCustomOriginUrl,
  validateNamedTunnelHostname,
  validateSshHost,
  validateSshRemoteBind
} from '../core/config.js';

const DEFAULT_TIMEOUT_MS = 45_000;
const DEFAULT_SSH_READY_DELAY_MS = 1_500;
const STOP_GRACE_MS = 1_500;
const MAX_OUTPUT_BUFFER = 16 * 1024;
const QUICK_TUNNEL_URL = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/;
const REGISTERED_PATTERN = /Registered tunnel connection/i;
const EDGE_ERROR_PATTERN = /(?:Unable to establish connection with Cloudflare edge|Serve tunnel error|Failed to dial a quic connection)[^\r\n]*/i;
const RATE_LIMIT_PATTERN = /\b429\b|Too Many Requests/i;
const AUTH_ERROR_PATTERN = /(?:invalid tunnel token|Provided Tunnel token is not valid|Unauthorized|failed to parse tunnel token)[^\r\n]*/i;
const SSH_AUTH_ERROR_PATTERN = /(?:Permission denied|Host key verification failed|No more authentication methods|Authentication failed)/i;
const SSH_FORWARD_ERROR_PATTERN = /(?:remote port forwarding failed|forwarding failed|cannot listen to port)/i;
const SSH_SUDO_PASSWORD_PATTERN = /(?:sudo:\s*a (?:password|terminal) is required|no tty present|a password is required)/i;
const VALID_PROTOCOLS = new Set(['http2', 'quic', 'auto']);
const VALID_HOSTNAME = /^[a-zA-Z0-9.-]+$/;
const WINDOWS_FALLBACKS = [
  'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
  'C:\\Program Files\\cloudflared\\cloudflared.exe'
];

/**
 * @param {string} code
 * @param {string} message
 * @returns {Error & { code: string }}
 */
function tunnelError(code, message) {
  const error = /** @type {Error & { code: string }} */ (new Error(message));
  error.code = code;
  return error;
}

/**
 * @param {string} candidate
 * @returns {string | null}
 */
function existingFile(candidate) {
  if (typeof candidate !== 'string' || !candidate.trim()) return null;
  const resolved = path.resolve(candidate.trim());
  try {
    return fs.statSync(resolved).isFile() ? resolved : null;
  } catch {
    return null;
  }
}

/**
 * Locate the cloudflared binary without ever invoking a shell.
 * Order: explicit override, Windows well-known install dirs, then PATH.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string | null} absolute path, or null when unavailable
 */
export function findCloudflared(env = process.env) {
  const environment = env || process.env;
  const override = existingFile(String(environment.DUPLEX_CLOUDFLARED_PATH || ''));
  if (override) return override;

  const isWindows = process.platform === 'win32';
  const binaryName = isWindows ? 'cloudflared.exe' : 'cloudflared';

  if (isWindows) {
    const candidates = [...WINDOWS_FALLBACKS];
    const localAppData = String(environment.LOCALAPPDATA || '').trim();
    if (localAppData) {
      candidates.push(path.join(localAppData, 'Microsoft', 'WinGet', 'Links', 'cloudflared.exe'));
    }
    for (const candidate of candidates) {
      const found = existingFile(candidate);
      if (found) return found;
    }
  }

  const rawPath = String(environment.PATH || environment.Path || '');
  for (const entry of rawPath.split(path.delimiter)) {
    if (!entry.trim()) continue;
    const found = existingFile(path.join(entry.trim(), binaryName));
    if (found) return found;
  }
  return null;
}

/**
 * Build a complete Nginx site config that terminates TLS on 443 and proxies only
 * the `/mcp/` MCP endpoint to the SSH reverse-tunnel port on loopback, while
 * hard-denying `/internal/` (the loopback-only control plane) and everything else.
 * Pure function: no I/O, no side effects.
 * @param {{ hostname: string, remotePort?: number, sslCertPath?: string, sslKeyPath?: string }} params
 * @returns {string}
 */
export function buildNginxSiteConfig({
  hostname,
  remotePort = 18080,
  sslCertPath = '/etc/nginx/ssl/origin.pem',
  sslKeyPath = '/etc/nginx/ssl/origin.key'
} = /** @type {any} */ ({})) {
  const cleanHost = typeof hostname === 'string' ? hostname.trim().toLowerCase() : '';
  if (!cleanHost || cleanHost.length > 253 || !VALID_HOSTNAME.test(cleanHost)) {
    throw tunnelError('INVALID_HOSTNAME', 'hostname must contain only letters, digits, "." and "-"');
  }
  const labels = cleanHost.split('.');
  for (const label of labels) {
    if (!label || label.length > 63 || label.startsWith('-') || label.endsWith('-')) {
      throw tunnelError('INVALID_HOSTNAME', 'hostname contains invalid domain labels');
    }
  }
  const numericRemotePort = Number(remotePort);
  if (!Number.isInteger(numericRemotePort) || numericRemotePort < 1024 || numericRemotePort > 65535) {
    throw tunnelError('INVALID_SSH_REMOTE_PORT', 'remotePort must be an integer between 1024 and 65535');
  }
  const cert = typeof sslCertPath === 'string' && sslCertPath.trim()
    ? sslCertPath.trim()
    : '/etc/nginx/ssl/origin.pem';
  const key = typeof sslKeyPath === 'string' && sslKeyPath.trim()
    ? sslKeyPath.trim()
    : '/etc/nginx/ssl/origin.key';
  if (/[\u0000-\u001f\u007f;]/.test(cert) || /[\u0000-\u001f\u007f;]/.test(key)) {
    throw tunnelError('INVALID_SSL_PATH', 'SSL certificate paths must not contain control characters or ";"');
  }

  return `# Managed by agy-gemini-duplex (SSH reverse tunnel origin). Do not edit by hand.
# Only /mcp/ (the secret-scoped MCP endpoint) may cross the tunnel.
# /internal/ is the loopback-only control plane and is hard-denied at the edge.
server {
    listen 80;
    listen [::]:80;
    server_name ${cleanHost};
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl http2;
    listen [::]:443 ssl http2;
    server_name ${cleanHost};

    ssl_certificate ${cert};
    ssl_certificate_key ${key};

    client_max_body_size 100m;

    # Control plane isolation: approvals/status/events stay local to the host.
    location ^~ /internal/ {
        return 403;
    }

    location /mcp/ {
        proxy_pass http://127.0.0.1:${numericRemotePort};
        proxy_http_version 1.1;
        proxy_buffering off;
        proxy_request_buffering off;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
        proxy_connect_timeout 3600s;
    }

    # Nothing else is exposed through the public origin.
    location / {
        return 404;
    }
}
`;
}

/**
 * Install the generated Nginx site on the SSH host and reload Nginx.
 * All remote commands run with BatchMode + `sudo -n` so nothing can block on a prompt.
 * @param {{
 *   sshHost: string,
 *   customOriginUrl: string,
 *   remotePort?: number,
 *   sslCertPath?: string,
 *   sslKeyPath?: string,
 *   spawnImpl?: (command: string, args: string[], options: any) => any,
 *   timeoutMs?: number
 * }} params
 * @returns {Promise<{ ok: boolean, hostname?: string, remotePort?: number, nginxConfig?: string, code?: string, error?: string, stdout?: string, stderr?: string }>}
 */
export async function setupRemoteNginx({
  sshHost,
  customOriginUrl,
  remotePort = 18080,
  sslCertPath,
  sslKeyPath,
  spawnImpl = spawn,
  timeoutMs = 20_000
} = /** @type {any} */ ({})) {
  const hostResult = validateSshHost(sshHost);
  if (!hostResult.ok || !hostResult.value) {
    return {
      ok: false,
      code: 'INVALID_SSH_HOST',
      error: hostResult.error || 'sshHost is required',
      stderr: ''
    };
  }
  const originResult = validateCustomOriginUrl(customOriginUrl);
  if (!originResult.ok || !originResult.value) {
    return {
      ok: false,
      code: 'INVALID_CUSTOM_ORIGIN_URL',
      error: originResult.error || 'customOriginUrl is required',
      stderr: ''
    };
  }
  let hostname = '';
  try {
    hostname = new URL(originResult.value).hostname;
  } catch {
    return { ok: false, code: 'INVALID_CUSTOM_ORIGIN_URL', error: 'customOriginUrl is not a valid URL', stderr: '' };
  }

  let nginxConfig;
  try {
    nginxConfig = buildNginxSiteConfig({ hostname, remotePort, sslCertPath, sslKeyPath });
  } catch (error) {
    return {
      ok: false,
      code: String(/** @type {any} */ (error)?.code || 'INVALID_NGINX_CONFIG'),
      error: String(/** @type {any} */ (error)?.message || error),
      stderr: ''
    };
  }

  const numericRemotePort = Number(remotePort);
  // hostname is validated to [a-z0-9.-] only, so it is safe to embed in the remote command.
  const remoteCommand =
    `sudo -n tee /etc/nginx/sites-available/${hostname} > /dev/null && ` +
    `sudo -n ln -sf /etc/nginx/sites-available/${hostname} /etc/nginx/sites-enabled/ && ` +
    `sudo -n nginx -t && ` +
    `(sudo -n systemctl is-active --quiet nginx && sudo -n systemctl reload nginx || sudo -n systemctl start nginx)`;
  const args = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', hostResult.value, remoteCommand];

  return await new Promise((resolve) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    /** @type {any} */
    let child = null;
    /** @type {NodeJS.Timeout | null} */
    let timer = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ ...result, nginxConfig, stdout, stderr });
    };

    try {
      child = spawnImpl('ssh', args, {
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
      });
    } catch (error) {
      finish({
        ok: false,
        code: 'SSH_SPAWN_FAILED',
        error: `ssh could not be started: ${String(/** @type {any} */ (error)?.message || error)}`
      });
      return;
    }

    child.stdout?.on?.('data', (chunk) => {
      stdout = `${stdout}${String(chunk)}`.slice(-MAX_OUTPUT_BUFFER);
    });
    child.stderr?.on?.('data', (chunk) => {
      stderr = `${stderr}${String(chunk)}`.slice(-MAX_OUTPUT_BUFFER);
    });

    child.on?.('error', (error) => {
      finish({
        ok: false,
        code: 'SSH_SPAWN_FAILED',
        error: `ssh failed: ${String(/** @type {any} */ (error)?.message || error)}`
      });
    });

    child.on?.('close', (code, signal) => {
      if (code === 0) {
        finish({ ok: true, hostname, remotePort: numericRemotePort });
        return;
      }
      const output = `${stderr}\n${stdout}`;
      let failureCode = 'SSH_NGINX_SETUP_FAILED';
      let message = `remote Nginx setup failed (exit ${code ?? signal ?? 'unknown'})`;
      if (SSH_SUDO_PASSWORD_PATTERN.test(output)) {
        failureCode = 'SSH_SUDO_PASSWORD_REQUIRED';
        message = 'sudo requires a password on the remote host; configure passwordless sudo for nginx';
      } else if (SSH_AUTH_ERROR_PATTERN.test(output)) {
        failureCode = 'SSH_AUTH_REQUIRED';
        message = 'SSH authentication failed; ensure key-based auth and a trusted host key';
      }
      finish({
        ok: false,
        code: failureCode,
        error: output.trim() ? `${message}: ${output.trim().slice(-300)}` : message
      });
    });

    try {
      child.stdin?.on?.('error', () => {
        /* remote side may close stdin early; surfaced via close code */
      });
      child.stdin?.end?.(nginxConfig);
    } catch {
      /* stdin already gone */
    }

    const budget = Number.isFinite(timeoutMs) && Number(timeoutMs) > 0 ? Number(timeoutMs) : 20_000;
    timer = setTimeout(() => {
      if (settled) return;
      try {
        child.kill('SIGTERM');
      } catch {
        /* already exited */
      }
      finish({
        ok: false,
        code: 'SSH_NGINX_TIMEOUT',
        error: `remote Nginx setup timed out after ${Math.round(budget / 1000)}s`
      });
    }, budget);
    timer.unref?.();
  });
}

/**
 * Locate an executable on PATH without invoking a shell.
 * @param {string} binary
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string | null}
 */
function findOnPath(binary, env = process.env) {
  const environment = env || process.env;
  const rawPath = String(environment.PATH || environment.Path || '');
  for (const entry of rawPath.split(path.delimiter)) {
    if (!entry.trim()) continue;
    const found = existingFile(path.join(entry.trim(), binary));
    if (found) return found;
  }
  return null;
}

/**
 * @param {string} candidate
 * @returns {boolean}
 */
function isDirectory(candidate) {
  try {
    return fs.statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Read-only parser for `~/.ssh/config`. Returns Host aliases only; the parser
 * never touches identity files, certificates, or any credential material.
 * Wildcard/negated patterns (`*`, `?`, `!`) are skipped, as are comments.
 * @param {{ configPath?: string }} [options]
 * @returns {{ ok: true, exists: boolean, configPath: string, hosts: string[] } | { ok: false, exists: boolean, configPath: string, hosts: string[], code: string, error: string }}
 */
export function listLocalSshHosts({ configPath } = {}) {
  const defaultPath = path.join(os.homedir(), '.ssh', 'config');
  const resolved =
    typeof configPath === 'string' && configPath.trim() ? path.resolve(configPath.trim()) : defaultPath;

  let stats;
  try {
    stats = fs.statSync(resolved);
  } catch {
    return { ok: true, exists: false, configPath: resolved, hosts: [] };
  }
  if (!stats.isFile()) {
    return { ok: true, exists: false, configPath: resolved, hosts: [] };
  }

  let raw;
  try {
    raw = fs.readFileSync(resolved, 'utf8');
  } catch (error) {
    return {
      ok: false,
      exists: true,
      configPath: resolved,
      hosts: [],
      code: 'SSH_CONFIG_READ_FAILED',
      error: `SSH config could not be read: ${String(/** @type {any} */ (error)?.message || error)}`
    };
  }

  /** @type {string[]} */
  const hosts = [];
  const seen = new Set();
  for (const line of raw.split(/\r?\n/)) {
    // Strip trailing comments first so `Host foo # note` never yields a bogus alias.
    const withoutComment = line.split('#', 1)[0];
    const trimmed = withoutComment.trim();
    if (!trimmed) continue;
    const match = /^host\s+(.+)$/i.exec(trimmed);
    if (!match) continue;
    for (const token of match[1].trim().split(/\s+/)) {
      if (!token) continue;
      // Skip wildcard/negation patterns: they are match rules, not connectable aliases.
      if (/[*?!]/.test(token)) continue;
      const validated = validateSshHost(token);
      if (!validated.ok || !validated.value) continue;
      const key = validated.value.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      hosts.push(validated.value);
    }
  }
  return { ok: true, exists: true, configPath: resolved, hosts };
}

/**
 * Open the local SSH config in the platform's default editor / file manager.
 * Never shells out; the child is detached so it outlives the MCP server.
 * @param {{ configPath?: string, spawnImpl?: (command: string, args: string[], options: any) => any }} [options]
 * @returns {{ ok: true, target: string } | { ok: false, code: string, error: string }}
 */
export function openSshConfigFile({ configPath, spawnImpl } = {}) {
  const spawner = typeof spawnImpl === 'function' ? spawnImpl : spawn;
  const home = os.homedir();
  const sshDir = path.join(home, '.ssh');
  const requested =
    typeof configPath === 'string' && configPath.trim()
      ? path.resolve(configPath.trim())
      : path.join(sshDir, 'config');

  const fileExists = existingFile(requested) !== null;
  const fallbackDir = isDirectory(sshDir) ? sshDir : home;
  const target = fileExists ? requested : fallbackDir;

  /** @type {string} */
  let command;
  /** @type {string[]} */
  let args;
  if (process.platform === 'win32') {
    if (fileExists) {
      command = 'notepad.exe';
      args = [target];
    } else {
      command = 'explorer.exe';
      args = [target];
    }
  } else if (process.platform === 'darwin') {
    command = 'open';
    args = [target];
  } else {
    command = 'xdg-open';
    args = [target];
  }

  try {
    const child = spawner(command, args, {
      shell: false,
      detached: true,
      windowsHide: process.platform === 'win32' && command === 'notepad.exe',
      stdio: 'ignore'
    });
    child?.on?.('error', () => {
      /* detached helper failure must never crash the server */
    });
    child?.unref?.();
  } catch (error) {
    return {
      ok: false,
      code: 'SSH_CONFIG_OPEN_FAILED',
      error: `${command} could not be started: ${String(/** @type {any} */ (error)?.message || error)}`
    };
  }
  return { ok: true, target };
}

/**
 * Open a visible terminal running `ssh <alias>` on the user's machine.
 * The alias is strictly validated (no metacharacters) and every spawn uses
 * `shell: false`, so nothing is ever interpreted by a command shell.
 * @param {{ sshHost?: string, spawnImpl?: (command: string, args: string[], options: any) => any }} [options]
 * @returns {{ ok: true, sshHost: string } | { ok: false, code: string, error: string }}
 */
export function openLocalSshTerminal({ sshHost, spawnImpl } = {}) {
  const spawner = typeof spawnImpl === 'function' ? spawnImpl : spawn;
  const validated = validateSshHost(sshHost);
  if (!validated.ok || !validated.value) {
    return {
      ok: false,
      code: 'INVALID_SSH_HOST',
      error: validated.error || 'sshHost is required (e.g. my-server or user@example.com)'
    };
  }
  const host = validated.value;
  // Defense in depth: the validator already rejects metacharacters, but pin the
  // exact allow-list here so this sink stays safe even if the validator changes.
  if (!/^[a-zA-Z0-9][\w.@:-]{0,127}$/.test(host)) {
    return { ok: false, code: 'INVALID_SSH_HOST', error: 'sshHost contains unsupported characters' };
  }

  /** @type {{ command: string, args: string[] }[]} */
  let candidates;
  if (process.platform === 'win32') {
    candidates = [
      {
        command: 'cmd.exe',
        args: ['/c', 'start', '""', 'powershell.exe', '-NoExit', '-Command', `ssh ${host}`]
      }
    ];
  } else if (process.platform === 'darwin') {
    candidates = [
      {
        command: 'osascript',
        args: [
          '-e',
          `tell application "Terminal" to do script "ssh ${host}"`,
          '-e',
          'tell application "Terminal" to activate'
        ]
      }
    ];
  } else {
    candidates = [
      { command: 'x-terminal-emulator', args: ['-e', 'ssh', host] },
      { command: 'gnome-terminal', args: ['--', 'ssh', host] },
      { command: 'konsole', args: ['-e', 'ssh', host] },
      { command: 'xterm', args: ['-e', 'ssh', host] }
    ];
    const available = candidates.find((entry) => findOnPath(entry.command));
    if (available) candidates = [available, ...candidates.filter((entry) => entry !== available)];
  }

  /** @type {string | null} */
  let lastError = null;
  for (const candidate of candidates) {
    try {
      const child = spawner(candidate.command, candidate.args, {
        shell: false,
        detached: true,
        windowsHide: false,
        stdio: 'ignore'
      });
      child?.on?.('error', () => {
        /* detached terminal failure must never crash the server */
      });
      child?.unref?.();
      return { ok: true, sshHost: host };
    } catch (error) {
      lastError = String(/** @type {any} */ (error)?.message || error);
    }
  }
  return {
    ok: false,
    code: 'SSH_TERMINAL_NOT_FOUND',
    error: `no terminal emulator could be started${lastError ? `: ${lastError}` : ''}`
  };
}

/**
 * Supervises a Cloudflare Tunnel (`cloudflared`) in either:
 * - `'quick'` mode: login-free `*.trycloudflare.com` ephemeral tunnel;
 * - `'named'` mode: user-owned Cloudflare subdomain tunnel driven by `TUNNEL_TOKEN`
 *   passed strictly via child process environment (never on argv or public status);
 * - `'ssh'` mode: `ssh -N -R` reverse tunnel to a user-owned host, optionally fronted
 *   by remote Nginx (see setupRemoteNginx) using a custom HTTPS origin URL.
 */
export class QuickTunnelManager {
  /** @type {(command: string, args: string[], options: any) => any} */
  #spawnImpl;
  /** @type {(env?: NodeJS.ProcessEnv) => string | null} */
  #findExecutable;
  /** @type {NodeJS.ProcessEnv} */
  #env;
  /** @type {number} */
  #timeoutMs;
  /** @type {any} */
  #child = null;
  /** @type {'quick' | 'named' | 'ssh'} */
  #mode = 'quick';
  /** @type {string | null} */
  #originUrl = null;
  /** @type {string | null} */
  #errorCode = null;
  /** @type {string | null} */
  #errorMessage = null;
  /** @type {string | null} */
  #startedAt = null;
  /** @type {string | null} */
  #executable = null;
  /** @type {number} */
  #sshReadyDelayMs = DEFAULT_SSH_READY_DELAY_MS;

  /**
   * @param {{
   *   spawnImpl?: (command: string, args: string[], options: any) => any,
   *   findExecutable?: (env?: NodeJS.ProcessEnv) => string | null,
   *   env?: NodeJS.ProcessEnv,
   *   timeoutMs?: number,
   *   sshReadyDelayMs?: number
   * }} [options]
   */
  constructor(options = {}) {
    this.#spawnImpl = typeof options.spawnImpl === 'function' ? options.spawnImpl : spawn;
    this.#findExecutable =
      typeof options.findExecutable === 'function' ? options.findExecutable : findCloudflared;
    this.#env = options.env || process.env;
    this.#timeoutMs =
      Number.isFinite(options.timeoutMs) && Number(options.timeoutMs) > 0
        ? Number(options.timeoutMs)
        : DEFAULT_TIMEOUT_MS;
    this.#sshReadyDelayMs =
      Number.isFinite(options.sshReadyDelayMs) && Number(options.sshReadyDelayMs) >= 0
        ? Number(options.sshReadyDelayMs)
        : DEFAULT_SSH_READY_DELAY_MS;
  }

  /** @returns {string | null} */
  #resolveExecutable() {
    if (this.#executable) return this.#executable;
    try {
      const found = this.#findExecutable(this.#env);
      if (typeof found === 'string' && found) this.#executable = found;
    } catch {
      /* treat a throwing probe as "not installed" */
    }
    return this.#executable;
  }

  /**
   * Public, secret-free snapshot. Never includes the MCP path or tokens.
   * @returns {{
   *   running: boolean,
   *   available: boolean,
   *   mode: 'quick' | 'named' | 'ssh',
   *   originUrl: string | null,
   *   errorCode: string | null,
   *   errorMessage: string | null,
   *   startedAt: string | null
   * }}
   */
  status() {
    return {
      running: Boolean(this.#child),
      available: this.#mode === 'ssh' ? true : Boolean(this.#resolveExecutable()),
      mode: this.#mode,
      originUrl: this.#originUrl,
      errorCode: this.#errorCode,
      errorMessage: this.#errorMessage,
      startedAt: this.#startedAt
    };
  }

  /**
   * Start a Quick / Named Cloudflare Tunnel or an SSH reverse tunnel pointed at
   * the local Inbound listener.
   * @param {{
   *   port: number,
   *   protocol?: string,
   *   mode?: 'quick' | 'named' | 'ssh',
   *   hostname?: string,
   *   token?: string,
   *   sshHost?: string,
   *   sshRemotePort?: number,
   *   customOriginUrl?: string
   * }} params
   * @returns {Promise<{ ok: true, mode: 'quick' | 'named' | 'ssh', originUrl: string }>}
   */
  async start({
    port,
    protocol,
    mode,
    hostname,
    token,
    sshHost,
    sshRemoteBind,
    sshRemotePort,
    customOriginUrl
  } = /** @type {any} */ ({})) {
    const selectedMode = mode === 'named' || mode === 'ssh' ? mode : 'quick';
    const numericPort = Number(port);
    if (!Number.isInteger(numericPort) || numericPort < 1 || numericPort > 65535) {
      throw tunnelError('INVALID_PORT', 'port must be an integer between 1 and 65535');
    }
    if (this.#child && this.#originUrl) {
      return { ok: true, mode: this.#mode, originUrl: this.#originUrl };
    }
    if (this.#child) {
      throw tunnelError('QUICK_TUNNEL_STARTING', 'A tunnel start is already in progress');
    }

    if (selectedMode === 'ssh') {
      return await this.#startSshTunnel({ port: numericPort, sshHost, sshRemoteBind, sshRemotePort, customOriginUrl });
    }

    const executable = this.#resolveExecutable();
    if (!executable) {
      throw tunnelError(
        'CLOUDFLARED_NOT_FOUND',
        'cloudflared was not found; install it or set DUPLEX_CLOUDFLARED_PATH'
      );
    }

    const rawProtocol = typeof protocol === 'string' ? protocol.trim().toLowerCase() : 'http2';
    const selectedProtocol = VALID_PROTOCOLS.has(rawProtocol) ? rawProtocol : 'http2';

    /** @type {string[]} */
    let args;
    /** @type {Record<string, any>} */
    const spawnOpts = {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    };
    let fixedOriginUrl = '';

    if (selectedMode === 'named') {
      let cleanHost = '';
      try {
        cleanHost = validateNamedTunnelHostname(hostname);
      } catch (err) {
        throw tunnelError('INVALID_HOSTNAME', String(/** @type {any} */ (err)?.message || err));
      }
      if (!cleanHost) {
        throw tunnelError('INVALID_HOSTNAME', 'Named tunnel hostname (e.g. mcp.example.com) is required');
      }
      const cleanToken = typeof token === 'string' ? token.trim() : '';
      if (!cleanToken || /[\r\n\u0000]/.test(cleanToken)) {
        throw tunnelError('NAMED_TUNNEL_TOKEN_REQUIRED', 'A valid Cloudflare Tunnel Token is required for named mode');
      }
      fixedOriginUrl = `https://${cleanHost}`;
      args = ['tunnel', '--no-autoupdate'];
      if (selectedProtocol !== 'auto') {
        args.push('--protocol', selectedProtocol);
      }
      args.push('run');
      // Pass the token strictly via environment variable so it never appears in process argv.
      spawnOpts.env = { ...this.#env, TUNNEL_TOKEN: cleanToken };
    } else {
      const devNull = process.platform === 'win32' ? 'NUL' : '/dev/null';
      args = [
        'tunnel',
        '--no-autoupdate',
        '--config',
        devNull,
        '--url',
        `http://127.0.0.1:${numericPort}`
      ];
      if (selectedProtocol !== 'auto') {
        args.push('--protocol', selectedProtocol);
      }
    }

    this.#mode = selectedMode;
    this.#errorCode = null;
    this.#errorMessage = null;
    this.#originUrl = null;
    this.#startedAt = null;

    let child;
    try {
      child = this.#spawnImpl(executable, args, spawnOpts);
    } catch (error) {
      throw tunnelError(
        'QUICK_TUNNEL_SPAWN_FAILED',
        `cloudflared could not be started: ${String(/** @type {any} */ (error)?.message || error)}`
      );
    }
    this.#child = child;

    return await new Promise((resolve, reject) => {
      let settled = false;
      let buffer = '';
      let discoveredUrl = fixedOriginUrl;
      let lastEdgeError = '';
      /** @type {NodeJS.Timeout | null} */
      let timer = null;

      const detach = () => {
        if (timer) clearTimeout(timer);
        try {
          child.stdout?.off?.('data', onData);
          child.stderr?.off?.('data', onData);
          child.off?.('error', onError);
          child.off?.('exit', onExit);
        } catch {
          /* stream already gone */
        }
      };

      const release = () => {
        if (this.#child === child) {
          this.#child = null;
          this.#originUrl = null;
          this.#startedAt = null;
        }
      };

      const fail = (code, message) => {
        if (settled) return;
        settled = true;
        detach();
        release();
        this.#errorCode = code;
        this.#errorMessage = message;
        try {
          child.kill('SIGTERM');
        } catch {
          /* already exited */
        }
        reject(tunnelError(code, message));
      };

      const succeed = (originUrl) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        // Stop scanning output, keep the exit listener, and resume() stdout/stderr
        // so OS pipe buffers keep draining and never deadlock cloudflared.
        try {
          child.stdout?.off?.('data', onData);
          child.stderr?.off?.('data', onData);
          child.stdout?.resume?.();
          child.stderr?.resume?.();
          child.off?.('error', onError);
        } catch {
          /* stream already gone */
        }
        this.#originUrl = originUrl;
        this.#startedAt = new Date().toISOString();
        resolve({ ok: true, mode: selectedMode, originUrl });
      };

      /** @param {Buffer | string} chunk */
      const onData = (chunk) => {
        if (settled) return;
        const text = String(chunk);
        buffer = `${buffer}${text}`.slice(-MAX_OUTPUT_BUFFER);
        if (selectedMode === 'named' && AUTH_ERROR_PATTERN.test(buffer)) {
          fail(
            'NAMED_TUNNEL_AUTH_FAILED',
            'Cloudflare rejected the Tunnel Token; check your Zero Trust tunnel token.'
          );
          return;
        }
        if (selectedMode === 'quick' && RATE_LIMIT_PATTERN.test(buffer)) {
          fail(
            'QUICK_TUNNEL_RATE_LIMITED',
            'Cloudflare rate limited Quick Tunnel creation (HTTP 429); retry later or use a Named Tunnel'
          );
          return;
        }
        const edgeErr = text.match(EDGE_ERROR_PATTERN);
        if (edgeErr) {
          lastEdgeError = edgeErr[0].trim();
        }
        if (selectedMode === 'quick' && !discoveredUrl) {
          const match = buffer.match(QUICK_TUNNEL_URL);
          if (match) discoveredUrl = match[0];
        }
        if (discoveredUrl && REGISTERED_PATTERN.test(buffer)) {
          succeed(discoveredUrl);
        }
      };

      /** @param {any} error */
      const onError = (error) => {
        fail(
          'QUICK_TUNNEL_SPAWN_FAILED',
          `cloudflared failed: ${String(error?.message || error)}`
        );
      };

      const onExit = () => {
        if (settled) {
          if (this.#child === child) {
            this.#child = null;
            this.#originUrl = null;
            this.#startedAt = null;
            this.#errorCode = 'QUICK_TUNNEL_EXITED';
            this.#errorMessage = 'cloudflared exited; the tunnel is no longer available';
          }
          return;
        }
        fail(
          'QUICK_TUNNEL_EXITED',
          `cloudflared exited before registering the tunnel${
            buffer.trim() ? `: ${buffer.trim().slice(-300)}` : ''
          }`
        );
      };

      child.stdout?.on?.('data', onData);
      child.stderr?.on?.('data', onData);
      child.on?.('error', onError);
      child.on?.('exit', onExit);

      timer = setTimeout(() => {
        if (discoveredUrl) {
          fail(
            'QUICK_TUNNEL_EDGE_UNREACHABLE',
            `Tunnel ${discoveredUrl} could not register with Cloudflare edge (${selectedProtocol})${
              lastEdgeError ? `: ${lastEdgeError}` : ''
            }`
          );
          return;
        }
        fail(
          'QUICK_TUNNEL_TIMEOUT',
          `Timed out after ${Math.round(this.#timeoutMs / 1000)}s waiting for a trycloudflare.com URL`
        );
      }, this.#timeoutMs);
      timer.unref?.();
    });
  }

  /**
   * Start `ssh -N -R` reverse tunnel. Resolves once the child survives the ready
   * window without exiting; pipes are drained to avoid blocking the remote ssh.
   * @param {{ port: number, sshHost?: string, sshRemoteBind?: string, sshRemotePort?: number, customOriginUrl?: string }} params
   * @returns {Promise<{ ok: true, mode: 'ssh', originUrl: string }>}
   */
  async #startSshTunnel({ port, sshHost, sshRemoteBind, sshRemotePort, customOriginUrl }) {
    const hostResult = validateSshHost(sshHost);
    if (!hostResult.ok) {
      throw tunnelError('INVALID_SSH_HOST', hostResult.error || 'sshHost is invalid');
    }
    if (!hostResult.value) {
      throw tunnelError('INVALID_SSH_HOST', 'sshHost is required for SSH tunnel mode (e.g. my-vps)');
    }
    const originResult = validateCustomOriginUrl(customOriginUrl);
    if (!originResult.ok) {
      throw tunnelError('INVALID_CUSTOM_ORIGIN_URL', originResult.error || 'customOriginUrl is invalid');
    }
    if (!originResult.value) {
      throw tunnelError('INVALID_CUSTOM_ORIGIN_URL', 'customOriginUrl is required for SSH tunnel mode (e.g. https://mcp.example.com)');
    }
    const bindResult = validateSshRemoteBind(sshRemoteBind);
    if (!bindResult.ok) {
      throw tunnelError('INVALID_SSH_REMOTE_BIND', bindResult.error || 'sshRemoteBind is invalid');
    }
    const remoteBind = bindResult.value;
    const remotePort = normalizeSshRemotePort(sshRemotePort, 18080);

    this.#mode = 'ssh';
    this.#errorCode = null;
    this.#errorMessage = null;
    this.#originUrl = null;
    this.#startedAt = null;

    let child;
    try {
      child = this.#spawnImpl(
        'ssh',
        [
          '-N',
          '-o', 'BatchMode=yes',
          '-o', 'ExitOnForwardFailure=yes',
          '-o', 'ServerAliveInterval=30',
          '-o', 'ServerAliveCountMax=3',
          '-R', `${remoteBind}:${remotePort}:127.0.0.1:${port}`,
          hostResult.value
        ],
        { windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] }
      );
    } catch (error) {
      throw tunnelError(
        'SSH_TUNNEL_SPAWN_FAILED',
        `ssh could not be started: ${String(/** @type {any} */ (error)?.message || error)}`
      );
    }
    this.#child = child;

    return await new Promise((resolve, reject) => {
      let settled = false;
      let buffer = '';
      /** @type {NodeJS.Timeout | null} */
      let timer = null;

      const clearTimer = () => {
        if (timer) clearTimeout(timer);
        timer = null;
      };

      const release = () => {
        if (this.#child === child) {
          this.#child = null;
          this.#originUrl = null;
          this.#startedAt = null;
        }
      };

      const fail = (code, message) => {
        if (settled) return;
        settled = true;
        clearTimer();
        try {
          child.stdout?.off?.('data', onData);
          child.stderr?.off?.('data', onData);
          child.off?.('error', onError);
          child.off?.('exit', onExit);
        } catch {
          /* stream already gone */
        }
        release();
        this.#errorCode = code;
        this.#errorMessage = message;
        try {
          child.kill('SIGTERM');
        } catch {
          /* already exited */
        }
        reject(tunnelError(code, message));
      };

      const succeed = () => {
        if (settled) return;
        settled = true;
        clearTimer();
        // Stop scanning, keep the exit listener, and resume() both pipes so the
        // OS buffers keep draining and ssh never blocks on a full stderr pipe.
        try {
          child.stdout?.off?.('data', onData);
          child.stderr?.off?.('data', onData);
          child.stdout?.resume?.();
          child.stderr?.resume?.();
          child.off?.('error', onError);
        } catch {
          /* stream already gone */
        }
        this.#originUrl = originResult.value;
        this.#startedAt = new Date().toISOString();
        resolve({ ok: true, mode: 'ssh', originUrl: originResult.value });
      };

      /** @param {Buffer | string} chunk */
      const onData = (chunk) => {
        if (settled) return;
        buffer = `${buffer}${String(chunk)}`.slice(-MAX_OUTPUT_BUFFER);
      };

      /** @param {any} error */
      const onError = (error) => {
        fail('SSH_TUNNEL_SPAWN_FAILED', `ssh failed: ${String(error?.message || error)}`);
      };

      const onExit = () => {
        if (settled) {
          if (this.#child === child) {
            this.#child = null;
            this.#originUrl = null;
            this.#startedAt = null;
            this.#errorCode = 'SSH_TUNNEL_EXITED';
            this.#errorMessage = 'ssh exited; the reverse tunnel is no longer available';
          }
          return;
        }
        const output = buffer.trim();
        if (SSH_AUTH_ERROR_PATTERN.test(output)) {
          fail(
            'SSH_AUTH_REQUIRED',
            `SSH authentication failed; ensure key-based auth and a trusted host key${output ? `: ${output.slice(-300)}` : ''}`
          );
          return;
        }
        if (SSH_FORWARD_ERROR_PATTERN.test(output)) {
          fail(
            'SSH_PORT_FORWARD_FAILED',
            `SSH remote port forwarding failed; remote port ${remotePort} may already be in use${output ? `: ${output.slice(-300)}` : ''}`
          );
          return;
        }
        fail(
          'SSH_TUNNEL_FAILED',
          `ssh exited before the reverse tunnel became ready${output ? `: ${output.slice(-300)}` : ''}`
        );
      };

      child.stdout?.on?.('data', onData);
      child.stderr?.on?.('data', onData);
      child.on?.('error', onError);
      child.on?.('exit', onExit);

      // Keep this timer ref'd: it is the only handle guaranteeing the ready probe
      // settles even when the child object itself holds no libuv handle.
      timer = setTimeout(succeed, this.#sshReadyDelayMs);
    });
  }

  /** Terminate the supervised child (best effort) and clear all state. */
  async stop() {
    const child = this.#child;
    this.#child = null;
    this.#originUrl = null;
    this.#startedAt = null;
    this.#errorCode = null;
    this.#errorMessage = null;
    if (!child) return { ok: true, running: false };

    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve(undefined);
      };
      try {
        child.once?.('exit', finish);
        child.once?.('close', finish);
        if (child.exitCode !== null && child.exitCode !== undefined) {
          finish();
          return;
        }
        child.kill('SIGTERM');
      } catch {
        finish();
        return;
      }
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* already gone */
        }
        finish();
      }, STOP_GRACE_MS);
      timer.unref?.();
    });
    return { ok: true, running: false };
  }
}

export default QuickTunnelManager;
