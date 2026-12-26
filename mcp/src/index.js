// SPDX-License-Identifier: GPL-3.0-or-later
// Modified 2026-12-10 for agy-gemini-duplex: wire Channel 1 OutboundGeminiWsHub & OutboundGeminiCoordinator into MCP server.
// @ts-check

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { loadConfig, detectForeignInboundOwner, inboundOwnershipError } from './core/config.js';
import { buildSanitizedDiagnostics } from './core/diagnostics.js';
import { WorkspaceLockBroker } from './core/lock-broker.js';
import { OutboundGeminiWsHub, OUTBOUND_TOKEN_FILE } from './outbound-gemini/ws-hub.js';
import { OutboundGeminiCoordinator } from './outbound-gemini/coordinator.js';
import { createCdpFallbackTransport } from './outbound-gemini/cdp-fallback-transport.js';
import { GoogleFlowAdapter } from './outbound-media/flow-adapter.js';
import { FlowMusicAdapter } from './outbound-media/flow-music-adapter.js';
import { ApprovalEngine } from './inbound/approval-engine.js';
import { InboundRemoteMcpServer } from './inbound/remote-mcp.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, '../package.json'), 'utf8')
);

const config = loadConfig();
const lockBroker = new WorkspaceLockBroker({
  storePath: path.join(config.homeDir, 'workspace-locks.json')
});

/** Hard ceiling for any client-supplied timeout, safely below 2^31-1 (no TimeoutOverflowWarning). */
export const MAX_TIMEOUT_MS = 600_000;
/** Lower bound for any client-supplied timeout so 0/negative values cannot disable waits. */
export const MIN_TIMEOUT_MS = 1;
/** Ceiling for concurrently awaited JSON-RPC requests, so a client cannot exhaust memory. */
export const MAX_IN_FLIGHT_REQUESTS = 64;

/**
 * Coerce and clamp a client-supplied timeout into `[minMs, maxMs]`.
 * `NaN`, `Infinity`, `-Infinity`, non-numeric input, and absent values fall back to
 * `fallbackMs`; negative values clamp up to `minMs`; oversized values clamp down to
 * `maxMs` so `setTimeout` never sees a value above 2^31-1.
 * @param {unknown} value
 * @param {number} fallbackMs
 * @param {{ minMs?: number, maxMs?: number }} [bounds]
 * @returns {number}
 */
export function clampTimeoutMs(value, fallbackMs, bounds = {}) {
  const minMs = Number.isFinite(bounds.minMs) ? Math.max(0, Math.floor(Number(bounds.minMs))) : MIN_TIMEOUT_MS;
  const maxMs = Number.isFinite(bounds.maxMs)
    ? Math.max(minMs, Math.floor(Number(bounds.maxMs)))
    : MAX_TIMEOUT_MS;
  /** @param {unknown} candidate */
  const normalize = (candidate) => {
    const numeric =
      typeof candidate === 'number'
        ? candidate
        : typeof candidate === 'string' && candidate.trim()
          ? Number(candidate.trim())
          : Number.NaN;
    if (!Number.isFinite(numeric)) return null;
    return Math.min(Math.max(Math.floor(numeric), minMs), maxMs);
  };
  const clamped = normalize(value);
  if (clamped !== null) return clamped;
  const safeFallback = normalize(fallbackMs);
  return safeFallback !== null ? safeFallback : minMs;
}

/**
 * Clamp an *optional* timeout: absent input stays `undefined` so the owning
 * adapter keeps its own default; a present (even garbage) input is clamped.
 * @param {unknown} value
 * @param {number} fallbackMs
 * @param {{ minMs?: number, maxMs?: number }} [bounds]
 * @returns {number | undefined}
 */
export function clampOptionalTimeoutMs(value, fallbackMs, bounds = {}) {
  if (value === undefined || value === null) return undefined;
  return clampTimeoutMs(value, fallbackMs, bounds);
}

/**
 * Accept only a finite, non-negative numeric credit budget.
 * @param {unknown} value
 * @returns {number | undefined}
 */
export function normalizeMaxCredits(value) {
  const numeric =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim()
        ? Number(value.trim())
        : Number.NaN;
  if (!Number.isFinite(numeric) || numeric < 0) return undefined;
  return Math.floor(numeric);
}

