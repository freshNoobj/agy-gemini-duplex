// SPDX-License-Identifier: GPL-3.0-or-later
// Upstream MIT attribution: Copyright (c) 2026 Sword-New-New (Gemini-Bridge). See LICENSES/MIT-Gemini-Bridge.txt and NOTICE.
// Modified 2026-12-10 for agy-gemini-duplex: add Channel 3 inbound approval tickets, command-prefix risk extraction, and pure-JS unified diffs.
// @ts-check

import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { canonicalizeProjectPath } from '../core/lock-broker.js';

/** @typedef {'allow_once' | 'allow_similar' | 'deny'} ApprovalDecision */

export const APPROVAL_DECISIONS = /** @type {const} */ ([
  'allow_once',
  'allow_similar',
  'deny'
]);

/** Commands that must always require an explicit one-off approval. */
const HIGH_RISK_EXECUTABLES = new Set([
  // Filesystem / host destruction.
  'rm',
  'rmdir',
  'del',
  'format',
  'mkfs',
  'shutdown',
  'reboot',
  // Privilege escalation and interactive shells.
  'sudo',
  'su',
  'powershell',
  'pwsh',
  'cmd',
  'bash',
  'sh',
  'zsh',
  'ksh',
  'fish',
  // Network fetch and remote execution.
  'curl',
  'wget',
  'ssh',
  'scp',
  // Windows registry, ACLs, and living-off-the-land binaries.
  'reg',
  'icacls',
  'wmic',
  'mshta',
  'certutil',
  'bitsadmin',
  'rundll32',
  'wscript',
  'cscript',
  // Language runtimes: arbitrary code execution by design.
  'node',
  'python',
  'python3',
  'ruby',
  'perl',
  'java',
  'dotnet',
  // Package managers and build tools: they execute project-supplied scripts.
  'npm',
  'pnpm',
  'yarn',
  'bun',
  'npx',
  'make',
  // Container / cluster control planes.
  'docker',
  'kubectl',
  // Generic command launchers.
  'env',
  'xargs',
  'find'
]);

/**
 * Suffixes stripped from an executable token before the blacklist lookup, so
 * that `mshta.exe`, `npm.cmd`, and `pwsh.exe` cannot dodge it.
 */
const EXECUTABLE_SUFFIXES = ['.exe', '.cmd', '.bat', '.com', '.ps1', '.vbs'];

/**
 * Interpreter/runtime names that are commonly installed with a trailing
 * version (`python3.12`, `node22`, `php8.3`). Version stripping only happens
 * when the remainder maps onto one of these names, so ordinary tool names are
 * never mangled.
 */
const VERSIONED_EXECUTABLE_BASES = new Set([
  'python',
  'node',
  'php',
  'ruby',
  'perl',
  'java',
  'dotnet',
  'pwsh',
  'bash',
  'sh',
  'zsh',
  'ksh',
  'fish',
  'lua',
  'npm',
  'npx',
  'pnpm',
  'yarn',
  'bun'
]);

/** Trailing version suffix such as `3`, `3.12`, `-8.3`, or `.20.11`. */
const VERSION_SUFFIX = /[.\-_]?\d+(?:\.\d+)*$/;

/** Destructive git subcommands that must never be covered by allow_similar. */
const HIGH_RISK_GIT_SUBCOMMANDS = new Set([
  'push',
  'reset',
  'clean',
  'checkout',
  'restore',
  'rebase'
]);

/** Shell syntax that makes a command composite / non-shareable. */
const SHELL_METACHARACTERS = ['|', '&&', '||', ';', '`', '$(', '>', '<', '\n', '\r'];

const SAFE_PREFIX = /^[A-Za-z0-9][A-Za-z0-9_.+-]{0,63}$/;
const MAX_TIMEOUT_MS = 30 * 60_000;
const MIN_TIMEOUT_MS = 1_000;
/**
 * Default owner-decision budget. Remote MCP transports commonly give a single
 * JSON-RPC request a 60s wall, so the approval wait must resolve well inside it:
 * 45s leaves ~15s for the decision round-trip and the actual write/command.
 */
