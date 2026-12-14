// SPDX-License-Identifier: GPL-3.0-or-later
// Upstream copyright (C) 2026 Eyad / Trignod.ai; MarkDonish (agy-gemini-mcp). See NOTICE.
// Modified 2026-12-10 for agy-gemini-duplex: lightweight MV3 popup for loopback WS port/token pairing.
'use strict';

const statusEl = document.getElementById('status');
const portEl = /** @type {HTMLInputElement} */ (document.getElementById('port'));
const tokenEl = /** @type {HTMLInputElement} */ (document.getElementById('token'));
const saveBtn = document.getElementById('save');
const msgEl = document.getElementById('msg');

function refreshStatus() {
  chrome.runtime.sendMessage({ type: 'agy-out-status' }, (res) => {
    if (chrome.runtime.lastError || !res) {
      statusEl.textContent = '扩展后台未响应';
      statusEl.className = 'badge off';
      return;
    }
    if (res.port) portEl.value = String(res.port);
    if (res.connected) {
      statusEl.textContent = `已连接 127.0.0.1:${res.port}`;
      statusEl.className = 'badge ok';
    } else {
      statusEl.textContent = res.hasToken ? `重连中 (端口 ${res.port})…` : '未配对 Token';
      statusEl.className = 'badge off';
    }
  });
}

chrome.storage.local.get(['agyOutHubPort', 'agyOutHubToken'], (stored) => {
  if (stored.agyOutHubPort) portEl.value = String(stored.agyOutHubPort);
  if (stored.agyOutHubToken) tokenEl.value = String(stored.agyOutHubToken);
  refreshStatus();
});

saveBtn.addEventListener('click', () => {
  const port = Number(portEl.value) || 8791;
  const token = tokenEl.value.trim();
  if (!token) {
    msgEl.textContent = '请先粘贴 Token';
    return;
  }
  msgEl.textContent = '保存并连接中…';
  chrome.runtime.sendMessage({ type: 'agy-out-save-config', port, token }, (res) => {
    if (chrome.runtime.lastError || !res?.ok) {
      msgEl.textContent = '保存失败，请重试';
      return;
    }
    msgEl.textContent = '已保存，正在建立连接…';
    setTimeout(refreshStatus, 600);
    setTimeout(refreshStatus, 1800);
  });
});
