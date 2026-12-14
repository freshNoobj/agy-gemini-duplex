// SPDX-License-Identifier: GPL-3.0-or-later
// Upstream MIT attribution: Copyright (c) 2026 Sword-New-New (Gemini-Bridge). See LICENSES/MIT-Gemini-Bridge.txt and NOTICE.
// Modified 2026-12-10 for agy-gemini-duplex: MV3 service worker that owns the Inbound Native Messaging port and relays approval cards only to non-#agy-out= Gemini tabs.
'use strict';

/**
 * Inbound approval island — MV3 service worker.
 *
 * Isolation contract — a tab whose URL hash begins with `#agy-out=` belongs to the Outbound
 * bridge. It is never a target of approval pushes and its runtime messages are rejected
 * outright, so the two channels can coexist on gemini.google.com without sharing UI state.
 *
 * Human-decision contract — this worker only forwards `allow_once`, `allow_similar` and
 * `deny` commands that a human clicked in the island. It never synthesises a decision.
 */

const NATIVE_HOST_NAME = 'com.agy_gemini_duplex.inbound_host';
const OUTBOUND_HASH_PREFIX = '#agy-out=';
const GEMINI_URL_PATTERN = 'https://gemini.google.com/*';
const RECONNECT_DELAYS_MS = [500, 1000, 2000, 4000, 8000, 16000, 30000];
const REQUEST_TIMEOUT_MS = 20000;
const HOST_EVENTS = new Set(['approval_created', 'approval_decided', 'status_changed']);
const VALID_DECISIONS = new Set(['allow_once', 'allow_similar', 'deny']);

/** @type {ReturnType<typeof chrome.runtime.connectNative> | null} */
let hostPort = null;
/** @type {ReturnType<typeof setTimeout> | null} */
let reconnectTimer = null;
let reconnectAttempt = 0;
let requestSeq = 0;
let hostLinked = false;

/**
 * id -> pending request bookkeeping
 * @type {Map<string, {
 *   payload: Record<string, unknown>,
 *   resolve: (value: unknown) => void,
 *   reject: (reason: unknown) => void,
 *   timer: ReturnType<typeof setTimeout>,
 *   sent: boolean
 * }>}
 */
const pendingRequests = new Map();

/** @type {Array<Record<string, unknown>>} */
let cachedApprovals = [];
/** @type {Record<string, unknown> | null} */
let cachedDashboard = null;
/** @type {'zh' | 'en' | null} */
let cachedLang = null;

/**
 * Accept only the two supported island languages.
 * @param {unknown} value
 * @returns {'zh' | 'en' | null}
 */
function asLang(value) {
  return value === 'zh' || value === 'en' ? value : null;
}

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

/**
 * @param {string} code
 * @param {string} message
 * @returns {Error & { code: string }}
 */
function bridgeError(code, message) {
  const err = /** @type {Error & { code: string }} */ (new Error(message || code));
  err.code = code;
  return err;
}

/**
 * Parse a tab URL and report whether it is an Outbound-managed tab.
 * @param {unknown} url
 * @returns {boolean}
 */
function isOutboundTabUrl(url) {
  if (typeof url !== 'string' || url.length === 0) return false;
  let hash = '';
  try {
    hash = new URL(url).hash || '';
  } catch {
    const index = url.indexOf('#');
    hash = index >= 0 ? url.slice(index) : '';
  }
  return hash.startsWith(OUTBOUND_HASH_PREFIX);
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function asString(value) {
  return typeof value === 'string' ? value : '';
}

/**
 * @param {unknown} payload
 * @returns {Array<Record<string, unknown>>}
 */
function normalizeTickets(payload) {
  if (!payload || typeof payload !== 'object') return [];
  const list = Array.isArray(payload)
    ? payload
    : Array.isArray(/** @type {{ items?: unknown }} */ (payload).items)
      ? /** @type {{ items: unknown[] }} */ (payload).items
      : Array.isArray(/** @type {{ pending?: unknown }} */ (payload).pending)
        ? /** @type {{ pending: unknown[] }} */ (payload).pending
        : [];
  return list.filter((item) => Boolean(item) && typeof item === 'object' && typeof item.id === 'string');
}

/**
 * @param {unknown} error
 * @returns {{ code: string, message: string }}
 */
function serializeError(error) {
  if (error && typeof error === 'object') {
    const code = asString(/** @type {{ code?: unknown }} */ (error).code);
    const message = asString(/** @type {{ message?: unknown }} */ (error).message);
    if (code || message) return { code: code || 'native_error', message: message || code };
  }
  return { code: 'native_error', message: 'Inbound native host request failed.' };
}

/* ------------------------------------------------------------------ *
 * Tab fan-out (never touches Outbound tabs)
 * ------------------------------------------------------------------ */

/**
 * @param {Record<string, unknown>} message
 * @returns {Promise<void>}
 */
async function broadcastToInboundTabs(message) {
  /** @type {chrome.tabs.Tab[]} */
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ url: GEMINI_URL_PATTERN });
  } catch {
    return;
  }
  const targets = tabs.filter((tab) => Boolean(tab) && typeof tab.id === 'number' && !isOutboundTabUrl(tab.url));
  await Promise.all(
    targets.map(async (tab) => {
      try {
        await chrome.tabs.sendMessage(tab.id, message);
      } catch {
        // No island mounted in this tab (or it is navigating); nothing to forward.
      }
    })
  );
}

