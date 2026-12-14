---
name: duplex-flow
description: Google Flow 生图（Nano Banana）、Veo 视频或 GIF 导出（duplex_flow_*）
---
# /duplex-flow — Google Flow 确定性流水线

1. 消耗额度生成视频前，先调用 `duplex_flow_control`，`action: "status"` 检查登录状态与剩余额度。
2. 调用 `duplex_flow_generate`，明确 `kind`（`image`、`video` 或 `gif`）、`prompt` 与 `max_credits` 额度保护。
3. 轮询 `duplex_flow_wait` 直到 `finished: true`。下载失败时不要重新生成，先调用 `duplex_flow_control` 的 `action: "download_existing"`。
4. 请求了 `sync_to_drive: true` 时返回 `{ local_path, drive_path }`，下游任务直接读取本地文件。
5. 调用 `duplex_flow_generate` / `duplex_flow_control`（`download_existing`）时，默认把当前活跃项目目录作为 `workspace_root` 传入；未在面板手动配置下载路径时，成品会自动落到 `<workspace_root>/agy-duplex-media/flow`，切换项目即自动切换目录（显式 `output_dir` 优先级最高）。
6. 返回 `LOGIN_REQUIRED` / `CAPTCHA_DETECTED` 时暂停并请用户在隔离浏览器窗口人工处理；严禁自动化登录、提取 Cookie 或绕过验证。
