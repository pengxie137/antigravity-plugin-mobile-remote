// network-tunnel.mjs: Cross-platform LAN/Tailscale IPv4 discovery, orphan cloudflared reaper,
// Cloudflare Quick Tunnel + Named Tunnel manager (HTTP/2 transport, 60s watchdog, auto-restore),
// and automatic binary installer for Windows, macOS, and Linux.

import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { ensurePrivateDir, readJsonSafe, writeAtomicJson } from './paths.mjs';

const VIRTUAL_ADAPTER_RE = /\b(vEthernet|WSL|Hyper-V|Docker|VMware|VirtualBox|Loopback|NPcap|Bluetooth)\b/i;

function classifyPrivateOrTailnetIpv4(ip) {
  const parts = String(ip).split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return { ok: false, rank: 99 };
  }
  const [a, b] = parts;
  if (a === 192 && b === 168) return { ok: true, kind: 'lan', rank: 1 };
  if (a === 10) return { ok: true, kind: 'lan', rank: 2 };
  if (a === 172 && b >= 16 && b <= 31) return { ok: true, kind: 'lan', rank: 3 };
  if (a === 100 && b >= 64 && b <= 127) return { ok: true, kind: 'tailscale', rank: 4 };
  return { ok: false, rank: 99 };
}

export function listLanCandidates() {
  const nets = os.networkInterfaces();
  const out = [];
  for (const [ifaceName, entries] of Object.entries(nets || {})) {
    if (VIRTUAL_ADAPTER_RE.test(ifaceName)) continue;
    for (const entry of entries || []) {
      const fam = entry.family === 4 || entry.family === 'IPv4';
      if (!fam || entry.internal) continue;
      const cls = classifyPrivateOrTailnetIpv4(entry.address);
      if (!cls.ok) continue;
      out.push({
        address: entry.address,
        interface: ifaceName,
        kind: cls.kind,
        rank: cls.rank,
      });
    }
  }
  out.sort((a, b) => a.rank - b.rank || a.address.localeCompare(b.address));
  const seen = new Set();
  return out.filter((item) => {
    if (seen.has(item.address)) return false;
    seen.add(item.address);
    return true;
  });
}

export function locateCloudflared({ stateDir } = {}) {
  const exeName = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
  const candidates = [];

  if (stateDir) {
    candidates.push(path.join(stateDir, 'bin', exeName));
  }

  const pathDirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    candidates.push(path.join(dir, exeName));
  }

  if (process.platform !== 'win32') {
    candidates.push('/opt/homebrew/bin/cloudflared', '/usr/local/bin/cloudflared', '/usr/bin/cloudflared');
  }

  // Reuse cached binary from DSH if installed on the same machine
  const dshRoots = [
    process.env.DSH_HOME,
    process.env.DSH_BASE_DIR ? path.join(process.env.DSH_BASE_DIR, 'runtime', 'dsh-home') : '',
    path.join(os.homedir(), '.dsh'),
  ].filter(Boolean);

  for (const root of dshRoots) {
    if (!fs.existsSync(root)) continue;
    candidates.push(
      path.join(root, 'profiles', 'web', 'node_modules', 'cloudflared', 'bin', exeName),
      path.join(root, 'storages', 'mobile-remote', 'bin', exeName)
    );
  }

  for (const c of candidates) {
    try {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
    } catch {}
  }
  return null;
}

function cloudflaredDownloadAsset() {
  const plat = process.platform;
  const arch = process.arch;
  if (plat === 'win32') {
    return arch === 'arm64'
      ? { asset: 'cloudflared-windows-arm64.exe', exe: 'cloudflared.exe', archive: false }
      : { asset: 'cloudflared-windows-amd64.exe', exe: 'cloudflared.exe', archive: false };
  }
  if (plat === 'darwin') {
    return arch === 'arm64'
      ? { asset: 'cloudflared-darwin-arm64.tgz', exe: 'cloudflared', archive: true }
      : { asset: 'cloudflared-darwin-amd64.tgz', exe: 'cloudflared', archive: true };
  }
  if (plat === 'linux') {
    return arch === 'arm64'
      ? { asset: 'cloudflared-linux-arm64', exe: 'cloudflared', archive: false }
      : { asset: 'cloudflared-linux-amd64', exe: 'cloudflared', archive: false };
  }
  return null;
}

