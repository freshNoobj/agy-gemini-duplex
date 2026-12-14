// SPDX-License-Identifier: GPL-3.0-or-later
// Upstream copyright (C) 2026 Eyad / Trignod.ai; MarkDonish (agy-gemini-mcp). See NOTICE.
// Modified 2026-12-10 for agy-gemini-duplex: MV3 service worker that holds the loopback hub socket, pins `#agy-out=` tabs only, and persists generated imagery through chrome.downloads so only a localPath ever leaves the browser.
'use strict';

/**
 * Outbound Web Gemini MV3 bridge (service worker).
 *
 * Isolation contract — this worker never touches a Gemini tab unless that tab's URL hash
 * is exactly `#agy-out=<sessionKey>`. Ordinary gemini.google.com tabs are invisible to it.
 *
 * Imagery contract — generated pictures are written to disk via `chrome.downloads`; the
 * resolved `localPath` is the only thing forwarded to the hub. Base64 never leaves the page.
 */

const HUB_HOST = '127.0.0.1';
const HUB_PATH = '/bridge';
const DEFAULT_HUB_PORT = 8791;
const TAB_HASH_PREFIX = '#agy-out=';
const GEMINI_URL_PATTERN = 'https://gemini.google.com/*';
const GEMINI_NEW_CHAT_URL = 'https://gemini.google.com/app';
const RECONNECT_DELAYS_MS = [500, 1000, 2000, 3000, 5000, 8000];
/**
 * Unified Channel-1 reply budget, shared with `coordinator.js` (`DEFAULT_TIMEOUT_MS`) and
 * `ws-hub.js` (`DEFAULT_REQUEST_TIMEOUT_MS`). The hub payload's `timeoutMs` always wins; the
 * worker adds `COMMAND_TIMEOUT_MARGIN_MS` so the content script fails first with a precise code
 * instead of the watchdog firing on a healthy turn.
 */
const DEFAULT_COMMAND_TIMEOUT_MS = 180_000;
const COMMAND_TIMEOUT_MARGIN_MS = 20_000;
const DOWNLOAD_TIMEOUT_MS = 180_000;
const STORAGE_KEYS = ['agyOutHubPort', 'agyOutHubToken'];
const SESSION_TABS_KEY = 'agyOutSessionTabs';

/** @type {WebSocket | null} */
let socket = null;
/** @type {ReturnType<typeof setTimeout> | null} */
let reconnectTimer = null;
/** @type {ReturnType<typeof setInterval> | null} */
let keepaliveTimer = null;
let reconnectAttempt = 0;

/** requestId -> { resolve, reject, timer } */
const pendingCommands = new Map();
/** requestId -> { timer, tabRecycled?, previousSessionKey? } for image turns awaiting a chrome.downloads completion */
const pendingImageRequests = new Map();
/** @type {Array<{ requestId: string, sessionKey: string, armedAt: number, timer: ReturnType<typeof setTimeout> }>} */
const armedNativeDownloads = [];
/** sessionKey -> tabId for managed `#agy-out=` tabs (survives Gemini SPA hash stripping) */
const sessionTabs = new Map();
/** tabIds currently executing an in-flight command (never recycled while busy) */
const busyTabIds = new Set();

async function loadSessionTabs() {
  if (!chrome.storage?.session) return;
  try {
    const data = await chrome.storage.session.get(SESSION_TABS_KEY);
    const map = data?.[SESSION_TABS_KEY];
    if (map && typeof map === 'object') {
      for (const [k, v] of Object.entries(map)) {
        if (typeof v === 'number') sessionTabs.set(k, v);
      }
    }
  } catch {
    /* ignore */
  }
}

async function persistSessionTabs() {
  if (!chrome.storage?.session) return;
  try {
    await chrome.storage.session.set({ [SESSION_TABS_KEY]: Object.fromEntries(sessionTabs.entries()) });
  } catch {
    /* ignore */
  }
}

