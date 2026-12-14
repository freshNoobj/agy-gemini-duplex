// SPDX-License-Identifier: GPL-3.0-or-later
// @ts-check

import os from 'node:os';
import { sanitizeOutboundText } from './dlp-guard.js';

/**
 * Normalize a `owner/name` repository slug.
 * An empty, whitespace-only, or non-string slug means the repository is private or not
 * published yet, so no GitHub Issue URL can exist for it (a forced URL would 404).
 * @param {unknown} value
 * @returns {string}
 */
function normalizeRepoSlug(value) {
  if (typeof value !== 'string') return '';
  return value.trim();
}

/**
 * Build a sanitized diagnostics payload, a pre-filled GitHub Issue URL (when the repo
 * slug is known), and a self-contained Markdown report for manual attachment.
 * Every free-form string passes through dlp-guard so secrets and user paths never leak.
 *
 * @param {{
 *   pluginVersion: string,
 *   repoSlug?: string | null,
 *   recentErrors?: string[],
 *   channel?: string,
 *   activeLocksCount?: number
 * }} input
 */
export function buildSanitizedDiagnostics(input) {
  const rawErrors = (input.recentErrors || []).join('\n');
  const dlp = sanitizeOutboundText(rawErrors, { mode: 'review' });

  const envSummary = {
    pluginVersion: input.pluginVersion,
    nodeVersion: process.version,
    platform: process.platform,
    release: os.release(),
    arch: process.arch,
    activeLocksCount: input.activeLocksCount ?? 0,
    redactedItemsInLogs: dlp.redactedCount
  };

  const reportLines = [
    '### Environment (Auto-Sanitized)',
    `- Plugin: \`${envSummary.pluginVersion}\``,
    `- OS: \`${envSummary.platform} ${envSummary.release} (${envSummary.arch})\``,
    `- Node.js: \`${envSummary.nodeVersion}\``,
    `- Active Workspace Locks: \`${envSummary.activeLocksCount}\``,
    '',
    '### Sanitized Error Summary',
    '```text',
    dlp.sanitizedText || '(no recent errors)',
    '```'
  ];

  const repoSlug = normalizeRepoSlug(input.repoSlug);

  /** @type {string | null} */
  let issueUrl = null;
  if (repoSlug) {
    const params = new URLSearchParams({
      template: 'bug_report.yml',
      title: `[Bug]: ${input.channel ? `[${input.channel}] ` : ''}`,
      version: envSummary.pluginVersion,
      runtime: `Node ${envSummary.nodeVersion}`,
      repro: reportLines.join('\n')
    });
    issueUrl = `https://github.com/${repoSlug}/issues/new?${params.toString()}`;
  }

  const markdownReport = [
    '# agy-gemini-duplex diagnostics report',
    '',
    '> Auto-sanitized local report. Secrets, cookies, and local user paths are redacted',
    '> before the text leaves this machine.',
    '',
    ...reportLines,
    '',
    '### Reporting',
    issueUrl
      ? `- Pre-filled GitHub Issue: ${issueUrl}`
      : '- This build points at a private or unpublished repository, so no GitHub Issue URL is generated.'
  ].join('\n');

  return {
    envSummary,
    sanitizedErrors: dlp.sanitizedText,
    redactedCount: dlp.redactedCount,
    issueUrl,
    markdownReport
  };
}