function downloadWithRedirects(url, destFile, redirectsLeft = 5) {
  return new Promise((resolve, reject) => {
    if (redirectsLeft < 0) return reject(new Error('Too many redirects downloading cloudflared'));
    https
      .get(url, { headers: { 'User-Agent': 'antigravity-plugin-mobile-remote/0.2.0' } }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          const nextUrl = new URL(res.headers.location, url).toString();
          downloadWithRedirects(nextUrl, destFile, redirectsLeft - 1).then(resolve, reject);
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`Download failed with HTTP ${res.statusCode}`));
          return;
        }
        const out = fs.createWriteStream(destFile, { mode: 0o755 });
        res.pipe(out);
        out.on('finish', () => out.close(() => resolve(destFile)));
        out.on('error', reject);
      })
      .on('error', reject);
  });
}

export async function ensureCloudflaredBinary({ stateDir }) {
  const existing = locateCloudflared({ stateDir });
  if (existing) return existing;

  const info = cloudflaredDownloadAsset();
  if (!info) {
    throw new Error(`Auto-download not supported for ${process.platform}/${process.arch}; install cloudflared in PATH.`);
  }
  const binDir = ensurePrivateDir(path.join(stateDir, 'bin'));
  const target = path.join(binDir, info.exe);
  const tmp = `${target}.part-${process.pid}${info.archive ? '.tgz' : ''}`;
  const url = `https://github.com/cloudflare/cloudflared/releases/latest/download/${info.asset}`;
  try {
    const curlBin = process.platform === 'win32' ? 'curl.exe' : 'curl';
    let downloadedViaCurl = false;
    try {
      await new Promise((resolve, reject) => {
        const c = spawn(curlBin, ['-fsSL', '--connect-timeout', '15', '--max-time', '150', '-o', tmp, url], {
          stdio: 'ignore',
          windowsHide: true,
        });
        c.on('error', reject);
        c.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`curl exited ${code}`))));
      });
      if (fs.existsSync(tmp) && fs.statSync(tmp).size > 1024 * 1024) {
        downloadedViaCurl = true;
      }
    } catch {}

    if (!downloadedViaCurl) {
      await downloadWithRedirects(url, tmp);
    }

    if (info.archive) {
      execFileSync('tar', ['-xzf', tmp, '-C', binDir], { stdio: 'ignore', timeout: 15_000 });
      fs.rmSync(tmp, { force: true });
      fs.chmodSync(target, 0o755);
    } else {
      if (process.platform !== 'win32') fs.chmodSync(tmp, 0o755);
      fs.renameSync(tmp, target);
    }
    return target;
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
    throw err;
  }
}

export async function probePublicUrl(url, timeoutMs = 6000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'manual',
      cache: 'no-store',
      signal: controller.signal,
    });
    await res.body?.cancel().catch(() => {});
    return res.status < 500;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

const QUICK_TUNNEL_URL_RE = new RegExp('https://[a-z0-9-]+\\.trycloudflare\\.com', 'i');

export class TunnelManager extends EventEmitter {
  constructor({ stateDir }) {
    super();
    this.stateDir = ensurePrivateDir(stateDir);
    this.orphanFile = path.join(this.stateDir, 'tunnel-orphan.json');
    this.configFile = path.join(this.stateDir, 'tunnel-config.json');

    this.phase = 'stopped'; // 'stopped' | 'starting' | 'running' | 'failed'
    this.mode = 'off'; // 'off' | 'quick' | 'named' | 'custom'
    this.publicUrl = '';
    this.error = '';
    this.child = null;
    this.watchdogTimer = null;
    this.restartTimer = null;
    this.consecutiveProbeFails = 0;
    this.desired = null;

    this._reapOrphanChild();
  }