/**
 * Validate an optional `max_credits` tool argument without silently dropping invalid
 * explicit inputs (which would otherwise let a NaN or negative cap fall back to defaults).
 * @param {unknown} value
 * @returns {{ ok: true, value: number | undefined } | { ok: false, code: 'INVALID_MAX_CREDITS', message: string }}
 */
export function parseOptionalMaxCredits(value) {
  if (value === undefined || value === null) return { ok: true, value: undefined };
  const normalized = normalizeMaxCredits(value);
  if (normalized === undefined) {
    return {
      ok: false,
      code: 'INVALID_MAX_CREDITS',
      message: 'max_credits must be a finite non-negative number.'
    };
  }
  return { ok: true, value: normalized };
}

/**
 * Validate a JSON-RPC 2.0 envelope before dispatch.
 * Invalid requests get a standard `-32600` (Invalid Request); a payload that is
 * not an object, a non-'2.0' `jsonrpc` version, or a missing `method` are refused.
 * @param {unknown} request
 * @returns {{ ok: true, id: string | number | null } | { ok: false, id: string | number | null, error: { code: number, message: string } }}
 */
export function validateJsonRpcEnvelope(request) {
  const rawId = request && typeof request === 'object' ? /** @type {any} */ (request).id : null;
  const id = typeof rawId === 'string' || typeof rawId === 'number' ? rawId : null;
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    return {
      ok: false,
      id: null,
      error: { code: -32600, message: 'Invalid Request: payload must be a JSON-RPC 2.0 object' }
    };
  }
  const envelope = /** @type {Record<string, any>} */ (request);
  if (envelope.jsonrpc !== '2.0') {
    return {
      ok: false,
      id,
      error: {
        code: -32600,
        message: `Invalid Request: unsupported jsonrpc version ${JSON.stringify(envelope.jsonrpc ?? null)} (expected "2.0")`
      }
    };
  }
  if (typeof envelope.method !== 'string' || !envelope.method.trim()) {
    return {
      ok: false,
      id,
      error: { code: -32600, message: 'Invalid Request: method must be a non-empty string' }
    };
  }
  return { ok: true, id };
}

// Channel 1 bridge token: persisted once inside $DUPLEX_HOME (0o600) and reloaded on every
// restart so the paired MV3 extension keeps its saved token. Explicit env overrides win.
const outboundTokenPath = (
  typeof process.env.DUPLEX_OUTBOUND_WS_TOKEN_FILE === 'string' && process.env.DUPLEX_OUTBOUND_WS_TOKEN_FILE.trim()
    ? process.env.DUPLEX_OUTBOUND_WS_TOKEN_FILE.trim()
    : path.join(config.homeDir, OUTBOUND_TOKEN_FILE)
);
const outboundTokenOverride =
  typeof process.env.DUPLEX_OUTBOUND_WS_TOKEN === 'string' && process.env.DUPLEX_OUTBOUND_WS_TOKEN.trim()
    ? process.env.DUPLEX_OUTBOUND_WS_TOKEN.trim()
    : null;

const outboundWsHub = new OutboundGeminiWsHub({
  port: Number(process.env.DUPLEX_OUTBOUND_WS_PORT || 8791),
  tokenPath: outboundTokenPath,
  ...(outboundTokenOverride ? { token: outboundTokenOverride } : {})
});
const outboundCoordinator = new OutboundGeminiCoordinator({
  config,
  transport: createCdpFallbackTransport({
    primaryTransport: outboundWsHub.createTransport(),
    config
  })
});
const flowAdapter = new GoogleFlowAdapter({ config });
const flowMusicAdapter = new FlowMusicAdapter({ config });
const inboundApprovalEngine = new ApprovalEngine();
const inboundRemoteMcp = new InboundRemoteMcpServer({
  config,
  lockBroker,
  approvalEngine: inboundApprovalEngine,
  port: Number(process.env.DUPLEX_INBOUND_PORT || 8792)
});

/** @type {Promise<any> | null} */
let wsHubStartPromise = null;
function ensureOutboundWsHubStarted() {
  if (!wsHubStartPromise) {
    wsHubStartPromise = outboundWsHub.start().catch((err) => {
      wsHubStartPromise = null;
      throw err;
    });
  }
  return wsHubStartPromise;
}

