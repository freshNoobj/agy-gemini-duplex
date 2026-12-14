// SPDX-License-Identifier: GPL-3.0-or-later
// @ts-check

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DuplexSidecarServer, PANEL_HTML } from '../mcp/src/sidecar/server.js';
import { getDefaultConfig, loadConfig } from '../mcp/src/core/config.js';
import { WorkspaceLockBroker } from '../mcp/src/core/lock-broker.js';
import { ApprovalEngine } from '../mcp/src/inbound/approval-engine.js';
import { InboundRemoteMcpServer } from '../mcp/src/inbound/remote-mcp.js';
import { appendUsageEntry, resetUsageLedger } from '../mcp/src/core/usage-ledger.js';

const PREVIOUS_DUPLEX_HOME = process.env.DUPLEX_HOME;
const PREVIOUS_SEND_MODE = process.env.DUPLEX_SEND_MODE;
const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'duplex-sidecar-'));
const PROJECT_DIR = path.join(TMP_HOME, 'workspace');
fs.mkdirSync(PROJECT_DIR, { recursive: true });
process.env.DUPLEX_HOME = TMP_HOME;
process.env.DUPLEX_SEND_MODE = 'review';

/** @type {DuplexSidecarServer} */
let server;
/** @type {InboundRemoteMcpServer} */
let inboundServer;
/** @type {WorkspaceLockBroker} */
let lockBroker;
/** @type {ApprovalEngine} */
let approvalEngine;
/** @type {any} */
let config;
/** @type {any} */
let flowAdapter;
/** @type {any} */
let outboundCoordinator;
/** @type {string} */
let baseUrl;
/** @type {number} */
let sidecarPort;
/** @type {string[]} */
const flowActions = [];
/** @type {Array<{ url: string, options: any }>} */
const updateCalls = [];
let updateMode = 'online';
/** @type {Array<{ type: string, params?: any }>} */
const tunnelCalls = [];
let tunnelRunning = false;
/** @type {'quick' | 'named'} */
let tunnelMode = 'quick';
/** @type {string | null} */
let tunnelOriginUrl = null;
const tunnelManager = {
  status() {
    return {
      running: tunnelRunning,
      available: true,
      mode: tunnelMode,
      originUrl: tunnelOriginUrl,
      errorCode: null,
      errorMessage: null,
      startedAt: tunnelRunning ? '2026-12-10T00:00:00.000Z' : null
    };
  },
  /** @param {{ port: number, protocol?: string, mode?: string, hostname?: string, token?: string }} params */
  async start(params) {
    tunnelCalls.push({ type: 'start', params });
    tunnelRunning = true;
    tunnelMode = params.mode === 'named' ? 'named' : 'quick';
    tunnelOriginUrl =
      params.mode === 'named'
        ? `https://${params.hostname || 'mcp.example.com'}`
        : 'https://quick-unit-test.trycloudflare.com';
    return { ok: true, originUrl: tunnelOriginUrl };
  },
  async stop() {
    tunnelCalls.push({ type: 'stop' });
    tunnelRunning = false;
    tunnelOriginUrl = null;
    return { ok: true, running: false };
  }
};

/**
 * @param {string} pathname
 */
async function getJson(pathname) {
  const response = await fetch(`${baseUrl}${pathname}`);
  const body = await response.json();
  return { response, body, raw: JSON.stringify(body) };
}

/**
 * @param {string} pathname
 * @param {Record<string, any>} [payload]
 * @param {Record<string, string>} [headers]
 */
async function postJsonWith(pathname, payload, headers) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(headers || {}) },
    body: JSON.stringify(payload || {})
  });
  const body = await response.json();
  return { response, body, raw: JSON.stringify(body) };
}

/**
 * Authenticated POST helper: exactly what the token-injected panel script sends.
 * @param {string} pathname
 * @param {Record<string, any>} [payload]
 */
async function postJson(pathname, payload) {
  return postJsonWith(pathname, payload, { 'x-sidecar-token': server.sidecarToken });
}

before(async () => {
  config = loadConfig();
  config.homeDir = TMP_HOME;
  config.sidecarPort = 0;
  config.inboundPort = 0;
  config.sendMode = 'review';
  config.cdpPort = 9333;
  config.repoSlug = 'freshNoobj/agy-gemini-duplex';
  config.allowedInboundProjects = [];

  lockBroker = new WorkspaceLockBroker({ defaultTtlMs: 30_000 });
  approvalEngine = new ApprovalEngine();
  inboundServer = new InboundRemoteMcpServer({
    config,
    lockBroker,
    approvalEngine,
    port: 0,
    runtimeFilePath: path.join(TMP_HOME, 'inbound-runtime.json')
  });
  // Deliberately seed secrets so every public route can be checked for leaks.
  inboundServer.nativeToken = 'native-secret-token-value';
  inboundServer.mcpSecret = 'mcp-secret-value';

  flowAdapter = {
    config,
    cdpClient: { isConnected: () => false },
    downloadCircuitOpen: true,
    consecutiveDownloadFailures: 4,
    MAX_DOWNLOAD_FAILURES: 4,
    jobs: new Map(),
    /**
     * @param {{ action: string }} params
     */
    async control(params) {
      flowActions.push(params.action);
      if (params.action === 'launch_login') {
        return { ok: true, launched: true, manualActionRequired: true };
      }
      flowAdapter.downloadCircuitOpen = false;
      flowAdapter.consecutiveDownloadFailures = 0;
      return {
        ok: true,
        reset: true,
        downloadCircuitOpen: false,
        consecutiveDownloadFailures: 0
      };
    }
  };

  outboundCoordinator = {
    config,
    status() {
      return {
        queue: { activeCount: 0, queuedCount: 0, maxConcurrent: 3, maxQueueSize: 20 },
        activeSessions: 1,
        sessions: [{ sessionKey: 'session-one', tabHash: '#agy-out=session-one' }],
        circuitBreaker: { open: false, code: null, reason: null, since: null, manualActionRequired: false },
        manualActionRequired: false,
        transport: {
          host: '127.0.0.1',
          port: 8791,
          path: '/bridge',
          url: 'ws://127.0.0.1:8791/bridge?token=ws-secret-token-value',
          token: 'ws-secret-token-value',
          running: false,
          clients: [],
          pendingRequests: 0,
          lastError: null
        }
      };
    }
  };

  const fetchImpl = async (url, options) => {
    updateCalls.push({ url: String(url), options });
    if (updateMode === 'offline') throw new Error('ENOTFOUND offline');
    return {
      ok: true,
      status: 200,
      json: async () => ({
        tag_name: 'v9.9.9',
        html_url: 'https://github.com/freshNoobj/agy-gemini-duplex/releases/tag/v9.9.9'
      })
    };
  };

  server = new DuplexSidecarServer({
    config,
    port: 0,
    persistConfig: false,
    lockBroker,
    approvalEngine,
    inboundServer,
    flowAdapter,
    outboundCoordinator,
    tunnelManager,
    fetchImpl
  });
  const address = await server.start();
  baseUrl = address.url;
  sidecarPort = address.port;
  assert.equal(address.host, '127.0.0.1');
  assert.equal(server.host, '127.0.0.1');
  assert.deepEqual(server.getAddress(), address);
});

