# antigravity-plugin-mobile-remote

中文 | [English](./README.en.md)

面向 **Google Antigravity** 的**零外部 npm 依赖**手机远程访问插件。无需在手机上登录 Google 账号、不依赖 `antigravity.google.com` 账号级特性开关，支持通过 **Wi-Fi 局域网 / Tailscale 零延迟直连** 或 **一键 Cloudflare Quick / Named 公网隧道**，手机扫码或输入 6 位数字 PIN 码即可随时随地查看 AI 实时思考流、审阅计划文档并下发新指令。

---

## 核心能力

| 模块 | MCP 工具 / 界面入口 | 功能说明 |
| --- | --- | --- |
| **桌面原生控制面板** | `open_mobile_remote`（左侧导航栏 / 右侧面板 `+` 菜单 **手机远程**） | 基于 MCP Apps (`ui://`) 渲染内置可视化面板：展示高清矢量二维码、6 位动态 PIN 码、局域网/Tailscale 网卡切换、公网隧道控制、在线设备管理与权限开关 |
| **安全扫码与 PIN 配对** | `remote_pair_offer` | 单枚限时活动配对码（刷新立即作废旧码，有效期内支持手机相机跳系统浏览器重复兑换）；PIN 接口内置每 IP 每分钟 8 次错误限流防爆破 |
| **多模公网穿透与自愈** | `remote_tunnel` | 支持免账号 **智能多通道快速隧道**（自动优选 `Cloudflare Quick` → 遇 `HTTP 429` 限流毫秒级切换系统内置 SSH `localhost.run` / `Pinggy 443`）、**Cloudflare Named Tunnel**（固定域名跨重启免重配）及自定义公网反代地址；内置指数退避重连、60s 代理感知健康看门狗与孤儿进程回收 |
| **设备管理与一键断流** | `remote_devices` | 磁盘仅保存 `SHA-256(deviceToken)` 哈希（绝无明文落盘）；自动识别手机机型与浏览器，支持重命名、单设备踢出与一键全停（毫秒级断开活动 WebSocket） |
| **交互权限与可见范围** | `remote_policy` | 支持 **完整交互模式** 与 **只读观察模式** 一键切换；支持将可见范围收窄至指定工作区项目或会话白名单 |
| **上下文与双池配额监控** | 手机端底部胶囊栏 / `telemetry.get` & `session.compact` | 实时解析本机只读会话库与配额快照：底部常驻展示 **当前模型+思考档位**、**上下文环形占用 (`374.9k / 512k`)** 与 **吞吐率 (`tok/s · TTFT`)**；点开查看 **Cached / Uncached / Free** 分段占比、Prompt Cache 命中率、Think/Resp 输出拆分、**一键 `⤬ Compact` 压缩上下文**，以及 **Gemini & Claude/GPT 5h / Weekly** 20 格配额条与时间进度锚点 |
| **手机端换模型与思考档位** | 手机端模型胶囊 / `session.switchModel` | 支持随时选择 **Gemini 4 Carbon / Neon / Hydrogen、Orchestrator、Claude Opus 5.5 / Sonnet 5.5** 及 **Low / Medium / High / Extra** 思考深度档位：既可用于新建对话，也可在现有会话中**一键携当前对话链接、近期摘要与关联产物无缝切换模型续聊** |
| **竖屏触控伴侣端 PWA** | `/m`（支持添加到主屏幕全屏运行） | 专为 iOS Safari / Android Chrome 打磨：边缘右滑呼出会话抽屉、锁屏唤醒秒重连、思考链折叠卡、`update_steps` 实时进度清单、工具输出查看、工作区源码安全预览、Artifact 阅读与 `/plan` 一键批准 |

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
      └── 移动数据面 (默认端口 6879, LAN / Tailscale / Cloudflare HTTPS 隧道)
           ├── GET  /pair & POST /api/pair/claim (扫码与 6 位 PIN 配对)
           ├── GET  /m/* (零构建竖屏触控 PWA 伴侣端)
           └── WS   /ws  (已鉴权 JSON-RPC 2.0 双向多路复用通道)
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