const DEFAULT_TIMEOUT_MS = 45_000;
/** Env override for the default budget (constructor `timeoutMs` still wins). */
const APPROVAL_TIMEOUT_ENV = 'DUPLEX_APPROVAL_TIMEOUT_MS';
/** Structured code returned when the owner never answered in time. */
const APPROVAL_TIMEOUT_CODE = 'APPROVAL_TIMEOUT';
const MAX_HISTORY = 500;
const DIFF_CONTEXT = 3;
const MAX_LCS_CELLS = 4_000_000;
const DEFAULT_SIMILAR_PREFIX_TTL_MS = 30 * 60_000;
const DEFAULT_MAX_SIMILAR_PREFIXES_PER_PROJECT = 50;

/**
 * Resolve the approval wait budget: explicit option > env override > 45s default.
 * Values are clamped to [1s, 30min] so a stray env value can neither disable the
 * human gate (0 / negative) nor stall a request past any transport wall.
 * @param {unknown} raw
 * @returns {number}
 */
export function resolveApprovalTimeoutMs(raw) {
  const value = Number(raw);
  if (!Number.isFinite(value)) return DEFAULT_TIMEOUT_MS;
  return Math.min(Math.max(Math.floor(value), MIN_TIMEOUT_MS), MAX_TIMEOUT_MS);
}

/**
 * @typedef {Object} SimilarPrefixRecord
 * @property {number} addedAt
 * @property {number} expiresAt
 * @property {number} lastUsedAt
 */

/**
 * Normalize an executable token to its bare, version-free name.
 * Strips directory prefixes (`C:/bin/python.exe`, `/usr/bin/python3`), known
 * script/executable suffixes, and runtime version suffixes so that
 * `python3`, `python3.12`, `python312`, and `node20.11` all map back to their
 * base executable before the high-risk lookup.
 * @param {unknown} name
 * @returns {string}
 */
export function normalizeExecutableName(name) {
  let current = String(name ?? '').trim().toLowerCase();
  if (!current) return '';
  const separatorIndex = Math.max(current.lastIndexOf('/'), current.lastIndexOf('\\'));
  if (separatorIndex !== -1) current = current.slice(separatorIndex + 1);
  for (const suffix of EXECUTABLE_SUFFIXES) {
    if (current.length > suffix.length && current.endsWith(suffix)) {
      current = current.slice(0, -suffix.length);
      break;
    }
  }
  // Only collapse a version suffix when it maps onto a known runtime base, so
  // names that merely end in digits (`rundll32`, `bitsadmin`-style LOLBins)
  // stay intact and still hit the blacklist.
  const versionless = current.replace(VERSION_SUFFIX, '').replace(/[.\-_]+$/, '');
  if (versionless && versionless !== current && VERSIONED_EXECUTABLE_BASES.has(versionless)) {
    return versionless;
  }
  return current;
}

/**
 * @typedef {Object} CommandPrefixResult
 * @property {string | null} prefix
 * @property {'normal' | 'high'} risk
 * @property {string} [reason]
 */

/**
 * Extract a shareable command prefix from a simple command.
 * Composite shell syntax and high-risk executables never yield a prefix.
 * @param {unknown} command
 * @returns {CommandPrefixResult}
 */
