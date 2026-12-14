---
name: duplex-ops
description: 检查三通路健康状态、检查更新或导出脱敏诊断包（duplex_diagnostics）
---
# /duplex-ops — 运维、更新与诊断

1. 调用 `duplex_diagnostics`，检查 Node/操作系统/浏览器环境、活动锁与最近的脱敏错误摘要。
2. 报告 bug 或网页 DOM 选择器失效时，给出预填的 GitHub Issue 链接，并确认密钥、Cookie 与个人路径均已剔除。
3. 引导用户使用本地 Sidecar 控制面板完成一键检查更新与配置修改。
