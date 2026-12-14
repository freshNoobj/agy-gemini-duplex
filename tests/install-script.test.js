// SPDX-License-Identifier: GPL-3.0-or-later
// @ts-check

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const installPs1 = path.join(repoRoot, 'scripts', 'install.ps1');
const installSh = path.join(repoRoot, 'scripts', 'install.sh');
const repoName = path.basename(repoRoot);
const isWindows = process.platform === 'win32';

/** @type {string | null | undefined} */
let cachedPowerShell;
/** @type {string | null | undefined} */
let cachedBash;

/**
 * Sandbox root under os.tmpdir(). Never points at the real home directory:
 * USERPROFILE/HOME are redirected into the sandbox for every child process so
 * ~/.gemini and the %USERPROFILE%\.agy-gemini-duplex runtime directory can
 * never be touched by these tests.
 * @param {import('node:test').TestContext} t
 * @returns {{ root: string, home: string }}
 */
function makeSandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-install-guard-'));
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, home };
}

/**
 * Sorted recursive listing (directories keep a trailing slash) used to prove
 * that a refused install deleted nothing.
 * @param {string} dir
 * @returns {string[]}
 */
function listTree(dir) {
  /** @type {string[]} */
  const entries = [];
  /**
   * @param {string} current
   * @param {string} prefix
   */
  const walk = (current, prefix) => {
    const items = fs
      .readdirSync(current, { withFileTypes: true })
      .sort((left, right) => left.name.localeCompare(right.name));
    for (const item of items) {
      const rel = prefix ? `${prefix}/${item.name}` : item.name;
      entries.push(item.isDirectory() ? `${rel}/` : rel);
      if (item.isDirectory()) walk(path.join(current, item.name), rel);
    }
  };
  walk(dir, '');
  return entries;
}

/**
 * Paths handed to bash use forward slashes so Git Bash / MSYS accepts them.
 * @param {string} target
 * @returns {string}
 */
function toShellPath(target) {
  return isWindows ? target.replace(/\\/g, '/') : target;
}

/**
 * @returns {string | null}
 */
function getPowerShell() {
  if (cachedPowerShell !== undefined) return cachedPowerShell;
  cachedPowerShell = null;
  if (!isWindows) return cachedPowerShell;
  for (const candidate of ['powershell.exe', 'pwsh.exe', 'pwsh']) {
    const probe = spawnSync(candidate, ['-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.Major'], {
      encoding: 'utf8',
      timeout: 60000
    });
    if (probe.status === 0) {
      cachedPowerShell = candidate;
      break;
    }
  }
  return cachedPowerShell;
}

/**
 * @returns {string | null}
 */
function getBash() {
  if (cachedBash !== undefined) return cachedBash;
  cachedBash = null;
  // scripts/install.sh targets POSIX hosts (macOS/Linux); Windows uses scripts/install.ps1.
  // Running install.sh under MSYS/Git Bash on Windows hangs on path/NativeMessaging host checks.
  if (isWindows) return cachedBash;
  /** @type {string[]} */
  const candidates = [];
  if (process.env.BASH) candidates.push(process.env.BASH);
  candidates.push('bash', '/bin/bash', '/usr/bin/bash');
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ['-c', 'echo ok'], { encoding: 'utf8', timeout: 60000 });
    if (probe.status === 0 && (probe.stdout ?? '').includes('ok')) {
      cachedBash = candidate;
      break;
    }
  }
  return cachedBash;
}

/**
 * A sandboxed directory that always fails the ownership gate.
 * @param {string} root
 * @param {string} name
 * @returns {string}
 */
function createForeignDir(root, name) {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, 'my-notes'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'do not delete me\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'my-notes', 'keep.md'), '# keep\n', 'utf8');
  return dir;
}

/**
 * @param {import('node:test').TestContext} t
 * @param {string} output
 * @param {string} label
 */
function assertNotBlockedByPolicy(t, output, label) {
  if (/is not digitally signed|cannot be loaded|AuthorizationManager|running scripts is disabled/i.test(output)) {
    t.skip(`${label} is blocked by the PowerShell execution policy on this machine`);
    return true;
  }
  return false;
}

/**
 * @param {{ installDir: string, home: string, checkOnly?: boolean }} options
 * @returns {{ status: number | null, output: string, shell: string }}
 */
