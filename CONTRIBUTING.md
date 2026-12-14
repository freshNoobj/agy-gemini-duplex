# Contributing to agy-gemini-duplex

Thank you for your interest in contributing! Before opening a pull request, please review the project invariants below.

## Core Engineering Invariants

1. **Pure Node.js 22+ ESM, zero runtime dependencies**: Do not add `dependencies` or `devDependencies` to `package.json` or `mcp/package.json`, and do not introduce Docker or Python runtime requirements.
2. **License & attribution hygiene**:
   - Every JavaScript source file under `mcp/src/` must begin with `// SPDX-License-Identifier: GPL-3.0-or-later`.
   - Preserve existing upstream copyright notices and GPLv3 §5(a) modification headers.
   - Never copy code or text from repositories without an explicit OSI-approved, GPLv3-compatible license.
3. **Repository root layout**: Never commit `plugin.json`, `AGENTS.md`, or `.mcp.json` to the repository root (the plugin manifest lives under `.antigravity-plugin/plugin.json` and is copied into the target plugin folder by the installers).
4. **Security & isolation boundaries**:
   - Outbound Channel 1 scripts may only act on `#agy-out=*` tabs.
   - Inbound Channel 3 remains strictly opt-in, loopback-only, and human-approved.
   - Never weaken DLP rules, add cookie scraping, call private web APIs, or bypass CAPTCHAs.

## Local Verification

Every PR must pass all checks locally and in CI (Windows, Ubuntu, macOS on Node.js 22):

```bash
npm run verify:all
```

This runs:
1. `npm test` — `node --test tests` (200+ unit & integration tests)
2. `npm run verify:compliance` — SPDX headers, `LICENSE`/`NOTICE`/`LICENSES/`, and forbidden-source scan
3. `npm run verify:plugin` — Antigravity plugin manifest, `mcp_config.json`, `rules/`, and `skills/` validation

## Submitting Changes

- Keep PRs focused and include `node:test` coverage for bug fixes and new features.
- Ensure no personal paths, real tokens, or generated media files (`agy-duplex-media/`) are committed.
