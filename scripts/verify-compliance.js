// SPDX-License-Identifier: GPL-3.0-or-later
// @ts-check

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

const REQUIRED_FILES = [
  'LICENSE',
  'NOTICE',
  'LICENSES/GPL-3.0-or-later.txt',
  'LICENSES/MIT-Gemini-Bridge.txt',
  'LICENSES/ISC-flow-mcp.txt'
];

// Forbidden unlicensed repositories (must never appear in code or vendored text)
const FORBIDDEN_PATTERNS = [
  /WeZZard\/antigravity-flow/i,
  /Walkoud\/gemini-browser-mcp/i
];

const IGNORE_DIRS = new Set(['.git', 'node_modules', 'dist', 'coverage']);

/**
 * Binary/media extensions are skipped: decoding them as UTF-8 is meaningless, can be
 * extremely slow for large assets, and biases the forbidden-source scan with mojibake.
 */
const BINARY_EXTENSIONS = new Set([
  // images
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.tif', '.tiff', '.avif', '.psd',
  // audio / video
  '.mp3', '.mp4', '.wav', '.m4a', '.aac', '.ogg', '.flac', '.webm', '.mov', '.avi', '.mkv', '.m4v',
  // archives / documents
  '.zip', '.gz', '.tgz', '.bz2', '.7z', '.rar', '.pdf', '.docx', '.xlsx', '.pptx',
  // binaries / native objects
  '.exe', '.dll', '.so', '.dylib', '.node', '.wasm', '.class', '.jar', '.bin', '.dat',
  // fonts
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  // databases
  '.sqlite', '.sqlite3', '.db'
]);

/** @type {string[]} */
const errors = [];

for (const rel of REQUIRED_FILES) {
  const abs = path.join(repoRoot, rel);
  if (!fs.existsSync(abs) || fs.statSync(abs).size === 0) {
    errors.push(`Missing or empty compliance file: ${rel}`);
  }
}

/**
 * @param {string} absPath
 * @returns {boolean}
 */
function isBinaryAsset(absPath) {
  const ext = path.extname(absPath).toLowerCase();
  return ext !== '' && BINARY_EXTENSIONS.has(ext);
}

/**
 * Walk directory recursively without following symbolic links.
 * Skipping links keeps the scan from looping on cyclic links (and from escaping the repo).
 * @param {string} dir
 * @param {(absPath: string, relPath: string) => void} visitor
 */
function walk(dir, visitor) {
  /** @type {fs.Dirent[]} */
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return; // Unreadable directory: nothing to audit there.
  }
  for (const entry of entries) {
    if (IGNORE_DIRS.has(entry.name)) continue;
    if (entry.isSymbolicLink()) continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(abs, visitor);
      continue;
    }
    if (!entry.isFile()) continue;
    const rel = path.relative(repoRoot, abs).replace(/\\/g, '/');
    visitor(abs, rel);
  }
}

walk(repoRoot, (abs, rel) => {
  if (rel === 'scripts/verify-compliance.js') return;
  if (isBinaryAsset(abs)) return;

  /** @type {string} */
  let content;
  try {
    content = fs.readFileSync(abs, 'utf8');
  } catch {
    return; // Unreadable file: skip rather than crash the audit.
  }

  for (const pattern of FORBIDDEN_PATTERNS) {
    if (pattern.test(content)) {
      errors.push(`Forbidden unlicensed source reference (${pattern}) found in ${rel}`);
    }
  }

  if (rel.startsWith('mcp/src/') && rel.endsWith('.js')) {
    const firstLine = content.split(/\r?\n/, 1)[0] || '';
    if (!firstLine.includes('SPDX-License-Identifier:')) {
      errors.push(`Missing SPDX-License-Identifier header in ${rel}`);
    }
  }
});

if (errors.length > 0) {
  console.error('Compliance audit FAILED:');
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}

console.log('Compliance audit PASSED: licenses, NOTICE, SPDX headers, and forbidden-source scan clean.');