function runInstallPs(options) {
  const shell = getPowerShell();
  assert.ok(shell, 'PowerShell is required to exercise scripts/install.ps1');
  const args = [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    installPs1,
    '-SkipVerify',
    '-InstallDir',
    options.installDir
  ];
  if (options.checkOnly) args.push('-CheckOnly');
  const result = spawnSync(shell, args, {
    encoding: 'utf8',
    timeout: 120000,
    cwd: repoRoot,
    env: {
      ...process.env,
      USERPROFILE: options.home,
      HOME: options.home,
      LOCALAPPDATA: path.join(options.home, 'AppData', 'Local'),
      APPDATA: path.join(options.home, 'AppData', 'Roaming')
    }
  });
  return { status: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}`, shell };
}

/**
 * @param {{ installDir: string, home: string, checkOnly?: boolean }} options
 * @returns {{ status: number | null, output: string }}
 */
function runInstallSh(options) {
  const shell = getBash();
  assert.ok(shell, 'bash is required to exercise scripts/install.sh');
  const args = [installSh, '--install-dir', toShellPath(options.installDir), '--skip-verify'];
  if (options.checkOnly) args.push('--check-only');
  const result = spawnSync(shell, args, {
    encoding: 'utf8',
    timeout: 120000,
    cwd: repoRoot,
    env: { ...process.env, HOME: toShellPath(options.home), USERPROFILE: options.home, NODE_NO_WARNINGS: '1' }
  });
  return { status: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}` };
}

/**
 * A directory next to the repository whose name only shares the repository
 * name prefix (e.g. `<repo>-other`). It must never be treated as a repository
 * subdirectory.
 * @param {import('node:test').TestContext} t
 * @returns {string | null}
 */
function createSiblingPrefixDir(t) {
  const parent = path.dirname(repoRoot);
  const sibling = path.join(parent, `${repoName}-other-${process.pid}-${Date.now()}`);
  try {
    fs.mkdirSync(sibling, { recursive: false });
  } catch {
    return null;
  }
  t.after(() => {
    fs.rmSync(sibling, { recursive: true, force: true });
  });
  return sibling;
}

/**
 * @param {import('node:test').TestContext} t
 */
function requirePowerShell(t) {
  const shell = getPowerShell();
  if (!shell) {
    t.skip('PowerShell is not available on this machine');
    return null;
  }
  return shell;
}

// ---------------------------------------------------------------------------
// scripts/install.ps1
// ---------------------------------------------------------------------------

test('install.ps1 refuses an install directory inside the repository and deletes nothing', (t) => {
  if (!requirePowerShell(t)) return;

  const { home } = makeSandbox(t);
  const target = path.join(repoRoot, 'mcp');
  const before = listTree(target);
  const repoBefore = listTree(repoRoot).filter((entry) => entry.startsWith('mcp/') || !entry.includes('/'));

  const result = runInstallPs({ installDir: target, home });
  if (assertNotBlockedByPolicy(t, result.output, 'install.ps1')) return;

  assert.notEqual(result.status, 0, 'installing into <repo>/mcp must fail');
  assert.match(result.output, /inside the repository/i, 'the failure must name the in-repository guard');
  assert.deepEqual(listTree(target), before, 'the repository subdirectory must be untouched');
  assert.deepEqual(
    listTree(repoRoot).filter((entry) => entry.startsWith('mcp/') || !entry.includes('/')),
    repoBefore,
    'the repository tree must be untouched'
  );
  assert.equal(fs.existsSync(path.join(target, 'plugin.json')), false, 'nothing may be copied into the checkout');
});

test('install.ps1 refuses case variants of an in-repository directory', (t) => {
  if (!requirePowerShell(t)) return;

  const { home } = makeSandbox(t);
  const target = `${repoRoot}\\MCP`.toUpperCase();
  const result = runInstallPs({ installDir: target, home, checkOnly: true });
  if (assertNotBlockedByPolicy(t, result.output, 'install.ps1')) return;

  assert.notEqual(result.status, 0, 'path comparison must be case-insensitive on Windows');
  assert.match(result.output, /inside the repository/i);
});

test('install.ps1 refuses the repository root and its ancestors', (t) => {
  if (!requirePowerShell(t)) return;

  const { home } = makeSandbox(t);
  for (const [label, target, pattern] of [
    ['repository root', repoRoot, /repository root/i],
    ['repository ancestor', path.dirname(repoRoot), /ancestor of the repository root/i]
  ]) {
    const result = runInstallPs({ installDir: target, home, checkOnly: true });
    if (assertNotBlockedByPolicy(t, result.output, 'install.ps1')) return;
    assert.notEqual(result.status, 0, `${label} must be refused`);
    assert.match(result.output, pattern, `${label} refusal message`);
  }
});

