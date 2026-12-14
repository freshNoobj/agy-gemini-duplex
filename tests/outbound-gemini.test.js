// SPDX-License-Identifier: GPL-3.0-or-later
// Upstream copyright (C) 2026 Eyad / Trignod.ai; MarkDonish (agy-gemini-mcp). See NOTICE.
// Modified 2026-12-10 for agy-gemini-duplex: end-to-end coverage for the loopback WS hub, the DLP/queue coordinator, model selection, and static MV3 isolation invariants.
// @ts-check

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  OutboundGeminiWsHub,
  encodeFrame,
  containsInlineImage,
  loadOrCreateOutboundToken,
  resolveOutboundTokenPath,
  OUTBOUND_TOKEN_FILE
} from '../mcp/src/outbound-gemini/ws-hub.js';
import { OutboundGeminiCoordinator, DEFAULT_OUTBOUND_TIMEOUT_MS } from '../mcp/src/outbound-gemini/coordinator.js';
import { ConcurrencyQueue } from '../mcp/src/core/lock-broker.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const extensionDir = path.join(repoRoot, 'extensions', 'outbound-gemini-mv3');

// Keep every bridge token minted by this suite inside a throwaway $DUPLEX_HOME so no test
// ever touches the operator's real `~/.agy-gemini-duplex/outbound-hub-token.json`.
const PREVIOUS_DUPLEX_HOME = process.env.DUPLEX_HOME;
const TEST_DUPLEX_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'duplex-outbound-home-'));
process.env.DUPLEX_HOME = TEST_DUPLEX_HOME;
test.after(() => {
  if (PREVIOUS_DUPLEX_HOME === undefined) delete process.env.DUPLEX_HOME;
  else process.env.DUPLEX_HOME = PREVIOUS_DUPLEX_HOME;
  fs.rmSync(TEST_DUPLEX_HOME, { recursive: true, force: true });
});

/**
 * Create a scratch directory that is removed when the test finishes.
 * @param {import('node:test').TestContext} t
 * @param {string} [prefix]
 * @returns {string}
 */
function tempDir(t, prefix = 'duplex-outbound-') {
  const dir = fs.mkdtempSync(path.join(TEST_DUPLEX_HOME, prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Synthetic credentials assembled at runtime so no literal secret-like string is committed.
const FAKE_GITHUB_TOKEN = ['ghp', 'A'.repeat(36)].join('_');
const FAKE_GOOGLE_KEY = ['AIza', 'B'.repeat(35)].join('');
const BASE64_IMAGE_PREFIX = ['data', 'image/png;base64,'].join(':');

/**
 * @param {string} url
 * @returns {Promise<WebSocket>}
 */
function openSocket(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const timer = setTimeout(() => reject(new Error(`Timed out opening ${url}`)), 5_000);
    socket.addEventListener('open', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error(`WebSocket error while opening ${url}`));
    });
  });
}

/**
 * Resolve with the next JSON frame accepted by `predicate`.
 * @param {WebSocket} socket
 * @param {(message: any) => boolean} predicate
 * @param {number} [timeoutMs]
 * @returns {Promise<any>}
 */
function nextMessage(socket, predicate, timeoutMs = 5_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.removeEventListener('message', onMessage);
      reject(new Error('Timed out waiting for a bridge frame.'));
    }, timeoutMs);

    /** @param {MessageEvent} event */
    const onMessage = (event) => {
      /** @type {any} */
      let parsed;
      try {
        parsed = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (!predicate(parsed)) return;
      clearTimeout(timer);
      socket.removeEventListener('message', onMessage);
      resolve(parsed);
    };

    socket.addEventListener('message', onMessage);
  });
}

/**
 * Perform a raw HTTP Upgrade and report the handshake status without a full WS client.
 * @param {{ port: number, path?: string, headers?: Record<string, string> }} options
 * @returns {Promise<{ statusCode: number, headers: http.IncomingHttpHeaders }>}
 */
function rawUpgrade(options) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: options.port,
      path: options.path ?? '/bridge',
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
        ...(options.headers || {})
      }
    });
    req.on('upgrade', (res, socket) => {
      socket.destroy();
      resolve({ statusCode: res.statusCode ?? 0, headers: res.headers });
    });
    req.on('response', (res) => {
      res.resume();
      resolve({ statusCode: res.statusCode ?? 0, headers: res.headers });
    });
    req.on('error', reject);
    req.end();
  });
}

/**
 * Spin up a hub for one test and guarantee teardown. Tokens always live in the scratch
 * `$DUPLEX_HOME`, unless a test injects `token` / `tokenPath` explicitly.
 * @param {import('node:test').TestContext} t
 * @param {Record<string, unknown>} [options]
 */
async function startHub(t, options = {}) {
  const hub = new OutboundGeminiWsHub({
    port: 0,
    tokenPath: path.join(TEST_DUPLEX_HOME, OUTBOUND_TOKEN_FILE),
    ...options
  });
  const info = await hub.start();
  /** @type {WebSocket[]} */
  const sockets = [];
  t.after(async () => {
    for (const socket of sockets) {
      try {
        socket.close();
      } catch {
        /* already closed */
      }
    }
    await hub.stop();
  });
  return { hub, info, sockets };
}

/**
 * Pair a real loopback client and wait for its `ready` frame. `hub.token` is read directly
 * (never through the desensitized connection snapshot) because tests are local tooling.
 * @param {{ token: string }} hub
 * @param {{ url: string }} info
 * @param {WebSocket[]} sockets
 * @param {string} [sessionKey]
 * @returns {Promise<WebSocket>}
 */
async function connectClient(hub, info, sockets, sessionKey) {
  const socket = await openSocket(`${info.url}?token=${encodeURIComponent(String(hub.token))}`);
  sockets.push(socket);
  const ready = nextMessage(socket, (message) => message.type === 'ready');
  socket.send(JSON.stringify(sessionKey ? { type: 'hello', sessionKey } : { type: 'hello' }));
  await ready;
  return socket;
}

/**
 * Reply to every prompt/image frame with a canned result.
 * @param {WebSocket} socket
 * @param {{ text?: string, code?: string, localPath?: string }} reply
 */