const TOOLS = [
  {
    name: 'duplex_gemini_ask',
    description:
      'Dispatch a desensitized prompt to Web Gemini in an isolated #agy-out=<session_key> tab with multi-turn reuse, optional model selection, review/auto toggle, and CAPTCHA/login circuit breaking.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Prompt text to send to Web Gemini' },
        session_key: { type: 'string', description: 'Stable session key for multi-turn tab reuse (#agy-out=<session_key>)' },
        model: { type: 'string', description: 'Optional Web Gemini model name to select in the dropdown before sending (e.g., 2.5 Pro, 2.5 Flash, Thinking, Fast, Pro)' },
        send_mode: { type: 'string', enum: ['review', 'auto'], description: 'Override default send mode (review or auto)' },
        workspace_root: { type: 'string', description: 'Optional workspace root path to redact to <WORKSPACE>' },
        attachments: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Optional UTF-8 text file paths. Each path is DLP-screened, then inlined (<=64 KiB each, <=192 KiB total) into the dispatched prompt; binary/oversized files are rejected explicitly.'
        },
        allow_redacted_auto_send: { type: 'boolean', description: 'Allow sending redacted text in auto mode after explicit confirmation' },
        timeout_ms: { type: 'number', description: 'Optional response timeout in milliseconds' }
      },
      required: ['prompt'],
      additionalProperties: false
    }
  },
  {
    name: 'duplex_gemini_image',
    description:
      'Generate a single image via Web Gemini in an isolated #agy-out tab and persist it locally via chrome.downloads (returns localPath only, never base64).',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Image generation prompt' },
        session_key: { type: 'string', description: 'Optional session key for tab reuse' },
        send_mode: { type: 'string', enum: ['review', 'auto'] },
        output_dir: { type: 'string', description: 'Optional target output directory hint' },
        workspace_root: { type: 'string' },
        timeout_ms: { type: 'number' }
      },
      required: ['prompt'],
      additionalProperties: false
    }
  },
  {
    name: 'duplex_gemini_status',
    description: 'Inspect Outbound Web Gemini WS hub connection info, active #agy-out sessions, queue, and circuit-breaker state.',
    inputSchema: {
      type: 'object',
      properties: {
        resume: { type: 'boolean', description: 'Set true after manually solving CAPTCHA/login to resume dispatching' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'duplex_flow_control',
    description:
      'Inspect Google Flow sign-in/credits/breaker status, launch isolated CDP Chrome (port 9333) for manual sign-in, list project tiles (mediaId), download existing tile by job_id or media_id, or reset the 4-failure download circuit breaker.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'launch_login', 'list_tiles', 'download_existing', 'reset_breaker'],
          description: 'Control action to execute on the isolated Flow CDP browser'
        },
        job_id: { type: 'string', description: 'Optional job ID when using download_existing' },
        media_id: { type: 'string', description: 'Optional Flow tile mediaId (from action="list_tiles") when using download_existing' },
        output_dir: { type: 'string', description: 'Optional local output directory' },
        workspace_root: { type: 'string', description: 'Optional active project root; used as <workspace_root>/agy-duplex-media/flow when no explicit directory is configured' }
      },
      required: ['action'],
      additionalProperties: false
    }
  },
  {
    name: 'duplex_flow_generate',
    description:
      'Generate stills (Nano Banana), Veo videos, or GIFs (via optional local ffmpeg) on flow.google.com/?hl=en over isolated CDP port 9333 with DLP, max_credits, aspect_ratio, reference_images, and first/last frame chaining.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['image', 'video', 'gif'], description: 'Asset kind to generate' },
        prompt: { type: 'string', description: 'Generation prompt' },
        model: { type: 'string', description: 'Optional Flow model label override' },
        aspect_ratio: { type: 'string', description: 'Optional aspect ratio (e.g., 16:9, 9:16, 1:1, 4:3, 3:4)' },
        resolution: { type: 'string', description: 'Optional resolution (e.g., 1k, 2k, 720p, 1080p)' },
        duration_sec: { type: 'number', description: 'Optional video duration in seconds' },
        reference_images: { type: 'array', items: { type: 'string' }, description: 'Optional local image file paths to upload as visual/character references' },
        first_frame: { type: 'string', description: 'Optional local image file path for the video start frame' },
        last_frame: { type: 'string', description: 'Optional local image file path for the video end frame' },
        chain_from_job_id: { type: 'string', description: 'Optional previous Flow video/GIF job_id whose last frame is extracted via local ffmpeg as first_frame' },
        max_credits: { type: 'number', description: 'Maximum Flow credits allowed for this generation (default 100)' },
        output_dir: { type: 'string', description: 'Optional local output directory' },
        sync_to_drive: { type: 'boolean', description: 'Archive local output to Google Drive via gdrive CLI' },
        drive_folder: { type: 'string', description: 'Optional target Google Drive folder ID/path' },
        workspace_root: { type: 'string' },
        send_mode: { type: 'string', enum: ['review', 'auto'] }
      },
      required: ['kind', 'prompt'],
      additionalProperties: false
    }
  },
  {
    name: 'duplex_flow_wait',
    description:
      'Wait for a Google Flow job to finish and download via CDP Browser.downloadProgress monitor with anti-stall & 4-failure circuit breaker (plus optional GIF conversion & gdrive sync).',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: 'Job ID returned by duplex_flow_generate' },
        timeout_ms: { type: 'number', description: 'Optional wait timeout in milliseconds' },
        poll_interval_ms: { type: 'number', description: 'Optional polling interval in milliseconds' }
      },
      required: ['job_id'],
      additionalProperties: false
    }
  },
  {
    name: 'duplex_music_generate',
    description:
      'Generate music/audio tracks on www.flowmusic.app over isolated CDP port 9333 and download mp3/wav locally (with optional gdrive archiving), or download_existing from the current session tab.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['generate', 'download_existing'],
          description: 'Action to perform: generate a new track (default) or download_existing from the current Flow Music session tab'
        },
        prompt: { type: 'string', description: 'Music description / style prompt (required when action is generate)' },
        format: { type: 'string', enum: ['mp3', 'wav'], description: 'Output audio format (default mp3)' },
        instrumental: { type: 'boolean', description: 'Generate instrumental track without vocals' },
        output_dir: { type: 'string', description: 'Optional local output directory' },
        sync_to_drive: { type: 'boolean', description: 'Archive output to Google Drive via gdrive CLI' },
        drive_folder: { type: 'string', description: 'Optional target Google Drive folder ID/path' },
        workspace_root: { type: 'string' },
        send_mode: { type: 'string', enum: ['review', 'auto'] },
        max_credits: { type: 'number', description: 'Optional maximum Flow Music credits allowed for this generation' },
        timeout_ms: { type: 'number' }
      },
      required: [],
      additionalProperties: false
    }
  },
  {
    name: 'duplex_inbound_status',
    description: 'Inspect Inbound Remote MCP tunnel state, pending approval count, and active workspace write locks.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'duplex_inbound_control',
    description:
      'Explicitly start or stop the opt-in Inbound Remote MCP server, or manage AGY workspace write locks to prevent Inbound write collisions.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['start', 'stop', 'acquire_agy_lock', 'release_agy_lock'],
          description: 'User-initiated control action (Inbound is strictly opt-in and never auto-started by Outbound)'
        },
        project_path: { type: 'string', description: 'Project directory path when acquiring an AGY write lock' },
        lease_id: { type: 'string', description: 'Lease ID when releasing an AGY write lock' },
        ttl_ms: { type: 'number', description: 'Optional lock TTL in milliseconds' }
      },
      required: ['action'],
      additionalProperties: false
    }
  },
  {
    name: 'duplex_diagnostics',
    description: 'Generate a sanitized diagnostics summary and pre-filled GitHub Issue URL.',
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'Optional channel name for issue title' }
      },
      additionalProperties: false
    }
  }
];

