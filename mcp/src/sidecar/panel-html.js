// SPDX-License-Identifier: GPL-3.0-or-later
// @ts-check

/**
 * Self-contained control panel markup for the loopback sidecar.
 *
 * Everything (CSS + JS + i18n) is inlined so the page keeps working under
 * `Content-Security-Policy: default-src 'none'` — no <link href>, no
 * <script src>, no CDN. The three top-level tabs are switched client-side and
 * remembered in localStorage.
 */
export const PANEL_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Duplex · 控制台 / Control Panel</title>
<style>
:root{
  color-scheme:dark;
  --bg:#11151B;--surface:#171C24;--elevated:#1E2530;
  --border:#252C38;--border-hover:#334155;
  --accent:#3B82F6;--accent-hover:#2563EB;
  --ok:#22C55E;--warn:#F59E0B;--err:#EF4444;--muted:#64748B;
  --text:#EDF2F7;--text-dim:#8B98AB;
  --r:8px;
  --font:'PingFang SC','Microsoft YaHei UI','Segoe UI',system-ui,sans-serif;
  --mono:'JetBrains Mono','Cascadia Code',ui-monospace,monospace;
}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--text);font:13px/1.5 var(--font);font-variant-numeric:tabular-nums;-webkit-font-smoothing:antialiased}
.mono{font-family:var(--mono);font-size:11px}

/* top bar */
header.top{display:flex;align-items:center;gap:8px;height:44px;padding:0 12px;border-bottom:1px solid var(--border)}
.brand{font-size:13px;font-weight:600;letter-spacing:.01em;white-space:nowrap}
.addr{font-family:var(--mono);font-size:11px;color:var(--text-dim);white-space:nowrap}
.addr b{color:var(--text);font-weight:600}
#health{flex:1 1 auto;min-width:0;font-size:11px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#health.live{color:var(--ok)}
.lang{display:inline-flex;flex:none;border:1px solid var(--border);border-radius:6px;overflow:hidden}
.lang button{height:22px;padding:0 8px;border:0;border-radius:0;background:transparent;color:var(--text-dim);font:600 11px/1 var(--font);cursor:pointer}
.lang button+button{border-left:1px solid var(--border)}
.lang button:hover{color:var(--text)}
.lang button.active{background:var(--elevated);color:var(--text)}

/* tabs */
nav.tabs{display:flex;gap:2px;padding:0 8px;position:sticky;top:0;z-index:5;background:var(--bg);border-bottom:1px solid var(--border)}
.tab{flex:1 1 0;display:inline-flex;align-items:center;justify-content:center;gap:6px;height:36px;padding:0 6px;border:0;border-bottom:2px solid transparent;background:transparent;color:var(--text-dim);font:600 12px/1 var(--font);cursor:pointer;white-space:nowrap}
.tab:hover{color:var(--text)}
.tab.active{color:var(--text);border-bottom-color:var(--accent)}

/* layout */
main{padding:12px;max-width:540px;margin:0 auto}
.panel{display:grid;gap:10px}
.card{background:var(--surface);border:1px solid var(--border);border-radius:10px;padding:12px}
.card-h{position:relative;display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:18px;margin-bottom:10px}
.card-title{display:flex;align-items:center;gap:6px;flex:1 1 auto;min-width:0}
.card-h h2{margin:0;flex:1 1 auto;min-width:0;font-size:12.5px;font-weight:600;line-height:1.35;overflow-wrap:anywhere}
.meta{flex:none;font-family:var(--mono);font-size:10.5px;color:var(--muted);white-space:nowrap;text-decoration:none}
a.meta:hover{color:var(--accent)}
.note{margin-top:10px;font-family:var(--mono);font-size:11px;color:var(--text-dim);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}

