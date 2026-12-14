---
name: duplex-in
description: 开启/管理网页 Gemini 控本地审批与工作区写入锁（duplex_inbound_*）
---
# /duplex-in — 安全的 Inbound 本地控制

1. 调用 `duplex_inbound_status`，检查 Inbound Remote MCP 服务与隧道是否在线，并查看当前工作区锁。
2. 提醒用户 Inbound 启用必须人工操作：打开本地 Sidecar 控制面板（`http://127.0.0.1:8789`）切换隧道，并在网页 Gemini 的 Custom Connected Apps 中完成配对。
3. 确保 Inbound 项目被显式加入白名单：`Read: allow`、`Write: ask`、`Command: ask`，并确认目标目录上没有冲突的 AGY 写入锁。
4. 严禁从 Outbound 自动化会话自动触发 Inbound 本地控制动作，三条通道必须保持隔离。