chrome.tabs.onRemoved.addListener((tabId) => {
  let changed = false;
  for (const [key, storedId] of [...sessionTabs.entries()]) {
    if (storedId === tabId) {
      sessionTabs.delete(key);
      changed = true;
    }
  }
  if (changed) void persistSessionTabs();
});

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

/**
 * @param {string} code
 * @param {string} message
 */
function bridgeError(code, message) {
  const err = new Error(message || code);
  // @ts-ignore - structured code carried across the message boundary
  err.code = code;
  return err;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function asString(value) {
  return typeof value === 'string' ? value : '';
}

/**
 * Reduce a session key to a filesystem-safe slug.
 * @param {string} sessionKey
 * @returns {string}
 */
function safeSlug(sessionKey) {
  const slug = asString(sessionKey)
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return slug.slice(0, 48) || 'session';
}

/**
 * Read hub coordinates from chrome.storage.local.
 * @returns {Promise<{ port: number, token: string }>}
 */
async function readConfig() {
  const stored = await chrome.storage.local.get(STORAGE_KEYS);
  const rawPort = Number(stored.agyOutHubPort);
  const port = Number.isInteger(rawPort) && rawPort > 0 && rawPort < 65536 ? rawPort : DEFAULT_HUB_PORT;
  const token = asString(stored.agyOutHubToken).trim();
  return { port, token };
}

/**
 * @param {Record<string, unknown>} message
 * @returns {boolean}
 */
function sendToHub(message) {
  if (!socket || socket.readyState !== WebSocket.OPEN) return false;
  try {
    socket.send(JSON.stringify(message));
    return true;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ *
 * Loopback socket lifecycle
 * ------------------------------------------------------------------ */

function scheduleReconnect() {
  if (reconnectTimer) return;
  const delay = RECONNECT_DELAYS_MS[Math.min(reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)];
  reconnectAttempt += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connectHub();
  }, delay);
}

async function connectHub() {
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return;

  const { port, token } = await readConfig();
  if (!token) {
    // No token configured yet: stay idle and retry after the user saves settings.
    scheduleReconnect();
    return;
  }

  const url = `ws://${HUB_HOST}:${port}${HUB_PATH}?token=${encodeURIComponent(token)}`;

  /** @type {WebSocket} */
  let client;
  try {
    client = new WebSocket(url);
  } catch {
    scheduleReconnect();
    return;
  }
  socket = client;

  client.addEventListener('open', () => {
    reconnectAttempt = 0;
    sendToHub({ type: 'hello', role: 'mv3-outbound', sessionKey: null });
    if (keepaliveTimer) clearInterval(keepaliveTimer);
    // Keep Chrome MV3 Service Worker alive past the 30s idle limit during review/streaming turns.
    keepaliveTimer = setInterval(() => {
      sendToHub({ type: 'pong', ts: Date.now() });
    }, 15_000);
  });

  client.addEventListener('message', (event) => {
    void handleHubFrame(event.data);
  });

  client.addEventListener('close', () => {
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
    if (socket === client) socket = null;
    failAllPending('HUB_DISCONNECTED', 'The loopback hub connection closed.');
    scheduleReconnect();
  });

  client.addEventListener('error', () => {
    try {
      client.close();
    } catch {
      /* ignore */
    }
  });
}

/**
 * @param {string} code
 * @param {string} message
 */
function failAllPending(code, message) {
  for (const [requestId, entry] of [...pendingCommands.entries()]) {
    pendingCommands.delete(requestId);
    clearTimeout(entry.timer);
    entry.reject(bridgeError(code, message));
  }
  for (const [requestId, entry] of [...pendingImageRequests.entries()]) {
    pendingImageRequests.delete(requestId);
    clearTimeout(entry.timer);
    sendToHub({ type: 'result', id: requestId, ok: false, code, message, ...imageTabMeta(entry) });
  }
}

/* ------------------------------------------------------------------ *
 * Hub -> tab dispatch
 * ------------------------------------------------------------------ */

/**
 * @param {unknown} raw
 */
async function handleHubFrame(raw) {
  if (typeof raw !== 'string') return;
  /** @type {any} */
  let message;
  try {
    message = JSON.parse(raw);
  } catch {
    return;
  }
  if (!message || typeof message !== 'object') return;

  if (message.type === 'ready') return;

  if (message.type === 'ping') {
    sendToHub({ type: 'pong', ts: Date.now() });
    return;
  }

  if (message.type === 'cancel') {
    await handleCancel(message.id);
    return;
  }

  if (message.type === 'prompt' || message.type === 'image') {
    await dispatchToSessionTab(message);
  }
}

/**
 * Resolve the watchdog budget for one command: the hub-supplied `timeoutMs` plus a margin,
 * falling back to the unified default when the frame carries no budget.
 * @param {unknown} requested
 * @returns {number}
 */
function resolveCommandTimeout(requested) {
  const value = Number(requested);
  const base = Number.isFinite(value) && value > 0 ? Math.floor(value) : DEFAULT_COMMAND_TIMEOUT_MS;
  return base + COMMAND_TIMEOUT_MARGIN_MS;
}

/**
 * Extract the `#agy-out=<sessionKey>` payload from a Gemini tab URL (null when absent).
 * @param {string} tabUrl
 * @returns {string | null}
 */
function sessionKeyFromUrl(tabUrl) {
  const hashIndex = asString(tabUrl).indexOf('#');
  if (hashIndex === -1) return null;
  const hash = asString(tabUrl).slice(hashIndex);
  if (!hash.startsWith(TAB_HASH_PREFIX)) return null;
  const raw = hash.slice(TAB_HASH_PREFIX.length);
  if (!raw) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * Carry tab-recycling metadata from an armed image request into its final result frame.
 * @param {{ tabRecycled?: boolean, previousSessionKey?: string | null } | undefined | null} entry
 * @returns {Record<string, unknown>}
 */
function imageTabMeta(entry) {
  return entry?.tabRecycled
    ? { tabRecycled: true, previousSessionKey: entry.previousSessionKey ?? null }
    : {};
}

/**
 * Wait until a newly created or loading tab finishes loading (`status === 'complete'`).
 * @param {number} tabId
 * @param {number} [timeoutMs]
 * @returns {Promise<void>}
 */
function waitForTabComplete(tabId, timeoutMs = 25_000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (/** @type {Error | null} */ err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      if (err) reject(err);
      else resolve();
    };
    const timer = setTimeout(() => {
      finish(bridgeError('TAB_LOAD_TIMEOUT', 'The managed Gemini tab did not finish loading in time.'));
    }, timeoutMs);
    /**
     * @param {number} updatedId
     * @param {chrome.tabs.TabChangeInfo} info
     */
    const onUpdated = (updatedId, info) => {
      if (updatedId === tabId && info.status === 'complete') finish(null);
    };
    /** @param {number} removedId */
    const onRemoved = (removedId) => {
      if (removedId === tabId) finish(bridgeError('TAB_CLOSED', 'The managed Gemini tab was closed while loading.'));
    };
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    chrome.tabs.get(tabId).then(
      (tab) => {
        if (tab?.status === 'complete') finish(null);
      },
      () => {
        /* wait for listener or timeout */
      }
    );
  });
}

