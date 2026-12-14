// SPDX-License-Identifier: GPL-3.0-or-later
// Upstream MIT attribution: Copyright (c) 2026 Sword-New-New (Gemini-Bridge). See LICENSES/MIT-Gemini-Bridge.txt and NOTICE.
// Channel 3 inbound tests for optional customInboundCommands CLI allowlist registration, approval, and workspace lock enforcement.
// @ts-check

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  loadConfig,
  saveConfig,
  validateCustomInboundCommands,
  normalizeCustomInboundCommands
} from '../mcp/src/core/config.js';
import { WorkspaceLockBroker } from '../mcp/src/core/lock-broker.js';
import { InboundRemoteMcpServer } from '../mcp/src/inbound/remote-mcp.js';

function onceEvent(emitter, event) {
  return new Promise((resolve) => emitter.once(event, resolve));
}

async function rpcCall(baseUrl, mcpPath, method, params = {}) {
  const response = await fetch(`${baseUrl}${mcpPath}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: `custom-${Math.random().toString(36).slice(2)}`,
      method,
      params
    })
  });
  assert.equal(response.status, 200);
  return response.json();
}

test('validateCustomInboundCommands and saveConfig validate array/map forms and reject unsafe entries', () => {
  const arrayRes = validateCustomInboundCommands([
    {
      name: 'dsh_status',
      command: 'dsh',
      args: ['status', '--json'],
      description: 'Query local dsh status'
    }
  ]);
  assert.equal(arrayRes.ok, true);
  assert.equal(arrayRes.value.length, 1);
  assert.equal(arrayRes.value[0].allowExtraArgs, false);

  const mapRes = validateCustomInboundCommands({
    dsh_ping: {
      command: 'dsh',
      args: ['ping'],
      allowExtraArgs: true,
      timeoutMs: 15000
    }
  });
  assert.equal(mapRes.ok, true);
  assert.equal(mapRes.value[0].name, 'dsh_ping');
  assert.equal(mapRes.value[0].allowExtraArgs, true);
  assert.equal(mapRes.value[0].timeoutMs, 15000);

  // Rejects built-in tool collision, invalid name, and shell metacharacters in command.
  assert.equal(validateCustomInboundCommands([{ name: 'read_file', command: 'cat' }]).ok, false);
  assert.equal(validateCustomInboundCommands([{ name: 'BadName!', command: 'echo' }]).ok, false);
  assert.equal(validateCustomInboundCommands([{ name: 'bad_cmd', command: 'dsh && rm -rf /' }]).ok, false);

  // normalizeCustomInboundCommands skips invalid entries without throwing.
  const normalized = normalizeCustomInboundCommands([
    { name: 'read_file', command: 'cat' },
    { name: 'safe_tool', command: 'dsh', args: ['info'] }
  ]);
  assert.deepEqual(normalized.map((item) => item.name), ['safe_tool']);

  // Persistence round-trip via saveConfig / loadConfig.
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-custom-cmd-cfg-'));
  try {
    const saved = saveConfig(
      {
        customInboundCommands: [
          { name: 'dsh_status', command: 'dsh', args: ['status'], description: 'Run dsh status' }
        ]
      },
      { DUPLEX_HOME: homeDir }
    );
    assert.equal(saved.customInboundCommands.length, 1);
    const loaded = loadConfig({ DUPLEX_HOME: homeDir });
    assert.equal(loaded.customInboundCommands.length, 1);
    assert.equal(loaded.customInboundCommands[0].name, 'dsh_status');
    assert.deepEqual(loaded.customInboundCommands[0].args, ['status']);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('InboundRemoteMcpServer dynamically registers customInboundCommands and enforces lock + approval', { timeout: 30_000 }, async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-custom-cmd-mcp-'));
  const projectRoot = path.join(tempRoot, 'project');
  fs.mkdirSync(projectRoot, { recursive: true });

  saveConfig(
    {
      allowedInboundProjects: [projectRoot],
      customInboundCommands: [
        {
          name: 'node_echo',
          command: process.execPath,
          args: ['-e', "process.stdout.write('custom-cli-ok')"],
          description: 'Run fixed node echo command'
        },
        {
          name: 'node_arg_echo',
          command: process.execPath,
          args: ['-e', "process.stdout.write(process.argv[1] || '')"],
          description: 'Run node echo with extra arg',
          allowExtraArgs: true
        }
      ]
    },
    { DUPLEX_HOME: tempRoot }
  );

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

    // 1. tools/list includes both built-in tools and configured custom tools.
    const listed = await rpcCall(baseUrl, info.mcpPath, 'tools/list');
    const toolNames = listed.result.tools.map((t) => t.name);
    assert.ok(toolNames.includes('read_files'));
    assert.ok(toolNames.includes('node_echo'));
    assert.ok(toolNames.includes('node_arg_echo'));
    assert.deepEqual(server.status().customInboundCommands, ['node_echo', 'node_arg_echo']);

    // 2. Rejects outside project.
    const outside = await rpcCall(baseUrl, info.mcpPath, 'tools/call', {
      name: 'node_echo',
      arguments: { project_path: path.join(tempRoot, 'outside') }
    });
    assert.equal(outside.result.structuredContent.ok, false);
    assert.equal(outside.result.structuredContent.code, 'PROJECT_NOT_ALLOWED');

    // 3. Rejects extra args when allowExtraArgs is false.
    const extraRejected = await rpcCall(baseUrl, info.mcpPath, 'tools/call', {
      name: 'node_echo',
      arguments: { project_path: projectRoot, args: ['--injected'] }
    });
    assert.equal(extraRejected.result.structuredContent.ok, false);
    assert.equal(extraRejected.result.structuredContent.code, 'EXTRA_ARGS_FORBIDDEN');

    // 4. Enforces WorkspaceLockBroker when agy holds an active lease.
    const agyLease = lockBroker.acquire({ projectPath: projectRoot, owner: 'agy', channel: 'agy' });
    assert.equal(agyLease.ok, true);
    try {
      const locked = await rpcCall(baseUrl, info.mcpPath, 'tools/call', {
        name: 'node_echo',
        arguments: { project_path: projectRoot }
      });
      assert.equal(locked.result.structuredContent.ok, false);
      assert.equal(locked.result.structuredContent.code, 'WORKSPACE_LOCKED_BY_AGY');
      assert.equal(server.approvalEngine.listPending().length, 0);
    } finally {
      lockBroker.release(agyLease.lease.leaseId);
    }

    // 5. Enforces ApprovalEngine (allow_once executes and returns stdout; lease released).
    const ticketSeen = onceEvent(server.approvalEngine, 'ticket');
    const pendingCall = rpcCall(baseUrl, info.mcpPath, 'tools/call', {
      name: 'node_echo',
      arguments: { project_path: projectRoot }
    });
    const ticket = await ticketSeen;
    assert.equal(ticket.kind, 'run_command');
    assert.match(ticket.summary, /\[node_echo\]/);
    server.approvalEngine.decide({ ticketId: ticket.id, decision: 'allow_once' });

    const approvedRes = await pendingCall;
    assert.equal(approvedRes.result.structuredContent.ok, true);
    assert.equal(approvedRes.result.structuredContent.customTool, 'node_echo');
    assert.equal(approvedRes.result.structuredContent.exitCode, 0);
    assert.equal(approvedRes.result.structuredContent.stdout, 'custom-cli-ok');
    assert.equal(lockBroker.listActive().length, 0);

    // 6. allowExtraArgs: true forwards extra args after approval; deny blocks execution.
    const denyTicketSeen = onceEvent(server.approvalEngine, 'ticket');
    const pendingDeny = rpcCall(baseUrl, info.mcpPath, 'tools/call', {
      name: 'node_arg_echo',
      arguments: { project_path: projectRoot, args: ['hello-extra'] }
    });
    const denyTicket = await denyTicketSeen;
    assert.match(String(denyTicket.command), /hello-extra/);
    server.approvalEngine.decide({ ticketId: denyTicket.id, decision: 'deny' });

    const deniedRes = await pendingDeny;
    assert.equal(deniedRes.result.structuredContent.ok, false);
    assert.equal(deniedRes.result.structuredContent.code, 'APPROVAL_DENIED');
    assert.equal(lockBroker.listActive().length, 0);
  } finally {
    await server.stop().catch(() => {});
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
