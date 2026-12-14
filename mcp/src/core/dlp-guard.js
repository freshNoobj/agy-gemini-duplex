// SPDX-License-Identifier: GPL-3.0-or-later
// @ts-check

/**
 * @typedef {Object} DlpFinding
 * @property {string} ruleId
 * @property {'high' | 'medium'} severity
 * @property {string} category
 * @property {string} preview
 */

/**
 * @typedef {Object} DlpResult
 * @property {string} sanitizedText
 * @property {boolean} blocked
 * @property {string | null} blockReason
 * @property {DlpFinding[]} findings
 * @property {number} redactedCount
 */

/**
 * Explicit safe-placeholder vocabulary. Anything not in this list is treated as a
 * real secret, so short values (e.g. a 5-character password) are never waved through
 * just because they are short.
 */
const PLACEHOLDER_EXACT = new Set([
  'changeme',
  'change-me',
  'change_me',
  'redacted',
  'placeholder',
  'todo',
  'none',
  'null',
  'undefined',
  'true',
  'false',
  'n/a',
  'na'
]);

/** @type {RegExp[]} */
const PLACEHOLDER_PATTERNS = [
  /^<[^<>]{0,120}>$/, // <your-api-key>
  /^\$\{[^}]{0,120}\}$/, // ${ENV_VAR}
  /^\{\{[^}]{0,120}\}\}$/, // {{ secret }}
  /^\*{3,}$/, // ***
  /^x{3,}$/i, // xxx / xxxxxxx
  /^(?:your|example|dummy|sample|fake|test|placeholder)[\s._-][\w.-]{0,80}$/i, // your_api_key, example-token
  /^(?:your|example|dummy|sample|fake|test|placeholder)[\w.-]{0,80}$/i, // placeholderXYZ
  /^\[REDACTED[^\]]*\]$/i // already-redacted output, avoid double reporting
];

/**
 * Detect obvious non-secret placeholders. Length is deliberately *not* used as a
 * shortcut: a 5-character password must still be redacted.
 * @param {string} value
 * @returns {boolean}
 */