/**
 * Send a JSON-RPC 2.0 response over stdout.
 * @param {any} message
 */
function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

/**
 * Read active leases without letting a corrupted/contended shared store turn a
 * read-only status tool into a hard failure.
 * @returns {{ locks: any[], error: string | null }}
 */
function readActiveLocks() {
  try {
    return { locks: lockBroker.listActive(), error: null };
  } catch (error) {
    const err = /** @type {any} */ (error);
    return { locks: [], error: String(err?.code || err?.message || error) };
  }
}

/**
 * Convert a fail-closed lock-broker error into a structured tool payload.
 * @param {unknown} error
 * @returns {{ ok: false, code: string, message: string }}
 */
function lockFailure(error) {
  const err = /** @type {any} */ (error);
  return {
    ok: false,
    code: String(err?.code || 'LOCK_OPERATION_FAILED'),
    message: String(err?.message || error)
  };
}

/**
 * Handle a single MCP JSON-RPC request.
 * @param {any} req
 */
export async function handleRequest(req) {
  const envelope = validateJsonRpcEnvelope(req);
  if (!envelope.ok) {
    send({ jsonrpc: '2.0', id: envelope.id, error: envelope.error });
    return;
  }
  const { id, method, params } = /** @type {any} */ (req);

  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        serverInfo: { name: 'agy-gemini-duplex', version: pkg.version },
        capabilities: { tools: {} }
      }
    });
    return;
  }

  if (method === 'notifications/initialized') {
    return;
  }

  if (method === 'tools/list') {
    send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    return;
  }

  if (method === 'tools/call') {
    // Re-read config.json on every tool call so changes saved in the Sidecar panel
    // (such as sendMode review <-> auto, driveFolder, allowedInboundProjects) apply live.
    Object.assign(config, loadConfig());
    const name = params?.name;
    const args = params?.arguments || {};

    if (name === 'duplex_gemini_ask') {
      await ensureOutboundWsHubStarted();
      const result = await outboundCoordinator.ask({
        prompt: String(args.prompt || ''),
        sessionKey: typeof args.session_key === 'string' ? args.session_key : undefined,
        model: typeof args.model === 'string' ? args.model : undefined,
        sendMode: args.send_mode === 'auto' || args.send_mode === 'review' ? args.send_mode : config.sendMode,
        workspaceRoot: typeof args.workspace_root === 'string' ? args.workspace_root : undefined,
        attachments: Array.isArray(args.attachments) ? args.attachments : undefined,
        allowRedactedAutoSend: Boolean(args.allow_redacted_auto_send),
        timeoutMs: clampOptionalTimeoutMs(args.timeout_ms, 120_000)
      });
      send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
      });
      return;
    }

    if (name === 'duplex_gemini_image') {
      await ensureOutboundWsHubStarted();
      const result = await outboundCoordinator.generateImage({
        prompt: String(args.prompt || ''),
        sessionKey: typeof args.session_key === 'string' ? args.session_key : undefined,
        sendMode: args.send_mode === 'auto' || args.send_mode === 'review' ? args.send_mode : config.sendMode,
        outputDir: typeof args.output_dir === 'string' ? args.output_dir : config.outputDir,
        workspaceRoot: typeof args.workspace_root === 'string' ? args.workspace_root : undefined,
        timeoutMs: clampOptionalTimeoutMs(args.timeout_ms, 120_000)
      });
      send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
      });
      return;
    }

    if (name === 'duplex_gemini_status') {
      await ensureOutboundWsHubStarted();
      if (args.resume === true) {
        outboundCoordinator.resumeAfterManualIntervention();
      }
      const hubInfo = outboundWsHub.getConnectionInfo();
      const status = {
        hub: {
          host: hubInfo.host,
          port: hubInfo.port,
          path: hubInfo.path,
          running: hubInfo.running,
          connected: hubInfo.clients.length > 0,
          clientsCount: hubInfo.clients.length,
          // Sanitized on purpose: the 64-hex token never reaches an LLM context.
          tokenConfigured: hubInfo.tokenConfigured,
          tokenFile: hubInfo.tokenFile,
          tokenPersisted: hubInfo.tokenPersisted
        },
        coordinator: outboundCoordinator.status()
      };
      send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(status, null, 2) }] }
      });
      return;
    }

    if (name === 'duplex_flow_control') {
      const result = await flowAdapter.control({
        action: String(args.action || 'status'),
        jobId: typeof args.job_id === 'string' ? args.job_id : undefined,
        mediaId: typeof args.media_id === 'string' ? args.media_id : undefined,
        outputDir: typeof args.output_dir === 'string' ? args.output_dir : undefined,
        workspaceRoot: typeof args.workspace_root === 'string' ? args.workspace_root : undefined
      });
      send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
      });
      return;
    }

    if (name === 'duplex_flow_generate') {
      const parsedCredits = parseOptionalMaxCredits(args.max_credits);
      if (!parsedCredits.ok) {
        send({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify(parsedCredits, null, 2) }] }
        });
        return;
      }
      const result = await flowAdapter.generate({
        kind: args.kind === 'video' || args.kind === 'gif' ? args.kind : 'image',
        prompt: String(args.prompt || ''),
        model: typeof args.model === 'string' ? args.model : undefined,
        aspectRatio: typeof args.aspect_ratio === 'string' ? args.aspect_ratio : undefined,
        resolution: typeof args.resolution === 'string' ? args.resolution : undefined,
        durationSec: typeof args.duration_sec === 'number' ? args.duration_sec : undefined,
        referenceImages: Array.isArray(args.reference_images) ? args.reference_images : undefined,
        firstFrame: typeof args.first_frame === 'string' ? args.first_frame : undefined,
        lastFrame: typeof args.last_frame === 'string' ? args.last_frame : undefined,
        chainFromJobId: typeof args.chain_from_job_id === 'string' ? args.chain_from_job_id : undefined,
        maxCredits: parsedCredits.value,
        outputDir: typeof args.output_dir === 'string' ? args.output_dir : undefined,
        syncToDrive: Boolean(args.sync_to_drive),
        driveFolder: typeof args.drive_folder === 'string' ? args.drive_folder : config.driveFolder,
        workspaceRoot: typeof args.workspace_root === 'string' ? args.workspace_root : undefined,
        sendMode: args.send_mode === 'auto' || args.send_mode === 'review' ? args.send_mode : config.sendMode
      });
      send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
      });
      return;
    }

    if (name === 'duplex_flow_wait') {
      const result = await flowAdapter.wait({
        jobId: String(args.job_id || ''),
        timeoutMs: clampOptionalTimeoutMs(args.timeout_ms, 180_000),
        pollIntervalMs: clampOptionalTimeoutMs(args.poll_interval_ms, 2_000, { minMs: 500, maxMs: 60_000 })
      });
      send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
      });
      return;
    }

    if (name === 'duplex_music_generate') {
      const musicAction = args.action === 'download_existing' ? 'download_existing' : 'generate';
      const parsedCredits = musicAction === 'generate' ? parseOptionalMaxCredits(args.max_credits) : { ok: true, value: undefined };
      if (!parsedCredits.ok) {
        send({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify(parsedCredits, null, 2) }] }
        });
        return;
      }
      const result = musicAction === 'download_existing'
        ? await flowMusicAdapter.downloadExisting({
            format: args.format === 'wav' ? 'wav' : 'mp3',
            outputDir: typeof args.output_dir === 'string' ? args.output_dir : undefined,
            syncToDrive: Boolean(args.sync_to_drive),
            driveFolder: typeof args.drive_folder === 'string' ? args.drive_folder : config.driveFolder,
            workspaceRoot: typeof args.workspace_root === 'string' ? args.workspace_root : undefined,
            timeoutMs: clampOptionalTimeoutMs(args.timeout_ms, 120_000)
          })
        : await flowMusicAdapter.generate({
            prompt: String(args.prompt || ''),
            format: args.format === 'wav' ? 'wav' : 'mp3',
            instrumental: Boolean(args.instrumental),
            outputDir: typeof args.output_dir === 'string' ? args.output_dir : undefined,
            syncToDrive: Boolean(args.sync_to_drive),
            driveFolder: typeof args.drive_folder === 'string' ? args.drive_folder : config.driveFolder,
            workspaceRoot: typeof args.workspace_root === 'string' ? args.workspace_root : undefined,
            sendMode: args.send_mode === 'auto' || args.send_mode === 'review' ? args.send_mode : config.sendMode,
            maxCredits: parsedCredits.value,
            timeoutMs: clampOptionalTimeoutMs(args.timeout_ms, 120_000)
          });
      send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
      });
      return;
    }

    if (name === 'duplex_inbound_status') {
      const status = inboundRemoteMcp.status();
      const lockSnapshot = readActiveLocks();
      const payload = {
        ...status,
        allowedInboundProjects: config.allowedInboundProjects,
        pendingApprovals: inboundApprovalEngine.listPending().length,
        lockedProjects: lockSnapshot.locks,
        lockStoreError: lockSnapshot.error
      };
      send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] }
      });
      return;
    }

    if (name === 'duplex_inbound_control') {
      const action = String(args.action || '');
      let payload;
      if (action === 'start') {
        // P1-11: never spin up a second, split ApprovalEngine + InboundRemoteMcpServer
        // when another live process already owns the Inbound runtime for this DUPLEX_HOME.
        const foreignOwner = detectForeignInboundOwner({
          homeDir: config.homeDir,
          runtimeFilePath: inboundRemoteMcp.runtimeFilePath
        });
        if (foreignOwner) {
          const ownership = inboundOwnershipError(foreignOwner);
          payload = {
            ok: false,
            action,
            running: false,
            code: ownership.code,
            message: ownership.message,
            pid: ownership.pid,
            port: ownership.port
          };
          send({
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] }
          });
          return;
        }
        let info;
        try {
          info = await inboundRemoteMcp.start();
        } catch (error) {
          const code = /** @type {any} */ (error)?.code;
          if (code !== 'EADDRINUSE' || !Number(inboundRemoteMcp.port)) throw error;
          inboundRemoteMcp.port = 0;
          info = await inboundRemoteMcp.start();
        }
        payload = { ok: true, action, running: true, host: info.host, port: info.port, mcpPath: info.mcpPath };
      } else if (action === 'stop') {
        await inboundRemoteMcp.stop();
        payload = { ok: true, action, running: false };
      } else if (action === 'acquire_agy_lock') {
        try {
          payload = lockBroker.acquire({
            projectPath: String(args.project_path || ''),
            owner: 'agy',
            channel: 'agy-main',
            ttlMs: clampOptionalTimeoutMs(args.ttl_ms, 60_000)
          });
        } catch (error) {
          payload = lockFailure(error);
        }
      } else if (action === 'release_agy_lock') {
        try {
          const released = lockBroker.release(String(args.lease_id || ''));
          payload = { ok: released, leaseId: String(args.lease_id || '') };
        } catch (error) {
          payload = lockFailure(error);
        }
      } else {
        payload = { ok: false, code: 'UNKNOWN_ACTION', message: `Unsupported action: ${action}` };
      }
      send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] }
      });
      return;
    }

    if (name === 'duplex_diagnostics') {
      const diag = buildSanitizedDiagnostics({
        pluginVersion: pkg.version,
        repoSlug: config.repoSlug,
        channel: typeof args.channel === 'string' ? args.channel : undefined,
        activeLocksCount: readActiveLocks().locks.length
      });
      send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(diag, null, 2) }] }
      });
      return;
    }

    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Unknown tool: ${name}` }
    });
    return;
  }

  if (id !== undefined) {
    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` }
    });
  }
}

