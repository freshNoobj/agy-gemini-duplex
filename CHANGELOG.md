# Changelog

All notable changes to `agy-gemini-duplex` will be documented in this file.

## [0.1.0] - 2026-12-14

Initial open-source release — built to maximize your **Google Pro (Google AI Pro)** web subscription quota inside Antigravity on **pure Node.js 22+ ESM** with zero third-party dependencies.

### Added
- **Channel 1 (Outbound Web Gemini)**: Loopback WebSocket hub (`8791`) with persisted `$DUPLEX_HOME/outbound-hub-token.json`, `#agy-out=*` MV3 extension, multi-turn `session_key` reuse, model switching, DLP-screened UTF-8 text `attachments` inlining, newline-faithful Markdown DOM extraction, 18s early-exit send detection, and CAPTCHA/login circuit breaker with `duplex_gemini_status({ resume: true })` recovery.
- **Channel 2 (Outbound Google Flow & Flow Music)**: Pure Node CDP automation on isolated Chrome profile (`9333`) with `--user-data-dir` ownership verification, Nano Banana stills, Veo videos, atomic GIF conversion, local FFmpeg 4×2 video contact-sheet inspection (`extractVideoContactSheet`), baseline-diff tile `mediaId` tracking, dedicated `musicCdpPort`, strict `max_credits` hard caps, and optional `gdrive` CLI archiving with sanitized `stderr`.
- **Channel 3 (Opt-In Inbound Local PC Control)**: Loopback-only Remote MCP server (`8792`) with persisted `mcpSecret`, batch `read_files`, sensitive-file read blacklist (`BLOCKED_SENSITIVE_FILE`), closed Shadow DOM approval island via Native Messaging v1, hardened `allow_similar` (high-risk blocklist, version-suffix normalization, TTL/LRU/revocation), 45s default approval wall (`APPROVAL_TIMEOUT`), post-approval exclusive write leases with heartbeat renewal, full process-tree timeout cleanup, and Quick / Named / SSH reverse tunnel support.
- **Sidecar Control Panel & Ops**: Hardened local UI (`127.0.0.1:8789`) with constant-time `x-sidecar-token` authentication, exact-port loopback `Origin` enforcement, Antigravity aux-pane sidecar bridge, bilingual `中文 / EN` interface, 0-token-tax local usage ledger (`usage-ledger.jsonl`), Quick Tunnel domain-rotation warning, and sanitized diagnostics with empty-`repoSlug` local Markdown fallback.
- **Installers & Quality Gates**: Windows (`scripts/install.ps1`) and POSIX (`scripts/install.sh`) installers with bidirectional path & foreign-directory safety guards (`-CheckOnly`), cross-platform CI matrix (`main` / `master`), compliance audit, plugin validator, and 212 `node:test` cases.
