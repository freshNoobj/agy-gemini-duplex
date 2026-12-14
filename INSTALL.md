# agy-gemini-duplex 安装、加载与实机验收手册

> 适用版本：`agy-gemini-duplex` v0.1.x  
> 定位：面向已开通 **Google Pro（Google AI Pro）** 订阅的开发者，在零 API Key、零私有接口前提下充分利用 Web Gemini / Google Flow / Flow Music 网页额度  
> 许可证：**GPL-3.0-or-later**（见仓库根目录 `LICENSE`、`NOTICE`、`LICENSES/`）  
> 支持平台：Windows 10/11、macOS、Linux；Chrome / Chromium 系浏览器（MV3）  
> 运行时：**Node.js 22+**，零 Docker、零 Python 运行时依赖。

本手册覆盖四件事：

1. 安装前环境检查；
2. Windows / macOS / Linux 一键安装；
3. 在 `chrome://extensions` 加载两个 MV3 扩展，并理解三通路物理隔离；
4. 四项实机冒烟验收：Sidecar、Flow / Flow Music（`/duplex-flow`、`/duplex-music`）、`/duplex-ask`、Inbound 审批与写入锁（`/duplex-in`）。

> **路径约定**：下文 `<REPO>` 指仓库检出目录（示例 `C:\path\to\agy-gemini-duplex`）；`<PLUGIN>` 指安装目标目录（默认 `%USERPROFILE%\.gemini\config\plugins\agy-gemini-duplex` 或 `~/.gemini/config/plugins/agy-gemini-duplex`）；`<DUPLEX_HOME>` 指运行数据目录（默认 `%USERPROFILE%\.agy-gemini-duplex` 或 `~/.agy-gemini-duplex`）。  
> **重要**：源仓库根目录**不得**出现 `plugin.json` 或 `AGENTS.md`。只有安装目标目录 `<PLUGIN>` 才会获得从 `.antigravity-plugin/plugin.json` 复制而来的 `plugin.json`。

---

## 第一节：环境要求

### 1.1 必需组件

| 组件 | 最低版本 | 检查命令 | 说明 |
|---|---|---|---|
| Node.js | **22.0.0+** | `node -v` | 安装脚本会硬性检查；低于 22 立即失败 |
| npm | 随 Node.js | `npm -v` | 用于 `npm run verify:all` / `npm run sidecar` |
| Chrome | 120+（建议最新稳定版） | `chrome://version` | MV3、Native Messaging、`chrome.downloads` |
| PowerShell | Windows PowerShell 5.1+ 或 PowerShell 7+ | `$PSVersionTable.PSVersion` | 仅 Windows 安装脚本 |
| Bash | 3.2+（macOS 自带即可） | `bash --version` | 仅 macOS / Linux 安装脚本 |
| `agy` CLI | 可选 | `agy --version` | 存在时执行 `agy plugin validate --strict .` 与 `agy plugin list` |

Windows 检查示例：

```powershell
node -v
npm -v
$PSVersionTable.PSVersion
```

期望输出类似：

```text
v22.12.0
10.9.0
Major  Minor  Build  Revision
-----  -----  -----  --------
5      1      ...
```

macOS / Linux 检查示例：

```bash
node -v
npm -v
bash --version | head -n 1
```

若 Node.js 低于 22：

```text
v20.18.0
```

安装脚本会输出类似：

```text
[ERROR] Node.js 22.0.0 or newer is required, but found v20.18.0. ...
```

此时请从 <https://nodejs.org/> 安装 22 LTS（或使用 `nvm` / `fnm`），**重开终端**后重试。不要让脚本在旧 Node 上继续，否则 `node:fs/promises`、`AbortSignal` 等行为可能与测试基线不一致。

### 1.2 可选组件

| 组件 | 用途 | 检查命令 | 缺失影响 |
|---|---|---|---|
| `ffmpeg` | Flow `kind=gif` 的后处理与 GIF 合成 | `ffmpeg -version` | 图片/视频仍可生成；GIF 转换会失败并返回明确错误 |
| `gdrive` CLI | 将本地生成物归档到 Google Drive | `gdrive version` | 仅影响 `sync_to_drive: true`；本地落盘不受影响 |
| `agy` CLI | Antigravity 插件校验/列表 | `agy --version` | 仍可直接安装到 `<PLUGIN>`，在 Antigravity Customizations 中启用 |

`ffmpeg` 安装示例：

```powershell
# Windows（winget）
winget install --id Gyan.FFmpeg -e
```

```bash
# macOS
brew install ffmpeg

# Debian / Ubuntu
sudo apt-get update && sudo apt-get install -y ffmpeg
```

### 1.3 浏览器与账号要求

1. 使用**独立 Chrome Profile** 进行媒体自动化：Flow / Flow Music 复用 CDP 端口 `9333` 与 `<DUPLEX_HOME>/chrome-profile`，不要与日常主 Profile 混用。
2. 手动登录以下站点（安装脚本不会代填账号密码，也不会读取 Cookie）：
   - Google Flow：<https://flow.google.com/?hl=en>
   - Google Flow Music：<https://www.flowmusic.app>
   - Web Gemini：<https://gemini.google.com/app>
3. 首次使用会触发 Google 登录、验证码或 OAuth 同意页；这些必须由人工完成。遇到 CAPTCHA / 登录墙，工具会快速熔断并返回 `CAPTCHA_DETECTED` / `LOGIN_REQUIRED`，不会暴力重试。
4. Inbound 严格 opt-in：默认关闭；只有用户在 Sidecar 控制面板中手动开启（或显式勾选自启），Inbound 才监听回环地址。

### 1.4 端口与网络边界

| 端口 | 用途 | 绑定范围 |
|---|---|---|
| `8789` | Sidecar 本地控制面板 / `/healthz` | `127.0.0.1` |
| `9333` | Flow / Flow Music 独立 CDP Profile | `127.0.0.1` |
| `8792`（可配置） | Inbound Remote MCP 回环服务 | 仅 `127.0.0.1`，禁止 `0.0.0.0` |

检查端口占用：

```powershell
# Windows
Get-NetTCPConnection -LocalPort 8789,9333,8792 -ErrorAction SilentlyContinue |
  Select-Object LocalAddress,LocalPort,State,OwningProcess
```

```bash
# macOS / Linux
lsof -nP -iTCP:8789 -iTCP:9333 -iTCP:8792 -sTCP:LISTEN
```

---

## 第二节：一键安装

### 2.1 Windows（PowerShell）

在仓库根目录打开 PowerShell：

```powershell
Set-Location C:\path\to\agy-gemini-duplex
pwsh -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1
```

若仅想在落盘前预检目标安装目录是否安全（双向路径校验 + 非空陌生目录防误删）：

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1 -CheckOnly
```

Windows PowerShell 5.1 可用：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1
```

安装到自定义目录：

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1 `
  -InstallDir "D:\Antigravity\plugins\agy-gemini-duplex"
```

已加载 Inbound 扩展、知道其 32 位扩展 ID 时（推荐）：

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1 `
  -ExtensionId abcdefghijklmnopabcdefghijklmnop
```

> 扩展 ID 必须是 **32 个字符，字母范围 a–p**。不要传扩展名称或 URL；脚本会校验并拒绝非法值。