/**
 * Resolve (or create) the single managed tab bound to `#agy-out=<sessionKey>`.
 * Tabs without that exact hash are never read, focused, or mutated.
 *
 * Recycling contract: a tab pinned to the same `sessionKey` is always preferred. When an
 * idle `#agy-out=` tab of another session has to be reused, navigating it to a fresh chat
 * resets the old conversation context, so the caller is told via
 * `{ tabRecycled: true, previousSessionKey }`. Tabs that are currently generating
 * (`busyTabIds`) and ordinary user tabs are never touched.
 *
 * @param {string} sessionKey
 * @param {'review' | 'auto'} [sendMode]
 * @returns {Promise<{ tabId: number, tabRecycled: boolean, previousSessionKey: string | null }>}
 */
async function ensureSessionTab(sessionKey, sendMode = 'review') {
  if (sessionTabs.size === 0) await loadSessionTabs();
  const expectedHash = `${TAB_HASH_PREFIX}${encodeURIComponent(sessionKey)}`;
  const fresh = (/** @type {number} */ tabId) => ({ tabId, tabRecycled: false, previousSessionKey: null });

  // 1. Reuse the already-created managed tab for this sessionKey even if Gemini's SPA
  //    router rewrote /app#agy-out=<key> -> /app/<chatId> and stripped the hash.
  const trackedTabId = sessionTabs.get(sessionKey);
  if (typeof trackedTabId === 'number') {
    try {
      const tracked = await chrome.tabs.get(trackedTabId);
      const trackedUrl = asString(tracked?.url);
      if (tracked && trackedUrl.startsWith('https://gemini.google.com/')) {
        if (sendMode === 'review') {
          await chrome.tabs.update(trackedTabId, { active: true }).catch(() => {});
        }
        if (tracked.status !== 'complete') {
          await waitForTabComplete(trackedTabId);
        }
        return fresh(trackedTabId);
      }
    } catch {
      sessionTabs.delete(sessionKey);
      void persistSessionTabs();
    }
  }

  // 2. Fall back to scanning open Gemini tabs whose URL hash still equals `#agy-out=<sessionKey>`.
  const tabs = await chrome.tabs.query({ url: GEMINI_URL_PATTERN });

  for (const tab of tabs) {
    const tabUrl = asString(tab.url);
    if (!tabUrl) continue;
    const hashIndex = tabUrl.indexOf('#');
    if (hashIndex === -1) continue;
    if (tabUrl.slice(hashIndex) !== expectedHash) continue;
    if (typeof tab.id === 'number') {
      sessionTabs.set(sessionKey, tab.id);
      void persistSessionTabs();
      if (sendMode === 'review') {
        await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
      }
      if (tab.status !== 'complete') {
        await waitForTabComplete(tab.id);
      }
      return fresh(tab.id);
    }
  }

  // 3. Reuse an idle managed `#agy-out=*` tab (starting a fresh chat inside it) instead of
  //    piling up extra Chrome tabs. Ordinary Gemini tabs (without `#agy-out=`) are never touched.
  const idleManagedTab = tabs.find((tab) => {
    if (typeof tab.id !== 'number' || busyTabIds.has(tab.id)) return false;
    const tabUrl = asString(tab.url);
    const isTracked = [...sessionTabs.values()].includes(tab.id);
    return isTracked || tabUrl.includes(TAB_HASH_PREFIX);
  });

  // Remember the user's current active tab so if we briefly wake a newly loaded `#agy-out=`
  // tab (preventing Chrome from freezing Angular hydration on new background tabs), we
  // immediately restore the user's tab right after hydration.
  const [prevActive] = sendMode === 'auto' ? await chrome.tabs.query({ active: true, currentWindow: true }) : [];

  if (idleManagedTab && typeof idleManagedTab.id === 'number') {
    const reuseId = idleManagedTab.id;
    const previousSessionKey =
      [...sessionTabs.entries()].find(([, id]) => id === reuseId)?.[0] ?? sessionKeyFromUrl(asString(idleManagedTab.url));
    const tabRecycled = Boolean(previousSessionKey) && previousSessionKey !== sessionKey;
    for (const [k, v] of [...sessionTabs.entries()]) {
      if (v === reuseId) sessionTabs.delete(k);
    }
    sessionTabs.set(sessionKey, reuseId);
    void persistSessionTabs();
    await chrome.tabs.update(reuseId, {
      url: `${GEMINI_NEW_CHAT_URL}${expectedHash}`,
      active: true
    });
    await waitForTabComplete(reuseId);
    await new Promise((r) => setTimeout(r, 800));
    if (sendMode === 'auto' && prevActive?.id && prevActive.id !== reuseId) {
      await chrome.tabs.update(prevActive.id, { active: true }).catch(() => {});
    }
    return { tabId: reuseId, tabRecycled, previousSessionKey: tabRecycled ? previousSessionKey : null };
  }

  // 4. Create one dedicated `#agy-out=<sessionKey>` tab (briefly hydrated so Chrome does not
  //    throttle initial Angular boot, then restore previous active tab in `auto` mode).
  const created = await chrome.tabs.create({
    url: `${GEMINI_NEW_CHAT_URL}${expectedHash}`,
    active: true
  });
  if (typeof created?.id !== 'number') {
    throw bridgeError('TAB_CREATE_FAILED', 'Could not open a managed Gemini tab.');
  }
  sessionTabs.set(sessionKey, created.id);
  void persistSessionTabs();
  await waitForTabComplete(created.id);
  await new Promise((r) => setTimeout(r, 800));
  if (sendMode === 'auto' && prevActive?.id && prevActive.id !== created.id) {
    await chrome.tabs.update(prevActive.id, { active: true }).catch(() => {});
  }
  return fresh(created.id);
}

