// SPDX-License-Identifier: GPL-3.0-or-later
// @ts-check

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getDefaultConfig,
  hardenSensitiveFilePermissions,
  knownConfigKeys,
  loadConfig,
  normalizeOptionalPort,
  normalizeRepoSlug,
  pickKnownConfigFields,
  saveConfig,
  detectForeignInboundOwner,
  isProcessAlive
} from '../mcp/src/core/config.js';

const PREVIOUS_DUPLEX_HOME = process.env.DUPLEX_HOME;
const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'duplex-core-guards-'));
// Isolate $DUPLEX_HOME before the MCP entry module is evaluated: importing it
// must not touch (or create) any file in the real user home.
process.env.DUPLEX_HOME = TMP_HOME;

const indexModule = await import('../mcp/src/index.js');
const { clampTimeoutMs, clampOptionalTimeoutMs, normalizeMaxCredits, parseOptionalMaxCredits, validateJsonRpcEnvelope, handleRequest } =
  indexModule;

after(() => {
  fs.rmSync(TMP_HOME, { recursive: true, force: true });
  if (PREVIOUS_DUPLEX_HOME === undefined) delete process.env.DUPLEX_HOME;
  else process.env.DUPLEX_HOME = PREVIOUS_DUPLEX_HOME;
});

/**
 * Capture everything `handleRequest` writes to stdout for one request.
 * @param {any} request
 * @returns {Promise<any[]>}
 */
