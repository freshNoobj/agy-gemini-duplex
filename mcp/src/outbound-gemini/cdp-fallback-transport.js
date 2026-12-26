// SPDX-License-Identifier: GPL-3.0-or-later
// Upstream copyright (C) 2026 Eyad / Trignod.ai; MarkDonish (agy-gemini-mcp). See NOTICE.
// Created 2026-12-26 for agy-gemini-duplex: silent CDP fallback transport for Channel 1 Web Gemini tabs when no MV3 extension is paired on the loopback WS hub.
// @ts-check

import fs from 'node:fs';
import path from 'node:path';
import { CdpClient } from '../outbound-media/cdp-client.js';
import { resolveMediaOutputDir } from '../core/config.js';

const GEMINI_STATE_EXPR = String.raw`(() => {
  const txt = (el) => (el && el.textContent ? el.textContent : '').replace(/\s+/g, ' ').trim();
  const vis = (el) => !!(el && (el.offsetWidth || el.offsetHeight || el.getClientRects().length));
  const body = txt(document.body).slice(0, 12000);
  const url = location.href;
  const captcha = Boolean(document.querySelector('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], .g-recaptcha, #captcha')) ||
    /unusual traffic|not a robot|verify you are human/i.test(body);
  const loginRequired = /accounts\.google\.com|\/signin/i.test(url) ||
    Array.from(document.querySelectorAll('a, button')).filter(vis).some((el) => /^(sign in|登录|登入)$/i.test(txt(el)));
  const responses = Array.from(document.querySelectorAll('model-response, message-content, .model-response-text, [data-response-id]')).filter(vis);
  const stopBtn = Array.from(document.querySelectorAll('button')).filter(vis)
    .some((b) => /stop|停止生成|停止/i.test((b.getAttribute('aria-label') || txt(b)).trim()));
  const images = Array.from(document.querySelectorAll('model-response img, message-content img, .generated-image img')).filter((img) => vis(img) && img.naturalWidth >= 128 && img.naturalHeight >= 128);
  return {
    url,
    captcha,
    loginRequired,
    responseCount: responses.length,
    lastResponseText: responses.length ? txt(responses[responses.length - 1]) : '',
    generating: stopBtn,
    imageCount: images.length
  };
})()`;

const GEMINI_SEND_EXPR = String.raw`(async () => {
  const promptText = __PROMPT__;
  const vis = (el) => !!(el && (el.offsetWidth || el.offsetHeight || el.getClientRects().length));
  const txt = (el) => (el && el.textContent ? el.textContent : '').replace(/\s+/g, ' ').trim();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const box =
    Array.from(document.querySelectorAll('rich-textarea .ql-editor, [contenteditable="true"][role="textbox"], textarea')).filter(vis)[0] || null;
  if (!box) return { ok: false, code: 'PROMPT_BOX_NOT_FOUND' };
  box.focus();
  if (box.tagName === 'TEXTAREA') {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    if (setter) setter.call(box, promptText); else box.value = promptText;
  } else {
    try {
      const range = document.createRange();
      range.selectNodeContents(box);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand('insertText', false, promptText);
    } catch {}
    if (!(box.innerText || '').trim()) box.textContent = promptText;
  }
  box.dispatchEvent(new Event('input', { bubbles: true }));
  await sleep(250);
  const sendBtn = Array.from(document.querySelectorAll('button')).filter((b) => vis(b) && !b.disabled && b.getAttribute('aria-disabled') !== 'true')
    .find((b) => /send message|send|发送|提交/i.test((b.getAttribute('aria-label') || txt(b)).trim()));
  if (!sendBtn) return { ok: false, code: 'SEND_BUTTON_NOT_FOUND' };
  const r = sendBtn.getBoundingClientRect();
  return { ok: true, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
})()`;

const GEMINI_DOWNLOAD_LATEST_IMG_EXPR = String.raw`(() => {
  const vis = (el) => !!(el && (el.offsetWidth || el.offsetHeight || el.getClientRects().length));
  const btns = Array.from(document.querySelectorAll('button, a')).filter(vis)
    .filter((el) => /download full size|download image|download|下载完整尺寸|下载图片|下载/i.test((el.getAttribute('aria-label') || el.textContent || '').trim()));
  const dl = btns[btns.length - 1];
  if (!dl) return { ok: false, code: 'IMAGE_DOWNLOAD_BUTTON_NOT_FOUND' };
  dl.scrollIntoView({ block: 'center' });
  const r = dl.getBoundingClientRect();
  dl.click();
  return { ok: true, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
})()`;