/**
 * Deliver a message to the tab's content script, retrying briefly while
 * `document_idle` finishes initializing. If an existing `#agy-out=*` tab was
 * opened before an extension reload (orphaned content script), reload that
 * managed tab once and re-deliver cleanly.
 * @param {number} tabId
 * @param {Record<string, unknown>} payload
 * @param {number} [maxAttempts]
 * @returns {Promise<void>}
 */
async function deliverToTabWithRetry(tabId, payload, maxAttempts = 20) {
  /** @type {any} */
  let lastError = null;
  let reloadedOnce = false;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      return await chrome.tabs.sendMessage(tabId, payload);
    } catch (error) {
      lastError = error;
      const msg = asString(/** @type {any} */ (error)?.message);
      if (!/Receiving end does not exist|message port closed/i.test(msg)) {
        throw error;
      }
      if (!reloadedOnce && attempt === 3) {
        reloadedOnce = true;
        try {
          await chrome.tabs.reload(tabId);
          await waitForTabComplete(tabId);
          await new Promise((r) => setTimeout(r, 400));
          continue;
        } catch {
          /* fall through to remaining retries */
        }
      }
      await new Promise((r) => setTimeout(r, 350));
    }
  }
  throw lastError || bridgeError('TAB_UNREACHABLE', 'The managed Gemini tab is not reachable.');
}