test('install.ps1 refuses a non-empty directory that is not an agy-gemini-duplex install', (t) => {
  if (!requirePowerShell(t)) return;

  const { root, home } = makeSandbox(t);
  const target = createForeignDir(root, 'stranger');
  const before = listTree(target);
  const result = runInstallPs({ installDir: target, home });
  if (assertNotBlockedByPolicy(t, result.output, 'install.ps1')) return;

  assert.notEqual(result.status, 0, 'a foreign non-empty directory must be refused');
  assert.match(result.output, /does not contain an agy-gemini-duplex install/i);
  assert.deepEqual(listTree(target), before, 'no file may be deleted from a foreign directory');
  assert.equal(fs.readFileSync(path.join(target, 'notes.txt'), 'utf8'), 'do not delete me\n');
  assert.equal(fs.existsSync(path.join(target, 'plugin.json')), false, 'nothing may be written into a refused directory');
});

test('install.ps1 refuses a non-directory entry at the install path', (t) => {
  if (!requirePowerShell(t)) return;

  const { root, home } = makeSandbox(t);
  const target = path.join(root, 'not-a-dir');
  fs.writeFileSync(target, 'plain file\n', 'utf8');
  const result = runInstallPs({ installDir: target, home });
  if (assertNotBlockedByPolicy(t, result.output, 'install.ps1')) return;

  assert.notEqual(result.status, 0);
  assert.equal(fs.readFileSync(target, 'utf8'), 'plain file\n', 'the file must not be replaced or removed');
});

test('install.ps1 accepts a sibling directory that only shares the repository name prefix', (t) => {
  if (!requirePowerShell(t)) return;

  const { home } = makeSandbox(t);
  const sibling = createSiblingPrefixDir(t);
  if (!sibling) {
    t.skip('cannot create a sibling directory next to the repository');
    return;
  }
  assert.ok(path.basename(sibling).startsWith(repoName), 'the sibling must share the repository name prefix');

  const result = runInstallPs({ installDir: sibling, home, checkOnly: true });
  if (assertNotBlockedByPolicy(t, result.output, 'install.ps1')) return;

  assert.equal(result.status, 0, `a name-prefix sibling must not be treated as a subdirectory:\n${result.output}`);
  assert.match(result.output, /install path is allowed/i);
});

test('install.ps1 accepts an existing agy-gemini-duplex install directory', (t) => {
  if (!requirePowerShell(t)) return;

  const { root, home } = makeSandbox(t);
  const nested = path.join(root, 'previous-install');
  fs.mkdirSync(path.join(nested, '.antigravity-plugin'), { recursive: true });
  fs.writeFileSync(path.join(nested, '.antigravity-plugin', 'plugin.json'), '{"name":"agy-gemini-duplex"}\n', 'utf8');
  const rootManifest = path.join(root, 'previous-install-root-manifest');
  fs.mkdirSync(rootManifest, { recursive: true });
  fs.writeFileSync(path.join(rootManifest, 'plugin.json'), '{"name":"agy-gemini-duplex","version":"0.0.1"}\n', 'utf8');

  for (const [label, target] of [
    ['.antigravity-plugin/plugin.json marker', nested],
    ['root plugin.json marker', rootManifest]
  ]) {
    const result = runInstallPs({ installDir: target, home, checkOnly: true });
    if (assertNotBlockedByPolicy(t, result.output, 'install.ps1')) return;
    assert.equal(result.status, 0, `${label} must be recognised as a previous install:\n${result.output}`);
    assert.match(result.output, /Target state\s+:\s+owned/i, `${label} must report an owned target`);
  }
});

// ---------------------------------------------------------------------------
// scripts/install.sh
// ---------------------------------------------------------------------------

test('install.sh parses cleanly and keeps both guard directions', () => {
  const shSource = fs.readFileSync(installSh, 'utf8');
  const psSource = fs.readFileSync(installPs1, 'utf8');

  const bash = getBash();
  if (bash) {
    const syntax = spawnSync(bash, ['-n', installSh], { encoding: 'utf8', timeout: 60000 });
    assert.equal(syntax.status, 0, `bash -n must accept install.sh:\n${syntax.stderr ?? ''}`);
  }

  for (const [label, scriptSource] of [
    ['install.sh', shSource],
    ['install.ps1', psSource]
  ]) {
    assert.match(scriptSource, /inside the repository/i, `${label} must keep the in-repository guard`);
    assert.match(scriptSource, /ancestor of the repository root/i, `${label} must keep the ancestor guard`);
    assert.match(
      scriptSource,
      /does not contain an agy-gemini-duplex install/i,
      `${label} must keep the foreign-directory refusal`
    );
  }
});

