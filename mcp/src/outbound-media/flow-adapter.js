// SPDX-License-Identifier: GPL-3.0-or-later
// Upstream ISC attribution: Copyright (c) 2026 GTAI-1 (original flow-mcp); Copyright (c) 2026 Muntasir Malek (google_flow_on_antigravity). See LICENSES/ISC-flow-mcp.txt and NOTICE.
// Modified 2026-12-10 for agy-gemini-duplex: Channel 2 Google Flow adapter driving the public web UI over CDP with DLP guard, credit cap, download circuit breaker, aspect ratio/reference/frame controls, tile listing, GIF conversion and Drive sync.
// Modified 2026-12-14: precise artifact targeting via pre-submit tile-id baseline diffing, strict max_credits / credit-quote / model-selection hard gates.
// @ts-check

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { sanitizeOutboundText } from '../core/dlp-guard.js';
import { resolveMediaOutputDir } from '../core/config.js';
import { CdpClient } from './cdp-client.js';
import { convertVideoToGif, extractLastFrame } from './ffmpeg-gif.js';
import { syncFileToDrive } from './gdrive-sync.js';
import { appendUsageEntry } from '../core/usage-ledger.js';

/** @typedef {{ homeDir: string, cdpPort?: number, outputDir: string, driveFolder?: string, sendMode?: 'review'|'auto' }} FlowConfig */
/** @typedef {{ ok: boolean, local_path?: string, code?: string, message?: string, warning?: string }} GifResult */
/** @typedef {{ local_path?: string, drive_path?: string, synced?: boolean, warning?: string }} DriveResult */

export const FLOW_BASE_URL = 'https://flow.google.com/?hl=en';

const MAX_DOWNLOAD_FAILURES = 4;
const RELOAD_THRESHOLD = 2;
const MAX_REFERENCE_IMAGES = 10;
const DEFAULT_MAX_CREDITS = 100;

const KINDS = ['image', 'video', 'gif'];
const ALLOWED_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.avif']);
const SENSITIVE_FILE_RE = /(?:^|[\\/])(?:\.env(?:\..*)?|id_rsa|id_ed25519|credentials\.json|.*\.(?:pem|key|p12|pfx))$/i;

/**
 * Validate a local image path for reference / frame upload.
 * @param {string} rawPath
 * @param {string} label
 * @returns {{ ok: true, path: string } | { ok: false, code: string, message: string }}
 */
function validateLocalImagePath(rawPath, label) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    return { ok: false, code: 'INVALID_IMAGE_PATH', message: `${label} must be a non-empty file path.` };
  }
  if (/[\r\n\u0000]/.test(rawPath)) {
    return { ok: false, code: 'INVALID_IMAGE_PATH', message: `${label} must not contain control characters.` };
  }
  const resolved = path.resolve(rawPath.trim());
  if (SENSITIVE_FILE_RE.test(resolved)) {
    return { ok: false, code: 'SENSITIVE_IMAGE_PATH', message: `Refusing to upload sensitive file for ${label}.` };
  }
  const ext = path.extname(resolved).toLowerCase();
  if (!ALLOWED_IMAGE_EXTS.has(ext)) {
    return {
      ok: false,
      code: 'UNSUPPORTED_IMAGE_FORMAT',
      message: `${label} must be an image file (${Array.from(ALLOWED_IMAGE_EXTS).join(', ')}).`
    };
  }
  let stat = null;
  try {
    stat = fs.statSync(resolved);
  } catch {
    stat = null;
  }
  if (!stat || !stat.isFile()) {
    return { ok: false, code: 'IMAGE_NOT_FOUND', message: `${label} file not found: ${resolved}` };
  }
  return { ok: true, path: resolved };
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
 * Detect real file extension from magic bytes when Chrome's allowAndName writes bare UUID filenames.
 * @param {string} filePath
 * @returns {string}
 */
function ensureMagicExtension(filePath) {
  if (!filePath || path.extname(filePath)) return filePath;
  try {
    const fd = fs.openSync(filePath, 'r');
    const head = Buffer.alloc(12);
    try {
      fs.readSync(fd, head, 0, 12, 0);
    } finally {
      fs.closeSync(fd);
    }
    let ext = '';
    if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) ext = '.jpeg';
    else if (head[0] === 0x89 && head.subarray(1, 4).toString('latin1') === 'PNG') ext = '.png';
    else if (head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP') ext = '.webp';
    else if (head.subarray(4, 8).toString('latin1') === 'ftyp') ext = '.mp4';
    else if (head.subarray(0, 4).toString('latin1') === 'GIF8') ext = '.gif';
    else if (head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04) ext = '.zip';
    if (!ext) return filePath;
    const target = `${filePath}${ext}`;
    fs.renameSync(filePath, target);
    return target;
  } catch {
    return filePath;
  }
}

/**
 * Normalize a `waitForDownload` result across sibling implementations.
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
      message: dl.message || dl.warning || 'The Flow download did not produce a local file.'
    };
  }
  return { ok: true, localPath };
}

/**
 * Strictly validate a caller-supplied `max_credits` / `maxCredits` cap.
 * Only a finite, non-negative number is accepted; NaN, Infinity, negatives and
 * non-numeric types are rejected instead of silently becoming a free-for-all.
 * @param {any} raw
 * @returns {{ ok: true, value: number, explicit: boolean } | { ok: false, code: string, message: string, received: string }}
 */
