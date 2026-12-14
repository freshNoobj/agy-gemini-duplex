// SPDX-License-Identifier: GPL-3.0-or-later
// Upstream ISC attribution: Copyright (c) 2026 GTAI-1 (original flow-mcp); Copyright (c) 2026 Muntasir Malek (google_flow_on_antigravity). See LICENSES/ISC-flow-mcp.txt and NOTICE.
// Modified 2026-12-10 for agy-gemini-duplex: safe ffmpeg detection, single-pass palette GIF conversion, and last-frame extraction with clamped filter parameters and argv-only subprocess calls.
// Modified 2026-12-14 for agy-gemini-duplex: atomic (temp + rename) GIF/contact-sheet writes and an argv-only 4x2 video contact sheet extractor.
// @ts-check

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_TIMEOUT_MS = 120000;

/**
 * @typedef {{ stdout: string, stderr: string }} ExecResult
 * @typedef {(file: string, args: string[], options: Record<string, any>) => Promise<ExecResult>} PromiseExecFile
 */

/**
 * Default argv-only execFile wrapper. Never uses a shell.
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
 * Invoke either the default wrapper or an injected mock (promise or callback style).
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
  if (!anyErr) return 'Unknown ffmpeg error.';
  const stderr = String(anyErr.stderr || '').trim();
  if (stderr) return stderr.split(/\r?\n/).slice(-3).join(' | ');
  return String(anyErr.message || anyErr);
}

/**
 * @param {string | undefined} ffmpegPath
 * @returns {string}
 */
function normalizeFfmpegPath(ffmpegPath) {
  const resolved = typeof ffmpegPath === 'string' && ffmpegPath.trim() ? ffmpegPath.trim() : 'ffmpeg';
  if (/[\r\n\u0000]/.test(resolved)) throw new TypeError('ffmpegPath must not contain control characters.');
  return resolved;
}

/**
 * Build a sibling temp path (same directory, same extension) so the final
 * `fs.renameSync` is an atomic same-volume move rather than a cross-device copy.
 * ffmpeg picks its muxer from the extension, so the temp file must keep it.
 * @param {string} resolvedOutput
 * @returns {string}
 */
function tempOutputPath(resolvedOutput) {
  const ext = path.extname(resolvedOutput);
  return `${resolvedOutput}.tmp.${process.pid}.${Date.now()}${ext}`;
}

/**
 * @param {string} target
 * @returns {fs.Stats | null}
 */
function statQuietly(target) {
  try {
    return fs.statSync(target);
  } catch {
    return null;
  }
}

/**
 * Best-effort removal that never throws (a missing temp file is fine).
 * @param {string} target
 */
function removeQuietly(target) {
  try {
    fs.rmSync(target, { force: true });
  } catch {
    // Nothing to clean up.
  }
}

/**
 * Atomically promote a fully written temp file onto the real output path.
 * A zero-byte temp file is treated as "ffmpeg produced nothing" and is removed.
 * @param {string} tempPath
 * @param {string} resolvedOutput
 * @param {{ requireFile: boolean, missingCode: string, missingMessage: string }} policy
 * @returns {{ ok: true } | { ok: false, code: string, message: string }}
 */
function promoteTempFile(tempPath, resolvedOutput, policy) {
  const stat = statQuietly(tempPath);
  if (!stat || !stat.isFile() || stat.size === 0) {
    removeQuietly(tempPath);
    return policy.requireFile ? { ok: false, code: policy.missingCode, message: policy.missingMessage } : { ok: true };
  }
  try {
    fs.renameSync(tempPath, resolvedOutput);
    return { ok: true };
  } catch (err) {
    removeQuietly(tempPath);
    const message = String(/** @type {any} */ (err)?.message || err);
    return { ok: false, code: 'FFMPEG_OUTPUT_RENAME_FAILED', message: `Could not move the ffmpeg output into place: ${message}` };
  }
}

/**
 * Detect a local ffmpeg binary by asking for its version.
 * @param {{ ffmpegPath?: string, execFileImpl?: PromiseExecFile | Function }} [options]
 * @returns {Promise<{ available: boolean, version?: string, error?: string }>}
 */
