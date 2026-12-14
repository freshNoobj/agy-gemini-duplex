<p align="center">
  <img src="assets/logo.svg" alt="AGY Gemini Duplex Logo" width="96" />
</p>

<h1 align="center">agy-gemini-duplex</h1>

<p align="center">
  <strong>Maximize your Google Pro (Google AI Pro) subscription inside Google Antigravity</strong><br/>
  Bidirectional, low-risk plugin uniting Outbound Web Gemini / Google Flow / Flow Music automation with Opt-In Inbound local PC control.<br/>
  <strong>100% Pure Node.js 22+ ESM · Zero Third-Party Runtime Dependencies · Zero Docker · Zero Python</strong>
</p>

<p align="center">
  <a href="./README.zh-CN.md">简体中文</a> ·
  <a href="./INSTALL.md">Installation & Smoke-Test Guide (ZH)</a> ·
  <a href="./SECURITY.md">Security Policy</a> ·
  <a href="./CONTRIBUTING.md">Contributing</a> ·
  <a href="./CHANGELOG.md">Changelog</a> ·
  <a href="./NOTICE">Upstream Attributions</a> ·
  <a href="./LICENSE">GPL-3.0-or-later</a>
</p>

---

## Why agy-gemini-duplex?

If you already subscribe to **Google Pro (Google AI Pro / Google One AI Pro)**, your subscription includes generous web quotas across **Web Gemini**, **Google Flow (Nano Banana image generation & Veo video generation)**, and **Google Flow Music** — yet those web quotas normally sit idle while your IDE agent burns through limited primary-model tokens or pay-per-token API credits.

**`agy-gemini-duplex` bridges that gap safely and locally:**

- **Make full use of your Google Pro subscription quota**: Offload heavy read-only reasoning, architecture trade-offs, independent code blind reviews, concept images, Veo videos, GIFs, and background music directly to your own browser-authenticated Web Gemini, Google Flow, and Flow Music sessions — saving your primary Antigravity / API model quota for local code edits and verification.
- **Zero API keys, zero private APIs, zero third-party packages**: Built strictly on Node.js 22+ standard modules (`node:http`, `node:crypto`, `node:child_process`, `node:fs`, `node:test`). Nothing to `npm install`, no Docker, no Python runtime.
- **Hard security boundaries by design**:
  - **Zero cookie scraping, zero undocumented private HTTP APIs, zero CAPTCHA/login bypasses** — you sign in manually in your own Chrome window and stay in full control.
  - **Strict three-channel physical isolation**: Outbound reasoning tabs (`#agy-out=*`) vs. isolated media Chrome CDP profile (`9333`) vs. strictly opt-in loopback Inbound (`127.0.0.1:8792`).
  - **Built-in DLP & sensitive-file protection**: `dlp-guard` redacts or hard-blocks secrets, credentials, and local paths before anything leaves your machine, and blocks `.env`, `.npmrc`, `.git-credentials`, `credentials.json`, keystores, private keys, and symlinks pointing to them from Inbound reads.
  - **0 Token Tax local usage ledger**: Append-only `$DUPLEX_HOME/usage-ledger.jsonl` displayed exclusively in the local Sidecar Ops UI — never injected into any MCP/LLM response.

---

## Architecture Overview

```mermaid
flowchart LR
  AGY["Antigravity / Local Agent<br/>(stdio MCP)"] --> MCP["mcp/src/index.js<br/>(Pure Node.js 22+ ESM)"]
  MCP --> DLP["DLP Guard &<br/>Workspace Lock Broker"]

  subgraph CH1["Channel 1: Outbound Web Gemini (Google Pro Web Quota)"]
    WS["Loopback WS Hub<br/>127.0.0.1:8791<br/>(Persisted Token)"] --> EXT1["Outbound MV3 Ext<br/>(#agy-out=* tabs only)"]
    EXT1 --> GEM["gemini.google.com"]
  end

  subgraph CH2["Channel 2: Outbound Media via CDP (Google Pro Flow Quota)"]
    CDP["Isolated Chrome CDP<br/>127.0.0.1:9333<br/>(Profile Verified)"] --> FLOW["flow.google.com<br/>flowmusic.app"]
    CDP --> FF["Optional local ffmpeg<br/>(GIF + 4x2 Contact Sheet)"]
    CDP --> GD["Optional gdrive CLI"]
  end

  subgraph CH3["Channel 3: Opt-In Inbound Local Control"]
    WEB["Web Gemini Connectors"] -. "HTTPS Tunnel<br/>(/mcp/* only)" .-> IN["Inbound Remote MCP<br/>127.0.0.1:8792"]
    IN --> NH["Native Messaging v1 Host"]
    NH --> EXT2["Inbound Approval Island<br/>(Closed Shadow DOM)"]
  end

  DLP --> WS
  DLP --> CDP
  DLP --> IN
  SC["Sidecar Control Panel<br/>127.0.0.1:8789<br/>(x-sidecar-token)"] --> IN
  SC --> LEDGER["0-Token-Tax Usage Ledger<br/>($DUPLEX_HOME/usage-ledger.jsonl)"]
```