/* ------------------------------------------------------------------ *
 * Native Messaging port
 * ------------------------------------------------------------------ */

/**
 * @param {unknown} raw
 * @returns {void}
 */
function handleHostMessage(raw) {
  if (!raw || typeof raw !== 'object') return;
  const message = /** @type {Record<string, any>} */ (raw);
  if (message.v !== 1) return;
  markHostLinked();

  if (typeof message.event === 'string') {
    if (!HOST_EVENTS.has(message.event)) return;
    applyHostEvent(message.event, message.data ?? null);
    return;
  }

  if (typeof message.id !== 'string') return;
  const entry = pendingRequests.get(message.id);
  if (!entry) return;
  pendingRequests.delete(message.id);
  clearTimeout(entry.timer);

  if (message.ok === true) {
    entry.resolve(message.data ?? null);
    return;
  }
  const error = message.error && typeof message.error === 'object' ? message.error : {};
  entry.reject(
    bridgeError(asString(error.code) || 'native_error', asString(error.message) || 'Native host rejected the request.')
  );
}

/**
 * @param {string} event
 * @param {unknown} data
 * @returns {void}
 */
function applyHostEvent(event, data) {
  if (event === 'approval_created' && data && typeof data === 'object' && typeof data.id === 'string') {
    cachedApprovals = [data, ...cachedApprovals.filter((ticket) => ticket.id !== data.id)];
  } else if (event === 'approval_decided' && data && typeof data === 'object' && typeof data.id === 'string') {
    cachedApprovals = cachedApprovals.filter((ticket) => ticket.id !== data.id);
  } else if (event === 'status_changed' && data && typeof data === 'object') {
    const pendingList = Array.isArray(data.items) ? data.items : Array.isArray(data.pending) ? data.pending : null;
    if (pendingList) cachedApprovals = normalizeTickets(pendingList);
    if (data.running === true) markHostLinked();
    const lang = asLang(data.lang);
    if (lang) cachedLang = lang;
  }
  void broadcastToInboundTabs({ type: 'inbound-push', v: 1, event, data });
}

/**
 * @returns {void}
 */
function markHostLinked() {
  if (hostLinked) return;
  hostLinked = true;
  reconnectAttempt = 0;
  void broadcastToInboundTabs({ type: 'inbound-link', connected: true });
  void refreshDashboard();
}

/**
 * @returns {void}
 */
function flushPendingRequests() {
  if (!hostPort) return;
  for (const entry of pendingRequests.values()) {
    if (entry.sent) continue;
    try {
      hostPort.postMessage(entry.payload);
      entry.sent = true;
    } catch {
      return;
    }
  }
}

/**
 * @returns {void}
 */
function handlePortDisconnect() {
  void chrome.runtime.lastError;
  hostPort = null;
  hostLinked = false;
  for (const [id, entry] of pendingRequests) {
    clearTimeout(entry.timer);
    pendingRequests.delete(id);
    entry.reject(bridgeError('native_disconnected', 'Inbound native host disconnected.'));
  }
  void broadcastToInboundTabs({ type: 'inbound-link', connected: false });
  scheduleReconnect();
}

/**
 * @returns {void}
 */
function scheduleReconnect() {
  if (reconnectTimer || hostPort) return;
  const delay = RECONNECT_DELAYS_MS[Math.min(reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)];
  reconnectAttempt += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    try {
      connectNativeHost();
    } catch {
      scheduleReconnect();
    }
  }, delay);
}

/**
 * @returns {ReturnType<typeof chrome.runtime.connectNative>}
 */
function connectNativeHost() {
  if (hostPort) return hostPort;
  let port;
  try {
    port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
  } catch (error) {
    scheduleReconnect();
    throw bridgeError('native_unavailable', error instanceof Error ? error.message : 'Inbound native host unavailable.');
  }
  hostPort = port;
  port.onMessage.addListener(handleHostMessage);
  port.onDisconnect.addListener(handlePortDisconnect);
  flushPendingRequests();
  return port;
}

/* ------------------------------------------------------------------ *
 * Request / response
 * ------------------------------------------------------------------ */