function isSafePlaceholder(value) {
  const trimmed = String(value ?? '')
    .trim()
    .replace(/^["'`]|["'`]$/g, '')
    .trim();
  if (!trimmed) return true;
  if (PLACEHOLDER_EXACT.has(trimmed.toLowerCase())) return true;
  return PLACEHOLDER_PATTERNS.some((pattern) => pattern.test(trimmed));
}

/**
 * Mask a sensitive match for safe audit previews. Never exposes any substring of the
 * original secret (no head fragment, no tail fragment) - only the rule id and length.
 * @param {string} raw
 * @param {string} ruleId
 * @returns {string}
 */
function maskPreview(raw, ruleId) {
  const text = String(raw ?? '');
  return `[REDACTED:${ruleId || 'unknown'}:len=${text.length}]`;
}

/**
 * Sensitive key fragments for dotenv / JSON style assignments (case-insensitive).
 * Kept as a source string so both assignment shapes share one vocabulary.
 */
const SECRET_KEY_TOKEN =
  '(?:secret|token|passw(?:or)?d|api[_-]?key|private[_-]?key|access[_-]?key|database[_-]?url|client[_-]?secret|credential|authorization)';

/**
 * Matches `KEY=value`, `export KEY=value`, indented assignments, and JSON
 * `"key": "value"` pairs where the key names a credential. The lead group accepts
 * a line start, a newline, or a JSON/JS structural delimiter so `{"apiKey": "..."}`
 * and `{ secret: '...' }` are covered too.
 * Groups: 1 = lead, 2 = key part incl. separator, 3 = raw value.
 */
const DOTENV_SECRET_ASSIGNMENT_RE = new RegExp(
  `(^|[\\r\\n]+|[{\\[,;])([ \\t]*(?:export[ \\t]+)?["']?[A-Za-z0-9_.-]*${SECRET_KEY_TOKEN}[A-Za-z0-9_.-]*["']?[ \\t]*[:=][ \\t]*)(\\$\\{[^}\\r\\n]*\\}|"[^"\\r\\n]*"|'[^'\\r\\n]*'|[^\\s#,\\r\\n}]+)`,
  'gi'
);

/** Boundary-aware credential key matcher applied after camelCase normalization. */
const SENSITIVE_KEY_RE = new RegExp(
  `(?:^|[_.\\-])(?:${SECRET_KEY_TOKEN})(?:$|[_.\\-])`,
  'i'
);

/**
 * Extract the bare key name from the `keyPart` capture (drops indentation, an
 * `export ` prefix, surrounding quotes, and the trailing `=` / `:` separator).
 * @param {string} keyPart
 * @returns {string}
 */
function extractKeyName(keyPart) {
  return String(keyPart ?? '')
    .replace(/^[ \t]*(?:export[ \t]+)?/i, '')
    .replace(/[ \t]*[:=][ \t]*$/, '')
    .replace(/["'`]/g, '')
    .trim();
}

/**
 * Reject look-alike keys such as `tokenizer`, `passwordPolicy`, or `tokenCount` so the
 * widened assignment rule does not redact ordinary counters and identifiers.
 * @param {string} keyName
 * @returns {boolean}
 */
function keyLooksSensitive(keyName) {
  if (!keyName) return false;
  const normalized = keyName.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
  return SENSITIVE_KEY_RE.test(normalized);
}

/** @type {Array<{ id: string, severity: 'high' | 'medium', category: string, regex: RegExp, replacement: (match: string, ...args: any[]) => string | null }>} */
const RULES = [
  {
    id: 'pem-private-key',
    severity: 'high',
    category: 'private_key',
    regex: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g,
    replacement: () => '[REDACTED:PRIVATE_KEY]'
  },
  {
    id: 'google-api-key',
    severity: 'high',
    category: 'api_key',
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    replacement: () => '[REDACTED:GOOGLE_API_KEY]'
  },
  {
    id: 'google-oauth-client-secret',
    severity: 'high',
    category: 'api_key',
    regex: /\bGOCSPX-[A-Za-z0-9_-]{10,}\b/g,
    replacement: () => '[REDACTED:GOOGLE_OAUTH_SECRET]'
  },
  {
    id: 'openai-anthropic-key',
    severity: 'high',
    category: 'api_key',
    regex: /\bsk-(?:proj-|ant-api\d+-)?[A-Za-z0-9_-]{20,}\b/g,
    replacement: () => '[REDACTED:API_KEY]'
  },
  {
    id: 'stripe-key',
    severity: 'high',
    category: 'api_key',
    regex: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}\b/g,
    replacement: () => '[REDACTED:STRIPE_KEY]'
  },
  {
    id: 'npm-token',
    severity: 'high',
    category: 'api_key',
    regex: /\bnpm_[A-Za-z0-9]{30,}\b/g,
    replacement: () => '[REDACTED:NPM_TOKEN]'
  },
  {
    id: 'huggingface-token',
    severity: 'high',
    category: 'api_key',
    regex: /\bhf_[A-Za-z0-9]{20,}\b/g,
    replacement: () => '[REDACTED:HF_TOKEN]'
  },
  {
    id: 'gitlab-token',
    severity: 'high',
    category: 'api_key',
    regex: /\bglpat-[A-Za-z0-9_-]{20,}\b/g,
    replacement: () => '[REDACTED:GITLAB_TOKEN]'
  },
  {
    id: 'github-token',
    severity: 'high',
    category: 'api_key',
    regex: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/g,
    replacement: () => '[REDACTED:GITHUB_TOKEN]'
  },
  {
    id: 'aws-access-key',
    severity: 'high',
    category: 'api_key',
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replacement: () => '[REDACTED:AWS_ACCESS_KEY]'
  },
  {
    id: 'slack-token',
    severity: 'high',
    category: 'api_key',
    regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
    replacement: () => '[REDACTED:SLACK_TOKEN]'
  },
  {
    id: 'jwt-token',
    severity: 'high',
    category: 'token',
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replacement: () => '[REDACTED:JWT]'
  },
  {
    id: 'auth-bearer-header',
    severity: 'high',
    category: 'auth_header',
    regex: /\b(Authorization\s*:\s*Bearer\s+)([^\s'"]{10,})/gi,
    replacement: (_m, prefix, token) => (isSafePlaceholder(token) ? null : `${prefix}[REDACTED:BEARER_TOKEN]`)
  },
  {
    id: 'cookie-secret',
    severity: 'high',
    category: 'cookie',
    regex: /\b((?:__Secure-1PSID(?:TS|CC)?|__Secure-3PSID(?:TS|CC)?|SAPISID|HSID|SSID|SID|Cookie)\s*[:=]\s*)([^\s;\r\n]{8,})/gi,
    replacement: (_m, prefix, val) => (isSafePlaceholder(val) ? null : `${prefix}[REDACTED:COOKIE]`)
  },
  {
    id: 'dotenv-secret-assignment',
    severity: 'high',
    category: 'dotenv',
    regex: DOTENV_SECRET_ASSIGNMENT_RE,
    replacement: (_m, lead, keyPart, rawValue) => {
      if (!keyLooksSensitive(extractKeyName(keyPart))) return null;
      if (isSafePlaceholder(rawValue)) return null;
      const quote = rawValue.slice(0, 1);
      const isQuoted =
        rawValue.length >= 2 && (quote === '"' || quote === "'") && rawValue.endsWith(quote);
      const masked = isQuoted ? `${quote}[REDACTED:ENV_SECRET]${quote}` : '[REDACTED:ENV_SECRET]';
      return `${lead}${keyPart}${masked}`;
    }
  },
  {
    id: 'windows-user-path',
    severity: 'medium',
    category: 'local_path',
    regex: /\b[A-Za-z]:\\Users\\[^\\\s"'`<>|]+(?:\\[^\s"'`<>|]*)?/g,
    replacement: (match) => {
      const rest = match.replace(/^[A-Za-z]:\\Users\\[^\\\s"'`<>|]+/, '');
      return `<LOCAL_HOME>${rest.replace(/\\/g, '/')}`;
    }
  },
  {
    id: 'posix-user-path',
    severity: 'medium',
    category: 'local_path',
    regex: /(^|[\s"'`(])(\/(?:Users|home)\/[^/\s"'`<>|]+(?:\/[^\s"'`<>|]*)?)/g,
    replacement: (_m, lead, fullPath) => {
      const rest = fullPath.replace(/^\/(?:Users|home)\/[^/\s"'`<>|]+/, '');
      return `${lead}<LOCAL_HOME>${rest}`;
    }
  },
  {
    // Non-home Windows drive paths (E:\..., D:\...) leak personal disk layout.
    // Collapse them to <LOCAL_PATH>/<basename> while keeping the file name and any
    // trailing `:line:col` suffix so diagnostics stay actionable. Runs after the
    // <LOCAL_HOME> / <WORKSPACE> rules so already-normalized text is untouched.
    id: 'windows-drive-path',
    severity: 'medium',
    category: 'local_path',
    regex: /\b[A-Za-z]:[\\/][^\s"'`<>|*?\r\n]*/g,
    replacement: (match) => {
      const lineSuffixMatch = /((?::\d+)+)$/.exec(match);
      const lineSuffix = lineSuffixMatch ? lineSuffixMatch[1] : '';
      const pathPart = lineSuffix ? match.slice(0, -lineSuffix.length) : match;
      const segments = pathPart.split(/[\\/]/).filter(Boolean);
      // segments[0] is the drive itself; require at least one real path segment.
      const base = segments.length > 1 ? segments[segments.length - 1] : '';
      return base ? `<LOCAL_PATH>/${base}${lineSuffix}` : '<LOCAL_PATH>';
    }
  }
];

/**
 * Scan and sanitize outbound text before dispatching to Web Gemini, Flow, or GitHub Issues.
 *
 * - In `'review'` mode: redacts secrets and normalizes local paths; sets `blocked: false`
 *   so the user can review the redacted preview before sending.
 * - In `'auto'` mode: hard-blocks (`blocked: true`) when any high-severity secret is found
 *   unless `allowRedactedAutoSend: true` is explicitly passed.
 *
 * @param {string} inputText
 * @param {{ mode?: 'review' | 'auto', workspaceRoot?: string, allowRedactedAutoSend?: boolean }} [options]
 * @returns {DlpResult}
 */
export function sanitizeOutboundText(inputText, options = {}) {
  const mode = options.mode === 'auto' ? 'auto' : 'review';
  const allowRedactedAutoSend = Boolean(options.allowRedactedAutoSend);
  /** @type {DlpFinding[]} */
  const findings = [];
  let text = String(inputText ?? '');

  // Normalize explicit workspace root first so project paths become <WORKSPACE>/...
  if (options.workspaceRoot && options.workspaceRoot.trim()) {
    const rawRoot = options.workspaceRoot.trim().replace(/[\\/]+$/, '');
    const normalizedRoot = rawRoot.replace(/\\/g, '/');
    const variants = Array.from(new Set([rawRoot, normalizedRoot])).filter(Boolean);
    for (const variant of variants) {
      const escaped = variant.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const rootRe = new RegExp(escaped, 'gi');
      if (rootRe.test(text)) {
        text = text.replace(rootRe, '<WORKSPACE>');
        findings.push({
          ruleId: 'workspace-root-path',
          severity: 'medium',
          category: 'local_path',
          preview: '<WORKSPACE>'
        });
      }
    }
  }

  for (const rule of RULES) {
    rule.regex.lastIndex = 0;
    text = text.replace(rule.regex, (...args) => {
      const fullMatch = args[0];
      const next = rule.replacement(...args);
      if (next === null) {
        return fullMatch;
      }
      findings.push({
        ruleId: rule.id,
        severity: rule.severity,
        category: rule.category,
        preview: maskPreview(fullMatch, rule.id)
      });
      return next;
    });
  }

  const hasHighSeverity = findings.some((f) => f.severity === 'high');
  const blocked = mode === 'auto' && hasHighSeverity && !allowRedactedAutoSend;

  return {
    sanitizedText: text,
    blocked,
    blockReason: blocked
      ? 'High-severity secrets detected in auto mode. Sanitize the input or switch to review mode.'
      : null,
    findings,
    redactedCount: findings.length
  };
}

/**
 * Guard helper for attached file paths: rejects dotenv files, credential stores,
 * private key material, and secret-bearing env files outright.
 * @param {string} filePath
 * @returns {{ allowed: boolean, reason?: string }}
 */
export function checkOutboundFileAllowed(filePath) {
  const raw = String(filePath || '').trim();
  const base = raw.split(/[\\/]/).pop()?.toLowerCase() || '';
  if (!base) return { allowed: true };

  /** @param {string} category */
  const blocked = (category) => ({
    allowed: false,
    reason: `Blocked sensitive file from outbound dispatch: ${base} (${category})`
  });

  // Dotenv family (.env, .env.local, .env.production, ...) - original behaviour kept:
  // every `.env.*` variant is blocked, including the template variants.
  if (base === '.env' || base.startsWith('.env.')) return blocked('dotenv');
  if (base.endsWith('.env') && base.includes('secret')) return blocked('dotenv');

  // Package manager / VCS credential stores.
  if (base === '.npmrc' || base === '.yarnrc' || base === '.pypirc') return blocked('package_registry');
  if (base === '.git-credentials' || base === '.gitconfig' || base === '.netrc') return blocked('vcs_credential');

  // Cloud / service account credential files.
  if (base === 'credentials.json' || base === 'credentials') return blocked('cloud_credential');
  if (base === 'service-account.json' || base === 'service_account.json') return blocked('cloud_credential');

  // Encrypted secret stores and key material.
  if (base.endsWith('.kdbx') || base.endsWith('.kdb')) return blocked('secret_store');
  if (base.endsWith('.p12') || base.endsWith('.pfx') || base.endsWith('.jks') || base.endsWith('.keystore')) {
    return blocked('key_store');
  }
  if (base.endsWith('.pem') || base.endsWith('.key') || base.endsWith('.ppk')) return blocked('key_material');

  // SSH private keys (public `.pub` companions stay allowed).
  if (base === 'id_rsa' || base === 'id_dsa' || base === 'id_ecdsa' || base === 'id_ed25519') {
    return blocked('ssh_private_key');
  }

  if (base === 'cookies.sqlite') return blocked('browser_cookie');

  return { allowed: true };
}