export function extractCommandPrefix(command) {
  if (typeof command !== 'string' || !command.trim()) {
    return { prefix: null, risk: 'high', reason: 'empty_command' };
  }
  const raw = command;
  if (SHELL_METACHARACTERS.some((token) => raw.includes(token))) {
    return { prefix: null, risk: 'normal', reason: 'shell_metacharacters' };
  }
  if (raw.includes('\0')) {
    return { prefix: null, risk: 'high', reason: 'nul_byte' };
  }

  const argv = tokenizeCommand(raw);
  if (!argv || argv.length === 0) {
    return { prefix: null, risk: 'normal', reason: 'unparseable_command' };
  }
  const first = argv[0];
  // Normalize (strip path, .exe/.cmd/.bat, and version suffixes) before the
  // high-risk lookup so `python3.12` or `node22` cannot slip past the blacklist.
  const executable = normalizeExecutableName(first);
  if (HIGH_RISK_EXECUTABLES.has(executable) || executable.startsWith('mkfs.')) {
    return { prefix: null, risk: 'high', reason: `high_risk_executable:${executable}` };
  }
  if (!SAFE_PREFIX.test(first)) {
    return { prefix: null, risk: 'normal', reason: 'unsafe_prefix' };
  }
  // Destructive git subcommands (push/reset/clean/checkout/restore/rebase) can rewrite
  // working tree or remotes and must require explicit one-off approval, while `git status`
  // and `git diff` remain eligible for allow_similar.
  if (executable === 'git') {
    const riskySub = argv.slice(1).find((arg) => HIGH_RISK_GIT_SUBCOMMANDS.has(arg.toLowerCase()));
    if (riskySub) {
      return { prefix: null, risk: 'high', reason: `high_risk_git_${riskySub.toLowerCase()}` };
    }
  }
  return { prefix: first, risk: 'normal' };
}

/**
 * Minimal POSIX-ish tokenizer. It never expands variables, globs, or commands.
 * @param {string} command
 * @returns {string[] | null}
 */
export function tokenizeCommand(command) {
  /** @type {string[]} */
  const argv = [];
  let current = '';
  let quote = '';
  let started = false;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) {
        quote = '';
      } else if (ch === '\\' && quote === '"' && i + 1 < command.length) {
        i += 1;
        current += command[i];
      } else {
        current += ch;
      }
      started = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
      continue;
    }
    if (ch === '\\' && i + 1 < command.length) {
      i += 1;
      current += command[i];
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started) {
        argv.push(current);
        current = '';
        started = false;
      }
      continue;
    }
    current += ch;
    started = true;
  }
  if (quote) return null;
  if (started) argv.push(current);
  return argv;
}

/**
 * @typedef {{ type: 'equal' | 'delete' | 'insert', line: string }} DiffOp
 */

/**
 * Split text into lines, normalizing CRLF and dropping the final phantom line.
 * @param {string} text
 * @returns {string[]}
 */