仅本地紧急调试时跳过校验（不推荐）：

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1 -SkipVerify
```

### 2.2 macOS / Linux（Bash）

```bash
cd /path/to/agy-gemini-duplex
bash scripts/install.sh
```

带 Inbound 扩展 ID：

```bash
bash scripts/install.sh --extension-id abcdefghijklmnopabcdefghijklmnop
```

自定义目录 / 跳过校验：

```bash
bash scripts/install.sh \
  --install-dir "$HOME/.gemini/config/plugins/agy-gemini-duplex" \
  --skip-verify
```

查看帮助：

```bash
bash scripts/install.sh --help
```

> 建议用 `bash scripts/install.sh` 调用，不依赖可执行位；若已 `chmod +x scripts/install.sh`，也可直接 `./scripts/install.sh`。

### 2.3 安装脚本做了什么

| 步骤 | Windows `install.ps1` | macOS/Linux `install.sh` |
|---|---|---|
| 1 | `node -v` 必须 ≥ 22.0.0，否则立即失败并给安装指引 | 同上（解析主版本号） |
| 2 | 除非 `-SkipVerify`，在仓库根执行 `npm run verify:all`，非零退出即中止 | 除非 `--skip-verify`，执行 `npm run verify:all`，失败即中止 |
| 3 | 清理并复制 `mcp/`、`mcp_config.json`、`rules/`、`skills/`、`assets/`、`extensions/`、`LICENSE`、`NOTICE`、`LICENSES/`、`README.md`、`INSTALL.md`、`.antigravity-plugin/`，并把 `.antigravity-plugin/plugin.json` 复制为 `<PLUGIN>/plugin.json` | 同上 |
| 4 | 生成 `%USERPROFILE%\.agy-gemini-duplex\native-host\run-native-host.cmd` 与 `com.agy_gemini_duplex.inbound_host.json`；注册 `HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.agy_gemini_duplex.inbound_host` | 生成 `~/.agy-gemini-duplex/native-host/run-native-host.sh` 与 `com.agy_gemini_duplex.inbound_host.json`；写入 macOS/Linux 的 Chrome `NativeMessagingHosts` 目录 |
| 5 | 若 PATH 中有 `agy`：在仓库根执行 `agy plugin validate --strict .` 与 `agy plugin list`；否则打印“已直接安装到 `<PLUGIN>`，可在 Antigravity Customizations 中校验/启用” | 同上（存在 `agy` 时执行 validate / list） |
| 6 | 打印两个扩展目录、Sidecar 启动命令、端口提示 | 同上 |

Native Messaging Host 的固定名称：

```text
com.agy_gemini_duplex.inbound_host
```

Windows 启动器内容等价于：

```bat
@echo off
setlocal
node "<PLUGIN>\mcp\src\inbound\native-host.js" %*
exit /b %ERRORLEVEL%
```

macOS / Linux 启动器内容等价于：

```bash
#!/usr/bin/env bash
set -euo pipefail
exec node '<PLUGIN>/mcp/src/inbound/native-host.js' "$@"
```

### 2.4 安装后校验

在仓库根目录执行：

```bash
agy plugin validate --strict .
agy plugin list
```

期望：`validate` 退出码为 `0`，且没有 strict 警告；`list` 能看到本地插件。若 `agy` 不存在，跳过命令，直接到 Antigravity → Customizations 查看已安装插件。

独立的仓库自检（不依赖 `agy`）：

```bash
node scripts/verify-compliance.js
node scripts/verify-plugin.js
```

期望输出（原样）：

```text
Compliance audit PASSED: licenses, NOTICE, SPDX headers, and forbidden-source scan clean.
Plugin validation PASSED: manifest, mcp_config, rules, logo, and all skills verified.
```

### 2.5 安装结果路径

Windows：

| 内容 | 路径 |
|---|---|
| 插件目录 / 本地发现清单 | `%USERPROFILE%\.gemini\config\plugins\agy-gemini-duplex\plugin.json` |
| Antigravity 源清单副本 | `%USERPROFILE%\.gemini\config\plugins\agy-gemini-duplex\.antigravity-plugin\plugin.json` |
| Native host 启动器 | `%USERPROFILE%\.agy-gemini-duplex\native-host\run-native-host.cmd` |
| Native host 清单 | `%USERPROFILE%\.agy-gemini-duplex\native-host\com.agy_gemini_duplex.inbound_host.json` |
| 注册表 | `HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.agy_gemini_duplex.inbound_host`（默认值 = 清单绝对路径） |

macOS / Linux：

| 内容 | 路径 |
|---|---|
| 插件目录 / 本地发现清单 | `~/.gemini/config/plugins/agy-gemini-duplex/plugin.json` |
| Native host 启动器 | `~/.agy-gemini-duplex/native-host/run-native-host.sh` |
| Native host 清单（macOS） | `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.agy_gemini_duplex.inbound_host.json` |
| Native host 清单（Linux） | `~/.config/google-chrome/NativeMessagingHosts/com.agy_gemini_duplex.inbound_host.json`（遵循 `XDG_CONFIG_HOME`） |

未传扩展 ID 时，清单中会出现占位符：

```json
{
  "name": "com.agy_gemini_duplex.inbound_host",
  "allowed_origins": ["chrome-extension://REPLACE_WITH_INBOUND_EXTENSION_ID/"],
  "__comment": "PLACEHOLDER: ... re-run with --extension-id <id> ..."
}
```

**这个占位符不会授权任何扩展。** 加载 Inbound 扩展后，复制 32 位 ID，重新运行安装脚本并传入 `-ExtensionId` / `--extension-id`，然后到 `chrome://extensions` 点击该扩展的“重新加载”。

---

## 第三节：加载两个 MV3 扩展与三通路物理隔离

### 3.1 加载 Outbound 扩展

1. 打开 `chrome://extensions`。
2. 右上角开启 **Developer mode / 开发者模式**。
3. 点击 **Load unpacked / 加载已解压的扩展程序**。
4. 选择：

```text
<PLUGIN>\extensions\outbound-gemini-mv3
```

macOS / Linux：

```text
<PLUGIN>/extensions/outbound-gemini-mv3
```

期望：扩展卡片名称为 `AGY Gemini Duplex — Outbound Bridge`，无红色错误；权限仅包含 `tabs`、`storage`、`downloads` 与 `https://gemini.google.com/*`。

### 3.2 加载 Inbound 扩展并绑定 Native Host

1. 同样在 `chrome://extensions` → **Load unpacked**，选择：

```text
<PLUGIN>\extensions\inbound-approval-mv3
```

macOS / Linux：

```text
<PLUGIN>/extensions/inbound-approval-mv3
```

2. 在扩展卡片上复制 **ID**（32 位，a–p）。
3. 重新运行安装脚本并传入该 ID：

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1 -ExtensionId <32位ID>
```

```bash
bash scripts/install.sh --extension-id <32位ID>
```

4. 回到 `chrome://extensions`，点击 Inbound 扩展的 **Reload / 重新加载**。
5. 检查 Native Host 是否被 Chrome 识别：