function autoReply(socket, reply) {
  socket.addEventListener('message', (event) => {
    /** @type {any} */
    let message;
    try {
      message = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (message.type !== 'prompt' && message.type !== 'image') return;
    if (reply.code) {
      socket.send(JSON.stringify({ type: 'result', id: message.id, ok: false, code: reply.code, message: reply.code }));
      return;
    }
    socket.send(
      JSON.stringify({ type: 'result', id: message.id, ok: true, text: reply.text ?? '', localPath: reply.localPath })
    );
  });
}

/**
 * Reply-to-every-prompt helper for the tab-recycling tests.
 * @param {WebSocket} socket
 * @param {Record<string, unknown>} result
 */
function replyWith(socket, result) {
  socket.addEventListener('message', (event) => {
    /** @type {any} */
    let message;
    try {
      message = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (message.type !== 'prompt' && message.type !== 'image') return;
    socket.send(JSON.stringify({ type: 'result', id: message.id, ...result }));
  });
}

/* ------------------------------------------------------------------ *
 * 1. Loopback hub: binding, handshake, token auth
 * ------------------------------------------------------------------ */

test('hub binds loopback only and mints a 32-byte hex token', async (t) => {
  const { hub, info } = await startHub(t);

  assert.equal(info.host, '127.0.0.1');
  assert.ok(info.port > 0, 'an ephemeral port must be assigned');
  assert.equal(info.path, '/bridge');
  assert.match(hub.token, /^[0-9a-f]{64}$/);
  assert.equal(info.url, `ws://127.0.0.1:${info.port}/bridge`);
  assert.equal(info.running, true);
  assert.deepEqual(info.clients, []);
  assert.deepEqual(info.sessionKeys, []);
  assert.equal(info.pendingRequests, 0);
  assert.equal(info.lastError, null);
  assert.equal(hub.host, '127.0.0.1');
  assert.equal(hub.maxPayload, 256 * 1024);
  // Desensitized snapshot: the secret is reported as a boolean + file, never as a value.
  assert.equal(info.token, undefined);
  assert.equal(info.tokenConfigured, true);
  assert.equal(info.tokenPersisted, true);
  assert.equal(info.tokenFile, path.join(TEST_DUPLEX_HOME, OUTBOUND_TOKEN_FILE));
});

test('hub accepts an externally injected token and pairs a real loopback client', async (t) => {
  const token = crypto.randomBytes(32).toString('hex');
  const { hub, info, sockets } = await startHub(t, { token });

  assert.equal(hub.token, token);
  assert.equal(info.token, undefined, 'even an injected token must not leak through status');
  assert.equal(info.tokenConfigured, true);
  assert.equal(info.tokenPersisted, false, 'an injected token is never persisted');

  const socket = await openSocket(`${info.url}?token=${encodeURIComponent(token)}`);
  sockets.push(socket);
  const readyPromise = nextMessage(socket, (message) => message.type === 'ready');
  socket.send(JSON.stringify({ type: 'hello', sessionKey: 'loopback-a' }));
  const ready = await readyPromise;

  assert.equal(ready.type, 'ready');
  assert.equal(ready.sessionKey, 'loopback-a');
  assert.equal(ready.hub, 'agy-gemini-duplex');

  const snapshot = hub.getConnectionInfo();
  assert.equal(snapshot.clients.length, 1);
  assert.equal(snapshot.clients[0].sessionKey, 'loopback-a');
  assert.deepEqual(snapshot.sessionKeys, ['loopback-a']);
  assert.equal(snapshot.pendingRequests, 0);
});

test('hub rejects a wrong or missing token with HTTP 401', async (t) => {
  const { hub, info } = await startHub(t);

  const wrong = await rawUpgrade({ port: info.port, path: '/bridge?token=deadbeef' });
  assert.equal(wrong.statusCode, 401);

  const missing = await rawUpgrade({ port: info.port, path: '/bridge' });
  assert.equal(missing.statusCode, 401);

  const valid = await rawUpgrade({ port: info.port, path: `/bridge?token=${encodeURIComponent(hub.token)}` });
  assert.equal(valid.statusCode, 101);
});

test('hub rejects a disallowed Origin with HTTP 403', async (t) => {
  const { hub, info } = await startHub(t);
  const response = await rawUpgrade({
    port: info.port,
    path: `/bridge?token=${encodeURIComponent(hub.token)}`,
    headers: { Origin: 'https://evil.example' }
  });
  assert.equal(response.statusCode, 403);
  assert.equal(info.running, true);
});

test('hub authenticates via Authorization Bearer and Sec-WebSocket-Protocol', async (t) => {
  const { hub, info } = await startHub(t);

  const bearer = await rawUpgrade({
    port: info.port,
    path: '/bridge',
    headers: { Authorization: `Bearer ${hub.token}`, Origin: 'https://gemini.google.com' }
  });
  assert.equal(bearer.statusCode, 101);

  const protocol = await rawUpgrade({
    port: info.port,
    path: '/bridge',
    headers: { 'Sec-WebSocket-Protocol': `agy.v1, ${hub.token}` }
  });
  assert.equal(protocol.statusCode, 101);
  assert.equal(protocol.headers['sec-websocket-protocol'], 'agy.v1');
});

/* ------------------------------------------------------------------ *
 * 2. Frame codec + base64 image interception
 * ------------------------------------------------------------------ */

test('frame encoder covers 7-bit, 16-bit and 64-bit length forms', () => {
  const short = encodeFrame(0x1, Buffer.alloc(5));
  assert.equal(short[1], 5);
  assert.equal(short[0] & 0x80, 0x80, 'server frames must set FIN by default');

  const medium = encodeFrame(0x1, Buffer.alloc(300));
  assert.equal(medium[1], 126);
  assert.equal(medium.readUInt16BE(2), 300);

  const large = encodeFrame(0x1, Buffer.alloc(70_000));
  assert.equal(large[1], 127);
  assert.equal(Number(large.readBigUInt64BE(2)), 70_000);
});

test('hub refuses inbound base64 image frames with IMAGE_BASE64_FORBIDDEN (socket survives)', async (t) => {
  const { hub, info, sockets } = await startHub(t);
  const socket = await connectClient(hub, info, sockets, 'img-a');

  const errorPromise = nextMessage(socket, (message) => message.code === 'IMAGE_BASE64_FORBIDDEN');
  socket.send(
    JSON.stringify({ type: 'result', id: 'req-1', ok: true, data: `${BASE64_IMAGE_PREFIX}${'A'.repeat(4_000)}` })
  );

  const frame = await errorPromise;
  assert.equal(frame.type, 'error');
  assert.equal(frame.code, 'IMAGE_BASE64_FORBIDDEN');
  assert.equal(frame.id, 'req-1');
  assert.match(String(frame.message), /localPath/i);

  // The rejection is non-destructive: the same socket can still transact.
  const ready = nextMessage(socket, (message) => message.type === 'ready');
  socket.send(JSON.stringify({ type: 'hello', sessionKey: 'img-a' }));
  assert.equal((await ready).type, 'ready');
});

test('hub refuses outbound payloads carrying base64 imagery', async (t) => {
  const { hub, info, sockets } = await startHub(t);
  await connectClient(hub, info, sockets, 'img-b');

  await assert.rejects(
    () =>
      hub.sendRequest('prompt', {
        prompt: 'draw a cat',
        data: `${BASE64_IMAGE_PREFIX}${'B'.repeat(2_000)}`
      }),
    (error) => {
      assert.equal(/** @type {any} */ (error).code, 'IMAGE_BASE64_FORBIDDEN');
      return true;
    }
  );

  assert.equal(containsInlineImage({ nested: [{ blob: `${BASE64_IMAGE_PREFIX}${'C'.repeat(2_000)}` }] }), true);
  assert.equal(containsInlineImage({ note: `${BASE64_IMAGE_PREFIX}short` }), false);
  assert.equal(containsInlineImage(`${BASE64_IMAGE_PREFIX}${'D'.repeat(1_100)}`), true);
});

test('hub reports NO_CLIENT_CONNECTED when no extension is paired', async (t) => {
  const { hub } = await startHub(t);
  await assert.rejects(
    () => hub.createTransport().dispatchPrompt({ prompt: 'hi' }),
    (error) => {
      assert.equal(/** @type {any} */ (error).code, 'NO_CLIENT_CONNECTED');
      return true;
    }
  );
});

/* ------------------------------------------------------------------ *
 * 3. Coordinator over the real hub (end to end)
 * ------------------------------------------------------------------ */

test('coordinator dispatches through the real hub, reuses the #agy-out= tab and honours sendMode', async (t) => {
  const { hub, info, sockets } = await startHub(t);
  const socket = await connectClient(hub, info, sockets, 'sticky-session');

  /** @type {any[]} */
  const received = [];
  socket.addEventListener('message', (event) => {
    try {
      received.push(JSON.parse(String(event.data)));
    } catch {
      /* ignore */
    }
  });
  autoReply(socket, { text: 'gemini says hello' });

  const coordinator = new OutboundGeminiCoordinator({
    config: { sendMode: 'review' },
    transport: hub.createTransport(),
    queue: new ConcurrencyQueue({ maxConcurrent: 2, maxQueueSize: 5 })
  });

  const first = await coordinator.ask({ prompt: 'summarize the architecture', sessionKey: 'sticky-session' });
  assert.equal(first.ok, true);
  assert.equal(first.text, 'gemini says hello');
  assert.equal(first.sessionKey, 'sticky-session');
  assert.equal(first.tabHash, '#agy-out=sticky-session');
  assert.equal(first.sendMode, 'review');

  const second = await coordinator.ask({ prompt: 'now list the risks', sessionKey: 'sticky-session' });
  assert.equal(second.ok, true);
  assert.equal(second.tabHash, first.tabHash, 'the tab hash must be stable across turns');

  const auto = await coordinator.ask({ prompt: 'send it', sessionKey: 'sticky-session', sendMode: 'auto', model: '2.5 Pro' });
  assert.equal(auto.ok, true);
  assert.equal(auto.sendMode, 'auto');
  assert.equal(auto.model, '2.5 Pro');

  const dispatched = received.filter((message) => message.type === 'prompt');
  assert.equal(dispatched.length, 3);
  for (const message of dispatched) {
    assert.equal(message.sessionKey, 'sticky-session');
    assert.equal(message.tabHash, '#agy-out=sticky-session');
  }
  assert.equal(dispatched[0].prompt, 'summarize the architecture');
  assert.equal(dispatched[0].sendMode, 'review');
  assert.equal(dispatched[0].model, undefined);
  assert.equal(dispatched[2].sendMode, 'auto');
  assert.equal(dispatched[2].model, '2.5 Pro');

  const status = coordinator.status();
  assert.equal(status.activeSessions, 1);
  assert.equal(status.sessions[0].uses, 3);
  assert.equal(status.sessions[0].tabHash, '#agy-out=sticky-session');
  assert.equal(status.circuitBreaker.open, false);
  assert.equal(status.manualActionRequired, false);
  assert.equal(status.transport.running, true);
  assert.equal(status.queue.maxConcurrent, 2);
});

test('coordinator derives a stable sessionKey when none is supplied', async () => {
  const coordinator = new OutboundGeminiCoordinator({
    config: { sendMode: 'review' },
    transport: {
      async dispatchPrompt() {
        return { ok: true, text: 'ok' };
      },
      status: () => ({ available: true })
    }
  });

  const a = await coordinator.ask({ prompt: 'same prompt', workspaceRoot: 'C:\\proj' });
  const b = await coordinator.ask({ prompt: 'same prompt', workspaceRoot: 'C:\\proj' });
  assert.equal(a.ok, true);
  assert.equal(a.sessionKey, b.sessionKey);
  assert.match(String(a.sessionKey), /^out_[0-9a-f]{24}$/);
  assert.equal(a.tabHash, `#agy-out=${encodeURIComponent(String(a.sessionKey))}`);
  assert.equal(coordinator.status().sessions[0].uses, 2);
});

test('coordinator requires a transport at construction time', () => {
  assert.throws(
    () => new OutboundGeminiCoordinator({}),
    (error) => {
      assert.equal(/** @type {any} */ (error).code, 'TRANSPORT_REQUIRED');
      return true;
    }
  );
});

/* ------------------------------------------------------------------ *
 * 4. DLP + attachment screening
 * ------------------------------------------------------------------ */

test('auto mode hard-blocks high-severity credentials', async () => {
  let dispatched = 0;
  /** @type {string[]} */
  const prompts = [];
  const coordinator = new OutboundGeminiCoordinator({
    config: { sendMode: 'auto' },
    transport: {
      async dispatchPrompt({ prompt }) {
        dispatched += 1;
        prompts.push(prompt);
        return { ok: true, text: 'should never happen' };
      },
      status: () => ({ available: true })
    }
  });

  const result = await coordinator.ask({ prompt: `here is my token ${FAKE_GOOGLE_KEY}` });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'DLP_BLOCKED');
  assert.ok(result.blockReason);
  assert.ok(Array.isArray(result.findings));
  assert.ok(result.findings.some((/** @type {any} */ finding) => finding.severity === 'high'));
  assert.ok(result.redactedCount >= 1);
  assert.equal(dispatched, 0, 'a blocked prompt must never reach the transport');

  // Explicit opt-in is the only way an auto send leaves with redacted text.
  const allowed = await coordinator.ask({ prompt: `key ${FAKE_GOOGLE_KEY}`, allowRedactedAutoSend: true });
  assert.equal(allowed.ok, true);
  assert.equal(dispatched, 1);
  assert.ok(!prompts[0].includes(FAKE_GOOGLE_KEY));
  assert.match(prompts[0], /\[REDACTED:GOOGLE_API_KEY\]/);
});

test('review mode redacts but still dispatches the sanitized text', async () => {
  /** @type {string[]} */
  const prompts = [];
  const coordinator = new OutboundGeminiCoordinator({
    config: { sendMode: 'review' },
    transport: {
      async dispatchPrompt({ prompt }) {
        prompts.push(prompt);
        return { ok: true, text: 'reviewed' };
      },
      status: () => ({ available: true })
    }
  });

  const result = await coordinator.ask({ prompt: `my key is ${FAKE_GITHUB_TOKEN}`, sendMode: 'review' });

  assert.equal(result.ok, true);
  assert.equal(result.text, 'reviewed');
  assert.equal(prompts.length, 1);
  assert.ok(!prompts[0].includes(FAKE_GITHUB_TOKEN));
  assert.match(prompts[0], /\[REDACTED:GITHUB_TOKEN\]/);
});

test('sensitive attachments are rejected before dispatch', async (t) => {
  const workspace = tempDir(t, 'attachment-screen-');
  const safeFile = path.join(workspace, 'index.js');
  fs.writeFileSync(safeFile, 'export const ok = true;\n');

  let dispatched = 0;
  const coordinator = new OutboundGeminiCoordinator({
    config: { sendMode: 'review' },
    transport: {
      async dispatchPrompt() {
        dispatched += 1;
        return { ok: true, text: 'nope' };
      },
      status: () => ({ available: true })
    }
  });

  const envResult = await coordinator.ask({ prompt: 'read this', attachments: ['C:\\proj\\.env'] });
  assert.equal(envResult.ok, false);
  assert.equal(envResult.code, 'ATTACHMENT_BLOCKED');
  assert.match(String(envResult.reason), /\.env/i);

  const keyResult = await coordinator.ask({ prompt: 'read this', attachments: ['/keys/server.pem'] });
  assert.equal(keyResult.ok, false);
  assert.equal(keyResult.code, 'ATTACHMENT_BLOCKED');

  const autoEnv = await coordinator.ask({
    prompt: 'read this',
    sendMode: 'auto',
    attachments: ['C:\\proj\\.env.local']
  });
  assert.equal(autoEnv.ok, false);
  assert.equal(autoEnv.code, 'ATTACHMENT_BLOCKED');

  assert.equal(dispatched, 0, 'a blocked attachment must never reach the transport');

  const allowed = await coordinator.ask({ prompt: 'read this', attachments: [safeFile] });
  assert.equal(allowed.ok, true);
  assert.equal(dispatched, 1);
  assert.equal(allowed.inlinedAttachmentsCount, 1);
});

/* ------------------------------------------------------------------ *
 * 4b. Attachments Plan A — DLP-screened inlining, binary & size refusals
 * ------------------------------------------------------------------ */

test('auto mode blocks a text attachment that carries a high-severity secret', async (t) => {
  const workspace = tempDir(t, 'attachment-dlp-');
  const secretFile = path.join(workspace, 'config.txt');
  fs.writeFileSync(secretFile, `google key: ${FAKE_GOOGLE_KEY}\n`);

  /** @type {string[]} */
  const prompts = [];
  const coordinator = new OutboundGeminiCoordinator({
    config: { sendMode: 'auto' },
    transport: {
      async dispatchPrompt({ prompt }) {
        prompts.push(prompt);
        return { ok: true, text: 'should never happen' };
      },
      status: () => ({ available: true })
    }
  });

  const blocked = await coordinator.ask({
    prompt: 'summarize the attached config',
    sendMode: 'auto',
    workspaceRoot: workspace,
    attachments: [secretFile]
  });

  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'DLP_BLOCKED');
  assert.equal(blocked.blockedStage, 'attachment');
  assert.equal(blocked.blockedAttachment, 'config.txt');
  assert.ok(blocked.findings.some((/** @type {any} */ f) => f.severity === 'high'));
  assert.ok(!JSON.stringify(blocked).includes(FAKE_GOOGLE_KEY), 'the secret must not echo back');
  assert.equal(prompts.length, 0, 'a blocked attachment must never reach the transport');
});

