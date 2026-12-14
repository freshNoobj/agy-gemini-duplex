<p align="center">
  <img src="assets/logo.svg" alt="AGY Gemini Duplex Logo" width="96" />
</p>

<h1 align="center">agy-gemini-duplex</h1>

<p align="center">
  <strong>专为充分利用 Google Pro（Google AI Pro）订阅额度打造的 Google Antigravity 双向插件</strong><br/>
  将出站 Web Gemini / Google Flow / Flow Music 浏览器自动化与可选入站（Opt-In）本地 PC 审批控制融为一体。<br/>
  <strong>100% 纯 Node.js 22+ ESM · 零第三方运行时依赖 · 零 Docker · 零 Python</strong>
</p>

<p align="center">
  <a href="./README.md">English</a> ·
  <a href="./INSTALL.md">安装与实机验收手册</a> ·
  <a href="./SECURITY.md">安全策略</a> ·
  <a href="./CONTRIBUTING.md">参与贡献</a> ·
  <a href="./CHANGELOG.md">更新日志</a> ·
  <a href="./NOTICE">上游致谢</a> ·
  <a href="./LICENSE">GPL-3.0-or-later</a>
</p>

---

## 为什么做 agy-gemini-duplex？

如果你已经开通了 **Google Pro（Google AI Pro / Google One AI Pro）** 订阅，你的账号本身就包含大量高价值的网页端权益：**Web Gemini 长思考与多轮问答**、**Google Flow（Nano Banana 生图 & Veo 视频生成）** 以及 **Google Flow Music（AI 音乐生成）**。但在日常写代码时，这些已付费的订阅额度往往闲置在浏览器里，而 IDE 主代理或按量计费的 API 配额却被大量长上下文分析、盲审与素材生成快速耗尽。

**`agy-gemini-duplex` 的初衷就是在零 API Key、零私有逆向风险的前提下，把你的 Google Pro 订阅额度真正用满：**

- **把 Google Pro 订阅额度用到极致**：将复杂架构对比、独立代码盲审（Second Opinion）、大上下文分析，以及概念图、Veo 视频、GIF、背景音乐生成直接路由到你本机已登录的 Web Gemini / Google Flow / Flow Music 会话，把主代理宝贵配额留给本地改代码与验证。
- **零第三方依赖，开箱即跑**：仅使用 Node.js 22+ 原生标准库（`node:http`、`node:crypto`、`node:child_process`、`node:fs`、`node:test`），无需 `npm install`，零 Docker、零 Python 依赖。
- **把安全底线焊死在架构里**：
  - **绝不窃取 Cookie、绝不逆向私有 HTTP 接口、绝不自动绕过登录或 CAPTCHA**——所有登录与人机验证均由你在自己的浏览器窗口人工完成。
  - **三通路物理隔离**：出站推理仅限 `#agy-out=*` 标签页；出站媒体使用独立隔离 Chrome Profile（CDP `9333`）；入站控本机默认关闭（opt-in）、仅绑定 `127.0.0.1`。
  - **内置 DLP 脱敏与敏感文件黑名单**：外发前自动脱敏或硬拦截凭据、密钥、本机路径；入站只读工具强制拦截 `.env`、`.npmrc`、`.git-credentials`、`credentials.json`、私钥及指向它们的符号链接。
  - **“0 Token 税”本地统计账本**：静默追加写入 `$DUPLEX_HOME/usage-ledger.jsonl`，仅在本地 Sidecar 面板展示估算用量，绝不向任何 MCP/LLM 回包注入统计文本，额外消耗主模型 Token = 0。

---

## 三通路隔离架构