export async function checkFfmpegAvailable({ ffmpegPath = 'ffmpeg', execFileImpl } = {}) {
  let binary;
  try {
    binary = normalizeFfmpegPath(ffmpegPath);
  } catch (err) {
    return { available: false, error: String(/** @type {any} */ (err).message || err) };
  }
  try {
    const { stdout } = await runExecFile(execFileImpl, binary, ['-version'], {
      shell: false,
      windowsHide: true,
      timeout: 10000,
      maxBuffer: 1024 * 1024
    });
    const firstLine = String(stdout || '').split(/\r?\n/).find((line) => line.trim()) || '';
    if (!/ffmpeg version/i.test(firstLine)) {
      return { available: false, error: firstLine ? `Unexpected ffmpeg version output: ${firstLine}` : 'ffmpeg did not report a version.' };
    }
    return { available: true, version: firstLine.trim() };
  } catch (err) {
    if (isMissingBinary(err)) {
      return { available: false, error: 'Local ffmpeg binary not found. Install ffmpeg or use kind="video".' };
    }
    return { available: false, error: errorMessage(err) };
  }
}

/**
 * @param {unknown} value
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function clampInt(value, fallback, min, max) {
  const numeric = typeof value === 'number' ? value : Number(value);
  const safe = Number.isFinite(numeric) ? Math.round(numeric) : fallback;
  return Math.min(max, Math.max(min, safe));
}

/**
 * Convert a video file to an animated GIF using a single-pass palette filter.
 * Numeric filter parameters are clamped before interpolation so no filter-string
 * injection is possible; ffmpeg is always invoked with an argv array and shell:false.
 * @param {{
 *   inputPath: string,
 *   outputPath: string,
 *   fps?: number,
 *   width?: number,
 *   maxDurationSec?: number,
 *   ffmpegPath?: string,
 *   execFileImpl?: PromiseExecFile | Function
 * }} options
 * @returns {Promise<{ ok: true, local_path: string, input_path: string } | { ok: false, code: string, message: string }>}
 */
export async function convertVideoToGif({
  inputPath,
  outputPath,
  fps = 12,
  width = 640,
  maxDurationSec = 15,
  ffmpegPath = 'ffmpeg',
  execFileImpl
} = /** @type {any} */ ({})) {
  if (typeof inputPath !== 'string' || !inputPath.trim()) {
    throw new TypeError('convertVideoToGif() requires a non-empty inputPath string.');
  }
  if (typeof outputPath !== 'string' || !outputPath.trim()) {
    throw new TypeError('convertVideoToGif() requires a non-empty outputPath string.');
  }
  if (/[\r\n\u0000]/.test(inputPath) || /[\r\n\u0000]/.test(outputPath)) {
    throw new TypeError('inputPath/outputPath must not contain control characters.');
  }

  const resolvedInput = path.resolve(inputPath);
  const resolvedOutput = path.resolve(outputPath);

  if (!execFileImpl) {
    let stat;
    try {
      stat = fs.statSync(resolvedInput);
    } catch {
      stat = null;
    }
    if (!stat || !stat.isFile()) {
      const err = /** @type {Error & { code: string }} */ (new Error(`Input video not found: ${resolvedInput}`));
      err.code = 'INPUT_NOT_FOUND';
      throw err;
    }
  }

  fs.mkdirSync(path.dirname(resolvedOutput), { recursive: true });

  const safeFps = clampInt(fps, 12, 1, 30);
  const safeWidth = clampInt(width, 640, 64, 1920);
  const safeDuration = clampInt(maxDurationSec, 15, 1, 60);
  const filter = `fps=${safeFps},scale=${safeWidth}:-1:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse`;
  // ffmpeg writes a same-directory temp file first; only a complete, non-empty result is
  // atomically renamed onto outputPath, so a crash never leaves a truncated GIF behind.
  const tempPath = tempOutputPath(resolvedOutput);
  const args = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-t',
    String(safeDuration),
    '-i',
    resolvedInput,
    '-filter_complex',
    filter,
    '-loop',
    '0',
    tempPath
  ];

  try {
    try {
      await runExecFile(execFileImpl, normalizeFfmpegPath(ffmpegPath), args, {
        shell: false,
        windowsHide: true,
        timeout: DEFAULT_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024
      });
    } catch (err) {
      if (isMissingBinary(err)) {
        return {
          ok: false,
          code: 'FFMPEG_NOT_AVAILABLE',
          message: 'Local ffmpeg binary not found. Install ffmpeg or use kind="video".'
        };
      }
      return { ok: false, code: 'FFMPEG_FAILED', message: errorMessage(err) };
    }

    const promoted = promoteTempFile(tempPath, resolvedOutput, {
      requireFile: !execFileImpl,
      missingCode: 'FFMPEG_OUTPUT_MISSING',
      missingMessage: 'ffmpeg exited successfully but produced no output file.'
    });
    if (!promoted.ok) return promoted;
  } finally {
    removeQuietly(tempPath);
  }

  return { ok: true, local_path: resolvedOutput, input_path: resolvedInput };
}