/**
 * @param {number} tabId
 * @param {Record<string, unknown>} payload
 * @param {number} [timeoutMs] hub-supplied budget; the watchdog adds a margin on top
 * @returns {Promise<any>}
 */
function sendTabCommand(tabId, payload, timeoutMs) {
  const requestId = asString(payload.requestId);
  const watchdogMs = resolveCommandTimeout(timeoutMs);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingCommands.delete(requestId);
      reject(bridgeError('TAB_TIMEOUT', `The managed Gemini tab did not answer within ${watchdogMs}ms.`));
    }, watchdogMs);

    pendingCommands.set(requestId, { resolve, reject, timer });

    deliverToTabWithRetry(tabId, payload)
      .then((response) => {
        if (!pendingCommands.has(requestId)) return;
        if (response && typeof response === 'object') {
          clearTimeout(timer);
          pendingCommands.delete(requestId);
          if (response.ok === false) {
            reject(bridgeError(asString(response.code) || 'CONTENT_ERROR', asString(response.message)));
          } else {
            resolve(response);
          }
        }
      })
      .catch((error) => {
        if (!pendingCommands.has(requestId)) return;
        clearTimeout(timer);
        pendingCommands.delete(requestId);
        reject(bridgeError('TAB_UNREACHABLE', asString(error?.message) || 'The managed Gemini tab is not reachable.'));
      });
  });
}

/**
 * @param {any} message
 */
