// SPDX-License-Identifier: GPL-3.0-or-later
// @ts-check

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  sanitizeOutboundText,
  checkOutboundFileAllowed
} from '../mcp/src/core/dlp-guard.js';

test('redacts .env secrets, API keys, JWTs, PEM keys, and cookies in review mode', () => {
  const fakeGoogleKey = ['AIza', 'SyA1234567890abcdefghijklmnopqrstuvwx'].join('');
  const fakeOpenAiKey = ['sk', 'proj', 'abcdefghijklmnopqrstuvwxyz123456'].join('-');
  const fakeGhToken = ['ghp', '1234567890abcdefghijklmnopqrstuvwxyz'].join('_');
  const sample = [
    `GEMINI_API_KEY=${fakeGoogleKey}`,
    `OPENAI_API_KEY=${fakeOpenAiKey}`,
    `GITHUB_TOKEN=${fakeGhToken}`,
    'DATABASE_URL=postgres://admin:superSecretPass99@db.local:5432/app',
    'Cookie: __Secure-1PSID=g.a000secretcookievalue1234567890',
    'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signatureTokenValue123',
    ['-----BEGIN', ' PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw\n-----END', ' PRIVATE KEY-----'].join('')
  ].join('\n');

  const res = sanitizeOutboundText(sample, { mode: 'review' });
  assert.equal(res.blocked, false);
  assert.ok(res.redactedCount >= 7);
  assert.doesNotMatch(res.sanitizedText, /AIzaSy/);
  assert.doesNotMatch(res.sanitizedText, /sk-proj-/);
  assert.doesNotMatch(res.sanitizedText, /ghp_123456/);
  assert.doesNotMatch(res.sanitizedText, /superSecretPass99/);
  assert.doesNotMatch(res.sanitizedText, /g\.a000secretcookie/);
  assert.doesNotMatch(res.sanitizedText, /MIIEvQIBADAN/);
});

test('hard-blocks high-severity secrets in auto mode', () => {
  const fakeGhToken = ['ghp', '1234567890abcdefghijklmnopqrstuvwxyz'].join('_');
  const res = sanitizeOutboundText(`My key is ${fakeGhToken}`, {
    mode: 'auto'
  });
  assert.equal(res.blocked, true);
  assert.ok(res.blockReason);
  assert.doesNotMatch(res.sanitizedText, /ghp_123456/);
});

test('normalizes Windows and POSIX absolute paths without blocking auto mode', () => {
  const input = [
    'Error at C:\\Users\\Alice\\Projects\\demo\\src\\app.ts:42',
    'Also seen at /Users/alice/Documents/demo/src/app.ts:42',
    'Linux trace: /home/bob/work/app.js:10'
  ].join('\n');

  const res = sanitizeOutboundText(input, {
    mode: 'auto',
    workspaceRoot: 'C:\\Users\\Alice\\Projects\\demo'
  });
  assert.equal(res.blocked, false);
  assert.match(res.sanitizedText, /<WORKSPACE>\\src\\app\.ts:42/);
  assert.match(res.sanitizedText, /<LOCAL_HOME>\/Documents\/demo\/src\/app\.ts:42/);
  assert.match(res.sanitizedText, /<LOCAL_HOME>\/work\/app\.js:10/);
  assert.doesNotMatch(res.sanitizedText, /Alice|alice|bob/);
});

test('avoids false positives on safe placeholders, relative paths, and normal URLs', () => {
  const input = [
    'API_KEY=YOUR_API_KEY',
    'TOKEN=placeholder',
    'Check ./src/core/dlp-guard.js and https://flow.google.com/?hl=en'
  ].join('\n');

  const res = sanitizeOutboundText(input, { mode: 'auto' });
  assert.equal(res.blocked, false);
  assert.equal(res.redactedCount, 0);
  assert.equal(res.sanitizedText, input);
});

test('rejects .env and private key files from outbound attachments', () => {
  assert.equal(checkOutboundFileAllowed('C:\\proj\\.env').allowed, false);
  assert.equal(checkOutboundFileAllowed('/repo/.env.production').allowed, false);
  assert.equal(checkOutboundFileAllowed('/keys/server.pem').allowed, false);
  assert.equal(checkOutboundFileAllowed('C:\\proj\\src\\index.js').allowed, true);
});

test('redacts export-prefixed, indented, and case-insensitive dotenv assignments', () => {
  const input = [
    'export API_KEY=abcd1234efgh5678',
    '    STRIPE_SECRET=whsec_abcdefghijklmnop',
    'export GEMINI_api_key=zzzz9999yyyy8888',
    'plain_value=keep-me'
  ].join('\n');

  const res = sanitizeOutboundText(input, { mode: 'review' });
  assert.equal(res.redactedCount, 3);
  assert.doesNotMatch(res.sanitizedText, /abcd1234efgh5678/);
  assert.doesNotMatch(res.sanitizedText, /whsec_abcdefghijklmnop/);
  assert.doesNotMatch(res.sanitizedText, /zzzz9999yyyy8888/);
  assert.match(res.sanitizedText, /^export API_KEY=\[REDACTED:ENV_SECRET\]$/m);
  assert.match(res.sanitizedText, /^ {4}STRIPE_SECRET=\[REDACTED:ENV_SECRET\]$/m);
  assert.match(res.sanitizedText, /^export GEMINI_api_key=\[REDACTED:ENV_SECRET\]$/m);
  assert.match(res.sanitizedText, /^plain_value=keep-me$/m);
});

