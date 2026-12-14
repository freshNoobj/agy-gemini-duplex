// SPDX-License-Identifier: GPL-3.0-or-later
// @ts-check

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const STORE_LOCK_STALE_MS = 10_000;
const STORE_LOCK_MAX_WAIT_MS = 400;

/**
 * Build a structured, machine-readable lock error. Every fail-closed path in this
 * module raises one of these instead of silently degrading to an unlocked run.
 * @param {string} code
 * @param {string} message
 * @param {Record<string, any>} [details]
 * @returns {Error & { code: string }}
 */
function lockError(code, message, details = {}) {
  const err = /** @type {Error & { code: string }} */ (new Error(message));
  err.code = code;
  Object.assign(err, details);
  return err;
}

/**
 * Canonicalize a filesystem path for cross-platform overlap comparison.
 * Windows drive letters and paths are normalized to lowercase POSIX slashes
 * with `..`, `.`, and repeated separators resolved.
 * @param {string} inputPath
 * @returns {string}
 */
export function canonicalizeProjectPath(inputPath) {
  const trimmed = String(inputPath || '').trim();
  const isWindowsStyle = /^[A-Za-z]:[\\/]/.test(trimmed) || process.platform === 'win32';
  const slashed = trimmed.replace(/\\/g, '/');
  if (isWindowsStyle) {
    const driveMatch = /^([A-Za-z]:)(\/.*)?$/.exec(slashed);
    if (driveMatch) {
      const drive = driveMatch[1].toLowerCase();
      const rest = path.posix.normalize(driveMatch[2] || '/').replace(/\/+$/, '');
      return `${drive}${rest}`.toLowerCase();
    }
    return path.posix.normalize(slashed || '/').replace(/\/+$/, '').toLowerCase() || '/';
  }
  return path.posix.normalize(slashed || '/').replace(/\/+$/, '') || '/';
}

/**
 * Check whether two canonical paths are identical or nested inside one another.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function pathsOverlap(a, b) {
  if (a === b) return true;
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/**
 * @typedef {Object} WriteLease
 * @property {string} leaseId
 * @property {string} projectPath
 * @property {string} canonicalPath
 * @property {'agy' | 'inbound'} owner
 * @property {string} channel
 * @property {number} acquiredAt
 * @property {number} expiresAt
 */

export class WorkspaceLockBroker {
  /**
   * @param {{
   *   defaultTtlMs?: number,
   *   now?: () => number,
   *   storePath?: string,
   *   storeLockStaleMs?: number,
   *   storeLockMaxWaitMs?: number,
   *   isProcessAlive?: (pid: number) => boolean
   * }} [options]
   */
  constructor(options = {}) {
    this.defaultTtlMs = options.defaultTtlMs ?? 60_000;
    this.now = options.now ?? (() => Date.now());
    this.storePath = typeof options.storePath === 'string' && options.storePath.trim()
      ? options.storePath
      : null;
    this.storeLockStaleMs =
      Number.isFinite(options.storeLockStaleMs) && Number(options.storeLockStaleMs) > 0
        ? Number(options.storeLockStaleMs)
        : STORE_LOCK_STALE_MS;
    this.storeLockMaxWaitMs =
      Number.isFinite(options.storeLockMaxWaitMs) && Number(options.storeLockMaxWaitMs) >= 0
        ? Number(options.storeLockMaxWaitMs)
        : STORE_LOCK_MAX_WAIT_MS;
    /** @type {((pid: number) => boolean) | null} */
    this.isProcessAlive =
      typeof options.isProcessAlive === 'function' ? options.isProcessAlive : null;
    /** @type {Map<string, WriteLease>} */
    this.leases = new Map();
    /** @type {(Error & { code?: string }) | null} Last store fault, kept for diagnostics. */
    this.lastStoreError = null;
  }

