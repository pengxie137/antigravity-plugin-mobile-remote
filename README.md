# antigravity-plugin-mobile-remote

中文 | [English](./README.en.md)

面向 **Google Antigravity** 的**零外部 npm 依赖**手机远程访问插件。无需在手机上登录 Google 账号、不依赖 `antigravity.google.com` 账号级特性开关，支持通过 **Wi-Fi 局域网 / Tailscale 零延迟直连** 或 **一键 Cloudflare Quick / Named 公网隧道**，手机扫码或输入 6 位数字 PIN 码即可随时随地查看 AI 实时思考流、审阅计划文档并下发新指令。

---

## 核心能力

| 模块 | MCP 工具 / 界面入口 | 功能说明 |
| --- | --- | --- |
| **桌面原生控制面板** | `open_mobile_remote`（左侧导航栏 / 右侧面板 `+` 菜单 **手机远程**） | 基于 MCP Apps (`ui://`) 渲染内置可视化面板：展示高清矢量二维码、6 位动态 PIN 码、局域网/Tailscale 网卡切换、公网隧道控制、在线设备管理与权限开关 |
| **安全扫码与 PIN 配对** | `remote_pair_offer` | 单枚限时活动配对码（刷新立即作废旧码，有效期内支持手机相机跳系统浏览器重复兑换）；PIN 接口内置每 IP 每分钟 8 次错误限流防爆破 |
| **多模公网穿透与自愈** | `remote_tunnel` | 支持免账号 **智能双通道快速隧道**（优先 `Cloudflare Quick` HTTP/2 并确认边缘注册，遇 `HTTP 429` 限流毫秒级切换系统内置 SSH `localhost.run`）、**Cloudflare Named Tunnel**（固定域名跨重启免重配）及自定义公网反代地址；内置僵尸隧道日志自愈、指数退避重连与单实例防重入锁 |
| **设备管理与一键断流** | `remote_devices` | 磁盘仅保存 `SHA-256(deviceToken)` 哈希（绝无明文落盘）；自动识别手机机型与浏览器，支持重命名、单设备踢出与一键全停（毫秒级断开活动 WebSocket） |
| **交互权限与可见范围** | `remote_policy` | 支持 **完整交互模式** 与 **只读观察模式** 一键切换；支持将可见范围收窄至指定工作区项目或会话白名单 |
| **AGY Studio 融合监控与三池配额** | 手机端胶囊栏 / `telemetry.get` · `studio.overview` · `session.compact` | 只读桥接 **AGY Studio (`v2.6.0`)**（优先 Named Pipe / Unix Socket 实时 IPC，自动降级至磁盘状态同步与独立模式）：底部常驻展示 **当前模型+思考档位**、**上下文环形占用 (`used / limit`)** 与 **吞吐率 (`tok/s · TTFT`)**；双标签页监控面板支持 **Cached / Uncached / Free** 分段占比、**一键 `⤬ Compact`**、**Gemini · Claude/GPT · Codex 三池 (5h / Weekly)** 20 格配额条，以及 **Auto-Compact / Opus Gate / Autonomy 状态、Task Lineage 阶段里程碑与会话锚点、Git Worktrees 工作树**总览 |
| **手机端换模型与偏好同步** | 手机端模型胶囊 / `models.list` · `session.switchModel` | 自动同步 AGY Studio `studio-prefs.json` 中的 `hiddenModels` 与 `defaultTierByFamily` 到模型切换器与新建对话下拉列表；支持随时选择 **Gemini 4 Carbon / Neon / Hydrogen、Orchestrator、Claude Opus 5.5 / Sonnet 5.5** 及 **Low / Medium / High / Extra** 档位，并支持现有会话**一键携上下文与关联产物无缝切模型续聊** |
| **移动端 Git 状态与彩色 Diff** | 顶部 `🔀` 按钮 & 侧栏入口 / `project.gitStatus` · `project.gitDiff` | 实时查看当前项目分支名、ahead/behind 同步状态与未提交改动文件列表（`M` / `A` / `D` / `?` / `R` 彩色徽章）；点选文件按行高亮渲染 `+` / `-` / `@@` 彩色 Diff（支持一键复制、刷新与路径遍历/符号链接逃逸安全沙箱） |
| **协议安全与断线幂等重放** | `ws-codec.mjs` · `gateway.mjs` · `network-tunnel.mjs` | WebSocket 握手严格校验 **Origin (防 CSWSH)**、强制客户端帧掩码（RFC 6455）、可信回环反代才采信 `X-Forwarded-For`；写操作（`session.send` / `session.create` / `session.compact` / `session.switchModel`）全链路携带 `clientMsgId` 幂等去重；断线重连携带 `sinceSeq` 从服务端事件环形缓冲精准重放；隧道守护内置系统休眠唤醒时钟跳变检测与自动重建 |
| **竖屏触控伴侣端 PWA** | `/m`（支持添加到主屏幕全屏运行） | 专为 iOS Safari / Android Chrome 打磨：边缘右滑呼出会话抽屉、锁屏唤醒秒重连、思考链折叠卡、`update_steps` 实时进度清单、工具输出查看、工作区源码安全预览、Artifact 阅读与 `/plan` 一键批准 |

---

## v0.4.0 更新亮点