/**
 * @param {string} op
 * @param {Record<string, unknown>} [fields]
 * @param {number} [timeoutMs]
 * @returns {Promise<unknown>}
 */
function requestNative(op, fields = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  const id = `agy_${Date.now().toString(36)}_${(requestSeq += 1).toString(36)}`;
  const payload = { v: 1, id, op, ...fields };

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!pendingRequests.delete(id)) return;
      reject(bridgeError('native_timeout', `Inbound native host did not answer ${op} in time.`));
    }, timeoutMs);

    pendingRequests.set(id, { payload, resolve, reject, timer, sent: false });

    if (!hostPort) {
      try {
        connectNativeHost();
      } catch (error) {
        pendingRequests.delete(id);
        clearTimeout(timer);
        reject(error);
        return;
      }
    }
    flushPendingRequests();
  });
}

/**
 * @returns {Promise<void>}
 */
async function refreshDashboard() {
  try {
    const data = await requestNative('dashboard.get');
    cachedDashboard = data && typeof data === 'object' ? /** @type {Record<string, unknown>} */ (data) : null;
    const status =
      cachedDashboard && cachedDashboard.status && typeof cachedDashboard.status === 'object'
        ? /** @type {Record<string, unknown>} */ (cachedDashboard.status)
        : null;
    const lang = status ? asLang(status.lang) : null;
    if (lang) cachedLang = lang;
  } catch {
    // Dashboard data is advisory only; approval pushes and lists remain authoritative.
  }
}

/* ------------------------------------------------------------------ *
 * Content-script bridge
 * ------------------------------------------------------------------ */

/**
 * @param {Record<string, any>} message
 * @returns {Promise<{ ok: boolean, data?: unknown, error?: { code: string, message: string } }>}
 */
async function handleInboundRequest(message) {
  if (message.type === 'inbound-list-approvals') {
    const data = await requestNative('approvals.list');
    cachedApprovals = normalizeTickets(data);
    return { ok: true, data };
  }

  if (message.type === 'inbound-decide') {
    const ticketId = asString(message.ticketId).trim();
    const decision = message.decision;
    if (!ticketId) {
      return { ok: false, error: { code: 'invalid_ticket', message: 'ticketId is required.' } };
    }
    if (!VALID_DECISIONS.has(decision)) {
      return {
        ok: false,
        error: { code: 'invalid_decision', message: 'Only allow_once, allow_similar and deny are accepted.' },
      };
    }
    const data = await requestNative('approvals.decide', { ticketId, decision });
    cachedApprovals = cachedApprovals.filter((ticket) => ticket.id !== ticketId);
    return { ok: true, data };
  }

  return { ok: false, error: { code: 'bad_request', message: 'Unsupported inbound request.' } };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false;
  const type = message.type;
  if (type !== 'inbound-list-approvals' && type !== 'inbound-decide' && type !== 'inbound-status') return false;

  // Isolation guard: Outbound-managed tabs can never read or decide Inbound approvals.
  if (sender.tab && isOutboundTabUrl(sender.tab.url)) {
    sendResponse({
      ok: false,
      error: { code: 'outbound_tab_blocked', message: 'Inbound approvals are unavailable on #agy-out= tabs.' },
    });
    return false;
  }

  if (type === 'inbound-status') {
    const pendingFromDashboard =
      cachedDashboard && Number.isFinite(cachedDashboard.pendingCount) ? Number(cachedDashboard.pendingCount) : 0;
    sendResponse({
      ok: true,
      data: {
        connected: Boolean(hostPort && hostLinked),
        pendingCount: cachedApprovals.length || pendingFromDashboard,
        approvals: cachedApprovals,
        host: NATIVE_HOST_NAME,
        ...(cachedLang ? { lang: cachedLang } : {}),
      },
    });
    return false;
  }

  handleInboundRequest(message).then(
    (result) => sendResponse(result),
    (error) => sendResponse({ ok: false, error: serializeError(error) })
  );
  return true;
});

/* ------------------------------------------------------------------ *
 * Lifecycle
 * ------------------------------------------------------------------ */

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  const url = changeInfo.url || (tab && tab.url);
  if (!changeInfo.url || !isOutboundTabUrl(url)) return;
  // A tab that just became Outbound must drop any Inbound island immediately.
  void chrome.tabs.sendMessage(tabId, { type: 'inbound-unmount' }).catch(() => undefined);
});

chrome.runtime.onStartup.addListener(() => {
  try {
    connectNativeHost();
  } catch {
    scheduleReconnect();
  }
});

chrome.runtime.onInstalled.addListener(() => {
  try {
    connectNativeHost();
  } catch {
    scheduleReconnect();
  }
});

try {
  connectNativeHost();
} catch {
  scheduleReconnect();
}