---

## Key Capabilities

### 1. Channel 1 — Outbound Web Gemini (`/duplex-ask`, `/duplex-img`)
- **DLP-screened multi-turn writeback**: Stable `session_key` reuse on isolated `#agy-out=<key>` tabs, `review` (redact) vs. `auto` (hard-block secrets) modes, model selector support, and `workspace_root` path redaction (`<WORKSPACE>`).
- **Safe UTF-8 text/code `attachments`**: Reads local source files server-side (up to 64 KiB/file, 192 KiB total), blocks sensitive filenames and binary files (`UNSUPPORTED_ATTACHMENT_TYPE`), runs full DLP screening, and inlines fenced snippets — sparing your primary agent from spending output tokens copying code.
- **Newline-faithful Markdown extraction**: Preserves code blocks, lists, and Markdown tables while stripping `<model-thoughts>` and UI action buttons; dynamic quiescence windows, 18s early-exit (`SEND_NOT_DETECTED`), unified `timeout_ms` forwarding, and `tabRecycled` metadata reporting.
- **Persisted bridge token & zero LLM secret leaks**: Persisted at `$DUPLEX_HOME/outbound-hub-token.json` (`0o600` + Windows ACL) and never exposed in `duplex_gemini_status` payloads.
- **Fail-closed CAPTCHA/login breaker**: Immediately trips on `CAPTCHA_DETECTED` / `LOGIN_REQUIRED`; resumes exclusively via `duplex_gemini_status({ resume: true })` after manual verification.

### 2. Channel 2 — Outbound Google Flow & Flow Music (`/duplex-flow`, `/duplex-music`)
- **Profile-verified isolated Chrome CDP**: Verifies `--user-data-dir` ownership (`CDP_PROFILE_MISMATCH` guard so it never attaches to your daily browser), omits `--enable-automation`, and applies anti-background-throttling flags.
- **Google Flow (Nano Banana stills, Veo videos, GIFs)**: Supports `aspect_ratio`, `reference_images`, `first_frame` / `last_frame`, `chain_from_job_id`, `list_tiles`, `download_existing`, baseline-diff `mediaId` tracking, strict `max_credits` hard caps (`INVALID_MAX_CREDITS` / `CREDIT_LIMIT_EXCEEDED`), and hard failure on model-selection mismatch.
- **Google Flow Music (`www.flowmusic.app`)**: Supports dedicated `musicCdpPort`, `mp3`/`wav` output, `download_existing`, and `max_credits` enforcement.
- **Local media helpers**: Atomic GIF conversion (`ffmpeg-gif.js`), `extractVideoContactSheet()` 4×2 frame grid inspection (reusing local `ffmpeg`), and optional `gdrive` CLI archiving with sanitized `stderr`.

### 3. Channel 3 — Opt-In Inbound Local PC Control (`/duplex-in`)
- **Strictly opt-in & loopback-only**: Disabled by default (`inboundAutoStart: false`), binds `127.0.0.1` only, and enforces single-instance ownership (`INBOUND_OWNED_BY_OTHER_PROCESS`).
- **Edge & control-plane defense in depth**: `/internal/*` rejects proxy-forwarded headers and non-loopback `Host` headers (`403`); generated Nginx templates proxy `/mcp/` only and hard-deny `/internal/`.
- **Human-in-the-loop Shadow DOM approval**: Closed Shadow DOM diff & command-prefix approval island; hardened `allow_similar` (blocks high-risk runtimes/package managers/LOLBins, strips version suffixes such as `python3.12`/`node22`, 30-min TTL + LRU cap + `revokeSimilarPrefix`); 45s default approval wall (`APPROVAL_TIMEOUT`).
- **Sensitive-file read blacklist & lock discipline**: `read_file` / `read_files` block `.env`, `.npmrc`, `.git-credentials`, `credentials.json`, keystores, private keys, and symlinks resolving to them (`BLOCKED_SENSITIVE_FILE`). Exclusive write locks are acquired only **after** human approval, renewed by heartbeat, fail-closed on store contention/corruption, and kill the full process tree on command timeout.

### 4. Sidecar Control Panel & Operations (`/duplex-ops`)
- **Authenticated local UI (`http://127.0.0.1:8789`)**: Per-run random `x-sidecar-token` verified with `crypto.timingSafeEqual` on every `POST /api/*`, exact-port loopback `Origin` enforcement, bilingual `中文 / EN` UI, Antigravity aux-pane sidecar bridge (`sidecars/duplex_panel/entry.mjs`), and Quick / Named / SSH reverse tunnel management (with explicit notice that Quick Tunnel domain changes reset Gemini Web Connectors `Always allow` grants).
- **0-Token-Tax Usage Ledger**: Append-only JSONL tracking (`today` / `last7Days` / `allTime`) visible in the Sidecar Ops tab with explicit `≈ est.` labels and `N/A (reverse channel)` for Inbound.
- **Sanitized Diagnostics**: Strips secrets and personal paths; falls back to a local sanitized Markdown report when `repoSlug` is empty.