```powershell
# Windows：确认注册表默认值指向清单
Get-ItemProperty "HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.agy_gemini_duplex.inbound_host"
Get-Content "$env:USERPROFILE\.agy-gemini-duplex\native-host\com.agy_gemini_duplex.inbound_host.json"
```

```bash
# macOS
cat "$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.agy_gemini_duplex.inbound_host.json"

# Linux
cat "$HOME/.config/google-chrome/NativeMessagingHosts/com.agy_gemini_duplex.inbound_host.json"
```

期望：`allowed_origins` 精确包含：

```json
"chrome-extension://<32位ID>/"
```

> Chrome 不会接受通配符、`*` 或错误的扩展 ID。扩展 ID 随“加载已解压的扩展程序”的路径/密钥变化；移动插件目录后必须重新复制 ID 并重跑安装脚本。

### 3.3 三条通路的职责

| 通路 | 组件 | 作用范围 | 关键约束 |
|---|---|---|---|
| A. Outbound Web Gemini | `extensions/outbound-gemini-mv3` + `duplex_gemini_*` | **仅** `#agy-out=<session_key>` 标签页 | 普通 Gemini 标签页永不读取、输入、点击；只通过 `chrome.downloads` 落盘，出图仅返回 `localPath` |
| B. Outbound 确定性媒体 | `duplex_flow_*` / `duplex_music_*` + CDP | `flow.google.com`、`www.flowmusic.app`；独立 Chrome Profile，端口 `9333` | 不读取日常浏览器 Cookie；人工登录；下载失败有 4 次熔断；`max_credits` 上限 |
| C. Inbound 本地控制 | `extensions/inbound-approval-mv3` + Native Messaging + Remote MCP | **仅**普通 `gemini.google.com` 标签页；回环 `127.0.0.1` | 严格手动开启；Shadow DOM Diff 审批；`allow_once` / `allow_similar` / `deny`；写入持工作区锁 |

#### 物理隔离要点（必须逐条验证）

1. **Outbound 只作用于 `#agy-out=*`**：`outbound-gemini-mv3/content.js` 在入口处检查 `window.location.hash.startsWith('#agy-out=')`，不满足立即 `return`；它不会碰普通标签页。
2. **Inbound 严格跳过 `#agy-out=*`**：`inbound-approval-mv3/content.js` 在启动、路由、`hashchange` 时都检查 `#agy-out=`；一旦命中就 teardown，绝不把审批岛注入 Outbound 托管标签页。
3. **媒体通路与日常浏览器隔离**：Flow / Flow Music 使用 `<DUPLEX_HOME>/chrome-profile` 与 `--remote-debugging-port=9333`，不复用主 Profile 的登录态；日常 Chrome 可同时打开。
4. **网络隔离**：Inbound Remote MCP 仅允许 `127.0.0.1`；Native Host 通过 stdio 与扩展通信，不开放公网端口。Sidecar 也在 `127.0.0.1:8789`。
5. **权限隔离**：两个扩展都只申请 `https://gemini.google.com/*` host 权限；没有 `cookies`、`webRequest` 窃取权限；Inbound 额外需要 `nativeMessaging`，Outbound 额外需要 `downloads`。

### 3.4 关键环境变量（由 `mcp_config.json` / 启动命令注入）

| 变量 | 默认值 | 说明 |
|---|---|---|
| `DUPLEX_PORT` | `8789` | Sidecar / 本地控制面板端口 |
| `DUPLEX_CDP_PORT` | `9333` | Flow / Flow Music 的 CDP 端口 |
| `DUPLEX_INBOUND_PORT` | `8792` | Inbound Remote MCP 回环端口 |
| `DUPLEX_SEND_MODE` | `review` | 默认发送模式；`auto` 时高危凭据直接阻断 |
| `DUPLEX_HOME` | `~/.agy-gemini-duplex` | 配置、锁、输出、Chrome Profile 根目录 |
| `DUPLEX_OUTPUT_DIR` | `<DUPLEX_HOME>/outputs` | 媒体落盘目录 |
| `DUPLEX_DRIVE_FOLDER` | 空 | 可选 Google Drive 目标 |
| `DUPLEX_INBOUND_AUTO_START` | `false` | 设为 `true` / `1` 时，Sidecar 启动即自动拉起 Inbound MCP（默认 `false`） |
| `DUPLEX_TUNNEL_AUTO_START` | `false` | 设为 `true` / `1` 且 Inbound 已运行时，Sidecar 启动即自动拉起隧道（默认 `false`） |

`mcp_config.json` 已固定：

```json
{
  "mcpServers": {
    "duplex": {
      "command": "node",
      "args": ["./mcp/src/index.js"],
      "env": {
        "DUPLEX_PORT": "8789",
        "DUPLEX_CDP_PORT": "9333"
      }
    }
  }
}
```

### 3.5 Inbound 白名单、自启记忆与 Windows 后台静默运行

#### 1. 配置允许访问的项目白名单（`allowedInboundProjects`）

Inbound Remote MCP 默认拒绝一切未授权路径。有两种方式配置白名单：

- **方式 A（推荐，控制台可视化操作）：** 打开 Sidecar 面板 `http://127.0.0.1:8789/` → 切换到 **入站 (Inbound)** 标签页 → 在「允许访问的项目白名单」卡片中输入项目根目录（支持一次粘贴多行），点击 **添加**，或点击条目右侧 `×` 移除，修改会立即持久化到 `<DUPLEX_HOME>/config.json`。
- **方式 B（手动编辑配置文件）：** 编辑 `<DUPLEX_HOME>/config.json`，加入 `allowedInboundProjects` 数组：

```json
{
  "allowedInboundProjects": [
    "C:\\path\\to\\agy-gemini-duplex",
    "D:\\workspace\\my-app"
  ]
}
```

#### 2. 自启记忆与一键联启（`inboundAutoStart` / `tunnelAutoStart`）

- 为守住首次安装 opt-in 安全边界，`inboundAutoStart` 与 `tunnelAutoStart` 默认均为 `false`。
- 当你在控制台 **入站 (Inbound)** 卡片勾选：
  - **Sidecar 启动时自动开启本地 MCP**（`inboundAutoStart: true`）
  - **Sidecar 启动时自动开启公网隧道**（`tunnelAutoStart: true`）
  之后每次启动 Sidecar 时，都会自动拉起 Inbound MCP (`127.0.0.1:8792`) 及已配置的隧道（Quick / CF 命名隧道 / SSH 反代）。配合持久化在 `<DUPLEX_HOME>/inbound-secret.json` 的 `mcpSecret`，重启后 Web Gemini 配对路径保持不变，无需重新配对。
  > **提示（Quick Tunnel vs 固定域名）**：Quick Tunnel 每次重启都会分配新随机域名，会导致网页端 Gemini Connectors 的 `Always allow` 授权失效；长期稳定使用建议切换至 Cloudflare Named Tunnel 或 SSH 固定域名反代。