async function dispatch(request) {
  /** @type {string[]} */
  const chunks = [];
  const original = process.stdout.write;
  // @ts-expect-error - test double for the stdout write stream.
  process.stdout.write = (chunk) => {
    chunks.push(String(chunk));
    return true;
  };
  try {
    await handleRequest(request);
  } finally {
    process.stdout.write = original;
  }
  return chunks
    .join('')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

test('loadConfig merges only whitelisted keys and drops unknown / polluting ones', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'duplex-config-whitelist-'));
  const configPath = path.join(home, 'config.json');
  try {
    const defaults = getDefaultConfig({ DUPLEX_HOME: home });
    assert.ok(knownConfigKeys(defaults).includes('sendMode'));
    assert.equal(knownConfigKeys(defaults).includes('__proto__'), false);

    fs.writeFileSync(
      configPath,
      JSON.stringify({
        sendMode: 'auto',
        lang: 'en',
        mediaSubdir: 'custom-media',
        unknownInjectedKey: 'pwned',
        inboundPort: 1234,
        outboundPort: 4321
      }).replace('{', '{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},'),
      'utf8'
    );

    const loaded = loadConfig({ DUPLEX_HOME: home });
    assert.equal(loaded.sendMode, 'auto');
    assert.equal(loaded.lang, 'en');
    assert.equal(loaded.mediaSubdir, 'custom-media');
    assert.equal(loaded.homeDir, path.resolve(home));

    // Unknown keys never reach the live config object.
    assert.equal('unknownInjectedKey' in loaded, false);
    assert.equal('inboundPort' in loaded, false);
    assert.equal('outboundPort' in loaded, false);
    // Prototype pollution keys are neither copied nor applied globally.
    assert.equal(Object.prototype.hasOwnProperty.call(loaded, '__proto__'), false);
    assert.equal(Object.getPrototypeOf(loaded), Object.prototype);
    assert.equal(/** @type {any} */ ({}).polluted, undefined);
    assert.equal(/** @type {any} */ (Object.prototype).polluted, undefined);

    // pickKnownConfigFields is the same gate on its own.
    const picked = pickKnownConfigFields(
      JSON.parse('{"sendMode":"review","bogus":1,"__proto__":{"x":1}}'),
      defaults
    );
    assert.deepEqual(Object.keys(picked), ['sendMode']);
    assert.deepEqual(pickKnownConfigFields(null, defaults), {});
    assert.deepEqual(pickKnownConfigFields(['sendMode'], defaults), {});

    // A non-object config.json still degrades to defaults instead of throwing.
    fs.writeFileSync(configPath, '"just-a-string"', 'utf8');
    assert.equal(loadConfig({ DUPLEX_HOME: home }).sendMode, 'review');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('config allows an empty repoSlug and keeps musicCdpPort inside the known-key whitelist', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'duplex-config-slug-'));
  const configPath = path.join(home, 'config.json');
  try {
    const defaults = getDefaultConfig({ DUPLEX_HOME: home });
    // Unset slug keeps today's public upstream default (existing tests/installs).
    assert.equal(defaults.repoSlug, 'freshNoobj/agy-gemini-duplex');
    assert.equal(defaults.musicCdpPort, null, 'Channel 2 shares 9333 unless a port is configured');
    assert.ok(knownConfigKeys(defaults).includes('repoSlug'));
    assert.ok(knownConfigKeys(defaults).includes('musicCdpPort'), 'musicCdpPort must be persisted');

    // A deliberately empty (or blank) slug disables public GitHub links instead of
    // silently pointing a private fork at the upstream 404 page.
    assert.equal(getDefaultConfig({ DUPLEX_HOME: home, DUPLEX_REPO_SLUG: '' }).repoSlug, '');
    assert.equal(getDefaultConfig({ DUPLEX_HOME: home, DUPLEX_REPO_SLUG: '   ' }).repoSlug, '');
    assert.equal(normalizeRepoSlug(undefined), 'freshNoobj/agy-gemini-duplex');
    assert.equal(normalizeRepoSlug(' example/fork '), 'example/fork');

    // musicCdpPort accepts 1..65535 only; null / empty / junk mean "not configured".
    assert.equal(getDefaultConfig({ DUPLEX_HOME: home, DUPLEX_MUSIC_CDP_PORT: '9444' }).musicCdpPort, 9_444);
    for (const raw of ['', '   ', '0', '65536', '70000', 'abc', '-1', '1.5']) {
      assert.equal(
        getDefaultConfig({ DUPLEX_HOME: home, DUPLEX_MUSIC_CDP_PORT: raw }).musicCdpPort,
        null,
        `musicCdpPort=${JSON.stringify(raw)} must fall back to null`
      );
    }
    assert.equal(normalizeOptionalPort(1), 1);
    assert.equal(normalizeOptionalPort(65535), 65_535);
    assert.equal(normalizeOptionalPort(null), null);

    // Persisted values survive the whitelist merge, including the empty slug.
    fs.writeFileSync(configPath, JSON.stringify({ repoSlug: '', musicCdpPort: 9_444 }), 'utf8');
    const loaded = loadConfig({ DUPLEX_HOME: home });
    assert.equal(loaded.repoSlug, '');
    assert.equal(loaded.musicCdpPort, 9_444);

    // An out-of-range persisted port is dropped instead of reaching Chrome.
    fs.writeFileSync(configPath, JSON.stringify({ musicCdpPort: 70_000 }), 'utf8');
    assert.equal(loadConfig({ DUPLEX_HOME: home }).musicCdpPort, null);

    // saveConfig normalizes both fields on the way back out.
    const saved = saveConfig({ repoSlug: '  ', musicCdpPort: '12000' }, { DUPLEX_HOME: home });
    assert.equal(saved.repoSlug, '');
    assert.equal(saved.musicCdpPort, 12_000);
    const persisted = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(persisted.repoSlug, '');
    assert.equal(persisted.musicCdpPort, 12_000);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('hardenSensitiveFilePermissions chmods on POSIX and drives icacls argv-only on win32', () => {
  /** @type {Array<[string, number]>} */
  const chmods = [];
  assert.equal(
    hardenSensitiveFilePermissions('/home/me/.agy-gemini-duplex/config.json', {
      platform: 'linux',
      chmodSync: (target, mode) => {
        chmods.push([target, mode]);
      }
    }),
    true
  );
  assert.deepEqual(chmods, [['/home/me/.agy-gemini-duplex/config.json', 0o600]]);

  /** @type {Array<{ command: string, args: string[], options: Record<string, any> }>} */
  const spawns = [];
  const windowsPath = 'C:\\Users\\me\\.agy-gemini-duplex\\config.json';
  const fakeRunner = (command, args, options) => {
    spawns.push({ command, args, options });
    return { status: 0, stdout: '', stderr: '' };
  };
  assert.equal(
    hardenSensitiveFilePermissions(windowsPath, {
      platform: 'win32',
      env: { USERNAME: 'me', USERDOMAIN: 'DESKTOP-ACL' },
      runner: fakeRunner
    }),
    true
  );
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].command, 'icacls');
  assert.deepEqual(spawns[0].args, [windowsPath, '/inheritance:r', '/grant:r', 'DESKTOP-ACL\\me:(R,W)']);
  assert.equal(spawns[0].options.shell, false, 'icacls must never run through a shell');
  assert.equal(spawns[0].options.windowsHide, true);
  assert.doesNotMatch(spawns[0].args.join(' '), /cmd(\.exe)? \/c/i, 'no shell line is ever assembled');

  // Workgroup machines resolve the bare account name (a domain prefix would not).
  hardenSensitiveFilePermissions(windowsPath, {
    platform: 'win32',
    env: { USERNAME: 'me', USERDOMAIN: 'WORKGROUP' },
    runner: fakeRunner
  });
  assert.equal(spawns[1].args[3], 'me:(R,W)');

  // Refusals, a missing icacls, and a thrown spawn all degrade instead of crashing.
  const win32 = { platform: 'win32', env: { USERNAME: 'me' } };
  assert.equal(hardenSensitiveFilePermissions(windowsPath, { ...win32, runner: () => ({ status: 5 }) }), false);
  assert.equal(
    hardenSensitiveFilePermissions(windowsPath, { ...win32, runner: () => ({ error: new Error('ENOENT') }) }),
    false
  );
  assert.equal(
    hardenSensitiveFilePermissions(windowsPath, {
      ...win32,
      runner: () => {
        throw new Error('EPERM');
      }
    }),
    false
  );
  // No account name: the DACL is left untouched rather than granting a guess.
  assert.equal(hardenSensitiveFilePermissions(windowsPath, { platform: 'win32', env: {} }), false);
  // POSIX chmod failures (read-only mount, foreign owner) are equally harmless.
  assert.equal(
    hardenSensitiveFilePermissions('/x/y', {
      platform: 'darwin',
      chmodSync: () => {
        throw new Error('EACCES');
      }
    }),
    false
  );
  assert.equal(hardenSensitiveFilePermissions('', {}), false);
});