test('text attachments are DLP-redacted, fenced, and inlined into the dispatched prompt', async (t) => {
  const workspace = tempDir(t, 'attachment-inline-');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  const sourceFile = path.join(workspace, 'src', 'app.js');
  const notesFile = path.join(workspace, 'notes.md');
  fs.writeFileSync(sourceFile, 'export function add(a, b) {\n  return a + b;\n}\n');
  fs.writeFileSync(notesFile, `# notes\nmy key is ${FAKE_GITHUB_TOKEN}\n`);

  /** @type {any[]} */
  const dispatched = [];
  const coordinator = new OutboundGeminiCoordinator({
    config: { sendMode: 'review' },
    transport: {
      async dispatchPrompt(input) {
        dispatched.push(input);
        return { ok: true, text: 'inlined' };
      },
      status: () => ({ available: true })
    }
  });

  const result = await coordinator.ask({
    prompt: 'review these files',
    sendMode: 'review',
    workspaceRoot: workspace,
    attachments: [sourceFile, notesFile]
  });

  assert.equal(result.ok, true);
  assert.equal(result.inlinedAttachmentsCount, 2);
  assert.equal(result.attachmentsInlined, true);
  assert.deepEqual(result.inlinedAttachmentLabels, ['src/app.js', 'notes.md']);
  assert.ok(result.inlinedAttachmentBytes > 0);

  assert.equal(dispatched.length, 1);
  const payload = dispatched[0];
  assert.equal(payload.prompt.startsWith('review these files'), true, 'the user prompt must lead the body');
  assert.match(payload.prompt, /### Attachment 1\/2 · src\/app\.js/);
  assert.match(payload.prompt, /### Attachment 2\/2 · notes\.md/);
  assert.match(payload.prompt, /```javascript\nexport function add\(a, b\)/);
  assert.match(payload.prompt, /\[REDACTED:GITHUB_TOKEN\]/, 'attachment bodies must be redacted');
  assert.ok(!payload.prompt.includes(FAKE_GITHUB_TOKEN), 'the raw secret must never be dispatched');
  assert.equal(payload.attachments, undefined, 'raw local paths are never forwarded');
  assert.ok(result.findings.some((/** @type {any} */ f) => f.ruleId === 'github-token'));
  assert.ok(result.redactedCount >= 1);
});

test('binary and NUL-bearing attachments are refused with UNSUPPORTED_ATTACHMENT_TYPE', async (t) => {
  const workspace = tempDir(t, 'attachment-binary-');
  const pngFile = path.join(workspace, 'diagram.png');
  fs.writeFileSync(pngFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

  const nulFile = path.join(workspace, 'payload.txt');
  fs.writeFileSync(nulFile, Buffer.from('text before\u0000text after', 'utf8'));

  /** @type {string[]} */
  const prompts = [];
  const coordinator = new OutboundGeminiCoordinator({
    config: { sendMode: 'review' },
    transport: {
      async dispatchPrompt({ prompt }) {
        prompts.push(prompt);
        return { ok: true, text: 'nope' };
      },
      status: () => ({ available: true })
    }
  });

  const png = await coordinator.ask({ prompt: 'describe this image', attachments: [pngFile] });
  assert.equal(png.ok, false);
  assert.equal(png.code, 'UNSUPPORTED_ATTACHMENT_TYPE');
  assert.equal(png.attachment, 'diagram.png');

  const nul = await coordinator.ask({ prompt: 'describe this file', attachments: [nulFile] });
  assert.equal(nul.ok, false);
  assert.equal(nul.code, 'UNSUPPORTED_ATTACHMENT_TYPE');
  assert.equal(nul.attachment, 'payload.txt');
  assert.match(String(nul.message), /NUL/i);

  const missing = await coordinator.ask({
    prompt: 'describe this file',
    attachments: [path.join(workspace, 'does-not-exist.txt')]
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'ATTACHMENT_NOT_READABLE');

  assert.equal(prompts.length, 0, 'refused attachments must never be dispatched silently');
});

test('oversized text attachments are refused with ATTACHMENT_TOO_LARGE', async (t) => {
  const workspace = tempDir(t, 'attachment-size-');
  const bigFile = path.join(workspace, 'big.txt');
  fs.writeFileSync(bigFile, 'a'.repeat(64 * 1024 + 1));

  /** @type {string[]} */
  const prompts = [];
  const coordinator = new OutboundGeminiCoordinator({
    config: { sendMode: 'review' },
    transport: {
      async dispatchPrompt({ prompt }) {
        prompts.push(prompt);
        return { ok: true, text: 'nope' };
      },
      status: () => ({ available: true })
    }
  });

  const single = await coordinator.ask({ prompt: 'summarize', attachments: [bigFile] });
  assert.equal(single.ok, false);
  assert.equal(single.code, 'ATTACHMENT_TOO_LARGE');
  assert.equal(single.limitBytes, 64 * 1024);
  assert.ok(single.sizeBytes > 64 * 1024);

  // Four files of 60 KiB each stay under the per-file cap but blow the 192 KiB total budget.
  const parts = [];
  for (let i = 0; i < 4; i += 1) {
    const part = path.join(workspace, `part-${i}.txt`);
    fs.writeFileSync(part, 'b'.repeat(60 * 1024));
    parts.push(part);
  }
  const total = await coordinator.ask({ prompt: 'summarize', attachments: parts });
  assert.equal(total.ok, false);
  assert.equal(total.code, 'ATTACHMENT_TOO_LARGE');
  assert.equal(total.limitBytes, 192 * 1024);

  assert.equal(prompts.length, 0);
});

/* ------------------------------------------------------------------ *
 * 4c. Token persistence + desensitized status payloads
 * ------------------------------------------------------------------ */

test('the bridge token is persisted in $DUPLEX_HOME and reused across restarts', (t) => {
  const home = tempDir(t, 'token-home-');
  const tokenPath = path.join(home, OUTBOUND_TOKEN_FILE);

  const first = new OutboundGeminiWsHub({ port: 0, tokenPath });
  const second = new OutboundGeminiWsHub({ port: 0, tokenPath });

  assert.match(first.token, /^[0-9a-f]{64}$/);
  assert.equal(second.token, first.token, 'a restart must reuse the persisted token');
  assert.equal(first.tokenFile, tokenPath);
  assert.equal(first.tokenPersisted, true);
  assert.equal(first.lastError, null);

  const stored = JSON.parse(fs.readFileSync(tokenPath, 'utf8'));
  assert.equal(stored.token, first.token);
  assert.equal(stored.version, 1);

  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(tokenPath).mode & 0o777, 0o600, 'the token file must be owner-only');
  }

  // A corrupt store is replaced with a fresh token that is persisted again.
  fs.writeFileSync(tokenPath, '{ this is not json', 'utf8');
  const repaired = new OutboundGeminiWsHub({ port: 0, tokenPath });
  assert.notEqual(repaired.token, first.token);
  assert.equal(JSON.parse(fs.readFileSync(tokenPath, 'utf8')).token, repaired.token);

  // A third restart reuses the repaired token.
  const afterRepair = new OutboundGeminiWsHub({ port: 0, tokenPath });
  assert.equal(afterRepair.token, repaired.token);
});

test('the token path defaults to $DUPLEX_HOME/outbound-hub-token.json', (t) => {
  const home = tempDir(t, 'token-default-home-');
  const previous = process.env.DUPLEX_HOME;
  process.env.DUPLEX_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.DUPLEX_HOME;
    else process.env.DUPLEX_HOME = previous;
  });

  assert.equal(resolveOutboundTokenPath(), path.join(home, OUTBOUND_TOKEN_FILE));

  const hub = new OutboundGeminiWsHub({ port: 0 });
  assert.equal(hub.tokenFile, path.join(home, OUTBOUND_TOKEN_FILE));
  assert.equal(hub.tokenPersisted, true);
  assert.equal(loadOrCreateOutboundToken(hub.tokenFile).token, hub.token);
  assert.ok(fs.existsSync(path.join(home, OUTBOUND_TOKEN_FILE)));
});

test('connection info, coordinator status and status payloads never expose the token', async (t) => {
  const { hub, info, sockets } = await startHub(t);
  const socket = await connectClient(hub, info, sockets, 'leak-check');
  autoReply(socket, { text: 'ok' });

  const coordinator = new OutboundGeminiCoordinator({
    config: { sendMode: 'review' },
    transport: hub.createTransport()
  });
  await coordinator.ask({ prompt: 'anything', sessionKey: 'leak-check' });

  for (const [label, snapshot] of [
    ['hub.getConnectionInfo()', hub.getConnectionInfo()],
    ['transport.status()', hub.createTransport().status()],
    ['coordinator.status()', coordinator.status()],
    ['start() info', info]
  ]) {
    const serialized = JSON.stringify(snapshot);
    assert.ok(!serialized.includes(hub.token), `${label} leaked the 64-hex token`);
    assert.doesNotMatch(serialized, /\?token=/, `${label} leaked a ?token= URL`);
  }

  const latest = coordinator.status().transport;
  assert.equal(latest.tokenConfigured, true);
  assert.equal(latest.token, undefined);
  assert.equal(latest.url, `ws://127.0.0.1:${info.port}/bridge`);
  assert.equal(latest.wsUrl, latest.url);
  assert.match(String(latest.tokenFile), /outbound-hub-token\.json$/);

  // Local, non-LLM tooling can still opt in explicitly.
  const secrets = hub.getConnectionInfo({ includeToken: true });
  assert.equal(secrets.token, hub.token);
  assert.match(secrets.url, /^ws:\/\/127\.0\.0\.1:\d+\/bridge\?token=[0-9a-f]{64}$/);
});

/* ------------------------------------------------------------------ *
 * 5. Circuit breaker
 * ------------------------------------------------------------------ */

test('CAPTCHA_DETECTED trips the breaker and blocks new work until resume', async (t) => {
  const { hub, info, sockets } = await startHub(t);
  const socket = await connectClient(hub, info, sockets, 'captcha-session');

  /** @type {'captcha' | 'ok'} */
  let mode = 'captcha';
  socket.addEventListener('message', (event) => {
    /** @type {any} */
    let message;
    try {
      message = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (message.type !== 'prompt') return;
    if (mode === 'captcha') {
      socket.send(
        JSON.stringify({ type: 'result', id: message.id, ok: false, code: 'CAPTCHA_DETECTED', message: 'recaptcha' })
      );
      return;
    }
    socket.send(JSON.stringify({ type: 'result', id: message.id, ok: true, text: 'recovered' }));
  });

  const coordinator = new OutboundGeminiCoordinator({
    config: { sendMode: 'review' },
    transport: hub.createTransport()
  });

  const blocked = await coordinator.ask({ prompt: 'first turn', sessionKey: 'captcha-session' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'CAPTCHA_DETECTED');
  assert.equal(blocked.manualActionRequired, true);

  const paused = coordinator.status();
  assert.equal(paused.circuitBreaker.open, true);
  assert.equal(paused.circuitBreaker.code, 'CAPTCHA_DETECTED');
  assert.equal(paused.manualActionRequired, true);

  const rejected = await coordinator.ask({ prompt: 'second turn', sessionKey: 'captcha-session' });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, 'MANUAL_ACTION_REQUIRED');
  assert.equal(rejected.circuitBreakerCode, 'CAPTCHA_DETECTED');
  assert.equal(rejected.manualActionRequired, true);

  mode = 'ok';
  const resumed = coordinator.resumeAfterManualIntervention();
  assert.equal(resumed.ok, true);
  assert.equal(resumed.manualActionRequired, false);
  assert.equal(resumed.previousCode, 'CAPTCHA_DETECTED');
  assert.equal(coordinator.status().circuitBreaker.open, false);

  const recovered = await coordinator.ask({ prompt: 'third turn', sessionKey: 'captcha-session' });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.text, 'recovered');
  assert.equal(coordinator.status().sessions[0].uses, 1);
});

test('LOGIN_REQUIRED also trips the breaker', async () => {
  const coordinator = new OutboundGeminiCoordinator({
    config: { sendMode: 'review' },
    transport: {
      async dispatchPrompt() {
        const error = new Error('signed out');
        // @ts-ignore - structured code
        error.code = 'LOGIN_REQUIRED';
        throw error;
      },
      status: () => ({ available: true })
    }
  });

  const result = await coordinator.ask({ prompt: 'hello' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'LOGIN_REQUIRED');
  assert.equal(result.manualActionRequired, true);
  assert.equal(coordinator.status().circuitBreaker.code, 'LOGIN_REQUIRED');

  const resumed = coordinator.resumeAfterManualIntervention();
  assert.equal(resumed.previousCode, 'LOGIN_REQUIRED');
  assert.equal(coordinator.status().circuitBreaker.open, false);
});

/* ------------------------------------------------------------------ *
 * 6. Image generation returns localPath only
 * ------------------------------------------------------------------ */

test('generateImage returns the resolved localPath from the transport', async (t) => {
  const outputDir = 'C:\\Users\\dev\\Pictures\\agy-out';
  const localPath = `${outputDir}\\cat.png`;
  const { hub, info, sockets } = await startHub(t);
  const socket = await connectClient(hub, info, sockets, 'image-session');

  /** @type {any[]} */
  const received = [];
  socket.addEventListener('message', (event) => {
    try {
      received.push(JSON.parse(String(event.data)));
    } catch {
      /* ignore */
    }
  });
  autoReply(socket, { localPath });

  const coordinator = new OutboundGeminiCoordinator({
    config: { sendMode: 'auto', outputDir },
    transport: hub.createTransport()
  });

  const result = await coordinator.generateImage({
    prompt: 'a watercolor cat',
    sessionKey: 'image-session',
    sendMode: 'auto'
  });

  assert.equal(result.ok, true);
  assert.equal(result.localPath, localPath);
  assert.equal(result.sessionKey, 'image-session');
  assert.equal(result.tabHash, '#agy-out=image-session');
  assert.equal(result.outputDir, outputDir, 'config.outputDir is the fallback');
  assert.doesNotMatch(JSON.stringify(result), /base64/i);

  const jobs = received.filter((message) => message.type === 'image');
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].outputDir, outputDir);
  assert.equal(jobs[0].sendMode, 'auto');
});

test('generateImage rejects base64 imagery coming back from the transport', async () => {
  const coordinator = new OutboundGeminiCoordinator({
    config: { sendMode: 'review' },
    transport: {
      async dispatchImage() {
        return { ok: true, localPath: `${BASE64_IMAGE_PREFIX}${'D'.repeat(2_000)}` };
      },
      status: () => ({ available: true })
    }
  });

  const result = await coordinator.generateImage({ prompt: 'a cat' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'IMAGE_BASE64_FORBIDDEN');
});

test('generateImage fails closed when the transport omits localPath', async () => {
  const coordinator = new OutboundGeminiCoordinator({
    config: { sendMode: 'review' },
    transport: {
      async dispatchImage() {
        return { ok: true };
      },
      status: () => ({ available: true })
    }
  });

  const result = await coordinator.generateImage({ prompt: 'a cat' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'IMAGE_LOCAL_PATH_REQUIRED');
});

test('hub refuses a base64 image reply end to end', async (t) => {
  const { hub, info, sockets } = await startHub(t);
  const socket = await connectClient(hub, info, sockets, 'base64-session');

  /** @type {'base64' | 'missing'} */
  let mode = 'base64';
  socket.addEventListener('message', (event) => {
    /** @type {any} */
    let message;
    try {
      message = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (message.type !== 'image') return;
    if (mode === 'base64') {
      socket.send(
        JSON.stringify({
          type: 'result',
          id: message.id,
          ok: true,
          localPath: `${BASE64_IMAGE_PREFIX}${'E'.repeat(3_000)}`
        })
      );
      return;
    }
    socket.send(JSON.stringify({ type: 'result', id: message.id, ok: true }));
  });

  const coordinator = new OutboundGeminiCoordinator({
    config: { sendMode: 'review' },
    transport: hub.createTransport()
  });

  const base64 = await coordinator.generateImage({ prompt: 'a cat', sessionKey: 'base64-session' });
  assert.equal(base64.ok, false);
  assert.equal(base64.code, 'IMAGE_BASE64_FORBIDDEN');

  mode = 'missing';
  const missing = await coordinator.generateImage({ prompt: 'a cat', sessionKey: 'base64-session' });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'IMAGE_LOCAL_PATH_REQUIRED');
});

/* ------------------------------------------------------------------ *
 * 7. MV3 extension invariants (static)
 * ------------------------------------------------------------------ */

test('MV3 manifest declares the minimal permission surface', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(extensionDir, 'manifest.json'), 'utf8'));

  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.permissions, ['tabs', 'storage', 'downloads']);
  assert.deepEqual(manifest.host_permissions, ['https://gemini.google.com/*']);
  assert.equal(manifest.background.service_worker, 'background.js');
  assert.equal(manifest.content_scripts.length, 1);
  assert.deepEqual(manifest.content_scripts[0].js, ['content.js']);
  assert.equal(manifest.content_scripts[0].world, 'ISOLATED');
  assert.deepEqual(manifest.content_scripts[0].matches, ['https://gemini.google.com/*']);
  assert.doesNotMatch(JSON.stringify(manifest), /<all_urls>|cookies|webRequest/);
});