after(async () => {
  await server.stop();
  assert.equal(server.running, false);
  fs.rmSync(TMP_HOME, { recursive: true, force: true });
  if (PREVIOUS_DUPLEX_HOME === undefined) delete process.env.DUPLEX_HOME;
  else process.env.DUPLEX_HOME = PREVIOUS_DUPLEX_HOME;
  if (PREVIOUS_SEND_MODE === undefined) delete process.env.DUPLEX_SEND_MODE;
  else process.env.DUPLEX_SEND_MODE = PREVIOUS_SEND_MODE;
});

test('GET /healthz reports the loopback sidecar identity', async () => {
  const { response, body } = await getJson('/healthz');
  assert.equal(response.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.service, 'agy-gemini-duplex-sidecar');
  assert.equal(body.host, '127.0.0.1');
  assert.equal(body.port, sidecarPort);
  assert.equal(typeof body.version, 'string');
  assert.ok(body.version.length > 0);
  assert.ok(Number.isFinite(body.uptimeSec) && body.uptimeSec >= 0);
});

test('GET / serves a self-contained three-channel Control Panel', async () => {
  const response = await fetch(`${baseUrl}/`);
  assert.equal(response.status, 200);
  assert.match(String(response.headers.get('content-type')), /text\/html/);
  assert.match(String(response.headers.get('content-security-policy')), /default-src 'none'/);
  const html = await response.text();
  for (const needle of [
    'Channel 1',
    'Channel 2',
    'Channel 3',
    '#agy-out=',
    '9333',
    'WorkspaceLockBroker',
    '/api/inbound/start',
    '/api/inbound/stop',
    '/api/locks/acquire-agy',
    '/api/locks/release',
    '/api/flow/launch-login',
    '/api/flow/reset-breaker',
    '/api/diagnostics',
    'freshNoobj/agy-gemini-duplex',
    'Reset 4-failure breaker',
    'Flow Launch Login Chrome'
  ]) {
    assert.ok(html.includes(needle), `control panel should mention ${needle}`);
  }
  assert.doesNotMatch(html, /<script[^>]+src=/i);
  assert.doesNotMatch(html, /<link[^>]+href=/i);
  assert.doesNotMatch(html, /https:\/\/cdn\./i);
});

test('GET /api/status exposes three-channel state without any secrets', async () => {
  const { response, body, raw } = await getJson('/api/status');
  assert.equal(response.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.service, 'agy-gemini-duplex-sidecar');
  assert.equal(body.sendMode, 'review');
  assert.equal(body.cdpPort, 9333);
  assert.equal(body.sidecarPort, sidecarPort);
  assert.equal(body.repoSlug, 'freshNoobj/agy-gemini-duplex');
  assert.equal(typeof body.outbound, 'object');
  assert.equal(typeof body.flow, 'object');
  assert.equal(typeof body.inbound, 'object');
  assert.ok(Array.isArray(body.locks));
  assert.equal(typeof body.pendingApprovals, 'number');

  assert.equal(body.inbound.running, false);
  assert.equal(body.inbound.optIn, true);
  assert.equal(body.inboundAutoStart, false);
  assert.equal(body.tunnelAutoStart, false);
  assert.equal(body.outbound.running, false);
  assert.equal(body.outbound.sessions, 1);
  assert.equal(body.outbound.queue.maxConcurrent, 3);
  assert.equal(body.flow.cdpPort, 9333);
  assert.equal(body.flow.maxDownloadFailures, 4);

  for (const secret of [
    'ws-secret-token-value',
    'native-secret-token-value',
    'mcp-secret-value'
  ]) {
    assert.equal(raw.includes(secret), false, `status must not leak ${secret}`);
  }
  assert.doesNotMatch(raw, /"(?:token|nativeToken|mcpSecret)"\s*:/);
  assert.doesNotMatch(raw, /"mcpPath"\s*:/);
});

test('GET /api/diagnostics returns a sanitized GitHub Issue URL for the canonical repo', async () => {
  const { response, body, raw } = await getJson('/api/diagnostics');
  assert.equal(response.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.repoSlug, 'freshNoobj/agy-gemini-duplex');
  assert.equal(body.envSummary.activeLocksCount, 0);
  assert.ok(body.envSummary.pluginVersion.length > 0);
  assert.ok(body.issueUrl.startsWith('https://github.com/freshNoobj/agy-gemini-duplex/issues/new?'));
  const parsed = new URL(body.issueUrl);
  assert.equal(parsed.origin, 'https://github.com');
  assert.equal(parsed.searchParams.get('template'), 'bug_report.yml');
  assert.ok(parsed.searchParams.get('title').startsWith('[Bug]:'));
  assert.equal(raw.includes('ws-secret-token-value'), false);
  assert.doesNotMatch(raw, /nativeToken|mcpSecret/);
});

test('POST /api/* rejects a missing or wrong x-sidecar-token with 401', async () => {
  const before = await getJson('/api/status');
  assert.equal(before.body.sendMode, 'review');
  assert.equal(before.body.inbound.running, false);

  for (const pathname of ['/api/config', '/api/inbound/start-all']) {
    const missing = await postJsonWith(pathname, {});
    assert.equal(missing.response.status, 401, `${pathname} must reject token-less POSTs`);
    assert.equal(missing.body.ok, false);
    assert.equal(missing.body.code, 'UNAUTHORIZED');
  }

  const wrong = await postJsonWith(
    '/api/config',
    { sendMode: 'auto' },
    { 'x-sidecar-token': 'wrong-token-value-0123456789' }
  );
  assert.equal(wrong.response.status, 401);
  assert.equal(wrong.body.code, 'UNAUTHORIZED');

  // A token of the wrong length must fail before timingSafeEqual is reached.
  const shortToken = await postJsonWith('/api/config', { sendMode: 'auto' }, { 'x-sidecar-token': 'short' });
  assert.equal(shortToken.response.status, 401);
  assert.equal(shortToken.body.code, 'UNAUTHORIZED');

  // Unauthorized attempts must not have mutated any state.
  const after = await getJson('/api/status');
  assert.equal(after.body.sendMode, 'review');
  assert.equal(after.body.inbound.running, false);
  assert.equal(after.raw.includes(server.sidecarToken), false);
  assert.equal(wrong.raw.includes(server.sidecarToken), false);
});

test('POST /api/* only accepts the exact sidecar port in the Origin header', async () => {
  const foreignPort = await postJsonWith(
    '/api/config',
    { sendMode: 'auto' },
    { 'x-sidecar-token': server.sidecarToken, origin: 'http://127.0.0.1:19999' }
  );
  assert.equal(foreignPort.response.status, 403);
  assert.equal(foreignPort.body.ok, false);
  assert.equal(foreignPort.body.code, 'ORIGIN_FORBIDDEN');
  assert.equal(foreignPort.response.headers.get('access-control-allow-origin'), null);

  // A foreign *website* origin is still rejected.
  const foreignHost = await postJsonWith(
    '/api/config',
    { sendMode: 'auto' },
    { 'x-sidecar-token': server.sidecarToken, origin: 'https://evil.example.com' }
  );
  assert.equal(foreignHost.response.status, 403);
  assert.equal(foreignHost.body.code, 'ORIGIN_FORBIDDEN');

  // Origin beats token: a same-port origin without the token is still 401.
  const sameOriginNoToken = await postJsonWith(
    '/api/config',
    { sendMode: 'auto' },
    { origin: `http://127.0.0.1:${sidecarPort}` }
  );
  assert.equal(sameOriginNoToken.response.status, 401);
  assert.equal(sameOriginNoToken.body.code, 'UNAUTHORIZED');

  for (const origin of [
    `http://127.0.0.1:${sidecarPort}`,
    `http://localhost:${sidecarPort}`,
    `http://[::1]:${sidecarPort}`
  ]) {
    const allowed = await postJsonWith(
      '/api/config',
      { sendMode: 'auto' },
      { 'x-sidecar-token': server.sidecarToken, origin }
    );
    assert.equal(allowed.response.status, 200, `${origin} must be accepted`);
    assert.equal(allowed.body.ok, true);
    assert.equal(allowed.body.sendMode, 'auto');
  }

  const restored = await postJson('/api/config', { sendMode: 'review' });
  assert.equal(restored.response.status, 200);
  assert.equal(restored.body.sendMode, 'review');
});

