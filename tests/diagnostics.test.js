// SPDX-License-Identifier: GPL-3.0-or-later
// @ts-check

import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSanitizedDiagnostics } from '../mcp/src/core/diagnostics.js';

test('sanitizes secrets and user paths in diagnostics and GitHub Issue URL', () => {
  const diag = buildSanitizedDiagnostics({
    pluginVersion: '0.1.0-alpha.0',
    repoSlug: 'example/agy-gemini-duplex',
    channel: 'flow-media',
    activeLocksCount: 1,
    recentErrors: [
      'Failed reading C:\\Users\\PrivateName\\secret\\file.txt',
      'Cookie: __Secure-1PSID=verySecretCookieValue99999',
      'API_KEY=sk-proj-secretValueShouldNeverLeak123456'
    ]
  });

  assert.ok(diag.redactedCount >= 3);
  assert.doesNotMatch(diag.sanitizedErrors, /PrivateName/);
  assert.doesNotMatch(diag.sanitizedErrors, /verySecretCookieValue99999/);
  assert.doesNotMatch(diag.sanitizedErrors, /secretValueShouldNeverLeak123456/);
  assert.match(diag.issueUrl, /^https:\/\/github\.com\/example\/agy-gemini-duplex\/issues\/new\?/);
  assert.doesNotMatch(decodeURIComponent(diag.issueUrl), /PrivateName|verySecretCookieValue99999|secretValueShouldNeverLeak123456/);
  assert.match(diag.markdownReport, /^# agy-gemini-duplex diagnostics report/);
  assert.match(diag.markdownReport, /Pre-filled GitHub Issue: https:\/\/github\.com\/example\/agy-gemini-duplex/);
  assert.doesNotMatch(diag.markdownReport, /PrivateName|verySecretCookieValue99999|secretValueShouldNeverLeak123456/);
});

test('falls back to a sanitized local Markdown report when repoSlug is empty', () => {
  for (const repoSlug of ['', '   ', null, undefined]) {
    const diag = buildSanitizedDiagnostics({
      pluginVersion: '0.1.0-alpha.0',
      repoSlug,
      channel: 'flow-media',
      activeLocksCount: 2,
      recentErrors: [
        'Failed reading C:\\Users\\PrivateName\\secret\\file.txt',
        'Cookie: __Secure-1PSID=verySecretCookieValue99999'
      ]
    });

    assert.equal(diag.issueUrl, null, `no Issue URL for repoSlug=${JSON.stringify(repoSlug)}`);
    assert.equal(typeof diag.markdownReport, 'string');
    assert.match(diag.markdownReport, /^# agy-gemini-duplex diagnostics report/);
    assert.match(diag.markdownReport, /### Environment \(Auto-Sanitized\)/);
    assert.match(diag.markdownReport, /### Sanitized Error Summary/);
    assert.match(diag.markdownReport, /private or unpublished repository/);
    assert.match(diag.markdownReport, /<LOCAL_HOME>/);
    assert.doesNotMatch(diag.markdownReport, /PrivateName/);
    assert.doesNotMatch(diag.markdownReport, /verySecretCookieValue99999/);
    assert.doesNotMatch(diag.markdownReport, /github\.com/, 'no GitHub URL may be assembled from an empty slug');
    assert.ok(diag.redactedCount >= 2);
  }
});

test('markdownReport stays free of secrets and paths even with no recent errors', () => {
  const diag = buildSanitizedDiagnostics({ pluginVersion: '0.1.0', repoSlug: '' });
  assert.equal(diag.issueUrl, null);
  assert.equal(diag.redactedCount, 0);
  assert.match(diag.markdownReport, /\(no recent errors\)/);
  assert.match(diag.markdownReport, /Plugin: `0\.1\.0`/);
  assert.doesNotMatch(diag.markdownReport, /https:\/\/github\.com/);
});
