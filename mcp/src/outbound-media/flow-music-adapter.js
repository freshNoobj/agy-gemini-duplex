// SPDX-License-Identifier: GPL-3.0-or-later
// Upstream ISC attribution: Copyright (c) 2026 GTAI-1 (original flow-mcp); Copyright (c) 2026 Muntasir Malek (google_flow_on_antigravity). See LICENSES/ISC-flow-mcp.txt and NOTICE.
// Modified 2026-12-10 for agy-gemini-duplex: Channel 2 Flow Music adapter driving the public flowmusic.app UI over the shared isolated CDP browser with DLP guard, manual sign-in handling and Drive sync.
// Modified 2026-12-14 for agy-gemini-duplex: dedicated musicCdpPort resolution and strict maxCredits / max_credits spend-cap validation.
// @ts-check

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { sanitizeOutboundText } from '../core/dlp-guard.js';
import { resolveMediaOutputDir } from '../core/config.js';
import { appendUsageEntry } from '../core/usage-ledger.js';
import { CdpClient } from './cdp-client.js';
import { syncFileToDrive } from './gdrive-sync.js';

/** @typedef {{ homeDir: string, cdpPort?: number, musicCdpPort?: number, outputDir: string, driveFolder?: string, sendMode?: 'review'|'auto' }} MusicConfig */
/** @typedef {{ local_path?: string, drive_path?: string, synced?: boolean, warning?: string, code?: string }} DriveResult */

export const FLOW_MUSIC_URL = 'https://www.flowmusic.app';

const FORMATS = ['mp3', 'wav'];
const DEFAULT_MUSIC_CDP_PORT = 9333;

/**
 * Resolve the CDP port used for the Flow Music window.
 * Priority: explicit option, dedicated `musicCdpPort` config, shared `cdpPort`, then 9333.
 * A dedicated port keeps the music UI from fighting the Flow image/video tab for the
 * active tab on the shared browser.
 * @param {{ musicCdpPort?: number | string | null, config?: { musicCdpPort?: number | string | null, cdpPort?: number | string | null } | null }} [input]
 * @returns {number}
 */
export function resolveMusicCdpPort(input = {}) {
  const candidates = [input.musicCdpPort, input.config?.musicCdpPort, input.config?.cdpPort, DEFAULT_MUSIC_CDP_PORT];
  for (const candidate of candidates) {
    if (candidate === null || candidate === undefined || candidate === '') continue;
    const numeric = typeof candidate === 'number' ? candidate : Number(candidate);
    if (Number.isFinite(numeric) && numeric >= 1 && numeric <= 65535) return Math.trunc(numeric);
  }
  return DEFAULT_MUSIC_CDP_PORT;
}

/**
 * Strictly validate a caller-supplied `maxCredits` / `max_credits` cap.
 * Only a finite, non-negative number is accepted; NaN, Infinity, negatives and
 * non-numeric types are rejected instead of silently turning into an unlimited spend.
 * @param {any} raw
 * @returns {{ ok: true, value: number | null, explicit: boolean } | { ok: false, code: string, message: string, received: string }}
 */
function resolveMaxCredits(raw) {
  if (raw === undefined || raw === null) {
    return { ok: true, value: null, explicit: false };
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
    return {
      ok: false,
      code: 'INVALID_MAX_CREDITS',
      message: 'max_credits must be a finite, non-negative number (NaN, Infinity and negatives are rejected).',
      received: String(raw)
    };
  }
  return { ok: true, value: raw, explicit: true };
}

/**
 * Unwrap common CDP evaluate envelope shapes.
 * @param {any} value
 * @returns {any}
 */
function unwrap(value) {
  if (value && typeof value === 'object' && value.result && typeof value.result === 'object' && 'value' in value.result) {
    return value.result.value;
  }
  return value;
}

/**
 * @param {any} dl
 * @returns {{ ok: boolean, localPath: string | null, code?: string, message?: string }}
 */
function normalizeDownload(dl) {
  if (!dl) return { ok: false, localPath: null, code: 'DOWNLOAD_NO_RESULT', message: 'No download result was returned.' };
  const localPath = dl.localPath || dl.local_path || dl.path || dl.filePath || null;
  if (dl.ok === false || !localPath) {
    return {
      ok: false,
      localPath: null,
      code: dl.code || 'DOWNLOAD_FAILED',
      message: dl.message || dl.warning || 'The Flow Music download did not produce a local file.'
    };
  }
  return { ok: true, localPath };
}

const literal = (text) => JSON.stringify(String(text ?? ''));