/** @type {Set<Promise<any>>} */
const inFlightRequests = new Set();

/**
 * Handle one stdout JSON-RPC line: parse, bound concurrency, then dispatch.
 * @param {string} line
 */
function handleLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return;
  /** @type {any} */
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    send({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: `Parse error: ${String(err)}` }
    });
    return;
  }
  // P2-10: bound the in-flight set so a flooding client cannot exhaust memory.
  if (inFlightRequests.size >= MAX_IN_FLIGHT_REQUESTS) {
    if (parsed?.id !== undefined && parsed?.id !== null) {
      send({
        jsonrpc: '2.0',
        id: parsed.id,
        error: {
          code: -32000,
          message: `SERVER_BUSY: ${MAX_IN_FLIGHT_REQUESTS} requests are already in flight; retry after they settle`,
          data: { code: 'TOO_MANY_IN_FLIGHT_REQUESTS', maxInFlight: MAX_IN_FLIGHT_REQUESTS }
        }
      });
    }
    return;
  }
  const job = handleRequest(parsed)
    .catch((err) => {
      if (parsed?.id !== undefined) {
        send({
          jsonrpc: '2.0',
          id: parsed.id,
          error: { code: -32000, message: String(err?.message || err) }
        });
      }
    })
    .finally(() => {
      inFlightRequests.delete(job);
    });
  inFlightRequests.add(job);
}

/**
 * True when this module is the process entry point (`node mcp/src/index.js`).
 * Importing the module (e.g. from tests) must never bind stdin.
 * @returns {boolean}
 */
function isDirectExecution() {
  const entry = process.argv[1];
  if (!entry) return false;
  const selfPath = fileURLToPath(import.meta.url);
  try {
    return fs.realpathSync(path.resolve(entry)) === fs.realpathSync(selfPath);
  } catch {
    return path.resolve(entry) === path.resolve(selfPath);
  }
}

/** Attach the stdio JSON-RPC loop and shutdown handlers. */
function startStdioLoop() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', handleLine);

  rl.on('close', () => {
    void Promise.allSettled(inFlightRequests)
      .then(() => Promise.allSettled([outboundWsHub.stop(), inboundRemoteMcp.stop()]))
      .finally(() => process.exit(0));
  });

  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      void Promise.allSettled([outboundWsHub.stop(), inboundRemoteMcp.stop()]).finally(() => process.exit(0));
    });
  }
}

if (isDirectExecution()) {
  startStdioLoop();
}