/**
 * @param {string} code
 * @param {string} message
 */
function transportError(code, message) {
  const err = /** @type {Error & { code: string }} */ (new Error(message || code));
  err.code = code;
  return err;
}

/**
 * Create a Channel-1 transport that tries the paired MV3 WebSocket extension first,
 * and silently falls back to an already-open `gemini.google.com` tab on the isolated
 * CDP port (default 9333) when no extension client is connected.
 *
 * Strictly silent: never calls `Page.bringToFront`, never auto-launches Chrome,
 * and never crosses the bridge with inline base64 imagery.
 *
 * @param {{
 *   primaryTransport: { dispatchPrompt: Function, dispatchImage: Function },
 *   config: Record<string, any>,
 *   cdpClientFactory?: () => any
 * }} options
 */
export function createCdpFallbackTransport({ primaryTransport, config, cdpClientFactory }) {
  /** @type {any} */
  let cachedCdp = null;

  const getCdp = () => {
    if (cachedCdp) return cachedCdp;
    cachedCdp = typeof cdpClientFactory === 'function'
      ? cdpClientFactory()
      : new CdpClient({
          port: Number(config?.cdpPort || 9333),
          profileDir: path.join(config.homeDir, 'cdp-profile'),
          downloadDir: config.outputDir
        });
    return cachedCdp;
  };

  async function connectGeminiTab() {
    const cdp = getCdp();
    if (typeof cdp.isConnected === 'function' && cdp.isConnected()) return cdp;
    await cdp.connect({
      targetUrlPattern: 'gemini.google.com',
      preferUrlPattern: '/app',
      autoLaunch: false
    });
    return cdp;
  }

  /**
   * @param {any} input
   */
  async function cdpDispatchPrompt(input) {
    const cdp = await connectGeminiTab();
    const before = await cdp.evaluate(GEMINI_STATE_EXPR);
    if (before?.captcha) throw transportError('CAPTCHA_DETECTED', 'Web Gemini is showing a CAPTCHA. Solve it manually.');
    if (before?.loginRequired) throw transportError('LOGIN_REQUIRED', 'Sign in to Google Gemini in the browser tab first.');

    const baseCount = Number(before?.responseCount || 0);
    const baseText = String(before?.lastResponseText || '');
    const sent = await cdp.evaluate(GEMINI_SEND_EXPR.replace('__PROMPT__', JSON.stringify(String(input.prompt || ''))));
    if (!sent || sent.ok !== true) {
      throw transportError((sent && sent.code) || 'SEND_NOT_DETECTED', 'Could not inject prompt into Web Gemini tab.');
    }
    if (typeof cdp.clickAt === 'function' && Number.isFinite(sent.x) && Number.isFinite(sent.y)) {
      await cdp.clickAt(sent.x, sent.y);
    }

    const timeoutMs = Math.max(5000, Number(input.timeoutMs) || 120000);
    const deadline = Date.now() + timeoutMs;
    let lastText = '';
    let stableTicks = 0;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1200));
      const state = await cdp.evaluate(GEMINI_STATE_EXPR);
      if (state?.captcha) throw transportError('CAPTCHA_DETECTED', 'CAPTCHA detected while waiting for Gemini reply.');
      if (state?.loginRequired) throw transportError('LOGIN_REQUIRED', 'Web Gemini signed out while waiting for reply.');
      const curText = String(state?.lastResponseText || '');
      const hasNew = Number(state?.responseCount || 0) > baseCount || (curText && curText !== baseText);
      if (hasNew && !state?.generating) {
        if (curText === lastText && curText.length > 0) {
          stableTicks += 1;
          if (stableTicks >= 2) {
            return {
              ok: true,
              text: curText,
              sessionKey: input.sessionKey ?? null,
              tabHash: input.tabHash ?? null,
              via: 'cdp-fallback'
            };
          }
        } else {
          lastText = curText;
          stableTicks = 0;
        }
      }
    }
    throw transportError('RESPONSE_TIMEOUT', 'Timed out waiting for Web Gemini reply over CDP.');
  }

  /**
   * @param {any} input
   */
  async function cdpDispatchImage(input) {
    const cdp = await connectGeminiTab();
    const before = await cdp.evaluate(GEMINI_STATE_EXPR);
    if (before?.captcha) throw transportError('CAPTCHA_DETECTED', 'Web Gemini is showing a CAPTCHA. Solve it manually.');
    if (before?.loginRequired) throw transportError('LOGIN_REQUIRED', 'Sign in to Google Gemini in the browser tab first.');

    const baseImages = Number(before?.imageCount || 0);
    const outDir = resolveMediaOutputDir('flow', config, { outputDir: input.outputDir, workspaceRoot: input.workspaceRoot });
    try { fs.mkdirSync(outDir, { recursive: true }); } catch { /* noop */ }
    try { await cdp.setDownloadBehavior(outDir); } catch { /* noop */ }

    const sent = await cdp.evaluate(GEMINI_SEND_EXPR.replace('__PROMPT__', JSON.stringify(String(input.prompt || ''))));
    if (!sent || sent.ok !== true) {
      throw transportError((sent && sent.code) || 'SEND_NOT_DETECTED', 'Could not inject image prompt into Web Gemini tab.');
    }
    if (typeof cdp.clickAt === 'function' && Number.isFinite(sent.x) && Number.isFinite(sent.y)) {
      await cdp.clickAt(sent.x, sent.y);
    }

    const timeoutMs = Math.max(10000, Number(input.timeoutMs) || 180000);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 2000));
      const state = await cdp.evaluate(GEMINI_STATE_EXPR);
      if (state?.captcha) throw transportError('CAPTCHA_DETECTED', 'CAPTCHA detected while generating Gemini image.');
      if (state?.loginRequired) throw transportError('LOGIN_REQUIRED', 'Web Gemini signed out while generating image.');
      if (!state?.generating && Number(state?.imageCount || 0) > baseImages) {
        const dl = await cdp.waitForDownload({
          downloadDir: outDir,
          timeoutMs: 45000,
          stallTimeoutMs: 30000,
          triggerFn: async () => {
            const res = await cdp.evaluate(GEMINI_DOWNLOAD_LATEST_IMG_EXPR);
            if (!res || res.ok !== true) {
              throw transportError((res && res.code) || 'IMAGE_DOWNLOAD_BUTTON_NOT_FOUND', 'Download button not found on Gemini image.');
            }
          }
        });
        const localPath = dl && (dl.localPath || dl.local_path || dl.path);
        if (!localPath) throw transportError('DOWNLOAD_FAILED', 'Gemini image download did not produce a local file.');
        return {
          ok: true,
          localPath,
          sessionKey: input.sessionKey ?? null,
          tabHash: input.tabHash ?? null,
          via: 'cdp-fallback'
        };
      }
    }
    throw transportError('IMAGE_TIMEOUT', 'Timed out waiting for Web Gemini image over CDP.');
  }

  return {
    async dispatchPrompt(input) {
      try {
        return await primaryTransport.dispatchPrompt(input);
      } catch (err) {
        if (err && /** @type {any} */ (err).code === 'NO_CLIENT_CONNECTED') {
          try {
            return await cdpDispatchPrompt(input);
          } catch (cdpErr) {
            // Preserve hard-stop codes (CAPTCHA / LOGIN) from CDP; otherwise surface original NO_CLIENT_CONNECTED if no tab exists.
            const code = /** @type {any} */ (cdpErr)?.code;
            if (code === 'CAPTCHA_DETECTED' || code === 'LOGIN_REQUIRED') throw cdpErr;
            if (code === 'CDP_UNREACHABLE' || code === 'CDP_TARGET_NOT_FOUND') throw err;
            throw cdpErr;
          }
        }
        throw err;
      }
    },
    async dispatchImage(input) {
      try {
        return await primaryTransport.dispatchImage(input);
      } catch (err) {
        if (err && /** @type {any} */ (err).code === 'NO_CLIENT_CONNECTED') {
          try {
            return await cdpDispatchImage(input);
          } catch (cdpErr) {
            const code = /** @type {any} */ (cdpErr)?.code;
            if (code === 'CAPTCHA_DETECTED' || code === 'LOGIN_REQUIRED') throw cdpErr;
            if (code === 'CDP_UNREACHABLE' || code === 'CDP_TARGET_NOT_FOUND') throw err;
            throw cdpErr;
          }
        }
        throw err;
      }
    }
  };
}

export default createCdpFallbackTransport;
