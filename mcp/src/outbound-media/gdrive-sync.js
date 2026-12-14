// SPDX-License-Identifier: GPL-3.0-or-later
// Upstream ISC attribution: Copyright (c) 2026 GTAI-1 (original flow-mcp); Copyright (c) 2026 Muntasir Malek (google_flow_on_antigravity). See LICENSES/ISC-flow-mcp.txt and NOTICE.
// Modified 2026-12-10 for agy-gemini-duplex: argv-only gdrive detection/upload with Windows .cmd shim resolution and graceful unconfigured-CLI handling.
// Modified 2026-12-14 for agy-gemini-duplex: never fabricate a drive_path when the remote id cannot be parsed, and DLP-sanitize all returned stderr/error text.
// @ts-check

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { sanitizeOutboundText } from '../core/dlp-guard.js';

const DEFAULT_TIMEOUT_MS = 120000;
const UNSAFE_ARG_RE = /[&|<>^%\r\n\u0000"]/;

/**
 * Scrub local user paths, OAuth material, and tokens from text that leaves this module.
 * `review` mode redacts in place instead of throwing so the caller still gets a warning.
 * @param {unknown} value
 * @returns {string}
 */
function sanitizeOutbound(value) {
  const text = String(value ?? '');
  if (!text) return '';
  try {
    return sanitizeOutboundText(text, { mode: 'review' }).sanitizedText;
  } catch {
    return text;
  }
}

/**
 * @typedef {{ stdout: string, stderr: string }} ExecResult
 * @typedef {(file: string, args: string[], options: Record<string, any>) => Promise<ExecResult>} PromiseExecFile
 * @typedef {{ file: string, prefixArgs: string[], cmdShim?: string }} ResolvedBinary
 */

/**
 * @param {string} file
 * @param {string[]} args
 * @param {Record<string, any>} options
 * @returns {Promise<ExecResult>}
 */
function defaultExecFile(file, args, options) {
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (error, stdout, stderr) => {
      if (error) {
        const enriched = /** @type {any} */ (error);
        enriched.stdout = typeof stdout === 'string' ? stdout : '';
        enriched.stderr = typeof stderr === 'string' ? stderr : '';
        reject(enriched);
        return;
      }
      resolve({
        stdout: typeof stdout === 'string' ? stdout : String(stdout || ''),
        stderr: typeof stderr === 'string' ? stderr : String(stderr || '')
      });
    });
  });
}

/**
 * @param {((file: string, args: string[], options: Record<string, any>) => any) | undefined} impl
 * @param {string} file
 * @param {string[]} args
 * @param {Record<string, any>} options
 * @returns {Promise<ExecResult>}
 */
async function runExecFile(impl, file, args, options) {
  if (!impl) return defaultExecFile(file, args, options);
  if (impl.length >= 4) {
    return new Promise((resolve, reject) => {
      impl(file, args, options, (/** @type {any} */ error, /** @type {any} */ stdout, /** @type {any} */ stderr) => {
        if (error) {
          const enriched = /** @type {any} */ (error);
          enriched.stdout = typeof stdout === 'string' ? stdout : '';
          enriched.stderr = typeof stderr === 'string' ? stderr : '';
          reject(enriched);
          return;
        }
        resolve({
          stdout: typeof stdout === 'string' ? stdout : String(stdout || ''),
          stderr: typeof stderr === 'string' ? stderr : String(stderr || '')
        });
      });
    });
  }
  const out = await impl(file, args, options);
  if (out && typeof out === 'object') {
    return {
      stdout: typeof out.stdout === 'string' ? out.stdout : String(out.stdout || ''),
      stderr: typeof out.stderr === 'string' ? out.stderr : String(out.stderr || '')
    };
  }
  return { stdout: '', stderr: '' };
}

/**
 * @param {unknown} err
 * @returns {boolean}
 */
function isMissingBinary(err) {
  const anyErr = /** @type {any} */ (err);
  return Boolean(anyErr) && (anyErr.code === 'ENOENT' || /ENOENT|not found|no such file/i.test(String(anyErr.message || '')));
}

/**
 * @param {unknown} err
 * @returns {string}
 */