test('clampTimeoutMs rejects NaN/Infinity and clamps negative and oversized values', () => {
  // Non-finite input falls back instead of reaching setTimeout.
  assert.equal(clampTimeoutMs(Number.NaN, 5_000), 5_000);
  assert.equal(clampTimeoutMs(Number.POSITIVE_INFINITY, 5_000), 5_000);
  assert.equal(clampTimeoutMs(Number.NEGATIVE_INFINITY, 5_000), 5_000);
  assert.equal(clampTimeoutMs(undefined, 5_000), 5_000);
  assert.equal(clampTimeoutMs(null, 5_000), 5_000);
  assert.equal(clampTimeoutMs('not-a-number', 5_000), 5_000);
  assert.equal(clampTimeoutMs({}, 5_000), 5_000);
  assert.equal(clampTimeoutMs(Number.NaN, Number.NaN), 1);

  // Negative / zero clamp up to the floor; oversized values clamp down to the ceiling.
  assert.equal(clampTimeoutMs(-1, 5_000), 1);
  assert.equal(clampTimeoutMs(-999_999, 5_000), 1);
  assert.equal(clampTimeoutMs(0, 5_000), 1);
  assert.equal(clampTimeoutMs(2_147_483_648, 5_000), 600_000);
  assert.equal(clampTimeoutMs(Number.MAX_SAFE_INTEGER, 5_000), 600_000);
  assert.equal(clampTimeoutMs(1e300, 5_000), 600_000);
  assert.ok(clampTimeoutMs(1e300, 5_000) <= 2_147_483_647);

  // Valid input is preserved (and floored); numeric strings are tolerated.
  assert.equal(clampTimeoutMs(1_234.9, 5_000), 1_234);
  assert.equal(clampTimeoutMs(30_000, 5_000), 30_000);
  assert.equal(clampTimeoutMs('2500', 5_000), 2_500);
  assert.equal(clampTimeoutMs(999_999, 5_000, { maxMs: 1_000 }), 1_000);
  assert.equal(clampTimeoutMs(5, 5_000, { minMs: 100, maxMs: 1_000 }), 100);

  // Absent optional timeouts stay undefined so adapters keep their own defaults.
  assert.equal(clampOptionalTimeoutMs(undefined, 120_000), undefined);
  assert.equal(clampOptionalTimeoutMs(null, 120_000), undefined);
  assert.equal(clampOptionalTimeoutMs(Number.NaN, 120_000), 120_000);
  assert.equal(clampOptionalTimeoutMs(Number.POSITIVE_INFINITY, 120_000), 120_000);
  assert.equal(clampOptionalTimeoutMs(-5, 120_000), 1);
});

