// SPDX-License-Identifier: GPL-3.0-or-later
// Upstream MIT attribution: Copyright (c) 2026 Sword-New-New (Gemini-Bridge). See LICENSES/MIT-Gemini-Bridge.txt and NOTICE.
// Modified 2026-12-10 for agy-gemini-duplex: isolated Shadow DOM approval island for Inbound tickets, hard-unmounted on #agy-out= tabs.
'use strict';

(function inboundApprovalIsland() {
  const OUTBOUND_HASH_PREFIX = '#agy-out=';

  function isOutboundManagedHash(hash = window.location.hash) {
    return Boolean(hash && hash.startsWith(OUTBOUND_HASH_PREFIX));
  }

  if (isOutboundManagedHash()) return;

  const HOST_ATTRIBUTE = 'data-agy-inbound-host';
  const HOST_VALUE = 'approval-island';
  const POLL_INTERVAL_MS = 20000;
  const MAX_DIFF_LINES = 400;
  const DECISIONS = new Set(['allow_once', 'allow_similar', 'deny']);
  const CONNECTION_ERRORS = new Set(['native_disconnected', 'native_unavailable', 'native_timeout']);

  const FALLBACK_CSS = `
:host { all: initial; }
.agd-dock { position: fixed; right: 20px; bottom: 20px; z-index: 2147483000; display: flex; flex-direction: column; align-items: flex-end; gap: 10px; box-sizing: border-box; color: #f2f6fc; color-scheme: dark; font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", "Microsoft YaHei UI", Roboto, Arial, sans-serif; font-size: 13px; line-height: 1.45; text-align: left; }
.agd-dock *, .agd-dock *::before, .agd-dock *::after { box-sizing: border-box; }
.agd-head-controls { display: inline-flex; align-items: center; gap: 4px; flex: none; }
.agd-lang-btn { min-height: 26px; padding: 0 7px; border: 1px solid #2a3b57; border-radius: 7px; background: transparent; color: #9fb0c9; font: inherit; font-size: 11px; font-weight: 650; cursor: pointer; }
.agd-lang-btn:hover { border-color: #6aa8ff; background: #16233a; color: #f2f6fc; }
.agd-dock[data-dragging="true"] .agd-head, .agd-dock[data-dragging="true"] .agd-pill { cursor: grabbing; user-select: none; }
.agd-pill { display: inline-flex; align-items: center; gap: 8px; min-height: 38px; padding: 0 14px; border: 1px solid #3d5478; border-radius: 999px; background: #0c1424; color: #f2f6fc; font: inherit; font-weight: 650; cursor: pointer; box-shadow: 0 10px 28px rgba(0,0,0,.45); }
.agd-pill[aria-expanded="true"] { display: none; }
.agd-dot { width: 9px; height: 9px; flex: none; border-radius: 50%; background: #f87171; }
.agd-dot[data-state="online"] { background: #34d399; }
.agd-dot[data-state="pending"] { background: #f5b942; }
.agd-count { display: inline-flex; align-items: center; justify-content: center; min-width: 20px; height: 20px; padding: 0 6px; border-radius: 999px; background: #f5b942; color: #201503; font-size: 11px; font-weight: 800; }
.agd-panel { display: flex; flex-direction: column; width: min(400px, calc(100vw - 32px)); max-height: min(76vh, 720px); overflow: hidden; border: 1px solid #2a3b57; border-radius: 16px; background: #101b2e; box-shadow: 0 24px 64px rgba(0,0,0,.55); }
.agd-pill[aria-expanded="false"] + .agd-panel { display: none; }
.agd-head { display: flex; align-items: flex-start; gap: 10px; padding: 12px; border-bottom: 1px solid #2a3b57; background: linear-gradient(180deg, rgba(106,168,255,.1), transparent); }
.agd-head-main { display: flex; align-items: flex-start; gap: 9px; min-width: 0; flex: 1; }
.agd-logo { display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; flex: none; border-radius: 8px; background: #6aa8ff; color: #04121f; font-size: 10px; font-weight: 900; }
.agd-head-titles { min-width: 0; }
.agd-title { margin: 0; font-size: 13px; font-weight: 750; line-height: 1.25; }
.agd-sub { margin: 2px 0 0; color: #9fb0c9; font-size: 11.5px; }
.agd-status-pill { display: inline-flex; align-items: center; gap: 5px; margin-top: 5px; padding: 1px 8px; border: 1px solid #2a3b57; border-radius: 999px; color: #9fb0c9; font-size: 10.5px; }
.agd-status-pill::before { content: ""; width: 7px; height: 7px; border-radius: 50%; background: #f87171; }
.agd-status-pill[data-state="online"]::before { background: #34d399; }
.agd-status-pill[data-state="pending"]::before { background: #f5b942; }
.agd-icon-btn { width: 28px; height: 28px; flex: none; border: 1px solid transparent; border-radius: 8px; background: transparent; color: #9fb0c9; font: inherit; font-size: 16px; cursor: pointer; }
.agd-icon-btn:hover { border-color: #3d5478; background: #16233a; color: #f2f6fc; }
.agd-body { display: flex; flex-direction: column; gap: 10px; padding: 10px; overflow-y: auto; }
.agd-empty { padding: 18px 14px; border: 1px dashed #3d5478; border-radius: 12px; color: #9fb0c9; font-size: 12px; text-align: center; }
.agd-empty strong { display: block; margin-bottom: 4px; color: #f2f6fc; }
.agd-notice { margin: 0; padding: 8px 10px; border: 1px solid #3d5478; border-radius: 9px; background: #16233a; color: #9fb0c9; font-size: 11.5px; }
.agd-foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 12px; border-top: 1px solid #2a3b57; color: #9fb0c9; font-size: 10.5px; }
.agd-foot-btn { min-height: 26px; padding: 0 9px; border: 1px solid #2a3b57; border-radius: 7px; background: transparent; color: #f2f6fc; font: inherit; font-size: 11px; cursor: pointer; }
.agd-card { display: flex; flex-direction: column; gap: 8px; padding: 11px; border: 1px solid #2a3b57; border-radius: 12px; background: #0c1424; }
.agd-card[data-risk="high"] { border-color: rgba(248,113,113,.65); box-shadow: 0 0 20px rgba(248,113,113,.14); }
.agd-card[data-busy="true"] { opacity: .72; }
.agd-card-head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.agd-chip { display: inline-flex; align-items: center; max-width: 100%; min-height: 20px; padding: 0 7px; border: 1px solid #3d5478; border-radius: 999px; background: #16233a; color: #9fb0c9; font-family: ui-monospace, Consolas, monospace; font-size: 10.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.agd-chip-kind { border-color: rgba(106,168,255,.5); background: rgba(106,168,255,.12); color: #bcd7ff; }
.agd-chip-id { margin-left: auto; max-width: 42%; }
.agd-badge-risk { min-height: 20px; padding: 0 7px; border: 1px solid rgba(248,113,113,.7); border-radius: 999px; background: rgba(248,113,113,.16); color: #ffb4b4; font-size: 10px; font-weight: 800; letter-spacing: .05em; text-transform: uppercase; }
.agd-file-line { display: flex; align-items: center; gap: 8px; min-width: 0; }
.agd-file { min-width: 0; flex: 1; color: #dbe7fa; font-family: ui-monospace, Consolas, monospace; font-size: 11.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.agd-stat { display: inline-flex; gap: 6px; flex: none; font-family: ui-monospace, Consolas, monospace; font-size: 11px; font-weight: 700; }
.agd-stat .agd-add { color: #6ee7b7; }
.agd-stat .agd-del { color: #fca5a5; }
.agd-diff-wrap { overflow: hidden; border: 1px solid #2a3b57; border-radius: 9px; background: #070d18; }
.agd-diff-head { display: flex; align-items: center; gap: 8px; padding: 6px 9px; border-bottom: 1px solid #2a3b57; background: #16233a; }
.agd-diff { display: block; margin: 0; padding: 6px 0; max-height: 260px; overflow: auto; color: #cbd7e8; font-family: ui-monospace, Consolas, monospace; font-size: 11px; line-height: 1.5; tab-size: 2; }
.agd-diff-line { display: block; padding: 0 10px; white-space: pre; }
.agd-diff-line[data-kind="add"] { background: rgba(52,211,153,.16); color: #86efc4; }
.agd-diff-line[data-kind="del"] { background: rgba(248,113,113,.16); color: #ffaaaa; }
.agd-diff-line[data-kind="hunk"] { background: rgba(96,165,250,.14); color: #a9c9ff; font-weight: 650; }
.agd-diff-line[data-kind="ctx"] { color: #93a4bd; }
.agd-cmd { display: flex; align-items: flex-start; gap: 8px; padding: 9px 10px; border: 1px solid #2a3b57; border-radius: 9px; background: #070d18; }
.agd-prompt { display: inline-flex; align-items: center; justify-content: center; width: 20px; height: 20px; flex: none; border-radius: 6px; background: #6aa8ff; color: #04121f; font-family: ui-monospace, Consolas, monospace; font-size: 11px; font-weight: 900; }
.agd-cmd-text { min-width: 0; flex: 1; color: #eaf2ff; font-family: ui-monospace, Consolas, monospace; font-size: 11.5px; line-height: 1.55; white-space: pre-wrap; overflow-wrap: anywhere; }
.agd-meta { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.agd-cwd { max-width: 100%; color: #9fb0c9; font-family: ui-monospace, Consolas, monospace; font-size: 10.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.agd-prefix-chip { min-height: 20px; padding: 0 7px; border: 1px solid rgba(245,185,66,.5); border-radius: 999px; background: rgba(245,185,66,.14); color: #ffd98a; font-family: ui-monospace, Consolas, monospace; font-size: 10.5px; font-weight: 650; }
.agd-impact { margin: 0; color: #9fb0c9; font-size: 11.5px; }
.agd-actions { display: flex; align-items: center; justify-content: flex-end; gap: 7px; flex-wrap: wrap; }
.agd-btn { min-height: 30px; padding: 0 11px; border: 1px solid #3d5478; border-radius: 8px; background: #16233a; color: #f2f6fc; font: inherit; font-size: 11.5px; font-weight: 700; white-space: nowrap; cursor: pointer; }
.agd-btn:disabled { opacity: .5; cursor: progress; }
.agd-btn-allow { border-color: #2f8f72; background: #1c6f57; color: #eafff7; }
.agd-btn-similar { border-color: #a9791f; background: rgba(245,185,66,.16); color: #ffd98a; }
.agd-btn-deny { border-color: #a83a3a; background: transparent; color: #ffb4b4; }
.agd-pill:focus-visible, .agd-icon-btn:focus-visible, .agd-foot-btn:focus-visible, .agd-btn:focus-visible { outline: 2px solid #6aa8ff; outline-offset: 2px; }
`;

  const LANG_STORAGE_KEY = 'agy-inbound-lang';
  const POS_STORAGE_KEY = 'agy-inbound-pos';
  const SIZE_STORAGE_KEY = 'agy-inbound-size';
  const MIN_PANEL_WIDTH = 340;
  const MIN_PANEL_HEIGHT = 240;

  const I18N = {
    zh: {
      title: 'Inbound 本地审批',
      pillLabel: 'Inbound 审批',
      pillTitle: '拖动移动位置',
      offlineSub: 'Native Host 未连接，重试中',
      idleSub: '已连接，暂无待审批项',
      pendingSub: (n) => `${n} 项待审批，需点击确认`,
      connectedPill: (n) => `已连接 · ${n} 项待审批`,
      offlinePill: (n) => `未连接 · ${n} 项待审批`,
      emptyTitle: '暂无待审批请求',
      emptyDesc: '等待网页 Gemini 发起本地操作，所有写入与命令都需要点击确认。',
      footHint: '仅点击确认后生效，不自动放行',
      refresh: '刷新',
      refreshTitle: '刷新待审批列表',
      collapseTitle: '收起为悬浮胶囊',
      wideTitle: '切换宽屏（方便查看长 Diff）',
      narrowTitle: '恢复默认宽度',
      resizeTitle: '拖动调整大小（双击恢复默认）',
      langSwitch: 'EN',
      langTitle: 'Switch to English',
      working: '处理中…',
      allowOnce: '仅允许本次',
      deny: '拒绝',
      allowSimilarPrefix: (p) => `允许同类 ("${p} *")`,
      allowSimilarGeneric: '允许同类命令前缀',
      kindWrite: '写入文件',
      kindCommand: '运行命令',
      kindUnknown: '未知请求',
      highRisk: '高风险',
      noDiff: '(无差异内容)',
      moreLines: (n) => `… 还有 ${n} 行未展开`,
      noticeDenied: '已拒绝，本次请求未执行。',
      noticeSimilar: '已放行本次，并将该命令前缀加入同类策略。',
      noticeAllowed: '已放行本次请求。',
      reqFailed: '请求失败，Native Host 可能尚未连接。',
    },
    en: {
      title: 'Inbound approvals',
      pillLabel: 'Inbound',
      pillTitle: 'Drag to move',
      offlineSub: 'Native host offline · retrying',
      idleSub: 'Connected · no pending approvals',
      pendingSub: (n) => `${n} pending · human decision required`,
      connectedPill: (n) => `Connected · ${n} pending`,
      offlinePill: (n) => `Offline · ${n} pending`,
      emptyTitle: 'No pending approvals',
      emptyDesc: 'Waiting for Inbound requests. Every decision requires your click.',
      footHint: 'Explicit click only · no auto-approval',
      refresh: 'Refresh',
      refreshTitle: 'Refresh approvals',
      collapseTitle: 'Collapse to pill',
      wideTitle: 'Expand wide view',
      narrowTitle: 'Restore default width',
      resizeTitle: 'Drag to resize (double-click to reset)',
      langSwitch: '中文',
      langTitle: '切换为简体中文',
      working: 'Working…',
      allowOnce: 'Allow Once',
      deny: 'Deny',
      allowSimilarPrefix: (p) => `Allow Similar ("${p} *")`,
      allowSimilarGeneric: 'Allow Similar Prefix',
      kindWrite: 'write_file',
      kindCommand: 'run_command',
      kindUnknown: 'unknown',
      highRisk: 'High risk',
      noDiff: '(no diff payload)',
      moreLines: (n) => `… ${n} more lines`,
      noticeDenied: 'Denied. The request will not run.',
      noticeSimilar: 'Allowed once and similar prefix added to policy.',
      noticeAllowed: 'Allowed once for this request.',
      reqFailed: 'Request failed. Native host may be offline.',
    },
  };

  function detectLang() {
    try {
      const saved = window.localStorage.getItem(LANG_STORAGE_KEY);
      if (saved === 'zh' || saved === 'en') return saved;
    } catch {
      // Ignore storage access errors.
    }
    const nav = String(navigator.language || '').toLowerCase();
    return nav.startsWith('en') ? 'en' : 'zh';
  }

  function loadSavedPos() {
    try {
      const raw = window.localStorage.getItem(POS_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (parsed && Number.isFinite(parsed.left) && Number.isFinite(parsed.top)) {
        return { left: Number(parsed.left), top: Number(parsed.top) };
      }
    } catch {
      // Ignore malformed position.
    }
    return null;
  }

  function savePos(pos) {
    if (!pos) return;
    try {
      window.localStorage.setItem(POS_STORAGE_KEY, JSON.stringify(pos));
    } catch {
      // Ignore storage quota errors.
    }
  }

  function loadSavedSize() {
    try {
      const raw = window.localStorage.getItem(SIZE_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return null;
      const wide = Boolean(parsed.wide);
      const width = Number.isFinite(parsed.width) ? Math.round(Number(parsed.width)) : null;
      const height = Number.isFinite(parsed.height) ? Math.round(Number(parsed.height)) : null;
      if (wide || (width && height)) return { wide, width, height };
    } catch {
      // Ignore malformed saved size.
    }
    return null;
  }

  function saveSize(size) {
    try {
      if (!size || (!size.wide && !size.width && !size.height)) {
        window.localStorage.removeItem(SIZE_STORAGE_KEY);
      } else {
        window.localStorage.setItem(SIZE_STORAGE_KEY, JSON.stringify(size));
      }
    } catch {
      // Ignore storage quota errors.
    }
  }

  const savedSize = loadSavedSize();

  const state = {
    lang: detectLang(),
    pos: loadSavedPos(),
    wide: Boolean(savedSize && savedSize.wide),
    customSize: savedSize && savedSize.width && savedSize.height
      ? { width: savedSize.width, height: savedSize.height }
      : null,
    dragging: false,
    connected: false,
    pendingCount: 0,
    tickets: [],
    expanded: false,
    busy: new Set(),
    notice: '',
    destroyed: false,
  };

  function L() {
    return I18N[state.lang] || I18N.zh;
  }

  /**
   * Follow the Sidecar language when it is a supported value; the manual
   * top-right toggle keeps writing the same localStorage key, so either
   * source stays consistent after reload.
   * @param {unknown} value
   * @returns {boolean} true when the active language changed
   */
  function applyLang(value) {
    if (value !== 'zh' && value !== 'en') return false;
    if (state.lang === value) return false;
    state.lang = value;
    try {
      window.localStorage.setItem(LANG_STORAGE_KEY, value);
    } catch {
      // Ignore storage quota errors.
    }
    return true;
  }

  /** @type {HTMLElement | null} */
  let hostEl = null;
  /** @type {ShadowRoot | null} */
  let shadow = null;
  /** @type {HTMLElement | null} */
  let dockEl = null;
  /** @type {CSSStyleSheet | null} */
  let styleSheet = null;
  /** @type {ReturnType<typeof setInterval> | null} */
  let pollTimer = null;
  let refreshInFlight = false;
  let booted = false;

  /* ---------------------------------------------------------------- *
   * DOM helpers
   * ---------------------------------------------------------------- */

  function el(tag, props = {}, children = []) {
    const node = document.createElement(tag);
    for (const key of Object.keys(props)) {
      const value = props[key];
      if (value === null || value === undefined || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = String(value);
      else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value);
      else node.setAttribute(key, String(value));
    }
    for (const child of children) {
      if (child === null || child === undefined || child === false) continue;
      node.append(child);
    }
    return node;
  }

  function normalizeTickets(payload) {
    if (!payload) return [];
    if (Array.isArray(payload)) return payload.filter((item) => item && typeof item === 'object');
    if (typeof payload === 'object' && Array.isArray(payload.items)) {
      return payload.items.filter((item) => item && typeof item === 'object');
    }
    if (typeof payload === 'object' && Array.isArray(payload.pending)) {
      return payload.pending.filter((item) => item && typeof item === 'object');
    }
    return [];
  }

  function isPendingTicket(ticket) {
    if (!ticket || typeof ticket.id !== 'string') return false;
    return ticket.status === undefined || ticket.status === null || ticket.status === 'pending';
  }

  function sendMessageSafe(payload) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        resolve(value || null);
      };
      try {
        const maybePromise = chrome.runtime.sendMessage(payload, (response) => {
          void chrome.runtime.lastError;
          finish(response);
        });
        if (maybePromise && typeof maybePromise.then === 'function') {
          maybePromise.then((response) => finish(response), () => finish(null));
        }
      } catch {
        finish(null);
      }
    });
  }

  function describeError(error) {
    if (error && typeof error === 'object') {
      if (typeof error.message === 'string' && error.message) return error.message;
      if (typeof error.code === 'string' && error.code) return error.code;
    }
    return 'Request failed. Native host may be offline.';
  }

  function targetPath(ticket) {
    if (typeof ticket.filePath === 'string' && ticket.filePath) return ticket.filePath;
    if (Array.isArray(ticket.targets)) {
      const first = ticket.targets.find((target) => typeof target === 'string' && target);
      if (first) return first;
    }
    return '(unknown file)';
  }

  function ticketKind(ticket) {
    if (ticket.kind === 'write_file' || ticket.kind === 'run_command') return ticket.kind;
    if (typeof ticket.command === 'string' && ticket.command.trim()) return 'run_command';
    if (ticket.filePath || ticket.diff) return 'write_file';
    return 'unknown';
  }

  function allowDecisions(ticket) {
    const raw = Array.isArray(ticket.allowOptions) ? ticket.allowOptions : [];
    return raw
      .map((option) => {
        if (typeof option === 'string') return option;
        if (option && typeof option.decision === 'string') return option.decision;
        return null;
      })
      .filter(Boolean);
  }

  function commandPrefix(ticket) {
    if (typeof ticket.commandPrefix === 'string' && ticket.commandPrefix.trim()) {
      return ticket.commandPrefix.trim();
    }
    const raw = Array.isArray(ticket.allowOptions) ? ticket.allowOptions : [];
    for (const option of raw) {
      if (option && option.decision === 'allow_similar' && typeof option.prefix === 'string' && option.prefix.trim()) {
        return option.prefix.trim();
      }
    }
    return '';
  }

  function summarizeDiff(diff) {
    const summary = { add: 0, del: 0, hunks: 0 };
    if (typeof diff !== 'string' || diff.length === 0) return summary;
    for (const line of diff.split('\n')) {
      if (line.startsWith('@@')) summary.hunks += 1;
      else if (line.startsWith('+') && !line.startsWith('+++')) summary.add += 1;
      else if (line.startsWith('-') && !line.startsWith('---')) summary.del += 1;
    }
    return summary;
  }

  function diffKind(line) {
    if (line.startsWith('@@')) return 'hunk';
    if (line.startsWith('+') && !line.startsWith('+++')) return 'add';
    if (line.startsWith('-') && !line.startsWith('---')) return 'del';
    return 'ctx';
  }

  /* ---------------------------------------------------------------- *
   * Styling (styles.css with inline fallback)
   * ---------------------------------------------------------------- */

  function applyStyles(root) {
    const attachInline = (cssText) => {
      const style = document.createElement('style');
      style.textContent = cssText;
      root.append(style);
    };

    try {
      if (typeof CSSStyleSheet === 'function' && 'replaceSync' in CSSStyleSheet.prototype) {
        styleSheet = new CSSStyleSheet();
        styleSheet.replaceSync(FALLBACK_CSS);
        root.adoptedStyleSheets = [styleSheet];
      } else {
        attachInline(FALLBACK_CSS);
      }
    } catch {
      attachInline(FALLBACK_CSS);
    }

    try {
      fetch(chrome.runtime.getURL('styles.css'), { credentials: 'omit' })
        .then((response) => (response.ok ? response.text() : Promise.reject(new Error('stylesheet unavailable'))))
        .then((cssText) => {
          if (state.destroyed || typeof cssText !== 'string' || !cssText.trim()) return;
          if (styleSheet) styleSheet.replaceSync(cssText);
        })
        .catch(() => {
          // Inline fallback above remains in force.
        });
    } catch {
      // Inline fallback above remains in force.
    }
  }

  /* ---------------------------------------------------------------- *
   * Rendering
   * ---------------------------------------------------------------- */

  function statusState() {
    if (!state.connected) return 'offline';
    return (state.tickets.length || state.pendingCount) > 0 ? 'pending' : 'online';
  }

  function statusText() {
    const dict = L();
    const count = state.tickets.length || state.pendingCount || 0;
    if (!state.connected) return dict.offlineSub;
    if (count === 0) return dict.idleSub;
    return dict.pendingSub(count);
  }

  function localizeActionLabel(label, decision) {
    const dict = L();
    if (decision === 'allow_once' && label === 'Allow Once') return dict.allowOnce;
    if (decision === 'deny' && label === 'Deny') return dict.deny;
    return label;
  }

  function actionButton(label, decision, ticket, variant) {
    const dict = L();
    const busy = state.busy.has(ticket.id);
    const shownLabel = localizeActionLabel(label, decision);
    const button = el('button', {
      type: 'button',
      class: `agd-btn ${variant}`,
      'data-decision': decision,
      disabled: busy,
      title: shownLabel,
      text: busy ? dict.working : shownLabel,
    });
    button.addEventListener('click', () => {
      void decide(ticket, decision);
    });
    return button;
  }

  function renderDiff(ticket) {
    const dict = L();
    const diff = typeof ticket.diff === 'string' ? ticket.diff : '';
    const summary = summarizeDiff(diff);
    const lines = diff.length > 0 ? diff.split('\n') : [dict.noDiff];
    const shown = lines.slice(0, MAX_DIFF_LINES);
    const pre = el('pre', {
      class: 'agd-diff',
      tabindex: '0',
      'aria-label': `Unified diff for ${targetPath(ticket)}`,
    });
    for (const line of shown) {
      pre.append(el('span', { class: 'agd-diff-line', 'data-kind': diffKind(line), text: line === '' ? ' ' : line }));
    }
    if (lines.length > shown.length) {
      pre.append(
        el('span', {
          class: 'agd-diff-line',
          'data-kind': 'ctx',
          text: dict.moreLines(lines.length - shown.length),
        })
      );
    }

    return el('div', { class: 'agd-diff-wrap' }, [
      el('div', { class: 'agd-diff-head' }, [
        el('span', { class: 'agd-file', title: targetPath(ticket), text: targetPath(ticket) }),
        el('span', { class: 'agd-stat', 'aria-label': `plus ${summary.add} minus ${summary.del}` }, [
          el('span', { class: 'agd-add', text: `+${summary.add}` }),
          el('span', { class: 'agd-del', text: `-${summary.del}` }),
        ]),
      ]),
      pre,
    ]);
  }

  function kindLabel(kind) {
    const dict = L();
    if (kind === 'write_file') return dict.kindWrite;
    if (kind === 'run_command') return dict.kindCommand;
    return dict.kindUnknown;
  }

  function cardFrame(ticket, kind, headExtra, body, actions) {
    return el(
      'section',
      {
        class: 'agd-card',
        'data-kind': kind,
        'data-risk': ticket.risk === 'high' ? 'high' : 'normal',
        'data-busy': String(state.busy.has(ticket.id)),
        role: 'region',
        'aria-label': `${kindLabel(kind)} ${ticket.id}`,
      },
      [
        el('div', { class: 'agd-card-head' }, [
          el('span', { class: 'agd-chip agd-chip-kind', text: kindLabel(kind) }),
          headExtra,
          el('span', { class: 'agd-chip agd-chip-id', title: ticket.id, text: ticket.id }),
        ]),
        ...body,
        actions,
      ]
    );
  }

  function renderWriteFileCard(ticket) {
    const body = [renderDiff(ticket)];
    if (typeof ticket.impact === 'string' && ticket.impact) {
      body.unshift(el('p', { class: 'agd-impact', text: ticket.impact }));
    }
    const actions = el('div', { class: 'agd-actions' }, [
      actionButton('Allow Once', 'allow_once', ticket, 'agd-btn-allow'),
      actionButton('Deny', 'deny', ticket, 'agd-btn-deny'),
    ]);
    return cardFrame(ticket, 'write_file', null, body, actions);
  }

  function renderRunCommandCard(ticket) {
    const command = typeof ticket.command === 'string' ? ticket.command : '';
    const prefix = commandPrefix(ticket);
    const meta = el('div', { class: 'agd-meta' });
    if (typeof ticket.cwd === 'string' && ticket.cwd) {
      meta.append(el('span', { class: 'agd-cwd', title: ticket.cwd, text: `cwd: ${ticket.cwd}` }));
    }
    if (prefix) {
      meta.append(
        el('span', {
          class: 'agd-prefix-chip',
          title: `Allow similar commands matching "${prefix} *"`,
          text: `${prefix} *`,
        })
      );
    }

    const dict = L();
    const showsSimilar = allowDecisions(ticket).includes('allow_similar');
    const actions = el('div', { class: 'agd-actions' }, [
      actionButton('Allow Once', 'allow_once', ticket, 'agd-btn-allow'),
      showsSimilar
        ? actionButton(
            prefix ? dict.allowSimilarPrefix(prefix) : dict.allowSimilarGeneric,
            'allow_similar',
            ticket,
            'agd-btn-similar'
          )
        : null,
      actionButton('Deny', 'deny', ticket, 'agd-btn-deny'),
    ]);

    const body = [
      el('div', { class: 'agd-cmd' }, [
        el('span', { class: 'agd-prompt', 'aria-hidden': 'true', text: '$' }),
        el('code', { class: 'agd-cmd-text', text: command || '(command unavailable)' }),
      ]),
      meta,
    ];
    if (typeof ticket.impact === 'string' && ticket.impact) {
      body.push(el('p', { class: 'agd-impact', text: ticket.impact }));
    }

    const riskBadge =
      ticket.risk === 'high'
        ? el('span', { class: 'agd-badge-risk', role: 'status', title: dict.highRisk, text: dict.highRisk })
        : null;

    return cardFrame(ticket, 'run_command', riskBadge, body, actions);
  }

  function renderUnknownCard(ticket) {
    const actions = el('div', { class: 'agd-actions' }, [
      actionButton('Deny', 'deny', ticket, 'agd-btn-deny'),
    ]);
    const title = typeof ticket.actionLabel === 'string' && ticket.actionLabel ? ticket.actionLabel : 'Unsupported approval kind';
    return cardFrame(ticket, 'unknown', null, [el('p', { class: 'agd-impact', text: title })], actions);
  }

  function renderTicket(ticket) {
    const kind = ticketKind(ticket);
    if (kind === 'write_file') return renderWriteFileCard(ticket);
    if (kind === 'run_command') return renderRunCommandCard(ticket);
    return renderUnknownCard(ticket);
  }

  function renderEmpty() {
    const dict = L();
    return el('div', { class: 'agd-empty' }, [
      el('strong', { text: dict.emptyTitle }),
      el('span', { text: dict.emptyDesc }),
    ]);
  }

  function clampPos(left, top, width, height) {
    const pad = 8;
    const maxLeft = Math.max(pad, window.innerWidth - Math.max(width, 120) - pad);
    const maxTop = Math.max(pad, window.innerHeight - Math.max(height, 48) - pad);
    return {
      left: Math.min(Math.max(pad, Math.round(left)), maxLeft),
      top: Math.min(Math.max(pad, Math.round(top)), maxTop),
    };
  }

  function applyDockPosition(node) {
    if (!node || !state.pos) return;
    const rect = node.getBoundingClientRect();
    const clamped = clampPos(state.pos.left, state.pos.top, rect.width || 160, rect.height || 48);
    state.pos = clamped;
    node.style.left = `${clamped.left}px`;
    node.style.top = `${clamped.top}px`;
    node.style.right = 'auto';
    node.style.bottom = 'auto';
  }

  function attachDragHandle(handle, targetDock, onClickIfNotDragged) {
    handle.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      const target = /** @type {HTMLElement | null} */ (event.target);
      if (target && target.closest('button') && handle !== target.closest('button')) return;

      const rect = targetDock.getBoundingClientRect();
      const startX = event.clientX;
      const startY = event.clientY;
      const originLeft = rect.left;
      const originTop = rect.top;
      let moved = false;

      const onMove = (moveEvent) => {
        const dx = moveEvent.clientX - startX;
        const dy = moveEvent.clientY - startY;
        if (!moved && Math.hypot(dx, dy) < 5) return;
        moved = true;
        state.dragging = true;
        targetDock.setAttribute('data-dragging', 'true');
        const next = clampPos(originLeft + dx, originTop + dy, rect.width, rect.height);
        state.pos = next;
        targetDock.style.left = `${next.left}px`;
        targetDock.style.top = `${next.top}px`;
        targetDock.style.right = 'auto';
        targetDock.style.bottom = 'auto';
      };

      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        if (moved) {
          state.dragging = false;
          targetDock.removeAttribute('data-dragging');
          savePos(state.pos);
        } else if (typeof onClickIfNotDragged === 'function') {
          onClickIfNotDragged();
        }
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    });
  }

  function clampSize(width, height) {
    const maxW = Math.max(MIN_PANEL_WIDTH, window.innerWidth - 24);
    const maxH = Math.max(MIN_PANEL_HEIGHT, window.innerHeight - 24);
    return {
      width: Math.min(Math.max(MIN_PANEL_WIDTH, Math.round(width)), maxW),
      height: Math.min(Math.max(MIN_PANEL_HEIGHT, Math.round(height)), maxH),
    };
  }

  function applyPanelSize(panelNode) {
    if (!panelNode) return;
    if (state.customSize) {
      const clamped = clampSize(state.customSize.width, state.customSize.height);
      state.customSize = clamped;
      panelNode.setAttribute('data-resized', 'true');
      panelNode.removeAttribute('data-wide');
      panelNode.style.width = `${clamped.width}px`;
      panelNode.style.height = `${clamped.height}px`;
      panelNode.style.maxHeight = `${clamped.height}px`;
      return;
    }
    panelNode.removeAttribute('data-resized');
    panelNode.style.width = '';
    panelNode.style.height = '';
    panelNode.style.maxHeight = '';
    if (state.wide) panelNode.setAttribute('data-wide', 'true');
    else panelNode.removeAttribute('data-wide');
  }

  function attachResizeHandle(handle, panelNode, targetDock, dir) {
    handle.addEventListener('dblclick', (event) => {
      event.stopPropagation();
      state.customSize = null;
      state.wide = false;
      saveSize(null);
      applyPanelSize(panelNode);
      if (state.pos) applyDockPosition(targetDock);
    });

    handle.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.stopPropagation();
      event.preventDefault();

      const panelRect = panelNode.getBoundingClientRect();
      const dockRect = targetDock.getBoundingClientRect();
      const startX = event.clientX;
      const startY = event.clientY;
      const startW = panelRect.width;
      const startH = panelRect.height;
      const anchorRight = dockRect.right;
      const anchorBottom = dockRect.bottom;
      const hadPos = Boolean(state.pos);

      state.dragging = true;
      targetDock.setAttribute('data-dragging', 'true');

      const onMove = (moveEvent) => {
        const dx = moveEvent.clientX - startX;
        const dy = moveEvent.clientY - startY;
        const rawW = dir === 'nw' ? startW - dx : startW + dx;
        const rawH = dir === 'nw' ? startH - dy : startH + dy;
        const nextSize = clampSize(rawW, rawH);
        state.wide = false;
        state.customSize = nextSize;
        applyPanelSize(panelNode);

        if (dir === 'nw' && hadPos) {
          const nextPos = clampPos(anchorRight - nextSize.width, anchorBottom - nextSize.height, nextSize.width, nextSize.height);
          state.pos = nextPos;
          targetDock.style.left = `${nextPos.left}px`;
          targetDock.style.top = `${nextPos.top}px`;
          targetDock.style.right = 'auto';
          targetDock.style.bottom = 'auto';
        } else if (state.pos) {
          applyDockPosition(targetDock);
        }
      };

      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        state.dragging = false;
        targetDock.removeAttribute('data-dragging');
        saveSize(state.customSize ? { wide: false, width: state.customSize.width, height: state.customSize.height } : null);
        if (state.pos) savePos(state.pos);
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    });
  }

  function render() {
    if (state.destroyed || !shadow) return;
    if (isOutboundManagedHash()) {
      teardown();
      return;
    }

    const dict = L();
    const count = state.tickets.length || state.pendingCount || 0;
    const expanded = state.expanded;
    const dotState = statusState();

    const pill = el(
      'button',
      {
        type: 'button',
        class: 'agd-pill',
        'aria-expanded': String(expanded),
        'aria-label': `${dict.title}, ${count}`,
        title: dict.pillTitle,
      },
      [
        el('span', { class: 'agd-dot', 'data-state': dotState, 'aria-hidden': 'true' }),
        el('span', { class: 'agd-pill-label', text: dict.pillLabel }),
        count > 0 ? el('span', { class: 'agd-count', text: String(count) }) : null,
      ]
    );

    const langBtn = el('button', {
      type: 'button',
      class: 'agd-lang-btn',
      title: dict.langTitle,
      text: dict.langSwitch,
    });
    langBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      state.lang = state.lang === 'zh' ? 'en' : 'zh';
      try {
        window.localStorage.setItem(LANG_STORAGE_KEY, state.lang);
      } catch {
        // Ignore storage errors.
      }
      render();
    });

    const isExpandedWide = Boolean(state.wide || state.customSize);
    const wideBtn = el('button', {
      type: 'button',
      class: 'agd-icon-btn',
      title: isExpandedWide ? dict.narrowTitle : dict.wideTitle,
      'aria-label': isExpandedWide ? dict.narrowTitle : dict.wideTitle,
      text: isExpandedWide ? '⤡' : '⤢',
    });
    wideBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      if (state.wide || state.customSize) {
        state.wide = false;
        state.customSize = null;
        saveSize(null);
      } else {
        state.wide = true;
        state.customSize = null;
        saveSize({ wide: true });
      }
      render();
    });

    const collapseBtn = el('button', {
      type: 'button',
      class: 'agd-icon-btn',
      title: dict.collapseTitle,
      'aria-label': dict.collapseTitle,
      text: '–',
    });
    collapseBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      state.expanded = false;
      render();
    });

    const head = el('header', { class: 'agd-head', title: dict.pillTitle }, [
      el('div', { class: 'agd-head-main' }, [
        el('span', { class: 'agd-logo', 'aria-hidden': 'true', text: 'AGY' }),
        el('div', { class: 'agd-head-titles' }, [
          el('h2', { class: 'agd-title', text: dict.title }),
          el('p', { class: 'agd-sub', text: statusText() }),
          el('span', {
            class: 'agd-status-pill',
            'data-state': dotState,
            role: 'status',
            text: state.connected ? dict.connectedPill(count) : dict.offlinePill(count),
          }),
        ]),
      ]),
      el('div', { class: 'agd-head-controls' }, [langBtn, wideBtn, collapseBtn]),
    ]);

    const body = el('div', { class: 'agd-body' });
    if (state.tickets.length === 0) body.append(renderEmpty());
    else for (const ticket of state.tickets) body.append(renderTicket(ticket));
    if (state.notice) body.append(el('p', { class: 'agd-notice', role: 'status', text: state.notice }));

    const refreshBtn = el('button', { type: 'button', class: 'agd-foot-btn', title: dict.refreshTitle, text: dict.refresh });
    refreshBtn.addEventListener('click', () => {
      void refreshAll();
    });

    const foot = el('footer', { class: 'agd-foot' }, [
      el('span', { text: dict.footHint }),
      refreshBtn,
    ]);

    const resizeNw = el('div', {
      class: 'agd-resize-handle agd-resize-nw',
      role: 'separator',
      'aria-label': dict.resizeTitle,
      title: dict.resizeTitle,
    });
    const resizeSe = el('div', {
      class: 'agd-resize-handle agd-resize-se',
      role: 'separator',
      'aria-label': dict.resizeTitle,
      title: dict.resizeTitle,
    });

    const panel = el('aside', { class: 'agd-panel', role: 'complementary', 'aria-label': dict.title }, [
      resizeNw,
      head,
      body,
      foot,
      resizeSe,
    ]);

    dockEl = el('div', { class: 'agd-dock', 'data-open': String(expanded), 'data-connected': String(state.connected) }, [
      pill,
      panel,
    ]);
    shadow.replaceChildren(dockEl);
    applyPanelSize(panel);
    applyDockPosition(dockEl);
    attachDragHandle(pill, dockEl, () => {
      state.expanded = true;
      render();
    });
    attachDragHandle(head, dockEl);
    attachResizeHandle(resizeNw, panel, dockEl, 'nw');
    attachResizeHandle(resizeSe, panel, dockEl, 'se');
  }

  /* ---------------------------------------------------------------- *
   * Data flow
   * ---------------------------------------------------------------- */

  function upsertTicket(ticket) {
    if (!isPendingTicket(ticket)) return;
    const isNew = !state.tickets.some((item) => item.id === ticket.id);
    state.tickets = [ticket, ...state.tickets.filter((item) => item.id !== ticket.id)];
    state.pendingCount = state.tickets.length;
    if (isNew) state.expanded = true;
  }

  async function refreshAll() {
    if (state.destroyed || refreshInFlight) return;
    refreshInFlight = true;
    try {
      const status = await sendMessageSafe({ type: 'inbound-status' });
      if (state.destroyed) return;
      if (status && status.ok && status.data) {
        state.connected = Boolean(status.data.connected);
        if (Number.isFinite(status.data.pendingCount)) state.pendingCount = Number(status.data.pendingCount);
        applyLang(status.data.lang);
        render();
      }

      // Always attempt the list: it also lets the service worker (re)open the native port.
      const response = await sendMessageSafe({ type: 'inbound-list-approvals' });
      if (state.destroyed) return;
      if (response && response.ok) {
        state.connected = true;
        const hadTickets = state.tickets.length > 0;
        state.tickets = normalizeTickets(response.data).filter(isPendingTicket);
        state.pendingCount = state.tickets.length;
        if (!hadTickets && state.tickets.length > 0) state.expanded = true;
      } else if (response && response.error && CONNECTION_ERRORS.has(response.error.code)) {
        state.connected = false;
      }
      render();
    } finally {
      refreshInFlight = false;
    }
  }

  async function decide(ticket, decision) {
    if (state.destroyed || !ticket || typeof ticket.id !== 'string') return;
    if (isOutboundManagedHash()) {
      teardown();
      return;
    }
    if (!DECISIONS.has(decision) || state.busy.has(ticket.id)) return;

    state.busy.add(ticket.id);
    state.notice = '';
    render();

    let response = null;
    try {
      response = await sendMessageSafe({ type: 'inbound-decide', ticketId: ticket.id, decision });
    } finally {
      if (!state.destroyed) state.busy.delete(ticket.id);
    }
    if (state.destroyed) return;

    if (response && response.ok) {
      const dict = L();
      state.tickets = state.tickets.filter((item) => item.id !== ticket.id);
      state.pendingCount = state.tickets.length;
      state.notice =
        decision === 'deny'
          ? dict.noticeDenied
          : decision === 'allow_similar'
            ? dict.noticeSimilar
            : dict.noticeAllowed;
    } else {
      state.notice = describeError(response && response.error);
      void refreshAll();
    }
    render();
  }

  function onRuntimeMessage(message) {
    if (state.destroyed || !message || typeof message !== 'object') return;
    if (message.type === 'inbound-unmount') {
      teardown();
      return;
    }
    if (message.type === 'inbound-link') {
      state.connected = Boolean(message.connected);
      render();
      return;
    }
    if (message.type !== 'inbound-push') return;

    const event = message.event;
    const data = message.data;
    if (event === 'approval_created') {
      if (data && typeof data.id === 'string') {
        upsertTicket(data);
        state.connected = true;
      }
    } else if (event === 'approval_decided') {
      if (data && typeof data.id === 'string') {
        state.tickets = state.tickets.filter((item) => item.id !== data.id);
        state.pendingCount = state.tickets.length;
        state.busy.delete(data.id);
      }
    } else if (event === 'status_changed') {
      if (data && typeof data === 'object') {
        if (typeof data.connected === 'boolean') state.connected = data.connected;
        if (Number.isFinite(data.pendingCount)) state.pendingCount = Number(data.pendingCount);
        const pendingList = Array.isArray(data.items) ? data.items : Array.isArray(data.pending) ? data.pending : null;
        if (pendingList) {
          state.tickets = normalizeTickets(pendingList).filter(isPendingTicket);
          state.pendingCount = state.tickets.length;
        }
        if (data.running === true) state.connected = true;
        // The trailing render() below repaints with the Sidecar language immediately.
        applyLang(data.lang);
      }
    } else {
      return;
    }
    render();
  }

  /* ---------------------------------------------------------------- *
   * Lifecycle / isolation
   * ---------------------------------------------------------------- */

  function onHashChange() {
    if (isOutboundManagedHash()) teardown();
  }

  function onVisibilityChange() {
    if (!state.destroyed && document.visibilityState === 'visible') void refreshAll();
  }

  function onResize() {
    if (!state.destroyed && dockEl && state.pos) applyDockPosition(dockEl);
  }

  function teardown() {
    if (state.destroyed) return;
    state.destroyed = true;
    state.tickets = [];
    state.busy.clear();
    booted = true;

    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    window.removeEventListener('hashchange', onHashChange);
    window.removeEventListener('resize', onResize);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    try {
      chrome.runtime.onMessage.removeListener(onRuntimeMessage);
    } catch {
      // Extension context may be invalidated during reload; nothing left to detach.
    }
    if (hostEl && hostEl.parentNode) hostEl.parentNode.removeChild(hostEl);
    hostEl = null;
    shadow = null;
    dockEl = null;
    styleSheet = null;
  }

  function mount() {
    if (state.destroyed || hostEl) return;
    const parent = document.body || document.documentElement;
    if (!parent) return;

    hostEl = document.createElement('div');
    hostEl.setAttribute(HOST_ATTRIBUTE, HOST_VALUE);
    shadow = hostEl.attachShadow({ mode: 'closed' });
    applyStyles(shadow);
    parent.append(hostEl);

    chrome.runtime.onMessage.addListener(onRuntimeMessage);
    window.addEventListener('resize', onResize);
    document.addEventListener('visibilitychange', onVisibilityChange);
    pollTimer = setInterval(() => {
      if (document.visibilityState !== 'hidden') void refreshAll();
    }, POLL_INTERVAL_MS);

    render();
    void refreshAll();
  }

  function boot() {
    if (state.destroyed || booted) return;
    if (isOutboundManagedHash()) {
      teardown();
      return;
    }
    booted = true;
    mount();
  }

  window.addEventListener('hashchange', onHashChange);

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
