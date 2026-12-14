---
name: duplex-img
description: 网页 Gemini 快速生图/改图并自动落盘返回本地路径（duplex_gemini_image）
---
# /duplex-img — 网页 Gemini 快速生图

1. 调用 `duplex_gemini_image` 生成或修改单张图片；默认复用稳定的 `session_key`（如 `duplex-img`）以免重复新开多个 `#agy-out=*` 标签页，仅在需要隔离独立会话时另传新的 `session_key`。
2. 提示词只描述画面主体、风格、构图与比例；严禁把图片 base64 作为入参或返回值传递，始终以返回的 `local_path` 读取本地文件。
3. 需要归档 Google Drive 时传 `sync_to_drive: true`，并回报 `{ local_path, drive_path }`；未要求归档时不要开启。
4. 严禁绕过登录或 CAPTCHA：返回 `LOGIN_REQUIRED` / `CAPTCHA_DETECTED` 时暂停，请用户在浏览器窗口人工处理后再重试，不要高频重试。