test('GET / injects the run token while status and diagnostics never expose it', async () => {
  const html = await (await fetch(`${baseUrl}/`)).text();
  assert.ok(html.includes(server.sidecarToken), 'served panel must carry this run token');
  assert.match(html, /x-sidecar-token/);
  assert.match(html, /window\.__DUPLEX_SIDECAR_TOKEN__/);
  assert.match(html, /withSidecarToken/);

  // The static export stays credential-free so tests and hosts can parse it.
  assert.equal(PANEL_HTML.includes(server.sidecarToken), false);
  assert.ok(PANEL_HTML.includes('__DUPLEX_SIDECAR_TOKEN__'));
  const renderedScript = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(renderedScript && renderedScript[1]);
  assert.doesNotThrow(() => new Function(renderedScript[1]), 'rendered panel script must still parse');

  const status = await getJson('/api/status');
  assert.equal(status.raw.includes(server.sidecarToken), false);
  assert.doesNotMatch(status.raw, /"sidecarToken"\s*:/);
  const diagnostics = await getJson('/api/diagnostics');
  assert.equal(diagnostics.raw.includes(server.sidecarToken), false);
  assert.doesNotMatch(diagnostics.raw, /sidecarToken/);

  // The token-protected pairing route still works for authenticated callers.
  const started = await postJson('/api/inbound/start');
  assert.equal(started.response.status, 200);
  const tunnel = await postJson('/api/inbound/tunnel/start');
  assert.equal(tunnel.response.status, 200);
  const pairing = await postJson('/api/inbound/tunnel/pairing-url');
  assert.equal(pairing.response.status, 200);
  assert.equal(pairing.body.ok, true);
  assert.equal(pairing.body.mcpUrl, tunnel.body.mcpUrl);
  assert.equal(pairing.raw.includes(server.sidecarToken), false);
  const stopped = await postJson('/api/inbound/stop');
  assert.equal(stopped.response.status, 200);
});

test('DuplexSidecarServer builds no zombie Outbound hub and reports hub state without secrets', async () => {
  const hubHome = fs.mkdtempSync(path.join(os.tmpdir(), 'duplex-hub-'));
  try {
    const hubConfig = loadConfig({ ...process.env, DUPLEX_HOME: hubHome });
    hubConfig.homeDir = hubHome;
    hubConfig.sidecarPort = 0;
    hubConfig.inboundPort = 0;

    const hubServer = new DuplexSidecarServer({
      config: hubConfig,
      port: 0,
      persistConfig: false,
      sidecarToken: 'injected-unit-test-token'
    });
    assert.equal(hubServer.sidecarToken, 'injected-unit-test-token');

    const transport = hubServer.outboundCoordinator.status().transport;
    assert.equal(transport.running, false);
    assert.equal(transport.managedExternally, true);
    assert.equal(transport.authConfigured, false);
    assert.equal(transport.port, 8791);
    assert.equal(transport.path, '/bridge');
    assert.equal('token' in transport, false, 'the transport must never carry the bridge token');
    assert.equal('url' in transport, false, 'no ?token= bridge URL may be exposed');
    assert.doesNotMatch(JSON.stringify(transport), /[a-f0-9]{64}/i);

    const snapshot = hubServer.getStatus().outbound;
    assert.equal(snapshot.running, false);
    assert.equal(snapshot.managedExternally, true);
    assert.equal(snapshot.authConfigured, false);
    assert.equal(snapshot.authFile, 'outbound-hub-token.json');
    assert.doesNotMatch(JSON.stringify(snapshot), /[a-f0-9]{64}/i);

    // Once $DUPLEX_HOME holds a minted bridge token file, only the boolean flips.
    fs.writeFileSync(
      path.join(hubHome, 'outbound-hub-token.json'),
      `${JSON.stringify({ version: 1, token: 'f'.repeat(64) })}\n`,
      { mode: 0o600 }
    );
    const pairedServer = new DuplexSidecarServer({
      config: { ...hubConfig, homeDir: hubHome },
      port: 0,
      persistConfig: false
    });
    const paired = pairedServer.getStatus().outbound;
    assert.equal(paired.authConfigured, true);
    assert.equal(JSON.stringify(paired).includes('f'.repeat(64)), false);
    // A random 32-byte hex token is minted per run unless injected.
    assert.match(pairedServer.sidecarToken, /^[a-f0-9]{64}$/);
    assert.notEqual(pairedServer.sidecarToken, hubServer.sidecarToken);
  } finally {
    fs.rmSync(hubHome, { recursive: true, force: true });
  }
});