test('content script is hard-gated on the #agy-out= hash and supports model switching', () => {
  const source = fs.readFileSync(path.join(extensionDir, 'content.js'), 'utf8');

  const guardIndex = source.indexOf("startsWith('#agy-out=')");
  assert.ok(guardIndex > 0, 'the isolation guard must be present');

  const guardLineEnd = source.indexOf('\n', guardIndex);
  const guardLine = source.slice(source.lastIndexOf('\n', guardIndex) + 1, guardLineEnd);
  assert.match(guardLine, /return;/, 'the guard must bail out immediately');

  // The guard must run before any DOM interaction helper is defined.
  const firstDomUse = source.indexOf('document.querySelector');
  assert.ok(guardIndex < firstDomUse, 'isolation must precede any DOM access');

  // The same isolation check is re-asserted when a command message arrives.
  const messageGuard = source.indexOf("if (!window.location.hash.startsWith('#agy-out=')) return false;");
  assert.ok(messageGuard > firstDomUse, 'message-time isolation re-check must exist');

  // Model switching runs inside the guarded script before prompt injection.
  const switchFnIdx = source.indexOf('async function selectModelIfRequested');
  const switchCallIdx = source.indexOf('await selectModelIfRequested(message.model)');
  const insertCallIdx = source.indexOf('insertText(editor, prompt)');
  assert.ok(switchFnIdx > guardIndex, 'model switcher must live inside the #agy-out= guard');
  assert.ok(switchCallIdx > 0 && switchCallIdx < insertCallIdx, 'model switching must happen before insertText');

  assert.match(source, /execCommand\('insertText'/);
  assert.match(source, /chrome\.runtime\.onMessage/);
  assert.match(source, /MIN_IMAGE_EDGE_PX\s*=\s*256/);
  assert.ok(source.includes('https?:\\/\\/'), 'only http(s) images may be downloaded');
  assert.doesNotMatch(source, /document\.cookie/);
  assert.doesNotMatch(source, /toDataURL/);
  assert.match(source, /^\/\/ SPDX-License-Identifier: GPL-3\.0-or-later/);
});

test('background worker persists imagery via chrome.downloads, forwards model, and only returns localPath', () => {
  const source = fs.readFileSync(path.join(extensionDir, 'background.js'), 'utf8');

  assert.match(source, /const HUB_HOST = '127\.0\.0\.1'/);
  assert.match(source, /ws:\/\/\$\{HUB_HOST\}/);
  assert.match(source, /\?token=\$\{encodeURIComponent\(token\)\}/);
  assert.match(source, /#agy-out=/);
  assert.match(source, /chrome\.downloads\.download/);
  assert.match(source, /chrome\.downloads\.onChanged/);
  assert.match(source, /chrome\.downloads\.search/);
  assert.match(source, /localPath/);
  assert.match(source, /IMAGE_BASE64_FORBIDDEN/);
  assert.match(source, /\.\.\.\(model \? \{ model \} : \{\}\)/);
  assert.doesNotMatch(source, /document\.cookie/);
  assert.doesNotMatch(source, /toDataURL/);
  assert.match(source, /^\/\/ SPDX-License-Identifier: GPL-3\.0-or-later/);

  // Managed-tab lookup must key off the hash and never fall back to a bare Gemini tab.
  assert.match(source, /TAB_HASH_PREFIX\s*=\s*'#agy-out='/);
  const ensureTabBlock = source.slice(source.indexOf('async function ensureSessionTab'));
  assert.match(ensureTabBlock.slice(0, 4_800), /expectedHash/);
  assert.match(ensureTabBlock.slice(0, 4_800), /tabUrl\.slice\(hashIndex\) !== expectedHash/);
  assert.match(ensureTabBlock.slice(0, 4_800), /chrome\.tabs\.create/);
});

test('every new source file carries the SPDX header and upstream attribution', () => {
  const files = [
    path.join(repoRoot, 'mcp', 'src', 'outbound-gemini', 'ws-hub.js'),
    path.join(repoRoot, 'mcp', 'src', 'outbound-gemini', 'coordinator.js'),
    path.join(extensionDir, 'background.js'),
    path.join(extensionDir, 'content.js')
  ];

  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    const lines = source.split(/\r?\n/);
    assert.equal(lines[0], '// SPDX-License-Identifier: GPL-3.0-or-later', `${file} is missing the SPDX header`);
    assert.match(lines[1], /Upstream copyright \(C\) 2026 Eyad \/ Trignod\.ai; MarkDonish \(agy-gemini-mcp\)\. See NOTICE\./);
    assert.match(lines[2], /Modified 2026-12-10 for agy-gemini-duplex:/);
  }
});

/* ------------------------------------------------------------------ *
 * 8. Channel 1 reply fidelity — newline-preserving Markdown extraction
 * ------------------------------------------------------------------ */

/** @param {any} node */
function fakeTextContent(node) {
  if (!node) return '';
  if (node.nodeType === 3) return node.nodeValue || '';
  let out = '';
  for (const child of node.childNodes || []) out += fakeTextContent(child);
  return out;
}

/**
 * @param {string} value
 * @returns {any}
 */
function fakeText(value) {
  return { nodeType: 3, nodeValue: value, parentNode: null };
}

/**
 * Build a minimal DOM node the content script's serializer can walk.
 * @param {string} tag
 * @param {{ class?: string, attrs?: Record<string, string> }} [options]
 * @param {Array<any | string>} [children]
 * @returns {any}
 */
function fakeEl(tag, options = {}, children = []) {
  const attrs = { ...(options.attrs || {}) };
  if (options.class) attrs.class = options.class;
  const node = {
    nodeType: 1,
    tagName: String(tag).toUpperCase(),
    attrs,
    childNodes: [],
    parentNode: null,
    getAttribute(/** @type {string} */ name) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
    }
  };
  Object.defineProperty(node, 'className', {
    get() {
      return this.attrs.class || '';
    }
  });
  Object.defineProperty(node, 'textContent', {
    get() {
      return fakeTextContent(this);
    }
  });
  for (const child of children) {
    const childNode = typeof child === 'string' ? fakeText(child) : child;
    childNode.parentNode = node;
    node.childNodes.push(childNode);
  }
  return node;
}