- 面板同时提供 **「一键开启 / 关闭 MCP + 隧道」** 联合按钮，便于临时手动联启或一键全停；所有 `POST /api/*` 均由每运行随机生成的 `x-sidecar-token` 与精确端口 `Origin` 校验保护。
- Sidecar 的 **运维 (Ops)** 标签页内置「0 Token 税」本地三通道用量估算账本（`<DUPLEX_HOME>/usage-ledger.jsonl`，不向任何 MCP/LLM 回包注入统计字段）；Channel 1 配对 Token 持久化于 `<DUPLEX_HOME>/outbound-hub-token.json`；可选环境变量 `DUPLEX_MUSIC_CDP_PORT`（独立音乐 CDP 端口）与 `DUPLEX_REPO_SLUG`（留空则诊断回退本地脱敏 Markdown 报告并禁用 GitHub 更新请求）。

#### 3. Windows 后台静默运行 Sidecar（无黑框驻留）

如果希望 Sidecar 在 Windows 后台静默运行而不占用前景终端窗口：

```powershell
# PowerShell 隐藏窗口后台启动 Sidecar
Start-Process -FilePath "node" `
  -ArgumentList "mcp/src/sidecar/server.js" `
  -WorkingDirectory "C:\path\to\agy-gemini-duplex" `
  -WindowStyle Hidden
```

如需开机自启，可在 Windows「任务计划程序 (Task Scheduler)」中新建登录触发任务：
- 操作：`node.exe`
- 参数：`mcp\src\sidecar\server.js`
- 起始于：`C:\path\to\agy-gemini-duplex`（或 `<PLUGIN>`）
- 勾选「不管用户是否登录都要运行」或使用 `powershell.exe -WindowStyle Hidden -NoProfile -Command "node mcp/src/sidecar/server.js"` 避免弹出控制台窗口。

需要停止后台 Sidecar 时：

```powershell
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
  Where-Object { $_.CommandLine -like '*sidecar*server.js*' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId }
```

#### 4. 可选自定义 CLI 白名单映射（`customInboundCommands`）

如需将本机固定 CLI（例如 `git status` 或自定义脚本封装）作为独立工具暴露给 Inbound MCP，可在 `<DUPLEX_HOME>/config.json` 中配置 `customInboundCommands` 数组：

```json
{
  "customInboundCommands": [
    {
      "name": "git_status_short",
      "command": "git",
      "args": ["status", "--short"],
      "description": "查看工作区精简 git 状态",
      "allowExtraArgs": false
    }
  ]
}
```

安全边界：
- `name` 仅允许 `[a-z][a-z0-9_-]{0,63}`，且不得覆盖内置工具（`list_directory`、`read_file`、`read_files`、`write_file`、`run_command`）。
- `command` 禁止包含 Shell 元字符与控制字符，执行时强制 `shell: false`。
- `allowExtraArgs` 默认 `false`（仅执行固定 `args`）；设为 `true` 时才允许调用方附加 `extra_args`。
- 所有自定义命令仍强制校验 `allowedInboundProjects`、获取 `WorkspaceLockBroker` 工作区独占写锁，并经过普通标签页 Shadow DOM 审批岛人工批准。

---

## 第四节：4 项实机冒烟验收清单

> 以下命令中的 `<REPO>` / `<PLUGIN>` / `<DUPLEX_HOME>` 按本机实际路径替换。所有“预期输出”均要求**手工截图或复制终端输出留档**；失败项不要跳过，按第五节排查。  
> MCP 工具（`duplex_*`）在 Antigravity 会话中由 agent 调用；下面同时给出自然语言 `/命令` 与底层工具参数，便于复现。

### 4.1 验收 1：Sidecar `127.0.0.1:8789`

#### 启动

终端 A：

```powershell
Set-Location <REPO>
npm run sidecar
```

```bash
cd <REPO>
npm run sidecar
```

预期启动日志（原样）：

```text
AGY Gemini Duplex Sidecar listening on http://127.0.0.1:8789
```

进程保持前台运行，无 `EADDRINUSE` / 未捕获异常。若 8789 被占用，先释放端口，或临时用 `DUPLEX_PORT=<其他端口>` 启动；不要修改 `package.json` 的 `sidecar` 脚本。

#### 健康检查

终端 B（Windows）：

```powershell
curl.exe -fsS http://127.0.0.1:8789/healthz
curl.exe -fsS -o NUL -w "%{http_code} %{content_type}`n" http://127.0.0.1:8789/
```

终端 B（macOS / Linux）：

```bash
curl -fsS http://127.0.0.1:8789/healthz
curl -fsS -o /dev/null -w '%{http_code} %{content_type}\n' http://127.0.0.1:8789/
```

预期：

```text
HTTP 200
Content-Type: application/json
{"ok":true,"service":"agy-gemini-duplex-sidecar","version":"0.1.0","host":"127.0.0.1","port":8789,"uptimeSec":12}
```

即：`/healthz` 返回 HTTP 200 且 JSON 至少含 `"ok": true`、`"service": "agy-gemini-duplex-sidecar"`、`"host": "127.0.0.1"`、`"port": 8789`；`/` 返回 HTTP 200 且 `Content-Type` 为 `text/html`。

浏览器打开：

```text
http://127.0.0.1:8789/
```

预期：页面标题为 **Duplex · 控制台 / Control Panel**，可见三通路状态、Inbound 开关（默认关闭）、版本/更新入口；页面不要求登录，不向公网发起请求。

#### 通过标准

- [ ] 监听地址是 `127.0.0.1:8789`，不是 `0.0.0.0`。
- [ ] `/healthz` 为 200 + `{"ok":true,...}`。
- [ ] `/` 为 200 + HTML 控制面板。
- [ ] 关闭终端后端口释放（`curl` 连接失败）。

---

### 4.2 验收 2：Flow / Flow Music 隔离登录与生成

#### 步骤 1：确认独立 CDP Profile 端口 `9333`

```powershell
# Windows
curl.exe -s http://127.0.0.1:9333/json/version
```

```bash
# macOS / Linux
curl -s http://127.0.0.1:9333/json/version
```

预期：返回 JSON，至少包含：

```json
{
  "Browser": "Chrome/...",
  "webSocketDebuggerUrl": "ws://127.0.0.1:9333/devtools/browser/..."
}
```

若连接被拒绝，先手动启动隔离 Chrome（必须是**独立 user-data-dir**，不能复用日常 Profile）：

Windows：

```powershell
& "$env:ProgramFiles\Google\Chrome\Application\chrome.exe" `
  --remote-debugging-port=9333 `
  --user-data-dir="$env:USERPROFILE\.agy-gemini-duplex\chrome-profile" `
  "https://flow.google.com/?hl=en"
```

macOS：

```bash
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  --remote-debugging-port=9333 \
  --user-data-dir="$HOME/.agy-gemini-duplex/chrome-profile" \
  "https://flow.google.com/?hl=en"
```

Linux：

```bash
google-chrome \
  --remote-debugging-port=9333 \
  --user-data-dir="$HOME/.agy-gemini-duplex/chrome-profile" \
  "https://flow.google.com/?hl=en"
```

再次执行 `/json/version`，应看到 `webSocketDebuggerUrl`。

#### 步骤 2：人工完成隔离登录

在刚打开的隔离 Chrome 窗口中：