```mermaid
flowchart LR
  AGY["Antigravity / 本地 Agent<br/>(stdio MCP)"] --> MCP["mcp/src/index.js<br/>(纯 Node.js 22+ ESM)"]
  MCP --> DLP["DLP 脱敏守卫 &<br/>工作区写锁协调器"]

  subgraph CH1["Channel 1：出站 Web Gemini（复用 Google Pro 网页额度）"]
    WS["回环 WS Hub<br/>127.0.0.1:8791<br/>(持久化 Token)"] --> EXT1["Outbound MV3 扩展<br/>(仅限 #agy-out=* 标签页)"]
    EXT1 --> GEM["gemini.google.com"]
  end

  subgraph CH2["Channel 2：出站媒体 CDP（复用 Google Pro Flow 额度）"]
    CDP["独立隔离 Chrome CDP<br/>127.0.0.1:9333<br/>(校验 Profile 归属)"] --> FLOW["flow.google.com<br/>flowmusic.app"]
    CDP --> FF["可选本地 ffmpeg<br/>(GIF + 4x2 视频联系表)"]
    CDP --> GD["可选 gdrive CLI"]
  end

  subgraph CH3["Channel 3：可选入站控本机（默认关闭）"]
    WEB["网页版 Gemini Connectors"] -. "HTTPS 隧道<br/>(仅放行 /mcp/*)" .-> IN["Inbound Remote MCP<br/>127.0.0.1:8792"]
    IN --> NH["Native Messaging v1 Host"]
    NH --> EXT2["Shadow DOM 审批浮窗<br/>(逐次人工审批)"]
  end

  DLP --> WS
  DLP --> CDP
  DLP --> IN
  SC["Sidecar 本地控制台<br/>127.0.0.1:8789<br/>(x-sidecar-token 鉴权)"] --> IN
  SC --> LEDGER["0 Token 税本地账本<br/>($DUPLEX_HOME/usage-ledger.jsonl)"]
```

---

## 核心功能

### 1. Channel 1 — 出站 Web Gemini（`/duplex-ask`、`/duplex-img`）
- **脱敏多轮写回**：按稳定 `session_key` 复用隔离 `#agy-out=<key>` 标签页，支持 `review`（脱敏外发）与 `auto`（命中高危密钥硬阻断）双模式、可选网页模型切换及 `workspace_root` 路径收敛（`<WORKSPACE>`）。
- **安全的文本/代码 `attachments`**：由本地 MCP 服务端直接读盘（单文件 ≤ 64 KiB、总计 ≤ 192 KiB），拦截敏感文件名与二进制文件（`UNSUPPORTED_ATTACHMENT_TYPE`），经 `dlp-guard` 全量脱敏后内联发送，省去主模型抄代码的高价 Output Token。
- **保留换行的 Markdown 回复提取**：完整保留代码块、表格与列表结构，自动过滤 `<model-thoughts>` 与底部操作按钮；支持动态完成判定、18 秒无响应早退（`SEND_NOT_DETECTED`）、三层统一 `timeout_ms` 透传及空闲标签页回收提示（`tabRecycled`）。
- **持久化配对 Token & 零模型泄露**：Token 持久化至 `$DUPLEX_HOME/outbound-hub-token.json`（`0o600` + Windows ACL 收紧），对外状态接口默认彻底去敏，绝不进入 LLM 上下文。
- **遇验证码/登录墙快速熔断**：返回 `CAPTCHA_DETECTED` / `LOGIN_REQUIRED` 后立即暂停派发，人工在浏览器完成后通过 `duplex_gemini_status({ resume: true })` 恢复。

### 2. Channel 2 — 出站 Google Flow 与 Flow Music（`/duplex-flow`、`/duplex-music`）
- **隔离浏览器归属校验**：附着 CDP 前核对 `--user-data-dir` 与隔离 Profile 归属（`CDP_PROFILE_MISMATCH` 防误连日常 Chrome），去掉 `--enable-automation` 并开启防后台窗口降频启动参数。
- **Google Flow（Nano Banana 生图 / Veo 视频 / GIF）**：支持 `aspect_ratio`、参考图与首尾帧上传、`chain_from_job_id` 视频续接、`list_tiles`、`download_existing`、前后 tile 差集精准匹配 `mediaId`、严格 `max_credits` 额度硬门禁与切模型失败硬拦截。
- **Google Flow Music（`www.flowmusic.app`）**：支持独立 `musicCdpPort`、`mp3`/`wav` 落盘、`download_existing` 及 `max_credits` 额度保护。
- **本地媒体工具**：GIF 原子写入防半截文件、内置 `extractVideoContactSheet()` 本地 FFmpeg 4×2 视频质检联系表，以及可选 `gdrive` CLI 归档（`stderr` 自动脱敏）。