  /**
   * Liveness probe for the pid recorded inside the advisory lockfile.
   * `EPERM` means the process exists but belongs to another user, so it is alive.
   * @param {number} pid
   * @returns {boolean}
   */
  #isPidAlive(pid) {
    const value = Number(pid);
    if (!Number.isInteger(value) || value <= 0) return false;
    if (value === process.pid) return true;
    if (this.isProcessAlive) return this.isProcessAlive(value);
    try {
      process.kill(value, 0);
      return true;
    } catch (error) {
      return /** @type {any} */ (error)?.code === 'EPERM';
    }
  }

  /**
   * Reclaim an advisory lockfile left behind by a crashed process.
   * A provably dead owner pid is reclaimed immediately; an unparseable owner is
   * only reclaimed once the lockfile exceeds the stale TTL (bounded self-healing).
   * @param {string} lockPath
   * @returns {boolean} true when the caller may retry acquisition immediately.
   */
  #reclaimStaleStoreLock(lockPath) {
    let raw = '';
    let mtimeMs = 0;
    try {
      raw = fs.readFileSync(lockPath, 'utf8');
      mtimeMs = fs.statSync(lockPath).mtimeMs;
    } catch (error) {
      // The lockfile vanished between open() and read(): retry right away.
      return /** @type {any} */ (error)?.code === 'ENOENT';
    }
    const pid = Number.parseInt(String(raw).trim(), 10);
    const ownerAlive = Number.isInteger(pid) && pid > 0 ? this.#isPidAlive(pid) : null;
    const ageMs = Date.now() - mtimeMs;
    if (ownerAlive !== false && ageMs <= this.storeLockStaleMs) return false;
    try {
      fs.unlinkSync(lockPath);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Execute a store mutation inside a short-lived O_EXCL advisory lockfile
   * to prevent cross-process read-modify-write races on workspace-locks.json.
   * Fail-closed: if the lockfile cannot be acquired before the deadline the
   * mutation is refused with `LOCK_STORE_CONTENTION` — never run unlocked.
   * @template T
   * @param {() => T} fn
   * @returns {T}
   */
  #withStoreLock(fn) {
    if (!this.storePath) return fn();
    const lockPath = `${this.storePath}.lock`;
    let acquired = false;
    /** @type {any} */
    let openFailure = null;
    try {
      fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
    } catch (error) {
      openFailure = error;
    }
    if (!openFailure) {
      const deadline = Date.now() + this.storeLockMaxWaitMs;
      const waitBuf = new Int32Array(new SharedArrayBuffer(4));
      for (;;) {
        try {
          const fd = fs.openSync(lockPath, 'wx');
          try {
            fs.writeSync(fd, `${process.pid}\n`);
          } finally {
            fs.closeSync(fd);
          }
          acquired = true;
          break;
        } catch (error) {
          if (/** @type {any} */ (error)?.code !== 'EEXIST') {
            openFailure = error;
            break;
          }
          if (this.#reclaimStaleStoreLock(lockPath)) continue;
          if (Date.now() >= deadline) break;
          // Brief synchronous yield without busy-looping the CPU.
          Atomics.wait(waitBuf, 0, 0, 5);
        }
      }
    }
    if (!acquired) {
      const cause = openFailure ? ` (${String(/** @type {any} */ (openFailure)?.code || openFailure)})` : '';
      throw lockError(
        'LOCK_STORE_CONTENTION',
        `Could not acquire the workspace lock store within ${this.storeLockMaxWaitMs}ms${cause}`,
        { storePath: this.storePath, lockPath, cause: openFailure }
      );
    }
    try {
      return fn();
    } finally {
      try {
        fs.unlinkSync(lockPath);
      } catch {
        /* already removed */
      }
    }
  }

  /**
   * Replace in-memory leases with the non-expired leases persisted at storePath.
   * `ENOENT` and an empty file mean "first initialization" and yield an empty store.
   * A malformed store is fail-closed: the file is left untouched on disk and
   * `LOCK_STORE_CORRUPTED` is thrown so no lease is silently dropped.
   */
  #loadFromStore() {
    if (!this.storePath) return;
    /** @type {Map<string, WriteLease>} */
    const loaded = new Map();
    /** @type {string} */
    let raw;
    try {
      raw = fs.readFileSync(this.storePath, 'utf8');
    } catch (error) {
      if (/** @type {any} */ (error)?.code === 'ENOENT') {
        this.leases = loaded;
        this.lastStoreError = null;
        return;
      }
      const unreadable = lockError(
        'LOCK_STORE_UNREADABLE',
        `Workspace lock store could not be read: ${String(/** @type {any} */ (error)?.message || error)}`,
        { storePath: this.storePath, cause: error }
      );
      this.lastStoreError = unreadable;
      throw unreadable;
    }
    if (!raw.trim()) {
      this.leases = loaded;
      this.lastStoreError = null;
      return;
    }
    /** @type {any} */
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      const corrupted = lockError(
        'LOCK_STORE_CORRUPTED',
        'Workspace lock store contains invalid JSON; refusing to discard active leases',
        { storePath: this.storePath, cause: error }
      );
      this.lastStoreError = corrupted;
      throw corrupted;
    }
    const entries = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray(parsed.leases)
        ? parsed.leases
        : null;
    if (entries === null) {
      const corrupted = lockError(
        'LOCK_STORE_CORRUPTED',
        'Workspace lock store must be a lease array or { leases: [] }; refusing to discard active leases',
        { storePath: this.storePath }
      );
      this.lastStoreError = corrupted;
      throw corrupted;
    }
    const t = this.now();
    for (const lease of entries) {
      if (
        lease &&
        typeof lease.leaseId === 'string' &&
        typeof lease.canonicalPath === 'string' &&
        (lease.owner === 'agy' || lease.owner === 'inbound') &&
        Number.isFinite(lease.expiresAt) &&
        lease.expiresAt > t
      ) {
        loaded.set(lease.leaseId, lease);
      }
    }
    this.leases = loaded;
    this.lastStoreError = null;
  }

  /**
   * Atomically persist current leases to storePath (same-directory temp + rename).
   * Windows EPERM/EEXIST rename failures fall back to a direct overwrite.
   * Fail-closed: a store that cannot be written raises `LOCK_STORE_WRITE_FAILED`
   * so callers never believe a lease is shared when it never reached disk.
   */
  #persistToStore() {
    if (!this.storePath) return;
    const payload = JSON.stringify(Array.from(this.leases.values()), null, 2);
    const tmpPath = `${this.storePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    /** @type {any} */
    let failure = null;
    try {
      fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
      fs.writeFileSync(tmpPath, payload, 'utf8');
    } catch (error) {
      failure = error;
    }
    if (!failure) {
      try {
        fs.renameSync(tmpPath, this.storePath);
        this.lastStoreError = null;
        return;
      } catch {
        try {
          fs.writeFileSync(this.storePath, payload, 'utf8');
          this.lastStoreError = null;
        } catch (error) {
          failure = error;
        }
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          /* Temp file already gone or locked by the OS. */
        }
      }
    }
    if (failure) {
      const writeFailed = lockError(
        'LOCK_STORE_WRITE_FAILED',
        `Workspace lock store could not be persisted: ${String(/** @type {any} */ (failure)?.message || failure)}`,
        { storePath: this.storePath, cause: failure }
      );
      this.lastStoreError = writeFailed;
      throw writeFailed;
    }
  }

  /** Remove expired leases before checking conflicts (caller holds store lock if needed). */
  #pruneUnlocked() {
    this.#loadFromStore();
    const t = this.now();
    let changed = false;
    for (const [id, lease] of this.leases.entries()) {
      if (lease.expiresAt <= t) {
        this.leases.delete(id);
        changed = true;
      }
    }
    if (changed) this.#persistToStore();
  }

  /** Remove expired leases before checking conflicts. */
  pruneExpired() {
    this.#withStoreLock(() => this.#pruneUnlocked());
  }

  /**
   * Acquire an exclusive write lease on a project directory.
   * Rejects if any overlapping directory is currently locked by a different owner.
   * @param {{ projectPath: string, owner: 'agy' | 'inbound', channel: string, ttlMs?: number }} req
   * @returns {{ ok: true, lease: WriteLease } | { ok: false, conflict: WriteLease }}
   */
  acquire(req) {
    return this.#withStoreLock(() => {
      this.#pruneUnlocked();
      const canonicalPath = canonicalizeProjectPath(req.projectPath);
      for (const existing of this.leases.values()) {
        if (pathsOverlap(canonicalPath, existing.canonicalPath) && existing.owner !== req.owner) {
          return { ok: false, conflict: existing };
        }
      }

      const acquiredAt = this.now();
      const lease = {
        leaseId: crypto.randomUUID(),
        projectPath: req.projectPath,
        canonicalPath,
        owner: req.owner,
        channel: req.channel,
        acquiredAt,
        expiresAt: acquiredAt + (req.ttlMs ?? this.defaultTtlMs)
      };
      this.leases.set(lease.leaseId, lease);
      this.#persistToStore();
      return { ok: true, lease };
    });
  }

  /**
   * Extend an active lease.
   * @param {string} leaseId
   * @param {number} [ttlMs]
   * @returns {boolean}
   */
  renew(leaseId, ttlMs) {
    if (typeof leaseId !== 'string' || !leaseId) return false;
    return this.#withStoreLock(() => {
      this.#pruneUnlocked();
      const lease = this.leases.get(leaseId);
      if (!lease || lease.leaseId !== leaseId) return false;
      lease.expiresAt = this.now() + (ttlMs ?? this.defaultTtlMs);
      this.#persistToStore();
      return true;
    });
  }

  /**
   * Release a lease by ID.
   * The leaseId must match the stored lease exactly, so a stale or spoofed id can
   * never delete a newer lease that reused the same slot.
   * @param {string} leaseId
   * @returns {boolean}
   */
  release(leaseId) {
    if (typeof leaseId !== 'string' || !leaseId) return false;
    return this.#withStoreLock(() => {
      this.#loadFromStore();
      const lease = this.leases.get(leaseId);
      if (!lease || lease.leaseId !== leaseId) return false;
      const released = this.leases.delete(leaseId);
      if (released) this.#persistToStore();
      return released;
    });
  }

  /**
   * Return all active non-expired leases.
   * Throws `LOCK_STORE_CORRUPTED` / `LOCK_STORE_CONTENTION` instead of reporting a
   * misleading empty table when the shared store is unreadable.
   * @returns {WriteLease[]}
   */
  listActive() {
    this.pruneExpired();
    return Array.from(this.leases.values());
  }
}

/**
 * Bounded FIFO queue scheduler with per-account concurrency locking
 * (default: 3 concurrent for single account, 5 for multi-account, 20-slot FIFO queue).
 */
export class ConcurrencyQueue {
  /**
   * @param {{ maxConcurrent?: number, maxQueueSize?: number }} [options]
   */
  constructor(options = {}) {
    this.maxConcurrent = options.maxConcurrent ?? 3;
    this.maxQueueSize = options.maxQueueSize ?? 20;
    this.activeCount = 0;
    /** @type {Array<{ run: () => Promise<any>, resolve: (v: any) => void, reject: (e: any) => void }>} */
    this.queue = [];
  }

  /**
   * Enqueue an async task; rejects immediately if FIFO queue is full.
   * @template T
   * @param {() => Promise<T>} taskFn
   * @returns {Promise<T>}
   */
  enqueue(taskFn) {
    if (this.activeCount >= this.maxConcurrent && this.queue.length >= this.maxQueueSize) {
      return Promise.reject(
        new Error(`QUEUE_FULL: FIFO queue reached limit (${this.maxQueueSize})`)
      );
    }
    return new Promise((resolve, reject) => {
      this.queue.push({ run: taskFn, resolve, reject });
      this.#drain();
    });
  }

  /** Current scheduler metrics. */
  stats() {
    return {
      activeCount: this.activeCount,
      queuedCount: this.queue.length,
      maxConcurrent: this.maxConcurrent,
      maxQueueSize: this.maxQueueSize
    };
  }

  #drain() {
    while (this.activeCount < this.maxConcurrent && this.queue.length > 0) {
      const item = this.queue.shift();
      if (!item) break;
      this.activeCount += 1;
      Promise.resolve()
        .then(() => item.run())
        .then(
          (res) => {
            this.activeCount -= 1;
            item.resolve(res);
            this.#drain();
          },
          (err) => {
            this.activeCount -= 1;
            item.reject(err);
            this.#drain();
          }
        );
    }
  }
}