function resolveMaxCredits(raw) {
  if (raw === undefined || raw === null) {
    return { ok: true, value: DEFAULT_MAX_CREDITS, explicit: false };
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
 * Normalize the UI configure step's selection failures. Newer expressions report
 * `selectionFailures`; older/mocked payloads only carry `warnings`, so derive from both.
 * @param {any} configured
 * @returns {string[]}
 */
function selectionFailuresOf(configured) {
  if (configured && Array.isArray(configured.selectionFailures) && configured.selectionFailures.length > 0) {
    return configured.selectionFailures.map((item) => String(item));
  }
  const warnings = configured && Array.isArray(configured.warnings) ? configured.warnings : [];
  /** @type {string[]} */
  const derived = [];
  if (warnings.some((w) => /model option not found/i.test(String(w)))) derived.push('model');
  if (warnings.some((w) => /mode option not found/i.test(String(w)))) derived.push('mode');
  return derived;
}

/**
 * Convert a DOM string into a safely embeddable JS literal (prevents expression injection).
 * @param {string} text
 * @returns {string}
 */
const literal = (text) => JSON.stringify(String(text ?? ''));

const FLOW_STATE_EXPR = String.raw`(() => {
  const txt = (el) => (el && el.textContent ? el.textContent : '').replace(/\s+/g, ' ').trim();
  const q = (sel) => document.querySelector(sel);
  const body = txt(document.body).slice(0, 20000);
  const url = location.href;
  const lang = (document.documentElement.getAttribute('lang') || '').toLowerCase();
  const isRealCaptchaEl = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect ? el.getBoundingClientRect() : { width: 0, height: 0 };
    const vis = r.width > 0 && r.height > 0;
    if (!vis) return false;
    if (el.closest && el.closest('.grecaptcha-badge')) return false;
    const src = (el.getAttribute && el.getAttribute('src')) || '';
    if (/recaptcha/i.test(src) && (/[?&]size=invisible\b/i.test(src) || /\/anchor\b/i.test(src) && r.height <= 70 && r.width <= 270)) {
      return false;
    }
    return true;
  };
  const captcha = Array.from(document.querySelectorAll('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], .g-recaptcha, #captcha')).some(isRealCaptchaEl) ||
    /unusual traffic|not a robot|verify you are human|confirm you.re not a robot/i.test(body);
  const signedIn = !/accounts\.google\.com|\/signin/i.test(url) && !/\bSign in\b|^(?:登录|登入|登錄)$/m.test(body.slice(0, 4000));
  const loginRequired = !signedIn;
  let credits = null;
  const candidates = Array.from(document.querySelectorAll('.credit-cost-label, [class*="credit"], a, button, span'));
  for (const el of candidates) {
    if (!el || !el.offsetWidth && !el.offsetHeight && !el.getClientRects().length) continue;
    const t = txt(el);
    if (t.length > 80) continue;
    const m = /(\d[\d,]*)\s*(?:个)?(?:Google Flow\s+)?(?:credits?\b|积分|點數|点数)/i.exec(t);
    if (m) { credits = Number(m[1].replace(/,/g, '')); break; }
  }
  const tiles = Array.from(document.querySelectorAll('flow-grid-tile-container'));
  const mediaCount = document.querySelectorAll('flow-grid-tile-container [data-media-id], flow-grid-tile-container video, flow-grid-tile-container img').length;
  const errorText = txt(q('flow-error-tile')) || '';
  const snack = Array.from(document.querySelectorAll('[role="alert"], .mat-mdc-snack-bar-label, .cdk-overlay-container [role="status"]'))
    .map(txt).filter(Boolean).join(' | ').slice(0, 600);
  const docReady = document.readyState === 'complete';
  const interactiveReady = Boolean(q('.ProseMirror')) || document.querySelectorAll('button, a[href*="/project/"]').length > 0;
  // Support both English and Chinese Flow UIs natively so Chinese-locale accounts do not loop on ?hl=en redirects.
  const localeOk = /(?:[?&]hl=(?:en|zh)\b)/i.test(url) || /^(en|zh)\b/i.test(lang) || lang === '';
  return {
    url,
    localeOk,
    signedIn,
    loginRequired,
    captcha,
    credits,
    tileCount: tiles.length,
    mediaCount,
    inProject: /\/project\//i.test(url),
    docReady,
    interactiveReady,
    errorText,
    snackbar: snack
  };
})()`;

const LIST_TILES_EXPR = String.raw`(() => {
  const txt = (el) => (el && el.textContent ? el.textContent : '').replace(/\s+/g, ' ').trim();
  const visible = (el) => !!(el && (el.offsetWidth || el.offsetHeight || el.getClientRects().length));
  const tiles = Array.from(document.querySelectorAll('flow-grid-tile-container')).filter(visible);
  return tiles.map((tile, index) => {
    const mediaNode = tile.querySelector('[data-media-id]');
    const mediaId = (mediaNode && mediaNode.getAttribute('data-media-id')) ||
      tile.getAttribute('data-media-id') ||
      tile.getAttribute('aria-label') ||
      null;
    const hasVideo = Boolean(tile.querySelector('video'));
    const hasImage = Boolean(tile.querySelector('img'));
    const kind = hasVideo ? 'video' : (hasImage ? 'image' : 'unknown');
    const label = (tile.getAttribute('aria-label') || txt(tile) || '').slice(0, 120);
    return { index, mediaId, kind, label };
  });
})()`;

// Samples the current set of tile media ids so a pre-submit baseline can be diffed
// against post-submit tiles (keeps downloads pinned to the artifact we just asked for).
const TILE_IDS_EXPR = String.raw`(() => {
  /* flow:tile-ids */
  const visible = (el) => !!(el && (el.offsetWidth || el.offsetHeight || el.getClientRects().length));
  const ids = [];
  const push = (value) => {
    const id = value ? String(value).trim() : '';
    if (id && ids.indexOf(id) === -1) ids.push(id);
  };
  for (const tile of Array.from(document.querySelectorAll('flow-grid-tile-container'))) {
    if (!visible(tile)) continue;
    const node = tile.querySelector('[data-media-id]');
    push((node && node.getAttribute('data-media-id')) || tile.getAttribute('data-media-id'));
  }
  if (ids.length === 0) {
    for (const node of Array.from(document.querySelectorAll('[data-media-id]'))) {
      if (!visible(node)) continue;
      push(node.getAttribute('data-media-id'));
    }
  }
  return ids;
})()`;

const START_EXPR = String.raw`(async () => {
  const DEFER = __DEFER_CLICK__;
  const txt = (el) => (el && el.textContent ? el.textContent : '').replace(/\s+/g, ' ').trim();
  const vis = (el) => !!(el && (el.offsetWidth || el.offsetHeight || el.getClientRects().length));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const btns = Array.from(document.querySelectorAll('button')).filter((b) => vis(b) && !b.disabled && b.getAttribute('aria-disabled') !== 'true');
    const start = btns.find((b) =>
      /^(Start generation|开始生成|開始生成)$/i.test(txt(b)) ||
      /start generation|开始生成|開始生成/i.test(b.getAttribute('aria-label') || '')
    );
    if (start) {
      start.scrollIntoView({ block: 'center', inline: 'center' });
      const r = start.getBoundingClientRect();
      if (!DEFER) start.click();
      return { ok: true, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    }
    await sleep(150);
  }
  return { ok: false, code: 'START_NOT_FOUND' };
})()`;

const HOVER_TILE_EXPR = String.raw`(() => {
  const P = __PARAMS__;
  const visible = (el) => !!(el && (el.offsetWidth || el.offsetHeight || el.getClientRects().length));
  const tiles = Array.from(document.querySelectorAll('flow-grid-tile-container')).filter(visible);
  let tile = null;
  if (P.mediaId) {
    tile = tiles.find((t) =>
      Array.from(t.querySelectorAll('[data-media-id]')).some((el) => el.getAttribute('data-media-id') === P.mediaId) ||
      t.getAttribute('data-media-id') === P.mediaId ||
      t.getAttribute('aria-label') === P.mediaId
    ) || null;
  } else {
    tile = tiles[0] || null;
  }
  if (!tile) return { ok: false, code: 'TILE_NOT_FOUND' };
  tile.scrollIntoView({ block: 'center', inline: 'center' });
  const r = tile.getBoundingClientRect();
  return { ok: true, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
})()`;

const CREATE_PROJECT_EXPR = String.raw`(() => {
  const txt = (el) => (el && el.textContent ? el.textContent : '').replace(/\s+/g, ' ').trim();
  const vis = (el) => !!(el && (el.offsetWidth || el.offsetHeight || el.getClientRects().length));
  const candidates = Array.from(document.querySelectorAll('button, a')).filter((el) => vis(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true');
  // 1) Prefer an explicit "New project" / "Create project" / "新建项目" button
  const newBtn = candidates.find((el) => {
    const t = txt(el);
    const aria = el.getAttribute('aria-label') || '';
    const re = /\bnew project\b|\bcreate(?: a)?(?: new)? project\b|新建项目|创建项目|新项目|新增專案|建立專案/i;
    return re.test(t) || re.test(aria);
  });
  if (newBtn) {
    newBtn.click();
    return { ok: true, kind: 'new', clicked: txt(newBtn) || newBtn.getAttribute('aria-label') || 'New project' };
  }
  // 2) Or click any existing project card/link
  const projLink = candidates.find((el) => el.tagName === 'A' && /\/project\//i.test(el.getAttribute('href') || ''));
  if (projLink) {
    projLink.click();
    return { ok: true, kind: 'existing', clicked: txt(projLink) || projLink.getAttribute('href') || 'Existing project' };
  }
  // 3) Or click the homepage entry CTA ("Projects" / "Quick Flows" / "Create with Flow" / "项目" / "开始创作")
  const navBtn = candidates.find((el) => {
    const t = txt(el);
    const aria = el.getAttribute('aria-label') || '';
    const re = /^(projects|quick flows|create with flow|get started|open flow|项目|所有项目|开始创作|立即体验|进入项目|專案)$/i;
    return re.test(t) || re.test(aria);
  });
  if (navBtn) {
    navBtn.click();
    return { ok: true, kind: 'nav', clicked: txt(navBtn) || navBtn.getAttribute('aria-label') || 'Projects' };
  }
  return { ok: false, code: 'NEW_PROJECT_BUTTON_NOT_FOUND' };
})()`;

const DOWNLOAD_EXPR = String.raw`(async () => {
  const P = __PARAMS__;
  const txt = (el) => (el && el.textContent ? el.textContent : '').replace(/\s+/g, ' ').trim();
  const visible = (el) => !!(el && (el.offsetWidth || el.offsetHeight || el.getClientRects().length));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const tiles = Array.from(document.querySelectorAll('flow-grid-tile-container')).filter(visible);
  let tile = null;
  if (P.mediaId) {
    tile = tiles.find((t) =>
      Array.from(t.querySelectorAll('[data-media-id]')).some((el) => el.getAttribute('data-media-id') === P.mediaId) ||
      t.getAttribute('data-media-id') === P.mediaId ||
      t.getAttribute('aria-label') === P.mediaId
    ) || null;
  } else {
    tile = tiles[0] || null;
  }
  if (!tile) return { ok: false, code: 'TILE_NOT_FOUND' };
  const menu =
    tile.querySelector('button[aria-haspopup="menu"]') ||
    tile.querySelector('button[aria-label*="More" i]') ||
    tile.querySelector('button[aria-label*="更多"]') ||
    tile.querySelector('button[aria-label*="menu" i]');
  if (!menu) return { ok: false, code: 'TILE_MENU_NOT_FOUND' };
  menu.click();
  await sleep(600);
  const items = Array.from(document.querySelectorAll('[role="menuitem"], .cdk-overlay-pane button, .cdk-overlay-pane [role="menuitemradio"]')).filter(visible);
  const dl = items.find((el) => /^(Download|下载|下載)$/i.test(txt(el)) || /(\bdownload\b|下载|下載)/i.test(txt(el)));
  if (!dl) return { ok: false, code: 'DOWNLOAD_MENU_ITEM_MISSING', offered: items.map(txt).slice(0, 12) };
  dl.click();
  await sleep(700);
  const subItems = Array.from(document.querySelectorAll('[role="menuitem"], .cdk-overlay-pane button')).filter(visible);
  const quality = subItems.find((el) => /1k|original|原始|原图/i.test(txt(el))) || subItems.find((el) => /\b2k\b|\b4k\b|720p|1080p/i.test(txt(el)));
  if (quality) { quality.click(); await sleep(300); }
  return { ok: true };
})()`;

const FLOW_CONFIGURE_EXPR = String.raw`(async () => {
  const P = __PARAMS__;
  const txt = (el) => (el && el.textContent ? el.textContent : '').replace(/\s+/g, ' ').trim();
  const visible = (el) => !!(el && (el.offsetWidth || el.offsetHeight || el.getClientRects().length));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const warnings = [];
  const selectionFailures = [];
  const clickByText = (sel, needle) => {
    const hit = Array.from(document.querySelectorAll(sel)).filter(visible)
      .find((el) => needle.test(txt(el)) || needle.test(el.getAttribute('aria-label') || ''));
    if (!hit) return false;
    hit.click();
    return true;
  };
  // Close docked right-hand flow-agent-panel if open (since 2026-11-24 it hides the plain composer & Settings trigger).
  const agentClose = Array.from(document.querySelectorAll('flow-agent-panel .agent-panel-header button, flow-agent-panel button')).filter(visible)
    .find((b) => /^(Close|关闭|關閉)$/i.test(b.getAttribute('aria-label') || '') || /right_panel_close/i.test(txt(b)));
  if (agentClose) {
    agentClose.click();
    await sleep(900);
  }
  try { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); } catch (e) {}
  const backdrop = document.querySelector('.cdk-overlay-backdrop.cdk-overlay-backdrop-showing');
  if (backdrop) { backdrop.click(); await sleep(200); }
  // If the caller already opened the settings popover with a trusted CDP click, skip synthetic trigger.click().
  const hasOpenPane = Boolean(document.querySelector('.cdk-overlay-pane [role="radio"], .cdk-overlay-pane [role="menuitemradio"]'));
  if (!hasOpenPane) {
    const findTrigger = () =>
      Array.from(document.querySelectorAll('button[aria-label="Settings trigger"], button[aria-label="设置触发器"], button[aria-label="設定觸發器"]')).find(visible) ||
      Array.from(document.querySelectorAll('button')).filter(visible).find((b) => /settings trigger|设置触发器|設定觸發器/i.test(b.getAttribute('aria-label') || txt(b)));
    let trigger = findTrigger();
    // If Flow Agent mode is active on the bottom composer, toggle it off so Settings trigger appears.
    if (!trigger) {
      const agentSwitch = Array.from(document.querySelectorAll('button')).filter(visible)
        .find((b) => /^(?:(?:Flow\s*)?Agent|(?:Flow\s*)?智能体|(?:Flow\s*)?智慧代理)$/i.test((b.getAttribute('aria-label') || '').trim()));
      if (agentSwitch) {
        agentSwitch.click();
        await sleep(700);
        trigger = findTrigger();
      }
    }
    if (!trigger) return { ok: false, code: 'SETTINGS_TRIGGER_NOT_FOUND', warnings, selectionFailures };
    trigger.click();
    await sleep(500);
  }
  const modeRe = P.kind === 'image' ? /(?:^|\b|image\s*)(?:image|图片|图像|圖片|圖像)$/i : /(?:^|\b|videocam\s*)(?:video|视频|影片|視頻)$/i;
  if (!clickByText('[role="radio"], button, [role="menuitemradio"], [role="tab"]', modeRe)) {
    warnings.push('mode option not found');
    selectionFailures.push('mode');
  }
  await sleep(300);
  if (P.model) {
    const wanted = String(P.model).toLowerCase();
    const hit = Array.from(document.querySelectorAll('[role="radio"], [role="menuitemradio"], [role="menuitem"], button')).filter(visible)
      .find((el) => txt(el).toLowerCase().includes(wanted) || (el.getAttribute('aria-label') || '').toLowerCase().includes(wanted));
    if (hit) hit.click();
    else {
      warnings.push('model option not found');
      selectionFailures.push('model');
    }
  }
  await sleep(200);
  if (P.aspectRatio) {
    const ar = String(P.aspectRatio).trim();
    const escaped = ar.replace(/[^a-zA-Z0-9:-]/g, '\\$&');
    const arRe = new RegExp('(?:^|[^\\d])' + escaped + '(?:$|[^\\d])', 'i');
    let arPicked = clickByText('.cdk-overlay-pane [role="radio"], .cdk-overlay-pane [role="menuitemradio"], .cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane [role="option"]', arRe);
    if (!arPicked) {
      const arTrigger = Array.from(document.querySelectorAll('.cdk-overlay-pane button')).filter(visible)
        .find((el) => /aspect ratio|宽高比|長寬比/i.test(el.getAttribute('aria-label') || txt(el)));
      if (arTrigger) {
        if (arRe.test(txt(arTrigger) + ' ' + (arTrigger.getAttribute('aria-label') || ''))) {
          arPicked = true;
        } else {
          arTrigger.click();
          await sleep(350);
          arPicked = clickByText('[role="option"], [role="menuitem"], [role="menuitemradio"], [role="radio"], button', arRe);
        }
      }
    }
    if (!arPicked && !clickByText('[role="radio"], [role="menuitemradio"], [role="menuitem"], [role="option"], button', arRe)) {
      warnings.push('aspect_ratio option not found');
    }
  }
  await sleep(200);
  if (P.resolution && !clickByText('[role="radio"], [role="menuitemradio"], [role="menuitem"], button', new RegExp('^\\s*' + P.resolution + '\\b', 'i'))) {
    warnings.push('resolution option not found');
  }
  await sleep(200);
  if (P.durationSec && !clickByText('[role="radio"], [role="menuitemradio"], [role="menuitem"], button', new RegExp('^\\s*' + P.durationSec + '\\s*s(?:ec(?:onds)?)?\\b', 'i'))) {
    warnings.push('duration option not found');
  }
  await sleep(300);
  let quotedCredits = null;
  const scopes = ['.cdk-overlay-pane', 'body'];
  for (const scope of scopes) {
    const nodes = Array.from(document.querySelectorAll(scope + ' .credit-cost-label, ' + scope + ' [role="menuitem"], ' + scope + ' button, ' + scope + ' a'));
    for (const el of nodes) {
      if (!visible(el)) continue;
      const t = txt(el);
      if (!t || t.length > 80) continue;
      const m = /^(\d[\d,]*)\s*(?:个)?(?:credits?|积分|点数)$/i.exec(t) || /(\d[\d,]*)\s*(?:个)?(?:credits?\b|积分|点数)/i.exec(t);
      if (m) { quotedCredits = Number(m[1].replace(/,/g, '')); break; }
    }
    if (quotedCredits !== null) break;
  }
  try { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); } catch (e) {}
  const back2 = document.querySelector('.cdk-overlay-backdrop.cdk-overlay-backdrop-showing');
  if (back2) { back2.click(); await sleep(150); }
  return { ok: true, quotedCredits, warnings, selectionFailures };
})()`;

const INJECT_EXPR = String.raw`(() => {
  const text = __TEXT__;
  const vis = (el) => !!(el && (el.offsetWidth || el.offsetHeight || el.getClientRects().length));
  const box = Array.from(document.querySelectorAll('.ProseMirror')).find(vis) || document.querySelector('.ProseMirror');
  if (!box) return { ok: false, code: 'PROMPT_BOX_NOT_FOUND' };
  box.focus();
  try {
    const range = document.createRange();
    range.selectNodeContents(box);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    document.execCommand('insertText', false, text);
  } catch (e) {}
  let value = (box.innerText || '').trim();
  if (!value) {
    box.innerHTML = '';
    const p = document.createElement('p');
    p.textContent = text;
    box.appendChild(p);
    value = (box.innerText || '').trim();
  }
  if (!value) return { ok: false, code: 'PROMPT_INJECT_FAILED' };
  return { ok: true, length: value.length };
})()`;

const TRIGGER_ATTACH_EXPR = String.raw`(() => {
  const vis = (el) => !!(el && (el.offsetWidth || el.offsetHeight || el.getClientRects().length));
  const btns = Array.from(document.querySelectorAll('button')).filter((b) => vis(b) && !b.disabled);
  const attach = btns.find((b) => {
    const aria = (b.getAttribute('aria-label') || '').toLowerCase();
    const txt = (b.textContent || '').trim().toLowerCase();
    return /add frame|first frame|last frame|reference|upload image|add image|attach/i.test(aria + ' ' + txt);
  });
  if (attach) {
    attach.click();
    return { ok: true };
  }
  return { ok: false };
})()`;

export class GoogleFlowAdapter {
  /**
   * @param {{ config: FlowConfig, cdpClient?: any, gifConverter?: Function, frameExtractor?: Function, driveSync?: Function, now?: () => number }} deps
   */
  constructor({ config, cdpClient, gifConverter, frameExtractor, driveSync, now } = /** @type {any} */ ({})) {
    if (!config || !config.homeDir) throw new Error('GoogleFlowAdapter requires config.homeDir');
    this.config = config;
    this.now = typeof now === 'function' ? now : Date.now;
    /** @param {number} ms */
    this.sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    this.cdpClient = cdpClient || new CdpClient({
      port: config.cdpPort || 9333,
      profileDir: path.join(config.homeDir, 'cdp-profile'),
      downloadDir: config.outputDir
    });
    this.gifConverter = typeof gifConverter === 'function' ? gifConverter : convertVideoToGif;
    this.frameExtractor = typeof frameExtractor === 'function' ? frameExtractor : extractLastFrame;
    this.driveSync = typeof driveSync === 'function' ? driveSync : syncFileToDrive;

    /** @type {Map<string, any>} */
    this.jobs = new Map();
    this.consecutiveDownloadFailures = 0;
    this.downloadCircuitOpen = false;
    this.MAX_DOWNLOAD_FAILURES = MAX_DOWNLOAD_FAILURES;
    this.RELOAD_THRESHOLD = RELOAD_THRESHOLD;
    /** @type {any} */
    this.lastConnectError = null;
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

  /**
   * @param {{ autoLaunch?: boolean }} [opts]
   * @returns {Promise<boolean>}
   */
  async _connect(opts = {}) {
    const cdp = this.cdpClient;
    try {
      if (typeof cdp.isConnected === 'function' && cdp.isConnected()) return true;
    } catch { /* fall through to connect */ }
    try {
      await cdp.connect({
        targetUrlPattern: 'flow.google.com',
        preferUrlPattern: '/project/',
        startUrl: FLOW_BASE_URL,
        autoLaunch: opts.autoLaunch === true
      });
      this.lastConnectError = null;
      return true;
    } catch (err) {
      this.lastConnectError = err;
      return false;
    }
  }

  /**
   * Turn the last attachment failure into a caller-visible code. A profile mismatch
   * must never be downgraded to a generic "not connected" hint.
   * @returns {{ code: string, message: string }}
   */
  _connectFailure() {
    const err = this.lastConnectError;
    const code = err && typeof err.code === 'string' ? err.code : '';
    if (code === 'CDP_PROFILE_MISMATCH') {
      return {
        code: 'CDP_PROFILE_MISMATCH',
        message: `${err && err.message ? err.message : 'Refusing to attach to a Chrome instance that does not own the isolated profile.'} Close the other Chrome window or restart it with the isolated profile.`
      };
    }
    return {
      code: 'CDP_NOT_CONNECTED',
      message: 'Flow browser is not connected. Call duplex_flow_control(action="launch_login") and sign in, then retry.'
    };
  }

  /**
   * @param {string} url
   */
  async _navigate(url) {
    try { await this.cdpClient.navigate(url || FLOW_BASE_URL); } catch { /* best effort */ }
  }

  /**
   * Read Flow UI state (locale, auth, captcha, credits, tiles).
   * @returns {Promise<any>}
   */
  async _state() {
    const state = await this._eval(FLOW_STATE_EXPR);
    return state && !state.__error ? state : null;
  }

  /**
   * Sample the media ids currently present in the project grid.
   * Returns null when the page (or a test double) cannot report ids, so callers
   * can fall back to the legacy "first tile" behaviour instead of guessing.
   * @returns {Promise<string[] | null>}
   */
  async _sampleTileIds() {
    const ids = await this._eval(TILE_IDS_EXPR);
    if (!Array.isArray(ids)) return null;
    return ids.map((id) => String(id)).filter(Boolean);
  }

  /**
   * Diff the live tile ids against the job's pre-submit baseline and return the
   * media id of the freshly generated artifact (never a pre-existing tile).
   * @param {any} job
   * @returns {Promise<string | null>}
   */
  async _resolveNewMediaId(job) {
    if (!job || job.baselineKnown !== true) return null;
    const current = await this._sampleTileIds();
    if (!current || current.length === 0) return null;
    const baseline = new Set(Array.isArray(job.baselineIds) ? job.baselineIds : []);
    const fresh = current.filter((id) => !baseline.has(id));
    if (fresh.length === 0) return null;
    if (job.mediaId && fresh.includes(job.mediaId)) return job.mediaId;
    return fresh[0];
  }

  /**
   * Reload the project grid and re-arm the download behavior after repeated failures.
   * @param {any} job
   */
  async _reloadGrid(job) {
    const url = job && job.pageUrl ? job.pageUrl : FLOW_BASE_URL;
    await this._navigate(url);
    try {
      await this.cdpClient.setDownloadBehavior(job && job.outputDir ? job.outputDir : this.config.outputDir);
    } catch { /* re-arm best effort */ }
  }

  /**
   * Upload reference images and/or first/last frame images into Flow's composer via CDP DOM.setFileInputFiles.
   * @param {{ referenceImages: string[], firstFrame: string | null, lastFrame: string | null, warnings: string[] }} opts
   * @returns {Promise<{ uploaded: number }>}
   */
  async _uploadComposerImages({ referenceImages, firstFrame, lastFrame, warnings }) {
    const allFiles = [
      ...(firstFrame ? [firstFrame] : []),
      ...(lastFrame ? [lastFrame] : []),
      ...referenceImages
    ];
    if (allFiles.length === 0) return { uploaded: 0 };

    if (typeof this.cdpClient.setFileInputFiles === 'function') {
      await this.cdpClient.setFileInputFiles(allFiles, { firstFrame, lastFrame, referenceImages });
      await this.sleep(400);
      return { uploaded: allFiles.length };
    }

    if (typeof this.cdpClient.send !== 'function') {
      warnings.push('CDP send unavailable for image upload');
      return { uploaded: 0 };
    }

    const findInputs = async () => {
      try {
        await this.cdpClient.send('DOM.enable').catch(() => {});
        const doc = await this.cdpClient.send('DOM.getDocument', { depth: -1 });
        const rootNodeId = doc && doc.root && doc.root.nodeId;
        if (!rootNodeId) return [];
        const res = await this.cdpClient.send('DOM.querySelectorAll', {
          nodeId: rootNodeId,
          selector: 'input[type="file"]'
        });
        return Array.isArray(res?.nodeIds) ? res.nodeIds : [];
      } catch {
        return [];
      }
    };

    let nodeIds = await findInputs();
    if (nodeIds.length === 0) {
      const triggered = await this._eval(TRIGGER_ATTACH_EXPR);
      if (triggered && triggered.ok) {
        await this.sleep(350);
        nodeIds = await findInputs();
      }
    }

    if (nodeIds.length === 0) {
      warnings.push('file input not found for reference/frame upload');
      return { uploaded: 0 };
    }

    let uploaded = 0;
    try {
      if (firstFrame && lastFrame) {
        if (nodeIds.length >= 2) {
          await this.cdpClient.send('DOM.setFileInputFiles', { nodeId: nodeIds[0], files: [firstFrame] });
          await this.cdpClient.send('DOM.setFileInputFiles', { nodeId: nodeIds[1], files: [lastFrame] });
          uploaded += 2;
        } else {
          await this.cdpClient.send('DOM.setFileInputFiles', { nodeId: nodeIds[0], files: [firstFrame, lastFrame] });
          uploaded += 2;
        }
      } else if (firstFrame) {
        await this.cdpClient.send('DOM.setFileInputFiles', { nodeId: nodeIds[0], files: [firstFrame] });
        uploaded += 1;
      } else if (lastFrame) {
        const targetNode = nodeIds.length >= 2 ? nodeIds[1] : nodeIds[0];
        await this.cdpClient.send('DOM.setFileInputFiles', { nodeId: targetNode, files: [lastFrame] });
        uploaded += 1;
      }

      if (referenceImages.length > 0) {
        const refNode = (firstFrame || lastFrame) && nodeIds.length >= 3
          ? nodeIds[2]
          : nodeIds[nodeIds.length - 1];
        await this.cdpClient.send('DOM.setFileInputFiles', { nodeId: refNode, files: referenceImages });
        uploaded += referenceImages.length;
      }
      await this.sleep(400);
    } catch (err) {
      warnings.push(`image upload failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return { uploaded };
  }

  /**
   * @param {any} job
   * @param {number} timeoutMs
   * @returns {Promise<{ ok: boolean, localPath?: string, code?: string, message?: string, circuitOpen?: boolean }>}
   */
  async _download(job, timeoutMs) {
    const downloadDir = job.outputDir || this.config.outputDir;
    try { fs.mkdirSync(downloadDir, { recursive: true }); } catch { /* noop */ }
    try { await this.cdpClient.setDownloadBehavior(downloadDir); } catch { /* noop */ }

    const mediaParams = JSON.stringify({ mediaId: job.mediaId || null, kind: job.kind });
    const expr = DOWNLOAD_EXPR.replace('__PARAMS__', mediaParams);
    const hoverExpr = HOVER_TILE_EXPR.replace('__PARAMS__', JSON.stringify({ mediaId: job.mediaId || null }));
    const menuExpr = `(() => {
      const P = ${JSON.stringify({ mediaId: job.mediaId || null })};
      const visible = (el) => !!(el && (el.offsetWidth || el.offsetHeight || el.getClientRects().length));
      const tiles = Array.from(document.querySelectorAll('flow-grid-tile-container')).filter(visible);
      let tile = null;
      if (P.mediaId) {
        tile = tiles.find((t) =>
          Array.from(t.querySelectorAll('[data-media-id]')).some((el) => el.getAttribute('data-media-id') === P.mediaId) ||
          t.getAttribute('data-media-id') === P.mediaId ||
          t.getAttribute('aria-label') === P.mediaId
        ) || null;
      } else {
        tile = tiles[0] || null;
      }
      if (!tile) return { ok: false, code: 'TILE_NOT_FOUND' };
      const m =
        tile.querySelector('button[aria-label="More options"]') ||
        tile.querySelector('button[aria-label="更多选项"]') ||
        tile.querySelector('button[aria-haspopup="menu"]') ||
        tile.querySelector('button[aria-label*="More" i]') ||
        tile.querySelector('button[aria-label*="更多"]');
      if (!m) return { ok: false, code: 'TILE_MENU_NOT_FOUND' };
      const r = m.getBoundingClientRect();
      return { ok: true, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`;

    let dl;
    try {
      dl = await this.cdpClient.waitForDownload({
        downloadDir,
        timeoutMs,
        stallTimeoutMs: 90000,
        triggerFn: async () => {
          if (typeof this.cdpClient.moveMouse === 'function' && typeof this.cdpClient.clickAt === 'function') {
            if (this.config && this.config.bringToFront === true && typeof this.cdpClient.send === 'function') {
              await this.cdpClient.send('Page.bringToFront').catch(() => {});
              await this.sleep(200);
            }
            // Clear any stale open CDK menu/backdrop before hovering the tile.
            await this._eval(`(() => {
              try { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); } catch (e) {}
              const b = document.querySelector('.cdk-overlay-backdrop.cdk-overlay-backdrop-showing');
              if (b) b.click();
              return true;
            })()`);
            await this.sleep(250);
            const pos = await this._eval(hoverExpr);
            if (pos && pos.ok && Number.isFinite(pos.x) && Number.isFinite(pos.y)) {
              await this.cdpClient.moveMouse(pos.x, pos.y);
              await this.sleep(500);
            }
            const menuPos = await this._eval(menuExpr);
            if (!menuPos || !menuPos.ok) throw new Error((menuPos && menuPos.code) || 'TILE_MENU_NOT_FOUND');
            await this.cdpClient.clickAt(menuPos.x, menuPos.y);
            await this.sleep(600);
            const dlPos = await this._eval(`(() => {
              const visible = (el) => !!(el && (el.offsetWidth || el.offsetHeight || el.getClientRects().length));
              const items = Array.from(document.querySelectorAll('[role="menuitem"], .cdk-overlay-pane button')).filter(visible);
              const dl = items.find((el) => /(\\bdownload\\b|下载|下載)/i.test((el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim()));
              if (!dl) return { ok: false, code: 'DOWNLOAD_MENU_ITEM_MISSING' };
              const r = dl.getBoundingClientRect();
              return { ok: true, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
            })()`);
            if (!dlPos || !dlPos.ok) throw new Error((dlPos && dlPos.code) || 'DOWNLOAD_MENU_ITEM_MISSING');
            await this.cdpClient.clickAt(dlPos.x, dlPos.y);
            await this.sleep(700);
            const qualityPos = await this._eval(`(() => {
              const visible = (el) => !!(el && (el.offsetWidth || el.offsetHeight || el.getClientRects().length));
              const items = Array.from(document.querySelectorAll('[role="menuitem"], .cdk-overlay-pane button')).filter(visible);
              const q = items.find((el) => /original|原始|原图/i.test((el.innerText || el.textContent || '').trim())) ||
                items.find((el) => /\\b1k\\b|\\b2k\\b|720p|1080p/i.test((el.innerText || el.textContent || '').trim()));
              if (!q) return { ok: false };
              const r = q.getBoundingClientRect();
              return { ok: true, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
            })()`);
            if (qualityPos && qualityPos.ok) {
              await this.cdpClient.clickAt(qualityPos.x, qualityPos.y);
            }
            return;
          }
          const res = await this._eval(expr, { awaitPromise: true });
          if (!res || res.ok !== true) {
            throw new Error((res && (res.code || res.__error)) || 'Flow download trigger failed');
          }
        }
      });
    } catch (err) {
      return { ok: false, code: 'DOWNLOAD_FAILED', message: err instanceof Error ? err.message : String(err) };
    }
    const normalized = normalizeDownload(dl);
    if (normalized.ok && normalized.localPath) {
      normalized.localPath = ensureMagicExtension(normalized.localPath);
    }
    return normalized;
  }

  /**
   * @param {{ action: 'status'|'launch_login'|'reset_breaker'|'download_existing'|'list_tiles', jobId?: string, mediaId?: string, outputDir?: string, workspaceRoot?: string }} params
   * @returns {Promise<any>}
   */
  async control({ action, jobId, mediaId, outputDir, workspaceRoot } = /** @type {any} */ ({})) {
    if (!['status', 'launch_login', 'reset_breaker', 'download_existing', 'list_tiles'].includes(action)) {
      return { ok: false, code: 'INVALID_ACTION', message: `Unknown action "${action}".` };
    }

    if (action === 'reset_breaker') {
      this.consecutiveDownloadFailures = 0;
      this.downloadCircuitOpen = false;
      return { ok: true, reset: true, consecutiveDownloadFailures: 0, downloadCircuitOpen: false };
    }

    if (action === 'launch_login') {
      try {
        if (!this.cdpClient.isConnected || !this.cdpClient.isConnected()) {
          await this.cdpClient.launchChrome({ startUrl: FLOW_BASE_URL });
        } else {
          await this.cdpClient.navigate(FLOW_BASE_URL);
        }
      } catch (err) {
        return {
          ok: false,
          code: 'CDP_LAUNCH_FAILED',
          message: err instanceof Error ? err.message : String(err),
          manualActionRequired: true
        };
      }
      return { ok: true, launched: true, url: FLOW_BASE_URL, manualActionRequired: true, message: 'Sign in to Google in the isolated Flow window, then call action="status".' };
    }

    if (action === 'list_tiles') {
      if (!(await this._connect({ autoLaunch: false }))) {
        const failure = this._connectFailure();
        return { ok: false, code: failure.code, manualActionRequired: true, message: failure.message };
      }
      const state = await this._state();
      const tiles = await this._eval(LIST_TILES_EXPR);
      if (tiles && tiles.__error) {
        return { ok: false, code: 'LIST_TILES_FAILED', message: tiles.__error };
      }
      const list = Array.isArray(tiles) ? tiles : [];
      return {
        ok: true,
        action: 'list_tiles',
        url: state ? state.url : null,
        count: list.length,
        tiles: list
      };
    }

    if (action === 'download_existing') {
      const resolvedDir = resolveMediaOutputDir('flow', this.config, { outputDir, workspaceRoot });
      let job = jobId ? this.jobs.get(jobId) : Array.from(this.jobs.values()).slice(-1)[0];
      if (jobId && !job) {
        return { ok: false, code: 'JOB_NOT_FOUND', message: `Flow job "${jobId}" was not found.` };
      }
      const cleanMediaId = typeof mediaId === 'string' && mediaId.trim() ? mediaId.trim() : null;
      if (!job) {
        job = {
          id: 'flow-existing',
          kind: 'image',
          outputDir: resolvedDir,
          mediaId: cleanMediaId,
          syncToDrive: false,
          driveFolder: ''
        };
      } else {
        job = { ...job };
        if (cleanMediaId) job.mediaId = cleanMediaId;
        if (outputDir || workspaceRoot) job.outputDir = resolvedDir;
      }
      if (this.downloadCircuitOpen) {
        return { ok: false, code: 'DOWNLOAD_CIRCUIT_OPEN', message: 'Paused downloads after 4 consecutive download failures. Call duplex_flow_control(action="reset_breaker") after inspecting the Flow window.' };
      }
      if (!(await this._connect({ autoLaunch: false }))) {
        const failure = this._connectFailure();
        return { ok: false, code: failure.code, manualActionRequired: true, message: failure.message };
      }
      const dl = await this._download(job, 180000);
      if (!dl.ok) {
        this.consecutiveDownloadFailures += 1;
        if (this.consecutiveDownloadFailures >= this.MAX_DOWNLOAD_FAILURES) this.downloadCircuitOpen = true;
        return { ok: false, job_id: job.id, media_id: job.mediaId || null, code: dl.code || 'DOWNLOAD_FAILED', message: dl.message, downloadCircuitOpen: this.downloadCircuitOpen, consecutiveDownloadFailures: this.consecutiveDownloadFailures };
      }
      this.consecutiveDownloadFailures = 0;
      if (this.jobs.has(job.id)) {
        const stored = this.jobs.get(job.id);
        stored.status = 'downloaded';
        stored.localPath = dl.localPath;
        if (cleanMediaId) stored.mediaId = cleanMediaId;
      }
      return { ok: true, job_id: job.id, media_id: job.mediaId || null, kind: job.kind, status: 'downloaded', local_path: dl.localPath };
    }

    // action === 'status'
    const connected = await this._connect({ autoLaunch: false });
    if (!connected) {
      return {
        ok: true,
        connected: false,
        signedIn: false,
        credits: null,
        downloadCircuitOpen: this.downloadCircuitOpen,
        consecutiveDownloadFailures: this.consecutiveDownloadFailures,
        activeJobs: Array.from(this.jobs.values()).filter((j) => j.status === 'generating').length,
        manualActionRequired: true,
        message: 'Flow browser is not connected. Call duplex_flow_control(action="launch_login") to open the isolated window.'
      };
    }
    const state = await this._state();
    if (!state) {
      return {
        ok: false,
        connected: true,
        code: 'STATE_READ_FAILED',
        signedIn: false,
        credits: null,
        downloadCircuitOpen: this.downloadCircuitOpen,
        consecutiveDownloadFailures: this.consecutiveDownloadFailures,
        activeJobs: 0,
        message: 'Connected to Chrome but could not read the Flow page.'
      };
    }
    const activeJobs = Array.from(this.jobs.values()).filter((j) => j.status === 'generating').length;
    if (state.loginRequired) {
      return {
        ok: true, connected: true, signedIn: false, credits: null, localeOk: state.localeOk,
        downloadCircuitOpen: this.downloadCircuitOpen, consecutiveDownloadFailures: this.consecutiveDownloadFailures,
        activeJobs, code: 'LOGIN_REQUIRED', manualActionRequired: true,
        message: 'Sign in to Google in the isolated Flow window, then retry.'
      };
    }
    if (state.captcha) {
      return {
        ok: true, connected: true, signedIn: false, credits: null, localeOk: state.localeOk,
        downloadCircuitOpen: this.downloadCircuitOpen, consecutiveDownloadFailures: this.consecutiveDownloadFailures,
        activeJobs, code: 'CAPTCHA_DETECTED', manualActionRequired: true,
        message: 'Flow is showing a CAPTCHA. Solve it manually in the isolated window; no bypass is attempted.'
      };
    }
    return {
      ok: true,
      connected: true,
      signedIn: Boolean(state.signedIn),
      credits: typeof state.credits === 'number' ? state.credits : null,
      localeOk: Boolean(state.localeOk),
      url: state.url,
      inProject: Boolean(state.inProject),
      downloadCircuitOpen: this.downloadCircuitOpen,
      consecutiveDownloadFailures: this.consecutiveDownloadFailures,
      activeJobs
    };
  }

  /**
   * @param {{
   *   kind?: 'image'|'video'|'gif',
   *   prompt: string,
   *   model?: string,
   *   resolution?: string,
   *   aspectRatio?: string,
   *   durationSec?: number,
   *   referenceImages?: string[],
   *   firstFrame?: string,
   *   lastFrame?: string,
   *   chainFromJobId?: string,
   *   maxCredits?: number,
   *   max_credits?: number,
   *   outputDir?: string,
   *   syncToDrive?: boolean,
   *   driveFolder?: string,
   *   workspaceRoot?: string,
   *   sendMode?: 'review'|'auto'
   * }} params
   * @returns {Promise<any>}
   */
  async generate({
    kind = 'image',
    prompt,
    model,
    resolution,
    aspectRatio,
    durationSec,
    referenceImages,
    firstFrame,
    lastFrame,
    chainFromJobId,
    maxCredits,
    max_credits,
    outputDir,
    syncToDrive = false,
    driveFolder,
    workspaceRoot,
    sendMode
  } = /** @type {any} */ ({})) {
    if (!KINDS.includes(kind)) {
      return { ok: false, code: 'INVALID_KIND', message: `kind must be one of ${KINDS.join(', ')}.` };
    }
    if (typeof prompt !== 'string' || !prompt.trim()) {
      return { ok: false, code: 'PROMPT_REQUIRED', message: 'A non-empty prompt is required.' };
    }

    const creditCap = resolveMaxCredits(maxCredits !== undefined ? maxCredits : max_credits);
    if (creditCap.ok !== true) {
      return { ok: false, code: creditCap.code, message: creditCap.message, received: creditCap.received };
    }
    const maxCreditsValue = creditCap.value;
    const maxCreditsExplicit = creditCap.explicit;

    /** @type {string[]} */
    const resolvedReferenceImages = [];
    if (Array.isArray(referenceImages)) {
      if (referenceImages.length > MAX_REFERENCE_IMAGES) {
        return { ok: false, code: 'TOO_MANY_REFERENCE_IMAGES', message: `reference_images supports at most ${MAX_REFERENCE_IMAGES} images.` };
      }
      for (let i = 0; i < referenceImages.length; i += 1) {
        const check = validateLocalImagePath(referenceImages[i], `reference_images[${i}]`);
        if (!check.ok) return check;
        resolvedReferenceImages.push(check.path);
      }
    }

    /** @type {string | null} */
    let resolvedFirstFrame = null;
    if (firstFrame !== undefined && firstFrame !== null && String(firstFrame).trim() !== '') {
      const check = validateLocalImagePath(firstFrame, 'first_frame');
      if (!check.ok) return check;
      resolvedFirstFrame = check.path;
    }

    /** @type {string | null} */
    let resolvedLastFrame = null;
    if (lastFrame !== undefined && lastFrame !== null && String(lastFrame).trim() !== '') {
      const check = validateLocalImagePath(lastFrame, 'last_frame');
      if (!check.ok) return check;
      resolvedLastFrame = check.path;
    }

    const dlp = sanitizeOutboundText(prompt, {
      mode: sendMode || (this.config && this.config.sendMode) || 'review',
      workspaceRoot
    });
    if (dlp.blocked) {
      return { ok: false, code: 'DLP_BLOCKED', blockReason: dlp.blockReason, findings: dlp.findings };
    }
    const cleanPrompt = dlp.sanitizedText.replace(/\s*\n+\s*/g, ' ').trim();

    if (this.downloadCircuitOpen) {
      return {
        ok: false,
        code: 'DOWNLOAD_CIRCUIT_OPEN',
        message: 'Paused downloads after 4 consecutive download failures. Call duplex_flow_control(action="reset_breaker") after inspecting the Flow window.'
      };
    }

    const outDir = resolveMediaOutputDir('flow', this.config, { outputDir, workspaceRoot });
    try { fs.mkdirSync(outDir, { recursive: true }); } catch { /* noop */ }

    let chainedFromJobId = null;
    if (typeof chainFromJobId === 'string' && chainFromJobId.trim()) {
      const targetJobId = chainFromJobId.trim();
      const prevJob = this.jobs.get(targetJobId);
      if (!prevJob) {
        return { ok: false, code: 'CHAIN_JOB_NOT_FOUND', message: `Previous job "${targetJobId}" was not found for chaining.` };
      }
      const prevVideoPath = prevJob.videoPath || prevJob.localPath;
      if (!prevVideoPath) {
        return { ok: false, code: 'CHAIN_SOURCE_MISSING', message: `Previous job "${targetJobId}" has no downloaded video yet. Wait for it to finish first.` };
      }
      chainedFromJobId = targetJobId;
      if (!resolvedFirstFrame) {
        const extractedPath = path.join(outDir, `${targetJobId}-last-frame.png`);
        const extracted = await this.frameExtractor({
          inputPath: prevVideoPath,
          outputPath: extractedPath
        });
        if (!extracted || !extracted.ok || !extracted.local_path) {
          return {
            ok: false,
            code: (extracted && extracted.code) || 'FRAME_EXTRACT_FAILED',
            message: (extracted && extracted.message) || 'Could not extract last frame from previous job video.'
          };
        }
        resolvedFirstFrame = extracted.local_path;
      }
    }

    if (!(await this._connect({ autoLaunch: false }))) {
      const failure = this._connectFailure();
      return { ok: false, code: failure.code, manualActionRequired: true, message: failure.message };
    }

    let state = await this._state();
    if (!state) {
      return { ok: false, code: 'STATE_READ_FAILED', message: 'Connected to Chrome but the Flow page could not be inspected.' };
    }
    if (!state.localeOk) {
      let targetUrl = FLOW_BASE_URL;
      if (state.inProject && typeof state.url === 'string' && /flow\.google\.com\/project\//i.test(state.url)) {
        try {
          const u = new URL(state.url);
          u.searchParams.set('hl', 'en');
          targetUrl = u.toString();
        } catch {
          targetUrl = FLOW_BASE_URL;
        }
      }
      await this._navigate(targetUrl);
      const hydrateDeadline = this.now() + 10000;
      while (this.now() < hydrateDeadline) {
        await this.sleep(400);
        const next = await this._state();
        if (next) {
          state = next;
          if (state.docReady !== false && state.interactiveReady !== false) break;
        }
      }
    }
    if (state.loginRequired) {
      return {
        ok: false,
        code: 'LOGIN_REQUIRED',
        manualActionRequired: true,
        message: 'Sign in to Google in the isolated Flow window (action="launch_login"), then retry. No login bypass is attempted.'
      };
    }
    if (state.captcha) {
      return {
        ok: false,
        code: 'CAPTCHA_DETECTED',
        manualActionRequired: true,
        message: 'Flow is showing a CAPTCHA. Solve it manually in the isolated window; no bypass is attempted.'
      };
    }
    if (!state.localeOk) {
      return { ok: false, code: 'LOCALE_NOT_ENGLISH', manualActionRequired: true, message: 'Flow must be opened with hl=en before generation.' };
    }
    if (!state.inProject) {
      let created = await this._eval(CREATE_PROJECT_EXPR);
      if (created && created.ok && created.kind === 'nav') {
        await this.sleep(1500);
        const midState = await this._state();
        if (midState) state = midState;
        if (!state.inProject) created = await this._eval(CREATE_PROJECT_EXPR);
      }
      if (created && created.ok) {
        const projectDeadline = this.now() + 8000;
        while (this.now() < projectDeadline) {
          await this.sleep(400);
          const nextState = await this._state();
          if (nextState) {
            state = nextState;
            if (state.inProject) break;
          }
        }
      }
    }
    if (!state.inProject) {
      return { ok: false, code: 'PROJECT_REQUIRED', manualActionRequired: true, message: 'Open or create a Flow project in the isolated window, then retry.' };
    }

    if (typeof this.cdpClient.clickAt === 'function') {
      if (this.config && this.config.bringToFront === true && typeof this.cdpClient.send === 'function') {
        await this.cdpClient.send('Page.bringToFront').catch(() => {});
        await this.sleep(150);
      }
      const trigPos = await this._eval(`(() => {
        const vis = (el) => !!(el && (el.offsetWidth || el.offsetHeight || el.getClientRects().length));
        const txt = (el) => (el && el.textContent ? el.textContent : '').replace(/\\s+/g, ' ').trim();
        const closeBtn = Array.from(document.querySelectorAll('flow-agent-panel .agent-panel-header button, flow-agent-panel button')).filter(vis)
          .find((b) => /^(Close|关闭|關閉)$/i.test(b.getAttribute('aria-label') || '') || /right_panel_close/i.test(txt(b)));
        if (closeBtn) closeBtn.click();
        try { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); } catch (e) {}
        const b = Array.from(document.querySelectorAll('button[aria-label="Settings trigger"], button[aria-label="设置触发器"], button[aria-label="設定觸發器"]')).find(vis) ||
          Array.from(document.querySelectorAll('button')).filter(vis).find((el) => /settings trigger|设置触发器|設定觸發器/i.test(el.getAttribute('aria-label') || txt(el)));
        if (!b) return null;
        b.scrollIntoView({ block: 'center', inline: 'center' });
        const r = b.getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      })()`);
      if (trigPos && Number.isFinite(trigPos.x) && Number.isFinite(trigPos.y)) {
        await this.cdpClient.clickAt(trigPos.x, trigPos.y);
        await this.sleep(600);
      }
    }
    const configureExpr = FLOW_CONFIGURE_EXPR.replace('__PARAMS__', JSON.stringify({
      kind,
      model: model || null,
      aspectRatio: aspectRatio || null,
      resolution: resolution || null,
      durationSec: durationSec || null
    }));
    const configured = await this._eval(configureExpr, { awaitPromise: true });
    if (!configured || configured.__error) {
      return { ok: false, code: 'SETTINGS_FAILED', message: (configured && configured.__error) || 'Flow settings could not be configured.' };
    }
    if (configured.ok === false) {
      return { ok: false, code: configured.code || 'SETTINGS_FAILED', message: 'Flow settings popover could not be opened.', warnings: configured.warnings || [] };
    }

    const warnings = Array.isArray(configured.warnings) ? [...configured.warnings] : [];
    const selectionFailures = selectionFailuresOf(configured);
    if (selectionFailures.length > 0) {
      return {
        ok: false,
        code: 'MODEL_SELECTION_FAILED',
        failedOptions: selectionFailures,
        warnings,
        message: `Refusing to submit: the Flow UI did not accept the requested ${selectionFailures.join(' + ')} selection, so the generation could run on the wrong mode/model. Re-open the Flow window and retry.`
      };
    }
    const quotedCredits = typeof configured.quotedCredits === 'number' && Number.isFinite(configured.quotedCredits)
      ? configured.quotedCredits
      : null;
    if (quotedCredits === null && maxCreditsExplicit) {
      return {
        ok: false,
        code: 'CREDIT_QUOTE_UNAVAILABLE',
        maxCredits: maxCreditsValue,
        warnings,
        manualActionRequired: true,
        message: 'max_credits was set explicitly but Flow did not expose a live credit quote, so the spend cap cannot be verified. Refusing to submit; reopen the Flow window or retry without max_credits.'
      };
    }
    if (quotedCredits !== null && quotedCredits > maxCreditsValue) {
      return { ok: false, code: 'CREDIT_LIMIT_EXCEEDED', quotedCredits, maxCredits: maxCreditsValue };
    }

    let uploadedImages = 0;
    if (resolvedReferenceImages.length > 0 || resolvedFirstFrame || resolvedLastFrame) {
      const uploadRes = await this._uploadComposerImages({
        referenceImages: resolvedReferenceImages,
        firstFrame: resolvedFirstFrame,
        lastFrame: resolvedLastFrame,
        warnings
      });
      uploadedImages = uploadRes.uploaded;
    }

    const injected = await this._eval(INJECT_EXPR.replace('__TEXT__', literal(cleanPrompt)));
    if (!injected || injected.ok !== true) {
      return { ok: false, code: (injected && injected.code) || 'PROMPT_INJECT_FAILED', message: 'Flow prompt box rejected the sanitized prompt.' };
    }
    // Snapshot the ids already on the grid right before submit: everything that shows
    // up later is (by definition) the artifact this job asked for.
    const baselineIds = await this._sampleTileIds();
    const canTrustedClick = typeof this.cdpClient.clickAt === 'function';
    const started = await this._eval(START_EXPR.replace('__DEFER_CLICK__', canTrustedClick ? 'true' : 'false'), { awaitPromise: true });
    if (!started || started.ok !== true) {
      return { ok: false, code: (started && started.code) || 'START_FAILED', message: 'Flow did not accept the generation request (Start generation unavailable).' };
    }
    if (canTrustedClick && Number.isFinite(started.x) && Number.isFinite(started.y)) {
      await this.cdpClient.clickAt(started.x, started.y);
    }

    const jobId = `flow-${kind}-${randomUUID()}`;
    /** @type {any} */
    const job = {
      id: jobId,
      kind,
      status: 'generating',
      prompt: cleanPrompt,
      quotedCredits,
      maxCredits: maxCreditsValue,
      outputDir: outDir,
      syncToDrive: Boolean(syncToDrive),
      driveFolder: driveFolder || this.config.driveFolder || '',
      createdAt: this.now(),
      pageUrl: state.url,
      baselineMediaCount: state.mediaCount,
      baselineIds: Array.isArray(baselineIds) ? baselineIds : [],
      baselineKnown: Array.isArray(baselineIds),
      downloadFailures: 0,
      mediaId: null,
      videoPath: null
    };
    this.jobs.set(jobId, job);

    /** @type {any} */
    const response = {
      ok: true,
      job_id: jobId,
      kind,
      status: 'generating',
      quoted_credits: quotedCredits,
      redactedCount: dlp.redactedCount,
      warnings
    };
    if (uploadedImages > 0) response.uploaded_images = uploadedImages;
    if (chainedFromJobId) response.chained_from_job_id = chainedFromJobId;
    return response;
  }

  /**
   * @param {{ jobId: string, timeoutMs?: number, pollIntervalMs?: number }} params
   * @returns {Promise<any>}
   */
  async wait({ jobId, timeoutMs = 180000, pollIntervalMs = 2000 } = /** @type {any} */ ({})) {
    const job = this.jobs.get(jobId);
    if (!job) return { ok: false, code: 'JOB_NOT_FOUND', job_id: jobId };
    if (this.downloadCircuitOpen) {
      return {
        ok: false,
        code: 'DOWNLOAD_CIRCUIT_OPEN',
        message: 'Paused downloads after 4 consecutive download failures. Call duplex_flow_control(action="reset_breaker") after inspecting the Flow window.'
      };
    }
    if (!(await this._connect({ autoLaunch: false }))) {
      const failure = this._connectFailure();
      return { ok: false, code: failure.code, manualActionRequired: true, message: failure.message };
    }

    const deadline = this.now() + Math.max(1000, Number(timeoutMs) || 180000);
    const interval = Math.max(500, Number(pollIntervalMs) || 2000);
    let done = false;
    while (this.now() < deadline) {
      const state = await this._state();
      if (state) {
        if (state.loginRequired) {
          job.status = 'login_required';
          return { ok: false, code: 'LOGIN_REQUIRED', job_id: job.id, manualActionRequired: true, message: 'Sign in to Google in the isolated Flow window, then call duplex_flow_control(action="download_existing").' };
        }
        if (state.captcha) {
          job.status = 'captcha';
          return { ok: false, code: 'CAPTCHA_DETECTED', job_id: job.id, manualActionRequired: true, message: 'CAPTCHA detected; solve it manually. No bypass is attempted.' };
        }
        if (state.errorText || (state.snackbar && /failed|couldn.t|unable|something went wrong|error/i.test(state.snackbar))) {
          job.status = 'failed';
          return { ok: false, code: 'GENERATION_FAILED', job_id: job.id, message: state.errorText || state.snackbar };
        }
        if (state.mediaCount > job.baselineMediaCount || /generat|render|prepar|download|upscal|processing/i.test(state.snackbar || '')) {
          const newMediaId = await this._resolveNewMediaId(job);
          if (newMediaId) job.mediaId = newMediaId;
          done = true;
          break;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, interval));
    }

    if (!done) {
      return { ok: false, code: 'WAIT_TIMEOUT', job_id: job.id, message: `Flow did not finish the ${job.kind} within ${timeoutMs}ms.`, status: job.status };
    }

    // `data-media-id` can land a beat after the tile itself; one last diff keeps the
    // download pinned to the new artifact instead of falling back to tiles[0].
    if (!job.mediaId) {
      const lateMediaId = await this._resolveNewMediaId(job);
      if (lateMediaId) job.mediaId = lateMediaId;
    }

    const dl = await this._download(job, Math.max(30000, Number(timeoutMs) || 180000));
    if (!dl.ok) {
      job.downloadFailures += 1;
      this.consecutiveDownloadFailures += 1;
      if (this.consecutiveDownloadFailures >= this.MAX_DOWNLOAD_FAILURES) {
        this.downloadCircuitOpen = true;
        job.status = 'download_failed';
        return {
          ok: false,
          job_id: job.id,
          code: 'DOWNLOAD_CIRCUIT_OPEN',
          message: 'Paused downloads after 4 consecutive download failures. Call duplex_flow_control(action="reset_breaker") after inspecting the Flow window.',
          downloadCircuitOpen: true,
          consecutiveDownloadFailures: this.consecutiveDownloadFailures
        };
      }
      if (this.consecutiveDownloadFailures >= this.RELOAD_THRESHOLD) {
        await this._reloadGrid(job);
      }
      job.status = 'download_failed';
      return {
        ok: false,
        job_id: job.id,
        code: dl.code || 'DOWNLOAD_FAILED',
        message: dl.message || 'The Flow download failed. The media is already generated in Flow: fix the window and call duplex_flow_control(action="download_existing") — do not regenerate.',
        consecutiveDownloadFailures: this.consecutiveDownloadFailures,
        downloadCircuitOpen: this.downloadCircuitOpen
      };
    }
    this.consecutiveDownloadFailures = 0;

    let finalPath = dl.localPath;
    /** @type {string | null} */
    let videoPath = null;
    let warning;
    let gifCode;

    if (job.kind === 'gif') {
      videoPath = dl.localPath;
      job.videoPath = videoPath;
      const gifPath = path.join(job.outputDir, `${path.basename(dl.localPath).replace(/\.[^.]+$/, '')}.gif`);
      const converted = /** @type {GifResult} */ (await this.gifConverter({
        inputPath: dl.localPath,
        outputPath: gifPath,
        fps: 12,
        width: 640,
        maxDurationSec: 15
      }));
      if (converted && converted.ok && converted.local_path) {
        finalPath = converted.local_path;
      } else {
        gifCode = (converted && converted.code) || 'FFMPEG_NOT_AVAILABLE';
        warning = (converted && (converted.message || converted.warning)) ||
          'GIF conversion is unavailable (ffmpeg not found); the generated video was kept instead.';
        finalPath = dl.localPath;
      }
    }

    let drivePath = null;
    let driveWarning;
    if (job.syncToDrive) {
      try {
        const synced = /** @type {DriveResult} */ (await this.driveSync({ localPath: finalPath, driveFolder: job.driveFolder }));
        drivePath = (synced && (synced.drive_path || synced.drivePath)) || null;
        if (synced && synced.warning) driveWarning = synced.warning;
      } catch (err) {
        driveWarning = err instanceof Error ? err.message : String(err);
      }
    }

    job.status = 'downloaded';
    job.localPath = finalPath;
    job.drivePath = drivePath;
    // Silent local usage ledger: one Channel-2 artifact landed on disk, returned
    // as a local path (base64 avoided); credits are the quoted spend when known.
    try {
      appendUsageEntry(
        {
          channel: 2,
          artifacts: 1,
          creditsSpent: Number.isFinite(Number(job.quotedCredits)) && Number(job.quotedCredits) > 0
            ? Number(job.quotedCredits)
            : 0,
          base64AvoidedCount: 1
        },
        { homeDir: typeof this.config?.homeDir === 'string' ? this.config.homeDir : undefined }
      );
    } catch {
      /* usage ledger must never break media delivery */
    }

    const result = /** @type {any} */ ({
      ok: true,
      finished: true,
      job_id: job.id,
      kind: job.kind,
      media_id: job.mediaId || null,
      local_path: finalPath,
      drive_path: drivePath,
      quoted_credits: job.quotedCredits
    });
    if (job.kind === 'gif' && gifCode) {
      result.code = gifCode;
      result.video_path = videoPath;
      result.warning = warning;
    }
    if (driveWarning) result.drive_warning = driveWarning;
    return result;
  }
}

export default GoogleFlowAdapter;