/* controls */
.field{margin-top:10px}
.field.first{margin-top:0}
label{display:block;margin-bottom:5px;font-size:11px;color:var(--text-dim)}
input,select,textarea{width:100%;background:var(--elevated);border:1px solid var(--border);border-radius:7px;color:var(--text);font:inherit;font-size:12px;min-width:0}
input,select{height:32px;padding:0 9px}
textarea{min-height:64px;padding:7px 9px;font-family:var(--mono);font-size:11.5px;line-height:1.55;resize:vertical}
input::placeholder,textarea::placeholder{color:var(--muted)}
input:hover:not(:disabled),select:hover:not(:disabled),textarea:hover:not(:disabled){border-color:var(--border-hover)}
input:disabled,select:disabled,textarea:disabled{opacity:.5;cursor:not-allowed}
:focus-visible{outline:1.5px solid var(--accent);outline-offset:2px}
.row{position:relative;display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.row.nowrap{flex-wrap:nowrap}
.row.nowrap input,.row.nowrap select{width:auto;flex:1 1 auto;min-width:0}
.grow{flex:1 1 auto;width:auto;min-width:0}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:30px;padding:0 10px;border:1px solid var(--border);border-radius:7px;background:var(--elevated);color:var(--text);font:600 12px/1 var(--font);white-space:nowrap;cursor:pointer;flex:none}
.btn:hover:not(:disabled){border-color:var(--border-hover);background:#242C39}
.btn:disabled{opacity:.5;cursor:not-allowed}
.btn.primary{background:var(--accent);border-color:var(--accent);color:#fff}
.btn.primary:hover:not(:disabled){background:var(--accent-hover);border-color:var(--accent-hover)}
.btn.ghost{background:transparent;color:var(--text-dim)}
.btn.ghost:hover:not(:disabled){background:transparent;border-color:var(--border-hover);color:var(--text)}
.tg{display:inline-flex;align-items:center;gap:7px;height:32px;max-width:100%;padding:0 11px;border:1px solid var(--border);border-radius:7px;background:var(--elevated);color:var(--text-dim);font:600 12px/1 var(--font);white-space:nowrap;cursor:pointer;flex:none}
.tg span{overflow:hidden;text-overflow:ellipsis}
.tg:hover:not(:disabled){border-color:var(--border-hover);color:var(--text)}
.tg:disabled{opacity:.5;cursor:not-allowed}
.tg.on{background:rgba(34,197,94,.10);border-color:rgba(34,197,94,.45);color:var(--text)}
.chk{display:flex;align-items:center;gap:7px;margin-top:8px;margin-bottom:0;font-size:11.5px;color:var(--text-dim);cursor:pointer;user-select:none}
.chk input[type=checkbox]{width:14px;height:14px;height:14px;margin:0;padding:0;accent-color:var(--accent);cursor:pointer;flex:none}
.seg{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:2px;margin-top:10px;padding:2px;background:var(--bg);border:1px solid var(--border);border-radius:7px}
.seg button{height:26px;padding:0 4px;border:1px solid transparent;border-radius:5px;background:transparent;color:var(--text-dim);font:600 11.5px/1 var(--font);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:pointer}
.seg button:hover{color:var(--text)}
.seg button.active{background:var(--elevated);border-color:var(--border-hover);color:var(--text)}
/* A running tunnel locks the other modes: they stay visible but read as inert. */
.seg button:disabled{opacity:.42;color:var(--muted);cursor:not-allowed}
.seg button:disabled:hover{color:var(--muted)}
.bar{display:block;height:28px;line-height:26px;margin-top:8px;padding:0 9px;background:var(--bg);border:1px solid var(--border);border-radius:7px;font:11px/26px var(--mono);color:var(--text-dim);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bar.on{border-color:rgba(34,197,94,.4);color:var(--text)}

/* allowlist: one compact row per allowed project root + single-line add bar */
.alist{display:grid;gap:4px}
.alist-empty{padding:8px 9px;border:1px dashed var(--border);border-radius:7px;font-size:11px;line-height:1.5;color:var(--muted)}
.alist-row{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:6px;min-height:28px;padding:0 4px 0 9px;background:var(--elevated);border:1px solid var(--border);border-radius:6px}
.alist-row:hover{border-color:var(--border-hover)}
.alist-path{font-family:var(--mono);font-size:11px;color:var(--text);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.alist-del{width:22px;height:22px;padding:0;border:0;border-radius:5px;background:transparent;color:var(--text-dim);font:600 14px/1 var(--font);cursor:pointer}
.alist-del:hover{background:rgba(239,68,68,.12);color:#FCA5A5}
.alist-del:disabled{opacity:.4;cursor:not-allowed}
.hint{margin-top:8px;font-size:11px;line-height:1.5;color:var(--text-dim)}
.hint:empty{display:none}
.hint.bad{color:#FCA5A5}
.hint.warn{color:#FCD34D}
/* local usage ledger card */
.u-ch{margin-top:8px;padding-top:8px;border-top:1px solid var(--border)}
.u-ch:first-of-type{margin-top:0;padding-top:0;border-top:0}
.u-ch-name{font-size:11px;font-weight:600;color:var(--text);margin-bottom:3px}
.u-line{display:grid;grid-template-columns:auto minmax(0,1fr);gap:6px;align-items:baseline;padding:1px 0}
.u-k{font-size:10.5px;color:var(--muted);white-space:nowrap}
.u-v{font-family:var(--mono);font-size:10.5px;color:var(--text-dim);overflow-wrap:anywhere}
.dot{display:inline-block;width:6px;height:6px;border-radius:50%;background:#3A4658;flex:none}
.dot.ok{background:var(--ok)}
.dot.warn{background:var(--warn)}
.dot.bad{background:var(--err)}

/* channel rows */
.chan{display:grid;grid-template-columns:auto auto minmax(0,1fr);align-items:center;gap:8px;padding:7px 0}
.chan+.chan{border-top:1px solid var(--border)}
.chan-name{font-size:11px;color:var(--text-dim);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.chan-val{font-family:var(--mono);font-size:11px;color:var(--text);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}

/* pure-CSS tooltip: <button class="tip" data-tip-key="...">?</button> inside a
   position:relative card head / button row. The bubble is anchored to that
   container (not the icon) so it can never overflow a narrow side panel. */
.tip{position:static;flex:none;display:inline-flex;align-items:center;justify-content:center;width:15px;height:15px;padding:0;border:1px solid var(--border-hover);border-radius:50%;background:transparent;color:var(--text-dim);font:700 9.5px/1 var(--font);cursor:help}
.tip:hover,.tip:focus-visible{border-color:var(--accent);color:var(--text);background:var(--elevated)}
.tip::after{content:attr(data-tip);position:absolute;left:0;top:calc(100% + 7px);z-index:30;width:max-content;max-width:100%;padding:8px 10px;border-radius:7px;background:#05080C;border:1px solid var(--border-hover);box-shadow:0 8px 20px rgba(0,0,0,.5);color:var(--text);font:400 11px/1.55 var(--font);white-space:normal;text-align:left;opacity:0;visibility:hidden;pointer-events:none;transition:opacity .12s,visibility .12s}
.tip:hover::after,.tip:focus-visible::after{opacity:1;visibility:visible}

/* disclosure */
details{margin-top:10px;border:1px solid var(--border);border-radius:7px}
summary{display:flex;align-items:center;justify-content:space-between;gap:8px;height:32px;padding:0 10px;font-size:11.5px;color:var(--text-dim);white-space:nowrap;cursor:pointer;list-style:none;user-select:none}
summary::-webkit-details-marker{display:none}
summary::after{content:"";width:5px;height:5px;flex:none;border-right:1px solid var(--muted);border-bottom:1px solid var(--muted);transform:rotate(45deg);transition:transform .15s}
details[open] summary::after{transform:rotate(-135deg)}
.dbody{padding:0 10px 10px;border-top:1px solid var(--border)}
.steps{margin:10px 0 0;padding-left:16px;font-size:11px;line-height:1.6;color:var(--text-dim)}
.steps li{margin:3px 0}
code{padding:0 4px;background:var(--elevated);border:1px solid var(--border);border-radius:4px;font:11px var(--mono);color:var(--text)}
pre{margin:10px 0 0;padding:9px;max-height:220px;overflow:auto;background:var(--bg);border:1px solid var(--border);border-radius:7px;font:11px/1.55 var(--mono);color:var(--text-dim);white-space:pre-wrap;word-break:break-word}
.hidden{display:none !important}

/* toast */
#toast{position:fixed;left:12px;right:12px;bottom:12px;z-index:99;padding:9px 11px;border-radius:7px;background:var(--elevated);border:1px solid var(--border-hover);color:var(--text);font-size:12px;opacity:0;transform:translateY(6px);transition:opacity .16s,transform .16s;pointer-events:none}
#toast.show{opacity:1;transform:none}
#toast.bad{border-color:rgba(239,68,68,.5);color:#FCA5A5}
@media (prefers-reduced-motion:reduce){*{transition:none !important;animation:none !important}}
@media (max-width:359px){main,header.top{padding-left:10px;padding-right:10px}.card{padding:10px}}
</style>
</head>
<body>
<header class="top">
  <span class="brand">Duplex</span>
  <span class="addr">127.0.0.1:<b id="portNum">—</b></span>
  <span id="health">连接中…</span>
  <div class="lang" role="group" aria-label="Language">
    <button type="button" id="langZh" class="active">中文</button>
    <button type="button" id="langEn">EN</button>
  </div>
</header>

<nav class="tabs" id="tabbar" role="tablist" aria-label="Panel sections">
  <button type="button" class="tab active" role="tab" id="tabOutbound" data-tab="outbound" aria-controls="panelOutbound" aria-selected="true" tabindex="0">
    <i class="dot" id="tabDotOut" aria-hidden="true"></i><span data-i18n="tabOutbound">出站</span>
  </button>
  <button type="button" class="tab" role="tab" id="tabInbound" data-tab="inbound" aria-controls="panelInbound" aria-selected="false" tabindex="-1">
    <i class="dot" id="tabDotIn" aria-hidden="true"></i><span data-i18n="tabInbound">入站</span>
  </button>
  <button type="button" class="tab" role="tab" id="tabOps" data-tab="ops" aria-controls="panelOps" aria-selected="false" tabindex="-1">
    <i class="dot" id="tabDotOps" aria-hidden="true"></i><span data-i18n="tabOps">运维</span>
  </button>
</nav>

<main>
  <section class="panel" id="panelOutbound" role="tabpanel" aria-labelledby="tabOutbound" data-tab="outbound" tabindex="0">
    <article class="card">
      <div class="card-h"><h2 data-i18n="ch1Title">Channel 1 · 网页 Gemini 问答/生图</h2><span class="meta">#agy-out=</span></div>
      <div class="field first">
        <label for="sendMode" data-i18n="sendModeLabel">发送模式</label>
        <div class="row nowrap">
          <select id="sendMode" class="grow">
            <option value="review" data-i18n="modeReview">复核后发送</option>
            <option value="auto" data-i18n="modeAuto">自动发送</option>
          </select>
          <button type="button" class="btn primary" id="saveConfig" data-i18n="save">保存</button>
        </div>
      </div>
      <div class="note" id="ch1Note">—</div>
    </article>

    <article class="card">
      <div class="card-h"><h2 data-i18n="ch2Title">Channel 2 · Flow 生图/视频/音乐</h2><span class="meta">CDP 9333</span></div>
      <div class="note" style="margin-top:0" id="ch2Note">—</div>
      <div class="row" style="margin-top:10px">
        <button type="button" class="btn" id="flowLogin" data-i18n="flowLogin">启动登录</button>
        <button type="button" class="tip" tabindex="0" data-tip-key="loginTip" data-tip="首次使用、登录过期或触发验证码时点击：打开 9333 隔离浏览器手动登录 Google 账号。" aria-label="首次使用、登录过期或触发验证码时点击：打开 9333 隔离浏览器手动登录 Google 账号。">?</button>
        <button type="button" class="btn ghost" id="flowReset" data-i18n="flowReset">重置熔断</button>
        <button type="button" class="tip" tabindex="0" data-tip-key="breakerTip" data-tip="连续 4 次下载失败会触发自动熔断保护；排查网络或重新登录后点此恢复。" aria-label="连续 4 次下载失败会触发自动熔断保护；排查网络或重新登录后点此恢复。">?</button>
      </div>
    </article>

    <article class="card">
      <div class="card-h"><h2 data-i18n="mediaTitle">媒体下载保存目录</h2></div>
      <div class="field first">
        <label for="flowOutputDir" data-i18n="flowOutputDirLabel">Flow 图片/视频保存路径</label>
        <input id="flowOutputDir" type="text" placeholder="留空则存入 &lt;当前项目&gt;/agy-duplex-media/flow" autocomplete="off" spellcheck="false">
      </div>
      <div class="field">
        <label for="flowMusicOutputDir" data-i18n="flowMusicOutputDirLabel">Flow Music 音乐保存路径</label>
        <input id="flowMusicOutputDir" type="text" placeholder="留空则存入 &lt;当前项目&gt;/agy-duplex-media/music" autocomplete="off" spellcheck="false">
      </div>
      <div class="field">
        <label for="mediaSubdir" data-i18n="mediaSubdirLabel">默认项目子目录名</label>
        <input id="mediaSubdir" type="text" placeholder="agy-duplex-media" autocomplete="off" spellcheck="false">
      </div>
      <div class="row" style="margin-top:10px">
        <button type="button" class="btn primary" id="saveMediaDirs" data-i18n="saveMediaDirs">保存</button>
        <button type="button" class="btn ghost" id="resetMediaDirs" data-i18n="resetMediaDirs">清空</button>
      </div>
    </article>
  </section>

  <section class="panel hidden" id="panelInbound" role="tabpanel" aria-labelledby="tabInbound" data-tab="inbound" tabindex="0">
    <article class="card">
      <div class="card-h"><h2 data-i18n="localTitle">Channel 3 · 网页控本地 MCP</h2><span class="meta" data-i18n="localMeta">本地 MCP</span></div>
      <div class="row">
        <button type="button" class="tg" id="inboundToggle" role="switch" aria-checked="false">
          <i class="dot" aria-hidden="true"></i><span id="inboundToggleText">本地 MCP · 关闭</span>
        </button>
        <button type="button" class="tg" id="inboundBundleToggle" role="switch" aria-checked="false">
          <i class="dot" aria-hidden="true"></i><span id="inboundBundleToggleText">一键开启 MCP + 隧道</span>
        </button>
      </div>
      <div class="bar" id="inboundListen">未监听</div>
      <label class="chk"><input type="checkbox" id="inboundAutoStart"><span data-i18n="inboundAutoStartLabel">Sidecar 启动时自动开启本地 MCP</span></label>
      <label class="chk"><input type="checkbox" id="tunnelAutoStart"><span data-i18n="tunnelAutoStartLabel">Sidecar 启动时自动开启公网隧道（需同时开启本地 MCP）</span></label>
    </article>

    <article class="card">
      <div class="card-h"><h2 data-i18n="tunnelTitle">公网隧穿</h2><span class="meta" data-i18n="tunnelMeta">默认关闭</span></div>
      <div class="seg" role="tablist" aria-label="Tunnel mode">
        <button type="button" id="modeQuickBtn" class="active" role="tab" aria-selected="true" data-i18n="modeQuickTab">Quick 临时</button>
        <button type="button" id="modeNamedBtn" role="tab" aria-selected="false" data-i18n="modeNamedTab">CF 命名隧道</button>
        <button type="button" id="modeSshBtn" role="tab" aria-selected="false" data-i18n="modeSshTab">SSH 反代</button>
      </div>
      <div class="hint" id="tunnelModeLock"></div>
      <div class="hint warn" id="quickTunnelWarn" data-i18n="quickTunnelWarn">提示：Quick Tunnel 每次重启都会更换临时域名，会导致网页端 Gemini Connectors 的 Always allow 授权失效；长期稳定使用建议切换至 Named Tunnel（或 SSH 固定域名）。</div>

      <div class="field" id="tunnelProtocolBox">
        <label for="tunnelProtocol" data-i18n="protoLabel">传输协议</label>
        <select id="tunnelProtocol" aria-label="Tunnel transport protocol">
          <option value="http2" data-i18n="protoHttp2">http2 · TCP</option>
          <option value="quic" data-i18n="protoQuic">quic · UDP</option>
          <option value="auto" data-i18n="protoAuto">auto</option>
        </select>
      </div>

      <div id="namedTunnelBox" class="hidden">
        <div class="field">
          <label for="namedTunnelHostname" data-i18n="namedHostLabel">子域名</label>
          <input id="namedTunnelHostname" type="text" placeholder="mcp.example.com" autocomplete="off" spellcheck="false">
        </div>
        <div class="field">
          <label for="namedTunnelToken" data-i18n="namedTokenLabel">Tunnel Token</label>
          <div class="row nowrap">
            <input id="namedTunnelToken" type="password" placeholder="eyJ..." autocomplete="off" spellcheck="false">
            <button type="button" class="btn primary" id="saveNamedTunnel" data-i18n="saveNamedBtn">保存配置</button>
          </div>
          <div class="hint" id="namedAuthStatus"></div>
        </div>
        <details>
          <summary data-i18n="namedGuideTitle">配置自有域名</summary>
          <div class="dbody">
            <ol class="steps" data-i18n-html="namedGuideSteps">
              <li>Cloudflare Zero Trust → Networks → Tunnels 建隧道，复制 Token。</li>
              <li>加 Public Hostname，Service 指向 <code>http://127.0.0.1:8792</code>。</li>
              <li>回本页填子域名与 Token 保存。</li>
            </ol>
          </div>
        </details>
      </div>

      <div id="sshTunnelBox" class="hidden" style="margin-top:10px">
        <div class="field first">
          <label for="customOriginUrl" data-i18n="sshOriginLabel">HTTPS 域名</label>
          <input id="customOriginUrl" type="text" placeholder="https://mcp.example.com" autocomplete="off" spellcheck="false">
        </div>
        <div class="field">
          <label for="sshHost" data-i18n="sshHostLabel">SSH 主机别名</label>
          <input id="sshHost" type="text" list="sshHostList" placeholder="my-vps" autocomplete="off" spellcheck="false">
          <datalist id="sshHostList"></datalist>
          <div class="row nowrap" style="margin-top:6px">
            <button type="button" class="btn ghost" id="readSshHosts" data-i18n="readSshConfigBtn">读取</button>
            <button type="button" class="btn ghost" id="openSshConfig" data-i18n="openSshConfigBtn">编辑</button>
          </div>
        </div>
        <div class="field">
          <label for="sshRemotePort" data-i18n="sshPortLabel">远端端口</label>
          <input id="sshRemotePort" type="number" min="1024" max="65535" step="1" value="18080" placeholder="18080" inputmode="numeric">
        </div>
        <div class="row" style="margin-top:10px">
          <button type="button" class="btn primary" id="saveSshTunnel" data-i18n="saveSshBtn">保存配置</button>
          <button type="button" class="btn" id="setupRemoteNginx" data-i18n="setupNginxBtn">配置 Nginx</button>
          <button type="button" class="btn ghost" id="openSshTerminal" data-i18n="openSshTerminalBtn">终端</button>
        </div>
        <div class="hint" id="sshSetupMsg"></div>
        <details id="sshNginxDetails" class="hidden">
          <summary data-i18n="sshNginxSummary">Nginx 配置</summary>
          <div class="dbody"><pre id="sshNginxOut"></pre></div>
        </details>
      </div>

      <div class="row" style="margin-top:10px">
        <button type="button" class="tg" id="tunnelToggle" role="switch" aria-checked="false" disabled>
          <i class="dot" aria-hidden="true"></i><span id="tunnelToggleText">开启 Quick 隧道</span>
        </button>
        <button type="button" class="btn" id="copyPairingUrl" data-i18n="copyPairingUrl">复制链接</button>
      </div>
      <div class="bar" id="tunnelStatus">隧道未开启</div>
      <div class="hint" data-i18n="inboundSecNote">配对链接仅复制时生成。</div>
    </article>

    <article class="card">
      <div class="card-h">
        <div class="card-title"><h2 data-i18n="allowedTitle">允许访问的项目白名单</h2><button type="button" class="tip" tabindex="0" data-tip-key="allowTip" data-tip="网页 Gemini 只能读写此处列出的项目根目录，须在本机手动添加，默认拒绝所有未授权路径。" aria-label="网页 Gemini 只能读写此处列出的项目根目录，须在本机手动添加，默认拒绝所有未授权路径。">?</button></div>
      </div>
      <div class="alist" id="allowedProjectsList" role="list" aria-label="Allowed project roots"></div>
      <div class="row nowrap" style="margin-top:8px">
        <input id="allowedProjectInput" type="text" class="grow" placeholder="输入项目根目录，如 E:&#92;my-project" aria-label="Add an allowed project root" autocomplete="off" spellcheck="false">
        <button type="button" class="btn primary" id="addAllowedProject" data-i18n="addAllowedBtn">添加</button>
      </div>
      <div class="hint" id="allowedProjectsMsg"></div>
    </article>

    <article class="card">
      <div class="card-h">
        <div class="card-title"><h2 data-i18n="lockTitle">工作区写锁</h2><button type="button" class="tip" tabindex="0" data-tip-key="lockTip" data-tip="AGY 正在修改某项目时可临时加锁，阻止网页端 Inbound 并发写入；改完后点释放。" aria-label="AGY 正在修改某项目时可临时加锁，阻止网页端 Inbound 并发写入；改完后点释放。">?</button></div>
        <span class="meta">WorkspaceLockBroker</span>
      </div>
      <div class="field first">
        <label for="lockProject" data-i18n="lockLabel">项目路径</label>
        <input id="lockProject" placeholder="E:&#92;path&#92;to&#92;workspace" aria-label="Project path to lock" autocomplete="off" spellcheck="false">
      </div>
      <div class="row" style="margin-top:10px">
        <button type="button" class="btn" id="lockAcquire" data-i18n="lockAcquire">申请</button>
        <button type="button" class="btn ghost" id="lockRelease" data-i18n="lockRelease">释放</button>
      </div>
      <div class="hint" id="lock-msg"></div>
    </article>
  </section>

  <section class="panel hidden" id="panelOps" role="tabpanel" aria-labelledby="tabOps" data-tab="ops" tabindex="0">
    <article class="card">
      <div class="card-h"><h2 data-i18n="statusTitle">通道状态</h2></div>
      <div class="chan" aria-label="Channel 1 · Outbound Gemini">
        <i class="dot" id="outDot"></i>
        <span class="chan-name" data-i18n="ch1Short">Channel 1 问答/生图</span>
        <span class="chan-val" id="out-status">—</span>
      </div>
      <div class="chan" aria-label="Channel 2 · CDP Flow media">
        <i class="dot" id="flowDot"></i>
        <span class="chan-name" data-i18n="ch2Short">Channel 2 媒体生成</span>
        <span class="chan-val" id="flow-status">—</span>
      </div>
      <div class="chan" aria-label="Channel 3 · Inbound remote MCP">
        <i class="dot" id="inDot"></i>
        <span class="chan-name" data-i18n="ch3Short">Channel 3 远端入站</span>
        <span class="chan-val" id="inbound-status">—</span>
      </div>
    </article>

    <article class="card" id="usageCard">
      <div class="card-h">
        <h2 data-i18n="usageTitle">三通道本地统计</h2>
        <span class="meta" data-i18n="usageEstimateBadge">≈ 估算值</span>
      </div>
      <div class="u-ch">
        <div class="u-ch-name" data-i18n="usageCh1Name">Channel 1 · 网页 Gemini</div>
        <div class="u-line"><span class="u-k" data-i18n="usageTodayLabel">今日</span><span class="u-v" id="usageCh1Today">—</span></div>
        <div class="u-line"><span class="u-k" data-i18n="usage7Label">近 7 天</span><span class="u-v" id="usageCh1Last7">—</span></div>
        <div class="u-line"><span class="u-k" data-i18n="usageAllLabel">累计</span><span class="u-v" id="usageCh1All">—</span></div>
      </div>
      <div class="u-ch">
        <div class="u-ch-name" data-i18n="usageCh2Name">Channel 2 · Flow 媒体</div>
        <div class="u-line"><span class="u-k" data-i18n="usageTodayLabel">今日</span><span class="u-v" id="usageCh2Today">—</span></div>
        <div class="u-line"><span class="u-k" data-i18n="usage7Label">近 7 天</span><span class="u-v" id="usageCh2Last7">—</span></div>
        <div class="u-line"><span class="u-k" data-i18n="usageAllLabel">累计</span><span class="u-v" id="usageCh2All">—</span></div>
      </div>
      <div class="u-ch">
        <div class="u-ch-name" data-i18n="usageCh3Name">Channel 3 · 反向控本机</div>
        <div class="u-line"><span class="u-k" data-i18n="usageTodayLabel">今日</span><span class="u-v" id="usageCh3Today">—</span></div>
        <div class="u-line"><span class="u-k" data-i18n="usage7Label">近 7 天</span><span class="u-v" id="usageCh3Last7">—</span></div>
        <div class="u-line"><span class="u-k" data-i18n="usageAllLabel">累计</span><span class="u-v" id="usageCh3All">—</span></div>
      </div>
      <div class="hint" id="usageNote" data-i18n="usageNote">本地估算（≈ 估算值），不注入任何模型回复（0 Token 税）；Channel 3 为反向通道，节省项 N/A。</div>
      <div class="row" style="margin-top:8px">
        <button type="button" class="btn ghost" id="usageReset" data-i18n="usageReset">清空统计</button>
      </div>
    </article>

    <article class="card">
      <div class="card-h">
        <h2 data-i18n="diagTitle">诊断</h2>
        <a id="issueLink" class="meta" href="https://github.com/freshNoobj/agy-gemini-duplex" target="_blank" rel="noopener noreferrer" data-i18n="issueLink">Issue</a>
      </div>
      <div class="row">
        <button type="button" class="btn primary" id="diagBtn" data-i18n="diagBtn">生成诊断</button>
        <button type="button" class="btn ghost" id="updateBtn" data-i18n="updateBtn">检查更新</button>
      </div>
      <div class="hint" id="updateOut"></div>
      <pre id="diagOut" class="hidden"></pre>
    </article>
  </section>
</main>
<div id="toast" role="status" aria-live="polite"></div>
<script>
(function () {
  'use strict';
  // Local control-plane credential. renderPanelHtml() below swaps this
  // placeholder for the current run's 32-byte hex token before the page is
  // served; the raw PANEL_HTML export keeps the placeholder so the inline
  // script still parses in unit tests. Every POST /api/* echoes it in the
  // x-sidecar-token header, which the loopback server verifies with a
  // constant-time comparison.
  var SIDECAR_TOKEN = '__DUPLEX_SIDECAR_TOKEN__';
  var SIDECAR_TOKEN_RE = /^[A-Za-z0-9-]{16,256}$/;
  function sidecarToken() {
    var injected = '';
    try { injected = String(window.__DUPLEX_SIDECAR_TOKEN__ || ''); } catch (_) { injected = ''; }
    if (!SIDECAR_TOKEN_RE.test(injected)) injected = SIDECAR_TOKEN_RE.test(SIDECAR_TOKEN) ? SIDECAR_TOKEN : '';
    if (injected) return injected;
    // Backwards compatibility for hand-opened links carrying ?token=<hex>.
    try { return new URLSearchParams(location.search).get('token') || ''; } catch (_) { return ''; }
  }
  try {
    var initialToken = sidecarToken();
    if (initialToken) window.__DUPLEX_SIDECAR_TOKEN__ = initialToken;
  } catch (_) { /* ignore */ }
  function withSidecarToken(headers) {
    var merged = Object.assign({}, headers || {});
    var token = sidecarToken();
    if (token) merged['x-sidecar-token'] = token;
    return merged;
  }
  var I18N = {
    zh: {
      pageTitle: 'Duplex · 控制台',
      connecting: '连接中…',
      healthFmt: function (u) { return '运行 ' + u + 's'; },
      tabOutbound: '出站',
      tabInbound: '入站',
      tabOps: '运维',
      sendModeLabel: '发送模式',
      modeReview: '复核后发送',
      modeAuto: '自动发送',
      save: '保存',
      ch1Title: 'Channel 1 · 网页 Gemini 问答/生图',
      ch2Title: 'Channel 2 · Flow 生图/视频/音乐',
      ch1Short: 'Channel 1 问答/生图',
      ch2Short: 'Channel 2 媒体生成',
      ch3Short: 'Channel 3 远端入站',
      loginTip: '首次使用、登录过期或触发验证码时点击：打开 9333 隔离浏览器手动登录 Google 账号。',
      breakerTip: '连续 4 次下载失败会触发自动熔断保护；排查网络或重新登录后点此恢复。',
      lockTip: 'AGY 正在修改某项目时可临时加锁，阻止网页端 Inbound 并发写入；改完后点释放。',
      allowTip: '网页 Gemini 只能读写此处列出的项目根目录，须在本机手动添加，默认拒绝所有未授权路径。',
      flowLogin: '启动登录',
      flowReset: '重置熔断',
      mediaTitle: '媒体下载保存目录',
      flowOutputDirLabel: 'Flow 图片/视频保存路径',
      flowMusicOutputDirLabel: 'Flow Music 音乐保存路径',
      mediaSubdirLabel: '默认项目子目录名',
      flowOutputDirPh: '留空则存入 <当前项目>/agy-duplex-media/flow',
      flowMusicOutputDirPh: '留空则存入 <当前项目>/agy-duplex-media/music',
      mediaSubdirPh: 'agy-duplex-media',
      saveMediaDirs: '保存',
      resetMediaDirs: '清空',
      tMediaSaved: '媒体保存目录已保存',
      tMediaReset: '已清空，自动跟随项目目录',
      localTitle: 'Channel 3 · 网页控本地 MCP',
      localMeta: '本地 MCP',
      allowedTitle: '允许访问的项目白名单',
      addAllowedBtn: '添加',
      allowedAddPh: '输入项目根目录，如 E:\\\\my-project',
      allowedEmpty: '暂未添加项目目录（默认拒绝全部远端文件读写）',
      allowedCountFmt: function (n) { return '已允许 ' + n + ' 个项目根目录'; },
      allowedNone: '未配置：所有远端文件操作都会被拒绝',
      allowedRemoveFmt: function (p) { return '移除 ' + p; },
      allowedNeedPath: '先输入项目根目录',
      allowedExists: '该目录已在白名单中',
      allowedAddedFmt: function (n) { return '已添加 ' + n + ' 个目录'; },
      allowedRemovedFmt: function (p) { return '已移除 ' + p; },
      tAllowedSaved: '项目白名单已保存',
      inboundToggleOn: '本地 MCP · 开启',
      inboundToggleOff: '本地 MCP · 关闭',
      inboundBundleOn: '一键关闭 MCP + 隧道',
      inboundBundleOff: '一键开启 MCP + 隧道',
      inboundAutoStartLabel: 'Sidecar 启动时自动开启本地 MCP',
      tunnelAutoStartLabel: 'Sidecar 启动时自动开启公网隧道（需同时开启本地 MCP）',
      tAutoStartSaved: '自启设置已保存',
      tBundleOn: '已一键开启本地 MCP 与隧道',
      tBundleOff: '已一键关闭本地 MCP 与隧道',
      tBundlePartial: '本地 MCP 已开启，但隧道启动失败：',
      tBundleFail: '一键操作失败：',
      inboundListenOn: function (h, p) { return '监听 ' + (h || '127.0.0.1') + ':' + p; },
      inboundListenOff: '未监听',
      tunnelTitle: '公网隧穿',
      tunnelMeta: '默认关闭',
      modeQuickTab: 'Quick 临时',
      modeNamedTab: 'CF 命名隧道',
      modeSshTab: 'SSH 反代',
      modeShortQuick: 'Quick',
      modeShortNamed: 'CF 命名',
      modeShortSsh: 'SSH',
      tunnelToggleFmt: function (mode, running) {
        var short = mode === 'named' ? 'CF 命名' : mode === 'ssh' ? 'SSH' : 'Quick';
        return (running ? '关闭 ' : '开启 ') + short + '隧道';
      },
      tunnelModeLockFmt: function (label) { return '当前 ' + label + ' 运行中，请先关闭后再切换'; },
      protoLabel: '传输协议',
      protoHttp2: 'http2 · TCP',
      protoQuic: 'quic · UDP',
      protoAuto: 'auto',
      namedHostLabel: '子域名',
      namedTokenLabel: 'Tunnel Token',
      namedTokenPhEmpty: 'eyJ...',
      namedTokenPhSaved: '已保存，留空不改',
      saveNamedBtn: '保存配置',
      namedAuthSaved: '凭据已保存',
      namedAuthMissing: '未保存凭据',
      namedGuideTitle: '配置自有域名',
      namedGuideSteps: '<li>Cloudflare Zero Trust → Networks → Tunnels 建隧道，复制 Token。</li><li>加 Public Hostname，Service 指向 <code>http://127.0.0.1:8792</code>。</li><li>回本页填子域名与 Token 保存。</li>',
      sshOriginLabel: 'HTTPS 域名',
      sshOriginPh: 'https://mcp.example.com',
      sshHostLabel: 'SSH 主机别名',
      sshHostPh: 'my-vps',
      readSshConfigBtn: '读取',
      openSshConfigBtn: '编辑',
      openSshTerminalBtn: '终端',
      sshHostsEmpty: '没读到 Host 别名',
      sshHostsFail: '读取 SSH Config 失败：',
      sshHostsUnavailable: '当前版本不支持读取 SSH Config',
      sshConfigOpened: '已打开 SSH Config',
      sshConfigFail: '打开 SSH Config 失败：',
      sshTerminalOpened: function (h) { return '已打开终端：ssh ' + h; },
      sshTerminalFail: '打开终端失败：',
      sshTerminalNeedHost: '先填主机别名',
      sshPortLabel: '远端端口',
      sshPortPh: '18080',
      saveSshBtn: '保存配置',
      setupNginxBtn: '配置 Nginx',
      sshNginxSummary: 'Nginx 配置',
      sshSetupOk: '远端 Nginx 已就绪',
      sshSetupFail: '远端配置失败：',
      sshSetupHint: '若卡在 sudo 密码或指纹确认，先在终端手动 ssh 一次再重试。',
      sshNeedCfg: '先填域名与主机别名',
      sshSaved: 'SSH 反代配置已保存',
      copyPairingUrl: '复制链接',
      inboundSecNote: '配对链接仅复制时生成。',
      tunnelStatusOn: function (m, u) { return (m === 'named' ? 'CF ' : m === 'ssh' ? 'SSH ' : 'Quick ') + u; },
      tunnelStatusOff: '隧道未开启',
      tunnelStatusUnavailable: '未找到 cloudflared',
      tTunnelOn: '隧道已开启',
      tTunnelOff: '隧道已关闭',
      tTunnelStartFail: '开启隧道失败：',
      tTunnelStopFail: '关闭隧道失败：',
      tTunnelRateLimited: 'Cloudflare 限流（429），稍后重试。',
      tTunnelNotFound: '未找到 cloudflared。',
      tNamedNeedCfg: '先填子域名并保存 Token',
      tNamedSaved: '自有域名配置已保存',
      tPairingOk: '配对链接已复制',
      tPairingFail: '复制失败：',
      tPairingNeedTunnel: '先开启隧道',
      tPairingManual: '已选中下方链接，按 Ctrl+C 复制（20 秒后清除）',
      tLangSyncFail: '语言同步失败：',
      lockTitle: '工作区写锁',
      lockLabel: '项目路径',
      lockPlaceholder: 'E:\\\\path\\\\to\\\\workspace',
      lockAcquire: '申请',
      lockRelease: '释放',
      noLocks: '无活跃锁',
      activeLocks: '活跃：',
      statusTitle: '通道状态',
      diagTitle: '诊断',
      diagBtn: '生成诊断',
      issueLink: 'Issue',
      updateBtn: '检查更新',
      outFmt: function (s) { return (s.outbound.running ? '运行' : '待机') + ' · 队列 ' + s.outbound.queue.activeCount + '/' + s.outbound.queue.queuedCount + (s.outbound.circuitBreaker.open ? ' · 熔断' : ''); },
      flowFmt: function (s) { return (s.flow.connected ? '已连接' : '未连接') + ' · ' + s.flow.consecutiveDownloadFailures + '/' + s.flow.maxDownloadFailures + ' 失败' + (s.flow.downloadCircuitOpen ? ' · 熔断' : ''); },
      inFmt: function (s) { return (s.inbound.running ? String(s.inbound.port) : '关闭') + ' · 待审 ' + s.pendingApprovals; },
      tRefreshFail: '状态刷新失败：',
      tSavedMode: '发送模式已保存：',
      tCfgErr: '配置保存失败：',
      tFlowLaunch: '已请求启动登录窗 (9333)',
      tFlowLaunchFail: '启动登录窗失败：',
      tBreakerReset: '已重置下载熔断器',
      tBreakerFail: '重置熔断器失败：',
      tInStart: 'Inbound 已开启，端口 ',
      tInStartFail: '开启 Inbound 失败：',
      tInStop: 'Inbound 已关闭',
      tInStopFail: '关闭 Inbound 失败：',
      tNeedPath: '先输入项目路径',
      tLockOk: '已获取写锁：',
      tLockFail: '获取写锁失败：',
      tNoLease: '没有可释放的写锁',
      tReleaseOk: '写锁已释放',
      tReleaseFail: '释放写锁失败：',
      tDiagOk: '已生成脱敏诊断',
      tDiagFail: '生成诊断失败：',
      updateAvail: function (l, c) { return '有新版本：' + l + '（当前 ' + c + '）'; },
      updateNone: function (c, l) { return '已是最新或离线（本地 ' + c + ' / 最新 ' + (l || '未知') + '）'; },
      updateFail: '更新检查不可用：',
      usageTitle: '三通道本地统计',
      usageEstimateBadge: '≈ 估算值',
      usageCh1Name: 'Channel 1 · 网页 Gemini',
      usageCh2Name: 'Channel 2 · Flow 媒体',
      usageCh3Name: 'Channel 3 · 反向控本机',
      usageTodayLabel: '今日',
      usage7Label: '近 7 天',
      usageAllLabel: '累计',
      usageNote: '本地估算（≈ 估算值），不注入任何模型回复（0 Token 税）；Channel 3 为反向通道，节省项 N/A。',
      usageReset: '清空统计',
      tUsageReset: '本地统计已清空',
      tUsageResetFail: '清空统计失败：',
      quickTunnelWarn: '提示：Quick Tunnel 每次重启都会更换临时域名，会导致网页端 Gemini Connectors 的 Always allow 授权失效；长期稳定使用建议切换至 Named Tunnel（或 SSH 固定域名）。',
      usageCh1Fmt: function (c) {
        var n = c || {};
        return '≈ ' + Math.round(Number(n.calls) || 0) + ' 次 · 入 ≈' + Math.round(Number(n.estInputTokens) || 0) + ' / 出 ≈' + Math.round(Number(n.estOutputTokens) || 0) + ' · 省 ≈' + Math.round(Number(n.estSavedTokens) || 0) + ' tokens';
      },
      usageCh2Fmt: function (c) {
        var n = c || {};
        return '≈ ' + Math.round(Number(n.artifacts) || 0) + ' 件 · Credits ' + (Number(n.creditsSpent) || 0) + ' · 免 base64 ' + Math.round(Number(n.base64AvoidedCount) || 0) + ' 次';
      },
      usageCh3Fmt: function (c) {
        var n = c || {};
        return '≈ ' + Math.round(Number(n.calls) || 0) + ' 次 · ' + Math.round(Number(n.bytesTransferred) || 0) + ' B · ≈' + Math.round(Number(n.estTrafficTokens) || 0) + ' tokens · 节省 ' + (n.savingsNote || 'N/A (reverse channel)');
      }
    },
    en: {
      pageTitle: 'Duplex · Control Panel',
      connecting: 'connecting…',
      healthFmt: function (u) { return 'up ' + u + 's'; },
      tabOutbound: 'Outbound',
      tabInbound: 'Inbound',
      tabOps: 'Ops',
      sendModeLabel: 'Outbound sendMode',
      modeReview: 'review (confirm first)',
      modeAuto: 'auto (after DLP guard)',
      save: 'Save',
      ch1Title: 'Channel 1 · Web Gemini Ask & Image',
      ch2Title: 'Channel 2 · Flow Image / Video / Music',
      ch1Short: 'Channel 1 Ask/Image',
      ch2Short: 'Channel 2 Media',
      ch3Short: 'Channel 3 Inbound',
      loginTip: 'Click on first setup, after the session expires, or when Google shows a captcha: opens the isolated 9333 browser so you can sign in manually.',
      breakerTip: '4 consecutive download failures trip the breaker; fix the network or sign in again, then click here to resume.',
      lockTip: 'Lock a project while AGY is editing it to block concurrent Inbound writes from the web; release it when done.',
      allowTip: 'Web Gemini may only read and write inside these project roots. They must be added here on the local machine; every unauthorised path is denied by default.',
      flowLogin: 'Flow Launch Login Chrome (9333)',
      flowReset: 'Reset 4-failure breaker',
      mediaTitle: 'Media download folders',
      flowOutputDirLabel: 'Flow image / video folder',
      flowMusicOutputDirLabel: 'Flow Music audio folder',
      mediaSubdirLabel: 'Default project subdir',
      flowOutputDirPh: 'Empty → <project>/agy-duplex-media/flow',
      flowMusicOutputDirPh: 'Empty → <project>/agy-duplex-media/music',
      mediaSubdirPh: 'agy-duplex-media',
      saveMediaDirs: 'Save',
      resetMediaDirs: 'Clear',
      tMediaSaved: 'Media folders saved',
      tMediaReset: 'Cleared — auto-follows the project',
      localTitle: 'Channel 3 · Inbound Remote MCP',
      localMeta: 'Local MCP',
      allowedTitle: 'Allowed project roots',
      addAllowedBtn: 'Add',
      allowedAddPh: 'Project root, e.g. E:\\\\my-project',
      allowedEmpty: 'No project folder yet (all remote file access denied)',
      allowedCountFmt: function (n) { return n + ' project root(s) allowed'; },
      allowedNone: 'None configured — all remote file operations are denied',
      allowedRemoveFmt: function (p) { return 'Remove ' + p; },
      allowedNeedPath: 'Enter a project root first',
      allowedExists: 'That folder is already allowed',
      allowedAddedFmt: function (n) { return 'Added ' + n + ' folder(s)'; },
      allowedRemovedFmt: function (p) { return 'Removed ' + p; },
      tAllowedSaved: 'Project allowlist saved',
      inboundToggleOn: 'Local MCP · ON',
      inboundToggleOff: 'Local MCP · OFF',
      inboundBundleOn: 'Stop MCP + Tunnel',
      inboundBundleOff: 'Start MCP + Tunnel',
      inboundAutoStartLabel: 'Auto-start Local MCP when Sidecar launches',
      tunnelAutoStartLabel: 'Auto-start Public Tunnel on launch (requires Local MCP)',
      tAutoStartSaved: 'Auto-start preferences saved',
      tBundleOn: 'Local MCP & tunnel started',
      tBundleOff: 'Local MCP & tunnel stopped',
      tBundlePartial: 'Local MCP started, but tunnel failed: ',
      tBundleFail: 'Combined toggle failed: ',
      inboundListenOn: function (h, p) { return 'listening ' + (h || '127.0.0.1') + ':' + p; },
      inboundListenOff: 'not listening',
      tunnelTitle: 'Public tunnel',
      tunnelMeta: 'off by default',
      modeQuickTab: 'Quick',
      modeNamedTab: 'CF Named',
      modeSshTab: 'SSH',
      modeShortQuick: 'Quick',
      modeShortNamed: 'CF Named',
      modeShortSsh: 'SSH',
      tunnelToggleFmt: function (mode, running) {
        var short = mode === 'named' ? 'CF Named' : mode === 'ssh' ? 'SSH' : 'Quick';
        return (running ? 'Stop ' : 'Start ') + short + ' tunnel';
      },
      tunnelModeLockFmt: function (label) { return label + ' is running — stop it before switching'; },
      protoLabel: 'Transport protocol',
      protoHttp2: 'http2 · TCP',
      protoQuic: 'quic · UDP',
      protoAuto: 'auto',
      namedHostLabel: 'Fixed subdomain',
      namedTokenLabel: 'Tunnel Token',
      namedTokenPhEmpty: 'eyJ...',
      namedTokenPhSaved: 'Saved — blank keeps it',
      saveNamedBtn: 'Save config',
      namedAuthSaved: 'Credential saved',
      namedAuthMissing: 'No credential yet',
      namedGuideTitle: 'Custom domain setup',
      namedGuideSteps: '<li>Create a Cloudflared tunnel in Cloudflare Zero Trust → Networks → Tunnels and copy its Token.</li><li>Add a Public Hostname with Service pointing to <code>http://127.0.0.1:8792</code>.</li><li>Fill in hostname and Token here, then save.</li>',
      sshOriginLabel: 'Public HTTPS domain',
      sshOriginPh: 'https://mcp.example.com',
      sshHostLabel: 'SSH host alias',
      sshHostPh: 'my-vps',
      readSshConfigBtn: 'Read',
      openSshConfigBtn: 'Edit',
      openSshTerminalBtn: 'Terminal',
      sshHostsEmpty: 'No host alias found',
      sshHostsFail: 'Reading SSH config failed: ',
      sshHostsUnavailable: 'This build cannot read the SSH config',
      sshConfigOpened: 'SSH config opened',
      sshConfigFail: 'Opening SSH config failed: ',
      sshTerminalOpened: function (h) { return 'Terminal opened: ssh ' + h; },
      sshTerminalFail: 'Opening the terminal failed: ',
      sshTerminalNeedHost: 'Enter the host alias first',
      sshPortLabel: 'Remote port',
      sshPortPh: '18080',
      saveSshBtn: 'Save config',
      setupNginxBtn: 'Set up Nginx',
      sshNginxSummary: 'Nginx config',
      sshSetupOk: 'Remote Nginx is ready',
      sshSetupFail: 'Remote setup failed: ',
      sshSetupHint: 'If it stops on a sudo password or fingerprint prompt, run ssh once in a terminal and retry.',
      sshNeedCfg: 'Fill in the domain and host alias first',
      sshSaved: 'SSH reverse config saved',
      copyPairingUrl: 'Copy link',
      inboundSecNote: 'Pairing link is minted only on copy.',
      tunnelStatusOn: function (m, u) { return (m === 'named' ? 'CF ' : m === 'ssh' ? 'SSH ' : 'Quick ') + u; },
      tunnelStatusOff: 'tunnel stopped',
      tunnelStatusUnavailable: 'cloudflared not found',
      tTunnelOn: 'Tunnel started',
      tTunnelOff: 'Tunnel stopped',
      tTunnelStartFail: 'Tunnel start failed: ',
      tTunnelStopFail: 'Tunnel stop failed: ',
      tTunnelRateLimited: 'Cloudflare rate limited (429). Retry later.',
      tTunnelNotFound: 'cloudflared not found.',
      tNamedNeedCfg: 'Enter subdomain and save the Token first',
      tNamedSaved: 'Custom domain config saved',
      tPairingOk: 'Pairing link copied',
      tPairingFail: 'Copy failed: ',
      tPairingNeedTunnel: 'Start the tunnel first',
      tPairingManual: 'Link selected below — press Ctrl+C (clears in 20s)',
      tLangSyncFail: 'Language sync failed: ',
      lockTitle: 'Workspace lock',
      lockLabel: 'Project path',
      lockPlaceholder: 'E:\\\\path\\\\to\\\\workspace',
      lockAcquire: 'Acquire',
      lockRelease: 'Release',
      noLocks: 'No active locks',
      activeLocks: 'Active: ',
      statusTitle: 'Channels',
      diagTitle: 'Diagnostics',
      diagBtn: 'Build diagnostics',
      issueLink: 'Issue',
      updateBtn: 'Check update',
      outFmt: function (s) { return (s.outbound.running ? 'running' : 'idle') + ' · q ' + s.outbound.queue.activeCount + '/' + s.outbound.queue.queuedCount + (s.outbound.circuitBreaker.open ? ' · BREAKER' : ''); },
      flowFmt: function (s) { return (s.flow.connected ? 'linked' : 'off') + ' · ' + s.flow.consecutiveDownloadFailures + '/' + s.flow.maxDownloadFailures + ' fails' + (s.flow.downloadCircuitOpen ? ' · BREAKER' : ''); },
      inFmt: function (s) { return (s.inbound.running ? String(s.inbound.port) : 'off') + ' · pend ' + s.pendingApprovals; },
      tRefreshFail: 'Status refresh failed: ',
      tSavedMode: 'Saved sendMode=',
      tCfgErr: 'Config error: ',
      tFlowLaunch: 'Flow login window requested (9333)',
      tFlowLaunchFail: 'Flow launch failed: ',
      tBreakerReset: 'Download breaker reset',
      tBreakerFail: 'Breaker reset failed: ',
      tInStart: 'Inbound started on port ',
      tInStartFail: 'Inbound start failed: ',
      tInStop: 'Inbound stopped',
      tInStopFail: 'Inbound stop failed: ',
      tNeedPath: 'Enter a project path first',
      tLockOk: 'Lease acquired: ',
      tLockFail: 'Lock failed: ',
      tNoLease: 'No lease to release',
      tReleaseOk: 'Lease released',
      tReleaseFail: 'Release failed: ',
      tDiagOk: 'Diagnostics built (secrets redacted)',
      tDiagFail: 'Diagnostics failed: ',
      updateAvail: function (l, c) { return 'Update available: ' + l + ' (local ' + c + ')'; },
      updateNone: function (c, l) { return 'Up to date or offline (local ' + c + ' / latest ' + (l || 'unknown') + ')'; },
      updateFail: 'Update check unavailable: ',
      usageTitle: 'Local usage ledger',
      usageEstimateBadge: '≈ est.',
      usageCh1Name: 'Channel 1 · Web Gemini',
      usageCh2Name: 'Channel 2 · Flow media',
      usageCh3Name: 'Channel 3 · Reverse control',
      usageTodayLabel: 'Today',
      usage7Label: 'Last 7 days',
      usageAllLabel: 'All time',
      usageNote: 'Local estimates (≈ est.) only — never injected into any model reply (0 token tax); Channel 3 is a reverse channel, savings N/A.',
      usageReset: 'Clear stats',
      tUsageReset: 'Local usage ledger cleared',
      tUsageResetFail: 'Clear stats failed: ',
      quickTunnelWarn: 'Note: Quick Tunnel gets a new random domain on every restart, which invalidates the web Gemini Connectors Always allow grant; for long-term stable use, switch to a Named Tunnel (or a fixed SSH domain).',
      usageCh1Fmt: function (c) {
        var n = c || {};
        return '≈ ' + Math.round(Number(n.calls) || 0) + ' calls · in ≈' + Math.round(Number(n.estInputTokens) || 0) + ' / out ≈' + Math.round(Number(n.estOutputTokens) || 0) + ' · saved ≈' + Math.round(Number(n.estSavedTokens) || 0) + ' tokens';
      },
      usageCh2Fmt: function (c) {
        var n = c || {};
        return '≈ ' + Math.round(Number(n.artifacts) || 0) + ' artifacts · credits ' + (Number(n.creditsSpent) || 0) + ' · base64 avoided ' + Math.round(Number(n.base64AvoidedCount) || 0);
      },
      usageCh3Fmt: function (c) {
        var n = c || {};
        return '≈ ' + Math.round(Number(n.calls) || 0) + ' calls · ' + Math.round(Number(n.bytesTransferred) || 0) + ' B · ≈' + Math.round(Number(n.estTrafficTokens) || 0) + ' tokens · savings ' + (n.savingsNote || 'N/A (reverse channel)');
      }
    }
  };

  var TABS = [
    { name: 'outbound', btn: 'tabOutbound', panel: 'panelOutbound' },
    { name: 'inbound', btn: 'tabInbound', panel: 'panelInbound' },
    { name: 'ops', btn: 'tabOps', panel: 'panelOps' }
  ];
  var TAB_STORE = 'agy-duplex-tab';

  function detectLang() {
    try {
      var saved = localStorage.getItem('agy-duplex-lang');
      if (saved === 'zh' || saved === 'en') return saved;
    } catch (_) {}
    var nav = String(navigator.language || '').toLowerCase();
    return nav.indexOf('en') === 0 ? 'en' : 'zh';
  }

  var lang = detectLang();
  var langUserChosen = false;
  var currentTab = 'outbound';
  var selectedTunnelMode = 'quick';
  var modeUserChosen = false;
  var protoUserChosen = false;
  var lastStatus = null;
  var lastUsage = null;
  var lastLeaseId = '';

  // Editable config inputs. The 12s /api/status poll must never clobber what the
  // user is typing: a field is written only while it is clean (not edited since
  // the last successful save) and not focused.
  var CONFIG_FIELDS = [
    'sendMode',
    'flowOutputDir',
    'flowMusicOutputDir',
    'mediaSubdir',
    'namedTunnelHostname',
    'customOriginUrl',
    'sshHost',
    'sshRemotePort'
  ];
  var dirtyFields = Object.create(null);
  var sshHostsLoaded = false;
  var sshHostsLoading = false;
  // Server-side allowlist, mirrored locally so add/remove can compute the next
  // array without re-reading the (untrusted) DOM. The poll only re-renders when
  // the normalised content actually changed, so a pending click is never lost.
  var allowedProjects = [];
  var allowedSaving = false;
  // While true the allowlist hint keeps an error message instead of the polled count.
  var allowedMsgPinned = false;

  function markDirty(id) { dirtyFields[id] = true; }
  function markClean(ids) {
    for (var i = 0; i < ids.length; i++) delete dirtyFields[ids[i]];
  }
  function isDirty(id) { return dirtyFields[id] === true; }

  function bindDirtyTracking() {
    for (var i = 0; i < CONFIG_FIELDS.length; i++) {
      (function (id) {
        var node = el(id);
        if (!node) return;
        var handler = function () { markDirty(id); };
        node.addEventListener('input', handler);
        node.addEventListener('change', handler);
      })(CONFIG_FIELDS[i]);
    }
  }

  // Write a server value back into an input only when it is safe to do so.
  function fillField(id, value) {
    var node = el(id);
    if (!node) return;
    if (isDirty(id)) return;
    if (document.activeElement === node) return;
    if (node.value === value) return;
    node.value = value;
  }

  // Allowlist helpers. Paths are normalised once here so add/remove/dedupe all
  // agree on what "the same folder" means (quotes stripped, trailing slashes
  // dropped, case-insensitive comparison on Windows-style paths).
  function normalizeAllowedProject(value) {
    var text = String(value === null || value === undefined ? '' : value).trim();
    if (!text) return '';
    var first = text.charAt(0);
    var last = text.charAt(text.length - 1);
    if (text.length > 1 && (first === '"' || first === "'") && last === first) {
      text = text.slice(1, -1).trim();
    }
    if (!text) return '';
    // Windows drive paths: unify separators so "E:/a" and "E:\\a" are the same
    // folder. Drive root "E:/" collapses to "E:\\"; deeper paths lose the
    // trailing separator.
    var isDrive = /^[a-zA-Z]:[\\/]/.test(text);
    if (isDrive) text = text.slice(0, 2) + text.slice(2).replace(/\\//g, '\\\\');
    while (text.length > 3 && (text.charAt(text.length - 1) === '/' || text.charAt(text.length - 1) === '\\\\')) {
      text = text.slice(0, -1);
    }
    if (isDrive && text.length === 2) text = text + '\\\\';
    return text;
  }

  function allowedProjectKey(value) {
    return normalizeAllowedProject(value).toLowerCase();
  }

  function dedupeAllowedProjects(list) {
    var out = [];
    var seen = Object.create(null);
    var items = Array.isArray(list) ? list : [];
    for (var i = 0; i < items.length; i++) {
      var norm = normalizeAllowedProject(items[i]);
      if (!norm) continue;
      var key = norm.toLowerCase();
      if (seen[key]) continue;
      seen[key] = true;
      out.push(norm);
    }
    return out;
  }

  function allowedProjectsSignature(list) {
    var keys = [];
    for (var i = 0; i < list.length; i++) keys.push(allowedProjectKey(list[i]));
    keys.sort();
    return keys.join('|');
  }

  // Accept pasted multi-line input: every line is treated as one folder.
  function splitAllowedProjectInput(value) {
    var parts = String(value === null || value === undefined ? '' : value).split(/[\\r\\n]+/);
    var out = [];
    for (var i = 0; i < parts.length; i++) {
      var line = parts[i].trim();
      if (line) out.push(line);
    }
    return out;
  }

  function renderAllowedProjects() {
    var list = el('allowedProjectsList');
    if (!list) return;
    var dict = t();
    while (list.firstChild) list.removeChild(list.firstChild);
    if (!allowedProjects.length) {
      var empty = document.createElement('div');
      empty.className = 'alist-empty';
      empty.textContent = dict.allowedEmpty;
      list.appendChild(empty);
      return;
    }
    for (var i = 0; i < allowedProjects.length; i++) {
      (function (value) {
        var row = document.createElement('div');
        row.className = 'alist-row';
        row.setAttribute('role', 'listitem');
        var path = document.createElement('span');
        path.className = 'alist-path';
        path.textContent = value;
        var remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'alist-del';
        remove.setAttribute('data-remove-project', value);
        remove.setAttribute('aria-label', dict.allowedRemoveFmt(value));
        remove.textContent = '×';
        row.appendChild(path);
        row.appendChild(remove);
        list.appendChild(row);
      })(allowedProjects[i]);
    }
  }

  function renderAllowedMsg() {
    var msg = el('allowedProjectsMsg');
    if (!msg || allowedMsgPinned) return;
    msg.className = 'hint';
    msg.textContent = allowedProjects.length ? t().allowedCountFmt(allowedProjects.length) : t().allowedNone;
  }

  // Single write path for the allowlist: POST the whole next array, then adopt
  // whatever the server echoes back so the UI can never drift from config.json.
  async function submitAllowedProjects(nextList, okMessage) {
    var dict = t();
    allowedSaving = true;
    setAllowedControlsDisabled(true);
    try {
      var result = await postJson('/api/config', { allowedInboundProjects: nextList });
      allowedProjects = dedupeAllowedProjects(
        result && Array.isArray(result.allowedInboundProjects) ? result.allowedInboundProjects : nextList
      );
      allowedMsgPinned = false;
      renderAllowedProjects();
      renderAllowedMsg();
      if (lastStatus) {
        if (!lastStatus.inbound) lastStatus.inbound = {};
        lastStatus.inbound.allowedInboundProjects = allowedProjects.slice();
      }
      toast(okMessage || dict.tAllowedSaved);
      return true;
    } catch (error) {
      allowedMsgPinned = true;
      var failMsg = el('allowedProjectsMsg');
      if (failMsg) { failMsg.className = 'hint bad'; failMsg.textContent = dict.tCfgErr + error.message; }
      toast(dict.tCfgErr + error.message, true);
      return false;
    } finally {
      allowedSaving = false;
      setAllowedControlsDisabled(false);
    }
  }

  // Buttons only — the text input keeps focus and its text while a POST is in
  // flight, so a failed save never costs the user a pasted path.
  function setAllowedControlsDisabled(disabled) {
    var addBtn = el('addAllowedProject');
    if (addBtn) addBtn.disabled = disabled;
    var list = el('allowedProjectsList');
    if (!list) return;
    var buttons = list.querySelectorAll('[data-remove-project]');
    for (var i = 0; i < buttons.length; i++) buttons[i].disabled = disabled;
  }

  async function addAllowedProjectsFromInput() {
    var dict = t();
    var input = el('allowedProjectInput');
    if (!input || allowedSaving) return;
    var raw = splitAllowedProjectInput(input.value);
    if (!raw.length) { toast(dict.allowedNeedPath, true); input.focus(); return; }
    var next = dedupeAllowedProjects(allowedProjects.concat(raw));
    var added = next.length - allowedProjects.length;
    if (added <= 0) {
      input.value = '';
      toast(dict.allowedExists, true);
      return;
    }
    if (await submitAllowedProjects(next, dict.allowedAddedFmt(added))) input.value = '';
  }

  async function removeAllowedProject(value) {
    var dict = t();
    if (allowedSaving) return;
    var key = allowedProjectKey(value);
    var next = [];
    for (var i = 0; i < allowedProjects.length; i++) {
      if (allowedProjectKey(allowedProjects[i]) !== key) next.push(allowedProjects[i]);
    }
    if (next.length === allowedProjects.length) return;
    await submitAllowedProjects(next, dict.allowedRemovedFmt(normalizeAllowedProject(value)));
  }

  function t() { return I18N[lang] || I18N.zh; }
  function el(id) { return document.getElementById(id); }
  function setText(id, text) { var node = el(id); if (node) node.textContent = text; }
  function setDot(id, state) {
    var node = el(id);
    if (!node) return;
    node.className = 'dot' + (state === 'ok' ? ' ok' : state === 'warn' ? ' warn' : state === 'bad' ? ' bad' : '');
  }

  function tabIndex(name) {
    for (var i = 0; i < TABS.length; i++) if (TABS[i].name === name) return i;
    return 0;
  }

  function activateTab(name, focus) {
    var idx = tabIndex(name);
    currentTab = TABS[idx].name;
    for (var i = 0; i < TABS.length; i++) {
      var tab = TABS[i];
      var btn = el(tab.btn);
      var panel = el(tab.panel);
      var on = i === idx;
      if (btn) {
        btn.className = on ? 'tab active' : 'tab';
        btn.setAttribute('aria-selected', on ? 'true' : 'false');
        btn.tabIndex = on ? 0 : -1;
      }
      if (panel) panel.className = on ? 'panel' : 'panel hidden';
    }
    try { localStorage.setItem(TAB_STORE, currentTab); } catch (_) {}
    if (focus) {
      var active = el(TABS[idx].btn);
      if (active) active.focus();
    }
  }

  function savedTab() {
    try {
      var value = localStorage.getItem(TAB_STORE);
      if (value === 'outbound' || value === 'inbound' || value === 'ops') return value;
    } catch (_) {}
    return 'outbound';
  }

  function isTunnelMode(value) { return value === 'quick' || value === 'named' || value === 'ssh'; }

  // Mode of the tunnel that is actually up right now, or '' when none runs.
  // A running tunnel is the only authority on the selected mode.
  function runningTunnelMode() {
    var tunnel = (lastStatus && lastStatus.inboundTunnel) || {};
    if (!tunnel.running || !tunnel.originUrl) return '';
    return isTunnelMode(tunnel.mode) ? tunnel.mode : 'quick';
  }

  function tunnelModeLabelKey(mode) {
    return mode === 'named' ? 'modeShortNamed' : mode === 'ssh' ? 'modeShortSsh' : 'modeShortQuick';
  }

  function updateTunnelModeUI() {
    var dict = t();
    var locked = runningTunnelMode();
    // A live tunnel pins the selector: never let the poll (or a stray click)
    // drift away from the mode that is actually serving traffic.
    if (locked) selectedTunnelMode = locked;
    var isNamed = selectedTunnelMode === 'named';
    var isSsh = selectedTunnelMode === 'ssh';
    var isQuick = !isNamed && !isSsh;
    var qBtn = el('modeQuickBtn');
    var nBtn = el('modeNamedBtn');
    var sBtn = el('modeSshBtn');
    if (qBtn) {
      qBtn.className = isQuick ? 'active' : '';
      qBtn.setAttribute('aria-selected', isQuick ? 'true' : 'false');
      qBtn.disabled = Boolean(locked) && locked !== 'quick';
    }
    if (nBtn) {
      nBtn.className = isNamed ? 'active' : '';
      nBtn.setAttribute('aria-selected', isNamed ? 'true' : 'false');
      nBtn.disabled = Boolean(locked) && locked !== 'named';
    }
    if (sBtn) {
      sBtn.className = isSsh ? 'active' : '';
      sBtn.setAttribute('aria-selected', isSsh ? 'true' : 'false');
      sBtn.disabled = Boolean(locked) && locked !== 'ssh';
    }
    var lockEl = el('tunnelModeLock');
    if (lockEl) lockEl.textContent = locked ? dict.tunnelModeLockFmt(dict[tunnelModeLabelKey(locked)]) : '';
    var namedBox = el('namedTunnelBox');
    if (namedBox) namedBox.className = isNamed ? '' : 'hidden';
    var sshBox = el('sshTunnelBox');
    if (sshBox) sshBox.className = isSsh ? '' : 'hidden';
    var protoBox = el('tunnelProtocolBox');
    if (protoBox) protoBox.className = isSsh ? 'hidden' : 'field';
    var tunnel = (lastStatus && lastStatus.inboundTunnel) || {};
    var running = Boolean(tunnel.running && tunnel.originUrl);
    setText('tunnelToggleText', dict.tunnelToggleFmt(selectedTunnelMode, running));
    // Switching into SSH mode warms the host-alias suggestions once.
    if (isSsh && !sshHostsLoaded) loadSshHosts(true);
  }

  function applyLang(nextLang) {
    lang = nextLang === 'en' ? 'en' : 'zh';
    try { localStorage.setItem('agy-duplex-lang', lang); } catch (_) {}
    document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN';
    var dict = t();
    document.title = dict.pageTitle;
    if (el('langZh')) el('langZh').className = lang === 'zh' ? 'active' : '';
    if (el('langEn')) el('langEn').className = lang === 'en' ? 'active' : '';
    var textNodes = document.querySelectorAll('[data-i18n]');
    for (var i = 0; i < textNodes.length; i++) {
      var k = textNodes[i].getAttribute('data-i18n');
      if (k && typeof dict[k] === 'string') textNodes[i].textContent = dict[k];
    }
    var htmlNodes = document.querySelectorAll('[data-i18n-html]');
    for (var j = 0; j < htmlNodes.length; j++) {
      var hk = htmlNodes[j].getAttribute('data-i18n-html');
      if (hk && typeof dict[hk] === 'string') htmlNodes[j].innerHTML = dict[hk];
    }
    // Tooltips are pure CSS (::after reads data-tip) but the text lives in i18n,
    // so keep data-tip / aria-label in sync on every language switch. A native
    // title attribute must never be set here: it would paint a second,
    // browser-styled bubble right next to the CSS one.
    var tipNodes = document.querySelectorAll('[data-tip-key]');
    for (var m = 0; m < tipNodes.length; m++) {
      var tipKey = tipNodes[m].getAttribute('data-tip-key');
      var tipText = tipKey && typeof dict[tipKey] === 'string' ? dict[tipKey] : '';
      if (!tipText) continue;
      tipNodes[m].setAttribute('data-tip', tipText);
      tipNodes[m].setAttribute('aria-label', tipText);
      tipNodes[m].removeAttribute('title');
    }
    if (el('lockProject')) el('lockProject').placeholder = dict.lockPlaceholder;
    if (el('allowedProjectInput')) el('allowedProjectInput').placeholder = dict.allowedAddPh;
    if (el('flowOutputDir')) el('flowOutputDir').placeholder = dict.flowOutputDirPh;
    if (el('flowMusicOutputDir')) el('flowMusicOutputDir').placeholder = dict.flowMusicOutputDirPh;
    if (el('mediaSubdir')) el('mediaSubdir').placeholder = dict.mediaSubdirPh;
    if (el('customOriginUrl')) el('customOriginUrl').placeholder = dict.sshOriginPh;
    if (el('sshHost')) el('sshHost').placeholder = dict.sshHostPh;
    if (el('sshRemotePort')) el('sshRemotePort').placeholder = dict.sshPortPh;
    updateTunnelModeUI();
    if (lastStatus) {
      renderStatus(lastStatus);
    } else {
      setText('health', dict.connecting);
      setText('out-status', '—');
      setText('flow-status', '—');
      setText('inbound-status', '—');
      setText('ch1Note', '—');
      setText('ch2Note', '—');
      setText('inboundToggleText', dict.inboundToggleOff);
      setText('inboundBundleToggleText', dict.inboundBundleOff);
      setText('inboundListen', dict.inboundListenOff);
      setText('tunnelStatus', dict.tunnelStatusOff);
      setText('tunnelToggleText', dict.tunnelToggleFmt(selectedTunnelMode, false));
      allowedMsgPinned = false;
      renderAllowedProjects();
      renderAllowedMsg();
    }
    renderUsage(lastUsage);
  }

  async function syncLang(nextLang) {
    try { await postJson('/api/config', { lang: nextLang }); }
    catch (error) { toast(t().tLangSyncFail + error.message, true); }
  }

  function toast(message, bad) {
    var node = el('toast');
    if (!node) return;
    node.textContent = message;
    node.className = bad ? 'show bad' : 'show';
    setTimeout(function () { node.className = ''; }, 4200);
  }

  async function api(path, options) {
    var opts = options || {};
    var method = opts.method || 'GET';
    var response;
    if (window.sidecar && typeof window.sidecar.fetch === 'function') {
      var sidecarOpts = { method: method, headers: withSidecarToken(opts.headers) };
      if (opts.body !== undefined) sidecarOpts.body = opts.body;
      response = await window.sidecar.fetch(path, sidecarOpts);
    } else {
      var headers = withSidecarToken(opts.headers);
      response = await fetch(path, Object.assign({ cache: 'no-store' }, opts, { headers: headers }));
    }
    var data;
    try { data = await response.json(); } catch (error) {
      var rawText = '';
      try { if (typeof response.text === 'function') rawText = await response.text(); } catch (_) {}
      throw new Error(rawText || (response && response.status ? ('HTTP ' + response.status) : 'Invalid JSON response'));
    }
    if (!response.ok || data.ok === false) {
      throw new Error(data.message || data.code || ('HTTP ' + response.status));
    }
    return data;
  }
  function postJson(path, body) {
    return api(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });
  }
  // Like postJson, but returns the JSON body even when ok === false, so the
  // Nginx setup result (error + nginxConfig) can still be rendered.
  async function postJsonRaw(path, body) {
    var payload = JSON.stringify(body || {});
    var response;
    if (window.sidecar && typeof window.sidecar.fetch === 'function') {
      response = await window.sidecar.fetch(path, {
        method: 'POST',
        headers: withSidecarToken({ 'content-type': 'application/json' }),
        body: payload
      });
    } else {
      var headers = withSidecarToken({ 'content-type': 'application/json' });
      response = await fetch(path, { method: 'POST', headers: headers, body: payload, cache: 'no-store' });
    }
    var data = null;
    try { data = await response.json(); } catch (_) { data = null; }
    if (!data || typeof data !== 'object') throw new Error('HTTP ' + (response && response.status ? response.status : 'error'));
    return data;
  }
  function showNginxResult(result) {
    var dict = t();
    var ok = Boolean(result && result.ok === true);
    var configText = result && typeof result.nginxConfig === 'string' ? result.nginxConfig : '';
    var reason = result && (result.error || result.code) ? String(result.error || result.code) : '';
    var msg = el('sshSetupMsg');
    if (msg) {
      msg.className = ok ? 'hint' : 'hint bad';
      msg.textContent = ok ? dict.sshSetupOk : (dict.sshSetupFail + reason + ' ' + dict.sshSetupHint);
    }
    var pre = el('sshNginxOut');
    if (pre) pre.textContent = configText;
    var details = el('sshNginxDetails');
    if (details) {
      details.className = configText ? '' : 'hidden';
      if (configText && !ok) details.open = true;
    }
    if (ok) toast(dict.sshSetupOk);
    else toast(dict.sshSetupFail + reason, true);
  }
  // Fill the <datalist> behind the sshHost input with local ~/.ssh/config Host
  // aliases. Only aliases cross the wire — never keys, ports or credentials.
  function fillSshHostDatalist(hosts) {
    var list = el('sshHostList');
    if (!list) return;
    while (list.firstChild) list.removeChild(list.firstChild);
    for (var i = 0; i < hosts.length; i++) {
      var option = document.createElement('option');
      option.value = String(hosts[i]);
      list.appendChild(option);
    }
  }
  async function loadSshHosts(silent) {
    if (sshHostsLoading) return;
    sshHostsLoading = true;
    try {
      var result = await api('/api/inbound/ssh-hosts');
      var hosts = result && result.hosts && typeof result.hosts.length === 'number' ? result.hosts : [];
      fillSshHostDatalist(hosts);
      sshHostsLoaded = true;
      var hostInput = el('sshHost');
      if (hosts.length === 1 && hostInput && !hostInput.value.trim()) {
        hostInput.value = hosts[0];
        markDirty('sshHost');
      }
      if (!silent) {
        if (!hosts.length) {
          toast(t().sshHostsEmpty, true);
        } else if (hosts.length === 1) {
          toast(lang === 'en' ? ('Loaded SSH host: ' + hosts[0]) : ('已从 ~/.ssh/config 读取并填入：' + hosts[0]));
        } else {
          toast(
            lang === 'en'
              ? ('Loaded ' + hosts.length + ' SSH hosts (' + hosts.slice(0, 3).join(', ') + '); pick one from the dropdown.')
              : ('已读取 ' + hosts.length + ' 个别名（' + hosts.slice(0, 3).join('、') + '），请点输入框下拉选择。')
          );
        }
      }
    } catch (error) {
      var dict = t();
      var msg = String(error && error.message ? error.message : '');
      if (!silent) toast(/UNAVAILABLE/i.test(msg) ? dict.sshHostsUnavailable : dict.sshHostsFail + msg, true);
    } finally {
      sshHostsLoading = false;
    }
  }
  function renderStatus(s) {
    var dict = t();
    setText('portNum', s.sidecarPort);
    setText('health', dict.healthFmt(s.uptimeSec));
    var healthEl = el('health');
    if (healthEl) healthEl.className = 'live';
    setText('out-status', dict.outFmt(s));
    setText('flow-status', dict.flowFmt(s));
    setText('inbound-status', dict.inFmt(s));
    setText('ch1Note', dict.outFmt(s));
    setText('ch2Note', dict.flowFmt(s));
    setDot('outDot', s.outbound.circuitBreaker.open ? 'warn' : (s.outbound.running ? 'ok' : 'off'));
    setDot('flowDot', s.flow.downloadCircuitOpen ? 'warn' : (s.flow.connected ? 'ok' : 'off'));
    setDot('inDot', s.inbound.running ? 'ok' : (s.pendingApprovals > 0 ? 'warn' : 'off'));
    setDot('tabDotOut', s.outbound.circuitBreaker.open ? 'warn' : (s.outbound.running ? 'ok' : 'off'));
    setDot('tabDotIn', s.inbound.running ? 'ok' : (s.pendingApprovals > 0 ? 'warn' : 'off'));
    setDot('tabDotOps', (s.outbound.circuitBreaker.open || s.flow.downloadCircuitOpen || s.pendingApprovals > 0)
      ? 'warn'
      : ((s.inbound.running || s.outbound.running) ? 'ok' : 'off'));
    var inRunning = Boolean(s.inbound && s.inbound.running);
    var toggleBtn = el('inboundToggle');
    if (toggleBtn) {
      toggleBtn.className = inRunning ? 'tg on' : 'tg';
      toggleBtn.setAttribute('aria-checked', inRunning ? 'true' : 'false');
    }
    setText('inboundToggleText', inRunning ? dict.inboundToggleOn : dict.inboundToggleOff);
    var listenEl = el('inboundListen');
    if (listenEl) {
      listenEl.className = inRunning ? 'bar on' : 'bar';
      var listenText = inRunning ? dict.inboundListenOn(s.inbound.host || '127.0.0.1', s.inbound.port) : dict.inboundListenOff;
      listenEl.textContent = listenText;
      listenEl.title = listenText;
    }
    var inboundAutoEl = el('inboundAutoStart');
    if (inboundAutoEl && document.activeElement !== inboundAutoEl) {
      inboundAutoEl.checked = Boolean(s.inboundAutoStart);
    }
    var tunnelAutoEl = el('tunnelAutoStart');
    if (tunnelAutoEl && document.activeElement !== tunnelAutoEl) {
      tunnelAutoEl.checked = Boolean(s.tunnelAutoStart);
    }
    fillField('sendMode', s.sendMode);
    fillField('flowOutputDir', s.flowOutputDir || '');
    fillField('flowMusicOutputDir', s.flowMusicOutputDir || '');
    fillField('mediaSubdir', s.mediaSubdir || 'agy-duplex-media');
    // Allowlisted project roots: status carries them under inbound.*, with a
    // top-level fallback for older payloads. Re-render only on a real change so
    // the poll never eats a pending "×" click.
    var allowedList = (s.inbound && Array.isArray(s.inbound.allowedInboundProjects))
      ? s.inbound.allowedInboundProjects
      : (Array.isArray(s.allowedInboundProjects) ? s.allowedInboundProjects : []);
    var allowedNext = dedupeAllowedProjects(allowedList);
    if (allowedProjectsSignature(allowedNext) !== allowedProjectsSignature(allowedProjects)) {
      allowedProjects = allowedNext;
      renderAllowedProjects();
    }
    renderAllowedMsg();
    fillField('namedTunnelHostname', s.namedTunnelHostname || '');
    fillField('customOriginUrl', s.customOriginUrl || '');
    fillField('sshHost', s.sshHost || '');
    fillField('sshRemotePort', String(s.sshRemotePort || 18080));
    var authSaved = Boolean(s.namedTunnelAuthConfigured);
    if (el('namedTunnelToken')) el('namedTunnelToken').placeholder = authSaved ? dict.namedTokenPhSaved : dict.namedTokenPhEmpty;
    setText('namedAuthStatus', authSaved ? dict.namedAuthSaved : dict.namedAuthMissing);
    // Mode sync rules:
    //  · a running tunnel always owns the selector (and locks the other buttons);
    //  · otherwise d.tunnelMode is adopted only before the user has ever picked
    //    a mode, so the 12s poll can never yank the user back to the old one.
    var tunnel = s.inboundTunnel || {};
    var tunnelRunning = Boolean(tunnel.running && tunnel.originUrl);
    var bundleBtn = el('inboundBundleToggle');
    var bundleOn = inRunning && tunnelRunning;
    if (bundleBtn) {
      bundleBtn.className = bundleOn ? 'tg on' : 'tg';
      bundleBtn.setAttribute('aria-checked', bundleOn ? 'true' : 'false');
    }
    setText('inboundBundleToggleText', bundleOn ? dict.inboundBundleOn : dict.inboundBundleOff);
    var runningMode = tunnelRunning ? (isTunnelMode(tunnel.mode) ? tunnel.mode : 'quick') : '';
    if (runningMode) {
      selectedTunnelMode = runningMode;
    } else if (!modeUserChosen && isTunnelMode(s.tunnelMode)) {
      selectedTunnelMode = s.tunnelMode;
    }
    var protoEl = el('tunnelProtocol');
    if (protoEl && !protoUserChosen && (s.tunnelProtocol === 'http2' || s.tunnelProtocol === 'quic' || s.tunnelProtocol === 'auto')) {
      protoEl.value = s.tunnelProtocol;
    }
    var leases = s.locks || [];
    if (leases.length) { lastLeaseId = leases[leases.length - 1].leaseId; }
    setText('lock-msg', leases.length ? (dict.activeLocks + leases.map(function (l) { return l.owner + '@' + l.projectPath; }).join(' | ')) : dict.noLocks);
    if (protoEl) protoEl.disabled = tunnelRunning;
    var tunnelBtn = el('tunnelToggle');
    if (tunnelBtn) {
      tunnelBtn.className = tunnelRunning ? 'tg on' : 'tg';
      tunnelBtn.setAttribute('aria-checked', tunnelRunning ? 'true' : 'false');
      tunnelBtn.disabled = !inRunning && !tunnelRunning;
    }
    updateTunnelModeUI();
    var tunnelStatusEl = el('tunnelStatus');
    if (tunnelStatusEl) {
      tunnelStatusEl.className = tunnelRunning ? 'bar on' : 'bar';
      var tunnelText = tunnelRunning
        ? dict.tunnelStatusOn(tunnel.mode, tunnel.originUrl)
        : (tunnel.available === false && s.tunnelMode !== 'ssh' ? dict.tunnelStatusUnavailable : dict.tunnelStatusOff);
      tunnelStatusEl.textContent = tunnelText;
      tunnelStatusEl.title = tunnelText;
    }
    if (typeof s.lang === 'string' && !langUserChosen && (s.lang === 'zh' || s.lang === 'en') && s.lang !== lang) {
      applyLang(s.lang);
      return;
    }
  }
  function renderUsage(u) {
    var dict = t();
    var data = u && typeof u === 'object' ? u : {};
    var keys = ['Today', 'Last7', 'All'];
    var sources = [data.today || {}, data.last7Days || {}, data.allTime || {}];
    for (var i = 0; i < keys.length; i++) {
      var w = sources[i];
      setText('usageCh1' + keys[i], dict.usageCh1Fmt(w.channel1 || {}));
      setText('usageCh2' + keys[i], dict.usageCh2Fmt(w.channel2 || {}));
      setText('usageCh3' + keys[i], dict.usageCh3Fmt(w.channel3 || {}));
    }
  }
  async function loadUsage() {
    try {
      var u = await api('/api/usage');
      lastUsage = u;
      renderUsage(u);
    } catch (_) {
      /* usage ledger is informational only; never toast on poll failure */
    }
  }
  async function refresh() {
    try {
      var s = await api('/api/status');
      lastStatus = s;
      renderStatus(s);
    } catch (error) {
      toast(t().tRefreshFail + error.message, true);
    }
    loadUsage();
  }

  // Tab switching: click + ArrowLeft/ArrowRight/Home/End, remembered locally.
  for (var ti = 0; ti < TABS.length; ti++) {
    (function (tab) {
      var btn = el(tab.btn);
      if (btn) btn.addEventListener('click', function () { activateTab(tab.name, false); });
    })(TABS[ti]);
  }
  if (el('tabbar')) el('tabbar').addEventListener('keydown', function (event) {
    var key = event.key;
    var idx = tabIndex(currentTab);
    var next = -1;
    if (key === 'ArrowRight') next = (idx + 1) % TABS.length;
    else if (key === 'ArrowLeft') next = (idx - 1 + TABS.length) % TABS.length;
    else if (key === 'Home') next = 0;
    else if (key === 'End') next = TABS.length - 1;
    if (next < 0) return;
    event.preventDefault();
    activateTab(TABS[next].name, true);
  });

  el('langZh').addEventListener('click', function () { langUserChosen = true; applyLang('zh'); syncLang('zh'); });
  el('langEn').addEventListener('click', function () { langUserChosen = true; applyLang('en'); syncLang('en'); });
  // Picking a mode is a pure client-side intent until the tunnel starts. While a
  // tunnel runs the selector is locked, so the other buttons are inert by design.
  function chooseTunnelMode(mode) {
    var locked = runningTunnelMode();
    if (locked && locked !== mode) {
      toast(t().tunnelModeLockFmt(t()[tunnelModeLabelKey(locked)]), true);
      return;
    }
    modeUserChosen = true;
    selectedTunnelMode = mode;
    updateTunnelModeUI();
    postJson('/api/config', { tunnelMode: mode }).catch(function () {});
  }
  el('modeQuickBtn').addEventListener('click', function () { chooseTunnelMode('quick'); });
  el('modeNamedBtn').addEventListener('click', function () { chooseTunnelMode('named'); });
  if (el('modeSshBtn')) el('modeSshBtn').addEventListener('click', function () { chooseTunnelMode('ssh'); });
  el('tunnelProtocol').addEventListener('change', function () {
    protoUserChosen = true;
    postJson('/api/config', { tunnelProtocol: el('tunnelProtocol').value }).catch(function () {});
  });
  async function saveAutoStartPrefs() {
    var inboundAutoStart = Boolean(el('inboundAutoStart') && el('inboundAutoStart').checked);
    var tunnelAutoStart = Boolean(el('tunnelAutoStart') && el('tunnelAutoStart').checked);
    try {
      await postJson('/api/config', { inboundAutoStart: inboundAutoStart, tunnelAutoStart: tunnelAutoStart });
      toast(t().tAutoStartSaved);
      refresh();
    } catch (error) {
      toast(t().tCfgErr + error.message, true);
      refresh();
    }
  }
  if (el('inboundAutoStart')) el('inboundAutoStart').addEventListener('change', saveAutoStartPrefs);
  if (el('tunnelAutoStart')) el('tunnelAutoStart').addEventListener('change', saveAutoStartPrefs);
  el('saveNamedTunnel').addEventListener('click', async function () {
    try {
      var hostname = el('namedTunnelHostname') ? el('namedTunnelHostname').value.trim() : '';
      var tokenVal = el('namedTunnelToken') ? el('namedTunnelToken').value.trim() : '';
      var payload = {
        tunnelMode: 'named',
        tunnelProtocol: el('tunnelProtocol') ? el('tunnelProtocol').value : 'http2',
        namedTunnelHostname: hostname
      };
      if (tokenVal) payload.namedTunnelToken = tokenVal;
      await postJson('/api/config', payload);
      if (el('namedTunnelToken')) el('namedTunnelToken').value = '';
      markClean(['namedTunnelHostname']);
      modeUserChosen = true;
      selectedTunnelMode = 'named';
      toast(t().tNamedSaved);
      refresh();
    } catch (error) { toast(t().tCfgErr + error.message, true); }
  });
  if (el('saveSshTunnel')) el('saveSshTunnel').addEventListener('click', async function () {
    try {
      var payload = {
        tunnelMode: 'ssh',
        sshHost: el('sshHost') ? el('sshHost').value.trim() : '',
        customOriginUrl: el('customOriginUrl') ? el('customOriginUrl').value.trim() : '',
        sshRemotePort: Number(el('sshRemotePort') ? el('sshRemotePort').value : 18080) || 18080
      };
      if (!payload.sshHost || !payload.customOriginUrl) { toast(t().sshNeedCfg, true); return; }
      await postJson('/api/config', payload);
      markClean(['sshHost', 'customOriginUrl', 'sshRemotePort']);
      modeUserChosen = true;
      selectedTunnelMode = 'ssh';
      toast(t().sshSaved);
      refresh();
    } catch (error) { toast(t().tCfgErr + error.message, true); }
  });
  if (el('setupRemoteNginx')) el('setupRemoteNginx').addEventListener('click', async function () {
    var btn = el('setupRemoteNginx');
    btn.disabled = true;
    try {
      var result = await postJsonRaw('/api/inbound/tunnel/setup-nginx', {
        sshHost: el('sshHost') ? el('sshHost').value.trim() : '',
        customOriginUrl: el('customOriginUrl') ? el('customOriginUrl').value.trim() : '',
        sshRemotePort: Number(el('sshRemotePort') ? el('sshRemotePort').value : 18080) || 18080
      });
      showNginxResult(result);
    } catch (error) {
      var msg = el('sshSetupMsg');
      if (msg) { msg.className = 'hint bad'; msg.textContent = t().sshSetupFail + error.message; }
      toast(t().sshSetupFail + error.message, true);
    } finally {
      btn.disabled = false;
    }
  });
  if (el('readSshHosts')) el('readSshHosts').addEventListener('click', async function () {
    var btn = el('readSshHosts');
    btn.disabled = true;
    try { await loadSshHosts(false); }
    finally { btn.disabled = false; }
  });
  if (el('openSshConfig')) el('openSshConfig').addEventListener('click', async function () {
    var btn = el('openSshConfig');
    btn.disabled = true;
    try {
      await postJson('/api/inbound/open-ssh-config', {});
      toast(t().sshConfigOpened);
      sshHostsLoaded = false;
      loadSshHosts(true);
    } catch (error) { toast(t().sshConfigFail + error.message, true); }
    finally { btn.disabled = false; }
  });
  if (el('openSshTerminal')) el('openSshTerminal').addEventListener('click', async function () {
    var host = el('sshHost') ? el('sshHost').value.trim() : '';
    if (!host) { toast(t().sshTerminalNeedHost, true); return; }
    var btn = el('openSshTerminal');
    btn.disabled = true;
    try {
      await postJson('/api/inbound/open-ssh-terminal', { sshHost: host });
      toast(t().sshTerminalOpened(host));
    } catch (error) { toast(t().sshTerminalFail + error.message, true); }
    finally { btn.disabled = false; }
  });
  el('saveConfig').addEventListener('click', async function () {
    try {
      var result = await postJson('/api/config', { sendMode: el('sendMode').value });
      markClean(['sendMode']);
      toast(t().tSavedMode + result.sendMode);
      refresh();
    } catch (error) { toast(t().tCfgErr + error.message, true); }
  });
  if (el('saveMediaDirs')) el('saveMediaDirs').addEventListener('click', async function () {
    try {
      var payload = {
        flowOutputDir: el('flowOutputDir') ? el('flowOutputDir').value : '',
        flowMusicOutputDir: el('flowMusicOutputDir') ? el('flowMusicOutputDir').value : ''
      };
      if (el('mediaSubdir') && el('mediaSubdir').value.trim()) payload.mediaSubdir = el('mediaSubdir').value.trim();
      await postJson('/api/config', payload);
      markClean(['flowOutputDir', 'flowMusicOutputDir', 'mediaSubdir']);
      toast(t().tMediaSaved);
      refresh();
    } catch (error) { toast(t().tCfgErr + error.message, true); }
  });
  if (el('resetMediaDirs')) el('resetMediaDirs').addEventListener('click', async function () {
    try {
      if (el('flowOutputDir')) el('flowOutputDir').value = '';
      if (el('flowMusicOutputDir')) el('flowMusicOutputDir').value = '';
      if (el('mediaSubdir')) el('mediaSubdir').value = 'agy-duplex-media';
      await postJson('/api/config', { flowOutputDir: '', flowMusicOutputDir: '', mediaSubdir: 'agy-duplex-media' });
      markClean(['flowOutputDir', 'flowMusicOutputDir', 'mediaSubdir']);
      toast(t().tMediaReset);
      refresh();
    } catch (error) { toast(t().tCfgErr + error.message, true); }
  });
  // Allowlist: add / remove both commit the whole next array immediately — no
  // separator to remember, no save button, and the input is never polled.
  if (el('addAllowedProject')) {
    el('addAllowedProject').addEventListener('click', function () { addAllowedProjectsFromInput(); });
  }
  if (el('allowedProjectInput')) el('allowedProjectInput').addEventListener('keydown', function (event) {
    if (event.key === 'Enter' || event.keyCode === 13) {
      event.preventDefault();
      addAllowedProjectsFromInput();
    }
  });
  if (el('allowedProjectsList')) el('allowedProjectsList').addEventListener('click', function (event) {
    var node = event.target;
    while (node && node !== this && !(node.hasAttribute && node.hasAttribute('data-remove-project'))) node = node.parentNode;
    if (!node || node === this) return;
    removeAllowedProject(node.getAttribute('data-remove-project'));
  });
  el('flowLogin').addEventListener('click', async function () {
    try { await postJson('/api/flow/launch-login', {}); toast(t().tFlowLaunch); refresh(); }
    catch (error) { toast(t().tFlowLaunchFail + error.message, true); }
  });
  el('flowReset').addEventListener('click', async function () {
    try { await postJson('/api/flow/reset-breaker', {}); toast(t().tBreakerReset); refresh(); }
    catch (error) { toast(t().tBreakerFail + error.message, true); }
  });
  el('inboundToggle').addEventListener('click', async function () {
    var btn = el('inboundToggle');
    var running = Boolean(lastStatus && lastStatus.inbound && lastStatus.inbound.running);
    btn.disabled = true;
    try {
      if (running) {
        await postJson('/api/inbound/stop', {});
        toast(t().tInStop);
      } else {
        var result = await postJson('/api/inbound/start', {});
        toast(t().tInStart + result.port);
      }
      await refresh();
    } catch (error) {
      toast((running ? t().tInStopFail : t().tInStartFail) + error.message, true);
    } finally {
      btn.disabled = false;
    }
  });
  if (el('inboundBundleToggle')) el('inboundBundleToggle').addEventListener('click', async function () {
    var btn = el('inboundBundleToggle');
    var inRunning = Boolean(lastStatus && lastStatus.inbound && lastStatus.inbound.running);
    var tunRunning = Boolean(lastStatus && lastStatus.inboundTunnel && lastStatus.inboundTunnel.running);
    var bundleOn = inRunning && tunRunning;
    btn.disabled = true;
    try {
      if (bundleOn) {
        await postJson('/api/inbound/stop-all', {});
        toast(t().tBundleOff);
      } else {
        var proto = el('tunnelProtocol') ? el('tunnelProtocol').value : 'http2';
        var startBody = { protocol: proto, mode: selectedTunnelMode };
        if (selectedTunnelMode === 'ssh') {
          startBody.sshHost = el('sshHost') ? el('sshHost').value.trim() : '';
          startBody.customOriginUrl = el('customOriginUrl') ? el('customOriginUrl').value.trim() : '';
          startBody.sshRemotePort = Number(el('sshRemotePort') ? el('sshRemotePort').value : 18080) || 18080;
          if (!startBody.sshHost || !startBody.customOriginUrl) {
            toast(t().sshNeedCfg, true);
            return;
          }
        }
        if (selectedTunnelMode === 'named') {
          var hostInput = el('namedTunnelHostname') ? el('namedTunnelHostname').value.trim() : '';
          var tokInput = el('namedTunnelToken') ? el('namedTunnelToken').value.trim() : '';
          var hasSavedAuth = Boolean(lastStatus && lastStatus.namedTunnelAuthConfigured);
          if (!hostInput || (!tokInput && !hasSavedAuth)) {
            toast(t().tNamedNeedCfg, true);
            return;
          }
          if (tokInput) {
            await postJson('/api/config', {
              tunnelMode: 'named',
              tunnelProtocol: proto,
              namedTunnelHostname: hostInput,
              namedTunnelToken: tokInput
            });
            if (el('namedTunnelToken')) el('namedTunnelToken').value = '';
          }
        }
        var res = await postJsonRaw('/api/inbound/start-all', startBody);
        if (res && res.ok) {
          toast(t().tBundleOn);
        } else if (res && res.inboundRunning) {
          toast(t().tBundlePartial + (res.message || res.code || 'error'), true);
        } else {
          toast(t().tBundleFail + ((res && (res.message || res.code)) || 'error'), true);
        }
      }
      await refresh();
    } catch (error) {
      toast(t().tBundleFail + error.message, true);
      await refresh();
    } finally {
      btn.disabled = false;
    }
  });
  el('tunnelToggle').addEventListener('click', async function () {
    var btn = el('tunnelToggle');
    var running = Boolean(lastStatus && lastStatus.inboundTunnel && lastStatus.inboundTunnel.running);
    btn.disabled = true;
    try {
      if (running) {
        await postJson('/api/inbound/tunnel/stop', {});
        toast(t().tTunnelOff);
      } else {
        var proto = el('tunnelProtocol') ? el('tunnelProtocol').value : 'http2';
        var startBody = { protocol: proto, mode: selectedTunnelMode };
        if (selectedTunnelMode === 'ssh') {
          startBody.sshHost = el('sshHost') ? el('sshHost').value.trim() : '';
          startBody.customOriginUrl = el('customOriginUrl') ? el('customOriginUrl').value.trim() : '';
          startBody.sshRemotePort = Number(el('sshRemotePort') ? el('sshRemotePort').value : 18080) || 18080;
          if (!startBody.sshHost || !startBody.customOriginUrl) {
            toast(t().sshNeedCfg, true);
            return;
          }
        }
        if (selectedTunnelMode === 'named') {
          var hostInput = el('namedTunnelHostname') ? el('namedTunnelHostname').value.trim() : '';
          var tokInput = el('namedTunnelToken') ? el('namedTunnelToken').value.trim() : '';
          var hasSavedAuth = Boolean(lastStatus && lastStatus.namedTunnelAuthConfigured);
          if (!hostInput || (!tokInput && !hasSavedAuth)) {
            toast(t().tNamedNeedCfg, true);
            return;
          }
          if (tokInput) {
            await postJson('/api/config', {
              tunnelMode: 'named',
              tunnelProtocol: proto,
              namedTunnelHostname: hostInput,
              namedTunnelToken: tokInput
            });
            if (el('namedTunnelToken')) el('namedTunnelToken').value = '';
          }
        }
        await postJson('/api/inbound/tunnel/start', startBody);
        toast(t().tTunnelOn);
      }
      await refresh();
    } catch (error) {
      await refresh();
      var dict = t();
      var errCode = (lastStatus && lastStatus.inboundTunnel && lastStatus.inboundTunnel.errorCode) || '';
      var errDetail = (lastStatus && lastStatus.inboundTunnel && lastStatus.inboundTunnel.errorMessage) || '';
      var msg = String(errCode || errDetail || error.message || '');
      if (/429|Too Many Requests|RATE_LIMITED/i.test(msg)) toast(dict.tTunnelRateLimited, true);
      else if (/CLOUDFLARED_NOT_FOUND|cloudflared/i.test(msg) && /not found|NOT_FOUND/i.test(msg)) toast(dict.tTunnelNotFound, true);
      else toast((running ? dict.tTunnelStopFail : dict.tTunnelStartFail) + msg, true);
    } finally {
      btn.disabled = false;
    }
  });
  el('copyPairingUrl').addEventListener('click', async function () {
    try {
      var result = await postJson('/api/inbound/tunnel/pairing-url', {});
      if (!result.mcpUrl) { toast(t().tPairingNeedTunnel, true); return; }
      var copied = false;
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        try {
          await navigator.clipboard.writeText(result.mcpUrl);
          copied = true;
        } catch (_) {
          copied = false;
        }
      }
      if (!copied) {
        try {
          var area = document.createElement('textarea');
          area.value = result.mcpUrl;
          area.setAttribute('readonly', 'readonly');
          area.style.position = 'fixed';
          area.style.opacity = '0';
          document.body.appendChild(area);
          area.focus();
          area.select();
          copied = Boolean(document.execCommand && document.execCommand('copy'));
          document.body.removeChild(area);
        } catch (_) {
          copied = false;
        }
      }
      if (copied) {
        toast(t().tPairingOk);
        return;
      }
      var box = el('pairingFallback');
      if (!box) {
        box = document.createElement('input');
        box.id = 'pairingFallback';
        box.type = 'text';
        box.readOnly = true;
        box.style.marginTop = '8px';
        box.style.width = '100%';
        var anchor = el('tunnelStatus');
        if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(box, anchor.nextSibling);
      }
      box.value = result.mcpUrl;
      box.style.display = 'block';
      box.focus();
      box.select();
      toast(t().tPairingManual);
      setTimeout(function () { if (box) { box.value = ''; box.style.display = 'none'; } }, 20000);
    } catch (error) {
      var dict = t();
      var msg = String(error.message || '');
      if (/429|Too Many Requests|RATE_LIMITED/i.test(msg)) toast(dict.tTunnelRateLimited, true);
      else if (/TUNNEL_NOT_RUNNING/i.test(msg)) toast(dict.tPairingNeedTunnel, true);
      else toast(dict.tPairingFail + msg, true);
    }
  });
  el('lockAcquire').addEventListener('click', async function () {
    var projectPath = el('lockProject').value.trim();
    if (!projectPath) { toast(t().tNeedPath, true); return; }
    try {
      var result = await postJson('/api/locks/acquire-agy', { projectPath: projectPath });
      lastLeaseId = result.lease.leaseId;
      toast(t().tLockOk + lastLeaseId);
      refresh();
    } catch (error) { toast(t().tLockFail + error.message, true); }
  });
  el('lockRelease').addEventListener('click', async function () {
    if (!lastLeaseId) { toast(t().tNoLease, true); return; }
    try {
      await postJson('/api/locks/release', { leaseId: lastLeaseId });
      toast(t().tReleaseOk);
      lastLeaseId = '';
      refresh();
    } catch (error) { toast(t().tReleaseFail + error.message, true); }
  });
  el('diagBtn').addEventListener('click', async function () {
    try {
      var diag = await api('/api/diagnostics');
      var out = el('diagOut');
      out.className = '';
      out.textContent = JSON.stringify(diag, null, 2);
      if (typeof diag.issueUrl === 'string' && diag.issueUrl.indexOf('https://github.com/') === 0) {
        el('issueLink').href = diag.issueUrl;
        el('issueLink').textContent = t().issueLink;
      }
      toast(t().tDiagOk);
    } catch (error) { toast(t().tDiagFail + error.message, true); }
  });
  el('updateBtn').addEventListener('click', async function () {
    try {
      var result = await api('/api/check-update');
      setText('updateOut', result.updateAvailable
        ? t().updateAvail(result.latestVersion, result.currentVersion)
        : t().updateNone(result.currentVersion, result.latestVersion));
    } catch (error) { setText('updateOut', t().updateFail + error.message); }
  });
  if (el('usageReset')) el('usageReset').addEventListener('click', async function () {
    try {
      await postJson('/api/usage/reset', {});
      toast(t().tUsageReset);
      loadUsage();
    } catch (error) { toast(t().tUsageResetFail + error.message, true); }
  });

  activateTab(savedTab(), false);
  bindDirtyTracking();
  applyLang(lang);
  refresh();
  loadSshHosts(true);
  setInterval(refresh, 12000);
})();
</script>
</body>
</html>`;

/** The literal the served copy replaces with the live control-plane token. */
const SIDECAR_TOKEN_PLACEHOLDER = "'__DUPLEX_SIDECAR_TOKEN__'";
/** Mirrors the server-side shape check; anything else leaves the panel unarmed. */
const SIDECAR_TOKEN_PATTERN = /^[A-Za-z0-9-]{16,256}$/;

/**
 * Escape a credential for interpolation into a single-quoted JS string literal
 * inside the inline `<script>` block.
 * @param {string} value
 * @returns {string}
 */
function escapeForSingleQuotedJs(value) {
  return String(value)
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/</g, '\\u003c')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Render the control panel for a specific server instance, injecting that run's
 * `sidecarToken` so the page can authenticate its own `POST /api/*` calls.
 *
 * The exported `PANEL_HTML` constant stays placeholder-only on purpose: tests and
 * the Antigravity host can parse/compare it without ever holding a credential.
 * @param {string} sidecarToken
 * @returns {string}
 */
export function renderPanelHtml(sidecarToken) {
  const token = typeof sidecarToken === 'string' ? sidecarToken.trim() : '';
  if (!SIDECAR_TOKEN_PATTERN.test(token)) return PANEL_HTML;
  return PANEL_HTML.replace(SIDECAR_TOKEN_PLACEHOLDER, `'${escapeForSingleQuotedJs(token)}'`);
}