test('redacts JSON credential key/value pairs while keeping the payload parseable', () => {
  const input = JSON.stringify({
    apiKey: 'abcd1234efgh5678',
    secret: 's3cr3tValue99',
    token: 'tok_abcdef123456',
    password: 'p@ssw0rd123',
    access_token: 'ya29.abcdef123456',
    model: 'gemini-2.5-pro'
  });

  const res = sanitizeOutboundText(input, { mode: 'review' });
  assert.equal(res.redactedCount, 5);
  for (const leaked of ['abcd1234efgh5678', 's3cr3tValue99', 'tok_abcdef123456', 'p@ssw0rd123', 'ya29.abcdef123456']) {
    assert.equal(res.sanitizedText.includes(leaked), false, `leaked JSON value: ${leaked}`);
  }
  assert.match(res.sanitizedText, /"apiKey":"\[REDACTED:ENV_SECRET\]"/);
  assert.match(res.sanitizedText, /"access_token":"\[REDACTED:ENV_SECRET\]"/);
  assert.match(res.sanitizedText, /"model":"gemini-2\.5-pro"/);
  assert.doesNotThrow(() => JSON.parse(res.sanitizedText));
});

test('does not wave through short secrets that are not explicit placeholders', () => {
  // 5 characters - previously bypassed by the `length < 6` shortcut.
  const res = sanitizeOutboundText('PASSWORD=abc12', { mode: 'review' });
  assert.equal(res.redactedCount, 1);
  assert.equal(res.sanitizedText.includes('abc12'), false);

  // Real placeholders stay untouched, including short ones.
  const placeholders = sanitizeOutboundText(
    ['PASSWORD=changeme', 'TOKEN=<your-token>', 'SECRET=${SECRET_VALUE}', 'API_KEY=***', 'FLAG=true'].join('\n'),
    { mode: 'review' }
  );
  assert.equal(placeholders.redactedCount, 0);
});

test('redacts modern cloud and platform key prefixes', () => {
  // Assembled at runtime so synthetic fixtures never trigger static push-protection false positives.
  const secrets = [
    ['sk', 'live', '000000000000000000000001'].join('_'),
    ['sk', 'test', '51Habcdefghijklmnopqrst'].join('_'),
    ['npm', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('_'),
    ['hf', 'abcdefghijklmnopqrstuvwxyzABCD'].join('_'),
    ['GOCSPX', 'abcdefghijklmnopqrstuvwx'].join('-'),
    ['glpat', 'abcdefghijklmnopqrst'].join('-')
  ];

  const res = sanitizeOutboundText(secrets.join('\n'), { mode: 'auto' });
  assert.equal(res.blocked, true);
  assert.equal(res.redactedCount, secrets.length);
  for (const secret of secrets) {
    assert.equal(res.sanitizedText.includes(secret), false, `unredacted secret: ${secret}`);
  }
});

test('audit previews never leak head or tail fragments of the original secret', () => {
  const secret = ['ghp', '0123456789abcdefghijklmnopqrstuvwxyz'].join('_');
  const res = sanitizeOutboundText(`leaked ${secret}`, { mode: 'review' });
  const finding = res.findings.find((item) => item.ruleId === 'github-token');
  assert.ok(finding, 'github-token finding expected');
  assert.match(finding.preview, /^\[REDACTED:[a-z-]+:len=\d+\]$/);
  assert.equal(finding.preview.includes(secret.slice(0, 4)), false);
  assert.equal(finding.preview.includes(secret.slice(-2)), false);
  assert.equal(finding.preview.includes(secret.slice(-4)), false);
  assert.equal(res.sanitizedText.includes(secret), false);
});

test('normalizes non-home Windows drive paths without touching URLs or relative paths', () => {
  const input = [
    'Load error at E:\\workspace\\demo\\src\\file.js:12',
    'Also D:\\work\\notes.md',
    'Refs: https://flow.google.com/?hl=en and ./src/core/dlp-guard.js'
  ].join('\n');

  const res = sanitizeOutboundText(input, { mode: 'auto' });
  assert.equal(res.blocked, false);
  assert.match(res.sanitizedText, /<LOCAL_PATH>\/file\.js:12/);
  assert.match(res.sanitizedText, /<LOCAL_PATH>\/notes\.md/);
  assert.equal(res.sanitizedText.includes('workspace\\demo'), false);
  assert.equal(res.sanitizedText.includes('work\\notes'), false);
  assert.equal(/[A-Za-z]:\\/.test(res.sanitizedText), false);
  assert.match(res.sanitizedText, /https:\/\/flow\.google\.com\/\?hl=en/);
  assert.match(res.sanitizedText, /\.\/src\/core\/dlp-guard\.js/);
});

test('rejects the expanded sensitive-file blacklist from outbound attachments', () => {
  const blocked = [
    '.env',
    '.env.local',
    '.env.production',
    'prod-secret.env',
    'app.secret.env',
    '.npmrc',
    '.git-credentials',
    'credentials.json',
    'vault.kdbx',
    'client.p12',
    'client.pfx',
    'server.key',
    'server.pem',
    'id_rsa',
    'id_ed25519',
    'cookies.sqlite'
  ];
  for (const name of blocked) {
    const verdict = checkOutboundFileAllowed(`E:\\work\\proj\\${name}`);
    assert.equal(verdict.allowed, false, `${name} must be blocked`);
    assert.equal(typeof verdict.reason, 'string');
  }

  const allowed = ['src/index.js', 'README.md', 'docs/notes.txt', 'package.json', 'keys/id_rsa.pub'];
  for (const name of allowed) {
    assert.equal(checkOutboundFileAllowed(`/repo/${name}`).allowed, true, `${name} must be allowed`);
  }
});
