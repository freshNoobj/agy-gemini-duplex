// SPDX-License-Identifier: GPL-3.0-or-later
// Upstream MIT attribution: Copyright (c) 2026 Sword-New-New (Gemini-Bridge). See LICENSES/MIT-Gemini-Bridge.txt and NOTICE.
// Channel 3 inbound unit + integration tests: approval engine, loopback remote MCP, Native Messaging host, MV3 extension.
// @ts-check

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  ApprovalEngine,
  buildUnifiedDiff,
  extractCommandPrefix,
  normalizeExecutableName
} from '../mcp/src/inbound/approval-engine.js';
import { InboundRemoteMcpServer } from '../mcp/src/inbound/remote-mcp.js';
import {
  InboundNativeHostBridge,
  encodeNativeMessage
} from '../mcp/src/inbound/native-host.js';
import { WorkspaceLockBroker, canonicalizeProjectPath } from '../mcp/src/core/lock-broker.js';
import {
  QuickTunnelManager,
  buildNginxSiteConfig,
  listLocalSshHosts,
  openLocalSshTerminal
} from '../mcp/src/inbound/tunnel.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXTENSION_DIR = path.join(REPO_ROOT, 'extensions', 'inbound-approval-mv3');
const INBOUND_SRC_DIR = path.join(REPO_ROOT, 'mcp', 'src', 'inbound');

/** Wait until an event listener has fired once. */
function onceEvent(emitter, event) {
  return new Promise((resolve) => emitter.once(event, resolve));
}

/**
 * Read Native Messaging v1 frames from a stream and let tests await a matching
 * frame without racing the 4-byte LE uint32 header.
 */
class NativeFrameReader {
  /** @param {NodeJS.ReadableStream} stream */
  constructor(stream) {
    /** @type {Buffer} */
    this.buffer = Buffer.alloc(0);
    /** @type {any[]} */
    this.frames = [];
    /** @type {Array<{ predicate: (frame: any) => boolean, resolve: (frame: any) => void, timer: NodeJS.Timeout }>} */
    this.waiters = [];
    stream.on('data', (chunk) => {
      this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);
      this.#drain();
    });
  }

  #drain() {
    for (;;) {
      if (this.buffer.length < 4) break;
      const length = this.buffer.readUInt32LE(0);
      assert.ok(length > 0 && length <= 1024 * 1024, 'native frame length must be bounded');
      if (this.buffer.length < 4 + length) break;
      const payload = this.buffer.subarray(4, 4 + length).toString('utf8');
      this.buffer = this.buffer.subarray(4 + length);
      this.frames.push(JSON.parse(payload));
    }
    this.#flush();
  }

  #flush() {
    for (const waiter of [...this.waiters]) {
      const index = this.frames.findIndex(waiter.predicate);
      if (index === -1) continue;
      const [frame] = this.frames.splice(index, 1);
      clearTimeout(waiter.timer);
      const waiterIndex = this.waiters.indexOf(waiter);
      if (waiterIndex !== -1) this.waiters.splice(waiterIndex, 1);
      waiter.resolve(frame);
    }
  }

  /**
   * @param {(frame: any) => boolean} predicate
   * @param {number} [timeoutMs]
   * @returns {Promise<any>}
   */
  waitFor(predicate, timeoutMs = 8000) {
    const existing = this.frames.findIndex(predicate);
    if (existing !== -1) {
      const [frame] = this.frames.splice(existing, 1);
      return Promise.resolve(frame);
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        predicate,
        resolve,
        timer: /** @type {NodeJS.Timeout} */ (null)
      };
      waiter.timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index !== -1) this.waiters.splice(index, 1);
        reject(new Error(`Timed out waiting for native frame; buffered=${JSON.stringify(this.frames)}`));
      }, timeoutMs);
      if (typeof waiter.timer.unref === 'function') waiter.timer.unref();
      this.waiters.push(waiter);
    });
  }
}

let nextRpcId = 1;

/**
 * @param {string} baseUrl
 * @param {string} mcpPath
 * @param {string} name
 * @param {Record<string, any>} args
 */
