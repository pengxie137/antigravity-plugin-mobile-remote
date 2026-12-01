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
| **Context & Dual-Pool Quota Monitor** | Mobile Capsule Strip / `telemetry.get` & `session.compact` | Live 3-capsule status bar (**Model + Effort**, **SVG Context Ring `used / 512k`**, **`tok/s · TTFT`**) + expandable sheet with **Cached / Uncached / Free** breakdown, Prompt Cache hit rate, `Think · Resp` output split, one-tap **`⤬ Compact`**, and 20-segment **Gemini & Claude/GPT (5h & Weekly)** quota bars with elapsed-time pace markers |
| **Model & Effort Switcher** | Mobile Model Capsule / `session.switchModel` | Pick **Gemini 4 Carbon / Neon / Hydrogen, Orchestrator, Claude Opus 5.5 / Sonnet 5.5** across **Low / Medium / High / Extra** reasoning effort tiers — both for new tasks and seamless mid-session context-carryover model switching |
| **Portrait-Touch Mobile PWA** | `/m` (Installable to Home Screen) | Edge-swipe conversation drawer, instant wake-from-sleep reconnect, collapsible thinking blocks, live `update_steps` checklists, expandable tool outputs, sandboxed workspace code viewer, Markdown Artifact reader, and one-tap `/plan` approval |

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
