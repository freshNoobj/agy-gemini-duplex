# Security Policy

## Security Model & Non-Negotiable Red Lines

`agy-gemini-duplex` helps users leverage their own Google Pro (Google AI Pro) web subscription safely from local agents under strict local-first isolation:

1. **Loopback-only services**: Outbound WS Hub (`8791`), Sidecar Control Panel (`8789`), isolated Chrome CDP (`9333`), and Inbound Remote MCP (`8792`) bind strictly to `127.0.0.1`.
2. **Authenticated local control planes**:
   - Sidecar `POST /api/*` requires a per-run random `x-sidecar-token` verified in constant time (`crypto.timingSafeEqual`) plus exact-port loopback `Origin` matching.
   - Inbound `/internal/*` requires a per-run `x-duplex-native-token` and rejects proxy-forwarded headers (`x-forwarded-for`, `cf-connecting-ip`, `x-real-ip`, `forwarded`) and non-loopback `Host` headers (`403`).
3. **Outbound DLP & Inbound read blacklist**: `mcp/src/core/dlp-guard.js` redacts or hard-blocks secrets, credentials, and local paths before outbound dispatch and blocks `.env`, `.npmrc`, `.git-credentials`, `credentials.json`, keystores, private keys, and symlinks resolving to them from Inbound reads (`BLOCKED_SENSITIVE_FILE`).
4. **Human-in-the-loop approvals**: Inbound writes and commands always require manual approval in the closed Shadow DOM island. High-risk runtimes, package managers, and LOLBins are excluded from `allow_similar`, version suffixes (e.g. `python3.12`, `node22`) are normalized before matching, and exclusive write locks are acquired only after human approval.
5. **No credential scraping or bypasses**: This project never extracts browser cookies, never calls undocumented private Google HTTP APIs, and never attempts to automate logins or bypass CAPTCHAs.

## Reporting a Vulnerability

**Please do not open a public GitHub issue for security vulnerabilities.**

Instead, report vulnerabilities privately via **GitHub Security Advisories** (`Security` → `Report a vulnerability` on `https://github.com/freshNoobj/agy-gemini-duplex`). Please include:

- Affected component/file and version (`package.json`)
- Minimal reproduction steps (with all real tokens, secrets, and personal paths redacted)
- Impact assessment and any suggested fix

We will acknowledge reports within 72 hours and coordinate a fix before public disclosure.