1. 打开 <https://flow.google.com/?hl=en>，使用目标 Google 账号登录，完成验证码/同意页。
2. 新标签打开 <https://www.flowmusic.app>，确认同一隔离 Profile 已登录。
3. 不要在这个窗口登录个人主账号以外的敏感账号；不要安装密码管理器自动填充扩展。
4. 确认日常 Chrome 与隔离 Chrome 是两个不同 Profile（`chrome://version` 的 `Profile Path` 不同）。

#### 步骤 3：额度与登录状态检查

在 Antigravity 会话中：

```text
/duplex-flow 先调用 duplex_flow_control(action="status") 检查 Flow 登录与额度，不要消耗额度。
```

底层等价调用：

```json
{ "name": "duplex_flow_control", "arguments": { "action": "status" } }
```

预期（字段名随版本可能略有差异，但必须满足）：

```json
{
  "ok": true,
  "signed_in": true,
  "remaining_credits": 123,
  "breaker": { "open": false }
}
```

若返回 `LOGIN_REQUIRED` / `CAPTCHA_DETECTED`：回到隔离窗口人工登录/过验证码，再重试；不要连续重试消耗额度。

#### 步骤 4：Nano Banana 图片生成

自然语言：

```text
/duplex-flow 使用 Nano Banana 生成一张产品概念图：磨砂白陶瓷咖啡杯，柔和侧光，极简浅灰背景，1:1；kind=image，resolution=1k，max_credits=10，sync_to_drive=false。
```

底层等价调用：

```json
{
  "name": "duplex_flow_generate",
  "arguments": {
    "kind": "image",
    "prompt": "磨砂白陶瓷咖啡杯，柔和侧光，极简浅灰背景，1:1",
    "resolution": "1k",
    "max_credits": 10,
    "sync_to_drive": false
  }
}
```

随后：

```json
{ "name": "duplex_flow_wait", "arguments": { "job_id": "<返回的 job_id>" } }
```

预期：

```json
{
  "ok": true,
  "job_id": "...",
  "kind": "image",
  "status": "downloaded",
  "finished": true,
  "local_path": "C:\\Users\\<user>\\.agy-gemini-duplex\\outputs\\...png"
}
```

#### 步骤 5：Veo 视频与 GIF

Veo：

```json
{
  "name": "duplex_flow_generate",
  "arguments": {
    "kind": "video",
    "prompt": "5 秒产品旋转展示，柔和棚拍光，白色背景",
    "duration_sec": 5,
    "resolution": "720p",
    "max_credits": 50,
    "sync_to_drive": false
  }
}
```

GIF（需要 `ffmpeg`）：

```json
{
  "name": "duplex_flow_generate",
  "arguments": {
    "kind": "gif",
    "prompt": "3 秒循环的咖啡杯冒热气动画，扁平插画风格",
    "max_credits": 20,
    "sync_to_drive": false
  }
}
```

预期：`duplex_flow_wait` 返回 `finished: true` 与非空 `local_path`；GIF 输出的扩展名为 `.gif`，文件大小 > 0。若 `ffmpeg` 缺失，任务应明确报错而不是静默成功；安装 `ffmpeg` 后重试，且**不要重新生成已下载的媒体**，先调用：

```json
{ "name": "duplex_flow_control", "arguments": { "action": "download_existing", "job_id": "<job_id>" } }
```

断路器连续失败 4 次会打开；确认网络/登录/磁盘正常后：

```json
{ "name": "duplex_flow_control", "arguments": { "action": "reset_breaker" } }
```

#### 步骤 6：Flow Music 生成

```json
{
  "name": "duplex_music_generate",
  "arguments": {
    "prompt": "轻快的 Lo-Fi 编程背景音乐，暖色 Rhodes 电钢，80 BPM，无人声",
    "format": "mp3",
    "instrumental": true,
    "sync_to_drive": false
  }
}
```

预期：返回 `{ "ok": true, "local_path": "...mp3" }`，文件可播放且大小 > 0；`format` 改为 `wav` 时应产出 `.wav`。

#### 步骤 7：本地落盘核验

Windows：

```powershell
Get-ChildItem "$env:USERPROFILE\.agy-gemini-duplex\outputs" -Recurse -File |
  Sort-Object LastWriteTime -Descending |
  Select-Object -First 5 FullName,Length,LastWriteTime
```

macOS / Linux：

```bash
find "$HOME/.agy-gemini-duplex/outputs" -type f \
  -printf '%TY-%Tm-%Td %TH:%TM:%TS %10s %p\n' 2>/dev/null |
  sort -r | head -n 5
```

预期：最近 5 个文件包含本次生成的 `.png` / `.mp4` / `.gif` / `.mp3`，`Length` 均 > 0；路径位于 `<DUPLEX_HOME>/outputs`，不是临时目录或浏览器缓存。

#### 步骤 8（可选）：`gdrive` 归档

```bash
gdrive version
```

在生成调用中设置：

```json
{ "sync_to_drive": true, "drive_folder": "<Drive folder id>" }
```

预期：返回 `drive_path` 或等效字段；本地 `local_path` 仍存在。`gdrive` 未授权时任务应给出明确错误，不删除本地文件。

#### 通过标准

- [ ] `9333` 返回 CDP `/json/version`。
- [ ] 隔离 Profile 中 Flow / Flow Music 均已登录。
- [ ] `duplex_flow_control action=status` 返回已登录与额度。
- [ ] Nano Banana 图片、Veo 视频、GIF 至少各成功 1 次并本地落盘。
- [ ] Flow Music mp3/wav 成功 1 次并本地落盘。
- [ ] 文件均为真实媒体文件（可打开），不是 0 字节或 HTML 错误页。
- [ ] 全过程未使用主 Chrome Profile，未读取/导出 Cookie。

---

### 4.3 验收 3：`/duplex-ask` 脱敏阻断与多轮回写

前置：Outbound 扩展已加载；MCP server 已启动；隔离/专用 Gemini 标签页可正常登录。

#### 步骤 1：`auto` 模式拦截高危凭据

自然语言：

```text
/duplex-ask 请用 auto 模式复审下面这段配置：AWS_SECRET_ACCESS_KEY=AKIAIOSFODNN7EXAMPLE
```

底层等价调用：

```json
{
  "name": "duplex_gemini_ask",
  "arguments": {
    "prompt": "请复审这段配置：AWS_SECRET_ACCESS_KEY=AKIAIOSFODNN7EXAMPLE",
    "session_key": "smoke-dlp-auto",
    "send_mode": "auto"
  }
}
```

预期：**在打开/写入任何 Gemini 标签页之前**返回失败：

```json
{
  "ok": false,
  "code": "DLP_BLOCKED",
  "blockReason": "High-severity secrets detected in auto mode. Sanitize the input or switch to review mode.",
  "findings": [
    { "ruleId": "...", "severity": "high", "category": "...", "preview": "***" }
  ],
  "redactedCount": 1
}
```

核验：Chrome 中没有出现带该密钥的新标签页；Network 面板没有把明文密钥发往 `gemini.google.com`。`findings[].preview` 必须是掩码，不能回显完整密钥。

#### 步骤 2：`review` 模式脱敏 + 人工审阅

```json
{
  "name": "duplex_gemini_ask",
  "arguments": {
    "prompt": "请复审这段配置：AWS_SECRET_ACCESS_KEY=AKIAIOSFODNN7EXAMPLE",
    "session_key": "smoke-review-01",
    "send_mode": "review"
  }
}
```