/**
 * Load `content.js` inside a throwaway VM context (no jsdom, zero dependencies) and return the
 * pure helpers it publishes on the isolated-world `window`.
 * @returns {any}
 */
function loadContentScriptHooks() {
  const source = fs.readFileSync(path.join(extensionDir, 'content.js'), 'utf8');
  const window = {
    location: {
      hash: '#agy-out=unit-suite',
      hostname: 'gemini.google.com',
      href: 'https://gemini.google.com/app#agy-out=unit-suite',
      pathname: '/app',
      search: ''
    },
    history: { state: null, replaceState() {} },
    getSelection: () => null
  };
  const sandbox = {
    window,
    document: {
      querySelectorAll: () => [],
      querySelector: () => null,
      createElement: () => ({ style: {}, attachShadow: () => ({ append() {} }), append() {} }),
      documentElement: { append() {} },
      addEventListener() {},
      dispatchEvent() {}
    },
    chrome: {
      runtime: { onMessage: { addListener() {} }, sendMessage: async () => ({ ok: true }) }
    },
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    Element: class Element {},
    KeyboardEvent: class KeyboardEvent {},
    InputEvent: class InputEvent {},
    Event: class Event {},
    console
  };
  sandbox.globalThis = sandbox;
  vm.runInContext(source, vm.createContext(sandbox), { filename: 'content.js' });
  return window.__agyDuplexTestHooks;
}