async function dispatchToSessionTab(message) {
  const requestId = asString(message.id || message.requestId);
  const sessionKey = asString(message.sessionKey) || 'default';
  const command = message.type === 'image' ? 'image' : 'prompt';
  const sendMode = message.sendMode === 'auto' ? 'auto' : 'review';
  const model = asString(message.model).trim();
  const requestedTimeout = Number(message.timeoutMs);
  const timeoutMs = Number.isFinite(requestedTimeout) && requestedTimeout > 0 ? Math.floor(requestedTimeout) : undefined;

  let tabId = null;
  /** @type {{ tabRecycled: boolean, previousSessionKey: string | null }} */
  let tabMeta = { tabRecycled: false, previousSessionKey: null };
  try {
    const resolved = await ensureSessionTab(sessionKey, sendMode);
    tabId = resolved.tabId;
    tabMeta = { tabRecycled: resolved.tabRecycled, previousSessionKey: resolved.previousSessionKey };
    busyTabIds.add(tabId);
    const reply = await sendTabCommand(
      tabId,
      {
        type: 'agy-out-command',
        requestId,
        command,
        prompt: asString(message.prompt),
        sendMode,
        ...(model ? { model } : {}),
        ...(timeoutMs ? { timeoutMs } : {}),
        outputDir: asString(message.outputDir)
      },
      timeoutMs
    );

    if (command === 'image') {
      // The final answer for an image turn is produced by the download pipeline, which
      // replies with the resolved localPath. Arm a watchdog so a silent tab cannot hang.
      if (reply && reply.ok === false) throw bridgeError(reply.code || 'CONTENT_ERROR', reply.message);
      if (!pendingImageRequests.has(requestId)) {
        const timer = setTimeout(() => {
          const armed = pendingImageRequests.get(requestId);
          pendingImageRequests.delete(requestId);
          sendToHub({
            type: 'result',
            id: requestId,
            ok: false,
            code: 'IMAGE_NOT_GENERATED',
            message: 'The Gemini tab produced no downloadable image before the deadline.',
            ...imageTabMeta(armed)
          });
        }, DOWNLOAD_TIMEOUT_MS);
        pendingImageRequests.set(requestId, { timer, ...tabMeta });
      }
      return;
    }

    if (reply && reply.ok === false) {
      throw bridgeError(reply.code || 'CONTENT_ERROR', reply.message || 'The content script failed.');
    }

    sendToHub({
      type: 'result',
      id: requestId,
      ok: true,
      text: asString(reply?.text),
      ...(tabMeta.tabRecycled
        ? { tabRecycled: true, previousSessionKey: tabMeta.previousSessionKey ?? null }
        : {})
    });
  } catch (error) {
    const code = /** @type {any} */ (error)?.code || 'EXTENSION_ERROR';
    const text = asString(/** @type {any} */ (error)?.message) || 'The extension could not complete the request.';
    if (command === 'image') {
      const armed = pendingImageRequests.get(requestId);
      if (armed) {
        clearTimeout(armed.timer);
        pendingImageRequests.delete(requestId);
      }
    }
    sendToHub({
      type: 'result',
      id: requestId,
      ok: false,
      code,
      message: text,
      ...(tabMeta.tabRecycled
        ? { tabRecycled: true, previousSessionKey: tabMeta.previousSessionKey ?? null }
        : {})
    });
  } finally {
    if (typeof tabId === 'number') busyTabIds.delete(tabId);
  }
}

/**
 * @param {unknown} requestId
 */
async function handleCancel(requestId) {
  const id = asString(requestId);
  if (!id) return;
  const entry = pendingCommands.get(id);
  if (entry) {
    pendingCommands.delete(id);
    clearTimeout(entry.timer);
    entry.reject(bridgeError('CANCELLED', 'The outbound request was cancelled.'));
  }
  const imageEntry = pendingImageRequests.get(id);
  if (imageEntry) {
    clearTimeout(imageEntry.timer);
    pendingImageRequests.delete(id);
  }
  sendToHub({ type: 'result', id, ok: false, code: 'CANCELLED', message: 'Cancelled.' });
}