预期：

- 返回 `ok: true` 或进入人工审阅流程；`sendMode: "review"`。
- `redactedCount >= 1`，`findings` 列出命中规则；原文中的密钥被替换为掩码/占位符。
- 发送前可在页面上看到脱敏预览；确认后才发送。
- 若使用 `allow_redacted_auto_send: true`，必须由用户明确确认，且发送内容仍是脱敏文本，绝不是原文。

#### 步骤 3：同一 `session_key` 多轮复用

第一轮：

```json
{
  "name": "duplex_gemini_ask",
  "arguments": {
    "prompt": "记住代号 ORBIT-7。只回复“已记住”。",
    "session_key": "smoke-multiturn-01",
    "send_mode": "review"
  }
}
```

第二轮：

```json
{
  "name": "duplex_gemini_ask",
  "arguments": {
    "prompt": "刚才的代号是什么？只回复代号。",
    "session_key": "smoke-multiturn-01",
    "send_mode": "review"
  }
}
```

预期：

- 两次响应都返回 `sessionKey: "smoke-multiturn-01"`、`tabHash: "#agy-out=smoke-multiturn-01"`。
- Chrome 中始终只有 **1 个** 该 `#agy-out=smoke-multiturn-01` 标签页，没有每次新建。
- 第二轮能正确回答 `ORBIT-7`，证明上下文连续。
- 可用下列调用检查会话/熔断状态：

```json
{ "name": "duplex_gemini_status", "arguments": {} }
```

期望包含活动会话、队列长度、`breaker` 状态；不应出现重复的同一 `session_key` 标签页。

#### 步骤 4：出图仅返回 `localPath`

```json
{
  "name": "duplex_gemini_image",
  "arguments": {
    "prompt": "一张 1:1 的极简产品图：白色陶瓷杯，浅灰背景",
    "session_key": "smoke-image-01",
    "send_mode": "review"
  }
}
```

预期：

```json
{
  "ok": true,
  "localPath": "C:\\Users\\<user>\\.agy-gemini-duplex\\outputs\\...png",
  "sessionKey": "smoke-image-01",
  "tabHash": "#agy-out=smoke-image-01"
}
```

硬性要求：

- 返回值中**不得**出现 `data:image/...;base64,...`。
- 图片由扩展通过 `chrome.downloads` 落盘，MCP 只读本地路径。
- 若返回 `IMAGE_BASE64_FORBIDDEN`，视为失败（这是有意的 fail-closed 保护）。
- 用文件管理器/命令确认 `localPath` 文件存在且可打开，大小 > 0。

#### 步骤 5：CAPTCHA / 登录熔断

在 Gemini 页面触发验证码或退出登录，然后调用：

```json
{ "name": "duplex_gemini_ask", "arguments": { "prompt": "ping", "session_key": "smoke-circuit" } }
```

预期：返回 `code: "CAPTCHA_DETECTED"` 或 `code: "LOGIN_REQUIRED"`，并且不会循环重试。人工在浏览器中解决后：

```json
{ "name": "duplex_gemini_status", "arguments": { "resume": true } }
```

预期：熔断解除，后续调用可继续；未解决前继续调用仍快速失败。

#### 通过标准

- [ ] `auto` 模式对高危凭据返回 `DLP_BLOCKED`，无明文出站。
- [ ] `review` 模式脱敏并允许人工审阅后发送。
- [ ] 同一 `session_key` 复用同一 `#agy-out=*` 标签页，多轮上下文正确。
- [ ] 出图仅返回 `localPath`，无 base64。
- [ ] CAPTCHA/登录墙触发熔断，人工恢复后可 resume。
- [ ] 普通 Gemini 标签页未被 Outbound 扩展读写。

---

### 4.4 验收 4：Inbound 审批写文件与 AGY 写入锁冲突拦截

前置：

- Inbound 扩展已加载并 Reload；Native Host 已用正确扩展 ID 注册。
- Sidecar 面板可打开；Inbound 默认关闭。
- 已准备一个允许写入的测试项目目录，例如 `<TEST_PROJECT>`，仅用于冒烟，不要用生产仓库。

#### 步骤 1：确认 Inbound 严格 opt-in（默认关闭）

```json
{ "name": "duplex_inbound_status", "arguments": {} }
```

预期：`running: false`（或 `active: false`），无监听端口，`pendingApprovals: 0`，`locks: []`。若默认已开启，视为失败：Inbound 必须由用户手动开启。

#### 步骤 2：人工开启 Inbound

在 Sidecar 面板 `http://127.0.0.1:8789/` 中点击 **本地 MCP · 关闭**（或 **一键开启 MCP + 隧道**）；或在 Antigravity 会话中明确调用：

```json
{ "name": "duplex_inbound_control", "arguments": { "action": "start" } }
```

再次检查：

```json
{ "name": "duplex_inbound_status", "arguments": {} }
```

预期：

```json
{
  "running": true,
  "host": "127.0.0.1",
  "port": 8792,
  "mcpPath": "/mcp/<secret>",
  "pendingApprovals": 0,
  "locks": []
}
```

核验：监听地址必须是 `127.0.0.1`，不能是 `0.0.0.0`；控制面板会显示配对所需的 MCP URL / 隧道 URL。只把该 URL 粘贴到 Web Gemini 的 **Custom Connected Apps**，不要发到聊天、Issue 或截图里。

#### 步骤 3：确认 `#agy-out=*` 标签页不注入审批岛

1. 保留/打开一个 Outbound 托管标签页，URL 形如：

```text
https://gemini.google.com/app#agy-out=smoke-inbound-isolation
```

2. 在普通标签页触发任一 Inbound 待审批操作（下一步），同时切回该 `#agy-out=` 标签页观察。
3. 预期：该标签页**没有**审批卡、没有 Shadow DOM 审批根节点、没有 `allow_once` 按钮；扩展在入口与 `hashchange` 时均会跳过/teardown。
4. 对照普通标签页 `https://gemini.google.com/app`：审批卡只应出现在这里。

#### 步骤 4：普通标签页 Shadow DOM Diff 审批，`allow_once` 写入

通过已配对的 Web Gemini / MCP 客户端调用 `write_file`（或在 Antigravity 会话中让 agent 调用）：

```json
{
  "name": "write_file",
  "arguments": {
    "project_path": "<TEST_PROJECT>",
    "file_path": "smoke/hello.txt",
    "content": "hello from inbound\n"
  }
}
```

预期：

1. 普通 Gemini 标签页右上/浮层出现 **Shadow DOM Diff 审批卡**，显示目标文件、旧内容/新内容 diff、风险提示。
2. 按钮包含 `allow_once`、`allow_similar`、`deny`（具体文案可能本地化，但语义一致）。
3. 点击 `allow_once` 后，文件被写入：

```powershell
Get-Content "<TEST_PROJECT>\smoke\hello.txt"
```

```bash
cat "<TEST_PROJECT>/smoke/hello.txt"
```

期望输出：

```text
hello from inbound
```

