// SPDX-License-Identifier: GPL-3.0-or-later
// @ts-check

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { format as formatUrl } from 'node:url';
import { InboundRemoteMcpServer } from '../mcp/src/inbound/remote-mcp.js';
import { WorkspaceLockBroker } from '../mcp/src/core/lock-broker.js';

let rpcId = 1;

/**
 * @param {string} endpointUrl
 * @param {string} method
 * @param {Record<string, any>} [params]
 */
async function rpc(endpointUrl, method, params) {
  const response = await fetch(endpointUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: `batch-${rpcId++}`,
      method,
      ...(params ? { params } : {})
    })
  });
  assert.equal(response.status, 200);
  return response.json();
}

test('InboundRemoteMcpServer read_files reads multiple files in one batch and enforces project boundaries', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-inbound-batch-'));
  const projectRoot = path.join(tempRoot, 'project');
  fs.mkdirSync(path.join(projectRoot, 'src'), { recursive: true });
  fs.writeFileSync(path.join(projectRoot, 'README.md'), '# Batch Read\n', 'utf8');
  fs.writeFileSync(path.join(projectRoot, 'src', 'a.js'), 'export const a = 1;\n', 'utf8');
  fs.writeFileSync(path.join(tempRoot, 'outside.txt'), 'secret\n', 'utf8');

  const server = new InboundRemoteMcpServer({
    config: { homeDir: tempRoot, allowedInboundProjects: [projectRoot] },
    lockBroker: new WorkspaceLockBroker({ defaultTtlMs: 60_000 }),
    port: 0,
    runtimeFilePath: path.join(tempRoot, 'inbound-runtime.json')
  });

  try {
    const info = await server.start();
    const endpointUrl = formatUrl({
      protocol: 'http',
      hostname: info.host,
      port: info.port,
      pathname: info.mcpPath
    });

    // tools/list advertises read_files.
    const listResp = await rpc(endpointUrl, 'tools/list');
    const toolNames = listResp.result.tools.map((t) => t.name);
    assert.ok(toolNames.includes('read_files'));

    // Mixed batch: valid files + missing file + escaping path.
    const callResp = await rpc(endpointUrl, 'tools/call', {
      name: 'read_files',
      arguments: {
        project_path: projectRoot,
        file_paths: ['README.md', 'src/a.js', 'missing.txt', '../outside.txt']
      }
    });
    assert.equal(callResp.result.isError, false);
    const data = callResp.result.structuredContent;
    assert.equal(data.ok, true);
    assert.equal(data.total, 4);
    assert.equal(data.succeeded, 2);
    assert.equal(data.failed, 2);
    assert.equal(data.files[0].ok, true);
    assert.equal(data.files[0].content, '# Batch Read\n');
    assert.equal(data.files[1].ok, true);
    assert.equal(data.files[1].relativePath, 'src/a.js');
    assert.equal(data.files[1].content, 'export const a = 1;\n');
    assert.equal(data.files[2].ok, false);
    assert.equal(data.files[2].code, 'NOT_FOUND');
    assert.equal(data.files[3].ok, false);
    assert.equal(data.files[3].code, 'PATH_OUTSIDE_PROJECT');

    // Batch where every file fails reports ok: false.
    const allFailResp = await rpc(endpointUrl, 'tools/call', {
      name: 'read_files',
      arguments: {
        project_path: projectRoot,
        file_paths: ['nope1.txt', 'nope2.txt']
      }
    });
    assert.equal(allFailResp.result.isError, true);
    assert.equal(allFailResp.result.structuredContent.ok, false);
    assert.equal(allFailResp.result.structuredContent.code, 'BATCH_READ_FAILED');

    // Disallowed project is rejected immediately.
    const outsideProjResp = await rpc(endpointUrl, 'tools/call', {
      name: 'read_files',
      arguments: {
        project_path: tempRoot,
        file_paths: ['outside.txt']
      }
    });
    assert.equal(outsideProjResp.result.isError, true);
    assert.equal(outsideProjResp.result.structuredContent.code, 'PROJECT_NOT_ALLOWED');
  } finally {
    await server.stop().catch(() => {});
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('read_file and read_files block sensitive files, including symlinks that resolve to .env', async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-inbound-dlp-'));
  const projectRoot = path.join(tempRoot, 'project');
  fs.mkdirSync(path.join(projectRoot, 'src'), { recursive: true });

  /** @type {Record<string, string>} */
  const secrets = {
    '.env': 'SECRET_KEY=env-super-secret-value\n',
    '.env.local': 'LOCAL_TOKEN=env-local-secret-value\n',
    id_rsa: '-----BEGIN OPENSSH PRIVATE KEY-----\nssh-secret-body\n-----END OPENSSH PRIVATE KEY-----\n',
    '.npmrc': '//registry.npmjs.org/:_authToken=npm-secret-value\n',
    'credentials.json': '{"client_secret":"credentials-secret-value"}\n',
    'secret.p12': 'p12-secret-binary-blob\n'
  };
  for (const [name, body] of Object.entries(secrets)) {
    fs.writeFileSync(path.join(projectRoot, name), body, 'utf8');
  }
  fs.writeFileSync(path.join(projectRoot, 'src', 'app.js'), 'export const ok = 1;\n', 'utf8');

  // A harmless-looking name that is actually a symlink to .env.
  const linkPath = path.join(projectRoot, 'innocent.txt');
  let symlinkReady = false;
  try {
    fs.symlinkSync('.env', linkPath, 'file');
    symlinkReady = true;
  } catch {
    t.diagnostic('symlink unavailable on this platform; skipping the symlink-to-.env assertion');
  }

  const server = new InboundRemoteMcpServer({
    config: { homeDir: tempRoot, allowedInboundProjects: [projectRoot] },
    lockBroker: new WorkspaceLockBroker({ defaultTtlMs: 60_000 }),
    port: 0,
    runtimeFilePath: path.join(tempRoot, 'inbound-runtime.json')
  });

  try {
    const info = await server.start();
    const endpointUrl = formatUrl({
      protocol: 'http',
      hostname: info.host,
      port: info.port,
      pathname: info.mcpPath
    });

    const callTool = (name, args) => rpc(endpointUrl, 'tools/call', { name, arguments: args });

    // Control: ordinary source files are still readable.
    const okResp = await callTool('read_file', { project_path: projectRoot, file_path: 'src/app.js' });
    assert.equal(okResp.result.isError, false);
    assert.equal(okResp.result.structuredContent.content, 'export const ok = 1;\n');

    // Each sensitive file is refused by read_file with no bytes returned.
    for (const name of Object.keys(secrets)) {
      const resp = await callTool('read_file', { project_path: projectRoot, file_path: name });
      const data = resp.result.structuredContent;
      assert.equal(resp.result.isError, true, `${name} must be rejected`);
      assert.equal(data.ok, false);
      assert.equal(data.code, 'BLOCKED_SENSITIVE_FILE', `${name} must report BLOCKED_SENSITIVE_FILE`);
      assert.equal('content' in data, false, `${name} must not return content`);
      assert.equal(JSON.stringify(resp).includes('secret-value'), false, `${name} must not leak bytes`);
    }

    // read_files: every blocked entry is reported individually and carries no content.
    const batchResp = await callTool('read_files', {
      project_path: projectRoot,
      file_paths: Object.keys(secrets)
    });
    const batch = batchResp.result.structuredContent;
    assert.equal(batchResp.result.isError, true);
    assert.equal(batch.ok, false);
    assert.equal(batch.code, 'BLOCKED_SENSITIVE_FILE');
    assert.equal(batch.succeeded, 0);
    assert.equal(batch.failed, Object.keys(secrets).length);
    for (const entry of batch.files) {
      assert.equal(entry.ok, false);
      assert.equal(entry.code, 'BLOCKED_SENSITIVE_FILE');
      assert.equal('content' in entry, false);
    }
    assert.equal(JSON.stringify(batchResp).includes('secret-value'), false);

    // Mixed batch: the safe file still reads, the blocked one is refused.
    const mixedResp = await callTool('read_files', {
      project_path: projectRoot,
      file_paths: ['src/app.js', '.env']
    });
    const mixed = mixedResp.result.structuredContent;
    assert.equal(mixedResp.result.isError, false);
    assert.equal(mixed.ok, true);
    assert.equal(mixed.succeeded, 1);
    assert.equal(mixed.failed, 1);
    assert.equal(mixed.blocked, 1);
    assert.equal(mixed.files[0].ok, true);
    assert.equal(mixed.files[0].content, 'export const ok = 1;\n');
    assert.equal(mixed.files[1].ok, false);
    assert.equal(mixed.files[1].code, 'BLOCKED_SENSITIVE_FILE');
    assert.equal('content' in mixed.files[1], false);

    // Symlink whose name looks innocent but whose realpath is .env.
    if (symlinkReady) {
      const linkResp = await callTool('read_file', { project_path: projectRoot, file_path: 'innocent.txt' });
      const linkData = linkResp.result.structuredContent;
      assert.equal(linkResp.result.isError, true);
      assert.equal(linkData.code, 'BLOCKED_SENSITIVE_FILE');
      assert.equal(JSON.stringify(linkResp).includes('env-super-secret-value'), false);

      const linkBatchResp = await callTool('read_files', {
        project_path: projectRoot,
        file_paths: ['innocent.txt']
      });
      assert.equal(linkBatchResp.result.structuredContent.files[0].code, 'BLOCKED_SENSITIVE_FILE');
      assert.equal(JSON.stringify(linkBatchResp).includes('env-super-secret-value'), false);
    }
  } finally {
    await server.stop().catch(() => {});
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
