# antigravity-plugin-mobile-remote

[中文](./README.md) | English

A **zero-dependency** scan-to-pair mobile remote access plugin for **Google Antigravity**. Pair your iPhone or Android phone over **Wi-Fi LAN, Tailscale, or one-click Cloudflare Quick / Named Tunnels** via QR code or a 6-digit PIN — without requiring `antigravity.google.com` cloud sign-in or account-level Remote Control feature flags.

---

## Highlights

| Area | MCP Tool / Surface | Description |
| --- | --- | --- |
| **Native In-IDE Panel** | `open_mobile_remote` (Left Sidebar & Side Pane `+` -> **手机远程**) | Built on SEP-1865 MCP Apps (`ui://mobile-remote/panel.html`): renders a crisp vector QR code, 6-digit PIN countdown, LAN/Tailscale interface selector, tunnel controls, live device list, and policy switches |
| **QR & 6-Digit PIN Pairing** | `remote_pair_offer` | Single active time-boxed offer (refreshing immediately invalidates older links while allowing camera-preview-to-browser handoff within the TTL window) + per-IP brute-force rate limiting (8 attempts/min) |
| **Public Tunnel & Self-Healing** | `remote_tunnel` | Accountless **Dual-Provider Quick Tunnel** (`Cloudflare Quick` HTTP/2 with edge-registration verification and automatic instant failover to native OpenSSH `localhost.run` on `HTTP 429` rate limits), **Cloudflare Named Tunnel** (`--token` for permanent hostnames across restarts), and custom reverse-proxy URLs, backed by log-based zombie tunnel healing, exponential backoff, and single-instance gateway locking |
| **Device Management** | `remote_devices` | Stores only `SHA-256(deviceToken)` on disk (`0600` atomic writes), infers friendly device names from User-Agent, and supports per-device rename, revocation, or instant `stop_all` WebSocket cutoff |
| **Access & Visibility Policy** | `remote_policy` | Switch between **Interactive** and **Read-Only Observer** modes, and scope visibility to **All Conversations** or an explicit **Project / Conversation Allowlist** |
| **AGY Studio Bridge & 3-Pool Quota** | Mobile Studio Sheet / `telemetry.get` · `studio.overview` · `session.compact` | Read-only bridge to **AGY Studio (`v2.6.0`)** via Named Pipe / Unix Socket IPC with automatic disk-sync & standalone fallback: live 3-capsule bar (**Model + Effort**, **SVG Context Ring**, **`tok/s · TTFT`**) + 2-tab monitor featuring **Cached / Uncached / Free** context breakdown, one-tap **`⤬ Compact`**, 20-segment **Gemini · Claude/GPT · Codex (5h & Weekly)** 3-pool quota bars, **Auto-Compact / Opus Gate / Autonomy** status, **Task Lineage Milestones & Anchors**, and **Git Worktrees** |
| **Model Switcher & `studio-prefs` Sync** | Mobile Model Capsule / `models.list` · `session.switchModel` | Automatically syncs AGY Studio `studio-prefs.json` (`hiddenModels` and `defaultTierByFamily`) into both the model switcher and New Chat picker; pick **Gemini 4 Carbon / Neon / Hydrogen, Orchestrator, Claude Opus 5.5 / Sonnet 5.5** across **Low / Medium / High / Extra** reasoning effort tiers with seamless mid-session context-carryover switching |
| **Mobile Git Status & Colorized Diff** | Topbar `🔀` & Drawer / `project.gitStatus` · `project.gitDiff` | Inspect current branch, ahead/behind counts, and color-coded changed files (`M` / `A` / `D` / `?` / `R`); tap any file to view a line-by-line colorized diff (`+` / `-` / `@@`) with one-tap copy, refresh, and strict symlink/path-traversal sandboxing |
| **Hardened WS, Idempotency & Wake Recovery** | `ws-codec.mjs` · `gateway.mjs` · `network-tunnel.mjs` | WebSocket **Origin validation (CSWSH protection)**, mandatory RFC 6455 client-frame masking, and loopback-only `X-Forwarded-For` trust; `clientMsgId` idempotency across `session.send` / `create` / `compact` / `switchModel`; `sinceSeq` ring-buffer event replay on reconnect; and clock-jump sleep-wake tunnel auto-recovery |
| **Portrait-Touch Mobile PWA** | `/m` (Installable to Home Screen) | Edge-swipe conversation drawer, instant wake-from-sleep reconnect, collapsible thinking blocks, live `update_steps` checklists, expandable tool outputs, sandboxed workspace code viewer, Markdown Artifact reader, and one-tap `/plan` approval |

---

## What's New in v0.4.0

- **AGY Studio (`v2.6.0`) Read-Only IPC & State Bridge**: Connects to local AGY Studio over Named Pipe / Unix Socket (with disk-state fallback) to expose **3-pool Gemini / Claude / Codex** quota, **`studio-prefs` model filtering & default-tier sync**, **Task Lineage milestones & session anchors (`user_veto`, `verified_dead_end`, `quant_anchor`)**, **Git Worktrees**, and **Opus Gate / Auto-Compact / Autonomy** live status.
- **Mobile Git Status & Colorized Diff Viewer**: Live changed-file counter in the topbar opening a full-sheet branch, file-status, and colorized line-by-line diff viewer with copy & refresh actions.
- **Security Hardening & Reliability**: CSWSH Origin enforcement, strict WS client masking, trusted-proxy XFF rate-limit keying, `clientMsgId` write idempotency + `sinceSeq` event replay on WS reconnect, and sleep-wake tunnel recovery.

---

## Quick Start

### Prerequisites

- **Google Antigravity** (App, IDE, or CLI)
- **Node.js >= 22.0.0** (zero external npm dependencies)

### Install

```bash
git clone https://github.com/pengxie137/antigravity-plugin-mobile-remote.git
cd antigravity-plugin-mobile-remote
node scripts/install.mjs
```

This installs the plugin bundle into `~/.gemini/config/plugins/mobile-remote` (`%USERPROFILE%\.gemini\config\plugins\mobile-remote` on Windows).

To uninstall:

```bash
node scripts/install.mjs --uninstall
```

---

## Usage

1. **Open the Desktop Pairing Panel**:
   - Open **手机远程** from Antigravity's right Side Pane `+` menu or left navigation bar, or simply ask Antigravity in chat: `"打开手机远程访问面板并生成配对二维码"`.
2. **Connect Over Wi-Fi LAN / Tailscale**:
   - Scan the QR code directly with your phone camera, or open the displayed LAN URL and enter the 6-digit PIN.
3. **Connect Over 4G / 5G Public Network**:
   - Click **🚀 开启公网隧道** in the panel to start an accountless Cloudflare Quick Tunnel (or configure a Cloudflare Named Tunnel token for a permanent domain that persists across restarts).

---

## Testing & Privacy Audit

```bash
npm test
npm run audit:privacy
```

---

## License

[MIT](./LICENSE)
