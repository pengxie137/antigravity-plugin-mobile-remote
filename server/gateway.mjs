#!/usr/bin/env node
// gateway.mjs: Dual-plane Antigravity Mobile Remote Gateway
// - Admin Plane (127.0.0.1:<adminPort>): loopback-only management API authenticated with x-agy-admin-secret
// - Mobile Data Plane (<bindHost>:<dataPort>, default 0.0.0.0:6879): QR/PIN pairing, mobile PWA (/m),
//   sandboxed artifact media reader, and authenticated JSON-RPC WebSocket (/ws).

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AntigravityUpstream, TranscriptHub } from './agy-upstream.mjs';
import { TunnelManager, listLanCandidates } from './network-tunnel.mjs';
import { PairingStore, buildDeviceCookie } from './pairing-store.mjs';
import {
  ensurePrivateDir,
  parseCliFlag,
  readJsonSafe,
  resolveSharedRuntimeDir,
  resolveStateDir,
  writeAtomicJson,
} from './paths.mjs';
import { renderQrSvg } from './qr-svg.mjs';
import { StudioBridgeClient } from './studio-bridge-client.mjs';
import { upgradeToWebSocket } from './ws-codec.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_MOBILE_DIR = path.resolve(__dirname, '..', 'web', 'mobile');
const ASSETS_DIR = path.resolve(__dirname, '..', 'assets');
const DEFAULT_DATA_PORT = 6879;
const WRITE_RPC_METHODS = new Set([
  'session.send',
  'session.create',
  'session.compact',
  'session.switchModel',
  'session.update',
]);
const WRITE_RATE_LIMIT = 20;
const WRITE_RATE_WINDOW_MS = 60_000;
const WRITE_IDEMPOTENCY_TTL_MS = 60_000;
const SEQUENCED_TRANSCRIPT_EVENTS = new Set(['session.delta', 'session.state', 'artifact.updated']);
const EVENT_RING_BUFFER_MAX = 256;

const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

function sendHtml(res, status, html, extraHeaders = {}) {
  const body = Buffer.from(String(html), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    ...extraHeaders,
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 65536) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (total === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks, total).toString('utf8')));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function isLoopbackAddress(addr = '') {
  const s = String(addr || '').trim().toLowerCase();
  return s === '127.0.0.1' || s === '::1' || s === '::ffff:127.0.0.1';
}

function isTrustedProxyAddress(addr = '') {
  return isLoopbackAddress(addr);
}