### 3. Channel 3 — 可选入站控本机（`/duplex-in`）
- **严格 opt-in 与单实例保护**：默认关闭（`inboundAutoStart: false`），仅绑定 `127.0.0.1`，并基于 `inbound-runtime.json` 防止 MCP 与 Sidecar 双开割裂（`INBOUND_OWNED_BY_OTHER_PROCESS`）。
- **纵深防御隔离**：`/internal/*` 强制拒绝反代转发头与非回环 `Host`（返回 `403`）；生成的 Nginx 模板仅反代 `/mcp/` 并显式 `403` 拒绝 `/internal/`。
- **人工逐次审批浮窗**：封闭 Shadow DOM 展示统一 Diff 与命令前缀；加固 `allow_similar`（屏蔽高风险解释器/包管理器/LOLBins、剥离 `python3.12`/`node22` 版本后缀、30 分钟 TTL + LRU 上限 + 手动撤销）；45 秒默认审批超时（`APPROVAL_TIMEOUT`）。
- **敏感文件只读拦截与写锁机制**：`read_file` / `read_files` 拦截 `.env`、`.npmrc`、`.git-credentials`、`credentials.json`、私钥及指向它们的符号链接（`BLOCKED_SENSITIVE_FILE`）；写锁在人工审批通过后才获取并由心跳续租，命令超时自动清理整棵进程树。

### 4. Sidecar 本地控制台与运维（`/duplex-ops`）
- **强鉴权本地控制台（`http://127.0.0.1:8789`）**：每运行随机 `x-sidecar-token`（`POST /api/*` 常量时间校验）+ 精确监听端口 loopback `Origin` 校验，中英双语切换，集成 Antigravity 侧车面板（`sidecars/duplex_panel/entry.mjs`），支持 Quick / Named / SSH 隧道管理（明确提示 Quick Tunnel 换域名会重置网页端 Gemini Connectors 的 `Always allow` 授权）。
- **“0 Token 税”三通道本地账本**：在 Ops 页签展示今日 / 近 7 天 / 累计估算统计，醒目标注 `≈ 估算值`，反向通道标 `N/A`。
- **脱敏诊断**：自动剔除凭据与本机路径；当 `repoSlug` 配置为空时回退生成本地脱敏 Markdown 报告。

---

## MCP 工具与斜杠技能速查

| 斜杠技能 | 对应 MCP 工具 | 用途 |
| :--- | :--- | :--- |
| `/duplex-ask` | `duplex_gemini_ask`、`duplex_gemini_status` | 网页 Gemini 脱敏推理、多轮写回与熔断恢复 |
| `/duplex-img` | `duplex_gemini_image` | 网页 Gemini 快速单图生成（仅返回本地路径，绝不传 base64） |
| `/duplex-flow` | `duplex_flow_generate`、`duplex_flow_wait`、`duplex_flow_control` | Google Flow 生图（Nano Banana）、Veo 视频、GIF 导出与产物管理 |
| `/duplex-music` | `duplex_music_generate` | Google Flow Music 文本生成音乐（`mp3`/`wav`）与下载 |
| `/duplex-in` | `duplex_inbound_status`、`duplex_inbound_control` | 可选入站 Remote MCP 控制与 AGY 工作区写锁协同 |
| `/duplex-ops` | `duplex_diagnostics` | 三通路健康检查、脱敏诊断报告与版本更新检查 |

---

## 快速开始