function errorMessage(err) {
  const anyErr = /** @type {any} */ (err);
  if (!anyErr) return 'Unknown gdrive error.';
  const stderr = String(anyErr.stderr || '').trim();
  if (stderr) return sanitizeOutbound(stderr.split(/\r?\n/).filter(Boolean).slice(-2).join(' | '));
  return sanitizeOutbound(String(anyErr.message || anyErr));
}

/**
 * Detect an unconfigured/unauthorized CLI so callers can degrade gracefully.
 * @param {string} text
 * @returns {boolean}
 */
function isUnconfigured(text) {
  return /not configured|no credentials|not authenticated|unauthori[sz]ed|invalid_grant|token.*(?:expired|missing)|config.*(?:not found|missing)|cannot find.*token/i.test(
    text
  );
}

/**
 * @param {string} value
 * @returns {boolean}
 */
function isSafeArg(value) {
  return typeof value === 'string' && value.length > 0 && !UNSAFE_ARG_RE.test(value);
}

/**
 * @param {string} value
 * @returns {boolean}
 */
function isBareCommand(value) {
  return !value.includes('/') && !value.includes('\\') && path.extname(value) === '';
}

/**
 * @param {string} name
 * @returns {string[]}
 */
function pathDirs(name) {
  const pathValue = name === 'Path' || name === 'PATH' ? process.env.PATH || process.env.Path || '' : process.env[name] || '';
  return pathValue.split(path.delimiter).filter(Boolean);
}

/**
 * Find gdrive(.exe|.cmd) on PATH without spawning a shell.
 * @param {string} bare
 * @returns {string | null}
 */
