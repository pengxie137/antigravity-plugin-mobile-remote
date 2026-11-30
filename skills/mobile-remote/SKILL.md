---
name: mobile-remote
description: Manage and pair mobile phones or remote browsers with Google Antigravity over Wi-Fi LAN, Tailscale, or Cloudflare Quick/Named Tunnels. Use when the user wants to control Antigravity from their phone, generate a pairing QR code or PIN, enable a public tunnel, check or revoke paired devices, or configure remote conversation visibility.
---

# Antigravity Mobile Remote (`mobile-remote`)

`mobile-remote` provides scan-to-pair phone access for Google Antigravity without requiring `antigravity.google.com` cloud sign-in on mobile devices.

## Available MCP Tools (`mobile-remote_remote`)

1. **`open_mobile_remote` (UI Panel + Status)**:
   - Opens the interactive **Mobile Remote** panel in Antigravity's Side Pane (or inline card), showing the live QR code, 6-digit PIN, LAN/Tunnel URLs, and paired devices.
   - Always call this first when the user asks to "打开手机远程访问" or "生成配对二维码".
2. **`remote_pair_offer`**:
   - Mints or refreshes a short-lived pairing QR link + 6-digit PIN (`ttlSec`, optional `bindMode`: `"lan"` | `"loopback"`).
3. **`remote_tunnel`**:
   - Starts or stops a public tunnel (`action`: `"start"` | `"stop"` | `"status"`, `mode`: `"quick"` | `"named"` | `"custom"`, `token`, `publicUrl`).
4. **`remote_devices`**:
   - Lists paired mobile devices (`action`: `"list"`), renames a device (`"rename"`), revokes a device (`"revoke"`), or disconnects all devices immediately (`"stop_all"`).
5. **`remote_policy`**:
   - Configures mobile access policy (`accessMode`: `"interactive"` | `"readonly"`, `visibilityMode`: `"all"` | `"allowlist"`, `allowedProjects`, `allowedConversations`).