function splitLines(text) {
  const normalized = String(text ?? '').replace(/\r\n?/g, '\n');
  if (normalized === '') return [];
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/**
 * Build a shortest-edit-script line diff using LCS with a bounded DP table.
 * @param {string[]} a
 * @param {string[]} b
 * @returns {DiffOp[]}
 */
function diffLines(a, b) {
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    prefix += 1;
  }
  let endA = a.length;
  let endB = b.length;
  while (endA > prefix && endB > prefix && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const midA = a.slice(prefix, endA);
  const midB = b.slice(prefix, endB);
  /** @type {DiffOp[]} */
  const ops = [];
  for (let i = 0; i < prefix; i += 1) ops.push({ type: 'equal', line: a[i] });

  if (midA.length * midB.length > MAX_LCS_CELLS) {
    // Huge rewrite: keep the diff correct without allocating a giant matrix.
    for (const line of midA) ops.push({ type: 'delete', line });
    for (const line of midB) ops.push({ type: 'insert', line });
  } else {
    const n = midA.length;
    const m = midB.length;
    const width = m + 1;
    const dp = new Uint32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i -= 1) {
      for (let j = m - 1; j >= 0; j -= 1) {
        dp[i * width + j] =
          midA[i] === midB[j]
            ? dp[(i + 1) * width + (j + 1)] + 1
            : Math.max(dp[(i + 1) * width + j], dp[i * width + (j + 1)]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (midA[i] === midB[j]) {
        ops.push({ type: 'equal', line: midA[i] });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * width + j] >= dp[i * width + (j + 1)]) {
        ops.push({ type: 'delete', line: midA[i] });
        i += 1;
      } else {
        ops.push({ type: 'insert', line: midB[j] });
        j += 1;
      }
    }
    while (i < n) {
      ops.push({ type: 'delete', line: midA[i] });
      i += 1;
    }
    while (j < m) {
      ops.push({ type: 'insert', line: midB[j] });
      j += 1;
    }
  }

  for (let i = endA; i < a.length; i += 1) ops.push({ type: 'equal', line: a[i] });
  return ops;
}

/**
 * Build a standard unified diff for two text blobs.
 * @param {string} oldText
 * @param {string} newText
 * @param {string} filePath
 * @returns {{ diff: string, added: number, removed: number }}
 */
export function buildUnifiedDiff(oldText, newText, filePath) {
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);
  const ops = diffLines(oldLines, newLines);
  let added = 0;
  let removed = 0;
  for (const op of ops) {
    if (op.type === 'insert') added += 1;
    else if (op.type === 'delete') removed += 1;
  }
  if (added === 0 && removed === 0) {
    return { diff: '', added: 0, removed: 0 };
  }

  let oldPos = 1;
  let newPos = 1;
  const annotated = ops.map((op) => {
    const item = { ...op, oldPos, newPos };
    if (op.type !== 'insert') oldPos += 1;
    if (op.type !== 'delete') newPos += 1;
    return item;
  });

  /** @type {Array<[number, number]>} */
  const groups = [];
  let first = -1;
  let last = -1;
  for (let i = 0; i < annotated.length; i += 1) {
    if (annotated[i].type === 'equal') continue;
    if (first === -1) {
      first = i;
      last = i;
    } else if (i - last <= DIFF_CONTEXT * 2 + 1) {
      last = i;
    } else {
      groups.push([first, last]);
      first = i;
      last = i;
    }
  }
  if (first !== -1) groups.push([first, last]);

  /** @type {Array<[number, number]>} */
  const hunks = [];
  for (const [groupFirst, groupLast] of groups) {
    const start = Math.max(0, groupFirst - DIFF_CONTEXT);
    const end = Math.min(annotated.length, groupLast + DIFF_CONTEXT + 1);
    const previous = hunks[hunks.length - 1];
    if (previous && start <= previous[1]) {
      previous[1] = Math.max(previous[1], end);
    } else {
      hunks.push([start, end]);
    }
  }

  const normalizedPath = String(filePath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  const out = [`--- a/${normalizedPath}`, `+++ b/${normalizedPath}`];
  for (const [start, end] of hunks) {
    const slice = annotated.slice(start, end);
    let oldCount = 0;
    let newCount = 0;
    for (const op of slice) {
      if (op.type !== 'insert') oldCount += 1;
      if (op.type !== 'delete') newCount += 1;
    }
    let oldStart = slice[0].oldPos;
    let newStart = slice[0].newPos;
    if (oldCount === 0) oldStart = Math.max(0, oldStart - 1);
    if (newCount === 0) newStart = Math.max(0, newStart - 1);
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const op of slice) {
      const marker = op.type === 'equal' ? ' ' : op.type === 'delete' ? '-' : '+';
      out.push(`${marker}${op.line}`);
    }
  }
  return { diff: `${out.join('\n')}\n`, added, removed };
}

/**
 * @typedef {Object} ApprovalTicket
 * @property {string} id
 * @property {'write_file' | 'run_command'} kind
 * @property {string} projectPath
 * @property {string | null} filePath
 * @property {string} diff
 * @property {string} summary
 * @property {string | null} command
 * @property {string | null} commandPrefix
 * @property {'normal' | 'high'} risk
 * @property {ApprovalDecision[]} allowOptions
 * @property {'pending' | 'approved' | 'denied' | 'expired'} status
 * @property {string} createdAt
 * @property {string} [decidedAt]
 * @property {ApprovalDecision | 'expired'} [decision]
 * @property {string} [reason]
 * @property {string} [code]
 */