const MUSIC_STATE_EXPR = String.raw`(() => {
  const txt = (el) => (el && el.textContent ? el.textContent : '').replace(/\s+/g, ' ').trim();
  const visible = (el) => !!(el && (el.offsetWidth || el.offsetHeight || el.getClientRects().length));
  const body = txt(document.body).slice(0, 20000);
  const url = location.href;
  const captcha = Boolean(document.querySelector('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], .g-recaptcha, #captcha')) ||
    /unusual traffic|not a robot|verify you are human|confirm you.re not a robot/i.test(body);
  // Locale-agnostic: the public UI follows the browser language (e.g. zh-CN shows "登录").
  const LOGIN_RE = /^(sign in|log in|login|continue with google|登录|登入|登錄)$/i;
  const loginCta = Array.from(document.querySelectorAll('button, a')).filter(visible)
    .some((el) => LOGIN_RE.test(txt(el)) || LOGIN_RE.test(el.getAttribute('aria-label') || ''));
  const signedIn = !loginCta && !/accounts\.google\.com|\/login|\/signin/i.test(url);
  const hasAudio = document.querySelectorAll('audio, audio[src], [data-track-id]').length > 0;
  const hasDownload = Array.from(document.querySelectorAll('button, a')).filter(visible)
    .some((el) => /download/i.test(txt(el)) || /download/i.test(el.getAttribute('aria-label') || '') || (el.tagName === 'A' && el.hasAttribute('download')));
  const docReady = document.readyState === 'complete';
  const promptReady = Array.from(document.querySelectorAll('textarea, [contenteditable="true"], .ProseMirror')).some(visible);
  return { url, signedIn, loginRequired: !signedIn, captcha, hasAudio, hasDownload, docReady, promptReady };
})()`;

const MUSIC_GENERATE_EXPR = String.raw`(async () => {
  const P = __PARAMS__;
  const txt = (el) => (el && el.textContent ? el.textContent : '').replace(/\s+/g, ' ').trim();
  const visible = (el) => !!(el && (el.offsetWidth || el.offsetHeight || el.getClientRects().length));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const boxes = Array.from(document.querySelectorAll('textarea, [contenteditable="true"], .ProseMirror, input[type="text"]')).filter(visible);
  const box = boxes.find((el) => el.tagName === 'TEXTAREA' && el.getAttribute('placeholder')) || boxes[0];
  if (!box) return { ok: false, code: 'PROMPT_BOX_NOT_FOUND' };
  box.focus();
  if (box.tagName === 'TEXTAREA' || box.tagName === 'INPUT') {
    const proto = box.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value');
    if (setter && setter.set) setter.set.call(box, P.prompt); else box.value = P.prompt;
  } else {
    try {
      const range = document.createRange();
      range.selectNodeContents(box);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand('insertText', false, P.prompt);
    } catch (e) {}
    if (!(box.innerText || '').trim()) box.textContent = P.prompt;
  }
  box.dispatchEvent(new Event('input', { bubbles: true }));
  box.dispatchEvent(new Event('change', { bubbles: true }));
  await sleep(300);
  if (P.instrumental) {
    const toggle = Array.from(document.querySelectorAll('input[type="checkbox"], [role="switch"], button')).filter(visible)
      .find((el) => /instrumental|no vocals|music only/i.test(txt(el)) || /instrumental/i.test(el.getAttribute('aria-label') || ''));
    if (toggle) {
      const checked = toggle.tagName === 'INPUT' ? toggle.checked : toggle.getAttribute('aria-checked') === 'true';
      if (!checked) toggle.click();
      await sleep(200);
    }
  }
  let gen = Array.from(document.querySelectorAll('button')).filter(visible)
    .find((b) => !b.disabled && /^(generate|create|make music|create music|generate music|create song|generate song|send|send message|submit|发送|生成|创作)$/i.test(txt(b) || b.getAttribute('aria-label') || ''));
  // Dec-2026 Producer · Side chat UI: the send button is an unlabeled circular arrow button
  // on the right side of the composer container next to the "Message Producer" input.
  if (!gen) {
    const scope = box.closest('form') || (box.parentElement && box.parentElement.parentElement) || document.body;
    const localBtns = Array.from(scope.querySelectorAll('button')).filter((b) => visible(b) && !b.disabled && b.getAttribute('aria-disabled') !== 'true');
    const submitBtn = localBtns.find((b) => b.getAttribute('type') === 'submit');
    if (submitBtn) {
      gen = submitBtn;
    } else {
      const boxRect = box.getBoundingClientRect();
      gen = localBtns
        .filter((b) => {
          const r = b.getBoundingClientRect();
          const label = (txt(b) + ' ' + (b.getAttribute('aria-label') || '')).toLowerCase();
          if (/attach|upload|add|mic|voice|record|plus|\+|菜单|语音|附件/.test(label)) return false;
          return r.left >= boxRect.left + boxRect.width * 0.4 && Math.abs((r.top + r.height / 2) - (boxRect.top + boxRect.height / 2)) <= Math.max(60, boxRect.height);
        })
        .sort((a, b) => b.getBoundingClientRect().left - a.getBoundingClientRect().left)[0] || null;
    }
  }
  if (!gen) return { ok: false, code: 'GENERATE_BUTTON_NOT_FOUND' };
  if (P.deferClick) {
    // Flow Music's Producer chat rejects synthetic .click() ("Something went wrong"); the caller performs a
    // browser-trusted CDP click at these coordinates instead.
    gen.scrollIntoView({ block: 'center' });
    const r = gen.getBoundingClientRect();
    return { ok: true, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  }
  gen.click();
  return { ok: true };
})()`;

