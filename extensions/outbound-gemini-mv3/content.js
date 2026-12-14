// SPDX-License-Identifier: GPL-3.0-or-later
// Upstream copyright (C) 2026 Eyad / Trignod.ai; MarkDonish (agy-gemini-mcp). See NOTICE.
// Modified 2026-12-10 for agy-gemini-duplex: hard `#agy-out=` tab isolation, review/auto dispatch,
// streaming quiescence detection, CAPTCHA/login circuit break, model switching, and an image hand-off that binds each
// generated picture to its originating request so only a chrome.downloads localPath travels back.
'use strict';

/**
 * Outbound Web Gemini content script.
 *
 * Physical isolation guard: this file is inert on every Gemini tab except the managed ones whose
 * URL hash starts with `#agy-out=`. Ordinary tabs are never read, typed into, or clicked.
 */
(() => {
  if (!window.location.hash || !window.location.hash.startsWith('#agy-out=')) return;

  const OUTBOUND_HASH_PREFIX = '#agy-out=';
  const MANAGED_HASH = window.location.hash;
  const SESSION_KEY = decodeURIComponent(MANAGED_HASH.slice(OUTBOUND_HASH_PREFIX.length)) || 'default';

  /**
   * Re-pin `#agy-out=<sessionKey>` onto the URL if Gemini's SPA router strips the hash
   * after creating a conversation URL (/app -> /app/<chatId>). This script only boots
   * when `#agy-out=` was already present at startup, so ordinary tabs are never touched.
   */
  function ensureManagedHashPinned() {
    if (window.location.hostname !== 'gemini.google.com') return;
    if (!window.location.hash || !window.location.hash.startsWith(OUTBOUND_HASH_PREFIX)) {
      try {
        window.history.replaceState(
          window.history.state,
          '',
          `${window.location.pathname}${window.location.search}${MANAGED_HASH}`
        );
      } catch {
        /* ignore */
      }
    }
  }

  setInterval(ensureManagedHashPinned, 1500);

  const EDITOR_SELECTOR =
    'div.ql-editor[contenteditable="true"], rich-textarea div[contenteditable="true"], div[contenteditable="true"][role="textbox"]';
  const SEND_SELECTOR =
    'button.send-button, button[data-test-id="send-button"], button[aria-label="Send" i], button[aria-label="Send message" i], button[aria-label="发送"], button[aria-label="发送消息"], button[aria-label="傳送訊息"]';
  const STOP_SELECTOR = 'button.stop-button, button[aria-label*="Stop" i], button[aria-label*="停止"]';
  const COMPLETED_SELECTOR =
    'button[aria-label*="Copy response" i], button[aria-label*="Copy" i], button[aria-label*="复制"], button[aria-label*="複製"], copy-response-button, message-actions [data-test-id="copy-button"], .response-container-footer [data-test-id="copy-button"]';
  const BUSY_SELECTOR = 'mat-progress-spinner, [role="progressbar"], .loading-indicator, [aria-busy="true"]';
  const CAPTCHA_FRAME_SELECTOR =
    'iframe[src*="recaptcha" i], iframe[src*="google.com/sorry" i], iframe[src*="hcaptcha" i], iframe[title*="reCAPTCHA" i], iframe[title*="人机"], iframe[title*="人機"]';
  const CAPTCHA_WIDGET_SELECTOR = '.g-recaptcha, [data-sitekey], [id*="recaptcha" i]';
  const CAPTCHA_TEXT_RE =
    /(?:verify\s+you(?:'|’)?re\s+(?:human|not\s+a\s+robot)|unusual\s+traffic\s+from\s+your\s+computer|i(?:'|’)?m\s+not\s+a\s+robot|请确认您不是机器人|人机身份验证|人機驗證|检测到异常流量|異常流量|请完成人机验证|進行人機驗證)/i;
  const SIGN_IN_SELECTOR =
    'a[href*="accounts.google.com/ServiceLogin"], a[href*="accounts.google.com/signin"], button[data-test-id="sign-in-button"], a[aria-label*="Sign in" i], button[aria-label*="Sign in" i], a[aria-label*="登录"], a[aria-label*="登入"]';
  const MODEL_TRIGGER_SELECTOR =
    'bard-mode-switcher button, [data-test-id="bard-mode-menu-button"], [data-test-id*="mode-switcher" i] button, [data-test-id*="model" i] button, button[aria-label*="Switch model" i], button[aria-label*="选择模型"], button[aria-label*="切換模型"]';
  const MODEL_MENU_ITEM_SELECTOR =
    '.cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane [role="menuitemradio"], .cdk-overlay-pane [role="option"], .cdk-overlay-pane button, [role="menu"] [role="menuitem"], [role="menu"] [role="menuitemradio"]';

  const REVIEW_TIMEOUT_MS = 120_000;
  /**
   * Unified Channel-1 reply budget. The coordinator (`DEFAULT_TIMEOUT_MS`), the loopback hub
   * (`DEFAULT_REQUEST_TIMEOUT_MS`) and the MV3 worker (`DEFAULT_COMMAND_TIMEOUT_MS`) share this
   * same baseline; the server-sent `timeoutMs` in the command frame always wins. Outer layers
   * add a margin so the innermost layer fails first with a precise code.
   */
  const DEFAULT_TIMEOUT_MS = 180_000;
  const IMAGE_HANDOFF_TIMEOUT_MS = 150_000;
  const STREAM_SETTLE_TICKS = 2;
  /** Stable window when the reply's bottom action bar (copy/thumbs) is already rendered. */
  const STREAM_SETTLE_MS_WITH_ACTIONS = 1_000;
  /** Stable window when the action bar has not appeared yet (slower, avoids truncated replies). */
  const STREAM_SETTLE_MS_NO_ACTIONS = 2_200;
  const QUIET_TICKS = 6;
  const QUIET_MS = 4_500;
  const POLL_INTERVAL_MS = 400;
  const MIN_IMAGE_EDGE_PX = 256;
  /** After submit, bail out early when neither a generating state nor a new turn appears. */
  const SEND_DETECT_DELAY_MS = 18_000;

  /** @param {number} ms */
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  /** @param {string} text */
  const normalize = (text) => String(text || '').replace(/\s+/g, ' ').trim();

  /** @param {string} text */
  const normalizeDraft = (text) =>
    String(text || '')
      .replace(/\r\n?/g, '\n')
      .replace(/\u00a0/g, ' ')
      .replace(/\n{2,}/g, '\n')
      .trim();

  /**
   * Honour the server-sent `timeoutMs` (coordinator -> hub -> worker -> content) instead of a
   * hard-coded local deadline; `fallback` only applies when the frame carries no budget.
   * @param {unknown} requested
   * @param {number} [fallback]
   * @returns {number}
   */
  function resolveTimeoutBudget(requested, fallback = DEFAULT_TIMEOUT_MS) {
    const value = Number(requested);
    if (Number.isFinite(value) && value > 0) return Math.floor(value);
    return fallback;
  }

  /**
   * @param {Element | null | undefined} el
   * @returns {boolean}
   */
  function visible(el) {
    if (!el || !(el instanceof Element) || !el.isConnected) return false;
    if (el.getAttribute('aria-hidden') === 'true') return false;
    const rects = el.getClientRects();
    if (rects.length > 0) return true;
    try {
      const style = getComputedStyle(el);
      return style.display !== 'none' && style.visibility !== 'hidden';
    } catch {
      return false;
    }
  }

  /**
   * @param {string} selector
   * @param {ParentNode} [root]
   * @returns {Element | null}
   */
  function firstVisible(selector, root = document) {
    for (const el of root.querySelectorAll(selector)) {
      if (visible(el)) return el;
    }
    return null;
  }

  /**
   * @param {string} code
   * @param {string} message
   */
  function contentError(code, message) {
    const err = new Error(message || code);
    // @ts-ignore - structured code consumed by background.js
    err.code = code;
    return err;
  }

  /* ---------------------------------------------------------------- *
   * Circuit breakers: CAPTCHA / login walls
   * ---------------------------------------------------------------- */

  /**
   * Fast, cheap detection of a human-verification or login wall.
   * @returns {{ code: string, message: string } | null}
   */
  function detectHardStop() {
    if (
      window.location.hostname === 'accounts.google.com' ||
      /\/signin|\/ServiceLogin|\/v3\/signin/i.test(window.location.href)
    ) {
      return {
        code: 'LOGIN_REQUIRED',
        message: 'Gemini redirected to the Google sign-in page. Sign in manually, then resume the outbound session.'
      };
    }

    if (/^\/sorry(?:\/|$)/i.test(window.location.pathname) || /\/sorry\/index/i.test(window.location.href)) {
      return {
        code: 'CAPTCHA_DETECTED',
        message: 'Google served the /sorry risk-control page. Complete the verification manually, then resume.'
      };
    }

    const frame = Array.from(document.querySelectorAll(CAPTCHA_FRAME_SELECTOR)).find((el) => {
      if (!visible(el)) return false;
      if (el.closest('.grecaptcha-badge, model-response, message-content, user-query')) return false;
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0 && rect.width < 90 && rect.height < 90) return false;
      return true;
    });
    if (frame) {
      return {
        code: 'CAPTCHA_DETECTED',
        message: 'A reCAPTCHA/hCaptcha challenge frame is visible. Complete it manually, then resume.'
      };
    }

    const widget = Array.from(document.querySelectorAll(CAPTCHA_WIDGET_SELECTOR)).find(
      (el) => visible(el) && !el.closest('.grecaptcha-badge, model-response, message-content, user-query')
    );
    if (widget) {
      return {
        code: 'CAPTCHA_DETECTED',
        message: 'A human-verification widget is visible. Complete it manually, then resume.'
      };
    }

    for (const dialog of document.querySelectorAll('[role="dialog"], [role="alertdialog"], .cdk-overlay-pane')) {
      if (!visible(dialog)) continue;
      if (dialog.closest('model-response, message-content, user-query')) continue;
      const text = normalize(dialog.textContent || '');
      if (text && CAPTCHA_TEXT_RE.test(text)) {
        return {
          code: 'CAPTCHA_DETECTED',
          message: 'Gemini displayed a human-verification notice. Complete it manually, then resume.'
        };
      }
    }

    if (firstVisible(SIGN_IN_SELECTOR)) {
      return {
        code: 'LOGIN_REQUIRED',
        message: 'The Gemini tab is signed out. Sign in manually, then resume the outbound session.'
      };
    }

    return null;
  }

  /** @param {{ code: string, message: string } | null} stop */
  function assertNoHardStop(stop) {
    if (stop) throw contentError(stop.code, stop.message);
  }

  /* ---------------------------------------------------------------- *
   * Composer & model switcher interaction
   * ---------------------------------------------------------------- */

  /**
   * Locate the Web Gemini model dropdown trigger button.
   * @returns {HTMLButtonElement | null}
   */
  function findModelTrigger() {
    const primary = firstVisible(MODEL_TRIGGER_SELECTOR);
    if (primary) return /** @type {HTMLButtonElement} */ (primary);
    const menuTriggers = Array.from(document.querySelectorAll('button[aria-haspopup="menu"]')).filter(visible);
    const fallback = menuTriggers.find((btn) => {
      if (btn.closest('model-response, message-content, user-query, pre, code')) return false;
      const text = normalize(btn.textContent || '').toLowerCase();
      const aria = normalize(btn.getAttribute('aria-label') || '').toLowerCase();
      return /(?:gemini|flash|pro|thinking|fast|2\.5|3\.0|model|模型)/i.test(`${text} ${aria}`);
    });
    return fallback ? /** @type {HTMLButtonElement} */ (fallback) : null;
  }

  /**
   * Switch the Web Gemini model dropdown inside the `#agy-out=` tab when `model` is specified.
   * @param {string | undefined} wantedModel
   * @returns {Promise<{ switched: boolean, selected?: string }>}
   */
  async function selectModelIfRequested(wantedModel) {
    const wanted = normalize(wantedModel || '').toLowerCase();
    if (!wanted) return { switched: false };

    const trigger = findModelTrigger();
    if (!trigger) {
      throw contentError('MODEL_SELECTOR_NOT_FOUND', 'Could not locate the Web Gemini model dropdown button.');
    }

    const currentText = normalize(trigger.textContent || '').toLowerCase();
    if (currentText && currentText.includes(wanted)) {
      return { switched: true, selected: normalize(trigger.textContent || '') };
    }

    trigger.click();
    const deadline = Date.now() + 2_500;
    /** @type {Element[]} */
    let items = [];
    while (Date.now() < deadline) {
      await sleep(150);
      items = Array.from(document.querySelectorAll(MODEL_MENU_ITEM_SELECTOR)).filter(visible);
      if (items.length > 0) break;
    }

    const exact = items.find((el) => {
      const t = normalize(el.textContent || '').toLowerCase();
      const aria = normalize(el.getAttribute('aria-label') || '').toLowerCase();
      return t === wanted || aria === wanted;
    });
    const match =
      exact ||
      items.find((el) => {
        const t = normalize(el.textContent || '').toLowerCase();
        const aria = normalize(el.getAttribute('aria-label') || '').toLowerCase();
        return t.includes(wanted) || aria.includes(wanted);
      });

    if (!match) {
      try {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      } catch {
        /* ignore */
      }
      const backdrop = /** @type {HTMLElement | null} */ (
        document.querySelector('.cdk-overlay-backdrop.cdk-overlay-backdrop-showing')
      );
      if (backdrop) backdrop.click();
      throw contentError(
        'MODEL_NOT_FOUND',
        `Requested Web Gemini model "${wantedModel}" was not found in the model dropdown.`
      );
    }

    /** @type {HTMLElement} */ (match).click();
    await sleep(350);
    return { switched: true, selected: normalize(match.textContent || '') };
  }

  /**
   * Locate the primary Gemini chat composer editor.
   * Modern Gemini pages may render secondary contenteditable nodes (e.g. title/canvas/search);
   * scope to composer containers first and pick the bottom-most visible ql-editor.
   * @returns {HTMLElement}
   */
  function currentEditor() {
    const allVisible = Array.from(document.querySelectorAll(EDITOR_SELECTOR)).filter(visible);
    if (allVisible.length === 0) {
      throw contentError('EDITOR_NOT_FOUND', 'No visible Gemini editor found. Open a fresh #agy-out chat.');
    }
    // Prefer editors inside the main chat composer container.
    const inComposer = allVisible.filter((el) => Boolean(composerOf(/** @type {HTMLElement} */ (el))));
    const pool = inComposer.length > 0 ? inComposer : allVisible;
    // Prefer Quill editor nodes (div.ql-editor) when present.
    const qlEditors = pool.filter((el) => el.matches('div.ql-editor[contenteditable="true"]'));
    const candidates = qlEditors.length > 0 ? qlEditors : pool;
    // Drop outer wrappers that contain another candidate editor.
    const leafCandidates = candidates.filter(
      (el) => !candidates.some((other) => other !== el && el.contains(other))
    );
    const ranked = (leafCandidates.length > 0 ? leafCandidates : candidates).slice().sort((a, b) => {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      return rb.bottom - ra.bottom;
    });
    return /** @type {HTMLElement} */ (ranked[0]);
  }

  /**
   * @param {HTMLElement} editor
   * @returns {Element | null}
   */
  function composerOf(editor) {
    return editor.closest('input-area-v2, input-container, chat-input, .input-area, form');
  }

  /**
   * Insert text through the browser editing pipeline so Angular/Quill stays in sync.
   * Replaces any existing draft cleanly even in background (`auto` mode) tabs.
   * @param {HTMLElement} editor
   * @param {string} text
   */
  function insertText(editor, text) {
    editor.focus();
    const range = document.createRange();
    range.selectNodeContents(editor);
    const selection = window.getSelection();
    if (selection) {
      selection.removeAllRanges();
      selection.addRange(range);
    }
    try {
      document.execCommand('delete', false);
    } catch {
      /* ignore */
    }
    const inserted = document.execCommand('insertText', false, text);
    if (!inserted || normalizeDraft(editor.innerText || editor.textContent || '') !== normalizeDraft(text)) {
      // Background tabs may suppress execCommand; update Quill DOM and fire InputEvent directly.
      editor.textContent = '';
      const p = document.createElement('p');
      p.textContent = text;
      editor.appendChild(p);
      editor.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText', data: text }));
      editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      editor.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }

  /**
   * @param {HTMLElement} editor
   * @param {string} expected
   */
  function verifyDraft(editor, expected) {
    const actual = normalizeDraft(editor.innerText || editor.textContent || '');
    if (actual !== normalizeDraft(expected)) {
      throw contentError('DRAFT_MISMATCH', 'The composer content does not match the prompt that was injected.');
    }
  }

  /**
   * Wait briefly for Angular/Quill change detection to enable the Send button
   * (in `auto` mode, clicking synchronously 0ms after insertText races Angular).
   * @param {HTMLElement} editor
   * @param {number} [timeoutMs]
   * @returns {Promise<void>}
   */
  async function clickSend(editor, timeoutMs = 4_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const composer = composerOf(editor) || document;
      const buttons = Array.from(composer.querySelectorAll(SEND_SELECTOR)).filter(visible);
      const send = /** @type {HTMLButtonElement | undefined} */ (buttons[0]);
      if (send && !send.disabled && send.getAttribute('aria-disabled') !== 'true') {
        send.click();
        return;
      }
      await sleep(120);
    }
    throw contentError('SEND_BUTTON_UNAVAILABLE', 'The Gemini send button is not clickable yet.');
  }

  /* ---------------------------------------------------------------- *
   * Review banner (manual send gate)
   * ---------------------------------------------------------------- */

  /**
   * Render a fixed review banner and resolve when the operator clicks "Send".
   * @param {string} prompt
   * @returns {Promise<void>}
   */
  function awaitManualSend(prompt) {
    return new Promise((resolve, reject) => {
      const host = document.createElement('div');
      host.style.cssText =
        'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:2147483647;font:600 13px system-ui;';
      const shadow = host.attachShadow({ mode: 'closed' });
      const card = document.createElement('div');
      card.style.cssText =
        'background:#202124;color:#fff;border:1px solid #5f6368;border-radius:12px;padding:12px 16px;max-width:560px;box-shadow:0 6px 24px #0007;display:flex;flex-direction:column;gap:8px;';
      const label = document.createElement('div');
      label.textContent = `agy-gemini-duplex 审阅 · ${SESSION_KEY}（点击发送后才会提交给 Gemini）`;
      label.style.cssText = 'font-size:12px;color:#9aa0a6;';
      const preview = document.createElement('div');
      preview.textContent = prompt.length > 420 ? `${prompt.slice(0, 420)}…` : prompt;
      preview.style.cssText = 'white-space:pre-wrap;max-height:140px;overflow:auto;font-weight:400;line-height:1.45;';
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;';
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.textContent = '取消';
      cancelBtn.style.cssText =
        'all:initial;cursor:pointer;color:#fff;background:#3c4043;border-radius:8px;padding:6px 12px;font:600 12px system-ui;';
      const sendBtn = document.createElement('button');
      sendBtn.type = 'button';
      sendBtn.textContent = '发送';
      sendBtn.style.cssText =
        'all:initial;cursor:pointer;color:#fff;background:#1a73e8;border-radius:8px;padding:6px 14px;font:600 12px system-ui;';

      row.append(cancelBtn, sendBtn);
      card.append(label, preview, row);
      shadow.append(card);
      document.documentElement.append(host);

      const finish = () => {
        clearTimeout(timer);
        host.remove();
      };

      const timer = setTimeout(() => {
        finish();
        reject(contentError('REVIEW_TIMEOUT', 'Nobody approved the outbound prompt before the review deadline.'));
      }, REVIEW_TIMEOUT_MS);

      sendBtn.addEventListener('click', () => {
        finish();
        resolve();
      });
      cancelBtn.addEventListener('click', () => {
        finish();
        reject(contentError('REVIEW_REJECTED', 'The operator cancelled the outbound prompt.'));
      });
    });
  }

  /* ---------------------------------------------------------------- *
   * Reply extraction — newline-preserving Markdown serialization
   * ---------------------------------------------------------------- */

  /**
   * Structural subtrees that are never part of the answer: reasoning drawers, the bottom
   * action bar, icon glyphs, citation chips and source footnotes. Tag names are matched
   * upper-case because HTML tag matching is case-insensitive (`<model-thoughts>` ==
   * `MODEL-THOUGHTS`).
   */
  const NOISE_TAGS = new Set([
    'MODEL-THOUGHTS',
    'MODEL-THOUGHTS-CONTAINER',
    'THOUGHTS-CONTAINER',
    'THINKING-DRAWER',
    'MESSAGE-ACTIONS',
    'MAT-ICON',
    'MAT-ICON-BUTTON',
    'CITATION-MARKER',
    'SOURCE-FOOTNOTE',
    'SOURCES-LIST',
    'RESPONSE-FOOTER',
    'RESPONSE-CONTAINER-FOOTER',
    'COPY-RESPONSE-BUTTON',
    'BUTTON'
  ]);

  /** Class-name fallback for the same noise families (Angular may render plain divs). */
  const NOISE_CLASS_RE =
    /\b(?:model-thoughts|thoughts-container|thinking-drawer|message-actions|mat-icon|citation-marker|source-footnote|sources-list|response-footer|response-container-footer|action-buttons|buttons-container)\b/i;

  /** Elements that end a line in Markdown output. */
  const BLOCK_TAGS = new Set([
    'P', 'DIV', 'SECTION', 'ARTICLE', 'MAIN', 'HEADER', 'FOOTER', 'ASIDE', 'NAV',
    'UL', 'OL', 'LI', 'DL', 'DT', 'DD',
    'TABLE', 'THEAD', 'TBODY', 'TFOOT', 'TR', 'TD', 'TH', 'CAPTION',
    'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
    'BLOCKQUOTE', 'PRE', 'HR', 'FIGURE', 'FIGCAPTION', 'BR',
    'MODEL-RESPONSE', 'MESSAGE-CONTENT', 'RESPONSE-CONTAINER'
  ]);

  /**
   * Longest run of backticks inside `text`, so a generated fence can never be closed early.
   * @param {string} text
   * @returns {number}
   */
  function longestBacktickRun(text) {
    let longest = 0;
    for (const run of String(text || '').match(/`+/g) || []) longest = Math.max(longest, run.length);
    return longest;
  }

  /**
   * Collapse intra-line whitespace only. Line breaks come from block elements / `<br>`, so
   * a text node must never be flattened with `\s+` -> ' ' across newlines.
   * @param {string} text
   * @returns {string}
   */
  function collapseInline(text) {
    return String(text || '')
      .replace(/[\t\r\n]+/g, ' ')
      .replace(/\u00a0/g, ' ')
      .replace(/ {2,}/g, ' ');
  }

  /**
   * Walk ancestors up to (but excluding) `root` looking for a noise subtree.
   * @param {any} node
   * @param {any} root
   * @returns {boolean}
   */
  function isNoiseNode(node, root) {
    for (let current = node; current && current.nodeType === 1; current = current.parentNode) {
      if (current === root) return false;
      if (NOISE_TAGS.has(String(current.tagName || '').toUpperCase())) return true;
      const className = typeof current.className === 'string' ? current.className : '';
      if (className && NOISE_CLASS_RE.test(className)) return true;
    }
    return false;
  }

  /**
   * Rebuild the raw source of a code block. Newlines normally live in text nodes, but some
   * renderers wrap every line in its own block container, so those are re-joined with `\n`
   * while inline highlight `<span>` tokens stay glued to their line.
   * @param {any} node
   * @returns {string}
   */
  function codeText(node) {
    let out = '';
    for (const child of node.childNodes || []) {
      if (child.nodeType === 3) {
        out += child.nodeValue || '';
        continue;
      }
      if (child.nodeType !== 1) continue;
      const tag = String(child.tagName || '').toUpperCase();
      const className = typeof child.className === 'string' ? child.className : '';
      const isLineWrapper =
        tag === 'DIV' || tag === 'P' || tag === 'CODE-LINE' || tag === 'LI' || /\bcode-?line\b/i.test(className);
      const inner = codeText(child);
      if (isLineWrapper) {
        if (out && !out.endsWith('\n')) out += '\n';
        out += inner;
        if (!out.endsWith('\n')) out += '\n';
      } else {
        out += inner;
      }
    }
    return out;
  }

  /**
   * Serialize a `<pre><code>` block into a fenced code block, preserving every newline.
   * @param {any} pre
   * @returns {string}
   */
  function serializeCodeBlock(pre) {
    let codeEl = null;
    for (const child of pre.childNodes || []) {
      if (child.nodeType === 1 && String(child.tagName || '').toUpperCase() === 'CODE') {
        codeEl = child;
        break;
      }
    }
    const source = codeEl || pre;
    const raw = codeText(source).replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ');
    const content = raw.replace(/^\n+/, '').replace(/\s+$/, '');
    const classNames = [
      typeof source.className === 'string' ? source.className : '',
      typeof pre.className === 'string' ? pre.className : ''
    ].join(' ');
    const languageMatch = /language-([\w+#.-]+)/i.exec(classNames);
    const dataLanguage = typeof source.getAttribute === 'function' ? source.getAttribute('data-language') : null;
    const language = String(dataLanguage || (languageMatch ? languageMatch[1] : '') || '').trim();
    const fence = '`'.repeat(Math.max(3, longestBacktickRun(content) + 1));
    return `${fence}${language}\n${content}\n${fence}`;
  }

  /**
   * @param {any} cell
   * @param {any} root
   * @returns {string}
   */
  function serializeTableCell(cell, root) {
    return collapseInline(serializeChildren(cell, root))
      .replace(/\s*\n+\s*/g, ' ')
      .replace(/\|/g, '\\|')
      .trim();
  }

  /**
   * Serialize a `<table>` into a GitHub-flavoured Markdown table (first row becomes the header).
   * @param {any} table
   * @param {any} root
   * @returns {string}
   */
  function serializeTable(table, root) {
    /** @type {string[][]} */
    const rows = [];
    const visit = (/** @type {any} */ node) => {
      for (const child of node.childNodes || []) {
        if (child.nodeType !== 1) continue;
        if (isNoiseNode(child, root)) continue;
        const tag = String(child.tagName || '').toUpperCase();
        if (tag === 'TR') {
          /** @type {string[]} */
          const cells = [];
          for (const cell of child.childNodes || []) {
            if (cell.nodeType !== 1) continue;
            const cellTag = String(cell.tagName || '').toUpperCase();
            if (cellTag !== 'TD' && cellTag !== 'TH') continue;
            cells.push(serializeTableCell(cell, root));
          }
          if (cells.length > 0) rows.push(cells);
          continue;
        }
        visit(child);
      }
    };
    visit(table);

    if (rows.length === 0) return '';
    const width = Math.max(...rows.map((row) => row.length));
    const pad = (/** @type {string[]} */ row) => {
      const next = row.slice();
      while (next.length < width) next.push('');
      return next;
    };
    const header = pad(rows[0]);
    const lines = [
      `| ${header.join(' | ')} |`,
      `| ${header.map(() => '---').join(' | ')} |`
    ];
    for (const row of rows.slice(1)) lines.push(`| ${pad(row).join(' | ')} |`);
    return lines.join('\n');
  }

  /**
   * Serialize `<ul>` / `<ol>` into `- ` / `1. ` lines, indenting continuation lines.
   * @param {any} list
   * @param {any} root
   * @returns {string}
   */
  function serializeList(list, root) {
    const ordered = String(list.tagName || '').toUpperCase() === 'OL';
    const start = Number(typeof list.getAttribute === 'function' ? list.getAttribute('start') : NaN);
    let index = Number.isFinite(start) && start > 0 ? start : 1;
    /** @type {string[]} */
    const lines = [];
    for (const child of list.childNodes || []) {
      if (child.nodeType !== 1) continue;
      if (String(child.tagName || '').toUpperCase() !== 'LI') continue;
      if (isNoiseNode(child, root)) continue;
      const body = serializeChildren(child, root).replace(/^\n+/, '').replace(/\n+$/, '');
      const parts = body.split('\n');
      const marker = ordered ? `${index}.` : '-';
      lines.push(`${marker} ${parts[0] || ''}`.replace(/[ \t]+$/, ''));
      for (const line of parts.slice(1)) lines.push(line ? `  ${line}` : '');
      index += 1;
    }
    return lines.join('\n');
  }

  /**
   * @param {any} node
   * @param {any} root
   * @returns {string}
   */
  function serializeChildren(node, root) {
    let out = '';
    for (const child of node.childNodes || []) out += serializeNode(child, root);
    return out;
  }

  /**
   * @param {any} node
   * @param {any} root
   * @returns {string}
   */
  function serializeNode(node, root) {
    if (!node) return '';
    if (node.nodeType === 3) return collapseInline(node.nodeValue);
    if (node.nodeType !== 1) return '';
    if (isNoiseNode(node, root)) return '';

    const tag = String(node.tagName || '').toUpperCase();

    if (tag === 'BR') return '\n';
    if (tag === 'PRE') return `\n\n${serializeCodeBlock(node)}\n\n`;
    if (tag === 'CODE') {
      const inner = String(node.textContent || '').replace(/\s+$/, '');
      if (!inner) return '';
      const ticks = '`'.repeat(Math.max(1, longestBacktickRun(inner) + 1));
      return `${ticks}${inner}${ticks}`;
    }
    if (tag === 'IMG') {
      const alt = collapseInline(typeof node.getAttribute === 'function' ? node.getAttribute('alt') : '')
        .replace(/\s+/g, ' ')
        .trim();
      return alt ? `![${alt}]` : '';
    }
    if (tag === 'TABLE') {
      const table = serializeTable(node, root);
      return table ? `\n\n${table}\n\n` : '';
    }
    if (tag === 'UL' || tag === 'OL') {
      const list = serializeList(node, root);
      return list ? `\n\n${list}\n\n` : '';
    }
    if (/^H[1-6]$/.test(tag)) {
      const heading = collapseInline(serializeChildren(node, root)).trim();
      return heading ? `\n\n${'#'.repeat(Number(tag[1]))} ${heading}\n\n` : '';
    }
    if (tag === 'HR') return '\n\n---\n\n';
    if (tag === 'BLOCKQUOTE') {
      const quoted = serializeChildren(node, root).trim();
      if (!quoted) return '';
      const body = quoted
        .split('\n')
        .map((line) => (line ? `> ${line}` : '>'))
        .join('\n');
      return `\n\n${body}\n\n`;
    }
    if (BLOCK_TAGS.has(tag)) {
      const inner = serializeChildren(node, root).trim();
      return inner ? `\n\n${inner}\n\n` : '';
    }
    return serializeChildren(node, root);
  }

  /**
   * Trim trailing whitespace and collapse 3+ consecutive blank lines, but never touch the
   * inside of a fenced code block (blank lines and indentation there are significant).
   * @param {string} text
   * @returns {string}
   */
  function normalizeReplyMarkdown(text) {
    const source = String(text || '')
      .replace(/\r\n?/g, '\n')
      .replace(/\u00a0/g, ' ');
    const parts = source.split(/(^`{3,}[^\n]*\n[\s\S]*?\n`{3,}$)/m);
    const cleaned = parts
      .map((part, index) => {
        if (index % 2 === 1) return part;
        return part
          .split('\n')
          .map((line) => line.replace(/[ \t]+$/, ''))
          .join('\n')
          .replace(/\n{3,}/g, '\n\n');
      })
      .join('');
    return cleaned.replace(/^\n+/, '').replace(/\n+$/, '');
  }

  /**
   * Serialize one reply subtree into newline-faithful Markdown (code fences, lists, tables).
   * @param {any} root
   * @returns {string}
   */
  function serializeMarkdown(root) {
    if (!root) return '';
    return normalizeReplyMarkdown(serializeChildren(root, root));
  }

  /* ---------------------------------------------------------------- *
   * Response completion detection
   * ---------------------------------------------------------------- */

  /**
   * @returns {Element[]}
   */
  function responseTurns() {
    const turns = Array.from(document.querySelectorAll('model-response'));
    return turns.length ? turns : Array.from(document.querySelectorAll('message-content'));
  }

  /**
   * @param {Element} turn
   * @returns {boolean}
   */
  function hasCompletionAction(turn) {
    return Array.from(turn.querySelectorAll(COMPLETED_SELECTOR)).some(
      (el) => !el.closest('pre, code, code-block, .code-block') && visible(el)
    );
  }

  /**
   * @param {Element} turn
   * @returns {boolean}
   */
  function isBusy(turn) {
    if (turn.getAttribute('aria-busy') === 'true') return true;
    return Array.from(turn.querySelectorAll(BUSY_SELECTOR)).some(
      (el) => !el.closest('model-thoughts, .thoughts-container') && visible(el)
    );
  }

  /**
   * Read the reply body as newline-faithful Markdown. The previous implementation flattened
   * `\s+` to a single space, which destroyed code blocks, lists and tables.
   * @param {Element} turn
   * @returns {string}
   */
  function readTurnText(turn) {
    const body = turn.matches('message-content') ? turn : turn.querySelector('message-content, .model-response-text');
    return serializeMarkdown(body || turn);
  }

  /**
   * Wait until streaming stops and the reply text is stable.
   *
   * Completion thresholds are dynamic: when the reply's bottom action bar (copy / thumbs)
   * has rendered, a short 1000ms window is enough; without it the 2200ms window avoids
   * returning a half-streamed answer.
   *
   * Early exit: if no generating state and no new reply node show up within
   * `SEND_NOT_DETECT_DELAY_MS` after submit, the click was dropped — fail fast with
   * `SEND_NOT_DETECTED` instead of idling for the whole budget.
   *
   * @param {number} baselineTurns
   * @param {number} deadline
   * @param {boolean} [requireText] image turns may legitimately produce an empty caption
   * @returns {Promise<string>}
   */
  async function waitForCompletion(baselineTurns, deadline, requireText = true) {
    const submittedAt = Date.now();
    let lastText = '';
    let settleTicks = 0;
    let settleSince = 0;
    let quietTicks = 0;
    let quietSince = 0;

    while (Date.now() < deadline) {
      assertNoHardStop(detectHardStop());
      await sleep(POLL_INTERVAL_MS);

      const turns = responseTurns();
      const turn = turns[turns.length - 1];
      const streaming = Boolean(firstVisible(STOP_SELECTOR));
      const hasAction = turn ? hasCompletionAction(turn) : false;
      const busy = turn ? isBusy(turn) : false;
      const text = turn ? readTurnText(turn) : '';
      const isNewTurn = turns.length > baselineTurns;
      const textReady = requireText ? Boolean(text) : true;
      const settleWindow = hasAction ? STREAM_SETTLE_MS_WITH_ACTIONS : STREAM_SETTLE_MS_NO_ACTIONS;

      if (!isNewTurn && !streaming && !busy && Date.now() - submittedAt >= SEND_DETECT_DELAY_MS) {
        throw contentError(
          'SEND_NOT_DETECTED',
          'The prompt never reached a generating state and produced no new reply node; the send was most likely dropped.'
        );
      }

      if (isNewTurn && textReady && text === lastText && !streaming && hasAction) {
        if (!settleSince) settleSince = Date.now();
        settleTicks += 1;
        if (settleTicks >= STREAM_SETTLE_TICKS && Date.now() - settleSince >= settleWindow) return text;
      } else {
        settleTicks = 0;
        settleSince = 0;
      }

      if (isNewTurn && textReady && text === lastText && !streaming && !busy) {
        if (!quietSince) quietSince = Date.now();
        quietTicks += 1;
        if (quietTicks >= QUIET_TICKS && Date.now() - quietSince >= QUIET_MS) return text;
      } else {
        quietTicks = 0;
        quietSince = 0;
      }

      lastText = text;
    }

    throw contentError('RESPONSE_TIMEOUT', 'Gemini did not finish replying before the deadline.');
  }

  /* ---------------------------------------------------------------- *
   * Image hand-off (chrome.downloads, localPath only)
   * ---------------------------------------------------------------- */

  /** @type {WeakSet<Element>} */
  const seenImages = new WeakSet();
  /** Request id of the image command currently in flight (null when idle). */
  let activeImageRequestId = null;
  /** @type {(() => void) | null} */
  let imageHandedOff = null;
  let imageHandedOffCount = 0;

  /**
   * Ask the service worker to persist a generated picture. The originating request id is
   * forwarded so the reply can carry the resolved `localPath` straight back to the hub.
   * @param {string} url
   */
  function requestImageDownload(url) {
    const requestId =
      activeImageRequestId || `${SESSION_KEY}:${Date.now()}:${Math.random().toString(16).slice(2, 10)}`;
    chrome.runtime
      .sendMessage({
        type: 'agy-out-download',
        requestId,
        sessionKey: SESSION_KEY,
        url
      })
      .then(() => {
        if (!activeImageRequestId || requestId !== activeImageRequestId) return;
        imageHandedOffCount += 1;
        if (imageHandedOff) imageHandedOff();
      })
      .catch(() => {
        /* background will pick up the next image */
      });
  }

  const NATIVE_IMAGE_DOWNLOAD_SELECTOR = [
    'download-generated-image-button button',
    'button[data-test-id*="download" i]',
    'button[aria-label*="Download full size" i]',
    'button[aria-label*="Download image" i]',
    'button[aria-label*="下载完整尺寸"]',
    'button[aria-label*="下载图片"]',
    'button[aria-label*="下载原图"]',
    'button[aria-label*="下載完整尺寸"]',
    'button[aria-label*="下載圖片"]',
    'generated-image button[aria-label*="Download" i]',
    'generated-image button[aria-label*="下载"]',
    'generated-image button[aria-label*="下載"]'
  ].join(', ');

  /**
   * Collect all elements matching `selector` inside `root` (including open shadow roots).
   * @param {ParentNode} root
   * @param {string} selector
   * @returns {Element[]}
   */
  function queryAllDeep(root, selector) {
    /** @type {Element[]} */
    const out = [];
    const visit = (/** @type {ParentNode} */ node) => {
      try {
        out.push(...Array.from(node.querySelectorAll(selector)));
      } catch {
        /* ignore */
      }
      const all = node.querySelectorAll ? node.querySelectorAll('*') : [];
      for (const el of all) {
        if (el.shadowRoot) visit(el.shadowRoot);
      }
    };
    visit(root);
    return out;
  }

  /**
   * Find the native Gemini generated-image Download button inside the new response turn(s).
   * @param {Element[]} newTurns
   * @returns {HTMLButtonElement | null}
   */
  function findNativeDownloadButton(newTurns) {
    for (let i = newTurns.length - 1; i >= 0; i -= 1) {
      const turn = newTurns[i];
      const matches = queryAllDeep(turn, NATIVE_IMAGE_DOWNLOAD_SELECTOR).filter(
        (el) => visible(el) && !el.closest('pre, code, code-block, .code-block')
      );
      if (matches.length > 0) {
        return /** @type {HTMLButtonElement} */ (matches[matches.length - 1]);
      }
      // Fallback: mat-icon "download" inside a button located inside generated-image / image-button container
      const iconBtns = queryAllDeep(turn, 'button').filter((btn) => {
        if (!visible(btn) || btn.closest('pre, code, code-block, .code-block')) return false;
        const iconText = normalize(btn.textContent || '').toLowerCase();
        const aria = normalize(btn.getAttribute('aria-label') || '').toLowerCase();
        const matIcon = btn.querySelector('mat-icon, [fonticon]');
        const fontIcon = matIcon ? normalize(matIcon.getAttribute('fonticon') || matIcon.textContent || '').toLowerCase() : '';
        return (
          fontIcon === 'download' ||
          iconText === 'download' ||
          /\bdownload\b|下载|下載/.test(aria)
        );
      });
      if (iconBtns.length > 0) {
        return /** @type {HTMLButtonElement} */ (iconBtns[iconBtns.length - 1]);
      }
    }
    return null;
  }

  /**
   * Scan only the newly produced response turn(s) for downloadable http(s) generated images.
   * @param {Element[]} newTurns
   * @returns {string | null}
   */
  function findTurnImageUrl(newTurns) {
    for (let i = newTurns.length - 1; i >= 0; i -= 1) {
      const imgs = queryAllDeep(newTurns[i], 'img');
      for (const node of imgs) {
        if (seenImages.has(node)) continue;
        const img = /** @type {HTMLImageElement} */ (node);
        const rect = img.getBoundingClientRect();
        const width = Math.max(img.naturalWidth || 0, img.width || 0, Math.round(rect.width || 0));
        const height = Math.max(img.naturalHeight || 0, img.height || 0, Math.round(rect.height || 0));
        if (width < MIN_IMAGE_EDGE_PX || height < MIN_IMAGE_EDGE_PX) continue;
        const src = img.currentSrc || img.src || '';
        if (!/^https?:\/\//i.test(src)) continue;
        seenImages.add(img);
        return src;
      }
    }
    return null;
  }

  /**
   * Resolve once the new turn's generated image has been handed off to chrome.downloads
   * (preferring Gemini's native full-size Download button, with direct http(s) img URL fallback).
   * @param {number} baselineTurns
   * @param {number} deadline
   * @param {number} submittedAt
   */
  async function waitForImageHandoff(baselineTurns, deadline, submittedAt) {
    let fallbackUrl = null;
    let fallbackReadySince = 0;

    while (Date.now() < deadline) {
      if (imageHandedOffCount > 0) return;
      assertNoHardStop(detectHardStop());

      const turns = responseTurns();
      const streaming = Boolean(firstVisible(STOP_SELECTOR));
      if (turns.length <= baselineTurns && !streaming && Date.now() - submittedAt >= SEND_DETECT_DELAY_MS) {
        throw contentError(
          'SEND_NOT_DETECTED',
          'The image prompt never reached a generating state and produced no new reply node; the send was most likely dropped.'
        );
      }

      if (turns.length > baselineTurns) {
        const newTurns = turns.slice(baselineTurns);
        const nativeBtn = findNativeDownloadButton(newTurns);
        if (nativeBtn && !streaming && activeImageRequestId) {
          const armed = await chrome.runtime
            .sendMessage({
              type: 'agy-out-arm-native-download',
              requestId: activeImageRequestId,
              sessionKey: SESSION_KEY
            })
            .catch(() => null);
          if (armed && armed.ok) {
            nativeBtn.click();
            imageHandedOffCount += 1;
            return;
          }
        }
        if (!fallbackUrl) {
          const candidate = findTurnImageUrl(newTurns);
          if (candidate) {
            fallbackUrl = candidate;
            fallbackReadySince = Date.now();
          }
        }
        if (fallbackUrl && !streaming && Date.now() - fallbackReadySince >= 2500) {
          requestImageDownload(fallbackUrl);
          // Wait briefly for sendMessage acknowledgement to bump imageHandedOffCount
          await sleep(600);
          if (imageHandedOffCount > 0) return;
        }
      }
      await sleep(POLL_INTERVAL_MS);
    }
    throw contentError('IMAGE_NOT_GENERATED', 'Gemini produced no downloadable image before the deadline.');
  }

  /* ---------------------------------------------------------------- *
   * Command execution
   * ---------------------------------------------------------------- */

  /**
   * @param {{ requestId: string, command: string, prompt: string, sendMode: string, model?: string, timeoutMs?: number }} message
   * @returns {Promise<Record<string, unknown>>}
   */
  async function runCommand(message) {
    const prompt = String(message.prompt || '');
    if (!prompt.trim()) throw contentError('EMPTY_PROMPT', 'The outbound prompt is empty.');
    const sendMode = message.sendMode === 'auto' ? 'auto' : 'review';
    const isImage = message.command === 'image';
    // The coordinator's budget travels with the frame; local defaults only fill the gap.
    const budget = resolveTimeoutBudget(message.timeoutMs, isImage ? IMAGE_HANDOFF_TIMEOUT_MS : DEFAULT_TIMEOUT_MS);

    assertNoHardStop(detectHardStop());

    if (!isImage && message.model) {
      await selectModelIfRequested(message.model);
    }

    const baselineTurns = responseTurns().length;
    const editor = currentEditor();

    insertText(editor, prompt);
    verifyDraft(editor, prompt);

    const reviewPromise = sendMode === 'review' ? awaitManualSend(prompt) : null;

    if (reviewPromise) {
      // In review mode the banner gates the click; the draft must survive the wait.
      await reviewPromise;
      assertNoHardStop(detectHardStop());
      verifyDraft(editor, prompt);
    }

    if (isImage) {
      activeImageRequestId = message.requestId;
      imageHandedOffCount = 0;
      imageHandedOff = () => {};
    }

    try {
      await clickSend(editor);
      const submittedAt = Date.now();
      await sleep(600);
      assertNoHardStop(detectHardStop());

      if (isImage) {
        await waitForImageHandoff(baselineTurns, submittedAt + budget, submittedAt);
        return { ok: true, accepted: true, images: imageHandedOffCount };
      }

      const text = await waitForCompletion(baselineTurns, submittedAt + budget);
      return { ok: true, text };
    } finally {
      if (isImage) {
        activeImageRequestId = null;
        imageHandedOff = null;
      }
    }
  }

  /* ---------------------------------------------------------------- *
   * Wiring
   * ---------------------------------------------------------------- */

  // Zero-dependency unit-suite hook. Content scripts run in the ISOLATED world, so page
  // scripts can never reach this object; it only re-exports pure helpers for `node --test`.
  window.__agyDuplexTestHooks = {
    serializeMarkdown,
    normalizeReplyMarkdown,
    isNoiseNode,
    resolveTimeoutBudget,
    SEND_DETECT_DELAY_MS,
    STREAM_SETTLE_MS_WITH_ACTIONS,
    STREAM_SETTLE_MS_NO_ACTIONS,
    DEFAULT_TIMEOUT_MS
  };

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message !== 'object') return false;

    // Preserve isolation: only handle messages on gemini.google.com tabs that booted with `#agy-out=`.
    if (window.location.hostname !== 'gemini.google.com') return false;
    ensureManagedHashPinned();
    if (!window.location.hash.startsWith('#agy-out=')) return false;

    if (message.type === 'agy-out-ping') {
      sendResponse({ ok: true, sessionKey: SESSION_KEY });
      return true;
    }

    if (message.type !== 'agy-out-command') return false;

    runCommand(message).then(
      (result) => sendResponse(result),
      (error) => {
        const code = error && error.code ? error.code : 'CONTENT_ERROR';
        const text = error && error.message ? error.message : String(error);
        // background.js turns this into `{ ok: false, code }` for the hub, which lets the
        // coordinator trip its circuit breaker on CAPTCHA_DETECTED / LOGIN_REQUIRED.
        sendResponse({ ok: false, code, message: text });
      }
    );
    return true;
  });
})();
