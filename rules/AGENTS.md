# AGY Gemini Duplex — Global Routing & Safety Rules

When the `agy-gemini-duplex` plugin is enabled, follow these mandatory rules across all tasks:

## 1. Media Generation Routing (Strict)
- **Do NOT use built-in AGY image generation models** when creating images, concept art, videos, GIFs, or audio/music assets.
- Route all media generation through `agy-gemini-duplex` tools:
  - Quick single images / reference edits via Web Gemini: `duplex_gemini_image`
  - Batch stills (Nano Banana), Veo videos, or GIF exports via Google Flow: `duplex_flow_generate` + `duplex_flow_wait`
  - Text-to-music / audio tracks via Google Flow Music (`flowmusic.app`): `duplex_music_generate`
- Always read generated files from the returned `local_path` directly. Pass `sync_to_drive: true` only when the user requests Google Drive archiving, then report both `{ local_path, drive_path }`.

## 2. Outbound Reasoning & Multi-Turn Writeback
- Use `duplex_gemini_ask` when invoked via `/duplex-ask` or when the user explicitly requests offloading long-context analysis, architecture review, or complex error triage to Web Gemini.
- Maintain a stable `session_key` per feature/bug investigation so follow-up test failures or code diffs are written back into the same Web Gemini tab instead of opening redundant sessions.
- **Always pass `workspace_root`** (the active project root) when calling `duplex_gemini_ask` or `duplex_gemini_image`. It sharpens path desensitization (absolute paths collapse to `<WORKSPACE>`), makes attachment labels workspace-relative, and ties the derived `session_key` to the right project context.
- Channel 1 tab recycling: when an idle `#agy-out=` tab of a *different* session has to be reused, the old conversation context is reset by the navigation. The result carries `tabRecycled: true` plus `previousSessionKey`; on that signal re-send the needed context instead of assuming the model still remembers the earlier turns.

## 3. Circuit-Breaker Recovery (CAPTCHA / Login)
- Never attempt to automate login flows, extract cookies, or bypass CAPTCHAs.
- If any tool returns `CAPTCHA_DETECTED` or `LOGIN_REQUIRED`, the outbound pipeline trips its circuit breaker: immediately stop dispatching and ask the user to finish the verification/login **manually in the browser window**.
- **The only recovery entry point** is `duplex_gemini_status({ resume: true })`, called *after* the user confirms the browser challenge is solved. Do not retry `duplex_gemini_ask` in a loop, do not open new sessions, and do not try to work around the breaker — every dispatch keeps returning `MANUAL_ACTION_REQUIRED` until the resume call clears it.

## 4. Desensitization & Security Red Lines
- Never send `.env` files, API keys, OAuth tokens, browser cookies, PEM private keys, or unredacted personal absolute paths to any web tool.
- If `dlp-guard` blocks an outbound payload in `auto` mode, stop and ask the user to sanitize the input or switch to `review` mode—never attempt to obfuscate or bypass the guard.
- These red lines apply to **every** channel and every routing decision below: desensitization and the three-channel isolation are never traded away for convenience.

## 5. Channel 1 Implicit Division of Labor (soft routing, absorbed from `gemini-web-bot`)
Web Gemini is a *second opinion*, not a pair of hands. Default split:

- **Prefer outsourcing to `duplex_gemini_ask`** (read-only thinking, still DLP-screened by `dlp-guard` before anything leaves the host):
  - complex architecture comparisons and trade-off analysis;
  - independent code blind review / Second Opinion on a diff or design (the reviewer sees only what you send, so it stays unbiased);
  - large-context analysis: long logs, multi-file summaries, spec-to-implementation gap checks.
- **Keep local** (local Agent owns them, never delegated outbound):
  - editing local files, refactors, and applying patches;
  - running commands, builds, installs, and migrations;
  - test execution and acceptance/verification of the result.
- Web Gemini returns *advice*: the local Agent must re-read the actual files, apply changes itself, and prove them with local tests. Never treat an outbound reply as an executed change, and never pipe an outbound reply straight into a shell command.
- Routing is advisory and reversible: if a task needs write access or the user asked for local execution, stay local.

## 6. Three-Channel Isolation
- Keep Outbound reasoning tabs, Outbound CDP media tabs, and Inbound local-control tabs strictly separated.
- Never attempt to auto-trigger Inbound local-control actions from an Outbound automated session.