test('sidecars/duplex_panel/entry.mjs forwards x-sidecar-token on proxied POSTs', () => {
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
  const entrySource = fs.readFileSync(path.join(repoRoot, 'sidecars', 'duplex_panel', 'entry.mjs'), 'utf8');

  assert.match(entrySource, /x-sidecar-token/);
  assert.match(entrySource, /sidecar-runtime\.json/);
  assert.match(entrySource, /renderPanelHtml\(/);

  const proxyStart = entrySource.indexOf('async function proxyApi');
  assert.ok(proxyStart > 0, 'entry.mjs must define proxyApi');
  const proxyBlock = entrySource.slice(proxyStart, entrySource.indexOf('if (process.env.ANTIGRAVITY_SIDECAR_WEB_PORT'));
  assert.match(proxyBlock, /headers\['x-sidecar-token'\] = token/, 'proxyApi must attach the token header');
  assert.match(proxyBlock, /method === 'POST'/);
});

test('POST /api/inbound/start and /stop enforce explicit opt-in without leaking tokens', async () => {
  const initial = await getJson('/api/status');
  assert.equal(initial.body.inbound.running, false);

  const started = await postJson('/api/inbound/start');
  assert.equal(started.response.status, 200);
  assert.equal(started.body.ok, true);
  assert.equal(started.body.running, true);
  assert.ok(started.body.port > 0);
  assert.equal(started.raw.includes(inboundServer.nativeToken), false);
  assert.equal(started.raw.includes(inboundServer.mcpSecret), false);
  assert.doesNotMatch(started.raw, /nativeToken|mcpSecret|mcpPath/);
  assert.equal(inboundServer.running, true);

  const restarted = await postJson('/api/inbound/start');
  assert.equal(restarted.response.status, 200);
  assert.equal(restarted.body.running, true);
  assert.equal(restarted.body.port, started.body.port);

  const runningStatus = await getJson('/api/status');
  assert.equal(runningStatus.body.inbound.running, true);
  assert.equal(runningStatus.body.inbound.port, started.body.port);
  assert.equal(runningStatus.raw.includes(inboundServer.nativeToken), false);
  assert.equal(runningStatus.raw.includes(inboundServer.mcpSecret), false);

  const stopped = await postJson('/api/inbound/stop');
  assert.equal(stopped.response.status, 200);
  assert.deepEqual(stopped.body, { ok: true, running: false, port: 0 });
  assert.equal(inboundServer.running, false);

  const stoppedAgain = await postJson('/api/inbound/stop');
  assert.equal(stoppedAgain.response.status, 200);
  assert.equal(stoppedAgain.body.running, false);

  const finalStatus = await getJson('/api/status');
  assert.equal(finalStatus.body.inbound.running, false);
  assert.equal(finalStatus.body.inbound.port, 0);
});

test('AGY lock conflicts with Inbound writes, and release clears the lease', async () => {
  const configured = await postJson('/api/config', {
    sendMode: 'auto',
    allowedInboundProjects: [PROJECT_DIR]
  });
  assert.equal(configured.response.status, 200);
  assert.equal(configured.body.ok, true);
  assert.equal(configured.body.sendMode, 'auto');
  assert.deepEqual(configured.body.allowedInboundProjects, [PROJECT_DIR]);
  assert.deepEqual(inboundServer.config.allowedInboundProjects, [PROJECT_DIR]);
  assert.equal(flowAdapter.config.sendMode, 'auto');

  const badMode = await postJson('/api/config', { sendMode: 'sometimes' });
  assert.equal(badMode.response.status, 400);
  assert.equal(badMode.body.code, 'INVALID_SEND_MODE');
  const badProjects = await postJson('/api/config', { allowedInboundProjects: 'not-an-array' });
  assert.equal(badProjects.response.status, 400);
  assert.equal(badProjects.body.code, 'INVALID_ALLOWED_PROJECTS');
  const noChanges = await postJson('/api/config', {});
  assert.equal(noChanges.response.status, 400);
  assert.equal(noChanges.body.code, 'NO_CONFIG_CHANGES');
  assert.equal(fs.existsSync(path.join(TMP_HOME, 'config.json')), false);

  const acquired = await postJson('/api/locks/acquire-agy', {
    projectPath: PROJECT_DIR,
    ttlMs: 30_000
  });
  assert.equal(acquired.response.status, 200);
  assert.equal(acquired.body.ok, true);
  assert.equal(acquired.body.lease.owner, 'agy');
  const leaseId = acquired.body.lease.leaseId;
  assert.equal(typeof leaseId, 'string');
  assert.equal(acquired.raw.includes('native-secret-token-value'), false);

  const statusWithLock = await getJson('/api/status');
  assert.equal(statusWithLock.body.locks.length, 1);
  assert.equal(statusWithLock.body.locks[0].owner, 'agy');

  // The exact acquisition path used by Inbound write_file must see the conflict.
  const directConflict = inboundServer.lockBroker.acquire({
    projectPath: path.join(PROJECT_DIR, 'nested'),
    owner: 'inbound',
    channel: 'test-inbound',
    ttlMs: 30_000
  });
  assert.equal(directConflict.ok, false);
  assert.equal(directConflict.conflict.owner, 'agy');

  const startInbound = await postJson('/api/inbound/start');
  assert.equal(startInbound.response.status, 200);
  assert.ok(startInbound.body.port > 0);
  const mcpSecret = inboundServer.mcpSecret;
  assert.ok(mcpSecret.length > 0);

  const mcpResponse = await fetch(
    `http://127.0.0.1:${startInbound.body.port}/mcp/${mcpSecret}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'write_file',
          arguments: {
            project_path: PROJECT_DIR,
            file_path: 'blocked-by-agy.txt',
            content: 'must not be written'
          }
        }
      })
    }
  );
  assert.equal(mcpResponse.status, 200);
  const mcpBody = await mcpResponse.json();
  const toolResult = mcpBody.result.structuredContent;
  assert.equal(toolResult.ok, false);
  assert.equal(toolResult.code, 'WORKSPACE_LOCKED_BY_AGY');
  assert.equal(fs.existsSync(path.join(PROJECT_DIR, 'blocked-by-agy.txt')), false);

  const released = await postJson('/api/locks/release', { leaseId });
  assert.equal(released.response.status, 200);
  assert.equal(released.body.ok, true);
  assert.equal(released.body.released, true);

  const afterRelease = await getJson('/api/status');
  assert.deepEqual(afterRelease.body.locks, []);

  const inboundNow = inboundServer.lockBroker.acquire({
    projectPath: PROJECT_DIR,
    owner: 'inbound',
    channel: 'test-inbound',
    ttlMs: 30_000
  });
  assert.equal(inboundNow.ok, true);
  inboundServer.lockBroker.release(inboundNow.lease.leaseId);

  const missingRelease = await postJson('/api/locks/release', { leaseId: 'does-not-exist' });
  assert.equal(missingRelease.response.status, 404);
  assert.equal(missingRelease.body.code, 'LEASE_NOT_FOUND');

  const stopInbound = await postJson('/api/inbound/stop');
  assert.equal(stopInbound.response.status, 200);
  assert.equal(stopInbound.body.running, false);
});

test('POST /api/config saves lang and GET /api/status returns it', async () => {
  const defaultStatus = await getJson('/api/status');
  assert.equal(defaultStatus.body.lang, 'zh');

  const saved = await postJson('/api/config', { lang: 'en' });
  assert.equal(saved.response.status, 200);
  assert.equal(saved.body.ok, true);
  assert.equal(saved.body.lang, 'en');

  const afterSave = await getJson('/api/status');
  assert.equal(afterSave.body.lang, 'en');

  const bad = await postJson('/api/config', { lang: 'fr' });
  assert.equal(bad.response.status, 400);
  assert.equal(bad.body.code, 'INVALID_LANG');

  const back = await postJson('/api/config', { lang: 'zh' });
  assert.equal(back.response.status, 200);
  assert.equal((await getJson('/api/status')).body.lang, 'zh');
});

test('Quick Tunnel routes require Inbound, expose pairing URL, and stop with Inbound', async () => {
  tunnelCalls.length = 0;

  const earlyStart = await postJson('/api/inbound/tunnel/start');
  assert.equal(earlyStart.response.status, 409);
  assert.equal(earlyStart.body.code, 'INBOUND_NOT_RUNNING');

  const earlyPairing = await postJson('/api/inbound/tunnel/pairing-url');
  assert.equal(earlyPairing.response.status, 409);
  assert.equal(earlyPairing.body.code, 'INBOUND_NOT_RUNNING');

  const started = await postJson('/api/inbound/start');
  assert.equal(started.response.status, 200);

  const earlyPairingRunning = await postJson('/api/inbound/tunnel/pairing-url');
  assert.equal(earlyPairingRunning.response.status, 409);
  assert.equal(earlyPairingRunning.body.code, 'TUNNEL_NOT_RUNNING');

  const tunnelStart = await postJson('/api/inbound/tunnel/start');
  assert.equal(tunnelStart.response.status, 200);
  assert.equal(tunnelStart.body.ok, true);
  assert.equal(tunnelStart.body.originUrl, 'https://quick-unit-test.trycloudflare.com');
  const expectedPath = `/mcp/${inboundServer.mcpSecret}`;
  assert.equal(tunnelStart.body.mcpUrl, `https://quick-unit-test.trycloudflare.com${expectedPath}`);
  assert.deepEqual(tunnelCalls[0], { type: 'start', params: { port: started.body.port, protocol: 'http2' } });

  const pairing = await postJson('/api/inbound/tunnel/pairing-url');
  assert.equal(pairing.response.status, 200);
  assert.equal(pairing.body.ok, true);
  assert.equal(pairing.body.mcpUrl, tunnelStart.body.mcpUrl);
  assert.equal(pairing.body.originUrl, 'https://quick-unit-test.trycloudflare.com');

  const statusWithTunnel = await getJson('/api/status');
  assert.equal(statusWithTunnel.body.inboundTunnel.running, true);
  assert.equal(statusWithTunnel.body.inboundTunnel.originUrl, 'https://quick-unit-test.trycloudflare.com');
  assert.equal(statusWithTunnel.raw.includes(expectedPath), false, 'status must never leak mcpPath');
  assert.equal(statusWithTunnel.raw.includes(inboundServer.mcpSecret), false);
  assert.doesNotMatch(statusWithTunnel.raw, /"mcpPath"\s*:/);
  assert.doesNotMatch(statusWithTunnel.raw, /nativeToken|mcpSecret/);

  const inboundStop = await postJson('/api/inbound/stop');
  assert.equal(inboundStop.response.status, 200);
  assert.equal(inboundStop.body.running, false);
  assert.deepEqual(tunnelCalls[1], { type: 'stop' });
  assert.equal(tunnelRunning, false);

  const statusAfterStop = await getJson('/api/status');
  assert.equal(statusAfterStop.body.inboundTunnel.running, false);
  assert.equal(statusAfterStop.body.inboundTunnel.originUrl, null);

  const manualStop = await postJson('/api/inbound/tunnel/stop');
  assert.equal(manualStop.response.status, 200);
  assert.equal(manualStop.body.ok, true);
  assert.equal(manualStop.body.running, false);
});

test('Flow controls delegate to flowAdapter.control', async () => {
  const beforeCount = flowActions.length;
  const reset = await postJson('/api/flow/reset-breaker', {});
  assert.equal(reset.response.status, 200);
  assert.equal(reset.body.ok, true);
  assert.equal(reset.body.action, 'reset_breaker');
  assert.equal(flowAdapter.downloadCircuitOpen, false);

  const launch = await postJson('/api/flow/launch-login', {});
  assert.equal(launch.response.status, 200);
  assert.equal(launch.body.ok, true);
  assert.equal(launch.body.action, 'launch_login');
  assert.equal(launch.body.manualActionRequired, true);
  assert.deepEqual(flowActions.slice(beforeCount), ['reset_breaker', 'launch_login']);
});

test('GET /api/check-update handles GitHub responses and offline failures gracefully', async () => {
  updateMode = 'online';
  const online = await getJson('/api/check-update');
  assert.equal(online.response.status, 200);
  assert.equal(online.body.ok, true);
  assert.equal(online.body.currentVersion, server.version);
  assert.equal(online.body.latestVersion, '9.9.9');
  assert.equal(online.body.updateAvailable, true);
  assert.equal(
    online.body.releaseUrl,
    'https://github.com/freshNoobj/agy-gemini-duplex/releases/tag/v9.9.9'
  );
  assert.equal(updateCalls.length, 1);
  assert.equal(
    updateCalls[0].url,
    'https://api.github.com/repos/freshNoobj/agy-gemini-duplex/releases/latest'
  );
  assert.match(String(updateCalls[0].options?.headers?.['user-agent']), /agy-gemini-duplex/);
  assert.ok(updateCalls[0].options?.signal, 'update check must pass an abort signal');

  updateMode = 'offline';
  const offline = await getJson('/api/check-update');
  assert.equal(offline.response.status, 200);
  assert.equal(offline.body.ok, false);
  assert.equal(offline.body.code, 'UPDATE_CHECK_OFFLINE');
  assert.equal(offline.body.updateAvailable, false);
  assert.equal(offline.body.latestVersion, null);
  assert.equal(offline.body.currentVersion, server.version);
  assert.equal(updateCalls.length, 2);
});

test('POST /api/config saves Flow/Music download dirs, rejects relative paths, and clears to auto-follow', async () => {
  const html = await (await fetch(`${baseUrl}/`)).text();
  assert.match(html, /flowOutputDir/);
  assert.match(html, /flowMusicOutputDir/);
  assert.match(html, /resetMediaDirs/i);

  const customFlow = path.join(TMP_HOME, 'custom-flow');
  const customMusic = path.join(TMP_HOME, 'custom-music');
  const saved = await postJson('/api/config', {
    flowOutputDir: customFlow,
    flowMusicOutputDir: customMusic,
    mediaSubdir: 'my-duplex-assets'
  });
  assert.equal(saved.response.status, 200);
  assert.equal(saved.body.ok, true);
  assert.equal(saved.body.flowOutputDir, path.resolve(customFlow));
  assert.equal(saved.body.flowMusicOutputDir, path.resolve(customMusic));
  assert.equal(saved.body.mediaSubdir, 'my-duplex-assets');

  const statusAfterSave = await getJson('/api/status');
  assert.equal(statusAfterSave.body.flowOutputDir, path.resolve(customFlow));
  assert.equal(statusAfterSave.body.flowMusicOutputDir, path.resolve(customMusic));
  assert.doesNotMatch(statusAfterSave.raw, /native-secret-token-value|mcp-secret-value/);

  const badRel = await postJson('/api/config', { flowOutputDir: 'relative/not-allowed' });
  assert.equal(badRel.response.status, 400);
  assert.equal(badRel.body.ok, false);

  const cleared = await postJson('/api/config', {
    flowOutputDir: '',
    flowMusicOutputDir: '',
    mediaSubdir: 'agy-duplex-media'
  });
  assert.equal(cleared.response.status, 200);
  assert.equal(cleared.body.flowOutputDir, '');
  assert.equal(cleared.body.flowMusicOutputDir, '');
  assert.equal(cleared.body.mediaSubdir, 'agy-duplex-media');
});

test('POST /api/config persists Plan B tunnel settings without ever exposing the token', async () => {
  const token = 'eyJhIjoiZXhhbXBsZSIsInQiOiJ1bml0LXRlc3QifQ==';
  const saved = await postJson('/api/config', {
    tunnelMode: 'named',
    tunnelProtocol: 'quic',
    namedTunnelHostname: 'https://MCP.Example.com/',
    namedTunnelToken: token
  });
  assert.equal(saved.response.status, 200);
  assert.equal(saved.body.ok, true);
  assert.equal(saved.body.tunnelMode, 'named');
  assert.equal(saved.body.tunnelProtocol, 'quic');
  assert.equal(saved.body.namedTunnelHostname, 'mcp.example.com');
  assert.equal(saved.body.namedTunnelAuthConfigured, true);
  assert.equal(saved.raw.includes(token), false, 'config response must never echo the token');

  const status = await getJson('/api/status');
  assert.equal(status.body.tunnelMode, 'named');
  assert.equal(status.body.tunnelProtocol, 'quic');
  assert.equal(status.body.namedTunnelHostname, 'mcp.example.com');
  assert.equal(status.body.namedTunnelAuthConfigured, true);
  assert.equal(status.raw.includes(token), false, 'GET /api/status must never leak the named tunnel token');
  assert.doesNotMatch(status.raw, /"namedTunnelToken"\s*:/);
  assert.doesNotMatch(status.raw, /eyJhIjoi/);
  assert.equal(config.namedTunnelToken, token, 'token must still be held server-side');

  const invalidProto = await postJson('/api/config', { tunnelProtocol: 'udp' });
  assert.equal(invalidProto.response.status, 400);
  assert.equal(invalidProto.body.code, 'INVALID_TUNNEL_PROTOCOL');

  const invalidMode = await postJson('/api/config', { tunnelMode: 'mesh' });
  assert.equal(invalidMode.response.status, 400);
  assert.equal(invalidMode.body.code, 'INVALID_TUNNEL_MODE');

  const invalidToken = await postJson('/api/config', { namedTunnelToken: 'abc\ndef' });
  assert.equal(invalidToken.response.status, 400);
  assert.equal(invalidToken.body.code, 'INVALID_TUNNEL_TOKEN');
});

test('Tunnel start supports named and quick modes and returns a pairing URL for each', async () => {
  tunnelCalls.length = 0;
  const started = await postJson('/api/inbound/start');
  assert.equal(started.response.status, 200);

  const named = await postJson('/api/inbound/tunnel/start', { mode: 'named', protocol: 'auto' });
  assert.equal(named.response.status, 200);
  assert.equal(named.body.ok, true);
  assert.equal(named.body.mode, 'named');
  assert.equal(named.body.originUrl, 'https://mcp.example.com');
  assert.equal(named.body.mcpUrl, `https://mcp.example.com/mcp/${inboundServer.mcpSecret}`);
  const namedParams = tunnelCalls[0].params;
  assert.equal(namedParams.mode, 'named');
  assert.equal(namedParams.protocol, 'auto');
  assert.equal(namedParams.hostname, 'mcp.example.com');
  assert.equal(namedParams.token, config.namedTunnelToken);
  assert.equal(JSON.stringify(named.body).includes(config.namedTunnelToken), false, 'start response must not echo the token');

  const namedPairing = await postJson('/api/inbound/tunnel/pairing-url');
  assert.equal(namedPairing.response.status, 200);
  assert.equal(namedPairing.body.ok, true);
  assert.equal(namedPairing.body.mode, 'named');
  assert.equal(namedPairing.body.mcpUrl, named.body.mcpUrl);

  const stopped = await postJson('/api/inbound/tunnel/stop');
  assert.equal(stopped.response.status, 200);
  assert.equal(stopped.body.running, false);

  const quick = await postJson('/api/inbound/tunnel/start', { mode: 'quick', protocol: 'http2' });
  assert.equal(quick.response.status, 200);
  assert.equal(quick.body.mode, 'quick');
  assert.equal(quick.body.originUrl, 'https://quick-unit-test.trycloudflare.com');
  const quickParams = tunnelCalls[tunnelCalls.length - 1].params;
  assert.equal(quickParams.mode, undefined, 'quick mode must not pass a named-mode marker');
  assert.equal(quickParams.hostname, undefined);
  assert.equal(quickParams.token, undefined);

  const quickPairing = await postJson('/api/inbound/tunnel/pairing-url');
  assert.equal(quickPairing.response.status, 200);
  assert.equal(quickPairing.body.mode, 'quick');
  assert.equal(quickPairing.body.mcpUrl, quick.body.mcpUrl);

  const statusWhileRunning = await getJson('/api/status');
  assert.equal(statusWhileRunning.body.inboundTunnel.mode, 'quick');
  assert.equal(statusWhileRunning.raw.includes(config.namedTunnelToken), false);
  assert.equal(statusWhileRunning.raw.includes(inboundServer.mcpSecret), false);

  const inboundStop = await postJson('/api/inbound/stop');
  assert.equal(inboundStop.response.status, 200);
  assert.equal(tunnelRunning, false);
});

test('PANEL_HTML places the Plan B protocol selector above the tunnel toggle', () => {
  const protocolIndex = PANEL_HTML.indexOf('id="tunnelProtocol"');
  const toggleIndex = PANEL_HTML.indexOf('id="tunnelToggle"');
  assert.ok(protocolIndex > 0, 'panel must expose the tunnel protocol selector');
  assert.ok(toggleIndex > 0, 'panel must expose the tunnel toggle button');
  assert.ok(protocolIndex < toggleIndex, 'protocol selector must render before the tunnel toggle');

  for (const needle of [
    'id="modeNamedBtn"',
    'id="namedTunnelBox"',
    'id="namedTunnelHostname"',
    'id="namedTunnelToken"',
    'type="password"',
    'id="saveNamedTunnel"',
    'id="namedAuthStatus"',
    'data-i18n="saveNamedBtn"',
    'id="inboundAutoStart"',
    'id="tunnelAutoStart"',
    'id="inboundBundleToggle"',
    'id="allowedProjectsList"',
    'id="allowedProjectInput"',
    'id="addAllowedProject"'
  ]) {
    assert.ok(PANEL_HTML.includes(needle), `Plan B panel should include ${needle}`);
  }
  assert.match(PANEL_HTML, /\/api\/inbound\/tunnel\/start/);
  assert.match(PANEL_HTML, /\/api\/inbound\/tunnel\/pairing-url/);
  assert.match(PANEL_HTML, /\/api\/inbound\/tunnel\/setup-nginx/);
  assert.match(PANEL_HTML, /\/api\/inbound\/start-all/);
  assert.match(PANEL_HTML, /\/api\/inbound\/stop-all/);
  assert.match(PANEL_HTML, /tunnelMode:\s*'named'/);
  for (const needle of [
    'id="modeSshBtn"',
    'id="sshTunnelBox"',
    'id="customOriginUrl"',
    'id="sshHost"',
    'id="sshRemotePort"',
    'id="saveSshTunnel"',
    'id="setupRemoteNginx"'
  ]) {
    assert.ok(PANEL_HTML.includes(needle), `SSH reverse panel should include ${needle}`);
  }
});

test('SSH mode config persists and pairing-url works with customOriginUrl even when external tunnel is used', async () => {
  const saved = await postJson('/api/config', {
    tunnelMode: 'ssh',
    sshHost: 'my-vps',
    sshRemotePort: 18080,
    customOriginUrl: 'https://local.example.com/'
  });
  assert.equal(saved.response.status, 200);
  assert.equal(saved.body.tunnelMode, 'ssh');
  assert.equal(saved.body.sshHost, 'my-vps');
  assert.equal(saved.body.sshRemotePort, 18080);
  assert.equal(saved.body.customOriginUrl, 'https://local.example.com');
  assert.equal(config.customOriginUrl, 'https://local.example.com');

  const started = await postJson('/api/inbound/start');
  assert.equal(started.response.status, 200);

  // Even without starting the managed tunnel, SSH/external reverse proxy mode can emit the pairing URL.
  const pairing = await postJson('/api/inbound/tunnel/pairing-url');
  assert.equal(pairing.response.status, 200);
  assert.equal(pairing.body.ok, true);
  assert.equal(pairing.body.originUrl, 'https://local.example.com');
  assert.equal(pairing.body.mcpUrl, `https://local.example.com/mcp/${inboundServer.mcpSecret}`);

  const status = await getJson('/api/status');
  assert.equal(status.body.tunnelMode, 'ssh');
  assert.equal(status.body.customOriginUrl, 'https://local.example.com');
  assert.equal(status.raw.includes(inboundServer.mcpSecret), false);

  const stopped = await postJson('/api/inbound/stop');
  assert.equal(stopped.response.status, 200);
});

test('PANEL_HTML organizes Outbound, Inbound, and Ops into three switchable tabs with valid inline JS', () => {
  for (const needle of [
    'id="tabbar"',
    'id="tabOutbound"',
    'id="tabInbound"',
    'id="tabOps"',
    'id="panelOutbound"',
    'id="panelInbound"',
    'id="panelOps"',
    'aria-controls="panelOutbound"',
    'aria-controls="panelInbound"',
    'aria-controls="panelOps"'
  ]) {
    assert.ok(PANEL_HTML.includes(needle), `3-tab control panel should include ${needle}`);
  }
  const scriptMatch = PANEL_HTML.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch && scriptMatch[1], 'PANEL_HTML must contain an inline <script>');
  assert.doesNotThrow(() => new Function(scriptMatch[1]), 'inline panel script must parse cleanly');
});

test('POST /api/config validates inboundAutoStart and tunnelAutoStart and /start-all /stop-all toggle both', async () => {
  const defaults = getDefaultConfig({});
  assert.equal(defaults.inboundAutoStart, false);
  assert.equal(defaults.tunnelAutoStart, false);

  const badIn = await postJson('/api/config', { inboundAutoStart: 'yes' });
  assert.equal(badIn.response.status, 400);
  assert.equal(badIn.body.code, 'INVALID_INBOUND_AUTO_START');

  const badTun = await postJson('/api/config', { tunnelAutoStart: 1 });
  assert.equal(badTun.response.status, 400);
  assert.equal(badTun.body.code, 'INVALID_TUNNEL_AUTO_START');

  const saved = await postJson('/api/config', { inboundAutoStart: true, tunnelAutoStart: true });
  assert.equal(saved.response.status, 200);
  assert.equal(saved.body.inboundAutoStart, true);
  assert.equal(saved.body.tunnelAutoStart, true);

  const statusAfter = await getJson('/api/status');
  assert.equal(statusAfter.body.inboundAutoStart, true);
  assert.equal(statusAfter.body.tunnelAutoStart, true);

  tunnelCalls.length = 0;
  const startAll = await postJson('/api/inbound/start-all', { mode: 'quick', protocol: 'http2' });
  assert.equal(startAll.response.status, 200);
  assert.equal(startAll.body.ok, true);
  assert.equal(startAll.body.inboundRunning, true);
  assert.equal(startAll.body.tunnelRunning, true);
  assert.equal(startAll.body.mode, 'quick');
  assert.equal(startAll.body.mcpUrl, `https://quick-unit-test.trycloudflare.com/mcp/${inboundServer.mcpSecret}`);

  const stopAll = await postJson('/api/inbound/stop-all', {});
  assert.equal(stopAll.response.status, 200);
  assert.equal(stopAll.body.ok, true);
  assert.equal(stopAll.body.inboundRunning, false);
  assert.equal(stopAll.body.tunnelRunning, false);
  assert.equal(tunnelRunning, false);
  assert.equal(inboundServer.running, false);

  // Restore opt-in defaults
  await postJson('/api/config', { inboundAutoStart: false, tunnelAutoStart: false });
});

test('DuplexSidecarServer auto-starts Inbound and Tunnel only when inboundAutoStart/tunnelAutoStart are enabled', async () => {
  const autoHome = fs.mkdtempSync(path.join(os.tmpdir(), 'duplex-autostart-'));
  let autoServer;
  let localTunnelRunning = false;
  try {
    const autoConfig = loadConfig({ ...process.env, DUPLEX_HOME: autoHome });
    autoConfig.homeDir = autoHome;
    autoConfig.sidecarPort = 0;
    autoConfig.inboundPort = 0;
    autoConfig.inboundAutoStart = true;
    autoConfig.tunnelAutoStart = true;
    autoConfig.tunnelMode = 'quick';

    const autoLock = new WorkspaceLockBroker({ defaultTtlMs: 30_000 });
    const autoApproval = new ApprovalEngine();
    const autoInbound = new InboundRemoteMcpServer({
      config: autoConfig,
      lockBroker: autoLock,
      approvalEngine: autoApproval,
      port: 0,
      runtimeFilePath: path.join(autoHome, 'inbound-runtime.json')
    });
    const autoTunnel = {
      status() {
        return {
          running: localTunnelRunning,
          available: true,
          mode: 'quick',
          originUrl: localTunnelRunning ? 'https://auto-start.trycloudflare.com' : null,
          errorCode: null,
          errorMessage: null,
          startedAt: localTunnelRunning ? '2026-12-10T00:00:00.000Z' : null
        };
      },
      async start() {
        localTunnelRunning = true;
        return { ok: true, originUrl: 'https://auto-start.trycloudflare.com' };
      },
      async stop() {
        localTunnelRunning = false;
        return { ok: true, running: false };
      }
    };

    autoServer = new DuplexSidecarServer({
      config: autoConfig,
      port: 0,
      persistConfig: false,
      lockBroker: autoLock,
      approvalEngine: autoApproval,
      inboundServer: autoInbound,
      flowAdapter,
      outboundCoordinator,
      tunnelManager: autoTunnel
    });

    await autoServer.start();
    const st = autoServer.getStatus();
    assert.equal(st.inbound.running, true);
    assert.ok(st.inbound.port > 0);
    assert.equal(st.inboundTunnel.running, true);
    assert.equal(st.inboundTunnel.originUrl, 'https://auto-start.trycloudflare.com');
  } finally {
    if (autoServer) await autoServer.stop();
    fs.rmSync(autoHome, { recursive: true, force: true });
  }
});

test('refuses to start a second Inbound instance when another live process owns inbound-runtime.json', async () => {
  const ownerHome = fs.mkdtempSync(path.join(os.tmpdir(), 'duplex-inbound-owner-'));
  const runtimeFile = path.join(ownerHome, 'inbound-runtime.json');
  let ownerServer;
  const foreignPid = process.ppid;
  assert.ok(
    Number.isInteger(foreignPid) && foreignPid > 0 && foreignPid !== process.pid,
    'the test parent process must be a distinct, live pid'
  );
  try {
    const ownerConfig = loadConfig({ ...process.env, DUPLEX_HOME: ownerHome });
    ownerConfig.homeDir = ownerHome;
    ownerConfig.sidecarPort = 0;
    ownerConfig.inboundPort = 0;
    ownerConfig.inboundAutoStart = false;
    ownerConfig.tunnelAutoStart = false;

    // Another live process already published its Inbound runtime for this DUPLEX_HOME.
    fs.writeFileSync(
      runtimeFile,
      `${JSON.stringify(
        {
          host: '127.0.0.1',
          port: 8792,
          nativeToken: 'foreign-native-token',
          mcpPath: '/mcp/foreign-secret',
          pid: foreignPid,
          startedAt: '2026-12-10T00:00:00.000Z'
        },
        null,
        2
      )}\n`,
      'utf8'
    );

    // No injected inboundServer: this is the production path that owns lifecycle.
    ownerServer = new DuplexSidecarServer({
      config: ownerConfig,
      port: 0,
      persistConfig: false,
      flowAdapter,
      outboundCoordinator,
      tunnelManager
    });
    const address = await ownerServer.start();

    const blocked = await fetch(`${address.url}/api/inbound/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sidecar-token': ownerServer.sidecarToken },
      body: '{}'
    });
    assert.equal(blocked.status, 409);
    const blockedBody = await blocked.json();
    assert.equal(blockedBody.ok, false);
    assert.equal(blockedBody.code, 'INBOUND_OWNED_BY_OTHER_PROCESS');
    assert.equal(blockedBody.running, false);
    assert.equal(blockedBody.pid, foreignPid);
    assert.equal(blockedBody.port, 8792);
    assert.equal(ownerServer.getStatus().inbound.running, false);
    // The foreign registration is never deleted or rewritten by the refused start.
    assert.equal(fs.existsSync(runtimeFile), true);
    const preserved = JSON.parse(fs.readFileSync(runtimeFile, 'utf8'));
    assert.equal(preserved.pid, foreignPid);
    assert.equal(preserved.port, 8792);

    // /api/inbound/start-all must report the same ownership conflict.
    const blockedAll = await fetch(`${address.url}/api/inbound/start-all`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sidecar-token': ownerServer.sidecarToken },
      body: JSON.stringify({ mode: 'quick' })
    });
    assert.equal(blockedAll.status, 409);
    const blockedAllBody = await blockedAll.json();
    assert.equal(blockedAllBody.code, 'INBOUND_OWNED_BY_OTHER_PROCESS');
    assert.equal(blockedAllBody.inboundRunning, false);

    // A registration naming *this* process is not foreign, so Inbound may start.
    fs.writeFileSync(
      runtimeFile,
      `${JSON.stringify({ host: '127.0.0.1', port: 8792, pid: process.pid })}\n`,
      'utf8'
    );
    const allowed = await fetch(`${address.url}/api/inbound/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sidecar-token': ownerServer.sidecarToken },
      body: '{}'
    });
    assert.equal(allowed.status, 200);
    const allowedBody = await allowed.json();
    assert.equal(allowedBody.ok, true);
    assert.equal(allowedBody.running, true);
    assert.ok(allowedBody.port > 0);
  } finally {
    if (ownerServer) await ownerServer.stop();
    fs.rmSync(ownerHome, { recursive: true, force: true });
  }
});