const MUSIC_READY_EXPR = String.raw`(() => {
  const txt = (el) => (el && el.textContent ? el.textContent : '').replace(/\s+/g, ' ').trim();
  const visible = (el) => !!(el && (el.offsetWidth || el.offsetHeight || el.getClientRects().length));
  const body = txt(document.body).slice(0, 20000);
  const captcha = Boolean(document.querySelector('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], .g-recaptcha')) ||
    /unusual traffic|not a robot|verify you are human/i.test(body);
  const loginCta = Array.from(document.querySelectorAll('button, a')).filter(visible)
    .some((el) => /^(sign in|log in|login|continue with google|登录|登入|登錄)$/i.test(txt(el)));
  const error = Array.from(document.querySelectorAll('[role="alert"], .error, [class*="error"]')).filter(visible)
    .map(txt).filter(Boolean).join(' | ').slice(0, 600);
  const controls = Array.from(document.querySelectorAll('button, a')).filter(visible);
  // Dec-2026 Producer chat: a /session/ page is done when "Stop generating" is gone and a song card
  // ("More options for <title>") is present; failures render inline as "Something went wrong".
  const inSession = /\/session\//.test(location.pathname);
  const stopping = controls.some((el) => /stop generating|停止生成/i.test(el.getAttribute('aria-label') || txt(el)));
  const vw = window.innerWidth || 1280;
  const vh = window.innerHeight || 800;
  // Only count song cards inside the central chat thread (exclude right-hand library history and bottom player bar).
  const songMenus = controls.filter((el) => {
    const label = (el.getAttribute('aria-label') || el.getAttribute('title') || '').trim();
    if (!/^(more options for |更多选项|更多操作)/i.test(label)) return false;
    if (/player controls|settings|account|filter/i.test(label)) return false;
    const r = el.getBoundingClientRect();
    return r.top >= 0 && r.bottom <= vh - 80 && r.left < vw * 0.78;
  });
  const songTitles = songMenus
    .map((el) => (el.getAttribute('aria-label') || el.getAttribute('title') || '').replace(/^(more options for |更多选项[：:\s]*|更多操作[：:\s]*)/i, '').trim())
    .filter(Boolean);
  const sessionError = inSession && !stopping && /something went wrong|please try again/i.test(body);
  const legacyReady = controls.some((el) => /download|下载|下載/i.test(txt(el)) || /download|下载|下載/i.test(el.getAttribute('aria-label') || '') || (el.tagName === 'A' && el.hasAttribute('download')));
  const ready = !sessionError && (legacyReady || (inSession && !stopping && songMenus.length > 0));
  return {
    loginRequired: loginCta,
    captcha,
    error: sessionError ? 'Flow Music Producer reported: Something went wrong. Please try again.' :
      (/failed|couldn.t|unable|something went wrong|error/i.test(error) ? error : ''),
    ready,
    songCount: songMenus.length,
    songTitles,
    generating: stopping || /generating|composing|creating|writing|rendering|%|please wait|coming up/i.test(body)
  };
})()`;

// Trusted-click download path helpers (each returns viewport coordinates for CDP Input events).
const MUSIC_TRACK_MENU_EXPR = String.raw`(() => {
  const visible = (el) => !!(el && (el.offsetWidth || el.offsetHeight || el.getClientRects().length));
  const labelOf = (el) => (el.getAttribute('aria-label') || el.getAttribute('title') || '').trim();
  const isExcluded = (el, label) => {
    if (el.getAttribute('aria-haspopup') === 'dialog') return true;
    return /player controls|settings|account|filter|add audio|more actions|筛选|设置|播放器控制/i.test(label);
  };
  const buttons = Array.from(document.querySelectorAll('button[aria-label], button[title]')).filter(visible);
  const trackMenus = buttons.filter((el) => {
    const label = labelOf(el);
    if (!label || isExcluded(el, label)) return false;
    return /^(more options for |更多选项|更多操作)/i.test(label);
  });
  if (!trackMenus.length) return { ok: false, code: 'TRACK_MENU_NOT_FOUND' };
  const vw = window.innerWidth || 1280;
  const vh = window.innerHeight || 800;
  // Prefer the latest generated song card inside the central Producer chat thread,
  // excluding the bottom player bar (older playing song) and right-hand library sidebar.
  const chatMenus = trackMenus.filter((el) => {
    const r = el.getBoundingClientRect();
    return r.top >= 0 && r.bottom <= vh - 80 && r.left < vw * 0.78;
  });
  let m = chatMenus.length ? chatMenus[chatMenus.length - 1] : null;
  if (!m) {
    // Fallback: newest track at the top of the right-hand library list (excluding bottom player bar).
    const sidebarMenus = trackMenus
      .filter((el) => el.getBoundingClientRect().bottom <= vh - 80)
      .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
    m = sidebarMenus[0] || trackMenus[trackMenus.length - 1];
  }
  if (!m) return { ok: false, code: 'TRACK_MENU_NOT_FOUND' };
  m.scrollIntoView({ block: 'center' });
  const r = m.getBoundingClientRect();
  return { ok: true, title: labelOf(m).replace(/^(more options for |更多选项[：:\s]*|更多操作[：:\s]*)/i, '').trim(),
    x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
})()`;