### 环境要求
- **已开通 Google Pro（Google AI Pro）订阅**（或具备 Web Gemini / Google Flow / Flow Music 访问权限的 Google 账号）
- **Node.js >= 22.0.0**（无需执行 `npm install`）
- **Google Chrome / Chromium**（支持 MV3 扩展）
- *可选*：`ffmpeg`（Flow GIF 与 4×2 视频联系表）、`gdrive` CLI（云盘归档）、`cloudflared` 或 `ssh`（入站 HTTPS 隧道）

### 1. 克隆并自检
```bash
git clone https://github.com/freshNoobj/agy-gemini-duplex.git
cd agy-gemini-duplex
npm run verify:all
```

### 2. 安装插件与 Native Messaging Host
```powershell
# Windows (PowerShell)
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1

# 仅预检目标安装目录是否安全（不修改磁盘）：
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1 -CheckOnly
```

```bash
# macOS / Linux
bash scripts/install.sh
```

> 跨平台安装脚本均带双向路径安全门禁（拒绝仓库根目录、仓库祖先目录、仓库子目录以及非空陌生目录，防止误删）。

### 3. 加载 Chrome MV3 扩展并启动控制台
1. 打开 `chrome://extensions` → 开启**开发者模式** → **加载已解压的扩展程序**：
   - `extensions/outbound-gemini-mv3`（Channel 1）
   - `extensions/inbound-approval-mv3`（Channel 3，按需加载）
2. 启动本地 Sidecar 控制面板（`http://127.0.0.1:8789`）：
   ```bash
   npm run sidecar
   ```
3. 完整配置、入站白名单/隧道配对与 4 项实机冒烟验收请见 [INSTALL.md](./INSTALL.md)。

---

## 安全与合规红线

- **绝不窃取 Cookie、绝不调用未公开私有接口、绝不绕过验证码/登录。** 所有认证与挑战均由用户在本人浏览器中人工完成。
- **绝不通过 WebSocket 传输 base64 媒体数据。** 所有生成媒体均落盘本地并仅回传本地路径。
- **绝不静默暴露入站控制面。** 入站默认关闭、仅绑 `127.0.0.1`、写操作/命令必须经人工审批，且严禁由出站会话自动触发。

详见 [SECURITY.md](./SECURITY.md)。

---

## 开源协议与上游致谢

本项目基于 **GNU General Public License v3.0 or later（`GPL-3.0-or-later`）** 开源。

| 项目 | 协议 | 说明 |
| :--- | :--- | :--- |
| [MarkDonish/agy-gemini-mcp](https://github.com/MarkDonish/agy-gemini-mcp) & [Eyad-Eladawy/antigravity-universal-ai-bridge](https://github.com/Eyad-Eladawy/antigravity-universal-ai-bridge) | GPL-3.0-or-later | Channel 1 出站 Web Gemini 基础架构 |
| [MuntasirMalek/google_flow_on_antigravity](https://github.com/MuntasirMalek/google_flow_on_antigravity) & [GTAI-1/flow-mcp](https://github.com/GTAI-1/flow-mcp) | ISC | Channel 2 Google Flow 纯 Node CDP 基础架构 |
| [Sword-New-New/Gemini-Bridge](https://github.com/Sword-New-New/Gemini-Bridge) | MIT | Channel 3 Shadow DOM 审批浮窗与 Native Messaging v1 帧协议 |
| [M0tasy/gemini-web-bot](https://github.com/M0tasy/gemini-web-bot)、[Mitanshp5/Google-Flow_MCP](https://github.com/Mitanshp5/Google-Flow_MCP)、[Manimaran-tech/bridge](https://github.com/Manimaran-tech/bridge)、[ooples/token-optimizer-mcp](https://github.com/ooples/token-optimizer-mcp) | MIT | 工程架构思路参考（净室独立重写，详见 [NOTICE](./NOTICE)） |

完整许可证全文与 GPLv3 §5(a) 修改声明见 [LICENSE](./LICENSE)、[NOTICE](./NOTICE) 与 [`LICENSES/`](./LICENSES/)。