/**
 * Extract the last frame of a video file as a PNG image using argv-only ffmpeg (shell:false).
 * Useful for chaining video generations (`chain_from_job_id`) by using the previous clip's
 * final frame as the next clip's `first_frame`.
 * @param {{
 *   inputPath: string,
 *   outputPath: string,
 *   ffmpegPath?: string,
 *   execFileImpl?: PromiseExecFile | Function
 * }} options
 * @returns {Promise<{ ok: true, local_path: string, input_path: string } | { ok: false, code: string, message: string }>}
 */
export async function extractLastFrame({
  inputPath,
  outputPath,
  ffmpegPath = 'ffmpeg',
  execFileImpl
} = /** @type {any} */ ({})) {
  if (typeof inputPath !== 'string' || !inputPath.trim()) {
    throw new TypeError('extractLastFrame() requires a non-empty inputPath string.');
  }
  if (typeof outputPath !== 'string' || !outputPath.trim()) {
    throw new TypeError('extractLastFrame() requires a non-empty outputPath string.');
  }
  if (/[\r\n\u0000]/.test(inputPath) || /[\r\n\u0000]/.test(outputPath)) {
    throw new TypeError('inputPath/outputPath must not contain control characters.');
  }

  const resolvedInput = path.resolve(inputPath);
  const resolvedOutput = path.resolve(outputPath);

  if (!execFileImpl) {
    let stat;
    try {
      stat = fs.statSync(resolvedInput);
    } catch {
      stat = null;
    }
    if (!stat || !stat.isFile()) {
      return { ok: false, code: 'INPUT_NOT_FOUND', message: `Input video not found: ${resolvedInput}` };
    }
  }

  fs.mkdirSync(path.dirname(resolvedOutput), { recursive: true });

  const args = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-sseof',
    '-0.1',
    '-i',
    resolvedInput,
    '-update',
    '1',
    '-frames:v',
    '1',
    resolvedOutput
  ];

  try {
    await runExecFile(execFileImpl, normalizeFfmpegPath(ffmpegPath), args, {
      shell: false,
      windowsHide: true,
      timeout: DEFAULT_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024
    });
  } catch (err) {
    if (isMissingBinary(err)) {
      return {
        ok: false,
        code: 'FFMPEG_NOT_AVAILABLE',
        message: 'Local ffmpeg binary not found. Install ffmpeg to chain video frames.'
      };
    }
    return { ok: false, code: 'FFMPEG_FAILED', message: errorMessage(err) };
  }

  if (!execFileImpl) {
    let stat = null;
    try {
      stat = fs.statSync(resolvedOutput);
    } catch {
      stat = null;
    }
    if (!stat || !stat.isFile() || stat.size === 0) {
      return { ok: false, code: 'FFMPEG_OUTPUT_MISSING', message: 'ffmpeg exited successfully but produced no frame image.' };
    }
  }

  return { ok: true, local_path: resolvedOutput, input_path: resolvedInput };
}

/**
 * Build a 4x2 contact sheet (8 evenly sampled frames in one still image) from a video,
 * reusing only the local ffmpeg binary through argv arrays with shell:false.
 * The image is written to a same-directory temp file and atomically renamed on success.
 *
 * @param {string} videoPath
 * @param {string} outputPath
 * @param {{
 *   columns?: number,
 *   rows?: number,
 *   width?: number,
 *   durationSec?: number,
 *   fps?: number,
 *   ffmpegPath?: string,
 *   timeoutMs?: number,
 *   execFileImpl?: PromiseExecFile | Function
 * }} [options]
 * @returns {Promise<
 *   { ok: true, local_path: string, input_path: string, frames: number, grid: string } |
 *   { ok: false, code: string, message: string }
 * >}
 */