  _reapOrphanChild() {
    const rec = readJsonSafe(this.orphanFile, null);
    if (!rec?.pid) return;
    try {
      if (process.platform === 'win32') {
        const out = execFileSync('tasklist', ['/FI', `PID eq ${Number(rec.pid)}`, '/FO', 'CSV', '/NH'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 2000,
        });
        if (/cloudflared/i.test(out)) process.kill(Number(rec.pid));
      } else {
        const out = execFileSync('ps', ['-p', String(Number(rec.pid)), '-o', 'comm='], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 2000,
        });
        if (/cloudflared/i.test(out)) process.kill(Number(rec.pid), 'SIGTERM');
      }
    } catch {}
    try {
      fs.rmSync(this.orphanFile, { force: true });
    } catch {}
  }

  snapshot() {
    const binPath = locateCloudflared({ stateDir: this.stateDir });
    return {
      phase: this.phase,
      mode: this.mode,
      publicUrl: this.publicUrl || undefined,
      error: this.error || undefined,
      binaryInstalled: Boolean(binPath),
      binaryPath: binPath || undefined,
    };
  }

  async restoreIfSaved(localPort) {
    const saved = readJsonSafe(this.configFile, null);
    if (!saved?.mode || saved.mode === 'off') return null;
    return this.start({
      mode: saved.mode,
      localPort,
      token: saved.token || '',
      publicUrl: saved.publicUrl || '',
    });
  }

  async start({ mode = 'quick', localPort, token = '', publicUrl = '' }) {
    await this.stop();
    const cleanUrl = String(publicUrl || '').trim().replace(/\/+$/, '');

    if (mode === 'custom') {
      if (!/^https?:\/\/[^/\s]+$/i.test(cleanUrl)) {
        this.phase = 'failed';
        this.mode = 'custom';
        this.error = '自定义公网地址格式无效（示例：https://agy.example.com）';
        this.emit('change', this.snapshot());
        return this.snapshot();
      }
      this.mode = 'custom';
      this.phase = 'running';
      this.publicUrl = cleanUrl;
      this.error = '';
      writeAtomicJson(this.configFile, { mode: 'custom', publicUrl: cleanUrl });
      this.emit('change', this.snapshot());
      return this.snapshot();
    }

    if (mode === 'named') {
      if (!token || !/^https?:\/\/[^/\s]+$/i.test(cleanUrl)) {
        this.phase = 'failed';
        this.mode = 'named';
        this.error = '固定域名隧道需同时填写 Tunnel Token 与公网域名 (https://...)';
        this.emit('change', this.snapshot());
        return this.snapshot();
      }
    }

    this.desired = { mode, localPort: Number(localPort), token: String(token || '').trim(), publicUrl: cleanUrl };
    this.mode = mode;
    this.phase = 'starting';
    this.publicUrl = '';
    this.error = '';
    this.emit('change', this.snapshot());

    if (mode === 'quick') {
      writeAtomicJson(this.configFile, { mode: 'quick' });
    } else if (mode === 'named') {
      writeAtomicJson(this.configFile, { mode: 'named', token: this.desired.token, publicUrl: cleanUrl });
    }

    await this._spawnDesired();
    return this.snapshot();
  }

  async _spawnDesired() {
    if (!this.desired) return;
    const target = this.desired;
    let binPath;
    try {
      binPath = await ensureCloudflaredBinary({ stateDir: this.stateDir });
    } catch (err) {
      this.phase = 'failed';
      this.error = `无法准备 cloudflared: ${err.message}`;
      this.emit('change', this.snapshot());
      return;
    }

    const args =
      target.mode === 'named'
        ? ['tunnel', '--no-autoupdate', '--edge-ip-version', '4', '--protocol', 'http2', 'run', '--token', target.token]
        : ['tunnel', '--no-autoupdate', '--edge-ip-version', '4', '--protocol', 'http2', '--url', `http://127.0.0.1:${target.localPort}`];

    await new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };

      const childEnv = { ...process.env };
      childEnv.NO_PROXY = '127.0.0.1,localhost,::1';
      childEnv.no_proxy = '127.0.0.1,localhost,::1';

      const child = spawn(binPath, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: childEnv,
      });
      this.child = child;
      if (child.pid) {
        writeAtomicJson(this.orphanFile, { pid: child.pid, mode: target.mode, startedAt: Date.now() });
      }

      const timeout = setTimeout(() => {
        if (this.phase === 'starting') {
          this.phase = 'failed';
          this.error = '等待 Cloudflare 隧道分配地址超时 (25s)';
          this.emit('change', this.snapshot());
          finish();
        }
      }, 25_000);
      timeout.unref?.();

      const handleLine = (chunk) => {
        const text = String(chunk || '');
        if (target.mode === 'quick') {
          const m = text.match(QUICK_TUNNEL_URL_RE);
          if (m && this.publicUrl !== m[0]) {
            clearTimeout(timeout);
            this.publicUrl = m[0];
            this.phase = 'running';
            this.error = '';
            this._startWatchdog();
            this.emit('change', this.snapshot());
            finish();
          }
        } else if (target.mode === 'named') {
          if (/Registered tunnel connection|Connection .* registered/i.test(text) && this.phase !== 'running') {
            clearTimeout(timeout);
            this.publicUrl = target.publicUrl;
            this.phase = 'running';
            this.error = '';
            this._startWatchdog();
            this.emit('change', this.snapshot());
            finish();
          }
        }
      };

      child.stdout?.on('data', handleLine);
      child.stderr?.on('data', handleLine);
      child.on('error', (err) => {
        clearTimeout(timeout);
        this.phase = 'failed';
        this.error = err.message;
        this.emit('change', this.snapshot());
        finish();
      });
      child.on('exit', (code) => {
        clearTimeout(timeout);
        if (this.child === child) {
          this.child = null;
          this._clearWatchdog();
          try {
            fs.rmSync(this.orphanFile, { force: true });
          } catch {}
          if (this.desired) {
            this.phase = 'starting';
            this.error = `cloudflared 退出 (code=${code})，3 秒后自动重连...`;
            this.emit('change', this.snapshot());
            this.restartTimer = setTimeout(() => this._spawnDesired(), 3000);
            this.restartTimer.unref?.();
          }
        }
        finish();
      });
    });
  }

  _startWatchdog() {
    this._clearWatchdog();
    this.consecutiveProbeFails = 0;
    this.watchdogTimer = setInterval(async () => {
      if (this.phase !== 'running' || !this.publicUrl || !this.child) return;
      const alive = await probePublicUrl(`${this.publicUrl}/api/pair/ping`, 6000);
      if (alive) {
        this.consecutiveProbeFails = 0;
      } else {
        this.consecutiveProbeFails += 1;
        if (this.consecutiveProbeFails >= 2 && this.child) {
          this.consecutiveProbeFails = 0;
          try {
            this.child.kill();
          } catch {}
        }
      }
    }, 60_000);
    this.watchdogTimer.unref?.();
  }

  _clearWatchdog() {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  async stop({ clearSaved = false } = {}) {
    this.desired = null;
    this._clearWatchdog();
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.child) {
      const c = this.child;
      this.child = null;
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          try {
            c.kill('SIGKILL');
          } catch {}
          resolve();
        }, 1500);
        t.unref?.();
        c.once('exit', () => {
          clearTimeout(t);
          resolve();
        });
        try {
          c.kill();
        } catch {
          resolve();
        }
      });
    }
    try {
      fs.rmSync(this.orphanFile, { force: true });
    } catch {}
    if (clearSaved) {
      try {
        fs.rmSync(this.configFile, { force: true });
      } catch {}
    }
    this.phase = 'stopped';
    this.mode = 'off';
    this.publicUrl = '';
    this.error = '';
    this.emit('change', this.snapshot());
    return this.snapshot();
  }
}
