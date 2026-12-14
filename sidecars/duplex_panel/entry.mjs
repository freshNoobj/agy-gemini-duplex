// SPDX-License-Identifier: GPL-3.0-or-later
// Modified 2026-12-10 for agy-gemini-duplex: Antigravity aux-pane sidecar launcher bridging sidecar_sdk with local DuplexSidecarServer (127.0.0.1:8789).
// Modified 2026-12-14 for agy-gemini-duplex: forward the per-run control-plane token (x-sidecar-token) on every proxied POST.
// @ts-check

import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../../mcp/src/core/config.js';
import { DuplexSidecarServer, renderPanelHtml } from '../../mcp/src/sidecar/server.js';

const SIDECAR_RUNTIME_FILE = 'sidecar-runtime.json';
/** Mirrors the server-side token shape; anything else is ignored. */
const SIDECAR_TOKEN_PATTERN = /^[A-Za-z0-9-]{16,256}$/;

const config = loadConfig();
const targetPort = Number(config.sidecarPort || 8789);
let activePort = targetPort;
/** @type {DuplexSidecarServer | null} */
let localServer = new DuplexSidecarServer({ config, port: targetPort });
/** @type {string} */
let sidecarToken = '';

try {
  const addr = await localServer.start();
  activePort = addr.port;
  sidecarToken = String(localServer.sidecarToken || '');
} catch (err) {
  if (/** @type {any} */ (err)?.code === 'EADDRINUSE') {
    // Another standalone Sidecar instance already holds 127.0.0.1:8789; reuse it
    // cleanly and borrow the port + token it published in $DUPLEX_HOME (0o600).
    localServer = null;
    const published = readRuntimeState();
    activePort = published.port || targetPort;
    sidecarToken = published.token;
    if (!sidecarToken) {
      console.warn(
        'AGY Gemini Duplex Sidecar: reusing an already-running instance without a published control-plane token; POST /api/* will be rejected with 401. Restart that instance to publish $DUPLEX_HOME/sidecar-runtime.json.'
      );
    }
  } else {
    throw err;
  }
}

/**
 * Read the port + control-plane token published by the already-running sidecar.
 * Only these two fields are used here; the file is never rewritten by this process.
 * @returns {{ port: number, token: string }}
 */
function readRuntimeState() {
  try {
    const file = path.join(config.homeDir, SIDECAR_RUNTIME_FILE);
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const candidate = typeof parsed?.sidecarToken === 'string' ? parsed.sidecarToken.trim() : '';
    const port = Number(parsed?.port);
    return {
      port: Number.isInteger(port) && port > 0 && port <= 65535 ? port : 0,
      token: SIDECAR_TOKEN_PATTERN.test(candidate) ? candidate : ''
    };
  } catch {
    return { port: 0, token: '' };
  }
}

/**
 * Token for outbound proxying: the in-process server's own token, or the
 * running sibling's published token (re-read once if it was not there yet).
 * @returns {string}
 */
function controlPlaneToken() {
  if (localServer) return String(localServer.sidecarToken || sidecarToken || '');
  if (!sidecarToken) sidecarToken = readRuntimeState().token;
  return sidecarToken;
}

/**
 * Forward an API request to the loopback DuplexSidecarServer.
 * Every POST carries `x-sidecar-token`; the loopback server rejects unauthenticated
 * writes with 401 and foreign-origin writes with 403.
 * @param {'GET' | 'POST'} method
 * @param {string} pathname
 * @param {any} [body]
 */
async function proxyApi(method, pathname, body) {
  const url = `http://127.0.0.1:${activePort}${pathname}`;
  /** @type {Record<string, string>} */
  const headers = {};
  if (method === 'POST') {
    headers['content-type'] = 'application/json';
    const token = controlPlaneToken();
    if (token) headers['x-sidecar-token'] = token;
  }
  const init =
    method === 'POST'
      ? {
          method: 'POST',
          headers,
          body: JSON.stringify(body && typeof body === 'object' ? body : {})
        }
      : { method: 'GET' };
  const res = await fetch(url, init);
  try {
    return await res.json();
  } catch {
    return { ok: false, code: 'UPSTREAM_INVALID_JSON', status: res.status };
  }
}

if (process.env.ANTIGRAVITY_SIDECAR_WEB_PORT && process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN?.trim()) {
  // Loaded inside Antigravity plugin sidecar runtime (sidecar_sdk is injected by host).
  const { SidecarApp } = await import('sidecar_sdk');
  const app = new SidecarApp();

  app.page('/', () => renderPanelHtml(controlPlaneToken()));

  app.api('/healthz', () => proxyApi('GET', '/healthz'), 'GET');
  app.api('/api/status', () => proxyApi('GET', '/api/status'), 'GET');
  app.api('/api/usage', () => proxyApi('GET', '/api/usage'), 'GET');
  app.api('/api/diagnostics', () => proxyApi('GET', '/api/diagnostics'), 'GET');
  app.api('/api/check-update', () => proxyApi('GET', '/api/check-update'), 'GET');
  app.api('/api/inbound/ssh-hosts', () => proxyApi('GET', '/api/inbound/ssh-hosts'), 'GET');

  app.api('/api/config', (data) => proxyApi('POST', '/api/config', data), 'POST');
  app.api('/api/usage/reset', (data) => proxyApi('POST', '/api/usage/reset', data), 'POST');
  app.api('/api/inbound/start', (data) => proxyApi('POST', '/api/inbound/start', data), 'POST');
  app.api('/api/inbound/stop', (data) => proxyApi('POST', '/api/inbound/stop', data), 'POST');
  app.api('/api/inbound/start-all', (data) => proxyApi('POST', '/api/inbound/start-all', data), 'POST');
  app.api('/api/inbound/stop-all', (data) => proxyApi('POST', '/api/inbound/stop-all', data), 'POST');
  app.api('/api/inbound/tunnel/start', (data) => proxyApi('POST', '/api/inbound/tunnel/start', data), 'POST');
  app.api('/api/inbound/tunnel/stop', (data) => proxyApi('POST', '/api/inbound/tunnel/stop', data), 'POST');
  app.api('/api/inbound/tunnel/pairing-url', (data) => proxyApi('POST', '/api/inbound/tunnel/pairing-url', data), 'POST');
  app.api('/api/inbound/tunnel/setup-nginx', (data) => proxyApi('POST', '/api/inbound/tunnel/setup-nginx', data), 'POST');
  app.api('/api/inbound/open-ssh-config', (data) => proxyApi('POST', '/api/inbound/open-ssh-config', data), 'POST');
  app.api('/api/inbound/open-ssh-terminal', (data) => proxyApi('POST', '/api/inbound/open-ssh-terminal', data), 'POST');
  app.api('/api/flow/launch-login', (data) => proxyApi('POST', '/api/flow/launch-login', data), 'POST');
  app.api('/api/flow/reset-breaker', (data) => proxyApi('POST', '/api/flow/reset-breaker', data), 'POST');
  app.api('/api/locks/acquire-agy', (data) => proxyApi('POST', '/api/locks/acquire-agy', data), 'POST');
  app.api('/api/locks/release', (data) => proxyApi('POST', '/api/locks/release', data), 'POST');

  await app.run();
} else {
  console.log(`AGY Gemini Duplex Sidecar listening on http://127.0.0.1:${activePort}`);
}

const shutdown = () => {
  const closing = localServer ? localServer.stop() : Promise.resolve();
  void closing.finally(() => process.exit(0));
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