export async function extractVideoContactSheet(videoPath, outputPath, options = {}) {
  if (typeof videoPath !== 'string' || !videoPath.trim()) {
    throw new TypeError('extractVideoContactSheet() requires a non-empty videoPath string.');
  }
  if (typeof outputPath !== 'string' || !outputPath.trim()) {
    throw new TypeError('extractVideoContactSheet() requires a non-empty outputPath string.');
  }
  if (/[\r\n\u0000]/.test(videoPath) || /[\r\n\u0000]/.test(outputPath)) {
    throw new TypeError('videoPath/outputPath must not contain control characters.');
  }

  const {
    columns = 4,
    rows = 2,
    width = 320,
    durationSec,
    fps,
    ffmpegPath = 'ffmpeg',
    timeoutMs = DEFAULT_TIMEOUT_MS,
    execFileImpl
  } = /** @type {any} */ (options || {});

  const resolvedInput = path.resolve(videoPath);
  const resolvedOutput = path.resolve(outputPath);

  if (!execFileImpl) {
    const inputStat = statQuietly(resolvedInput);
    if (!inputStat || !inputStat.isFile()) {
      return { ok: false, code: 'INPUT_NOT_FOUND', message: `Input video not found: ${resolvedInput}` };
    }
  }

  const safeColumns = clampInt(columns, 4, 1, 8);
  const safeRows = clampInt(rows, 2, 1, 8);
  const frameCount = safeColumns * safeRows;
  const safeWidth = clampInt(width, 320, 32, 1920);

  // Sample exactly `frameCount` frames across the clip when the caller knows its duration;
  // otherwise fall back to a fixed-ish rate (default 1 fps) and let tile pad at EOF.
  const duration = typeof durationSec === 'number' ? durationSec : Number(durationSec);
  const hasDuration = Number.isFinite(duration) && duration > 0;
  const rawRate = hasDuration ? frameCount / duration : typeof fps === 'number' ? fps : Number(fps);
  const rate = Number.isFinite(rawRate) && rawRate > 0 ? rawRate : 1;
  const safeRate = Math.min(30, Math.max(0.01, Number(rate.toFixed(6))));

  fs.mkdirSync(path.dirname(resolvedOutput), { recursive: true });

  const grid = `${safeColumns}x${safeRows}`;
  const filter = `fps=${safeRate},scale=${safeWidth}:-1:flags=lanczos,tile=${grid}`;
  const tempPath = tempOutputPath(resolvedOutput);
  const args = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-i',
    resolvedInput,
    '-vf',
    filter,
    '-frames:v',
    '1',
    tempPath
  ];

  try {
    try {
      await runExecFile(execFileImpl, normalizeFfmpegPath(ffmpegPath), args, {
        shell: false,
        windowsHide: true,
        timeout: clampInt(timeoutMs, DEFAULT_TIMEOUT_MS, 1000, 600000),
        maxBuffer: 4 * 1024 * 1024
      });
    } catch (err) {
      if (isMissingBinary(err)) {
        return {
          ok: false,
          code: 'FFMPEG_NOT_FOUND',
          message: 'Local ffmpeg binary not found. Install ffmpeg to build a video contact sheet.'
        };
      }
      return { ok: false, code: 'FFMPEG_FAILED', message: errorMessage(err) };
    }

    const promoted = promoteTempFile(tempPath, resolvedOutput, {
      requireFile: !execFileImpl,
      missingCode: 'FFMPEG_OUTPUT_MISSING',
      missingMessage: 'ffmpeg exited successfully but produced no contact sheet image.'
    });
    if (!promoted.ok) return promoted;
  } finally {
    removeQuietly(tempPath);
  }

  return {
    ok: true,
    local_path: resolvedOutput,
    input_path: resolvedInput,
    frames: frameCount,
    grid
  };
}

export default { checkFfmpegAvailable, convertVideoToGif, extractLastFrame, extractVideoContactSheet };