test('GET /api/usage returns three-channel estimates and POST /api/usage/reset is token-protected', async () => {
  const home = TMP_HOME;
  resetUsageLedger({ homeDir: home });
  const now = Date.now();
  assert.equal(
    appendUsageEntry(
      { ts: now, channel: 1, calls: 1, estInputTokens: 120, estOutputTokens: 40, estSavedTokens: 40 },
      { homeDir: home }
    ),
    true
  );
  appendUsageEntry({ ts: now, channel: 2, artifacts: 1, creditsSpent: 5, base64AvoidedCount: 1 }, { homeDir: home });
  appendUsageEntry({ ts: now, channel: 3, calls: 1, bytesTransferred: 800 }, { homeDir: home });

  const usage = await getJson('/api/usage');
  assert.equal(usage.response.status, 200);
  assert.equal(usage.body.ok, true);
  assert.equal(usage.body.estimated, true);
  assert.equal(usage.body.today.channel1.calls, 1);
  assert.equal(usage.body.today.channel1.estInputTokens, 120);
  assert.equal(usage.body.today.channel1.estOutputTokens, 40);
  assert.equal(usage.body.today.channel1.estSavedTokens, 40);
  assert.equal(usage.body.last7Days.channel2.artifacts, 1);
  assert.equal(usage.body.allTime.channel2.creditsSpent, 5);
  assert.equal(usage.body.allTime.channel2.base64AvoidedCount, 1);
  assert.equal(usage.body.allTime.channel3.calls, 1);
  assert.equal(usage.body.allTime.channel3.bytesTransferred, 800);
  assert.equal(usage.body.allTime.channel3.estTrafficTokens, 200);
  assert.equal(usage.body.allTime.channel3.savingsNote, 'N/A (reverse channel)');
  assert.equal(usage.raw.includes(server.sidecarToken), false);

  // Reset without a token must fail with 401 and leave the ledger intact.
  const noToken = await postJsonWith('/api/usage/reset', {});
  assert.equal(noToken.response.status, 401);
  assert.equal(noToken.body.code, 'UNAUTHORIZED');
  assert.equal((await getJson('/api/usage')).body.today.channel1.calls, 1);

  // Exact-port Origin guard still applies to the reset route.
  const badOrigin = await postJsonWith(
    '/api/usage/reset',
    {},
    { 'x-sidecar-token': server.sidecarToken, origin: 'http://127.0.0.1:19999' }
  );
  assert.equal(badOrigin.response.status, 403);
  assert.equal(badOrigin.body.code, 'ORIGIN_FORBIDDEN');

  const reset = await postJson('/api/usage/reset', {});
  assert.equal(reset.response.status, 200);
  assert.equal(reset.body.ok, true);
  assert.equal(reset.body.reset, true);
  const after = await getJson('/api/usage');
  assert.equal(after.body.today.channel1.calls, 0);
  assert.equal(after.body.allTime.channel2.artifacts, 0);
  assert.equal(after.body.allTime.channel3.calls, 0);
  assert.equal(fs.existsSync(path.join(TMP_HOME, 'usage-ledger.jsonl')), false);

  // Ops card + Quick Tunnel domain warning live in the panel markup.
  assert.ok(PANEL_HTML.includes('id="usageReset"'));
  assert.ok(PANEL_HTML.includes('/api/usage/reset'));
  assert.ok(PANEL_HTML.includes('id="quickTunnelWarn"'));
  assert.match(PANEL_HTML, /Quick Tunnel/);
  assert.match(PANEL_HTML, /Always allow/);
});

