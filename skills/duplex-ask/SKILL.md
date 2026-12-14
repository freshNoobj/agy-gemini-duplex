---
name: duplex-ask
description: 网页 Gemini 脱敏问答、架构评审与多轮续聊（duplex_gemini_ask）
---
# /duplex-ask — 网页 Gemini 多轮外发

1. 只收集最小必要上下文（报错栈、目标 diff 或简短设计说明）。调用 `duplex_gemini_ask` 前必须剔除 `.env`、凭据、Cookie 与个人绝对路径。
2. **显式传入 `workspace_root`**（当前项目根目录）。它让绝对路径收敛为 `<WORKSPACE>`、让附件标签变成工作区相对路径，并把派生的 `session_key` 绑定到正确的项目上下文。
3. 指定或复用稳定的 `session_key`（如 `bug-auth-500`、`review-pr-42`），让后续测试输出与修复继续写入同一个网页 Gemini 标签页。
4. 若返回 `CAPTCHA_DETECTED` 或 `LOGIN_REQUIRED`，立即停止，提示用户在浏览器中人工完成验证；严禁自动登录、读取 Cookie 或绕过 CAPTCHA。
5. 人工验证完成后，**唯一恢复入口**是 `duplex_gemini_status({ resume: true })`；在此之前任何 `duplex_gemini_ask` 都会返回 `MANUAL_ACTION_REQUIRED`，不要重试、不要新开会话、不要绕过熔断。
6. 本地改完并跑完测试后，只回传新增 diff 与失败输出，用同一 `session_key` 再次调用 `duplex_gemini_ask`。
7. 若结果带有 `tabRecycled: true` 与 `previousSessionKey`，说明复用的空闲标签页已被导航重置、旧上下文丢失：按需补发必要上下文，不要假定模型仍记得前几轮。
8. 软路由分工（吸收 `gemini-web-bot` 指引）：复杂架构对比、独立代码盲审（Second Opinion）、大上下文分析等**只读思考**任务优先外包给 `duplex_gemini_ask`（经 `dlp-guard` 脱敏后外发）；本地文件编辑、命令执行、测试验收始终由本地 Agent 完成，外发回复只是建议，落地与验证必须在本地。所有外发严守脱敏与三通路隔离红线，此红线不因路由而放宽。