const MUSIC_DL_SUBMENU_EXPR = String.raw`(() => {
  const visible = (el) => !!(el && (el.offsetWidth || el.offsetHeight || el.getClientRects().length));
  const candidates = Array.from(document.querySelectorAll('[role="menuitem"], [role="menu"] button, [data-radix-collection-item]')).filter(visible);
  const item = candidates.find((el) => /(\bdownload\b|下载|下載)/i.test((el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim()));
  if (!item) return { ok: false, code: 'DOWNLOAD_MENU_ITEM_MISSING' };
  const r = item.getBoundingClientRect();
  return { ok: true, left: Math.round(r.left + 4), x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
})()`;

const MUSIC_FORMAT_ITEM_EXPR = String.raw`(() => {
  const P = __PARAMS__;
  const visible = (el) => !!(el && (el.offsetWidth || el.offsetHeight || el.getClientRects().length));
  const re = new RegExp('^' + P.format + '$|\\b' + P.format + '\\b', 'i');
  const candidates = Array.from(document.querySelectorAll('[role="menuitem"], [role="menu"] button, [data-radix-collection-item]')).filter(visible);
  const item = candidates.find((el) => re.test((el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim()));
  if (!item) return { ok: false, code: 'FORMAT_MENU_ITEM_MISSING' };
  const r = item.getBoundingClientRect();
  // Trigger DOM click while pointer stays safely over the parent "Download" item so Radix never closes the submenu.
  try { item.click(); } catch (e) {}
  return { ok: true, clicked: true, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
})()`;

const MUSIC_DOWNLOAD_EXPR = String.raw`(() => {
  const P = __PARAMS__;
  const txt = (el) => (el && el.textContent ? el.textContent : '').replace(/\s+/g, ' ').trim();
  const visible = (el) => !!(el && (el.offsetWidth || el.offsetHeight || el.getClientRects().length));
  const controls = Array.from(document.querySelectorAll('button, a')).filter(visible);
  let target = controls.find((el) => /^(download\b|下载|下載)/i.test(txt(el)) || /^(download\b|下载|下載)/i.test(el.getAttribute('aria-label') || ''));
  if (!target) {
    const more = controls.find((el) => /more|options|menu|更多选项|更多操作/i.test(el.getAttribute('aria-label') || el.getAttribute('title') || ''));
    if (more) {
      more.click();
      const items = Array.from(document.querySelectorAll('[role="menuitem"], .menu button, .dropdown button')).filter(visible);
      target = items.find((el) => /download|下载|下載/i.test(txt(el)));
    }
  }
  if (!target) return { ok: false, code: 'DOWNLOAD_CONTROL_NOT_FOUND' };
  target.click();
  const formatItem = Array.from(document.querySelectorAll('[role="menuitem"], .menu button, .dropdown button, button, a')).filter(visible)
    .find((el) => new RegExp('\\b' + P.format + '\\b', 'i').test(txt(el)));
  if (formatItem) formatItem.click();
  return { ok: true };
})()`;

export class FlowMusicAdapter {
  /**
   * @param {{ config: MusicConfig, cdpClient?: any, driveSync?: Function, musicCdpPort?: number, creditQuoter?: () => number | null | Promise<number | null> }} deps
   */
  constructor({ config, cdpClient, driveSync, musicCdpPort, creditQuoter } = /** @type {any} */ ({})) {
    if (!config || !config.homeDir) throw new Error('FlowMusicAdapter requires config.homeDir');
    this.config = config;
    /** Dedicated music CDP port (option > config.musicCdpPort > config.cdpPort > 9333). */
    this.musicCdpPort = resolveMusicCdpPort({ musicCdpPort, config });
    this.creditQuoter = typeof creditQuoter === 'function' ? creditQuoter : null;
    this.cdpClient = cdpClient || new CdpClient({
      port: this.musicCdpPort,
      profileDir: path.join(config.homeDir, 'cdp-profile'),
      downloadDir: config.outputDir
    });
    this.driveSync = typeof driveSync === 'function' ? driveSync : syncFileToDrive;
    /** @type {Map<string, any>} */
    this.jobs = new Map();
  }

  /**
   * Best-effort credit quote for the pending request. Returns null when the caller did not
   * wire a quoter, in which case an explicit cap cannot be verified (and stays advisory).
   * @returns {Promise<number | null>}
   */
  async _quoteCredits() {
    if (typeof this.creditQuoter !== 'function') return null;
    try {
      const quoted = await this.creditQuoter();
      if (quoted === null || quoted === undefined) return null;
      const value = typeof quoted === 'number' ? quoted : Number(quoted);
      return Number.isFinite(value) ? value : null;
    } catch {
      return null;
    }
  }

  /**
   * @param {string} expr
   * @param {any} [opts]
   * @returns {Promise<any>}
   */
  async _eval(expr, opts) {
    try {
      return unwrap(await this.cdpClient.evaluate(expr, opts || { awaitPromise: true }));
    } catch (err) {
      return { __error: err instanceof Error ? err.message : String(err) };
    }
  }

