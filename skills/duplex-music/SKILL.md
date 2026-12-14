---
name: duplex-music
description: Google Flow Music 文本生成音乐并下载到本地（duplex_music_generate）
---
# /duplex-music — Google Flow Music 适配器

1. 需要时把用户的音乐需求结构化为清晰属性：`Genre`、`Mood`、`Tempo`、`Instruments` 与 `Lyrics / Instrumental`。
2. 调用 `duplex_music_generate`，指定输出 `format`（`mp3` 或 `wav`）与可选的 `sync_to_drive`；始终从返回的 `local_path` 读取成品。
3. 默认把当前活跃项目目录作为 `workspace_root` 传入；未在面板手动配置下载路径时，成品自动落到 `<workspace_root>/agy-duplex-media/music`，切换项目即自动隔离存放（显式 `output_dir` 优先级最高）。
4. 若工具返回 `LOGIN_REQUIRED` 或 `CAPTCHA_DETECTED`，暂停并请用户在专用媒体浏览器窗口内登录或过验证码，严禁自动登录、读取 Cookie 或绕过 CAPTCHA。