4. `duplex_inbound_status` 的 `pendingApprovals` 回到 `0`，并产生审批审计记录。
5. 点击 `deny` 的对照测试：文件不产生/不修改，审批关闭。
6. `allow_similar` 只对同类安全前缀生效，不应无限放行所有写入。

> 若审批卡不出现：检查 Inbound 扩展是否 Reload、Native Host 清单的 `allowed_origins` 是否与扩展 ID 完全一致、Sidecar 是否运行、当前标签页是否误带 `#agy-out=`。

#### 步骤 5：AGY 写入锁冲突拦截 `WORKSPACE_LOCKED_BY_AGY`

先由 AGY 侧对同一项目持写锁（模拟 agent 正在写入）：

```json
{
  "name": "duplex_inbound_control",
  "arguments": {
    "action": "acquire_agy_lock",
    "project_path": "<TEST_PROJECT>",
    "ttl_ms": 300000
  }
}
```

预期返回：

```json
{ "ok": true, "lease_id": "<lease-id>", "owner": "agy", "expires_at": "..." }
```

保持锁未释放，再从 Inbound 调用写入：

```json
{
  "name": "write_file",
  "arguments": {
    "project_path": "<TEST_PROJECT>",
    "file_path": "smoke/blocked.txt",
    "content": "must not be written\n"
  }
}
```

预期：在审批/写入前被锁拦截：

```json
{
  "ok": false,
  "code": "WORKSPACE_LOCKED_BY_AGY",
  "message": "Workspace is locked",
  "conflict": { "owner": "agy", "leaseId": "...", "projectPath": "<TEST_PROJECT>" }
}
```

核验：`smoke/blocked.txt` **不存在**；原文件未被修改；普通标签页不应出现可绕过的审批卡。

释放锁后重试：

```json
{
  "name": "duplex_inbound_control",
  "arguments": { "action": "release_agy_lock", "lease_id": "<lease-id>" }
}
```

再次调用 `write_file`，应重新弹出审批卡；点击 `allow_once` 后成功写入。

> 锁默认 TTL 约 60 秒；冒烟时显式传 `ttl_ms: 300000`，避免锁在操作中途过期导致误判。

#### 通过标准

- [ ] Inbound 默认关闭，必须人工开启。
- [ ] 开启后仅监听 `127.0.0.1`，`mcpPath` 含随机 secret。
- [ ] `#agy-out=*` 标签页无审批岛、无按钮、无注入。
- [ ] 普通 Gemini 标签页出现 Shadow DOM Diff 审批卡；`allow_once` 成功写入，`deny` 不写。
- [ ] AGY 持锁时 Inbound 写入返回 `WORKSPACE_LOCKED_BY_AGY`，文件无变化。
- [ ] 释放锁后审批写入恢复正常；全程无自动批准。

---

## 第五节：故障排查与合规安全红线

### 5.1 安装与插件发现

| 现象 | 可能原因 | 处理 |
|---|---|---|
| `Node.js 22.0.0 or newer is required` | Node 版本过低 / 多版本共存 | `node -v` 确认；用 nvm/fnm 切换到 22+；重开终端 |
| `npm run verify:all` 失败 | 测试/合规/插件校验未过 | 先单独运行 `npm test`、`node scripts/verify-compliance.js`、`node scripts/verify-plugin.js` 定位；不要用 `-SkipVerify` 掩盖发布问题 |
| Antigravity 看不到插件 | 未复制到 `<PLUGIN>` / 未生成 `<PLUGIN>/plugin.json` | 确认安装脚本成功；检查 `<PLUGIN>/plugin.json` 与 `.antigravity-plugin/plugin.json`；重启 Antigravity |
| `agy plugin validate --strict .` 报 root 文件警告 | 源仓库被误加了根 `plugin.json` / `AGENTS.md` / `.mcp.json` / `mcp.json` | **删除源仓库根目录的这些文件**；`plugin.json` 只允许存在于安装目标 `<PLUGIN>` |
| `agy` 不存在 | 未安装 Antigravity CLI | 插件仍可直接安装；在 Antigravity → Customizations 中校验/启用，或安装 `agy` 后重跑校验 |
| PowerShell 拒绝执行脚本 | ExecutionPolicy | 使用 `pwsh -NoProfile -ExecutionPolicy Bypass -File ...`；不要全局永久降低策略 |

### 5.2 Native Messaging / Inbound

| 现象 | 可能原因 | 处理 |
|---|---|---|
| `Specified native messaging host not found` | 注册表/清单路径错误，或清单不存在 | Windows 检查 `HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.agy_gemini_duplex.inbound_host` 默认值；确认 JSON 中 `path` 指向存在的 `.cmd`；重启 Chrome |
| `Access to the specified native messaging host is forbidden` | `allowed_origins` 与扩展 ID 不一致 | 从 `chrome://extensions` 复制 Inbound 扩展 ID；重跑安装脚本带 `-ExtensionId` / `--extension-id`；Reload 扩展；重启 Chrome |
| 扩展 ID 变了 | 移动了插件目录 / 重新加载未解压扩展 | 重新复制 ID 并重跑安装；占位符 `REPLACE_WITH_INBOUND_EXTENSION_ID` 永远无效 |
| 审批卡不出现 | Inbound 未开启 / 扩展未 Reload / 当前是 `#agy-out=` 标签页 | 先在 Sidecar 手动开启；Reload 扩展；换普通 `gemini.google.com/app` 标签页；检查 Native Host |
| 审批卡出现在 Outbound 标签页 | 扩展版本不匹配 / 被篡改 | 立即停用；确认使用仓库原版 `extensions/inbound-approval-mv3`；`#agy-out=` 必须 teardown |
| `WORKSPACE_LOCKED_BY_AGY` | AGY 正持有同目录/父目录写锁 | 等 AGY 任务结束，或 `duplex_inbound_control action=release_agy_lock` 释放自己的测试锁；不要强删锁文件 |
| Inbound 端口无法访问 | 未开启 / 绑定失败 / 防火墙 | 确认 `running:true`、`host:127.0.0.1`；检查 8792 占用；Inbound 不应暴露公网 |

### 5.3 Sidecar / CDP / 媒体

| 现象 | 可能原因 | 处理 |
|---|---|---|
| `EADDRINUSE :8789` | 旧 Sidecar 未退出 | Windows `Get-NetTCPConnection -LocalPort 8789` 找 PID 后结束；POSIX `lsof -i :8789`；或临时改 `DUPLEX_PORT` |
| `npm run sidecar` 立即退出 / 端口未监听 | 8789 被占用或启动异常 | 看终端 `EADDRINUSE`/堆栈；释放 8789；确认 `mcp/src/sidecar/server.js` 存在；不要改 `package.json` 的 `sidecar` 脚本 |
| `9333` 连接拒绝 | Chrome 未启动 / 端口冲突 / 旧进程 | 用隔离 `--user-data-dir` 启动；关闭占用 9333 的旧 Chrome；确认没有复用日常 Profile |
| Chrome 136+ 拒绝远程调试 | 使用了默认 Profile | 必须使用非默认 `--user-data-dir`（本手册已给出 `<DUPLEX_HOME>/chrome-profile`） |
| Flow 一直要求登录 | 隔离 Profile 无登录态 / Cookie 隔离 | 在隔离窗口人工登录；不要从主 Profile 复制 Cookie |
| `CAPTCHA_DETECTED` / `LOGIN_REQUIRED` | 风控 / 登录墙 | 人工处理；不要高频重试；必要时等待后重试 |
| 额度不足 / `max_credits` 拦截 | 额度低于请求 | 降低 `max_credits`、换更低分辨率/时长，或充值；不要绕过额度保护 |
| GIF 失败 | 未安装 `ffmpeg` / 源视频损坏 | 安装 `ffmpeg` 并确认 `ffmpeg -version`；先 `download_existing`，不要重新生成 |
| `gdrive` 失败 | 未授权 / 路径含控制字符 | `gdrive` 完成 OAuth；本地文件保留；检查 `drive_folder` |
| 下载文件 0 字节 / HTML | 登录失效 / 下载被拦截 | 检查隔离窗口登录与下载目录权限；重置断路器后重试；不要反复生成消耗额度 |