/* ------------------------------------------------------------------ *
 * Image persistence — chrome.downloads only, never base64
 * ------------------------------------------------------------------ */

/**
 * @param {number} downloadId
 * @returns {Promise<chrome.downloads.DownloadItem | null>}
 */
function waitForDownload(downloadId) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      chrome.downloads.onChanged.removeListener(onChanged);
    };

    const timer = setTimeout(() => {
      cleanup();
      reject(bridgeError('DOWNLOAD_TIMEOUT', 'The generated image did not finish downloading in time.'));
    }, DOWNLOAD_TIMEOUT_MS);

    /**
     * @param {chrome.downloads.DownloadDelta} delta
     */
    const onChanged = (delta) => {
      if (delta.id !== downloadId) return;
      const state = delta.state?.current;
      if (state === 'complete') {
        cleanup();
        chrome.downloads.search({ id: downloadId }, (items) => {
          resolve(items && items.length ? items[0] : null);
        });
      } else if (state === 'interrupted') {
        cleanup();
        reject(bridgeError('DOWNLOAD_INTERRUPTED', 'The generated image download was interrupted.'));
      }
    };

    chrome.downloads.onChanged.addListener(onChanged);
  });
}

/**
 * Persist a generated image and report back only the resolved local disk path.
 * @param {{ requestId: string, sessionKey: string, url: string, filename?: string }} input
 */
async function persistImage(input) {
  const sourceUrl = asString(input.url);

  if (!sourceUrl) throw bridgeError('IMAGE_URL_MISSING', 'No downloadable image URL was provided.');
  if (/^data:image\//i.test(sourceUrl)) {
    throw bridgeError(
      'IMAGE_BASE64_FORBIDDEN',
      'Base64 image payloads are refused; only http(s) sources are downloaded.'
    );
  }

  const extensionMatch = /\.(png|jpe?g|webp|gif)(?:\?|#|$)/i.exec(sourceUrl);
  const extension = extensionMatch ? extensionMatch[1].toLowerCase().replace('jpeg', 'jpg') : 'png';
  const filename = asString(input.filename) || `agy-out/${safeSlug(input.sessionKey)}-${Date.now()}.${extension}`;

  const downloadId = await chrome.downloads.download({
    url: sourceUrl,
    filename,
    conflictAction: 'uniquify',
    saveAs: false
  });
  if (typeof downloadId !== 'number') {
    throw bridgeError('DOWNLOAD_START_FAILED', 'chrome.downloads.download did not return a download id.');
  }

  const item = await waitForDownload(downloadId);
  const localPath = asString(item?.filename);
  if (!localPath) {
    throw bridgeError('LOCAL_PATH_MISSING', 'The download completed without a resolvable local path.');
  }

  return { localPath, downloadId };
}

/* ------------------------------------------------------------------ *
 * Runtime wiring
 * ------------------------------------------------------------------ */

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false;

  if (message.type === 'agy-out-result') {
    const requestId = asString(message.requestId);
    const entry = pendingCommands.get(requestId);
    if (entry) {
      pendingCommands.delete(requestId);
      clearTimeout(entry.timer);
      if (message.ok) {
        entry.resolve({ ok: true, text: message.text, localPath: message.localPath });
      } else {
        entry.reject(bridgeError(asString(message.code) || 'CONTENT_ERROR', asString(message.message)));
      }
    }
    sendResponse({ ok: true });
    return true;
  }

  if (message.type === 'agy-out-arm-native-download') {
    const requestId = asString(message.requestId);
    const sessionKey = asString(message.sessionKey) || 'default';
    if (!requestId) {
      sendResponse({ ok: false, code: 'REQUEST_ID_MISSING' });
      return true;
    }
    const timer = setTimeout(() => {
      const idx = armedNativeDownloads.findIndex((e) => e.requestId === requestId);
      if (idx !== -1) armedNativeDownloads.splice(idx, 1);
    }, DOWNLOAD_TIMEOUT_MS);
    armedNativeDownloads.push({ requestId, sessionKey, armedAt: Date.now(), timer });
    sendResponse({ ok: true, armed: true });
    return true;
  }

  if (message.type === 'agy-out-download') {
    const requestId = asString(message.requestId);
    persistImage({
      requestId,
      sessionKey: asString(message.sessionKey),
      url: asString(message.url),
      filename: asString(message.filename)
    })
      .then((result) => {
        const armed = pendingImageRequests.get(requestId);
        if (armed) {
          clearTimeout(armed.timer);
          pendingImageRequests.delete(requestId);
        }
        sendToHub({ type: 'result', id: requestId, ok: true, localPath: result.localPath, ...imageTabMeta(armed) });
        sendResponse({ ok: true, localPath: result.localPath });
      })
      .catch((error) => {
        const armed = pendingImageRequests.get(requestId);
        if (armed) {
          clearTimeout(armed.timer);
          pendingImageRequests.delete(requestId);
        }
        const code = error?.code || 'DOWNLOAD_FAILED';
        sendToHub({ type: 'result', id: requestId, ok: false, code, message: asString(error?.message) });
        sendResponse({ ok: false, code, message: asString(error?.message) });
      });
    return true;
  }

  if (message.type === 'agy-out-status') {
    void readConfig().then((cfg) => {
      sendResponse({
        connected: Boolean(socket && socket.readyState === WebSocket.OPEN),
        reconnectAttempt,
        port: cfg.port,
        hasToken: Boolean(cfg.token)
      });
    });
    return true;
  }

  if (message.type === 'agy-out-save-config') {
    const nextPort = Number(message.port);
    const port = Number.isInteger(nextPort) && nextPort > 0 && nextPort < 65536 ? nextPort : DEFAULT_HUB_PORT;
    const token = asString(message.token).trim();
    void chrome.storage.local
      .set({ agyOutHubPort: port, agyOutHubToken: token })
      .then(() => {
        sendResponse({ ok: true, port, hasToken: Boolean(token) });
      })
      .catch((error) => {
        sendResponse({ ok: false, message: asString(error?.message) || 'Failed to save config' });
      });
    return true;
  }

  return false;
});

