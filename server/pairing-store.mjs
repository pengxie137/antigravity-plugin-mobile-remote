// pairing-store.mjs: Scan-to-pair & 6-digit PIN state machine, SHA-256 device session store,
// brute-force rate limiter, visibility/access policy, and JSONL audit log.

import crypto from 'node:crypto';
import path from 'node:path';
import { appendJsonlSafe, ensurePrivateDir, readJsonSafe, writeAtomicJson } from './paths.mjs';

export const COOKIE_NAME = 'agy_remote_device';
export const DEFAULT_OFFER_TTL_MS = 5 * 60 * 1000; // 5 minutes
export const DEFAULT_OFFLINE_AFTER_MS = 45 * 1000; // 45s heartbeat/WS presence
export const DEFAULT_IDLE_EXPIRE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const MAX_DEVICES = 16;
export const PIN_FAIL_LIMIT = 8;
export const PIN_FAIL_WINDOW_MS = 60 * 1000;
export const OFFER_MAX_FAILURES = 20;
const MAX_PIN_FAILURE_KEYS = 1024;

export function sha256Hex(input) {
  return crypto.createHash('sha256').update(String(input)).digest('hex');
}

export function deriveFriendlyDeviceName(userAgent = '') {
  const ua = String(userAgent || '').slice(0, 220);
  if (!ua) return '移动设备';
  let os = '远程设备';
  if (/iPhone/i.test(ua)) os = 'iPhone';
  else if (/iPad/i.test(ua)) os = 'iPad';
  else if (/HarmonyOS|ArkWeb/i.test(ua)) os = 'HarmonyOS 手机';
  else if (/Android/i.test(ua)) {
    const modelMatch = ua.match(/Android\s+[\d.]+;\s*([^;)]+?)(?:\s+Build\/|\))/i);
    os = modelMatch?.[1]?.trim() ? `Android (${modelMatch[1].trim().slice(0, 22)})` : 'Android 手机';
  } else if (/Macintosh|Mac OS X/i.test(ua)) os = 'Mac';
  else if (/Windows/i.test(ua)) os = 'Windows PC';
  else if (/Linux/i.test(ua)) os = 'Linux 设备';

  let browser = '';
  if (/MicroMessenger/i.test(ua)) browser = '微信';
  else if (/EdgA|EdgiOS|Edg\//i.test(ua)) browser = 'Edge';
  else if (/CriOS|Chrome\//i.test(ua)) browser = 'Chrome';
  else if (/FxiOS|Firefox\//i.test(ua)) browser = 'Firefox';
  else if (/Safari\//i.test(ua)) browser = 'Safari';

  return browser ? `${os} · ${browser}` : os;
}

export function parseCookies(cookieHeader = '') {
  const out = {};
  for (const part of String(cookieHeader || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

export function buildDeviceCookie(token, { secure = false, clear = false } = {}) {
  const attrs = [
    `${COOKIE_NAME}=${clear ? '' : encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    clear ? 'Max-Age=0' : 'Max-Age=31536000',
  ];
  if (secure) attrs.push('Secure');
  return attrs.join('; ');
}

export class PairingStore {
  constructor({ stateDir, now = () => Date.now() }) {
    this.stateDir = ensurePrivateDir(stateDir);
    this.now = now;
    this.devicesFile = path.join(this.stateDir, 'devices.json');
    this.policyFile = path.join(this.stateDir, 'policy.json');
    this.auditFile = path.join(this.stateDir, 'audit.jsonl');

    this.activeOffer = null; // { id, token, pin, issuedAt, expiresAt }
    this.devices = new Map(); // id -> { id, tokenHash, name, userAgent, createdAt, lastSeenAt }
    this.activeSocketCounts = new Map(); // deviceId -> number
    this.pinFailures = new Map(); // ip -> number[]

    this.policy = {
      accessMode: 'interactive', // 'interactive' | 'readonly'
      visibilityMode: 'all', // 'all' | 'allowlist'
      allowedProjects: [],
      allowedConversations: [],
    };

    this._loadFromDisk();
  }

  _loadFromDisk() {
    const savedDevices = readJsonSafe(this.devicesFile, null);
    const cutoff = this.now() - DEFAULT_IDLE_EXPIRE_MS;
    if (Array.isArray(savedDevices?.devices)) {
      for (const item of savedDevices.devices) {
        if (!item?.id || !item?.tokenHash) continue;
        if (Number(item.lastSeenAt || 0) < cutoff) continue;
        this.devices.set(String(item.id), {
          id: String(item.id),
          tokenHash: String(item.tokenHash),
          name: typeof item.name === 'string' ? item.name.slice(0, 64) : '',
          userAgent: typeof item.userAgent === 'string' ? item.userAgent.slice(0, 220) : '',
          createdAt: Number(item.createdAt || this.now()),
          lastSeenAt: Number(item.lastSeenAt || this.now()),
        });
      }
    }

    const savedPolicy = readJsonSafe(this.policyFile, null);
    if (savedPolicy && typeof savedPolicy === 'object') {
      this.policy = {
        accessMode: savedPolicy.accessMode === 'readonly' ? 'readonly' : 'interactive',
        visibilityMode: savedPolicy.visibilityMode === 'allowlist' ? 'allowlist' : 'all',
        allowedProjects: Array.isArray(savedPolicy.allowedProjects)
          ? [...new Set(savedPolicy.allowedProjects.map((s) => String(s).trim()).filter(Boolean))]
          : [],
        allowedConversations: Array.isArray(savedPolicy.allowedConversations)
          ? [...new Set(savedPolicy.allowedConversations.map((s) => String(s).trim()).filter(Boolean))]
          : [],
      };
    }
  }

  _persistDevices() {
    writeAtomicJson(this.devicesFile, {
      version: 1,
      updatedAt: this.now(),
      devices: [...this.devices.values()],
    });
  }

  _persistPolicy() {
    writeAtomicJson(this.policyFile, {
      version: 1,
      updatedAt: this.now(),
      ...this.policy,
    });
  }

  audit(action, meta = {}) {
    appendJsonlSafe(this.auditFile, {
      ts: new Date(this.now()).toISOString(),
      action,
      ...meta,
    });
  }

  issueOffer({ ttlMs = DEFAULT_OFFER_TTL_MS } = {}) {
    const safeTtl = Math.max(30_000, Math.min(30 * 60 * 1000, Number(ttlMs) || DEFAULT_OFFER_TTL_MS));
    const issuedAt = this.now();
    const id = crypto.randomBytes(6).toString('hex');
    const token = crypto.randomBytes(24).toString('base64url');
    const pin = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');

    this.activeOffer = {
      id,
      token,
      pin,
      issuedAt,
      expiresAt: issuedAt + safeTtl,
      failCount: 0,
    };
    this.audit('offer_issued', { offerId: id, expiresAt: this.activeOffer.expiresAt });
    return { ...this.activeOffer };
  }

  getActiveOffer() {
    if (!this.activeOffer) return null;
    if (this.now() >= this.activeOffer.expiresAt) {
      this.activeOffer = null;
      return null;
    }
    return { ...this.activeOffer };
  }

  clearOffer() {
    this.activeOffer = null;
  }

  _isRateLimited(ip) {
    const key = String(ip || 'unknown');
    const now = this.now();
    const recent = (this.pinFailures.get(key) || []).filter((ts) => now - ts < PIN_FAIL_WINDOW_MS);
    if (recent.length > 0) this.pinFailures.set(key, recent);
    else this.pinFailures.delete(key);
    return recent.length >= PIN_FAIL_LIMIT;
  }

  _recordPinFailure(ip) {
    const key = String(ip || 'unknown');
    const now = this.now();
    const recent = (this.pinFailures.get(key) || []).filter((ts) => now - ts < PIN_FAIL_WINDOW_MS);
    recent.push(now);
    this.pinFailures.set(key, recent);
    if (this.pinFailures.size > MAX_PIN_FAILURE_KEYS) {
      for (const [k, list] of this.pinFailures.entries()) {
        if (!list.some((ts) => now - ts < PIN_FAIL_WINDOW_MS)) {
          this.pinFailures.delete(k);
        }
      }
      while (this.pinFailures.size > MAX_PIN_FAILURE_KEYS) {
        const oldestKey = this.pinFailures.keys().next().value;
        if (oldestKey === undefined) break;
        this.pinFailures.delete(oldestKey);
      }
    }
    if (this.activeOffer) {
      this.activeOffer.failCount = Number(this.activeOffer.failCount || 0) + 1;
      if (this.activeOffer.failCount >= OFFER_MAX_FAILURES) {
        const burnedId = this.activeOffer.id;
        this.activeOffer = null;
        this.audit('offer_burned_pin_failures', { offerId: burnedId, failures: OFFER_MAX_FAILURES });
      }
    }
  }

  acceptToken(candidateToken, { userAgent = '', ip = '' } = {}) {
    const offer = this.getActiveOffer();
    if (!offer || !candidateToken || typeof candidateToken !== 'string') {
      return { ok: false, code: 'invalid_or_expired_offer' };
    }
    const a = Buffer.from(candidateToken);
    const b = Buffer.from(offer.token);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return { ok: false, code: 'invalid_or_expired_offer' };
    }
    return this._mintDeviceSession({ userAgent, ip, via: 'qr_token', offerId: offer.id });
  }

  claimPin(candidatePin, { userAgent = '', ip = '' } = {}) {
    if (this._isRateLimited(ip)) {
      this.audit('pin_rate_limited', { ip });
      return { ok: false, code: 'rate_limited' };
    }
    const offer = this.getActiveOffer();
    const normalized = String(candidatePin || '').replace(/\D+/g, '');
    if (!offer || normalized.length !== 6) {
      this._recordPinFailure(ip);
      return { ok: false, code: 'invalid_or_expired_pin' };
    }
    const a = Buffer.from(normalized);
    const b = Buffer.from(offer.pin);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      this._recordPinFailure(ip);
      return { ok: false, code: 'invalid_or_expired_pin' };
    }
    this.pinFailures.delete(String(ip || 'unknown'));
    return this._mintDeviceSession({ userAgent, ip, via: 'pin_code', offerId: offer.id });
  }

  _mintDeviceSession({ userAgent = '', ip = '', via = 'qr_token', offerId = '' }) {
    this._sweepIdle();
    if (this.devices.size >= MAX_DEVICES) {
      let oldestId = null;
      let oldestTime = Infinity;
      for (const dev of this.devices.values()) {
        if (dev.lastSeenAt < oldestTime) {
          oldestTime = dev.lastSeenAt;
          oldestId = dev.id;
        }
      }
      if (oldestId) this.devices.delete(oldestId);
    }

    const now = this.now();
    const deviceId = crypto.randomBytes(8).toString('hex');
    const deviceToken = crypto.randomBytes(32).toString('base64url');
    const tokenHash = sha256Hex(deviceToken);
    const cleanUa = String(userAgent || '').replace(/[\r\n\t]+/g, ' ').slice(0, 220);

    const record = {
      id: deviceId,
      tokenHash,
      name: '',
      userAgent: cleanUa,
      createdAt: now,
      lastSeenAt: now,
    };
    this.devices.set(deviceId, record);
    this._persistDevices();
    this.audit('device_paired', {
      deviceId,
      via,
      offerId,
      ip,
      displayName: deriveFriendlyDeviceName(cleanUa),
    });

    return {
      ok: true,
      deviceId,
      deviceToken,
      displayName: deriveFriendlyDeviceName(cleanUa),
    };
  }

  authenticateRequest(req) {
    const cookies = parseCookies(req.headers?.cookie || '');
    const bearer = String(req.headers?.['x-agy-remote-token'] || '').trim();
    let queryAuth = '';
    try {
      if (req.url && req.url.includes('auth=')) {
        queryAuth = new URL(req.url, 'http://localhost').searchParams.get('auth') || '';
      }
    } catch {}
    const rawToken = cookies[COOKIE_NAME] || bearer || queryAuth;
    if (!rawToken) return null;
    return this.authenticateToken(rawToken);
  }

  authenticateToken(rawToken) {
    if (!rawToken || typeof rawToken !== 'string' || rawToken.length < 16) return null;
    this._sweepIdle();
    const candidateHash = sha256Hex(rawToken);
    const candidateBuf = Buffer.from(candidateHash, 'hex');
    for (const dev of this.devices.values()) {
      const storedBuf = Buffer.from(dev.tokenHash, 'hex');
      if (storedBuf.length === candidateBuf.length && crypto.timingSafeEqual(storedBuf, candidateBuf)) {
        const now = this.now();
        const prevSeen = dev.lastSeenAt;
        dev.lastSeenAt = now;
        if (now - prevSeen > 60_000) {
          try {
            this._persistDevices();
          } catch {}
        }
        return dev;
      }
    }
    return null;
  }

  markSocketConnected(deviceId, delta) {
    const cur = this.activeSocketCounts.get(deviceId) || 0;
    const next = Math.max(0, cur + delta);
    if (next === 0) this.activeSocketCounts.delete(deviceId);
    else this.activeSocketCounts.set(deviceId, next);
    const dev = this.devices.get(deviceId);
    if (dev && delta > 0) dev.lastSeenAt = this.now();
  }

  renameDevice(deviceId, name) {
    const dev = this.devices.get(String(deviceId || ''));
    if (!dev) return false;
    dev.name = String(name || '').trim().slice(0, 64);
    this._persistDevices();
    this.audit('device_renamed', { deviceId: dev.id, name: dev.name });
    return true;
  }

  revokeDevice(deviceId) {
    const id = String(deviceId || '');
    const existed = this.devices.delete(id);
    this.activeSocketCounts.delete(id);
    if (existed) {
      this._persistDevices();
      this.audit('device_revoked', { deviceId: id });
    }
    return existed;
  }

  stopAll() {
    const count = this.devices.size;
    this.activeOffer = null;
    this.devices.clear();
    this.activeSocketCounts.clear();
    this._persistDevices();
    this.audit('remote_stopped_all', { revokedCount: count });
    return count;
  }

  updatePolicy(patch = {}) {
    if (patch.accessMode === 'readonly' || patch.accessMode === 'interactive') {
      this.policy.accessMode = patch.accessMode;
    }
    if (patch.visibilityMode === 'allowlist' || patch.visibilityMode === 'all') {
      this.policy.visibilityMode = patch.visibilityMode;
    }
    if (Array.isArray(patch.allowedProjects)) {
      this.policy.allowedProjects = [...new Set(patch.allowedProjects.map((s) => String(s).trim()).filter(Boolean))];
    }
    if (Array.isArray(patch.allowedConversations)) {
      this.policy.allowedConversations = [
        ...new Set(patch.allowedConversations.map((s) => String(s).trim()).filter(Boolean)),
      ];
    }
    this._persistPolicy();
    this.audit('policy_updated', {
      accessMode: this.policy.accessMode,
      visibilityMode: this.policy.visibilityMode,
    });
    return this.getPolicy();
  }

  getPolicy() {
    return {
      accessMode: this.policy.accessMode,
      visibilityMode: this.policy.visibilityMode,
      allowedProjects: [...this.policy.allowedProjects],
      allowedConversations: [...this.policy.allowedConversations],
    };
  }

  isConversationVisible(conv) {
    if (this.policy.visibilityMode !== 'allowlist') return true;
    if (!conv) return false;
    const cid = String(conv.id || '');
    const pid = String(conv.projectId || conv.metadata?.projectId || '');
    if (cid && this.policy.allowedConversations.includes(cid)) return true;
    if (pid && this.policy.allowedProjects.includes(pid)) return true;
    return false;
  }

  canWrite() {
    return this.policy.accessMode === 'interactive';
  }

  _sweepIdle() {
    const cutoff = this.now() - DEFAULT_IDLE_EXPIRE_MS;
    let dirty = false;
    for (const [id, dev] of this.devices.entries()) {
      if (dev.lastSeenAt < cutoff && !(this.activeSocketCounts.get(id) > 0)) {
        this.devices.delete(id);
        dirty = true;
      }
    }
    if (dirty) this._persistDevices();
  }

  listDevicesSnapshot() {
    this._sweepIdle();
    const now = this.now();
    const list = [];
    for (const dev of this.devices.values()) {
      const wsCount = this.activeSocketCounts.get(dev.id) || 0;
      const online = wsCount > 0 || now - dev.lastSeenAt <= DEFAULT_OFFLINE_AFTER_MS;
      list.push({
        id: dev.id,
        displayName: dev.name || deriveFriendlyDeviceName(dev.userAgent),
        customName: dev.name || '',
        inferredName: deriveFriendlyDeviceName(dev.userAgent),
        createdAt: dev.createdAt,
        lastSeenAt: dev.lastSeenAt,
        online,
        activeConnections: wsCount,
      });
    }
    list.sort((a, b) => Number(b.online) - Number(a.online) || b.lastSeenAt - a.lastSeenAt);
    return list;
  }
}