### 5.4 `/duplex-ask` / DLP

| 现象 | 可能原因 | 处理 |
|---|---|---|
| `DLP_BLOCKED` | `auto` 模式命中高危密钥 | 删除密钥/改用环境变量引用；或改 `review` 模式人工审阅脱敏文本 |
| `review` 仍显示敏感内容 | 使用了旧扩展/旧 MCP 缓存 | 确认 `redactedCount`、`findings`；Reload 扩展与 MCP；不要发送原文 |
| 多轮变成多个标签页 | `session_key` 不稳定 / 被改写 | 使用固定、合法的 `session_key`（`[A-Za-z0-9._:-]{1,128}`）；检查 `tabHash` 是否为同一 `#agy-out=` |
| 普通 Gemini 标签页被操作 | 扩展异常/旧版本 | 停用 Outbound；确认入口 hash guard 存在；不要用普通标签页做 outbound |
| `IMAGE_BASE64_FORBIDDEN` | 扩展返回内联 base64 | 视为失败；确认使用 `chrome.downloads` 落盘的官方扩展；不要把 base64 写入日志 |
| `CAPTCHA_DETECTED` 后一直失败 | 熔断未恢复 | 人工解决后 `duplex_gemini_status({resume:true})`；仍失败则重启 MCP/Sidecar |

### 5.5 合规与安全红线（发布/提交前逐条确认）

1. **许可证**：项目整体为 **GPL-3.0-or-later**。分发时必须保留 `LICENSE`、`NOTICE`、`LICENSES/GPL-3.0-or-later.txt`、`LICENSES/MIT-Gemini-Bridge.txt`、`LICENSES/ISC-flow-mcp.txt`；不得删除上游 MIT/ISC 归属。
2. **禁止未授权仓库引用**：不得在代码、文档、注释、测试夹具中引用未授权的第三方仓库名称/片段；`node scripts/verify-compliance.js` 必须通过。
3. **禁止根清单污染**：源仓库根目录不得出现 `plugin.json`、`AGENTS.md`、`.mcp.json`、`mcp.json`；`plugin.json` 只允许出现在安装目标 `<PLUGIN>`。`node scripts/verify-plugin.js` 必须通过。
4. **禁止 Cookie / 密码窃取**：不得读取、导出、上传浏览器 Cookie、密码、令牌；不得调用私有 Google API；媒体通路只通过人工登录后的 CDP 操作页面。
5. **禁止自动批准**：Inbound 审批必须人工点击 `allow_once` / `allow_similar` / `deny`；不得实现“默认允许”“记住所有”“静默写入”。
6. **禁止 Outbound / Inbound 串线**：Outbound 只碰 `#agy-out=*`；Inbound 必须跳过 `#agy-out=*`；任何一边的注入/审批岛越界都按安全缺陷处理。
7. **禁止内联图片**：出图/媒体只允许本地路径或 `chrome.downloads` 落盘；MCP 返回 base64 视为失败。
8. **禁止公网绑定**：Inbound / Sidecar 只监听 `127.0.0.1`；Native Host 只走 stdio；不得把 `/mcp/<secret>` 发到公开渠道。
9. **写入锁**：Inbound 写入/命令必须先拿租约；与 AGY 冲突时返回 `WORKSPACE_LOCKED_BY_AGY` 并保持文件不变；不得绕过 `lock-broker`。
10. **敏感数据**：不要提交 `<DUPLEX_HOME>`（配置、锁、输出、Chrome Profile、日志）、`.env`、密钥、真实账号截图；Issue 只使用 `duplex_diagnostics` 生成的脱敏摘要与预填链接。
11. **命令/模板注入**：安装脚本不 `eval` 用户输入；扩展 ID 用固定正则校验；Native Host 启动器路径使用引号；配置/日志中的换行与控制字符必须拒绝或转义。
12. **发布校验**：提交前至少运行：

```bash
node scripts/verify-compliance.js
node scripts/verify-plugin.js
```

期望两行 `PASSED`（见 2.4）。任何 `FAILED` 都不得发布。

---

## 附录 A：最小命令速查

```powershell
# Windows 安装
pwsh -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1
pwsh -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1 -ExtensionId <id>

# 校验
agy plugin validate --strict .
agy plugin list
node scripts/verify-compliance.js
node scripts/verify-plugin.js

# Sidecar
npm run sidecar
curl.exe -fsS http://127.0.0.1:8789/healthz

# CDP
curl.exe -s http://127.0.0.1:9333/json/version
```

```bash
# macOS / Linux 安装
bash scripts/install.sh
bash scripts/install.sh --extension-id <id>

# 校验
agy plugin validate --strict .
agy plugin list
node scripts/verify-compliance.js
node scripts/verify-plugin.js

# Sidecar
npm run sidecar
curl -fsS http://127.0.0.1:8789/healthz

# CDP
curl -s http://127.0.0.1:9333/json/version
```

## 附录 B：卸载

Windows（只删除插件与 Native Host，不动 `<DUPLEX_HOME>/outputs`）：

```powershell
Remove-Item -Recurse -Force "$env:USERPROFILE\.gemini\config\plugins\agy-gemini-duplex" -ErrorAction SilentlyContinue
Remove-Item -Recurse -Force "$env:USERPROFILE\.agy-gemini-duplex\native-host" -ErrorAction SilentlyContinue
Remove-Item -Recurse -Force "HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.agy_gemini_duplex.inbound_host" -ErrorAction SilentlyContinue
```

macOS：

```bash
rm -rf "$HOME/.gemini/config/plugins/agy-gemini-duplex"
rm -rf "$HOME/.agy-gemini-duplex/native-host"
rm -f "$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.agy_gemini_duplex.inbound_host.json"
```

Linux：

```bash
rm -rf "$HOME/.gemini/config/plugins/agy-gemini-duplex"
rm -rf "$HOME/.agy-gemini-duplex/native-host"
rm -f "${XDG_CONFIG_HOME:-$HOME/.config}/google-chrome/NativeMessagingHosts/com.agy_gemini_duplex.inbound_host.json"
```

最后到 `chrome://extensions` 移除两个扩展，并重启 Chrome / Antigravity。

---

**License**：GPL-3.0-or-later。上游归属与边界见仓库 `NOTICE` 与 `LICENSES/`。
