// SPDX-License-Identifier: GPL-3.0-or-later
// @ts-check

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { InboundRemoteMcpServer } from '../mcp/src/inbound/remote-mcp.js';
import { WorkspaceLockBroker } from '../mcp/src/core/lock-broker.js';

test('InboundRemoteMcpServer persists mcpSecret across restarts and rotates when secret file is removed', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-inbound-secret-'));
  const runtimeFilePath = path.join(tempRoot, 'inbound-runtime.json');
  const secretFilePath = path.join(tempRoot, 'inbound-secret.json');
  const makeServer = (extraConfig = {}) =>
    new InboundRemoteMcpServer({
      config: { homeDir: tempRoot, allowedInboundProjects: [], ...extraConfig },
      lockBroker: new WorkspaceLockBroker({ defaultTtlMs: 60_000 }),
      port: 0,
      runtimeFilePath
    });

  const first = makeServer();
  const second = makeServer();
  const third = makeServer();
  const overridden = makeServer({ inboundMcpSecret: 'a'.repeat(64) });

  try {
    // First start generates a 64-hex mcpSecret and persists it to inbound-secret.json.
    const firstInfo = await first.start();
    assert.match(firstInfo.mcpPath, /^\/mcp\/[0-9a-f]{64}$/);
    assert.equal(fs.existsSync(secretFilePath), true, 'first start must persist inbound-secret.json');
    const saved = JSON.parse(fs.readFileSync(secretFilePath, 'utf8'));
    assert.equal(`/mcp/${saved.mcpSecret}`, firstInfo.mcpPath);
    const firstNativeToken = first.nativeToken;
    await first.stop();

    // Restarting with a fresh instance reuses the persisted mcpPath while rotating nativeToken.
    const secondInfo = await second.start();
    assert.equal(secondInfo.mcpPath, firstInfo.mcpPath, 'restart must reuse persisted mcpSecret');
    assert.notEqual(second.nativeToken, firstNativeToken, 'nativeToken should still rotate per session');
    await second.stop();

    // Explicit config override takes precedence over inbound-secret.json.
    const overriddenInfo = await overridden.start();
    assert.equal(overriddenInfo.mcpPath, `/mcp/${'a'.repeat(64)}`);
    await overridden.stop();

    // Deleting inbound-secret.json rotates to a newly generated and persisted secret.
    fs.unlinkSync(secretFilePath);
    const thirdInfo = await third.start();
    assert.match(thirdInfo.mcpPath, /^\/mcp\/[0-9a-f]{64}$/);
    assert.notEqual(thirdInfo.mcpPath, firstInfo.mcpPath, 'deleting secret file must generate a new secret');
    assert.equal(fs.existsSync(secretFilePath), true);
  } finally {
    await first.stop().catch(() => {});
    await second.stop().catch(() => {});
    await third.stop().catch(() => {});
    await overridden.stop().catch(() => {});
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