test('content script keeps code blocks, lists and tables as newline-faithful Markdown', () => {
  const hooks = loadContentScriptHooks();
  assert.ok(hooks, 'content.js must publish the zero-dependency unit-test hooks');

  const tree = fakeEl('message-content', {}, [
    fakeEl('model-thoughts', {}, ['internal reasoning that must never leak']),
    fakeEl('p', {}, ['Here is the plan:']),
    fakeEl('ol', {}, [fakeEl('li', {}, ['step one']), fakeEl('li', {}, ['step two'])]),
    fakeEl('pre', {}, [fakeEl('code', { class: 'language-js' }, ['const a = 1;\nif (a) {\n  run(a);\n}\n'])]),
    fakeEl('table', {}, [
      fakeEl('tr', {}, [fakeEl('th', {}, ['Name']), fakeEl('th', {}, ['Value'])]),
      fakeEl('tr', {}, [fakeEl('td', {}, ['alpha']), fakeEl('td', {}, ['1'])]),
      fakeEl('tr', {}, [fakeEl('td', {}, ['beta']), fakeEl('td', {}, ['2'])])
    ]),
    fakeEl('citation-marker', {}, ['[1]']),
    fakeEl('source-footnote', {}, ['source: internal wiki']),
    fakeEl('message-actions', {}, [fakeEl('button', {}, ['Copy'])]),
    fakeEl('div', { class: 'mat-icon' }, ['thumb_up']),
    fakeEl('p', {}, ['All done.'])
  ]);

  const markdown = hooks.serializeMarkdown(tree);

  // Newlines survive: the previous `\s+` -> ' ' flattening is gone.
  assert.ok(markdown.includes('\n'), 'the reply must not be flattened onto one line');
  assert.doesNotMatch(markdown, /const a = 1; if \(a\)/, 'code lines must not be joined with spaces');
  assert.match(markdown, /```js\nconst a = 1;\nif \(a\) \{\n {2}run\(a\);\n\}\n```/);

  // Ordered list and table structure are preserved.
  assert.match(markdown, /^1\. step one\n2\. step two$/m);
  assert.match(markdown, /\| Name \| Value \|\n\| --- \| --- \|\n\| alpha \| 1 \|\n\| beta \| 2 \|/);

  // Reasoning, action bar, icon glyphs, citation chips and footnotes never leak.
  for (const noise of ['internal reasoning', 'Copy', 'thumb_up', '[1]', 'source: internal wiki']) {
    assert.ok(!markdown.includes(noise), `noise node leaked into the reply: ${noise}`);
  }

  // Paragraph boundaries stay separated by exactly one blank line.
  assert.match(markdown, /^Here is the plan:$/m);
  assert.match(markdown, /^All done\.$/m);
  assert.match(markdown, /Here is the plan:\n\n1\. step one/);
});