test('normalizeMaxCredits only accepts finite non-negative budgets', () => {
  assert.equal(normalizeMaxCredits(Number.NaN), undefined);
  assert.equal(normalizeMaxCredits(Number.POSITIVE_INFINITY), undefined);
  assert.equal(normalizeMaxCredits(-1), undefined);
  assert.equal(normalizeMaxCredits(-0.5), undefined);
  assert.equal(normalizeMaxCredits('abc'), undefined);
  assert.equal(normalizeMaxCredits(undefined), undefined);
  assert.equal(normalizeMaxCredits(0), 0);
  assert.equal(normalizeMaxCredits(12.9), 12);
  assert.equal(normalizeMaxCredits('40'), 40);
});

test('JSON-RPC rejects an illegal jsonrpc version with -32600 Invalid Request', async () => {
  assert.equal(validateJsonRpcEnvelope({ jsonrpc: '1.0', id: 1, method: 'tools/list' }).ok, false);

  const wrongVersion = await dispatch({ jsonrpc: '1.0', id: 41, method: 'tools/list' });
  assert.equal(wrongVersion.length, 1);
  assert.equal(wrongVersion[0].jsonrpc, '2.0');
  assert.equal(wrongVersion[0].id, 41);
  assert.equal(wrongVersion[0].error.code, -32600);
  assert.match(wrongVersion[0].error.message, /Invalid Request/);
  assert.equal(wrongVersion[0].result, undefined);

  // A missing version, a non-object payload, and a missing method are invalid too.
  const missingVersion = await dispatch({ id: 42, method: 'tools/list' });
  assert.equal(missingVersion[0].error.code, -32600);
  assert.equal(missingVersion[0].id, 42);

  const notAnObject = await dispatch('not-a-request-object');
  assert.equal(notAnObject[0].error.code, -32600);
  assert.equal(notAnObject[0].id, null);

  const missingMethod = await dispatch({ jsonrpc: '2.0', id: 43 });
  assert.equal(missingMethod[0].error.code, -32600);
  assert.equal(missingMethod[0].id, 43);

  // A well-formed request still dispatches normally.
  const ok = await dispatch({ jsonrpc: '2.0', id: 44, method: 'tools/list' });
  assert.equal(ok[0].id, 44);
  assert.ok(Array.isArray(ok[0].result.tools));
  assert.equal(ok[0].error, undefined);

  // Unknown methods keep returning -32601.
  const unknown = await dispatch({ jsonrpc: '2.0', id: 45, method: 'does/not/exist' });
  assert.equal(unknown[0].error.code, -32601);
});