function findOnPath(bare) {
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of pathDirs('PATH')) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${bare}${ext}`);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // Keep looking.
      }
    }
  }
  return null;
}

/**
 * Parse an npm-style Windows .cmd shim to its underlying node.exe + script.
 * This avoids ever routing user input through cmd.exe.
 * @param {string} cmdPath
 * @returns {ResolvedBinary | null}
 */
function parseCmdShim(cmdPath) {
  let content;
  try {
    content = fs.readFileSync(cmdPath, 'utf8');
  } catch {
    return null;
  }
  const shimDir = path.dirname(cmdPath);
  const expand = (/** @type {string} */ raw) => raw.replace(/%~dp0/gi, shimDir).replace(/%dp0%/gi, shimDir);
  const patterns = [
    /"([^"\r\n]*node(?:\.exe)?)"\s+"([^"\r\n]+\.(?:js|cjs|mjs))"/i,
    /"([^"\r\n]*node(?:\.exe)?)"\s+([^\s"\r\n]+\.(?:js|cjs|mjs))/i
  ];
  for (const pattern of patterns) {
    const match = content.match(pattern);
    if (!match) continue;
    const nodeExe = path.resolve(expand(match[1]));
    const script = path.resolve(expand(match[2]));
    if (fs.existsSync(nodeExe) && fs.existsSync(script)) {
      return { file: nodeExe, prefixArgs: [script] };
    }
  }
  return null;
}

/**
 * Resolve a launcher .cmd/.bat that only forwards to an absolute .exe
 * (e.g. the Antigravity gdrive plugin shim). Never routes through cmd.exe.
 * @param {string} cmdPath
 * @param {number} [depth]
 * @returns {ResolvedBinary | null}
 */
function parseExeLauncher(cmdPath, depth = 0) {
  if (depth > 2) return null;
  let content;
  try {
    content = fs.readFileSync(cmdPath, 'utf8');
  } catch {
    return null;
  }
  const shimDir = path.dirname(cmdPath);
  /** @type {Record<string, string>} */
  const vars = {};
  const lines = content.split(/\r?\n/);
  for (const line of lines) {
    const setMatch = line.trim().match(/^set\s+"([A-Za-z_][A-Za-z0-9_]*)=(.*)"$/i);
    if (setMatch) vars[setMatch[1].toUpperCase()] = setMatch[2];
    const forMatch = line.trim().match(/^for\s+%%[A-Za-z]\s+in\s+\("([^"]+)"\)\s+do\s+set\s+"([A-Za-z_][A-Za-z0-9_]*)=%%~nx[A-Za-z]"$/i);
    if (forMatch) {
      const target = path.resolve(shimDir, forMatch[1]);
      vars[forMatch[2].toUpperCase()] = path.basename(target);
    }
  }
  /** @param {string} raw */
  const expandOnce = (raw) =>
    raw
      .replace(/%~dp0/gi, `${shimDir}\\`)
      .replace(/%dp0%/gi, `${shimDir}\\`)
      .replace(/%~f0/gi, cmdPath)
      .replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (/** @type {string} */ _m, /** @type {string} */ name) => {
        const key = name.toUpperCase();
        return vars[key] !== undefined ? vars[key] : process.env[name] || '';
      });
  const expand = (/** @type {string} */ raw) => {
    let out = raw;
    for (let pass = 0; pass < 6 && /%[A-Za-z_][A-Za-z0-9_]*%/.test(out); pass += 1) {
      const next = expandOnce(out);
      if (next === out) break;
      out = next;
    }
    return out;
  };

  /** @type {string | null} */
  let forwardedCall = null;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || /^(?:@?echo|rem|set|if|for|goto|exit|del|move|mkdir|curl)\b/i.test(trimmed)) continue;
    const callMatch = trimmed.match(/^call\s+"([^"]+\.(?:cmd|bat))"\s*(?:%\*)?\s*$/i);
    if (callMatch) {
      forwardedCall = path.resolve(expand(callMatch[1]));
      continue;
    }
    const match = trimmed.match(/^"([^"]+)"\s*(.*)$/) || trimmed.match(/^([A-Za-z]:\\[^\s"]+)\s*(.*)$/);
    if (!match) continue;
    const exe = path.resolve(expand(match[1]));
    if (!/\.exe$/i.test(exe) || !fs.existsSync(exe)) continue;
    const tail = match[2] ? match[2].replace(/%\*|%\*/g, '').trim() : '';
    if (tail) continue; // Launcher passes flags we cannot safely model.
    return { file: exe, prefixArgs: [], cmdShim: cmdPath };
  }
  if (forwardedCall && fs.existsSync(forwardedCall)) return parseExeLauncher(forwardedCall, depth + 1);
  return null;
}

/**
 * Resolve gdrive to an argv-only invocation.
 * @param {string} gdrivePath
 * @returns {ResolvedBinary}
 */
function resolveGdrive(gdrivePath, skipPathLookup = false) {
  const raw = typeof gdrivePath === 'string' && gdrivePath.trim() ? gdrivePath.trim() : 'gdrive';
  if (/[\r\n\u0000]/.test(raw)) throw new TypeError('gdrivePath must not contain control characters.');

  let candidate = raw;
  if (!skipPathLookup && isBareCommand(raw)) {
    const found = findOnPath(raw);
    if (found) candidate = found;
  }

  if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(candidate)) {
    const parsed = parseCmdShim(candidate) || parseExeLauncher(candidate);
    if (parsed) return parsed;
    throw new Error(
      'GDRIVE_CMD_SHIM_UNSAFE: could not safely resolve gdrive.cmd; install gdrive.exe or set gdrivePath to the executable.'
    );
  }

  return { file: candidate, prefixArgs: [] };
}

/**
 * Check that the gdrive CLI exists and can print a version.
 * @param {{ gdrivePath?: string, execFileImpl?: PromiseExecFile | Function }} [options]
 * @returns {Promise<{ available: boolean, error?: string }>}
 */
export async function checkGdriveAvailable({ gdrivePath = 'gdrive', execFileImpl } = {}) {
  /** @type {ResolvedBinary} */
  let binary;
  try {
    binary = resolveGdrive(gdrivePath, Boolean(execFileImpl));
  } catch (err) {
    return { available: false, error: String(/** @type {any} */ (err).message || err) };
  }
  try {
    await runExecFile(execFileImpl, binary.file, [...binary.prefixArgs, 'version'], {
      shell: false,
      windowsHide: true,
      timeout: 10000,
      maxBuffer: 1024 * 1024
    });
    return { available: true };
  } catch (err) {
    if (isMissingBinary(err)) {
      return { available: false, error: 'gdrive CLI not found. Install gdrive or configure DUPLEX_DRIVE_FOLDER later.' };
    }
    try {
      await runExecFile(execFileImpl, binary.file, [...binary.prefixArgs, '--version'], {
        shell: false,
        windowsHide: true,
        timeout: 10000,
        maxBuffer: 1024 * 1024
      });
      return { available: true };
    } catch (err2) {
      return { available: false, error: errorMessage(err2) };
    }
  }
}

/**
 * Upload a local file to Google Drive through the gdrive CLI (argv only).
 * Returns a graceful unsynced result when the CLI is missing or unconfigured.
 * @param {{
 *   localPath: string,
 *   driveFolder?: string,
 *   gdrivePath?: string,
 *   execFileImpl?: PromiseExecFile | Function
 * }} options
 * @returns {Promise<
 *   { local_path: string, drive_path: string, synced: true, stderr?: string } |
 *   { local_path: string, drive_path: null, synced: false, warning: string, code?: string }
 * >}
 */
export async function syncFileToDrive({
  localPath,
  driveFolder = '',
  gdrivePath = 'gdrive',
  execFileImpl
} = /** @type {any} */ ({})) {
  if (typeof localPath !== 'string' || !localPath.trim()) {
    throw new TypeError('syncFileToDrive() requires a non-empty localPath string.');
  }
  if (/[\r\n\u0000]/.test(localPath)) {
    throw new TypeError('localPath must not contain control characters.');
  }
  const resolvedLocal = path.resolve(localPath);
  const folder = typeof driveFolder === 'string' ? driveFolder.trim() : '';
  if (folder && (!isSafeArg(folder) || folder.startsWith('-'))) {
    throw new TypeError('driveFolder contains unsafe characters or starts with "-".');
  }

  const unsynced = (/** @type {string} */ warning, /** @type {string} */ code) => {
    /** @type {any} */
    const payload = {
      local_path: resolvedLocal,
      drive_path: null,
      synced: false,
      warning: sanitizeOutbound(warning)
    };
    if (code) payload.code = code;
    return payload;
  };

  if (!execFileImpl) {
    let stat = null;
    try {
      stat = fs.statSync(resolvedLocal);
    } catch {
      stat = null;
    }
    if (!stat || !stat.isFile()) {
      return unsynced(`Local file not found: ${resolvedLocal}`);
    }
  }

  /** @type {ResolvedBinary} */
  let binary;
  try {
    binary = resolveGdrive(gdrivePath, Boolean(execFileImpl));
  } catch (err) {
    return unsynced(String(/** @type {any} */ (err).message || err));
  }

  const args = [...binary.prefixArgs, 'upload'];
  if (folder) args.push('--parent', folder);
  args.push(resolvedLocal);

  /** @type {ExecResult} */
  let result;
  try {
    result = await runExecFile(execFileImpl, binary.file, args, {
      shell: false,
      windowsHide: true,
      timeout: DEFAULT_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024
    });
  } catch (err) {
    if (isMissingBinary(err)) {
      return unsynced('gdrive CLI not found. Install gdrive or use a manual Drive upload.');
    }
    const message = errorMessage(err);
    if (isUnconfigured(message)) {
      return unsynced(`gdrive is not configured: ${message}`);
    }
    return unsynced(`gdrive upload failed: ${message}`);
  }

  const output = `${result.stdout || ''}\n${result.stderr || ''}`.trim();
  const tail = (/** @type {string} */ text) => text.split(/\r?\n/).filter(Boolean).slice(-2).join(' | ');
  if (isUnconfigured(output)) {
    return unsynced(`gdrive is not configured: ${tail(output)}`);
  }
  if (/\bfailed\b|\berror\b/i.test(output)) {
    return unsynced(`gdrive upload failed: ${tail(output)}`);
  }

  const idMatch = output.match(/Uploaded\s+\S+\s+at\s+(\S+)/i) || output.match(/"id"\s*:\s*"([^"]+)"/);
  const remoteId = idMatch && typeof idMatch[1] === 'string' ? idMatch[1].trim() : '';
  if (!remoteId) {
    // Never invent `folder/filename` as a drive_path: callers would present a link that does
    // not exist. Report a precise degraded state and let the user verify the upload.
    return unsynced(
      `gdrive reported success but no remote file id could be parsed, so the Drive location is unverified. Check Drive manually before sharing. CLI output: ${tail(output) || '(empty)'}`,
      'GDRIVE_REMOTE_ID_UNPARSED'
    );
  }

  /** @type {any} */
  const syncedPayload = { local_path: resolvedLocal, drive_path: remoteId, synced: true };
  const sanitizedStderr = sanitizeOutbound(result.stderr || '').trim();
  if (sanitizedStderr) syncedPayload.stderr = tail(sanitizedStderr);
  return syncedPayload;
}

export default { checkGdriveAvailable, syncFileToDrive };