- **AGY Studio (`v2.6.0`) 只读 IPC 与状态桥接 (`server/studio-bridge-client.mjs`)**：无缝对接本地 AGY Studio 守护进程，提供三池配额（**Gemini / Claude / Codex** 5h & Weekly）、`studio-prefs` 模型隐藏与默认思考档位同步、**Task Lineage 阶段里程碑与会话锚点 (`user_veto` / `verified_dead_end` / `quant_anchor`)**、**Git Worktrees** 以及 **Opus Gate / Auto-Compact / Autonomy** 实时状态面板。
- **手机端 Git 状态与彩色 Diff 查看器**：顶栏实时显示改动文件数，全屏 Sheet 查看分支、ahead/behind、改动列表与逐行着色 Diff（支持一键复制与刷新）。
- **安全加固与传输韧性**：WebSocket 升级链路实施 CSWSH Origin 白名单、强制客户端掩码与 `X-Forwarded-For` 信任边界加固；写 RPC 接入 `clientMsgId` 幂等缓存与 `sinceSeq` 事件重放；隧道守护新增系统休眠/唤醒恢复机制。

---

## 架构概览

```text
Antigravity Desktop (Windows / macOS / Linux)
 ├── server/mcp-server.mjs (MCP stdio + SEP-1865 MCP App UI `ui://mobile-remote/panel.html`)
 ├── hooks/sync-env.mjs (SessionStart / PreInvocation / Stop 实时同步 LS 凭据与回合完成事件)
 └── server/gateway.mjs (常驻双平面网关守护进程)
      ├── 回环管理面 (127.0.0.1:<ephemeral>, x-agy-admin-secret 鉴权)
      ├── 上游桥接层 (server/agy-upstream.mjs)
      │    ├── ConversationService (Connect HTTP+JSON: List / Get / Create / Update + 磁盘离线回退)
      │    ├── agentapi CLI (`send-message` / `new-conversation` 唤醒会话投递指令)
      │    └── TranscriptHub (`transcript.jsonl` 按字节偏移实时增量流 + `brain/<cid>` 产物监控)
      ├── AGY Studio 只读桥接层 (server/studio-bridge-client.mjs & server/metrics-quota.mjs)
      │    ├── Named Pipe / Unix Socket IPC + 磁盘降级 (`studio-prefs` / `lineage-v4` / `opus-gate-data` / `quota-state`)
      │    └── 沙箱化 Git Status / Colorized Diff / Worktree 只读查询
      └── 移动数据面 (默认端口 6879, LAN / Tailscale / Cloudflare HTTPS 隧道, 休眠唤醒自愈)
           ├── GET  /pair & POST /api/pair/claim (扫码与 6 位 PIN 配对, 可信代理 XFF 限流)
           ├── GET  /m/* (零构建竖屏触控 PWA 伴侣端)
           └── WS   /ws  (CSWSH Origin + 掩码校验, `clientMsgId` 幂等与 `sinceSeq` 事件重放通道)
```

---

## 快速安装

### 环境要求

- **Google Antigravity**（App / IDE / CLI）
- **Node.js >= 22.0.0**（零第三方 npm 依赖，克隆即装）

### 一键安装

```bash
git clone https://github.com/pengxie137/antigravity-plugin-mobile-remote.git
cd antigravity-plugin-mobile-remote
node scripts/install.mjs
```

默认安装到 `~/.gemini/config/plugins/mobile-remote`（Windows 下为 `%USERPROFILE%\.gemini\config\plugins\mobile-remote`）。

卸载插件：

```bash
node scripts/install.mjs --uninstall
```

---

## 使用指南

1. **打开桌面配对面板**：
   - 在 Antigravity 右侧辅助面板点击 `+` 选择 **手机远程**（或从左侧导航栏进入）；
   - 也可直接在任意对话中输入：`打开手机远程访问面板并生成配对二维码`。
2. **局域网 / Tailscale 直连（同 Wi-Fi 零延迟）**：
   - 确保面板监听模式为「局域网直连」，直接用手机相机扫描二维码，或用手机浏览器访问面板显示的局域网地址并输入 6 位数字配对码。
   - 若 Windows 防火墙首次拦截 `6879` 端口，可在管理员终端放行：
     ```powershell
     netsh advfirewall firewall add rule name="Antigravity Mobile Remote" dir=in action=allow protocol=TCP localport=6879
     ```
3. **4G / 5G 外网远程连接（公网穿透）**：
   - 在面板「网络与公网穿透」卡片点击 **🚀 开启公网隧道**（默认免账号快速隧道，首次使用会自动按平台下载官方 `cloudflared` 二进制）；
   - 如需跨重启永久固定域名，切换到 **Cloudflare 固定域名** 标签页填入 Tunnel Token 与自定义域名即可，后续网关重启会自动恢复隧道。

---

## 开发与验证

```bash
# 运行跨平台单元、WebSocket 与 MCP 端到端测试
npm test

# 运行全工作区与 Git 历史隐私/密钥泄漏审计
npm run audit:privacy
```

---

## 致谢与灵感来源

本项目在配对状态机、双平面安全边界与隧道守护设计上汲取了 DeepSeek Harness 开源社区优秀远程插件的设计思想，特此致谢：
- `zhu1090093659/dsh-web` (`@linxin666/dsh-remote-web-ui` & `@linxin666/dsh-remote-bridge`)
- `lninghaha/dsh-coding-remote-kit`
- `xiaosenho/dsh-plugin-remote-access`

## 开源协议

[MIT License](./LICENSE)