async function callTool(baseUrl, mcpPath, name, args) {
  const response = await fetch(`${baseUrl}${mcpPath}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: `test-${nextRpcId++}`,
      method: 'tools/call',
      params: { name, arguments: args }
    })
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.ok(body.result, `expected a JSON-RPC result, got ${JSON.stringify(body)}`);
  return {
    structured: body.result.structuredContent,
    isError: body.result.isError,
    body
  };
}

test('extractCommandPrefix classifies safe, composite, and high-risk commands', () => {
  assert.deepEqual(extractCommandPrefix('git status'), { prefix: 'git', risk: 'normal' });
  assert.deepEqual(extractCommandPrefix('echo hi'), { prefix: 'echo', risk: 'normal' });
  assert.deepEqual(extractCommandPrefix('cat notes.txt'), { prefix: 'cat', risk: 'normal' });

  for (const command of ['npm test && rm -rf /', 'echo hi | cat', 'echo $(whoami)']) {
    const result = extractCommandPrefix(command);
    assert.equal(result.prefix, null, `${command} must not yield a shareable prefix`);
    assert.equal(result.reason, 'shell_metacharacters');
  }

  const highRiskCommands = [
    'rm -rf /',
    'powershell -NoProfile',
    'curl https://example.com',
    'sudo apt install',
    'npm test',
    'pnpm install',
    'yarn build',
    'bun run dev',
    'make build',
    'docker run alpine',
    'kubectl get pods',
    'ssh host ls',
    'scp report.txt host:/tmp',
    'wmic process list',
    'mshta vbscript:msgbox(1)',
    'certutil -decode a b',
    'bitsadmin /transfer job https://example.com/a b',
    'rundll32 shell32.dll,Control_RunDLL',
    'wscript script.js',
    'cscript script.js',
    'java -jar app.jar',
    'dotnet run',
    'zsh -c whoami',
    'ksh -c whoami',
    'fish -c whoami'
  ];
  for (const command of highRiskCommands) {
    const result = extractCommandPrefix(command);
    assert.equal(result.prefix, null, `${command} must not yield a prefix`);
    assert.equal(result.risk, 'high', `${command} must be high risk`);
    assert.match(String(result.reason), /^high_risk_executable:/, `${command} must name a high-risk executable`);
  }
});

test('normalizeExecutableName maps versioned runtimes and paths onto their base executable', () => {
  /** @type {Array<[string, string]>} */
  const cases = [
    ['python3', 'python'],
    ['python3.12', 'python'],
    ['python312', 'python'],
    ['node22', 'node'],
    ['node20.11', 'node'],
    ['php8.3', 'php'],
    ['ruby3.2', 'ruby'],
    ['perl5.38', 'perl'],
    ['java21', 'java'],
    ['pwsh7', 'pwsh'],
    ['bash5', 'bash'],
    ['golden-tool', 'golden-tool'],
    ['7z', '7z']
  ];
  for (const [input, expected] of cases) {
    assert.equal(normalizeExecutableName(input), expected, `${input} must normalize to ${expected}`);
  }

  // Paths, Windows script suffixes, and version suffixes are all stripped.
  assert.equal(normalizeExecutableName('/usr/bin/python3.12'), 'python');
  assert.equal(normalizeExecutableName('C:/Tools/node20.11.exe'), 'node');
  assert.equal(normalizeExecutableName('npm.cmd'), 'npm');
  assert.equal(normalizeExecutableName('  '), '');

  // A versioned runtime can never be shareable, no matter how it is spelled.
  for (const command of ['python3.12 setup.py install', 'python312 -c print(1)', 'node22 index.js', 'node20.11 -v']) {
    const result = extractCommandPrefix(command);
    assert.equal(result.prefix, null, `${command} must not yield a prefix`);
    assert.equal(result.risk, 'high', `${command} must be high risk`);
  }
  assert.equal(extractCommandPrefix('/usr/bin/python3.12 -V').risk, 'high');
});

test('buildUnifiedDiff emits unified headers, hunk markers, and accurate counts', () => {
  const oldText = 'alpha\nbeta\ngamma\n';
  const newText = 'alpha\nBETA\ngamma\ndelta\n';
  const result = buildUnifiedDiff(oldText, newText, 'src/app.js');

  assert.equal(result.added, 2);
  assert.equal(result.removed, 1);
  assert.match(result.diff, /^--- a\/src\/app\.js$/m);
  assert.match(result.diff, /^\+\+\+ b\/src\/app\.js$/m);
  assert.match(result.diff, /^@@ -\d+,\d+ \+\d+,\d+ @@$/m);
  assert.match(result.diff, /^-beta$/m);
  assert.match(result.diff, /^\+BETA$/m);
  assert.match(result.diff, /^\+delta$/m);
  assert.match(result.diff, /^ alpha$/m);

  assert.deepEqual(buildUnifiedDiff('same\n', 'same\n', 'same.txt'), { diff: '', added: 0, removed: 0 });
});

test('ApprovalEngine write_file tickets reject allow_similar and deny resolves approved:false', async () => {
  const engine = new ApprovalEngine();
  const projectPath = path.join(os.tmpdir(), 'agy-inbound-write-unit');

  const ticketSeen = onceEvent(engine, 'ticket');
  const pending = engine.requestApproval({
    kind: 'write_file',
    projectPath,
    filePath: 'src/app.js',
    diff: '--- a/src/app.js\n+++ b/src/app.js\n@@ -1 +1 @@\n-old\n+new\n',
    summary: 'Write src/app.js'
  });
  const ticket = await ticketSeen;

  assert.deepEqual(ticket.allowOptions, ['allow_once', 'deny']);
  assert.equal(ticket.status, 'pending');
  assert.equal(engine.listPending().length, 1);

  assert.throws(
    () => engine.decide({ ticketId: ticket.id, decision: 'allow_similar' }),
    (error) => /** @type {any} */ (error).code === 'DECISION_NOT_ALLOWED'
  );
  assert.equal(engine.listPending().length, 1, 'a rejected decision must not resolve the ticket');

  engine.decide({ ticketId: ticket.id, decision: 'deny' });
  const result = await pending;
  assert.equal(result.approved, false);
  assert.equal(result.decision, 'deny');
  assert.equal(result.ticket.status, 'denied');
  assert.equal(engine.listPending().length, 0);
  assert.deepEqual(engine.listHistory(1)[0].decision, 'deny');
});

test('ApprovalEngine defaults to a 45s approval wall and resolves timeouts with APPROVAL_TIMEOUT', async () => {
  // The default budget must land just under the common 60s Remote MCP request wall.
  const engine = new ApprovalEngine();
  assert.equal(engine.defaultTimeoutMs, 45_000);
  assert.equal(engine.timeoutMs, 45_000);

  // Env override applies to engines created afterwards; the constructor option
  // still wins, and a bogus env value never leaks into setTimeout.
  const previousEnv = process.env.DUPLEX_APPROVAL_TIMEOUT_MS;
  try {
    process.env.DUPLEX_APPROVAL_TIMEOUT_MS = '1500';
    assert.equal(new ApprovalEngine().defaultTimeoutMs, 1_500);
    assert.equal(new ApprovalEngine({ timeoutMs: 2_000 }).defaultTimeoutMs, 2_000, 'explicit option beats env');
    process.env.DUPLEX_APPROVAL_TIMEOUT_MS = 'not-a-number';
    assert.equal(new ApprovalEngine().defaultTimeoutMs, 45_000, 'a bogus env value falls back to the default');
  } finally {
    if (previousEnv === undefined) delete process.env.DUPLEX_APPROVAL_TIMEOUT_MS;
    else process.env.DUPLEX_APPROVAL_TIMEOUT_MS = previousEnv;
  }

  const projectPath = path.join(os.tmpdir(), 'agy-inbound-timeout-unit');
  const ticketSeen = onceEvent(engine, 'ticket');
  const pending = engine.requestApproval({
    kind: 'write_file',
    projectPath,
    filePath: 'src/timeout.js',
    diff: '--- a/src/timeout.js\n+++ b/src/timeout.js\n@@ -1 +1 @@\n-old\n+new\n',
    summary: 'Write src/timeout.js',
    timeoutMs: 30
  });
  const ticket = await ticketSeen;
  assert.equal(ticket.status, 'pending');

  // The engine unrefs its own timer, so hold the loop open while awaiting expiry.
  const keepAlive = setTimeout(() => {}, 10_000);
  /** @type {any} */
  let result;
  try {
    result = await pending;
  } finally {
    clearTimeout(keepAlive);
  }

  assert.equal(result.approved, false, 'a timeout must never approve');
  assert.equal(result.decision, 'expired');
  assert.equal(result.code, 'APPROVAL_TIMEOUT');
  assert.equal(result.reason, 'approval_timeout');
  assert.equal(result.timedOut, true);
  assert.equal(result.timeoutMs, 30);
  assert.equal(result.autoApproved, false);
  assert.equal(result.ticket.status, 'expired');
  assert.equal(result.ticket.code, 'APPROVAL_TIMEOUT');
  assert.equal(engine.listPending().length, 0, 'an expired ticket leaves the pending list');
  const history = engine.listHistory(1)[0];
  assert.equal(history.status, 'expired');
  assert.equal(history.code, 'APPROVAL_TIMEOUT', 'history must carry the structured timeout code');
  assert.throws(
    () => engine.decide({ ticketId: ticket.id, decision: 'allow_once' }),
    (error) => /** @type {any} */ (error).code === 'APPROVAL_ALREADY_DECIDED',
    'a ticket that already timed out can no longer be decided'
  );
});

test('ApprovalEngine caches allow_similar prefixes per project and auto-approves matches', async () => {
  const engine = new ApprovalEngine();
  const projectPath = path.join(os.tmpdir(), 'agy-inbound-prefix-unit');
  const otherProject = path.join(os.tmpdir(), 'agy-inbound-other-unit');

  const ticketSeen = onceEvent(engine, 'ticket');
  const pending = engine.requestApproval({
    kind: 'run_command',
    projectPath,
    command: 'git status',
    summary: 'Run git status'
  });
  const ticket = await ticketSeen;
  assert.deepEqual(ticket.allowOptions, ['allow_once', 'allow_similar', 'deny']);
  assert.equal(ticket.commandPrefix, 'git');
  assert.equal(ticket.risk, 'normal');

  engine.decide({ ticketId: ticket.id, decision: 'allow_similar' });
  const first = await pending;
  assert.equal(first.approved, true);
  assert.equal(first.decision, 'allow_similar');
  assert.deepEqual(engine.getAllowedPrefixes(projectPath), ['git']);
  assert.deepEqual(engine.getAllowedPrefixes(otherProject), [], 'prefix cache must be project-scoped');

  const auto = await engine.requestApproval({
    kind: 'run_command',
    projectPath,
    command: 'git diff HEAD',
    summary: 'Run git diff HEAD'
  });
  assert.equal(auto.approved, true);
  assert.equal(auto.autoApproved, true);
  assert.equal(auto.prefix, 'git');
  assert.equal(auto.decision, 'allow_similar');
  assert.equal(auto.ticket.status, 'approved');

  // Composite commands and high-risk executables must never ride the cache,
  // even when the cached prefix is `git` itself.
  const compositeSeen = onceEvent(engine, 'ticket');
  const compositePending = engine.requestApproval({
    kind: 'run_command',
    projectPath,
    command: 'git status && rm -rf /'
  });
  const composite = await compositeSeen;
  assert.equal(composite.commandPrefix, null);
  engine.decide({ ticketId: composite.id, decision: 'deny' });
  assert.equal((await compositePending).approved, false);

  const resetSeen = onceEvent(engine, 'ticket');
  const resetPending = engine.requestApproval({
    kind: 'run_command',
    projectPath,
    command: 'git reset --hard HEAD~1'
  });
  const resetTicket = await resetSeen;
  assert.equal(resetTicket.risk, 'high', 'destructive git subcommands stay high risk');
  assert.deepEqual(resetTicket.allowOptions, ['allow_once', 'deny']);
  engine.decide({ ticketId: resetTicket.id, decision: 'deny' });
  assert.equal((await resetPending).approved, false);
});

test('allow_similar prefixes expire after similarPrefixTtlMs and stop auto-approving', async () => {
  let clock = 1_700_000_000_000;
  const engine = new ApprovalEngine({ now: () => clock, similarPrefixTtlMs: 60_000 });
  const projectPath = path.join(os.tmpdir(), 'agy-inbound-ttl-unit');

  const approveSimilar = async (command) => {
    const ticketSeen = onceEvent(engine, 'ticket');
    const pending = engine.requestApproval({ kind: 'run_command', projectPath, command });
    const ticket = await ticketSeen;
    engine.decide({ ticketId: ticket.id, decision: 'allow_similar' });
    const result = await pending;
    assert.equal(result.approved, true);
  };
  await approveSimilar('git status');

  assert.deepEqual(engine.getAllowedPrefixes(projectPath), ['git']);
  const listed = engine.listSimilarPrefixes(projectPath);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].prefix, 'git');
  assert.equal(listed[0].expiresAt, clock + 60_000, 'a cached prefix must carry its expiry timestamp');

  // Still inside the TTL: an equivalent command is auto-approved.
  const fresh = await engine.requestApproval({ kind: 'run_command', projectPath, command: 'git log --oneline' });
  assert.equal(fresh.autoApproved, true);
  assert.equal(fresh.approved, true);

  clock += 60_001;

  // Expired entries are pruned from every read path.
  assert.deepEqual(engine.getAllowedPrefixes(projectPath), [], 'expired prefixes must not be listed');
  assert.deepEqual(engine.listSimilarPrefixes(projectPath), []);

  const expiredSeen = onceEvent(engine, 'ticket');
  const expiredPending = engine.requestApproval({ kind: 'run_command', projectPath, command: 'git log --oneline' });
  const expiredTicket = await expiredSeen;
  assert.equal(expiredTicket.status, 'pending', 'an expired prefix must require a fresh approval');
  assert.equal(expiredTicket.commandPrefix, 'git');
  engine.decide({ ticketId: expiredTicket.id, decision: 'deny' });
  const denied = await expiredPending;
  assert.equal(denied.approved, false);
  assert.equal(denied.autoApproved, false);
});

test('revokeSimilarPrefix revokes one prefix or clears a project and takes effect immediately', async () => {
  const engine = new ApprovalEngine();
  const projectPath = path.join(os.tmpdir(), 'agy-inbound-revoke-unit');
  const otherProject = path.join(os.tmpdir(), 'agy-inbound-revoke-other-unit');

  const approveSimilar = async (command) => {
    const ticketSeen = onceEvent(engine, 'ticket');
    const pending = engine.requestApproval({ kind: 'run_command', projectPath, command });
    const ticket = await ticketSeen;
    engine.decide({ ticketId: ticket.id, decision: 'allow_similar' });
    await pending;
  };
  await approveSimilar('git status');
  await approveSimilar('echo hi');
  assert.deepEqual(engine.getAllowedPrefixes(projectPath), ['echo', 'git']);

  assert.equal(engine.revokeSimilarPrefix(projectPath, 'git'), true);
  assert.deepEqual(engine.getAllowedPrefixes(projectPath), ['echo']);
  assert.equal(engine.revokeSimilarPrefix(projectPath, 'git'), false, 'revoking an absent prefix reports false');
  assert.equal(engine.revokeSimilarPrefix(otherProject, 'git'), false, 'other projects are untouched');

  const revokedSeen = onceEvent(engine, 'ticket');
  const revokedPending = engine.requestApproval({ kind: 'run_command', projectPath, command: 'git show HEAD' });
  const revokedTicket = await revokedSeen;
  assert.equal(revokedTicket.status, 'pending', 'a revoked prefix must stop auto-approving immediately');
  engine.decide({ ticketId: revokedTicket.id, decision: 'deny' });
  await revokedPending;

  // The untouched prefix still auto-approves.
  const stillAuto = await engine.requestApproval({ kind: 'run_command', projectPath, command: 'echo done' });
  assert.equal(stillAuto.autoApproved, true);

  // Wildcard revoke clears the project and reports how many entries were dropped.
  assert.equal(engine.revokeSimilarPrefix(projectPath, '*'), 1);
  assert.deepEqual(engine.listSimilarPrefixes(projectPath), []);
  assert.equal(engine.revokeSimilarPrefix(projectPath, '*'), 0, 'an empty cache reports zero revoked');

  // A revoke event is observable for the control plane / MV3 UI.
  const revokeEvents = [];
  engine.on('similar_prefix_revoked', (payload) => revokeEvents.push(payload));
  await approveSimilar('cat notes.txt');
  assert.equal(engine.revokeSimilarPrefix(projectPath), 1, 'omitting the prefix behaves like the wildcard');
  assert.equal(revokeEvents.length, 1);
  assert.equal(revokeEvents[0].prefix, '*');
  assert.equal(revokeEvents[0].revoked, 1);
});

test('allow_similar cache is bounded per project and evicts the least recently used prefix', async () => {
  let clock = 1_700_000_000_000;
  const engine = new ApprovalEngine({ now: () => clock, maxSimilarPrefixesPerProject: 2 });
  const projectPath = path.join(os.tmpdir(), 'agy-inbound-cap-unit');

  const approveSimilar = async (command) => {
    const ticketSeen = onceEvent(engine, 'ticket');
    const pending = engine.requestApproval({ kind: 'run_command', projectPath, command });
    const ticket = await ticketSeen;
    engine.decide({ ticketId: ticket.id, decision: 'allow_similar' });
    await pending;
  };

  clock += 1_000;
  await approveSimilar('git status');
  clock += 1_000;
  await approveSimilar('echo hi');
  clock += 1_000;
  // Touch `git` so `echo` becomes the least recently used entry.
  const touched = await engine.requestApproval({ kind: 'run_command', projectPath, command: 'git log' });
  assert.equal(touched.autoApproved, true);
  assert.deepEqual(engine.getAllowedPrefixes(projectPath), ['echo', 'git']);

  clock += 1_000;
  await approveSimilar('cat notes.txt');

  assert.equal(engine.listSimilarPrefixes(projectPath).length, 2, 'the cache must stay within the cap');
  assert.deepEqual(engine.getAllowedPrefixes(projectPath), ['cat', 'git'], 'the least recently used prefix is evicted');

  // The evicted prefix prompts again, and denying keeps the cache unchanged.
  const evictedSeen = onceEvent(engine, 'ticket');
  const evictedPending = engine.requestApproval({ kind: 'run_command', projectPath, command: 'echo hi' });
  const evictedTicket = await evictedSeen;
  assert.equal(evictedTicket.status, 'pending');
  engine.decide({ ticketId: evictedTicket.id, decision: 'deny' });
  await evictedPending;
  assert.deepEqual(engine.getAllowedPrefixes(projectPath), ['cat', 'git']);
});

test('InboundRemoteMcpServer is opt-in, auth-gated, traversal-safe, lock-aware, and bridges Native Messaging end to end', { timeout: 45_000 }, async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-inbound-it-'));
  const projectRoot = path.join(tempRoot, 'project');
  fs.mkdirSync(path.join(projectRoot, 'src'), { recursive: true });

  const lockBroker = new WorkspaceLockBroker({ defaultTtlMs: 60_000 });
  const runtimeFilePath = path.join(tempRoot, 'inbound-runtime.json');
  const server = new InboundRemoteMcpServer({
    config: { homeDir: tempRoot, allowedInboundProjects: [projectRoot] },
    lockBroker,
    port: 0,
    runtimeFilePath
  });
  /** @type {InboundNativeHostBridge | null} */
  let bridge = null;

  try {
    // Opt-in: constructing the server must not start it or bind a port.
    assert.equal(server.running, false);
    assert.equal(server.getConnectionInfo().running, false);
    assert.equal(fs.existsSync(runtimeFilePath), false);

    const info = await server.start();
    assert.equal(info.running, true);
    assert.ok(info.port > 0);
    const baseUrl = `http://127.0.0.1:${info.port}`;
    const mcpPath = info.mcpPath;
    assert.match(mcpPath, /^\/mcp\/[0-9a-f]{64}$/);
    assert.ok(fs.existsSync(runtimeFilePath), 'runtime file must be written on start');

    // Discovery / auth surface.
    for (const route of ['/mcp', '/mcp/']) {
      const response = await fetch(`${baseUrl}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}'
      });
      assert.equal(response.status, 404, `${route} must not be an alias for the secret MCP path`);
    }
    const noToken = await fetch(`${baseUrl}/internal/approvals`);
    assert.equal(noToken.status, 401);
    const badToken = await fetch(`${baseUrl}/internal/approvals`, {
      headers: { 'x-duplex-native-token': 'deadbeef' }
    });
    assert.equal(badToken.status, 401);
    const authed = await fetch(`${baseUrl}/internal/approvals`, {
      headers: { 'x-duplex-native-token': server.nativeToken }
    });
    assert.equal(authed.status, 200);
    const authedBody = await authed.json();
    assert.equal(authedBody.ok, true);
    assert.deepEqual(authedBody.data.pending, []);

    // Path traversal: both an outside project and an escaping relative file are rejected.
    const outsideProject = await callTool(baseUrl, mcpPath, 'read_file', {
      project_path: path.join(tempRoot, 'outside-project'),
      file_path: 'secret.txt'
    });
    assert.equal(outsideProject.structured.ok, false);
    assert.equal(outsideProject.structured.code, 'PROJECT_NOT_ALLOWED');

    const outsideFile = await callTool(baseUrl, mcpPath, 'read_file', {
      project_path: projectRoot,
      file_path: '../secret.txt'
    });
    assert.equal(outsideFile.structured.ok, false);
    assert.equal(outsideFile.structured.code, 'PATH_OUTSIDE_PROJECT');

    const outsideWrite = await callTool(baseUrl, mcpPath, 'write_file', {
      project_path: projectRoot,
      file_path: '../escape.txt',
      content: 'must not be written'
    });
    assert.equal(outsideWrite.structured.ok, false);
    assert.equal(outsideWrite.structured.code, 'PATH_OUTSIDE_PROJECT');
    assert.equal(fs.existsSync(path.join(tempRoot, 'escape.txt')), false);

    // Workspace lock conflict: an active agy lease must fail inbound writes/commands immediately.
    const agyLease = lockBroker.acquire({ projectPath: projectRoot, owner: 'agy', channel: 'agy' });
    assert.equal(agyLease.ok, true);
    try {
      const lockedWrite = await callTool(baseUrl, mcpPath, 'write_file', {
        project_path: projectRoot,
        file_path: 'blocked.txt',
        content: 'blocked'
      });
      assert.equal(lockedWrite.structured.ok, false);
      assert.equal(lockedWrite.structured.code, 'WORKSPACE_LOCKED_BY_AGY');
      assert.equal(lockedWrite.structured.conflict.owner, 'agy');

      const lockedRun = await callTool(baseUrl, mcpPath, 'run_command', {
        project_path: projectRoot,
        command: 'git status'
      });
      assert.equal(lockedRun.structured.ok, false);
      assert.equal(lockedRun.structured.code, 'WORKSPACE_LOCKED_BY_AGY');
      assert.equal(server.approvalEngine.listPending().length, 0, 'lock conflicts must not create tickets');
      assert.equal(fs.existsSync(path.join(projectRoot, 'blocked.txt')), false);
    } finally {
      lockBroker.release(agyLease.lease.leaseId);
    }
    assert.equal(lockBroker.listActive().length, 0);

    // End-to-end Native Host <-> Remote MCP over in-memory stdio.
    const input = new PassThrough();
    const output = new PassThrough();
    const frames = new NativeFrameReader(output);
    bridge = new InboundNativeHostBridge({ runtimeFilePath, inputStream: input, outputStream: output });
    await bridge.start();

    const statusFrame = await frames.waitFor((frame) => frame.v === 1 && frame.event === 'status_changed');
    assert.equal(statusFrame.data.running, true);
    assert.equal(statusFrame.data.port, info.port);

    // allow_once: approval_created is pushed, decision is proxied, file lands, lease is released.
    const approvedPath = path.join(projectRoot, 'approved.txt');
    const approvedContent = 'hello from inbound\n';
    const pendingWrite = callTool(baseUrl, mcpPath, 'write_file', {
      project_path: projectRoot,
      file_path: 'approved.txt',
      content: approvedContent,
      summary: 'Approve inbound write'
    });

    const created = await frames.waitFor(
      (frame) => frame.v === 1 && frame.event === 'approval_created' && frame.data?.kind === 'write_file'
    );
    assert.equal(created.data.status, 'pending');
    assert.equal(path.basename(created.data.filePath), 'approved.txt');
    assert.match(created.data.diff, /^\+hello from inbound$/m);

    input.write(
      encodeNativeMessage({
        v: 1,
        id: 'd1',
        op: 'approvals.decide',
        ticketId: created.data.id,
        decision: 'allow_once'
      })
    );
    const allowReply = await frames.waitFor((frame) => frame.id === 'd1');
    assert.equal(allowReply.v, 1);
    assert.equal(allowReply.id, 'd1');
    assert.equal(allowReply.ok, true);
    assert.equal(allowReply.data.status, 'approved');

    const written = await pendingWrite;
    assert.equal(written.structured.ok, true);
    assert.equal(written.structured.code, undefined);
    assert.equal(written.structured.ticketId, created.data.id);
    assert.equal(fs.readFileSync(approvedPath, 'utf8'), approvedContent);
    assert.equal(lockBroker.listActive().length, 0, 'inbound lease must be released after the write');

    // deny: the tool reports APPROVAL_DENIED and leaves the existing file untouched.
    const protectedPath = path.join(projectRoot, 'protected.txt');
    fs.writeFileSync(protectedPath, 'original content\n', 'utf8');
    const pendingDeny = callTool(baseUrl, mcpPath, 'write_file', {
      project_path: projectRoot,
      file_path: 'protected.txt',
      content: 'tampered content\n',
      summary: 'Deny inbound write'
    });

    const createdDeny = await frames.waitFor(
      (frame) =>
        frame.v === 1 &&
        frame.event === 'approval_created' &&
        frame.data?.kind === 'write_file' &&
        path.basename(frame.data?.filePath || '') === 'protected.txt'
    );
    input.write(
      encodeNativeMessage({
        v: 1,
        id: 'd2',
        op: 'approvals.decide',
        ticketId: createdDeny.data.id,
        decision: 'deny'
      })
    );
    const denyReply = await frames.waitFor((frame) => frame.id === 'd2');
    assert.equal(denyReply.v, 1);
    assert.equal(denyReply.ok, true);
    assert.equal(denyReply.data.status, 'denied');

    const denied = await pendingDeny;
    assert.equal(denied.structured.ok, false);
    assert.equal(denied.structured.code, 'APPROVAL_DENIED');
    assert.equal(denied.structured.decision, 'deny');
    assert.equal(denied.structured.ticketId, createdDeny.data.id);
    assert.equal(fs.readFileSync(protectedPath, 'utf8'), 'original content\n');
    assert.equal(lockBroker.listActive().length, 0, 'inbound lease must be released after a denial');
  } finally {
    if (bridge) await bridge.stop().catch(() => {});
    await server.stop().catch(() => {});
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('GET /internal/approvals exposes items mirroring pending for the MV3 extension', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-inbound-items-'));
  const projectRoot = path.join(tempRoot, 'project');
  fs.mkdirSync(projectRoot, { recursive: true });
  const server = new InboundRemoteMcpServer({
    config: { homeDir: tempRoot, allowedInboundProjects: [projectRoot] },
    lockBroker: new WorkspaceLockBroker({ defaultTtlMs: 60_000 }),
    port: 0,
    runtimeFilePath: path.join(tempRoot, 'inbound-runtime.json')
  });
  try {
    const info = await server.start();
    const baseUrl = `http://127.0.0.1:${info.port}`;
    const ticketSeen = onceEvent(server.approvalEngine, 'ticket');
    const pendingWrite = server.approvalEngine.requestApproval({
      kind: 'write_file',
      projectPath: projectRoot,
      filePath: 'src/items.js',
      diff: '--- a/src/items.js\n+++ b/src/items.js\n@@ -1 +1 @@\n-old\n+new\n',
      summary: 'items mirror'
    });
    const ticket = await ticketSeen;

    const response = await fetch(`${baseUrl}/internal/approvals`, {
      headers: { 'x-duplex-native-token': server.nativeToken }
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.ok(Array.isArray(body.data.pending));
    assert.ok(Array.isArray(body.data.items));
    assert.deepEqual(body.data.items, body.data.pending);
    assert.deepEqual(body.data.items.map((item) => item.id), [ticket.id]);
    assert.ok(Array.isArray(body.data.history));
    assert.ok(Array.isArray(body.data.activeLocks));

    server.approvalEngine.decide({ ticketId: ticket.id, decision: 'deny' });
    await pendingWrite;
  } finally {
    await server.stop().catch(() => {});
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('status() hot-reads lang from config.json and broadcastStatus() pushes it over SSE', { timeout: 20_000 }, async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-inbound-lang-'));
  const configPath = path.join(tempRoot, 'config.json');
  const server = new InboundRemoteMcpServer({
    config: { homeDir: tempRoot, allowedInboundProjects: [], lang: 'zh' },
    lockBroker: new WorkspaceLockBroker({ defaultTtlMs: 60_000 }),
    port: 0,
    runtimeFilePath: path.join(tempRoot, 'inbound-runtime.json')
  });
  /** @type {ReadableStreamDefaultReader<Uint8Array> | null} */
  let reader = null;
  try {
    // No config.json yet: fall back to the in-memory config.
    assert.equal(server.status().lang, 'zh');
    fs.writeFileSync(configPath, `${JSON.stringify({ lang: 'en' })}\n`, 'utf8');
    assert.equal(server.status().lang, 'en', 'status() must hot-read lang from config.json');
    // Unknown persisted values fall back to the in-memory config instead of leaking through.
    fs.writeFileSync(configPath, `${JSON.stringify({ lang: 'fr' })}\n`, 'utf8');
    assert.equal(server.status().lang, 'zh');
    fs.writeFileSync(configPath, `${JSON.stringify({ lang: 'en' })}\n`, 'utf8');

    // Stopped server: broadcastStatus() must not throw and must not touch SSE.
    server.broadcastStatus();

    const info = await server.start();
    const eventsResponse = await fetch(`http://127.0.0.1:${info.port}/internal/events`, {
      headers: { 'x-duplex-native-token': server.nativeToken }
    });
    assert.equal(eventsResponse.status, 200);
    assert.ok(eventsResponse.body);
    reader = eventsResponse.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    /** @type {Promise<any> | null} */
    let pendingRead = null;
    const readStatusFrame = async () => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        if (!pendingRead) pendingRead = reader.read();
        const chunk = await Promise.race([
          pendingRead,
          new Promise((resolve) => setTimeout(() => resolve(null), 250))
        ]);
        if (chunk !== null) pendingRead = null;
        if (chunk && chunk.value) buffer += decoder.decode(chunk.value, { stream: true });
        let boundary = buffer.indexOf('\n\n');
        while (boundary !== -1) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const dataLine = frame.split('\n').find((line) => line.startsWith('data: '));
          if (dataLine) {
            const parsed = JSON.parse(dataLine.slice('data: '.length));
            if (parsed && parsed.event === 'status_changed') return parsed;
          }
          boundary = buffer.indexOf('\n\n');
        }
      }
      throw new Error('timed out waiting for a status_changed SSE frame');
    };

    const initial = await readStatusFrame();
    assert.equal(initial.data.lang, 'en', 'SSE snapshot must carry the hot-read lang');

    fs.writeFileSync(configPath, `${JSON.stringify({ lang: 'zh' })}\n`, 'utf8');
    server.broadcastStatus();
    const pushed = await readStatusFrame();
    assert.equal(pushed.data.lang, 'zh', 'broadcastStatus() must push the new lang over SSE');
    assert.equal(pushed.data.running, true);
  } finally {
    if (reader) await reader.cancel().catch(() => {});
    await server.stop().catch(() => {});
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('InboundNativeHostBridge starts without a runtime file and hot-discovers a replaced runtime', { timeout: 30_000 }, async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-inbound-hot-'));
  const projectRoot = path.join(tempRoot, 'project');
  fs.mkdirSync(projectRoot, { recursive: true });
  const runtimeFilePath = path.join(tempRoot, 'inbound-runtime.json');
  const makeServer = () =>
    new InboundRemoteMcpServer({
      config: { homeDir: tempRoot, allowedInboundProjects: [projectRoot] },
      lockBroker: new WorkspaceLockBroker({ defaultTtlMs: 60_000 }),
      port: 0,
      runtimeFilePath: path.join(tempRoot, 'server-ignored.json')
    });
  const first = makeServer();
  const second = makeServer();
  const input = new PassThrough();
  const output = new PassThrough();
  const frames = new NativeFrameReader(output);
  let bridge = null;
  try {
    assert.equal(fs.existsSync(runtimeFilePath), false);
    bridge = new InboundNativeHostBridge({ runtimeFilePath, inputStream: input, outputStream: output });
    await bridge.start();
    assert.equal(bridge.started, true, 'start() must attach stdio even without a runtime file');

    // No runtime file yet: approvals.list fails cleanly instead of crashing the process.
    input.write(encodeNativeMessage({ v: 1, id: 'missing', op: 'approvals.list' }));
    const missingReply = await frames.waitFor((frame) => frame.id === 'missing');
    assert.equal(missingReply.ok, false);
    assert.equal(missingReply.error.code, 'RUNTIME_NOT_FOUND');

    const firstInfo = await first.start();
    fs.writeFileSync(
      runtimeFilePath,
      `${JSON.stringify({ host: '127.0.0.1', port: firstInfo.port, nativeToken: first.nativeToken })}\n`,
      'utf8'
    );
    input.write(encodeNativeMessage({ v: 1, id: 'first', op: 'approvals.list' }));
    const firstReply = await frames.waitFor((frame) => frame.id === 'first');
    assert.equal(firstReply.ok, true);
    assert.deepEqual(firstReply.data.pending, []);
    assert.deepEqual(firstReply.data.items, []);

    // Rotate to a new port + token; the bridge must re-read the runtime file per request.
    const secondInfo = await second.start();
    assert.notEqual(secondInfo.port, firstInfo.port);
    assert.notEqual(second.nativeToken, first.nativeToken);
    fs.writeFileSync(
      runtimeFilePath,
      `${JSON.stringify({ host: '127.0.0.1', port: secondInfo.port, nativeToken: second.nativeToken })}\n`,
      'utf8'
    );
    const ticketSeen = onceEvent(second.approvalEngine, 'ticket');
    const pendingWrite = second.approvalEngine.requestApproval({
      kind: 'write_file',
      projectPath: projectRoot,
      filePath: 'src/hot.js',
      diff: '--- a/src/hot.js\n+++ b/src/hot.js\n@@ -1 +1 @@\n-a\n+b\n',
      summary: 'hot discovery'
    });
    const ticket = await ticketSeen;
    input.write(encodeNativeMessage({ v: 1, id: 'second', op: 'approvals.list' }));
    const secondReply = await frames.waitFor((frame) => frame.id === 'second');
    assert.equal(secondReply.ok, true);
    assert.deepEqual(secondReply.data.items.map((item) => item.id), [ticket.id]);
    second.approvalEngine.decide({ ticketId: ticket.id, decision: 'deny' });
    await pendingWrite;
  } finally {
    if (bridge) await bridge.stop().catch(() => {});
    await first.stop().catch(() => {});
    await second.stop().catch(() => {});
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('MV3 extension manifest and island honor inbound-only isolation and diff/prefix approval UI', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(EXTENSION_DIR, 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.ok(manifest.permissions.includes('nativeMessaging'));
  assert.ok(manifest.host_permissions.includes('https://gemini.google.com/*'));
  assert.equal(manifest.content_scripts[0].matches[0], 'https://gemini.google.com/*');
  assert.equal(manifest.background.service_worker, 'background.js');

  const content = fs.readFileSync(path.join(EXTENSION_DIR, 'content.js'), 'utf8');
  const background = fs.readFileSync(path.join(EXTENSION_DIR, 'background.js'), 'utf8');
  const styles = fs.readFileSync(path.join(EXTENSION_DIR, 'styles.css'), 'utf8');

  // Skip mounting on #agy-out= tabs, and hard-unmount if the hash changes to one.
  assert.match(content, /const OUTBOUND_HASH_PREFIX = '#agy-out=';/);
  assert.match(content, /if \(isOutboundManagedHash\(\)\) return;/);
  assert.match(content, /function onHashChange\(\) \{\s*if \(isOutboundManagedHash\(\)\) teardown\(\);/);

  // Closed shadow root + unified diff lines + command-prefix decision buttons.
  assert.match(content, /attachShadow\(\{ mode: 'closed' \}\)/);
  assert.match(content, /class: 'agd-diff-line'/);
  assert.match(content, /data-kind': diffKind\(line\)/);
  assert.match(content, /actionButton\('Allow Once', 'allow_once'/);
  assert.match(content, /actionButton\('Deny', 'deny'/);
  assert.match(content, /'allow_similar'/);
  assert.match(content, /commandPrefix\(ticket\)/);
  assert.match(styles, /\.agd-btn-deny/);

  // Background worker filters outbound tabs from broadcasts and blocks them as senders.
  assert.match(background, /const OUTBOUND_HASH_PREFIX = '#agy-out=';/);
  assert.match(background, /function isOutboundTabUrl/);
  assert.match(background, /hash\.startsWith\(OUTBOUND_HASH_PREFIX\)/);
  assert.match(background, /!isOutboundTabUrl\(tab\.url\)/);
  assert.match(background, /sender\.tab && isOutboundTabUrl\(sender\.tab\.url\)/);
  assert.match(background, /outbound_tab_blocked/);
  assert.match(background, /isOutboundTabUrl\(url\)\) return;/);
  assert.match(background, /type: 'inbound-unmount'/);
});

test('every Channel 3 JavaScript file carries SPDX GPL-3.0-or-later and Sword-New-New (Gemini-Bridge) attribution', () => {
  const files = [
    path.join(INBOUND_SRC_DIR, 'approval-engine.js'),
    path.join(INBOUND_SRC_DIR, 'remote-mcp.js'),
    path.join(INBOUND_SRC_DIR, 'native-host.js'),
    path.join(EXTENSION_DIR, 'content.js'),
    path.join(EXTENSION_DIR, 'background.js')
  ];
  for (const file of files) {
    const header = fs.readFileSync(file, 'utf8').split(/\r?\n/).slice(0, 4).join('\n');
    assert.match(header, /SPDX-License-Identifier: GPL-3\.0-or-later/, `missing GPL SPDX header in ${file}`);
    assert.match(
      header,
      /Copyright \(c\) 2026 Sword-New-New \(Gemini-Bridge\)/,
      `missing upstream MIT attribution in ${file}`
    );
    assert.match(header, /LICENSES\/MIT-Gemini-Bridge\.txt/, `missing MIT license pointer in ${file}`);
  }

  const styleHeader = fs.readFileSync(path.join(EXTENSION_DIR, 'styles.css'), 'utf8').split(/\r?\n/).slice(0, 4).join('\n');
  assert.match(styleHeader, /SPDX-License-Identifier: GPL-3\.0-or-later/);
  assert.match(styleHeader, /Sword-New-New \(Gemini-Bridge\)/);
});

/** Build a fake cloudflared child process with real PassThrough pipes. */
function createFakeTunnelChild() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.kill = () => {
    child.exitCode = 0;
    child.emit('exit', 0, null);
    return true;
  };
  return child;
}

test('QuickTunnelManager named mode passes TUNNEL_TOKEN via env only, redacts status, and drains pipes', async () => {
  /** @type {Array<{ command: string, args: string[], options: any }>} */
  const spawnCalls = [];
  /** @type {any} */
  let child = null;
  const manager = new QuickTunnelManager({
    spawnImpl: (command, args, options) => {
      spawnCalls.push({ command, args, options });
      child = createFakeTunnelChild();
      return child;
    },
    findExecutable: () => 'C:\\fake\\cloudflared.exe',
    env: { PATH: 'C:\\Windows', EXISTING: 'kept' },
    timeoutMs: 5_000
  });
  const token = 'eyJhIjoiZXhhbXBsZSIsInQiOiJzZWNyZXQifQ==';
  const pending = manager.start({
    port: 8792,
    mode: 'named',
    hostname: 'MCP.Example.com',
    protocol: 'http2',
    token
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(spawnCalls.length, 1);
  const { command, args, options } = spawnCalls[0];
  assert.equal(command, 'C:\\fake\\cloudflared.exe');
  assert.equal(options.shell, false, 'cloudflared must never run through a shell');
  assert.equal(options.env.TUNNEL_TOKEN, token, 'token must travel via child env');
  assert.equal(options.env.EXISTING, 'kept', 'inherited env must be preserved');
  assert.deepEqual(args, ['tunnel', '--no-autoupdate', '--protocol', 'http2', 'run']);
  assert.equal(args.join(' ').includes(token), false, 'argv must never contain the tunnel token');
  assert.doesNotMatch(JSON.stringify(args), /eyJhIjoi/);

  const beforeReady = manager.status();
  assert.equal(beforeReady.running, true);
  assert.equal(beforeReady.mode, 'named');
  assert.equal(beforeReady.originUrl, null);

  child.stdout.write('2026-12-11 INF Registered tunnel connection connIndex=0\n');
  const ready = await pending;
  assert.equal(ready.ok, true);
  assert.equal(ready.mode, 'named');
  assert.equal(ready.originUrl, 'https://mcp.example.com');

  const status = manager.status();
  assert.equal(status.running, true);
  assert.equal(status.mode, 'named');
  assert.equal(status.originUrl, 'https://mcp.example.com');
  const serializedStatus = JSON.stringify(status);
  assert.equal(serializedStatus.includes(token), false, 'status() must never leak the token');
  assert.equal(serializedStatus.includes('eyJhIjoi'), false);
  assert.doesNotMatch(serializedStatus, /token/i);

  // After readiness the supervisors detach their scanners and resume the OS pipes.
  assert.equal(child.stdout.listenerCount('data'), 0);
  assert.equal(child.stderr.listenerCount('data'), 0);
  assert.equal(child.stdout.readableFlowing, true);
  assert.equal(child.stderr.readableFlowing, true);
  child.stdout.write('x'.repeat(256 * 1024));
  child.stderr.write('y'.repeat(256 * 1024));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(child.stdout.readableLength, 0, 'stdout must keep draining after ready');
  assert.equal(child.stderr.readableLength, 0, 'stderr must keep draining after ready');

  await manager.stop();
  assert.equal(manager.status().running, false);
});

test('QuickTunnelManager named mode rejects missing or newline-injected tokens before spawn', async () => {
  let spawned = 0;
  const manager = new QuickTunnelManager({
    spawnImpl: () => {
      spawned += 1;
      return createFakeTunnelChild();
    },
    findExecutable: () => 'C:\\fake\\cloudflared.exe',
    timeoutMs: 1_000
  });
  await assert.rejects(
    () => manager.start({ port: 8792, mode: 'named', hostname: 'mcp.example.com' }),
    (error) => /** @type {any} */ (error).code === 'NAMED_TUNNEL_TOKEN_REQUIRED'
  );
  await assert.rejects(
    () => manager.start({ port: 8792, mode: 'named', hostname: 'mcp.example.com', token: 'abc\ndef' }),
    (error) => /** @type {any} */ (error).code === 'NAMED_TUNNEL_TOKEN_REQUIRED'
  );
  assert.equal(spawned, 0, 'invalid tokens must fail before spawning cloudflared');
});

test('WorkspaceLockBroker canonicalizes Windows . and .. segments before overlap checks', () => {
  assert.equal(canonicalizeProjectPath('C:\\A\\B\\..\\B\\.\\'), 'c:/a/b');
  assert.equal(canonicalizeProjectPath('c:/a/b/../b/sub/..'), 'c:/a/b');

  const broker = new WorkspaceLockBroker();
  const agy = broker.acquire({
    projectPath: 'C:\\Work\\Repo\\src\\..\\src',
    owner: 'agy',
    channel: 'agy-outbound'
  });
  assert.equal(agy.ok, true);
  assert.equal(agy.lease.canonicalPath, 'c:/work/repo/src');

  const conflict = broker.acquire({
    projectPath: 'C:\\work\\repo\\.\\src\\nested',
    owner: 'inbound',
    channel: 'inbound-mcp'
  });
  assert.equal(conflict.ok, false, 'dot/dotdot variants of the same tree must conflict');
  assert.equal(conflict.conflict.leaseId, agy.lease.leaseId);

  const sibling = broker.acquire({
    projectPath: 'C:\\work\\repo\\src-other',
    owner: 'inbound',
    channel: 'inbound-mcp'
  });
  assert.equal(sibling.ok, true, 'a prefix-sharing sibling directory must not conflict');

  const dotted = broker.acquire({
    projectPath: 'C:\\Work\\Repo\\src\\nested\\..\\.\\..\\..\\repo\\other',
    owner: 'agy',
    channel: 'agy-outbound'
  });
  assert.equal(dotted.ok, true);
  assert.equal(dotted.lease.canonicalPath, 'c:/work/repo/other');
});

test('ApprovalEngine marks runtimes, package managers, LOLBins, and destructive git reset/clean as high risk', async () => {
  const engine = new ApprovalEngine();
  const projectPath = path.join(os.tmpdir(), 'agy-inbound-high-risk-unit');
  const commands = [
    'node -e "console.log(1)"',
    'node script.js',
    'python -m http.server 8080',
    'python3 setup.py install',
    'npx create-duplex-app',
    'npm install',
    'npm test',
    'python3.12 setup.py install',
    'node22 index.js',
    'mshta vbscript:msgbox(1)',
    'docker run --rm alpine sh',
    'wmic process list brief',
    'kubectl get pods',
    'ssh build-host ls',
    'zsh -c whoami',
    'git reset --hard HEAD~1',
    'git clean -fdx'
  ];

  for (const command of commands) {
    const ticketSeen = onceEvent(engine, 'ticket');
    const pending = engine.requestApproval({ kind: 'run_command', projectPath, command });
    const ticket = await ticketSeen;
    assert.equal(ticket.risk, 'high', `${command} must be high risk`);
    assert.equal(ticket.commandPrefix, null, `${command} must not yield a shareable prefix`);
    assert.deepEqual(ticket.allowOptions, ['allow_once', 'deny'], `${command} must not allow allow_similar`);
    assert.throws(
      () => engine.decide({ ticketId: ticket.id, decision: 'allow_similar' }),
      (error) => /** @type {any} */ (error).code === 'DECISION_NOT_ALLOWED'
    );
    engine.decide({ ticketId: ticket.id, decision: 'deny' });
    const result = await pending;
    assert.equal(result.approved, false);
  }

  assert.deepEqual(engine.getAllowedPrefixes(projectPath), [], 'high-risk commands must never populate the prefix cache');

  // Read-only git stays eligible for allow_similar.
  assert.deepEqual(extractCommandPrefix('git status'), { prefix: 'git', risk: 'normal' });
  assert.deepEqual(extractCommandPrefix('git diff HEAD'), { prefix: 'git', risk: 'normal' });
});

test('buildNginxSiteConfig emits proxy_buffering off and rejects invalid hostnames', () => {
  const conf = buildNginxSiteConfig({ hostname: 'local.example.com', remotePort: 18080 });
  assert.match(conf, /server_name local\.example\.com;/);
  assert.match(conf, /proxy_pass http:\/\/127\.0\.0\.1:18080;/);
  assert.match(conf, /proxy_buffering off;/);
  assert.match(conf, /ssl_certificate\s+\/etc\/nginx\/ssl\/origin\.pem;/);

  assert.throws(() => buildNginxSiteConfig({ hostname: 'bad host; rm -rf /', remotePort: 18080 }));
});

test('QuickTunnelManager ssh mode spawns argv-only reverse tunnel and exposes customOriginUrl', async () => {
  /** @type {Array<{ cmd: string, args: string[], opts: any }>} */
  const spawned = [];
  const fakeChild = /** @type {any} */ (new EventEmitter());
  fakeChild.stdout = new PassThrough();
  fakeChild.stderr = new PassThrough();
  fakeChild.killed = false;
  fakeChild.kill = () => {
    fakeChild.killed = true;
    fakeChild.emit('exit', 0, 'SIGTERM');
    return true;
  };

  const manager = new QuickTunnelManager({
    sshReadyDelayMs: 30,
    spawnImpl: (cmd, args, opts) => {
      spawned.push({ cmd, args, opts });
      return fakeChild;
    }
  });

  const started = await manager.start({
    port: 8792,
    mode: 'ssh',
    sshHost: 'my-vps',
    sshRemotePort: 18080,
    customOriginUrl: 'https://local.example.com'
  });

  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].cmd, 'ssh');
  assert.equal(spawned[0].opts.shell, false);
  assert.ok(spawned[0].args.includes('-N'));
  assert.ok(spawned[0].args.includes('BatchMode=yes'));
  assert.ok(spawned[0].args.includes('ExitOnForwardFailure=yes'));
  assert.ok(spawned[0].args.includes('127.0.0.1:18080:127.0.0.1:8792'));
  assert.equal(spawned[0].args.at(-1), 'my-vps');
  assert.equal(started.originUrl, 'https://local.example.com');
  assert.equal(manager.status().mode, 'ssh');

  await manager.stop();
  assert.equal(manager.status().running, false);
});

test('listLocalSshHosts parses ~/.ssh/config safely and openLocalSshTerminal rejects invalid hosts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ssh-cfg-'));
  const cfgPath = path.join(dir, 'config');
  fs.writeFileSync(
    cfgPath,
    [
      '# comment line',
      'Host alpha beta # inline comment',
      '  HostName 203.0.113.10',
      '  IdentityFile ~/.ssh/id_ed25519',
      'Host *.wildcard !negated gamma',
      'host DELTA',
      'Host bad;rm-rf'
    ].join('\n'),
    'utf8'
  );
  try {
    const res = listLocalSshHosts({ configPath: cfgPath });
    assert.equal(res.ok, true);
    assert.equal(res.exists, true);
    assert.deepEqual(res.hosts, ['alpha', 'beta', 'gamma', 'DELTA']);

    const bad = openLocalSshTerminal({ sshHost: 'bad;calc' });
    assert.equal(bad.ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Raw HTTP request that keeps the caller's Host header intact (fetch would
 * normalise it), so the loopback-Host gate can be exercised precisely.
 * @param {{ port: number, path: string, method?: string, headers?: Record<string, string> }} options
 * @returns {Promise<{ status: number, body: string }>}
 */
function requestWithHeaders({ port, path: requestPath, method = 'GET', headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: requestPath,
        method,
        // HTTP/1.1 requires Host; default it to loopback so each case only varies
        // the header under test.
        headers: { host: `127.0.0.1:${port}`, ...headers },
        setHost: false
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => resolve({ status: Number(res.statusCode), body }));
      }
    );
    req.on('error', reject);
    req.end();
  });
}

test('InboundNativeHostBridge truncates multi-megabyte diffs instead of rejecting the frame', async () => {
  const output = new PassThrough();
  const frames = new NativeFrameReader(output);
  const bridge = new InboundNativeHostBridge({
    runtimeFilePath: path.join(os.tmpdir(), 'agy-inbound-truncate-absent.json'),
    inputStream: new PassThrough(),
    outputStream: output
  });
  /** @type {any[]} */
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const hugeDiff = `--- a/big.txt\n+++ b/big.txt\n@@ -1,1 +1,1 @@\n${'x'.repeat(1536 * 1024)}\n`;
    await bridge.sendFrame({
      v: 1,
      event: 'approval_created',
      data: { id: 'apr_big', kind: 'write_file', filePath: 'big.txt', diff: hugeDiff }
    });
    const frame = await frames.waitFor((item) => item.v === 1 && item.event === 'approval_created');
    assert.equal(frame.data.id, 'apr_big', 'ticket identity must survive truncation');
    assert.equal(frame.data.diffTruncated, true);
    assert.equal(frame.data.truncated, true);
    assert.ok(frame.data.diff.length < hugeDiff.length, 'diff must be truncated');
    assert.ok(frame.data.originalBytes > 1024 * 1024, 'original byte size must be reported');
    assert.ok(
      Buffer.byteLength(JSON.stringify(frame), 'utf8') <= 1024 * 1024,
      'degraded frame must stay inside the Native Messaging ceiling'
    );

    // Bulk that is not a string cannot be shrunk by field truncation: the bridge
    // must fall back to a compact degraded frame rather than throwing.
    await bridge.sendFrame({ v: 1, event: 'status_changed', data: { items: new Array(700_000).fill(123456789) } });
    const degraded = await frames.waitFor((item) => item.event === 'status_changed');
    assert.equal(degraded.data.diffTruncated, true);
    assert.equal(degraded.data.code, 'FRAME_TRUNCATED');
    assert.ok(degraded.data.originalBytes > 1024 * 1024);

    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(unhandled, [], 'oversized frames must not surface as unhandledRejection');
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
    await bridge.stop().catch(() => {});
  }
});

test('SSE approval frames with >1 MiB diffs reach the extension truncated and keep the host alive', { timeout: 30_000 }, async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-inbound-bigdiff-'));
  const projectRoot = path.join(tempRoot, 'project');
  fs.mkdirSync(projectRoot, { recursive: true });
  const runtimeFilePath = path.join(tempRoot, 'inbound-runtime.json');
  const server = new InboundRemoteMcpServer({
    config: { homeDir: tempRoot, allowedInboundProjects: [projectRoot] },
    lockBroker: new WorkspaceLockBroker({ defaultTtlMs: 60_000 }),
    port: 0,
    runtimeFilePath
  });
  const input = new PassThrough();
  const output = new PassThrough();
  const frames = new NativeFrameReader(output);
  /** @type {InboundNativeHostBridge | null} */
  let bridge = null;
  /** @type {any[]} */
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const info = await server.start();
    bridge = new InboundNativeHostBridge({ runtimeFilePath, inputStream: input, outputStream: output });
    await bridge.start();
    await frames.waitFor((item) => item.v === 1 && item.event === 'status_changed');

    const hugeDiff = `--- a/huge.txt\n+++ b/huge.txt\n@@ -1,1 +1,1 @@\n${'y'.repeat(1200 * 1024)}\n`;
    const pending = server.approvalEngine.requestApproval({
      kind: 'write_file',
      projectPath: projectRoot,
      filePath: path.join(projectRoot, 'huge.txt'),
      diff: hugeDiff,
      summary: 'huge diff'
    });

    const frame = await frames.waitFor(
      (item) => item.v === 1 && item.event === 'approval_created' && item.data?.diffTruncated === true,
      12_000
    );
    assert.equal(frame.data.diffTruncated, true);
    assert.ok(frame.data.diff.length < hugeDiff.length);
    assert.ok(frame.data.originalBytes > 1024 * 1024);

    server.approvalEngine.decide({ ticketId: frame.data.id, decision: 'deny' });
    const decided = await pending;
    assert.equal(decided.approved, false);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(unhandled, [], 'a fat SSE diff must not crash the Native Host');
    assert.equal(info.running, true);
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
    if (bridge) await bridge.stop().catch(() => {});
    await server.stop().catch(() => {});
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('/internal/* rejects proxy-forwarded requests and non-loopback Host headers with 403', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-inbound-loopback-'));
  const projectRoot = path.join(tempRoot, 'project');
  fs.mkdirSync(projectRoot, { recursive: true });
  const server = new InboundRemoteMcpServer({
    config: { homeDir: tempRoot, allowedInboundProjects: [projectRoot] },
    lockBroker: new WorkspaceLockBroker({ defaultTtlMs: 60_000 }),
    port: 0,
    runtimeFilePath: path.join(tempRoot, 'inbound-runtime.json')
  });
  try {
    const info = await server.start();
    const token = server.nativeToken;

    /** @type {Array<{ path: string, method?: string, headers: Record<string, string> }>} */
    const rejected = [
      { path: '/internal/approvals', headers: { 'x-forwarded-for': '203.0.113.9' } },
      { path: '/internal/approvals', headers: { 'cf-connecting-ip': '203.0.113.9' } },
      { path: '/internal/approvals', headers: { 'x-real-ip': '203.0.113.9' } },
      { path: '/internal/approvals', headers: { forwarded: 'for=203.0.113.9;proto=https' } },
      {
        path: '/internal/approvals',
        headers: { 'x-duplex-native-token': token, host: 'example.com' }
      },
      {
        path: '/internal/approvals/decide',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-duplex-native-token': token,
          'x-forwarded-for': '203.0.113.9'
        }
      },
      {
        path: '/internal/approvals/decide',
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-duplex-native-token': token, host: 'assistant.example.com' }
      }
    ];

    for (const item of rejected) {
      const response = await requestWithHeaders({ port: info.port, ...item });
      assert.equal(response.status, 403, `${item.path} must reject ${JSON.stringify(item.headers)}`);
      const payload = JSON.parse(response.body);
      assert.equal(payload.ok, false);
      assert.equal(payload.code, 'INTERNAL_LOOPBACK_ONLY');
      assert.equal(server.approvalEngine.listPending().length, 0);
    }

    for (const host of [`127.0.0.1:${info.port}`, `localhost:${info.port}`, `[::1]:${info.port}`]) {
      const response = await requestWithHeaders({
        port: info.port,
        path: '/internal/approvals',
        headers: { host, 'x-duplex-native-token': token }
      });
      assert.equal(response.status, 200, `loopback Host ${host} must still work`);
      assert.equal(JSON.parse(response.body).ok, true);
    }
  } finally {
    await server.stop().catch(() => {});
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('buildNginxSiteConfig proxies only /mcp/ and hard-denies /internal/ at the edge', () => {
  const conf = buildNginxSiteConfig({ hostname: 'local.example.com', remotePort: 18080 });
  assert.match(conf, /location \^~ \/internal\/ \{\s*\n\s*return 403;/);
  assert.match(conf, /location \/mcp\/ \{/);
  assert.match(conf, /return 301 https:\/\/\$host\$request_uri;/);

  const rootBlock = /location \/ \{([\s\S]*?)\}/.exec(conf);
  assert.ok(rootBlock, 'a catch-all location must exist');
  assert.match(rootBlock[1], /return 404;/, 'the root path must not be proxied');
  assert.doesNotMatch(rootBlock[1], /proxy_pass/);

  const blocks = conf.match(/location[^{]+\{[\s\S]*?\n {4}\}/g) || [];
  const internalBlocks = blocks.filter((block) => block.includes('/internal/'));
  assert.equal(internalBlocks.length, 1);
  assert.doesNotMatch(internalBlocks[0], /proxy_pass/, '/internal/ must never be proxied');
  assert.equal((conf.match(/proxy_pass/g) || []).length, 1, 'exactly one proxied location');
});

test('inbound write lease is only acquired after owner approval and is released afterwards', { timeout: 20_000 }, async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-inbound-locktiming-'));
  const projectRoot = path.join(tempRoot, 'project');
  fs.mkdirSync(projectRoot, { recursive: true });
  const lockBroker = new WorkspaceLockBroker({ defaultTtlMs: 60_000 });
  const server = new InboundRemoteMcpServer({
    config: { homeDir: tempRoot, allowedInboundProjects: [projectRoot] },
    lockBroker,
    port: 0,
    runtimeFilePath: path.join(tempRoot, 'inbound-runtime.json')
  });
  try {
    const info = await server.start();
    const baseUrl = `http://127.0.0.1:${info.port}`;
    const ticketSeen = onceEvent(server.approvalEngine, 'ticket');
    const pendingWrite = callTool(baseUrl, info.mcpPath, 'write_file', {
      project_path: projectRoot,
      file_path: 'late.txt',
      content: 'late content\n',
      summary: 'lock timing'
    });

    const ticket = await ticketSeen;
    assert.equal(ticket.status, 'pending');
    assert.deepEqual(lockBroker.listActive(), [], 'no inbound lease may be held while the owner decides');

    // AGY must be able to take and drop the workspace lock during the approval wait.
    const agyLease = lockBroker.acquire({ projectPath: projectRoot, owner: 'agy', channel: 'agy' });
    assert.equal(agyLease.ok, true, 'AGY write access must stay free during approval');
    assert.equal(lockBroker.release(agyLease.lease.leaseId), true);
    assert.deepEqual(lockBroker.listActive(), []);

    server.approvalEngine.decide({ ticketId: ticket.id, decision: 'allow_once' });
    const written = await pendingWrite;
    assert.equal(written.structured.ok, true);
    assert.equal(written.structured.ticketId, ticket.id);
    assert.equal(fs.readFileSync(path.join(projectRoot, 'late.txt'), 'utf8'), 'late content\n');
    assert.deepEqual(lockBroker.listActive(), [], 'the lease must be released once the write finishes');
  } finally {
    await server.stop().catch(() => {});
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('run_command timeout terminates the whole process tree and releases the lease', { timeout: 60_000 }, async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-inbound-tree-'));
  const projectRoot = path.join(tempRoot, 'project');
  fs.mkdirSync(projectRoot, { recursive: true });
  const lockBroker = new WorkspaceLockBroker({ defaultTtlMs: 60_000 });
  const server = new InboundRemoteMcpServer({
    config: { homeDir: tempRoot, allowedInboundProjects: [projectRoot] },
    lockBroker,
    port: 0,
    runtimeFilePath: path.join(tempRoot, 'inbound-runtime.json')
  });
  try {
    const info = await server.start();
    const baseUrl = `http://127.0.0.1:${info.port}`;
    const script = [
      "const { spawn } = require('node:child_process');",
      "const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
      'process.stdout.write(String(grandchild.pid));',
      'setInterval(() => {}, 1000);'
    ].join(' ');

    const ticketSeen = onceEvent(server.approvalEngine, 'ticket');
    const pendingRun = callTool(baseUrl, info.mcpPath, 'run_command', {
      project_path: projectRoot,
      command: process.execPath,
      args: ['-e', script],
      timeout_ms: 800
    });
    const ticket = await ticketSeen;
    server.approvalEngine.decide({ ticketId: ticket.id, decision: 'allow_once' });

    const result = await pendingRun;
    assert.equal(result.structured.ok, false);
    assert.equal(result.structured.code, 'COMMAND_TIMEOUT');
    assert.ok(result.structured.elapsedMs < 30_000, 'the timeout must end the call promptly');
    assert.deepEqual(lockBroker.listActive(), [], 'the lease must be released after a timeout');

    const grandchildPid = Number(String(result.structured.stdout || '').trim());
    assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0, `expected a grandchild pid, got ${result.structured.stdout}`);
    /** @param {number} pid */
    const alive = (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        return /** @type {any} */ (error)?.code === 'EPERM';
      }
    };
    const deadline = Date.now() + 10_000;
    while (alive(grandchildPid) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(alive(grandchildPid), false, 'no grandchild process may survive a timeout');
  } finally {
    await server.stop().catch(() => {});
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('InboundRemoteMcpServer preserves APPROVAL_TIMEOUT, aligns version 0.1.0, and survives a corrupted lock store', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-inbound-review-'));
  const projectRoot = path.join(tempRoot, 'project');
  fs.mkdirSync(projectRoot, { recursive: true });
  const storePath = path.join(tempRoot, 'workspace-locks.json');
  const lockBroker = new WorkspaceLockBroker({ storePath, defaultTtlMs: 60_000 });
  const approvalEngine = new ApprovalEngine({ defaultTimeoutMs: 40 });
  const server = new InboundRemoteMcpServer({
    config: { homeDir: tempRoot, allowedInboundProjects: [projectRoot] },
    lockBroker,
    approvalEngine,
    port: 0,
    runtimeFilePath: path.join(tempRoot, 'inbound-runtime.json')
  });
  try {
    const info = await server.start();
    const baseUrl = `http://127.0.0.1:${info.port}`;

    // Verify protocol serverInfo version matches package.json 0.1.0.
    const initRes = await fetch(`${baseUrl}${info.mcpPath}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
    });
    const initBody = await initRes.json();
    assert.equal(initBody.result.serverInfo.version, '0.1.0');

    // Verify APPROVAL_TIMEOUT propagates instead of being flattened to APPROVAL_DENIED.
    const timedOutWrite = await callTool(baseUrl, info.mcpPath, 'write_file', {
      project_path: projectRoot,
      file_path: 'timeout.txt',
      content: 'never written\n',
      summary: 'timeout test'
    });
    assert.equal(timedOutWrite.structured.ok, false);
    assert.equal(timedOutWrite.structured.code, 'APPROVAL_TIMEOUT');
    assert.equal(fs.existsSync(path.join(projectRoot, 'timeout.txt')), false);

    // Corrupt the shared lock store and confirm status() stays safe without throwing.
    fs.writeFileSync(storePath, '{not-valid-json', 'utf8');
    const st = server.status();
    assert.deepEqual(st.activeLocks, []);
    assert.equal(st.lockStoreError, 'LOCK_STORE_CORRUPTED');
  } finally {
    await server.stop().catch(() => {});
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