export function clientIpOf(req, { trustCfHeader = true } = {}) {
  const remote = req?.socket?.remoteAddress || '';
  if (isTrustedProxyAddress(remote)) {
    if (trustCfHeader) {
      const cf = req?.headers?.['cf-connecting-ip'];
      if (typeof cf === 'string' && cf.trim()) return cf.trim();
    }
    const xff = req?.headers?.['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim();
  }
  return remote || 'unknown';
}

export function safeSecretEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isHttpsRequest(req) {
  const proto = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
  return proto === 'https' || Boolean(req.socket?.encrypted);
}

function renderPairHandoffHtml({ deviceToken = '', ok = true, message = '' }) {
  if (!ok) {
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>配对链接已失效</title>
<style>body{margin:0;min-height:100dvh;display:grid;place-items:center;background:#0b1120;color:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;padding:24px;box-sizing:border-box}.card{max-width:380px;width:100%;background:#131c31;border:1px solid rgba(148,163,184,.2);border-radius:20px;padding:28px 24px;text-align:center}h1{font-size:20px;margin:0 0 10px}p{color:#94a3b8;font-size:14px;line-height:1.6;margin:0 0 22px}a{display:inline-block;padding:12px 22px;background:#3b82f6;color:#fff;text-decoration:none;border-radius:12px;font-weight:600}</style></head>
<body><div class="card"><h1>⚠️ 配对链接无效或已过期</h1><p>${message || '请在电脑端 Antigravity 面板刷新二维码，或直接输入 6 位数字配对码。'}</p><a href="/m">前往输入 6 位 PIN 配对码</a></div></body></html>`;
  }

  const safeTokJson = JSON.stringify(String(deviceToken || ''));
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>正在进入 Antigravity Mobile...</title>
<style>body{margin:0;min-height:100dvh;display:grid;place-items:center;background:#0b1120;color:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}</style></head>
<body><div style="text-align:center"><div style="font-size:16px;font-weight:600;margin-bottom:8px">✅ 设备配对成功</div><div style="font-size:13px;color:#94a3b8">正在连接工作台...</div></div>
<script>
(function(){
  try {
    var tok = ${safeTokJson};
    if (tok) localStorage.setItem('agy_device_token', tok);
  } catch (e) {}
  location.replace('/m');
})();
</script></body></html>`;
}

export class MobileRemoteGateway {
  constructor({
    stateDir = resolveStateDir(),
    sharedRuntimeDir = resolveSharedRuntimeDir(),
    dataPort = DEFAULT_DATA_PORT,
    bindMode = null, // 'lan' | 'loopback'
    adminPort = 0,
    upstream = null,
    tunnelManager = null,
    studioBridge = null,
  } = {}) {
    this.stateDir = ensurePrivateDir(stateDir);
    this.sharedRuntimeDir = ensurePrivateDir(sharedRuntimeDir);
    this.settingsFile = path.join(this.stateDir, 'gateway-settings.json');
    const savedSettings = readJsonSafe(this.settingsFile, {}) || {};

    this.configuredDataPort = Number(dataPort ?? savedSettings.dataPort ?? DEFAULT_DATA_PORT);
    this.dataPort = this.configuredDataPort;
    this.bindMode = bindMode || savedSettings.bindMode || 'lan';
    this.preferredLanIp = savedSettings.preferredLanIp || '';
    this.adminPort = Number(adminPort || 0);
    this.adminSecret = crypto.randomBytes(24).toString('hex');

    this.pairing = new PairingStore({ stateDir: this.stateDir });
    this.upstream = upstream || new AntigravityUpstream({ sharedRuntimeDir: this.sharedRuntimeDir });
    this.transcriptHub = new TranscriptHub(this.upstream);
    this.studioBridge =
      studioBridge ||
      new StudioBridgeClient({
        getAppDataDir: () => this.upstream.getRuntimeInfo().appDataDir,
      });
    this.tunnel = tunnelManager || new TunnelManager({ stateDir: this.stateDir });
    this.tunnel.on('change', (snap) => {
      if (snap.phase === 'running' && snap.publicUrl && !this.pairing.getActiveOffer()) {
        this.pairing.issueOffer();
      }
    });

    this.adminServer = null;
    this.dataServer = null;
    this.dataState = { listening: false, host: '', port: 0, error: '' };
    this.wsClients = new Set(); // Set<{ ws, deviceId }>
    this.writeRateWindows = new Map(); // deviceId -> number[]
    this.writeIdempotencyCache = new Map(); // `${deviceId}\0${method}\0${clientMsgId}` -> { promise, expiresAt }
    this.eventSeq = 0;
    this.eventRingBuffer = []; // Array<{ seq, conversationId, event, data }>
    this._installTranscriptEventSequencer();
  }

  _installTranscriptEventSequencer() {
    const hub = this.transcriptHub;
    const origBroadcast = hub._broadcast.bind(hub);
    hub._broadcast = (entry, eventName, data) => {
      let payload = data;
      if (SEQUENCED_TRANSCRIPT_EVENTS.has(eventName) && data && typeof data === 'object') {
        const seq = ++this.eventSeq;
        payload = { ...data, seq };
        this._recordSequencedEvent(
          seq,
          String(data.conversationId || entry?.conversationId || ''),
          eventName,
          payload
        );
      }
      return origBroadcast(entry, eventName, payload);
    };
  }

  _recordSequencedEvent(seq, conversationId, event, data) {
    this.eventRingBuffer.push({ seq, conversationId, event, data });
    if (this.eventRingBuffer.length > EVENT_RING_BUFFER_MAX) {
      this.eventRingBuffer.splice(0, this.eventRingBuffer.length - EVENT_RING_BUFFER_MAX);
    }
  }

  _saveSettings() {
    writeAtomicJson(this.settingsFile, {
      bindMode: this.bindMode,
      dataPort: this.configuredDataPort || DEFAULT_DATA_PORT,
      preferredLanIp: this.preferredLanIp,
      updatedAt: Date.now(),
    });
  }

  _reapPriorGatewayInstance() {
    const dirs = [this.stateDir, this.sharedRuntimeDir];
    const seenPids = new Set();
    let reapedAny = false;
    for (const dir of dirs) {
      const ep = readJsonSafe(path.join(dir, 'gateway-endpoint.json'), null);
      const pid = Number(ep?.pid || 0);
      if (!pid || pid === process.pid || seenPids.has(pid)) continue;
      // Only reap if it shares the exact same stateDir
      if (ep?.stateDir && path.resolve(ep.stateDir) !== path.resolve(this.stateDir)) continue;
      seenPids.add(pid);
      try {
        if (process.platform === 'win32') {
          const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
            timeout: 2000,
          });
          if (/\bnode(?:\.exe)?\b/i.test(out)) {
            process.kill(pid);
            reapedAny = true;
          }
        } else {
          const out = execFileSync('ps', ['-p', String(pid), '-o', 'comm='], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
            timeout: 2000,
          });
          if (/\bnode\b/i.test(out)) {
            process.kill(pid, 'SIGTERM');
            reapedAny = true;
          }
        }
      } catch {}
    }
    return reapedAny;
  }

  async start({ restoreTunnel = true } = {}) {
    if (this._reapPriorGatewayInstance()) {
      await new Promise((r) => setTimeout(r, 400));
    }
    await this._startAdminServer();
    await this._startDataServer(this.bindMode, this.dataPort);
    this._writeEndpointDiscovery();
    if (restoreTunnel && this.dataState.port) {
      this.tunnel.restoreIfSaved(this.dataState.port).catch(() => {});
    }
    return this.getAdminStatus();
  }

  _writeEndpointDiscovery() {
    const info = {
      pid: process.pid,
      adminPort: this.adminServer?.address()?.port || 0,
      adminSecret: this.adminSecret,
      dataPort: this.dataState.port,
      bindMode: this.bindMode,
      stateDir: this.stateDir,
      startedAt: Date.now(),
    };
    writeAtomicJson(path.join(this.stateDir, 'gateway-endpoint.json'), info);
    if (path.resolve(this.sharedRuntimeDir) !== path.resolve(this.stateDir)) {
      writeAtomicJson(path.join(this.sharedRuntimeDir, 'gateway-endpoint.json'), info);
    }
  }

  async _startAdminServer() {
    this.adminServer = http.createServer((req, res) => this._handleAdminHttp(req, res));
    await new Promise((resolve, reject) => {
      this.adminServer.once('error', reject);
      this.adminServer.listen(this.adminPort, '127.0.0.1', () => resolve());
    });
    this.adminPort = this.adminServer.address().port;
  }

  async _startDataServer(bindMode, preferredPort) {
    await this._stopDataServer();
    this.bindMode = bindMode === 'loopback' ? 'loopback' : 'lan';
    const host = this.bindMode === 'lan' ? '0.0.0.0' : '127.0.0.1';

    const tryListen = (portToTry) =>
      new Promise((resolve, reject) => {
        const srv = http.createServer((req, res) => this._handleDataHttp(req, res));
        srv.on('upgrade', (req, socket, head) => this._handleDataUpgrade(req, socket, head));
        srv.once('error', (err) => {
          try {
            srv.close();
          } catch {}
          reject(err);
        });
        srv.listen(portToTry, host, () => resolve(srv));
      });

    try {
      this.dataServer = await tryListen(preferredPort);
    } catch (err) {
      if (err?.code === 'EADDRINUSE' && preferredPort !== 0) {
        await new Promise((r) => setTimeout(r, 300));
        try {
          this.dataServer = await tryListen(preferredPort);
        } catch (err2) {
          if (err2?.code === 'EADDRINUSE') {
            this.dataServer = await tryListen(0);
          } else {
            this.dataState = { listening: false, host, port: 0, error: err2.message };
            return;
          }
        }
      } else {
        this.dataState = { listening: false, host, port: 0, error: err.message };
        return;
      }
    }

    const actualPort = this.dataServer.address().port;
    this.dataPort = actualPort;
    this.dataState = { listening: true, host, port: actualPort, error: '' };
    this._saveSettings();
    this._writeEndpointDiscovery();
  }

  async _stopDataServer() {
    for (const c of this.wsClients) {
      this.transcriptHub.unsubscribeAllForClient(c.ws);
      c.ws.terminate();
    }
    this.wsClients.clear();
    if (this.dataServer) {
      const srv = this.dataServer;
      this.dataServer = null;
      await new Promise((resolve) => {
        srv.close(() => resolve());
        srv.closeAllConnections?.();
      });
    }
    this.dataState = { listening: false, host: '', port: 0, error: '' };
  }

  _disconnectDeviceSockets(deviceId = null) {
    for (const item of [...this.wsClients]) {
      if (!deviceId || item.deviceId === deviceId) {
        this.transcriptHub.unsubscribeAllForClient(item.ws);
        item.ws.sendJson({ t: 'evt', e: 'auth.revoked', d: { reason: 'revoked_by_desktop' } });
        item.ws.close(4001, 'Session revoked');
        this.wsClients.delete(item);
      }
    }
  }

  broadcastToAllPhones(eventName, data) {
    for (const item of this.wsClients) {
      item.ws.sendJson({ t: 'evt', e: eventName, d: data });
    }
  }

  buildUrlsSnapshot() {
    const port = this.dataState.port || this.dataPort;
    const lanCandidates = listLanCandidates();
    const chosenLan =
      lanCandidates.find((c) => c.address === this.preferredLanIp)?.address ||
      lanCandidates[0]?.address ||
      '';

    const loopbackBase = port ? `http://127.0.0.1:${port}` : '';
    const lanBase = this.bindMode === 'lan' && chosenLan && port ? `http://${chosenLan}:${port}` : '';
    const tunnelSnap = this.tunnel.snapshot();
    const publicBase = tunnelSnap.phase === 'running' && tunnelSnap.publicUrl ? tunnelSnap.publicUrl : '';

    const preferredBase = publicBase || lanBase || loopbackBase;
    const offer = this.pairing.getActiveOffer();
    const pairUrl = offer && preferredBase ? `${preferredBase}/pair?t=${encodeURIComponent(offer.token)}` : '';
    const qrSvg = pairUrl ? renderQrSvg(pairUrl, { pixelSize: 220 }) : '';

    return {
      bindMode: this.bindMode,
      listening: this.dataState.listening,
      port,
      error: this.dataState.error || undefined,
      lanCandidates,
      selectedLanIp: chosenLan || undefined,
      loopbackUrl: loopbackBase ? `${loopbackBase}/m` : undefined,
      lanUrl: lanBase ? `${lanBase}/m` : undefined,
      publicUrl: publicBase ? `${publicBase}/m` : undefined,
      preferredBaseUrl: preferredBase || undefined,
      pairUrl: pairUrl || undefined,
      qrSvg: qrSvg || undefined,
      offer: offer
        ? {
            id: offer.id,
            pin: offer.pin,
            issuedAt: offer.issuedAt,
            expiresAt: offer.expiresAt,
          }
        : null,
    };
  }

  async getAdminStatus() {
    const health = await this.upstream.checkHealth();
    return {
      ok: true,
      pid: process.pid,
      network: this.buildUrlsSnapshot(),
      tunnel: this.tunnel.snapshot(),
      devices: this.pairing.listDevicesSnapshot(),
      policy: this.pairing.getPolicy(),
      upstream: health,
    };
  }

  // ---------- Plane 1: Loopback Admin HTTP ----------

  async _handleAdminHttp(req, res) {
    if (!isLoopbackAddress(req.socket?.remoteAddress)) {
      return sendJson(res, 403, { ok: false, error: 'Admin API is loopback-only' });
    }
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname === '/healthz') {
      return sendJson(res, 200, { ok: true, pid: process.pid, dataPort: this.dataState.port });
    }

    const secret = String(req.headers['x-agy-admin-secret'] || '');
    if (!safeSecretEquals(secret, this.adminSecret)) {
      return sendJson(res, 401, { ok: false, error: 'Unauthorized admin request' });
    }

    try {
      if (req.method === 'GET' && url.pathname === '/api/admin/status') {
        return sendJson(res, 200, await this.getAdminStatus());
      }

      const body = req.method === 'POST' ? await readJsonBody(req) : {};

      if (req.method === 'POST' && url.pathname === '/api/admin/offer') {
        if (body.bindMode && body.bindMode !== this.bindMode) {
          await this._startDataServer(body.bindMode, this.dataPort);
        }
        if (typeof body.preferredLanIp === 'string') {
          this.preferredLanIp = body.preferredLanIp.trim();
          this._saveSettings();
        }
        const ttlMs = body.ttlSec ? Number(body.ttlSec) * 1000 : undefined;
        this.pairing.issueOffer({ ttlMs });
        return sendJson(res, 200, await this.getAdminStatus());
      }

      if (req.method === 'POST' && url.pathname === '/api/admin/bind') {
        if (typeof body.preferredLanIp === 'string') {
          this.preferredLanIp = body.preferredLanIp.trim();
        }
        const nextPort = body.port ? Number(body.port) : this.dataPort;
        await this._startDataServer(body.bindMode || this.bindMode, nextPort);
        return sendJson(res, 200, await this.getAdminStatus());
      }

      if (req.method === 'POST' && url.pathname === '/api/admin/tunnel') {
        const action = body.action || 'status';
        if (action === 'stop') {
          await this.tunnel.stop({ clearSaved: true });
        } else if (action === 'start') {
          await this.tunnel.start({
            mode: body.mode || 'quick',
            provider: body.provider || 'auto',
            localPort: this.dataState.port || this.dataPort,
            token: body.token || '',
            publicUrl: body.publicUrl || '',
          });
          if (!this.pairing.getActiveOffer()) {
            this.pairing.issueOffer();
          }
        }
        return sendJson(res, 200, await this.getAdminStatus());
      }

      if (req.method === 'POST' && url.pathname === '/api/admin/devices') {
        const action = body.action || 'list';
        if (action === 'rename' && body.deviceId) {
          this.pairing.renameDevice(body.deviceId, body.name || '');
        } else if (action === 'revoke' && body.deviceId) {
          this.pairing.revokeDevice(body.deviceId);
          this._disconnectDeviceSockets(String(body.deviceId));
        } else if (action === 'stop_all') {
          this.pairing.stopAll();
          this._disconnectDeviceSockets(null);
        }
        return sendJson(res, 200, await this.getAdminStatus());
      }

      if (req.method === 'POST' && url.pathname === '/api/admin/policy') {
        this.pairing.updatePolicy(body);
        this.broadcastToAllPhones('policy.updated', this.pairing.getPolicy());
        return sendJson(res, 200, await this.getAdminStatus());
      }

      if (req.method === 'POST' && url.pathname === '/api/admin/hook-event') {
        this.upstream.updateRuntime(body);
        if (body.event === 'Stop' && body.conversationId) {
          await this.transcriptHub.nudgeConversation(body.conversationId);
          this.broadcastToAllPhones('session.turn_complete', {
            conversationId: body.conversationId,
            timestamp: body.timestamp || Date.now(),
          });
        }
        return sendJson(res, 200, { ok: true });
      }

      return sendJson(res, 404, { ok: false, error: 'Unknown admin route' });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message });
    }
  }

  // ---------- Plane 2: Mobile Data HTTP & WebSocket ----------

  async _handleDataHttp(req, res) {
    const url = new URL(req.url || '/', 'http://localhost');
    const pathname = url.pathname;

    // 1. Pre-auth LAN probe endpoint
    if (req.method === 'GET' && pathname === '/api/pair/ping') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store',
      });
      res.end();
      return;
    }

    const tunnelProv = this.tunnel?.snapshot?.()?.provider || '';
    const trustCfHeader = tunnelProv === 'cloudflare' || tunnelProv === 'named';

    // 2. QR Code scan landing route: /pair?t=<token>
    if (req.method === 'GET' && pathname === '/pair') {
      const token = url.searchParams.get('t') || '';
      const result = this.pairing.acceptToken(token, {
        userAgent: req.headers['user-agent'] || '',
        ip: clientIpOf(req, { trustCfHeader }),
      });
      if (!result.ok) {
        return sendHtml(res, 403, renderPairHandoffHtml({ ok: false }));
      }
      const cookie = buildDeviceCookie(result.deviceToken, { secure: isHttpsRequest(req) });
      return sendHtml(res, 200, renderPairHandoffHtml({ ok: true, deviceToken: result.deviceToken }), {
        'Set-Cookie': cookie,
      });
    }

    // 3. 6-digit PIN claim route
    if (req.method === 'POST' && pathname === '/api/pair/claim') {
      try {
        const body = await readJsonBody(req, 4096);
        const result = this.pairing.claimPin(body.pin, {
          userAgent: req.headers['user-agent'] || '',
          ip: clientIpOf(req, { trustCfHeader }),
        });
        if (!result.ok) {
          const status = result.code === 'rate_limited' ? 429 : 403;
          return sendJson(res, status, {
            ok: false,
            code: result.code,
            error:
              result.code === 'rate_limited'
                ? '尝试次数过多，请等待 1 分钟后再试'
                : '6 位配对码无效或已过期，请查看电脑端最新配对码',
          });
        }
        const cookie = buildDeviceCookie(result.deviceToken, { secure: isHttpsRequest(req) });
        return sendJson(
          res,
          200,
          {
            ok: true,
            deviceId: result.deviceId,
            deviceToken: result.deviceToken,
            displayName: result.displayName,
          },
          { 'Set-Cookie': cookie }
        );
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message });
      }
    }

    // 4. Mobile session check & logout
    if (req.method === 'GET' && pathname === '/api/me') {
      const dev = this.pairing.authenticateRequest(req);
      if (!dev) {
        return sendJson(res, 401, { ok: false, paired: false, code: 'unpaired' });
      }
      const health = await this.upstream.checkHealth();
      return sendJson(res, 200, {
        ok: true,
        paired: true,
        device: {
          id: dev.id,
          name: dev.name || undefined,
        },
        policy: this.pairing.getPolicy(),
        upstream: health,
      });
    }

    if (req.method === 'POST' && pathname === '/api/logout') {
      const dev = this.pairing.authenticateRequest(req);
      if (dev) {
        this.pairing.revokeDevice(dev.id);
        this._disconnectDeviceSockets(dev.id);
      }
      return sendJson(
        res,
        200,
        { ok: true },
        { 'Set-Cookie': buildDeviceCookie('', { secure: isHttpsRequest(req), clear: true }) }
      );
    }

    // 5. Authenticated raw artifact reader (for embedded brain images / markdown export)
    if (req.method === 'GET' && pathname === '/api/artifact/raw') {
      const dev = this.pairing.authenticateRequest(req);
      if (!dev) return sendJson(res, 401, { ok: false, code: 'unpaired' });

      const cid = url.searchParams.get('cid') || '';
      const name = url.searchParams.get('name') || '';
      try {
        const conv = await this.upstream.getConversation(cid);
        if (!this.pairing.isConversationVisible(conv)) {
          return sendJson(res, 403, { ok: false, code: 'forbidden' });
        }
      } catch {
        if (this.pairing.getPolicy().visibilityMode === 'allowlist') {
          return sendJson(res, 403, { ok: false, code: 'forbidden' });
        }
      }

      const file = this.upstream.readArtifactSafe(cid, name);
      if (!file) return sendJson(res, 404, { ok: false, error: 'Artifact not found' });

      res.writeHead(200, {
        'Content-Type': file.mime,
        'Content-Length': file.buffer.length,
        'Cache-Control': 'private, max-age=60',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(file.buffer);
      return;
    }

    // 6. Root redirect & Mobile PWA static assets (/m/*)
    if (req.method === 'GET' && (pathname === '/' || pathname === '/m')) {
      return this._serveMobileStatic(res, 'index.html');
    }
    if (req.method === 'GET' && pathname === '/m/logo.svg') {
      return this._serveFileFromDir(res, ASSETS_DIR, 'logo.svg');
    }
    if (req.method === 'GET' && pathname.startsWith('/m/')) {
      const rel = pathname.slice('/m/'.length);
      return this._serveMobileStatic(res, rel);
    }

    return sendJson(res, 404, { ok: false, error: 'Not found' });
  }

  _serveMobileStatic(res, relName) {
    return this._serveFileFromDir(res, WEB_MOBILE_DIR, relName);
  }

  _serveFileFromDir(res, baseDir, relName) {
    const clean = String(relName || '').trim();
    if (!clean || clean.includes('..') || clean.includes('/') || clean.includes('\\')) {
      return sendJson(res, 404, { ok: false, error: 'Not found' });
    }
    const ext = path.extname(clean).toLowerCase();
    const mime = STATIC_MIME[ext];
    if (!mime) return sendJson(res, 404, { ok: false, error: 'Unsupported static asset' });

    const fullPath = path.join(baseDir, clean);
    if (!fs.existsSync(fullPath)) return sendJson(res, 404, { ok: false, error: 'Asset missing' });

    let realFile;
    try {
      const realBase = fs.realpathSync(baseDir);
      const basePrefix = realBase.endsWith(path.sep) ? realBase : realBase + path.sep;
      realFile = fs.realpathSync(fullPath);
      if (!realFile.startsWith(basePrefix)) {
        return sendJson(res, 404, { ok: false, error: 'Not found' });
      }
      if (!fs.statSync(realFile).isFile()) {
        return sendJson(res, 404, { ok: false, error: 'Not found' });
      }
    } catch {
      return sendJson(res, 404, { ok: false, error: 'Not found' });
    }

    const buf = fs.readFileSync(realFile);
    res.writeHead(200, {
      'Content-Type': mime,
      'Content-Length': buf.length,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
    });
    res.end(buf);
  }

  _isAllowedWsOrigin(req) {
    const originHeader = req.headers.origin;
    if (originHeader === undefined || originHeader === '') return true;
    let originUrl;
    try {
      originUrl = new URL(String(originHeader));
    } catch {
      return false;
    }
    if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') {
      return false;
    }
    const reqHost = String(req.headers.host || '').trim().toLowerCase();
    if (reqHost && originUrl.host.toLowerCase() === reqHost) {
      return true;
    }
    if (isLoopbackAddress(req.socket?.remoteAddress)) {
      const fwdHost = String(req.headers['x-forwarded-host'] || '')
        .split(',')[0]
        .trim()
        .toLowerCase();
      if (fwdHost && originUrl.host.toLowerCase() === fwdHost) {
        return true;
      }
    }
    const publicUrl = this.tunnel?.snapshot?.()?.publicUrl;
    if (publicUrl) {
      try {
        if (new URL(publicUrl).origin.toLowerCase() === originUrl.origin.toLowerCase()) {
          return true;
        }
      } catch {}
    }
    return false;
  }

  _handleDataUpgrade(req, socket, head) {
    const url = new URL(req.url || '/', 'http://localhost');
    if (url.pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    if (!this._isAllowedWsOrigin(req)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n', () => socket.destroy());
      return;
    }

    const dev = this.pairing.authenticateRequest(req);
    if (!dev) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const ws = upgradeToWebSocket(req, socket, head);
    if (!ws) return;

    const clientEntry = { ws, deviceId: dev.id };
    this.wsClients.add(clientEntry);
    this.pairing.markSocketConnected(dev.id, +1);

    ws.sendJson({
      t: 'evt',
      e: 'hello',
      d: {
        deviceId: dev.id,
        policy: this.pairing.getPolicy(),
        serverTime: Date.now(),
      },
    });

    ws.on('message', (rawText, isBinary) => {
      if (isBinary) return;
      this._handleWsRpc(clientEntry, rawText);
    });

    ws.on('close', () => {
      this.wsClients.delete(clientEntry);
      this.pairing.markSocketConnected(dev.id, -1);
      this.transcriptHub.unsubscribeAllForClient(ws);
    });
  }

  async _handleWsRpc(clientEntry, rawText) {
    const { ws, deviceId } = clientEntry;
    if (!this.pairing.devices.has(deviceId)) {
      ws.close(4001, 'Session revoked');
      return;
    }
    const dev = this.pairing.devices.get(deviceId);
    dev.lastSeenAt = Date.now();

    let msg;
    try {
      msg = JSON.parse(rawText);
    } catch {
      return;
    }
    if (!msg || msg.t !== 'req' || msg.id === undefined) return;

    const id = msg.id;
    const method = String(msg.m || '');
    const params = msg.p && typeof msg.p === 'object' ? msg.p : {};

    try {
      const result = WRITE_RPC_METHODS.has(method)
        ? await this._executeWriteRpc(ws, deviceId, method, params)
        : await this._dispatchMobileMethod(ws, deviceId, method, params);
      ws.sendJson({ t: 'res', id, ok: true, r: result });
    } catch (err) {
      ws.sendJson({
        t: 'res',
        id,
        ok: false,
        e: { code: err.code || 'rpc_error', msg: err.message || '请求失败' },
      });
    }
  }

  _checkAndRecordWriteRate(deviceId) {
    const now = Date.now();
    const cutoff = now - WRITE_RATE_WINDOW_MS;
    const timestamps = (this.writeRateWindows.get(deviceId) || []).filter((ts) => ts > cutoff);
    if (timestamps.length >= WRITE_RATE_LIMIT) {
      this.writeRateWindows.set(deviceId, timestamps);
      const err = new Error('操作过于频繁，请稍后再试');
      err.code = 'rate_limited';
      throw err;
    }
    timestamps.push(now);
    this.writeRateWindows.set(deviceId, timestamps);
  }

  _sweepWriteIdempotencyCache(now = Date.now()) {
    for (const [key, entry] of this.writeIdempotencyCache.entries()) {
      if (entry.expiresAt <= now) {
        this.writeIdempotencyCache.delete(key);
      }
    }
    if (this.writeIdempotencyCache.size > 512) {
      const excess = this.writeIdempotencyCache.size - 512;
      let i = 0;
      for (const key of this.writeIdempotencyCache.keys()) {
        this.writeIdempotencyCache.delete(key);
        if (++i >= excess) break;
      }
    }
  }

  async _executeWriteRpc(ws, deviceId, method, params) {
    const now = Date.now();
    const rawMsgId = typeof params.clientMsgId === 'string' ? params.clientMsgId.trim() : '';
    const clientMsgId = rawMsgId.length > 0 && rawMsgId.length <= 128 ? rawMsgId : '';
    const idemKey = clientMsgId ? `${deviceId}\0${method}\0${clientMsgId}` : '';

    if (idemKey) {
      const cached = this.writeIdempotencyCache.get(idemKey);
      if (cached) {
        if (cached.expiresAt > now) {
          return await cached.promise;
        }
        this.writeIdempotencyCache.delete(idemKey);
      }
    }

    this._checkAndRecordWriteRate(deviceId);

    const execPromise = Promise.resolve().then(() => this._dispatchMobileMethod(ws, deviceId, method, params));
    if (idemKey) {
      this._sweepWriteIdempotencyCache(now);
      const entry = { promise: execPromise, expiresAt: now + WRITE_IDEMPOTENCY_TTL_MS };
      this.writeIdempotencyCache.set(idemKey, entry);
      execPromise.then(
        () => {
          if (this.writeIdempotencyCache.get(idemKey) === entry) {
            entry.expiresAt = Date.now() + WRITE_IDEMPOTENCY_TTL_MS;
          }
        },
        () => {
          if (this.writeIdempotencyCache.get(idemKey) === entry) {
            this.writeIdempotencyCache.delete(idemKey);
          }
        }
      );
    }

    return await execPromise;
  }

  async _resolveProjectContext(conversationId) {
    const cid = String(conversationId || '').trim();
    const rt = this.upstream.getRuntimeInfo();
    const isAllowlist = this.pairing.getPolicy().visibilityMode === 'allowlist';
    let conv = null;

    if (cid) {
      conv = await this.upstream.getConversation(cid);
      if (!this.pairing.isConversationVisible(conv)) {
        const e = new Error('该对话未对移动设备开放');
        e.code = 'forbidden';
        throw e;
      }
    } else if (isAllowlist) {
      const e = new Error('该对话未对移动设备开放');
      e.code = 'forbidden';
      throw e;
    }

    let projectCwd =
      conv?.projectCwd ||
      (conv?.projectId ? rt.projects?.[conv.projectId]?.cwd : '') ||
      '';
    let fallbackProjectName = '';

    if (!projectCwd && !isAllowlist) {
      const firstProj = Object.values(rt.projects || {}).find((p) => p?.cwd);
      if (firstProj) {
        projectCwd = firstProj.cwd;
        fallbackProjectName = firstProj.name || '';
      }
    }

    const projectName =
      conv?.projectName ||
      fallbackProjectName ||
      (projectCwd ? path.basename(projectCwd) : '');

    return { conv, projectCwd, projectName };
  }

  async _dispatchMobileMethod(ws, deviceId, method, params) {
    switch (method) {
      case 'ping':
        return { pong: Date.now() };

      case 'status.get': {
        const health = await this.upstream.checkHealth();
        return {
          policy: this.pairing.getPolicy(),
          upstream: health,
        };
      }

      case 'session.list': {
        const { conversations, source } = await this.upstream.listConversations({
          pageSize: params.pageSize || 60,
          includeArchived: Boolean(params.includeArchived),
          projectId: params.projectId || '',
          query: params.query || '',
        });
        return {
          conversations: conversations.filter((c) => this.pairing.isConversationVisible(c)),
          source,
        };
      }

      case 'session.get': {
        const cid = String(params.conversationId || '');
        const conv = await this.upstream.getConversation(cid);
        if (!this.pairing.isConversationVisible(conv)) {
          const e = new Error('该对话未对移动设备开放');
          e.code = 'forbidden';
          throw e;
        }
        const transcript = this.upstream.readTranscriptEntries(cid, {
          limit: params.limit || 80,
          beforeStep: params.beforeStep,
        });
        const artifacts = this.upstream.listArtifacts(cid);
        if (params.subscribe !== false && (params.beforeStep === undefined || params.beforeStep === null)) {
          this.transcriptHub.subscribe(cid, ws, transcript.byteLength);
        }
        return {
          conversation: conv,
          ...transcript,
          artifacts,
          telemetry: this.upstream.getConversationTelemetry(cid),
          latestSeq: this.eventSeq,
        };
      }

      case 'telemetry.get': {
        const cid = String(params.conversationId || '');
        if (cid) {
          const conv = await this.upstream.getConversation(cid);
          if (!this.pairing.isConversationVisible(conv)) {
            const e = new Error('该对话未对移动设备开放');
            e.code = 'forbidden';
            throw e;
          }
        }
        return this.upstream.getQuotaAndModels(cid);
      }

      case 'models.list': {
        return this.upstream.getQuotaAndModels('').models;
      }

      case 'session.compact': {
        if (!this.pairing.canWrite()) {
          const e = new Error('当前处于只读观察模式，桌面端已禁止执行上下文压缩');
          e.code = 'readonly';
          throw e;
        }
        const cid = String(params.conversationId || '');
        const conv = await this.upstream.getConversation(cid);
        if (!this.pairing.isConversationVisible(conv)) {
          const e = new Error('该对话未对移动设备开放');
          e.code = 'forbidden';
          throw e;
        }
        const res = await this.upstream.compactConversation(cid, params.instructions || '');
        this.pairing.audit('session_compact', { deviceId, conversationId: cid });
        setTimeout(() => this.transcriptHub.nudgeConversation(cid), 350).unref?.();
        return res;
      }

      case 'session.switchModel': {
        if (!this.pairing.canWrite()) {
          const e = new Error('当前处于只读观察模式，桌面端已禁止切换模型');
          e.code = 'readonly';
          throw e;
        }
        const cid = String(params.conversationId || '');
        if (cid) {
          const conv = await this.upstream.getConversation(cid);
          if (!this.pairing.isConversationVisible(conv)) {
            const e = new Error('该对话未对移动设备开放');
            e.code = 'forbidden';
            throw e;
          }
        }
        const res = await this.upstream.switchConversationModel({
          conversationId: cid,
          model: params.model || '',
          prompt: params.prompt || '',
          title: params.title || '',
        });
        if (res.conversation?.id && this.pairing.getPolicy().visibilityMode === 'allowlist') {
          const cur = this.pairing.getPolicy();
          this.pairing.updatePolicy({
            allowedConversations: [...cur.allowedConversations, res.conversation.id],
          });
        }
        this.pairing.audit('session_switch_model', {
          deviceId,
          fromConversationId: cid,
          toConversationId: res.conversation?.id || '',
          model: String(params.model || ''),
        });
        if (res.conversation?.id) {
          this.transcriptHub.subscribe(res.conversation.id, ws, 0);
        }
        return res;
      }

      case 'session.subscribe': {
        const cid = String(params.conversationId || '');
        const conv = await this.upstream.getConversation(cid);
        if (!this.pairing.isConversationVisible(conv)) {
          const e = new Error('该对话未对移动设备开放');
          e.code = 'forbidden';
          throw e;
        }
        const wasWatching = Boolean(this.transcriptHub.watchers?.has(cid));
        this.transcriptHub.subscribe(cid, ws);
        let replayed = 0;
        let needsResync = false;
        const hasSinceSeq =
          params.sinceSeq !== undefined &&
          params.sinceSeq !== null &&
          params.sinceSeq !== '' &&
          typeof params.sinceSeq !== 'boolean' &&
          Number.isFinite(Number(params.sinceSeq));
        if (hasSinceSeq) {
          const sinceSeq = Number(params.sinceSeq);
          const oldestSeq = this.eventRingBuffer.length > 0 ? this.eventRingBuffer[0].seq : 0;
          if (!wasWatching || sinceSeq > this.eventSeq || (oldestSeq > 0 && sinceSeq < oldestSeq - 1)) {
            needsResync = true;
          } else {
            for (const item of this.eventRingBuffer) {
              if (item.conversationId === cid && item.seq > sinceSeq) {
                ws.sendJson({ t: 'evt', e: item.event, d: item.data });
                replayed += 1;
              }
            }
          }
        }
        return { subscribed: cid, replayed, latestSeq: this.eventSeq, needsResync };
      }

      case 'session.unsubscribe': {
        const cid = String(params.conversationId || '');
        this.transcriptHub.unsubscribe(cid, ws);
        return { unsubscribed: cid };
      }

      case 'session.send': {
        if (!this.pairing.canWrite()) {
          const e = new Error('当前处于只读观察模式，桌面端已禁止远程写入');
          e.code = 'readonly';
          throw e;
        }
        const cid = String(params.conversationId || '');
        const conv = await this.upstream.getConversation(cid);
        if (!this.pairing.isConversationVisible(conv)) {
          const e = new Error('该对话未对移动设备开放');
          e.code = 'forbidden';
          throw e;
        }
        const res = await this.upstream.sendMessageToConversation(cid, params.text || '', {
          title: params.title || '',
          projectId: conv?.projectId || '',
        });
        this.pairing.audit('session_send', { deviceId, conversationId: cid });
        setTimeout(() => this.transcriptHub.nudgeConversation(cid), 350).unref?.();
        return res;
      }

      case 'session.create': {
        if (!this.pairing.canWrite()) {
          const e = new Error('当前处于只读观察模式，桌面端已禁止新建对话');
          e.code = 'readonly';
          throw e;
        }
        const created = await this.upstream.createConversation({
          title: params.title || '',
          model: params.model || 'flash',
          projectId: params.projectId || '',
          prompt: params.prompt || '',
        });
        if (created?.id && this.pairing.getPolicy().visibilityMode === 'allowlist') {
          const cur = this.pairing.getPolicy();
          this.pairing.updatePolicy({
            allowedConversations: [...cur.allowedConversations, created.id],
          });
        }
        this.pairing.audit('session_create', { deviceId, conversationId: created?.id || '' });
        if (created?.id) {
          this.transcriptHub.subscribe(created.id, ws, 0);
        }
        return { conversation: created };
      }

      case 'session.update': {
        if (!this.pairing.canWrite()) {
          const e = new Error('当前处于只读观察模式，桌面端已禁止修改对话');
          e.code = 'readonly';
          throw e;
        }
        const cid = String(params.conversationId || '');
        const conv = await this.upstream.getConversation(cid);
        if (!this.pairing.isConversationVisible(conv)) {
          const e = new Error('该对话未对移动设备开放');
          e.code = 'forbidden';
          throw e;
        }
        const updated = await this.upstream.updateConversation(cid, params.annotations || {});
        this.pairing.audit('session_update', { deviceId, conversationId: cid });
        return { conversation: updated };
      }

      case 'artifact.list': {
        const cid = String(params.conversationId || '');
        const conv = await this.upstream.getConversation(cid);
        if (!this.pairing.isConversationVisible(conv)) {
          const e = new Error('该对话未对移动设备开放');
          e.code = 'forbidden';
          throw e;
        }
        return { artifacts: this.upstream.listArtifacts(cid) };
      }

      case 'artifact.get': {
        const cid = String(params.conversationId || '');
        const conv = await this.upstream.getConversation(cid);
        if (!this.pairing.isConversationVisible(conv)) {
          const e = new Error('该对话未对移动设备开放');
          e.code = 'forbidden';
          throw e;
        }
        const art = this.upstream.readArtifactSafe(cid, params.name || '');
        if (!art) {
          const e = new Error('未找到指定 Artifact 文件');
          e.code = 'not_found';
          throw e;
        }
        return {
          name: art.name,
          mime: art.mime,
          size: art.size,
          updatedAt: art.updatedAt,
          isBinary: art.isBinary,
          text: art.text ?? '',
          rawUrl: `/api/artifact/raw?cid=${encodeURIComponent(cid)}&name=${encodeURIComponent(art.name)}`,
        };
      }

      case 'workspace.readFile': {
        if (this.pairing.getPolicy().visibilityMode === 'allowlist') {
          const e = new Error('白名单受限模式下已关闭工作区源文件直读');
          e.code = 'forbidden';
          throw e;
        }
        const file = this.upstream.readWorkspaceFileSafe(params.path || '');
        if (!file) {
          const e = new Error('无法读取该文件（仅限已登记项目目录内 <=256KB 文本源码）');
          e.code = 'not_found';
          throw e;
        }
        return file;
      }

      case 'studio.overview': {
        const cid = String(params.conversationId || '').trim();
        const isAllowlist = this.pairing.getPolicy().visibilityMode === 'allowlist';
        if (cid) {
          const conv = await this.upstream.getConversation(cid);
          if (!this.pairing.isConversationVisible(conv)) {
            const e = new Error('该对话未对移动设备开放');
            e.code = 'forbidden';
            throw e;
          }
        }
        const overview = await this.studioBridge.getStudioOverview(cid);
        if (isAllowlist && !cid && overview && typeof overview === 'object') {
          return { ...overview, lineage: null, opusGate: null, worktrees: [] };
        }
        return overview;
      }

      case 'project.gitStatus': {
        const { projectCwd, projectName } = await this._resolveProjectContext(params.conversationId);
        if (!projectCwd) {
          return { available: false, files: [], worktrees: [] };
        }
        const status = await this.studioBridge.getProjectGitStatus(projectCwd);
        return {
          ...status,
          projectName,
        };
      }

      case 'project.gitDiff': {
        const relPath = String(params.path || '');
        const { projectCwd } = await this._resolveProjectContext(params.conversationId);
        if (!projectCwd) {
          return { available: false, path: relPath, diff: '' };
        }
        return await this.studioBridge.getProjectGitDiff(projectCwd, relPath);
      }

      default: {
        const e = new Error(`未知方法: ${method}`);
        e.code = 'forbidden';
        throw e;
      }
    }
  }

  async close() {
    this.transcriptHub.closeAll();
    this.writeRateWindows.clear();
    this.writeIdempotencyCache.clear();
    await this.tunnel.stop();
    await this._stopDataServer();
    if (this.adminServer) {
      const srv = this.adminServer;
      this.adminServer = null;
      await new Promise((resolve) => {
        srv.close(() => resolve());
        srv.closeAllConnections?.();
      });
    }
    for (const dir of [this.stateDir, this.sharedRuntimeDir]) {
      try {
        const epFile = path.join(dir, 'gateway-endpoint.json');
        const cur = readJsonSafe(epFile, null);
        if (cur?.pid === process.pid) fs.rmSync(epFile, { force: true });
      } catch {}
    }
  }
}

// Run as standalone daemon when executed directly
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const pluginData = parseCliFlag(process.argv.slice(2), 'plugin-data');
  const portFlag = parseCliFlag(process.argv.slice(2), 'port');
  const stateDir = resolveStateDir({ pluginDataArg: pluginData });
  const gw = new MobileRemoteGateway({
    stateDir,
    dataPort: portFlag ? Number(portFlag) : undefined,
  });

  gw.start()
    .then((status) => {
      console.log(
        `[mobile-remote] Gateway running (PID ${process.pid}) | Data: ${status.network.preferredBaseUrl || 'offline'} | Admin: 127.0.0.1:${gw.adminPort}`
      );
    })
    .catch((err) => {
      console.error(`[mobile-remote] Failed to start gateway:`, err);
      process.exit(1);
    });

  const shutdown = () => gw.close().finally(() => process.exit(0));
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