test('detectForeignInboundOwner only reports another live process with a valid port', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'duplex-inbound-owner-'));
  const runtimeFilePath = path.join(home, 'inbound-runtime.json');
  /** @param {any} payload */
  const write = (payload) => fs.writeFileSync(runtimeFilePath, JSON.stringify(payload), 'utf8');
  try {
    // No registration at all.
    assert.equal(detectForeignInboundOwner({ homeDir: home }), null);

    // Own pid is never foreign.
    write({ pid: process.pid, port: 8792 });
    assert.equal(detectForeignInboundOwner({ homeDir: home }), null);

    // A dead pid is stale, not an owner.
    write({ pid: 4_242_424, port: 8792 });
    assert.equal(detectForeignInboundOwner({ homeDir: home, isAlive: () => false }), null);

    // A live foreign pid with an implausible port is a stale/partial record.
    write({ pid: 4_242, port: 0 });
    assert.equal(detectForeignInboundOwner({ homeDir: home, isAlive: () => true }), null);
    write({ pid: 4_242, port: 70_000 });
    assert.equal(detectForeignInboundOwner({ homeDir: home, isAlive: () => true }), null);

    // Corrupt or empty registrations are not ownership either.
    fs.writeFileSync(runtimeFilePath, '{not json', 'utf8');
    assert.equal(detectForeignInboundOwner({ homeDir: home, isAlive: () => true }), null);
    fs.writeFileSync(runtimeFilePath, '', 'utf8');
    assert.equal(detectForeignInboundOwner({ homeDir: home, isAlive: () => true }), null);

    // A live foreign pid on a valid port is a real owner.
    write({ pid: 4_242, port: 8792, host: '127.0.0.1' });
    const owner = detectForeignInboundOwner({ homeDir: home, isAlive: () => true });
    assert.deepEqual(owner, { pid: 4_242, port: 8_792, runtimeFilePath });

    // An explicit runtimeFilePath wins over homeDir.
    const explicit = detectForeignInboundOwner({
      homeDir: path.join(home, 'nowhere'),
      runtimeFilePath,
      isAlive: () => true
    });
    assert.equal(explicit?.pid, 4_242);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('isProcessAlive reports this process alive and bogus pids dead', () => {
  assert.equal(isProcessAlive(process.pid), true);
  assert.equal(isProcessAlive(0), false);
  assert.equal(isProcessAlive(-1), false);
  assert.equal(isProcessAlive(Number.NaN), false);
  assert.equal(isProcessAlive('nope'), false);
});

test('MCP duplex_inbound_control start reports INBOUND_OWNED_BY_OTHER_PROCESS for a live foreign owner', async () => {
  const runtimeFile = path.join(TMP_HOME, 'inbound-runtime.json');
  const foreignPid = process.ppid;
  assert.ok(Number.isInteger(foreignPid) && foreignPid > 0 && foreignPid !== process.pid);
  const previous = fs.existsSync(runtimeFile) ? fs.readFileSync(runtimeFile, 'utf8') : null;
  try {
    fs.writeFileSync(
      runtimeFile,
      `${JSON.stringify({ host: '127.0.0.1', port: 8792, pid: foreignPid, mcpPath: '/mcp/foreign' })}\n`,
      'utf8'
    );
    const responses = await dispatch({
      jsonrpc: '2.0',
      id: 77,
      method: 'tools/call',
      params: { name: 'duplex_inbound_control', arguments: { action: 'start' } }
    });
    assert.equal(responses.length, 1);
    assert.equal(responses[0].id, 77);
    const payload = JSON.parse(responses[0].result.content[0].text);
    assert.equal(payload.ok, false);
    assert.equal(payload.code, 'INBOUND_OWNED_BY_OTHER_PROCESS');
    assert.equal(payload.pid, foreignPid);
    assert.equal(payload.port, 8792);
    // The foreign registration file is untouched by the refused start.
    assert.equal(JSON.parse(fs.readFileSync(runtimeFile, 'utf8')).pid, foreignPid);
  } finally {
    if (previous === null) fs.rmSync(runtimeFile, { force: true });
    else fs.writeFileSync(runtimeFile, previous, 'utf8');
  }
});

test('parseOptionalMaxCredits and MCP tools reject invalid explicit max_credits with INVALID_MAX_CREDITS', async () => {
  assert.deepEqual(parseOptionalMaxCredits(undefined), { ok: true, value: undefined });
  assert.deepEqual(parseOptionalMaxCredits(null), { ok: true, value: undefined });
  assert.deepEqual(parseOptionalMaxCredits(25), { ok: true, value: 25 });
  assert.equal(parseOptionalMaxCredits(-1).ok, false);
  assert.equal(parseOptionalMaxCredits(Number.NaN).ok, false);
  assert.equal(parseOptionalMaxCredits('bad').ok, false);

  const listed = await dispatch({ jsonrpc: '2.0', id: 80, method: 'tools/list' });
  const musicTool = listed[0].result.tools.find((t) => t.name === 'duplex_music_generate');
  assert.ok(musicTool?.inputSchema?.properties?.max_credits, 'duplex_music_generate schema must expose max_credits');

  for (const [id, name, args] of [
    [81, 'duplex_flow_generate', { kind: 'image', prompt: 'sunset', max_credits: -5 }],
    [82, 'duplex_music_generate', { prompt: 'lofi', max_credits: Number.NaN }]
  ]) {
    const responses = await dispatch({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args }
    });
    const payload = JSON.parse(responses[0].result.content[0].text);
    assert.equal(payload.ok, false);
    assert.equal(payload.code, 'INVALID_MAX_CREDITS');
  }
});