test('install.sh refuses an install directory inside the repository and deletes nothing', (t) => {
  if (!getBash()) {
    t.skip('bash is not available on this machine');
    return;
  }

  const { home } = makeSandbox(t);
  const target = path.join(repoRoot, 'mcp');
  const before = listTree(target);

  const checkOnly = runInstallSh({ installDir: target, home, checkOnly: true });
  assert.notEqual(checkOnly.status, 0, '--check-only must refuse a repository subdirectory');
  assert.match(checkOnly.output, /inside the repository/i);

  const real = runInstallSh({ installDir: target, home });
  assert.notEqual(real.status, 0, 'the real run must refuse a repository subdirectory');
  assert.match(real.output, /inside the repository/i);
  assert.deepEqual(listTree(target), before, 'the repository subdirectory must be untouched');
  assert.equal(fs.existsSync(path.join(target, 'plugin.json')), false, 'nothing may be copied into the checkout');
});

test('install.sh refuses a non-empty directory that is not an agy-gemini-duplex install', (t) => {
  if (!getBash()) {
    t.skip('bash is not available on this machine');
    return;
  }

  const { root, home } = makeSandbox(t);
  const target = createForeignDir(root, 'stranger');
  const before = listTree(target);

  const result = runInstallSh({ installDir: target, home });
  assert.notEqual(result.status, 0, 'a foreign non-empty directory must be refused');
  assert.match(result.output, /does not contain an agy-gemini-duplex install/i);
  assert.deepEqual(listTree(target), before, 'no file may be deleted from a foreign directory');
  assert.equal(fs.readFileSync(path.join(target, 'notes.txt'), 'utf8'), 'do not delete me\n');
});

test('install.sh accepts a sibling directory that only shares the repository name prefix', (t) => {
  if (!getBash()) {
    t.skip('bash is not available on this machine');
    return;
  }

  const { home } = makeSandbox(t);
  const sibling = createSiblingPrefixDir(t);
  if (!sibling) {
    t.skip('cannot create a sibling directory next to the repository');
    return;
  }

  const result = runInstallSh({ installDir: sibling, home, checkOnly: true });
  assert.equal(result.status, 0, `a name-prefix sibling must not be treated as a subdirectory:\n${result.output}`);
  assert.match(result.output, /install path is allowed/i);
});

test('install.sh accepts an existing agy-gemini-duplex install directory', (t) => {
  if (!getBash()) {
    t.skip('bash is not available on this machine');
    return;
  }

  const { root, home } = makeSandbox(t);
  const target = path.join(root, 'previous-install');
  fs.mkdirSync(path.join(target, 'mcp'), { recursive: true });
  fs.writeFileSync(path.join(target, 'plugin.json'), '{"name":"agy-gemini-duplex"}\n', 'utf8');

  const result = runInstallSh({ installDir: target, home, checkOnly: true });
  assert.equal(result.status, 0, `an owned directory must be accepted:\n${result.output}`);
  assert.match(result.output, /Target state\s+:\s+owned/);
});

test('install.sh clears an owned directory, copies the bundle, and never reaches the real home', (t) => {
  if (!getBash()) {
    t.skip('bash is not available on this machine');
    return;
  }

  const { root, home } = makeSandbox(t);
  const target = path.join(root, 'upgrade-target');
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, 'plugin.json'), '{"name":"agy-gemini-duplex","version":"0.0.9"}\n', 'utf8');
  fs.writeFileSync(path.join(target, 'stale-from-previous-version.txt'), 'stale\n', 'utf8');

  // The Native Messaging step refuses non-macOS/non-Linux hosts, so this run
  // stops after the copy. Everything it touches lives in the sandbox HOME.
  const result = runInstallSh({ installDir: target, home });
  assert.equal(fs.existsSync(path.join(target, 'stale-from-previous-version.txt')), false, 'a recognised install must be cleaned before copying');
  assert.equal(fs.existsSync(path.join(target, 'plugin.json')), true, 'the installed plugin.json must be written');
  assert.equal(fs.existsSync(path.join(target, '.antigravity-plugin', 'plugin.json')), true, 'the bundle must be copied');
  assert.equal(fs.existsSync(path.join(target, 'mcp', 'src', 'inbound', 'native-host.js')), true, 'the runtime entry point must be copied');
  const installedManifest = JSON.parse(fs.readFileSync(path.join(target, 'plugin.json'), 'utf8'));
  assert.equal(installedManifest.name, 'agy-gemini-duplex', 'the installed manifest must be the plugin manifest');
  assert.match(result.output, /Installed bundle:/);
  assert.equal(fs.existsSync(path.join(home, '.gemini')), false, 'the sandbox home must never receive a plugin directory');
});