chrome.downloads.onCreated.addListener((downloadItem) => {
  if (!downloadItem || typeof downloadItem.id !== 'number') return;
  if (armedNativeDownloads.length === 0) return;
  const entry = armedNativeDownloads.shift();
  if (!entry) return;
  clearTimeout(entry.timer);
  const { requestId } = entry;
  waitForDownload(downloadItem.id)
    .then((completed) => {
      const localPath = asString(completed?.filename);
      const armed = pendingImageRequests.get(requestId);
      if (armed) {
        clearTimeout(armed.timer);
        pendingImageRequests.delete(requestId);
      }
      if (!localPath) {
        sendToHub({
          type: 'result',
          id: requestId,
          ok: false,
          code: 'LOCAL_PATH_MISSING',
          message: 'The Gemini image download completed without a resolvable local path.',
          ...imageTabMeta(armed)
        });
        return;
      }
      sendToHub({ type: 'result', id: requestId, ok: true, localPath, ...imageTabMeta(armed) });
    })
    .catch((error) => {
      const armed = pendingImageRequests.get(requestId);
      if (armed) {
        clearTimeout(armed.timer);
        pendingImageRequests.delete(requestId);
      }
      const code = error?.code || 'DOWNLOAD_FAILED';
      sendToHub({ type: 'result', id: requestId, ok: false, code, message: asString(error?.message), ...imageTabMeta(armed) });
    });
});

chrome.runtime.onInstalled.addListener(() => {
  void connectHub();
});

chrome.runtime.onStartup.addListener(() => {
  void connectHub();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (!STORAGE_KEYS.some((key) => key in changes)) return;
  if (socket) {
    const stale = socket;
    socket = null;
    try {
      stale.close();
    } catch {
      /* ignore */
    }
  }
  reconnectAttempt = 0;
  void connectHub();
});

void connectHub();