test('sidecars/duplex_panel/entry.mjs registers proxy routes for every /api/* endpoint called in PANEL_HTML', () => {
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
  const panelSource = fs.readFileSync(path.join(repoRoot, 'mcp', 'src', 'sidecar', 'panel-html.js'), 'utf8');
  const entrySource = fs.readFileSync(path.join(repoRoot, 'sidecars', 'duplex_panel', 'entry.mjs'), 'utf8');

  const panelRoutes = new Set();
  for (const m of panelSource.matchAll(/(?:api|postJson|postJsonRaw)\(\s*['"](\/api\/[^'"]+)['"]/g)) {
    panelRoutes.add(m[1]);
  }
  assert.ok(panelRoutes.size >= 10, 'expected PANEL_HTML to invoke multiple /api/* routes');
  assert.ok(panelRoutes.has('/api/inbound/start-all'));
  assert.ok(panelRoutes.has('/api/inbound/stop-all'));

  const registeredRoutes = new Set();
  for (const m of entrySource.matchAll(/app\.api\(\s*['"](\/api\/[^'"]+)['"]/g)) {
    registeredRoutes.add(m[1]);
  }

  const missing = [...panelRoutes].filter((route) => !registeredRoutes.has(route));
  assert.deepEqual(missing, [], `entry.mjs is missing proxy routes: ${missing.join(', ')}`);
});

test('GET /api/check-update returns UPDATE_CHECK_DISABLED without fetching when repoSlug is explicitly empty', async () => {
  const prevSlug = server.config.repoSlug;
  const callsBefore = updateCalls.length;
  try {
    server.config.repoSlug = '';
    const res = await getJson('/api/check-update');
    assert.equal(res.response.status, 200);
    assert.equal(res.body.ok, false);
    assert.equal(res.body.code, 'UPDATE_CHECK_DISABLED');
    assert.equal(res.body.updateAvailable, false);
    assert.equal(updateCalls.length, callsBefore, 'must not call GitHub when repoSlug is empty');
  } finally {
    server.config.repoSlug = prevSlug;
  }
});