---

## MCP Tools & Slash Skills

| Slash Skill | Backing MCP Tool(s) | Purpose |
| :--- | :--- | :--- |
| `/duplex-ask` | `duplex_gemini_ask`, `duplex_gemini_status` | Desensitized Web Gemini reasoning, multi-turn writeback & breaker recovery |
| `/duplex-img` | `duplex_gemini_image` | Quick single image generation via Web Gemini (local path only, never base64) |
| `/duplex-flow` | `duplex_flow_generate`, `duplex_flow_wait`, `duplex_flow_control` | Google Flow stills (Nano Banana), Veo videos, GIF export & tile management |
| `/duplex-music` | `duplex_music_generate` | Google Flow Music track generation (`mp3`/`wav`) & download |
| `/duplex-in` | `duplex_inbound_status`, `duplex_inbound_control` | Opt-in Inbound Remote MCP control & AGY workspace write-lock coordination |
| `/duplex-ops` | `duplex_diagnostics` | Three-channel health check, sanitized diagnostics & release update check |

---

## Quick Start

### Prerequisites
- **A Google Pro (Google AI Pro) subscription** (or active Google account with access to Web Gemini, Google Flow, and Flow Music)
- **Node.js >= 22.0.0** (zero `npm install` required)
- **Google Chrome / Chromium** (MV3 extension support)
- *Optional*: `ffmpeg` (Flow GIF & 4×2 contact sheet), `gdrive` CLI (Drive archiving), `cloudflared` or `ssh` (Inbound HTTPS tunnel)

### 1. Clone & Verify
```bash
git clone https://github.com/freshNoobj/agy-gemini-duplex.git
cd agy-gemini-duplex
npm run verify:all
```

### 2. Install Plugin & Native Messaging Host
```powershell
# Windows (PowerShell)
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1

# Dry-run safety check on target directory without modifying disk:
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1 -CheckOnly
```

```bash
# macOS / Linux
bash scripts/install.sh
```

> Both installers enforce bidirectional path guards (refusing the repo root, its ancestors, subdirectories inside the checkout, and non-empty foreign directories).

### 3. Load Chrome MV3 Extensions & Start Sidecar
1. Open `chrome://extensions` → enable **Developer mode** → **Load unpacked**:
   - `extensions/outbound-gemini-mv3` (Channel 1)
   - `extensions/inbound-approval-mv3` (Channel 3, optional)
2. Start the local Sidecar control panel (`http://127.0.0.1:8789`):
   ```bash
   npm run sidecar
   ```
3. Follow [INSTALL.md](./INSTALL.md) for the complete walkthrough, Inbound allowlist/tunnel setup, and the 4-item live smoke-test checklist.

---

## Security & Compliance Red Lines

- **No cookie theft, no private APIs, no CAPTCHA bypasses.** All sign-ins and challenges are completed manually by you in your own browser window.
- **No base64 media blobs over WebSocket.** Generated media is persisted locally and returned by file path only.
- **No silent Inbound exposure.** Inbound is strictly opt-in, binds `127.0.0.1`, requires per-action human approval for writes/commands, and never auto-triggers from Outbound sessions.

See [SECURITY.md](./SECURITY.md) for the complete threat model and vulnerability disclosure process.

---

## Upstream Attributions & License

Licensed under **GNU General Public License v3.0 or later (`GPL-3.0-or-later`)**.

| Project | License | Role |
| :--- | :--- | :--- |
| [MarkDonish/agy-gemini-mcp](https://github.com/MarkDonish/agy-gemini-mcp) & [Eyad-Eladawy/antigravity-universal-ai-bridge](https://github.com/Eyad-Eladawy/antigravity-universal-ai-bridge) | GPL-3.0-or-later | Channel 1 Outbound Web Gemini base |
| [MuntasirMalek/google_flow_on_antigravity](https://github.com/MuntasirMalek/google_flow_on_antigravity) & [GTAI-1/flow-mcp](https://github.com/GTAI-1/flow-mcp) | ISC | Channel 2 Google Flow CDP base |
| [Sword-New-New/Gemini-Bridge](https://github.com/Sword-New-New/Gemini-Bridge) | MIT | Channel 3 Shadow DOM approval island & Native Messaging v1 framing |
| [M0tasy/gemini-web-bot](https://github.com/M0tasy/gemini-web-bot), [Mitanshp5/Google-Flow_MCP](https://github.com/Mitanshp5/Google-Flow_MCP), [Manimaran-tech/bridge](https://github.com/Manimaran-tech/bridge), [ooples/token-optimizer-mcp](https://github.com/ooples/token-optimizer-mcp) | MIT | Clean-room architectural inspirations (see [NOTICE](./NOTICE)) |

Full license texts and GPLv3 §5(a) modification notices are included in [LICENSE](./LICENSE), [NOTICE](./NOTICE), and [`LICENSES/`](./LICENSES/).