test('content script filters MODEL-THOUGHTS / MESSAGE-ACTIONS / MAT-ICON case-insensitively', () => {
  const hooks = loadContentScriptHooks();
  const tree = fakeEl('MESSAGE-CONTENT', {}, [
    fakeEl('MODEL-THOUGHTS', {}, ['reasoning']),
    fakeEl('MESSAGE-ACTIONS', {}, [fakeEl('BUTTON', {}, ['Copy response'])]),
    fakeEl('MAT-ICON', {}, ['content_copy']),
    fakeEl('p', {}, ['answer body'])
  ]);

  const markdown = hooks.serializeMarkdown(tree);
  assert.equal(markdown, 'answer body');
  assert.equal(hooks.isNoiseNode(fakeEl('model-thoughts', {}, ['x']), null), true);
});

test('content script only collapses 3+ blank lines and trailing spaces outside fences', () => {
  const hooks = loadContentScriptHooks();

  assert.equal(hooks.normalizeReplyMarkdown('a  \n\n\n\n\nb   '), 'a\n\nb');
  assert.equal(hooks.normalizeReplyMarkdown('one\n\ntwo'), 'one\n\ntwo', 'a single blank line is preserved');

  const fenced = '```\na\n\n\n\nb\n```';
  assert.equal(hooks.normalizeReplyMarkdown(fenced), fenced, 'blank lines inside a fence are significant');

  const nested = fakeEl('message-content', {}, [
    fakeEl('div', {}, [fakeEl('div', {}, [fakeEl('p', {}, ['nested paragraph'])])]),
    fakeEl('p', {}, ['   ']),
    fakeEl('p', {}, ['second paragraph'])
  ]);
  assert.equal(hooks.serializeMarkdown(nested), 'nested paragraph\n\nsecond paragraph');
});