/**
 * @typedef {Object} ApprovalResult
 * @property {boolean} approved
 * @property {ApprovalDecision | 'expired'} decision
 * @property {boolean} autoApproved
 * @property {string | null} [prefix]
 * @property {string} [code] Structured code, e.g. 'APPROVAL_TIMEOUT' on expiry.
 * @property {string} [reason]
 * @property {boolean} [timedOut]
 * @property {number} [timeoutMs] The budget that lapsed.
 * @property {ApprovalTicket} ticket
 */

/**
 * Human-in-the-loop approval engine for inbound write/command requests.
 * Tickets are never auto-created by outbound traffic; callers must opt in.
 */
export class ApprovalEngine extends EventEmitter {
  /**
   * @param {{
   *   now?: () => number,
   *   timeoutMs?: number,
   *   defaultTimeoutMs?: number,
   *   env?: NodeJS.ProcessEnv,
   *   similarPrefixTtlMs?: number,
   *   maxSimilarPrefixesPerProject?: number
   * }} [options]
   */
  constructor(options = {}) {
    super();
    this.now = options.now ?? (() => Date.now());
    const explicitTimeout = options.timeoutMs ?? options.defaultTimeoutMs;
    const env = options.env && typeof options.env === 'object' ? options.env : process.env;
    this.defaultTimeoutMs = resolveApprovalTimeoutMs(
      explicitTimeout === undefined || explicitTimeout === null
        ? env[APPROVAL_TIMEOUT_ENV]
        : explicitTimeout
    );
    // Alias kept so callers that read the budget back see one stable name.
    this.timeoutMs = this.defaultTimeoutMs;
    // `allow_similar` grants are time-boxed: a cached prefix stops auto-approving
    // once its TTL lapses, so a stale cache can never become a standing grant.
    this.similarPrefixTtlMs =
      Number.isFinite(options.similarPrefixTtlMs) && Number(options.similarPrefixTtlMs) >= 0
        ? Math.floor(Number(options.similarPrefixTtlMs))
        : DEFAULT_SIMILAR_PREFIX_TTL_MS;
    this.maxSimilarPrefixesPerProject =
      Number.isFinite(options.maxSimilarPrefixesPerProject) && Number(options.maxSimilarPrefixesPerProject) >= 1
        ? Math.floor(Number(options.maxSimilarPrefixesPerProject))
        : DEFAULT_MAX_SIMILAR_PREFIXES_PER_PROJECT;
    /** @type {Map<string, ApprovalTicket>} */
    this.tickets = new Map();
    /** @type {ApprovalTicket[]} */
    this.history = [];
    /** @type {Map<string, Map<string, SimilarPrefixRecord>>} */
    this.similarPrefixesByProject = new Map();
    /** @type {Map<string, { ticket: ApprovalTicket, resolve: (result: ApprovalResult) => void, timer: NodeJS.Timeout }>} */
    this.pending = new Map();
  }