  async _bringToFront() {
    // Silent background mode by default: never steal OS window/mouse focus unless explicitly opted in.
    if (!this.config || this.config.bringToFront !== true) return;
    if (typeof this.cdpClient.send !== 'function') return;
    try { await this.cdpClient.send('Page.bringToFront'); } catch { /* best effort */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }

  /**
   * Song card "More options" -> hover "Download" (Radix submenu opens on pointer move) -> click MP3/WAV,
   * all with browser-trusted CDP input events and bounded retries for transient menu/focus glitches.
   * @param {'mp3'|'wav'} format
   * @param {any} job
   * @param {{ maxAttempts?: number }} [opts]
   */
  async _trustedDownload(format, job, { maxAttempts = 3 } = {}) {
    const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const attempts = Math.max(1, Number(maxAttempts) || 3);
    let lastError = null;

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        await this._bringToFront();
        await this._eval(`(() => { try { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); } catch (e) {} return true; })()`);
        await pause(250);
        const menu = await this._eval(MUSIC_TRACK_MENU_EXPR);
        if (!menu || menu.ok !== true) throw new Error((menu && (menu.code || menu.__error)) || 'TRACK_MENU_NOT_FOUND');
        if (job && menu.title) job.title = menu.title;
        await this.cdpClient.clickAt(menu.x, menu.y);
        await pause(700);
        const sub = await this._eval(MUSIC_DL_SUBMENU_EXPR);
        if (!sub || sub.ok !== true) throw new Error((sub && (sub.code || sub.__error)) || 'DOWNLOAD_MENU_ITEM_MISSING');
        for (let i = 0; i <= 6; i += 1) {
          await this.cdpClient.moveMouse(sub.left + ((sub.x - sub.left) * i) / 6, sub.y);
          await pause(80);
        }
        await pause(750);
        const item = await this._eval(MUSIC_FORMAT_ITEM_EXPR.replace('__PARAMS__', JSON.stringify({ format })));
        if (!item || item.ok !== true) throw new Error((item && (item.code || item.__error)) || 'FORMAT_MENU_ITEM_MISSING');
        if (item.clicked !== true) {
          await this.cdpClient.moveMouse(item.x, item.y);
          await pause(150);
          await this.cdpClient.clickAt(item.x, item.y);
        }
        return;
      } catch (err) {
        lastError = err;
        await this._eval(`(() => { try { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); } catch (e) {} return true; })()`);
        if (attempt < attempts) await pause(500);
      }
    }
    throw lastError || new Error('DOWNLOAD_FAILED');
  }

  /**
   * @param {{ autoLaunch?: boolean }} [opts]
   * @returns {Promise<boolean>}
   */
  async _connect(opts = {}) {
    const cdp = this.cdpClient;
    try {
      if (typeof cdp.isConnected === 'function' && cdp.isConnected()) return true;
    } catch { /* fall through */ }
    try {
      await cdp.connect({
        targetUrlPattern: 'flowmusic.app',
        preferUrlPattern: '/session/',
        startUrl: FLOW_MUSIC_URL,
        autoLaunch: opts.autoLaunch === true
      });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * @returns {Promise<any>}
   */
  async status() {
    const connected = await this._connect({ autoLaunch: false });
    if (!connected) {
      return {
        ok: true,
        connected: false,
        signedIn: false,
        manualActionRequired: true,
        url: FLOW_MUSIC_URL,
        message: 'Flow Music browser is not connected on the shared CDP port. Open the isolated media window and sign in.'
      };
    }
    const state = await this._eval(MUSIC_STATE_EXPR);
    if (!state || state.__error) {
      return { ok: false, connected: true, signedIn: false, code: 'STATE_READ_FAILED', message: (state && state.__error) || 'Could not read the Flow Music page.' };
    }
    if (state.captcha) {
      return {
        ok: true, connected: true, signedIn: false, code: 'CAPTCHA_DETECTED', manualActionRequired: true,
        url: state.url, message: 'Flow Music is showing a CAPTCHA. Solve it manually in the isolated window; no bypass is attempted.'
      };
    }
    if (state.loginRequired) {
      return {
        ok: true, connected: true, signedIn: false, code: 'LOGIN_REQUIRED', manualActionRequired: true,
        url: state.url, message: 'Sign in to Flow Music in the isolated media window, then retry.'
      };
    }
    return { ok: true, connected: true, signedIn: true, url: state.url, hasAudio: Boolean(state.hasAudio), hasDownload: Boolean(state.hasDownload) };
  }

  /**
   * @param {{ prompt: string, format?: 'mp3'|'wav', instrumental?: boolean, outputDir?: string, syncToDrive?: boolean, driveFolder?: string, workspaceRoot?: string, sendMode?: 'review'|'auto', timeoutMs?: number, maxCredits?: number, max_credits?: number }} params
   * @returns {Promise<any>}
   */
  async generate({ prompt, format = 'mp3', instrumental = false, outputDir, syncToDrive = false, driveFolder, workspaceRoot, sendMode, timeoutMs = 180000, maxCredits, max_credits } = /** @type {any} */ ({})) {
    if (!FORMATS.includes(format)) {
      return { ok: false, code: 'INVALID_FORMAT', message: `format must be one of ${FORMATS.join(', ')}.` };
    }
    if (typeof prompt !== 'string' || !prompt.trim()) {
      return { ok: false, code: 'PROMPT_REQUIRED', message: 'A non-empty prompt is required.' };
    }

    // Spend caps are validated before any CDP/browser work so a bad cap can never burn credits.
    const creditCap = resolveMaxCredits(maxCredits !== undefined ? maxCredits : max_credits);
    if (!creditCap.ok) {
      return { ok: false, code: creditCap.code, message: creditCap.message, received: creditCap.received };
    }
    let quotedCredits = null;
    if (creditCap.explicit) {
      const capValue = typeof creditCap.value === 'number' ? creditCap.value : 0;
      quotedCredits = await this._quoteCredits();
      if (Number.isFinite(quotedCredits) && quotedCredits > capValue) {
        return {
          ok: false,
          code: 'CREDIT_LIMIT_EXCEEDED',
          quotedCredits,
          maxCredits: capValue,
          message: `This request would use ${quotedCredits} credits, which exceeds max_credits=${capValue}.`
        };
      }
    }

    const dlp = sanitizeOutboundText(prompt, {
      mode: sendMode || (this.config && this.config.sendMode) || 'review',
      workspaceRoot
    });
    if (dlp.blocked) {
      return { ok: false, code: 'DLP_BLOCKED', blockReason: dlp.blockReason, findings: dlp.findings };
    }
    const cleanPrompt = dlp.sanitizedText.replace(/\s*\n+\s*/g, ' ').trim();

    const outDir = resolveMediaOutputDir('music', this.config, { outputDir, workspaceRoot });
    try { fs.mkdirSync(outDir, { recursive: true }); } catch { /* noop */ }

    if (!(await this._connect({ autoLaunch: true }))) {
      return {
        ok: false,
        code: 'CDP_NOT_CONNECTED',
        manualActionRequired: true,
        message: 'Flow Music browser is not connected. Open the isolated media window and sign in, then retry.'
      };
    }

    await (async () => {
      try {
        const state = await this._eval(MUSIC_STATE_EXPR);
        // Always start from the home composer so each job opens a fresh Producer session; an existing
        // /session/ page already contains older song cards that would be mistaken for the new track.
        const onHome = state && typeof state.url === 'string' && /^https:\/\/www\.flowmusic\.app\/?(\?.*)?$/i.test(state.url);
        if (!onHome) await this.cdpClient.navigate(FLOW_MUSIC_URL);
      } catch { /* continue; the checks below report the real state */ }
    })();

    // A freshly created/navigated tab is still hydrating; wait until the SPA renders its prompt box
    // (or shows a login/CAPTCHA wall) before inspecting it. `promptReady === undefined` means legacy state.
    let state = await this._eval(MUSIC_STATE_EXPR);
    const hydrateDeadline = Date.now() + 20000;
    while (state && !state.__error && !state.captcha && !state.loginRequired &&
      (state.docReady === false || state.promptReady === false) && Date.now() < hydrateDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      state = await this._eval(MUSIC_STATE_EXPR);
    }
    if (!state || state.__error) {
      return { ok: false, code: 'STATE_READ_FAILED', message: (state && state.__error) || 'Could not inspect the Flow Music page.' };
    }
    if (state.captcha) {
      return {
        ok: false, code: 'CAPTCHA_DETECTED', manualActionRequired: true,
        message: 'Flow Music is showing a CAPTCHA. Solve it manually in the isolated window; no bypass is attempted.'
      };
    }
    if (state.loginRequired) {
      return {
        ok: false, code: 'LOGIN_REQUIRED', manualActionRequired: true,
        message: 'Sign in to Flow Music in the isolated media window, then retry. No login bypass is attempted.'
      };
    }

    // Snapshot how many song cards and titles already exist in this chat thread before submitting
    // so an older song on a reused /session/ page is never mistaken for the new generation.
    const baselineCheck = await this._eval(MUSIC_READY_EXPR);
    const baselineSongCount = baselineCheck && typeof baselineCheck.songCount === 'number'
      ? baselineCheck.songCount
      : null;
    const baselineTitles = new Set(
      baselineCheck && Array.isArray(baselineCheck.songTitles) ? baselineCheck.songTitles : []
    );

    const canTrustedClick = typeof this.cdpClient.clickAt === 'function';
    const filled = await this._eval(MUSIC_GENERATE_EXPR.replace('__PARAMS__', JSON.stringify({
      prompt: cleanPrompt,
      instrumental: Boolean(instrumental),
      format,
      deferClick: canTrustedClick
    })), { awaitPromise: true });
    if (!filled || filled.ok !== true) {
      return {
        ok: false,
        code: (filled && (filled.code || filled.__error)) || 'GENERATE_FAILED',
        message: 'Flow Music did not accept the prompt or its Generate button was unavailable.'
      };
    }
    if (canTrustedClick && Number.isFinite(filled.x) && Number.isFinite(filled.y)) {
      await this._bringToFront();
      await this.cdpClient.clickAt(filled.x, filled.y);
    }

    const jobId = `flowmusic-${format}-${randomUUID()}`;
    /** @type {any} */
    const job = {
      id: jobId,
      format,
      status: 'generating',
      prompt: cleanPrompt,
      instrumental: Boolean(instrumental),
      outputDir: outDir,
      syncToDrive: Boolean(syncToDrive),
      driveFolder: driveFolder || this.config.driveFolder || '',
      quotedCredits: Number.isFinite(quotedCredits) ? quotedCredits : 0,
      createdAt: Date.now()
    };
    this.jobs.set(jobId, job);

    const deadline = Date.now() + Math.max(5000, Number(timeoutMs) || 180000);
    let ready = false;
    let last = null;
    while (Date.now() < deadline) {
      const s = await this._eval(MUSIC_READY_EXPR);
      if (s && !s.__error) {
        last = s;
        if (s.captcha) {
          job.status = 'captcha';
          return { ok: false, job_id: job.id, code: 'CAPTCHA_DETECTED', manualActionRequired: true, message: 'CAPTCHA detected while waiting for the track; solve it manually and retry the download.' };
        }
        if (s.loginRequired) {
          job.status = 'login_required';
          return { ok: false, job_id: job.id, code: 'LOGIN_REQUIRED', manualActionRequired: true, message: 'Flow Music signed out while generating; sign in again in the isolated window.' };
        }
        if (s.error) {
          job.status = 'failed';
          return { ok: false, job_id: job.id, code: 'GENERATION_FAILED', message: s.error };
        }
        const currentTitles = Array.isArray(s.songTitles) ? s.songTitles : [];
        const freshTitle = currentTitles.find((t) => !baselineTitles.has(t)) || null;
        const hasFreshTrack = baselineSongCount !== null && typeof s.songCount === 'number'
          ? (!s.generating && (Boolean(freshTitle) || s.songCount > baselineSongCount))
          : Boolean(s.ready);
        if (hasFreshTrack) {
          if (freshTitle) job.title = freshTitle;
          ready = true;
          break;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }

    if (!ready) {
      job.status = 'timeout';
      return {
        ok: false,
        job_id: job.id,
        code: 'WAIT_TIMEOUT',
        message: `Flow Music did not produce a downloadable track within ${timeoutMs}ms.`,
        generating: Boolean(last && last.generating)
      };
    }

    return this._downloadAndFinalize({
      format,
      outDir,
      timeoutMs,
      job,
      redactedCount: dlp.redactedCount
    });
  }

  /**
   * Download the latest generated track directly from the currently open Flow Music session tab
   * without navigating back to the home composer.
   * @param {{ format?: 'mp3'|'wav', outputDir?: string, syncToDrive?: boolean, driveFolder?: string, workspaceRoot?: string, timeoutMs?: number }} [params]
   * @returns {Promise<any>}
   */
  async downloadExisting({ format = 'mp3', outputDir, syncToDrive = false, driveFolder, workspaceRoot, timeoutMs = 180000 } = /** @type {any} */ ({})) {
    if (!FORMATS.includes(format)) {
      return { ok: false, code: 'INVALID_FORMAT', message: `format must be one of ${FORMATS.join(', ')}.` };
    }
    const outDir = resolveMediaOutputDir('music', this.config, { outputDir, workspaceRoot });
    try { fs.mkdirSync(outDir, { recursive: true }); } catch { /* noop */ }

    if (!(await this._connect({ autoLaunch: false }))) {
      return {
        ok: false,
        code: 'CDP_NOT_CONNECTED',
        manualActionRequired: true,
        message: 'Flow Music browser is not connected. Open the isolated media window and sign in, then retry.'
      };
    }

    const state = await this._eval(MUSIC_STATE_EXPR);
    if (!state || state.__error) {
      return { ok: false, code: 'STATE_READ_FAILED', message: (state && state.__error) || 'Could not inspect the Flow Music page.' };
    }
    if (state.captcha) {
      return {
        ok: false, code: 'CAPTCHA_DETECTED', manualActionRequired: true,
        message: 'Flow Music is showing a CAPTCHA. Solve it manually in the isolated window; no bypass is attempted.'
      };
    }
    if (state.loginRequired) {
      return {
        ok: false, code: 'LOGIN_REQUIRED', manualActionRequired: true,
        message: 'Sign in to Flow Music in the isolated media window, then retry. No login bypass is attempted.'
      };
    }

    const s = await this._eval(MUSIC_READY_EXPR);
    if (s && !s.__error) {
      if (s.captcha) {
        return { ok: false, code: 'CAPTCHA_DETECTED', manualActionRequired: true, message: 'CAPTCHA detected on the Flow Music page; solve it manually and retry the download.' };
      }
      if (s.loginRequired) {
        return { ok: false, code: 'LOGIN_REQUIRED', manualActionRequired: true, message: 'Flow Music signed out; sign in again in the isolated window.' };
      }
      if (s.error) {
        return { ok: false, code: 'GENERATION_FAILED', message: s.error };
      }
      if (!s.ready) {
        return {
          ok: false,
          code: 'TRACK_NOT_READY',
          generating: Boolean(s.generating),
          message: 'No completed downloadable track was found on the current Flow Music tab.'
        };
      }
    }

    const jobId = `flowmusic-${format}-${randomUUID()}`;
    /** @type {any} */
    const job = {
      id: jobId,
      format,
      status: 'downloading',
      prompt: '',
      instrumental: false,
      outputDir: outDir,
      syncToDrive: Boolean(syncToDrive),
      driveFolder: driveFolder || this.config.driveFolder || '',
      quotedCredits: 0,
      createdAt: Date.now()
    };
    this.jobs.set(jobId, job);

    return this._downloadAndFinalize({
      format,
      outDir,
      timeoutMs,
      job,
      redactedCount: 0
    });
  }

  /**
   * @param {{ format: 'mp3'|'wav', outDir: string, timeoutMs: number, job: any, redactedCount?: number }} params
   * @returns {Promise<any>}
   */
  async _downloadAndFinalize({ format, outDir, timeoutMs, job, redactedCount = 0 }) {
    // Snapshot how many song cards and titles already exist in this chat thread before submitting
    // so an older song on a reused /session/ page is never mistaken for the new generation.
    const baselineCheck = await this._eval(MUSIC_READY_EXPR);
    const baselineSongCount = baselineCheck && typeof baselineCheck.songCount === 'number'
      ? baselineCheck.songCount
      : null;
    const baselineTitles = new Set(
      baselineCheck && Array.isArray(baselineCheck.songTitles) ? baselineCheck.songTitles : []
    );

    const canTrustedClick = typeof this.cdpClient.clickAt === 'function';
    try { await this.cdpClient.setDownloadBehavior(outDir); } catch { /* noop */ }

    let dl;
    try {
      dl = await this.cdpClient.waitForDownload({
        downloadDir: outDir,
        timeoutMs: Math.max(30000, Number(timeoutMs) || 180000),
        stallTimeoutMs: 90000,
        triggerFn: async () => {
          if (canTrustedClick && typeof this.cdpClient.moveMouse === 'function') {
            await this._trustedDownload(format, job);
            return;
          }
          const res = await this._eval(MUSIC_DOWNLOAD_EXPR.replace('__PARAMS__', JSON.stringify({ format })));
          if (!res || res.ok !== true) {
            throw new Error((res && (res.code || res.__error)) || 'Flow Music download trigger failed');
          }
        }
      });
    } catch (err) {
      job.status = 'download_failed';
      return {
        ok: false,
        job_id: job.id,
        code: 'DOWNLOAD_FAILED',
        message: err instanceof Error ? err.message : String(err),
        manualActionRequired: false
      };
    }

    const normalized = normalizeDownload(dl);
    if (!normalized.ok || !normalized.localPath) {
      job.status = 'download_failed';
      return { ok: false, job_id: job.id, code: normalized.code || 'DOWNLOAD_FAILED', message: normalized.message };
    }

    let finalPath = normalized.localPath;
    const ext = path.extname(finalPath).toLowerCase();
    if (ext !== `.${format}`) {
      const target = path.join(outDir, `${path.basename(finalPath, ext)}.${format}`);
      try {
        if (path.resolve(target) !== path.resolve(finalPath)) fs.renameSync(finalPath, target);
        finalPath = target;
      } catch { /* keep the downloaded name if the rename is not possible */ }
    }

    let drivePath = null;
    let driveWarning;
    let driveCode;
    if (job.syncToDrive) {
      try {
        const synced = /** @type {DriveResult} */ (await this.driveSync({ localPath: finalPath, driveFolder: job.driveFolder }));
        drivePath = (synced && (synced.drive_path || synced.drivePath)) || null;
        if (synced && synced.warning) driveWarning = synced.warning;
        // A degraded Drive result (e.g. GDRIVE_REMOTE_ID_UNPARSED) must stay visible: the
        // local file is fine but no verifiable Drive location exists yet.
        driveCode = (synced && /** @type {any} */ (synced).code) || undefined;
      } catch (err) {
        driveWarning = err instanceof Error ? err.message : String(err);
      }
    }

    job.status = 'downloaded';
    job.localPath = finalPath;
    job.drivePath = drivePath;

    // 0-token-tax local ledger: silent append-only record, never returned in the MCP payload.
    appendUsageEntry(
      {
        channel: 2,
        artifacts: 1,
        creditsSpent: Number.isFinite(Number(job.quotedCredits)) ? Number(job.quotedCredits) : 0,
        base64AvoidedCount: 1,
        tool: 'duplex_music_generate',
        format
      },
      { homeDir: this.config?.homeDir }
    );

    const result = /** @type {any} */ ({
      ok: true,
      job_id: job.id,
      format,
      local_path: finalPath,
      drive_path: drivePath,
      redactedCount
    });
    if (job.title) result.title = job.title;
    if (driveWarning) result.drive_warning = driveWarning;
    if (driveCode) result.drive_code = driveCode;
    return result;
  }
}

export default FlowMusicAdapter;