test('content script uses dynamic completion windows and early-exits with SEND_NOT_DETECTED', () => {
  const source = fs.readFileSync(path.join(extensionDir, 'content.js'), 'utf8');

  assert.match(source, /const STREAM_SETTLE_MS_WITH_ACTIONS = 1_000;/);
  assert.match(source, /const STREAM_SETTLE_MS_NO_ACTIONS = 2_200;/);
  assert.match(source, /const SEND_DETECT_DELAY_MS = 18_000;/);
  assert.match(source, /const settleWindow = hasAction \? STREAM_SETTLE_MS_WITH_ACTIONS : STREAM_SETTLE_MS_NO_ACTIONS;/);
  assert.match(source, /contentError\(\s*'SEND_NOT_DETECTED'/);
  assert.doesNotMatch(source, /COMPLETION_TIMEOUT_MS/, 'the hard-coded completion timeout must be gone');
  assert.doesNotMatch(source, /normalize\(node\.innerText/, 'reply extraction must not flatten whitespace');

  const hooks = loadContentScriptHooks();
  assert.equal(hooks.DEFAULT_TIMEOUT_MS, 180_000);
  assert.equal(hooks.resolveTimeoutBudget(45_000), 45_000);
  assert.equal(hooks.resolveTimeoutBudget('2500'), 2_500);
  assert.equal(hooks.resolveTimeoutBudget(undefined), 180_000);
  assert.equal(hooks.resolveTimeoutBudget(0), 180_000);
  assert.equal(hooks.resolveTimeoutBudget(Number.NaN), 180_000);
  assert.equal(hooks.resolveTimeoutBudget(null, 150_000), 150_000);
});

/* ------------------------------------------------------------------ *
 * 9. Unified three-layer timeout + tab recycling metadata
 * ------------------------------------------------------------------ */

test('coordinator forwards its unified timeoutMs into the extension frame', async (t) => {
  const { hub, info, sockets } = await startHub(t);
  const socket = await connectClient(hub, info, sockets, 'timeout-session');

  /** @type {any[]} */
  const received = [];
  socket.addEventListener('message', (event) => {
    try {
      received.push(JSON.parse(String(event.data)));
    } catch {
      /* ignore */
    }
  });
  autoReply(socket, { text: 'ok' });

  const coordinator = new OutboundGeminiCoordinator({
    config: { sendMode: 'review' },
    transport: hub.createTransport()
  });

  const explicit = await coordinator.ask({ prompt: 'first', sessionKey: 'timeout-session', timeoutMs: 45_000 });
  assert.equal(explicit.ok, true);
  assert.equal(explicit.timeoutMs, 45_000);

  const fallback = await coordinator.ask({ prompt: 'second', sessionKey: 'timeout-session' });
  assert.equal(fallback.timeoutMs, DEFAULT_OUTBOUND_TIMEOUT_MS);
  assert.equal(DEFAULT_OUTBOUND_TIMEOUT_MS, 180_000, 'the three layers share one baseline');

  const frames = received.filter((message) => message.type === 'prompt');
  assert.equal(frames.length, 2);
  assert.equal(frames[0].timeoutMs, 45_000, 'the explicit budget must reach the extension payload');
  assert.equal(frames[1].timeoutMs, DEFAULT_OUTBOUND_TIMEOUT_MS, 'the default budget must be explicit, not implicit');
  assert.equal(hub.requestTimeoutMs, DEFAULT_OUTBOUND_TIMEOUT_MS);
});

test('background worker forwards timeoutMs and reports tabRecycled metadata', () => {
  const source = fs.readFileSync(path.join(extensionDir, 'background.js'), 'utf8');

  assert.match(source, /const DEFAULT_COMMAND_TIMEOUT_MS = 180_000;/);
  assert.match(source, /const COMMAND_TIMEOUT_MARGIN_MS = 20_000;/);
  assert.match(source, /function resolveCommandTimeout/);
  assert.match(source, /const requestedTimeout = Number\(message\.timeoutMs\);/);
  assert.match(source, /\.\.\.\(timeoutMs \? \{ timeoutMs \} : \{\}\)/);
  assert.match(source, /function sendTabCommand\(tabId, payload, timeoutMs\)/);
  assert.match(source, /const watchdogMs = resolveCommandTimeout\(timeoutMs\);/);
  assert.doesNotMatch(source, /COMMAND_TIMEOUT_MS = 540_000/, 'the split hard-coded timeout must be gone');

  // Recycling metadata must be produced and surfaced in the result frame.
  assert.match(source, /tabRecycled: true, previousSessionKey/);
  assert.match(source, /previousSessionKey: tabRecycled \? previousSessionKey : null/);
  assert.match(source, /function imageTabMeta/);

  // Guard rails: never recycle a generating tab, never touch a non-managed tab.
  assert.match(source, /busyTabIds\.has\(tab\.id\)/);
  assert.match(source, /tabUrl\.includes\(TAB_HASH_PREFIX\)/);
  assert.match(source, /if \(tabUrl\.slice\(hashIndex\) !== expectedHash\) continue;/);
});

test('tab recycling metadata travels from the extension frame to the coordinator result', async (t) => {
  const { hub, info, sockets } = await startHub(t);
  const socket = await connectClient(hub, info, sockets, 'recycle-session');
  replyWith(socket, { ok: true, text: 'fresh tab', tabRecycled: true, previousSessionKey: 'old-session' });

  const coordinator = new OutboundGeminiCoordinator({
    config: { sendMode: 'review' },
    transport: hub.createTransport()
  });

  const result = await coordinator.ask({ prompt: 'hello', sessionKey: 'recycle-session' });
  assert.equal(result.ok, true);
  assert.equal(result.text, 'fresh tab');
  assert.equal(result.tabRecycled, true);
  assert.equal(result.previousSessionKey, 'old-session');

  const plain = new OutboundGeminiCoordinator({
    config: { sendMode: 'review' },
    transport: {
      async dispatchPrompt() {
        return { ok: true, text: 'same tab' };
      },
      status: () => ({ available: true })
    }
  });
  const clean = await plain.ask({ prompt: 'hello' });
  assert.equal(clean.tabRecycled, undefined, 'no recycling means no metadata');
  assert.equal(clean.previousSessionKey, undefined);
});

test('rules and skill documents cover breaker recovery, workspace_root and soft routing', () => {
  const docs = [
    ['rules/AGENTS.md', fs.readFileSync(path.join(repoRoot, 'rules', 'AGENTS.md'), 'utf8')],
    ['skills/duplex-ask/SKILL.md', fs.readFileSync(path.join(repoRoot, 'skills', 'duplex-ask', 'SKILL.md'), 'utf8')]
  ];

  for (const [label, doc] of docs) {
    assert.match(doc, /duplex_gemini_status\(\{ resume: true \}\)/, `${label} must name the single recovery entry`);
    assert.match(doc, /workspace_root/, `${label} must recommend passing workspace_root`);
    assert.match(doc, /duplex_gemini_ask/);
    assert.match(doc, /CAPTCHA_DETECTED/);
    assert.match(doc, /LOGIN_REQUIRED/);
    assert.match(doc, /MANUAL_ACTION_REQUIRED/);
    assert.match(doc, /Second Opinion/i, `${label} must describe the read-only Second Opinion routing`);
    assert.match(doc, /脱敏|desensiti/i, `${label} must keep the desensitization red line`);
  }

  const rules = docs[0][1];
  assert.match(rules, /Three-Channel Isolation/, 'the three-channel isolation section must survive');
  assert.match(rules, /Never attempt to automate login flows/);
  assert.match(rules, /local Agent/i, 'local edits/commands/tests must stay local');
});