  /**
   * Create and await an approval ticket, or auto-allow a known safe prefix.
   * @param {{ kind: 'write_file' | 'run_command', projectPath: string, filePath?: string | null, diff?: string, summary?: string, command?: string | null, timeoutMs?: number }} request
   * @returns {Promise<ApprovalResult>}
   */
  async requestApproval(request) {
    const kind = request.kind;
    if (kind !== 'write_file' && kind !== 'run_command') {
      throw codedError('INVALID_APPROVAL_KIND', `Unsupported approval kind: ${String(kind)}`);
    }
    const projectPath = String(request.projectPath || '').trim();
    if (!projectPath) {
      throw codedError('INVALID_PROJECT_PATH', 'projectPath is required');
    }
    const canonicalProject = canonicalizeProjectPath(projectPath);
    const command = kind === 'run_command' ? String(request.command || '') : null;
    const prefixInfo =
      kind === 'run_command' ? extractCommandPrefix(command) : { prefix: null, risk: /** @type {const} */ ('normal') };

    if (
      kind === 'run_command' &&
      prefixInfo.prefix &&
      prefixInfo.risk === 'normal' &&
      this.#isSimilarPrefixAllowed(canonicalProject, prefixInfo.prefix)
    ) {
      const createdAt = new Date(this.now()).toISOString();
      /** @type {ApprovalTicket} */
      const autoTicket = {
        id: `apr_${crypto.randomUUID()}`,
        kind,
        projectPath,
        filePath: null,
        diff: '',
        summary: String(request.summary || `Run ${prefixInfo.prefix} command`),
        command,
        commandPrefix: prefixInfo.prefix,
        risk: 'normal',
        allowOptions: ['allow_once', 'allow_similar', 'deny'],
        status: 'approved',
        createdAt,
        decidedAt: createdAt,
        decision: 'allow_similar'
      };
      this.#recordHistory(autoTicket);
      return {
        approved: true,
        decision: 'allow_similar',
        autoApproved: true,
        prefix: prefixInfo.prefix,
        ticket: snapshotTicket(autoTicket)
      };
    }

    const createdAt = new Date(this.now()).toISOString();
    /** @type {ApprovalDecision[]} */
    const allowOptions =
      kind === 'run_command' && prefixInfo.prefix && prefixInfo.risk === 'normal'
        ? ['allow_once', 'allow_similar', 'deny']
        : ['allow_once', 'deny'];

    /** @type {ApprovalTicket} */
    const ticket = {
      id: `apr_${crypto.randomUUID()}`,
      kind,
      projectPath,
      filePath: request.filePath == null ? null : String(request.filePath),
      diff: String(request.diff || ''),
      summary: String(request.summary || ''),
      command,
      commandPrefix: prefixInfo.prefix,
      risk: prefixInfo.risk,
      allowOptions,
      status: 'pending',
      createdAt,
      reason: prefixInfo.reason
    };
    this.tickets.set(ticket.id, ticket);
    const timeoutMs =
      Number.isFinite(request.timeoutMs) && Number(request.timeoutMs) > 0
        ? Math.min(Number(request.timeoutMs), MAX_TIMEOUT_MS)
        : this.defaultTimeoutMs;

    this.emit('ticket', snapshotTicket(ticket));
    /** @type {ApprovalResult} */
    const result = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(ticket.id)) return;
        this.pending.delete(ticket.id);
        ticket.status = 'expired';
        ticket.decision = 'expired';
        ticket.code = APPROVAL_TIMEOUT_CODE;
        // Keep a pre-existing prefix-risk reason; only a silent write ticket needs one.
        ticket.reason = ticket.reason || 'approval_timeout';
        ticket.decidedAt = new Date(this.now()).toISOString();
        this.#recordHistory(ticket);
        /** @type {ApprovalResult} */
        const payload = {
          approved: false,
          decision: 'expired',
          autoApproved: false,
          // Structured timeout signal for the MCP adapter / MV3 island:
          // `approved: false` + `reason` stay for backward compatibility.
          code: APPROVAL_TIMEOUT_CODE,
          reason: 'approval_timeout',
          timedOut: true,
          timeoutMs,
          ticket: snapshotTicket(ticket)
        };
        this.emit('decision', snapshotTicket(ticket));
        resolve(payload);
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      this.pending.set(ticket.id, { ticket, resolve, timer });
    });

    return result;
  }

  /**
   * Resolve a pending ticket from the owner UI.
   * @param {{ ticketId: string, decision: string }} request
   * @returns {ApprovalTicket}
   */
  decide(request) {
    const ticketId = String(request.ticketId || '');
    const decision = request.decision;
    if (!APPROVAL_DECISIONS.includes(/** @type {ApprovalDecision} */ (decision))) {
      throw codedError('INVALID_DECISION', `Invalid approval decision: ${String(decision)}`);
    }
    /** @type {ApprovalDecision} */
    const validDecision = /** @type {ApprovalDecision} */ (decision);
    const entry = this.pending.get(ticketId);
    if (!entry) {
      const known = this.tickets.get(ticketId) || this.history.find((item) => item.id === ticketId);
      throw codedError(
        known ? 'APPROVAL_ALREADY_DECIDED' : 'APPROVAL_NOT_FOUND',
        known ? `Approval already ${known.status}` : `Unknown approval ticket: ${ticketId}`
      );
    }
    const { ticket, resolve, timer } = entry;
    if (ticket.status !== 'pending') {
      throw codedError('APPROVAL_ALREADY_DECIDED', `Approval already ${ticket.status}`);
    }
    if (!ticket.allowOptions.includes(validDecision)) {
      throw codedError(
        'DECISION_NOT_ALLOWED',
        `Decision ${validDecision} is not available for this ticket`
      );
    }

    clearTimeout(timer);
    this.pending.delete(ticket.id);
    if (validDecision === 'allow_similar' && ticket.commandPrefix) {
      // Re-derive the prefix at decision time: only a still-normal, still-shareable
      // prefix may enter the cache, so a ticket can never plant a high-risk entry.
      const recheck = ticket.command ? extractCommandPrefix(ticket.command) : null;
      if (recheck && recheck.risk === 'normal' && recheck.prefix === ticket.commandPrefix) {
        this.#rememberSimilarPrefix(canonicalizeProjectPath(ticket.projectPath), ticket.commandPrefix);
      }
    }

    ticket.status = validDecision === 'deny' ? 'denied' : 'approved';
    ticket.decision = validDecision;
    ticket.decidedAt = new Date(this.now()).toISOString();
    this.#recordHistory(ticket);
    const snapshot = snapshotTicket(ticket);
    resolve({
      approved: validDecision !== 'deny',
      decision: validDecision,
      autoApproved: false,
      prefix: ticket.commandPrefix,
      ticket: snapshot
    });
    this.emit('decision', snapshot);
    return snapshot;
  }

  /** @returns {ApprovalTicket[]} */
  listPending() {
    return Array.from(this.pending.values())
      .map((entry) => snapshotTicket(entry.ticket))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /**
   * @param {number} [limit]
   * @returns {ApprovalTicket[]}
   */
  listHistory(limit = 50) {
    const max = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), MAX_HISTORY) : 50;
    return this.history.slice(-max).reverse().map(snapshotTicket);
  }

  /**
   * List the still-valid `allow_similar` prefixes for a project.
   * Expired entries are pruned before the snapshot is taken.
   * @param {string} projectPath
   * @returns {Array<{ prefix: string, addedAt: number, expiresAt: number, lastUsedAt: number }>}
   */
  listSimilarPrefixes(projectPath) {
    const canonicalProject = canonicalizeProjectPath(projectPath);
    const bucket = this.#livePrefixBucket(canonicalProject);
    if (!bucket) return [];
    return Array.from(bucket, ([prefix, record]) => ({
      prefix,
      addedAt: record.addedAt,
      expiresAt: record.expiresAt,
      lastUsedAt: record.lastUsedAt
    })).sort((a, b) => a.prefix.localeCompare(b.prefix));
  }

  /**
   * @param {string} projectPath
   * @returns {string[]}
   */
  getAllowedPrefixes(projectPath) {
    return this.listSimilarPrefixes(projectPath).map((entry) => entry.prefix);
  }

  /**
   * Revoke cached `allow_similar` prefixes for a project.
   * Pass a concrete prefix to revoke exactly one entry (returns a boolean), or
   * omit it / pass '*' to clear every entry (returns the revoked count).
   * @param {string} projectPath
   * @param {string} [prefix]
   * @returns {number | boolean}
   */
  revokeSimilarPrefix(projectPath, prefix) {
    const canonicalProject = canonicalizeProjectPath(projectPath);
    const wildcard = prefix == null || prefix === '' || prefix === '*';
    const bucket = this.#livePrefixBucket(canonicalProject);
    if (!bucket) return wildcard ? 0 : false;
    if (wildcard) {
      const revoked = bucket.size;
      this.similarPrefixesByProject.delete(canonicalProject);
      this.emit('similar_prefix_revoked', { projectPath: canonicalProject, prefix: '*', revoked });
      return revoked;
    }
    const revoked = bucket.delete(String(prefix));
    if (bucket.size === 0) this.similarPrefixesByProject.delete(canonicalProject);
    if (revoked) {
      this.emit('similar_prefix_revoked', { projectPath: canonicalProject, prefix: String(prefix), revoked: 1 });
    }
    return revoked;
  }

  /**
   * Return the live prefix bucket for a project, dropping expired entries first.
   * @param {string} canonicalProject
   * @returns {Map<string, SimilarPrefixRecord> | null}
   */
  #livePrefixBucket(canonicalProject) {
    const bucket = this.similarPrefixesByProject.get(canonicalProject);
    if (!bucket) return null;
    const now = this.now();
    for (const [prefix, record] of bucket) {
      if (record.expiresAt <= now) bucket.delete(prefix);
    }
    if (bucket.size === 0) {
      this.similarPrefixesByProject.delete(canonicalProject);
      return null;
    }
    return bucket;
  }

  /**
   * @param {string} canonicalProject
   * @param {string} prefix
   * @returns {boolean}
   */
  #isSimilarPrefixAllowed(canonicalProject, prefix) {
    const bucket = this.#livePrefixBucket(canonicalProject);
    const record = bucket?.get(prefix);
    if (!bucket || !record) return false;
    record.lastUsedAt = this.now();
    return true;
  }

  /**
   * Cache one `allow_similar` prefix with a TTL, evicting the least-recently-used
   * entry once the per-project cap is reached.
   * @param {string} canonicalProject
   * @param {string} prefix
   */
  #rememberSimilarPrefix(canonicalProject, prefix) {
    const bucket = this.#livePrefixBucket(canonicalProject) ?? new Map();
    const now = this.now();
    const existing = bucket.get(prefix);
    if (existing) {
      existing.expiresAt = now + this.similarPrefixTtlMs;
      existing.lastUsedAt = now;
    } else {
      while (bucket.size >= this.maxSimilarPrefixesPerProject) {
        /** @type {string | null} */
        let eldestPrefix = null;
        let eldestAt = Number.POSITIVE_INFINITY;
        for (const [candidate, record] of bucket) {
          const usedAt = Number.isFinite(record.lastUsedAt) ? record.lastUsedAt : record.addedAt;
          if (usedAt < eldestAt) {
            eldestAt = usedAt;
            eldestPrefix = candidate;
          }
        }
        if (eldestPrefix === null) break;
        bucket.delete(eldestPrefix);
      }
      bucket.set(prefix, { addedAt: now, expiresAt: now + this.similarPrefixTtlMs, lastUsedAt: now });
    }
    this.similarPrefixesByProject.set(canonicalProject, bucket);
  }

  /**
   * @param {ApprovalTicket} ticket
   */
  #recordHistory(ticket) {
    this.history.push(snapshotTicket(ticket));
    if (this.history.length > MAX_HISTORY) {
      const evicted = this.history.splice(0, this.history.length - MAX_HISTORY);
      for (const old of evicted) {
        if (!this.pending.has(old.id)) {
          this.tickets.delete(old.id);
        }
      }
    }
  }
}

/**
 * @param {ApprovalTicket} ticket
 * @returns {ApprovalTicket}
 */
function snapshotTicket(ticket) {
  return {
    id: ticket.id,
    kind: ticket.kind,
    projectPath: ticket.projectPath,
    filePath: ticket.filePath,
    diff: ticket.diff,
    summary: ticket.summary,
    command: ticket.command,
    commandPrefix: ticket.commandPrefix,
    risk: ticket.risk,
    allowOptions: [...ticket.allowOptions],
    status: ticket.status,
    createdAt: ticket.createdAt,
    ...(ticket.decidedAt ? { decidedAt: ticket.decidedAt } : {}),
    ...(ticket.decision ? { decision: ticket.decision } : {}),
    ...(ticket.reason ? { reason: ticket.reason } : {}),
    ...(ticket.code ? { code: ticket.code } : {})
  };
}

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
