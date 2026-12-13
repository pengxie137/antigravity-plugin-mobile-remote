// network-tunnel.mjs: Cross-platform LAN/Tailscale IPv4 discovery, orphan process reaper,
// resilient multi-provider Quick Tunnel (Cloudflare HTTP/2 + localhost.run OpenSSH failover) & Named Tunnel manager
// with edge-registration verification, log-based zombie tunnel healing, live domain rotation, and exponential backoff.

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

  const dshRoots = [
    process.env.DSH_HOME,
    process.env.DSH_BASE_DIR ? path.join(process.env.DSH_BASE_DIR, 'runtime', 'dsh-home') : '',
    path.join(os.homedir(), '.dsh'),
  ].filter(Boolean);

  for (const root of dshRoots) {
    if (!fs.existsSync(root)) continue;
    candidates.push(
      path.join(root, 'dsh-pocket', 'bin', exeName),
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

export function locateSshBinary() {
  const exeName = process.platform === 'win32' ? 'ssh.exe' : 'ssh';
  const candidates = [];
  if (process.platform === 'win32') {
    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    candidates.push(path.join(sysRoot, 'System32', 'OpenSSH', 'ssh.exe'));
  } else {
    candidates.push('/usr/bin/ssh', '/bin/ssh', '/opt/homebrew/bin/ssh');
  }
  const pathDirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    candidates.push(path.join(dir, exeName));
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
      .get(url, { headers: { 'User-Agent': 'antigravity-plugin-mobile-remote/0.3.2' } }, (res) => {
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

const CF_QUICK_URL_RE = new RegExp('https://[a-z0-9-]+\\.trycloudflare\\.com\\b', 'i');
const LHR_URL_RE = new RegExp('https://[a-z0-9-]+(?:\\.[a-z0-9-]+)*\\.lhr\\.life\\b', 'i');
const CF_EDGE_REGISTERED_RE = /Registered tunnel connection|Connection .* registered/i;
const CF_ZOMBIE_TUNNEL_RE = /Unauthorized:\s*Tunnel not found|Register tunnel error/i;
const CF_429_COOLDOWN_MS = 10 * 60_000;
const HEALTH_MONITOR_INTERVAL_MS = 15_000;
const WAKE_CLOCK_JUMP_MS = 45_000;
const WAKE_HEAL_COOLDOWN_MS = 120_000;
const WAKE_HEAL_WINDOW_MS = 3_600_000;
const WAKE_HEAL_MAX_PER_HOUR = 3;

export class TunnelManager extends EventEmitter {
  constructor({ stateDir }) {
    super();
    this.stateDir = ensurePrivateDir(stateDir);
    this.orphanFile = path.join(this.stateDir, 'tunnel-orphan.json');
    this.configFile = path.join(this.stateDir, 'tunnel-config.json');

    this.phase = 'stopped'; // 'stopped' | 'starting' | 'running' | 'failed'
    this.mode = 'off'; // 'off' | 'quick' | 'named' | 'custom'
    this.provider = ''; // 'cloudflare' | 'localhost.run' | 'named' | 'custom'
    this.requestedProvider = 'auto';
    this.publicUrl = '';
    this.error = '';
    this.child = null;
    this.restartTimer = null;
    this.stableRunTimer = null;
    this.healthTimer = null;
    this._lastHealthTick = 0;
    this._lastNetFingerprint = '';
    this._wakeRestarts = [];
    this.reconnectAttempt = 0;
    this.cfRateLimitedUntil = 0;
    this.desired = null;

    this._reapOrphanChild();
  }

  _computeNetFingerprint() {
    try {
      return listLanCandidates()
        .map((c) => c.address)
        .sort()
        .join(',');
    } catch {
      return '';
    }
  }

  _shouldTriggerWakeHeal(nowMs = Date.now()) {
    const now = Number(nowMs);
    if (!Number.isFinite(now)) return false;
    const cutoff = now - WAKE_HEAL_WINDOW_MS;
    this._wakeRestarts = this._wakeRestarts.filter((ts) => ts > cutoff);
    if (this._wakeRestarts.length >= WAKE_HEAL_MAX_PER_HOUR) {
      return false;
    }
    const last = this._wakeRestarts[this._wakeRestarts.length - 1];
    if (last !== undefined && now - last < WAKE_HEAL_COOLDOWN_MS) {
      return false;
    }
    this._wakeRestarts.push(now);
    return true;
  }

  _stopHealthMonitor() {
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = null;
    }
  }

  _startHealthMonitor() {
    this._stopHealthMonitor();
    if (this.phase !== 'running' || (this.mode !== 'quick' && this.mode !== 'named')) {
      return;
    }
    this._lastHealthTick = Date.now();
    this._lastNetFingerprint = this._computeNetFingerprint();
    this.healthTimer = setInterval(() => {
      if (this.phase !== 'running' || (this.mode !== 'quick' && this.mode !== 'named')) {
        this._stopHealthMonitor();
        return;
      }
      const now = Date.now();
      const elapsed = now - this._lastHealthTick;
      this._lastHealthTick = now;

      const nextFingerprint = this._computeNetFingerprint();
      const clockJumped = elapsed > WAKE_CLOCK_JUMP_MS;
      const netChanged = Boolean(nextFingerprint) && nextFingerprint !== this._lastNetFingerprint;
      this._lastNetFingerprint = nextFingerprint;

      if ((clockJumped || netChanged) && this.child && this._shouldTriggerWakeHeal(now)) {
        this._stopHealthMonitor();
        const victim = this.child;
        try {
          victim.kill();
        } catch {}
        setTimeout(() => {
          try {
            if (victim.exitCode === null && victim.signalCode === null) victim.kill('SIGKILL');
          } catch {}
        }, 1500).unref?.();
      }
    }, HEALTH_MONITOR_INTERVAL_MS);
    this.healthTimer.unref?.();
  }

  _reapOrphanChild() {
    const rec = readJsonSafe(this.orphanFile, null);
    if (!rec?.pid) return;
    const matchRe = rec.exe === 'ssh' ? /\bssh(?:\.exe)?\b/i : /\bcloudflared(?:\.exe)?\b/i;
    try {
      if (process.platform === 'win32') {
        const out = execFileSync('tasklist', ['/FI', `PID eq ${Number(rec.pid)}`, '/FO', 'CSV', '/NH'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 2000,
        });
        if (matchRe.test(out)) process.kill(Number(rec.pid));
      } else {
        const out = execFileSync('ps', ['-p', String(Number(rec.pid)), '-o', 'comm='], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 2000,
        });
        if (matchRe.test(out)) process.kill(Number(rec.pid), 'SIGTERM');
      }
    } catch {}
    try {
      fs.rmSync(this.orphanFile, { force: true });
    } catch {}
  }

  snapshot() {
    const binPath = locateCloudflared({ stateDir: this.stateDir });
    const sshPath = locateSshBinary();
    return {
      phase: this.phase,
      mode: this.mode,
      provider: this.provider || undefined,
      requestedProvider: this.mode === 'quick' ? this.requestedProvider : undefined,
      publicUrl: this.publicUrl || undefined,
      error: this.error || undefined,
      binaryInstalled: Boolean(binPath || sshPath),
      binaryPath: binPath || sshPath || undefined,
    };
  }

  async restoreIfSaved(localPort) {
    const saved = readJsonSafe(this.configFile, null);
    if (!saved?.mode || saved.mode === 'off') return null;
    return this.start({
      mode: saved.mode,
      provider: saved.provider || 'auto',
      localPort,
      token: saved.token || '',
      publicUrl: saved.publicUrl || '',
    });
  }

  async start({ mode = 'quick', provider = 'auto', localPort, token = '', publicUrl = '' }) {
    await this.stop();
    const cleanUrl = String(publicUrl || '').trim().replace(/\/+$/, '');
    const cleanProvider = ['auto', 'cloudflare', 'localhost.run'].includes(provider) ? provider : 'auto';

    if (mode === 'custom') {
      if (!/^https?:\/\/[^/\s]+$/i.test(cleanUrl)) {
        this.phase = 'failed';
        this.mode = 'custom';
        this.provider = 'custom';
        this.error = '自定义公网地址格式无效（示例：https://agy.example.com）';
        this.emit('change', this.snapshot());
        return this.snapshot();
      }
      this.mode = 'custom';
      this.provider = 'custom';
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
        this.provider = 'named';
        this.error = '固定域名隧道需同时填写 Tunnel Token 与公网域名 (https://...)';
        this.emit('change', this.snapshot());
        return this.snapshot();
      }
    }

    this.desired = {
      mode,
      provider: cleanProvider,
      localPort: Number(localPort),
      token: String(token || '').trim(),
      publicUrl: cleanUrl,
    };
    this.mode = mode;
    this.requestedProvider = cleanProvider;
    this.provider = mode === 'named' ? 'named' : '';
    this.phase = 'starting';
    this.publicUrl = '';
    this.error = '';
    this.reconnectAttempt = 0;
    this.emit('change', this.snapshot());

    if (mode === 'quick') {
      writeAtomicJson(this.configFile, { mode: 'quick', provider: cleanProvider });
    } else if (mode === 'named') {
      writeAtomicJson(this.configFile, { mode: 'named', token: this.desired.token, publicUrl: cleanUrl });
    }

    await this._spawnDesired();
    return this.snapshot();
  }

  _buildCandidateProviders(target) {
    if (target.mode === 'named') return ['named'];
    if (target.provider && target.provider !== 'auto') return [target.provider];
    if (Date.now() < this.cfRateLimitedUntil) {
      return ['localhost.run', 'cloudflare'];
    }
    return ['cloudflare', 'localhost.run'];
  }

  async _spawnDesired() {
    if (!this.desired) return;
    const target = this.desired;
    const candidates = this._buildCandidateProviders(target);
    const errors = [];

    for (const prov of candidates) {
      if (this.desired !== target) return;
      const ok = await this._trySingleProvider(target, prov, errors);
      if (ok) return;
    }

    if (this.desired !== target) return;
    const delayMs = Math.min(60_000, 4000 * Math.pow(2, Math.min(this.reconnectAttempt, 4)));
    this.reconnectAttempt += 1;
    this.phase = 'failed';
    const summary = errors.filter(Boolean).join(' | ') || '公网边缘节点连接失败';
    this.error = `${summary}（${Math.round(delayMs / 1000)}s 后自动重试）`;
    this.emit('change', this.snapshot());
    this.restartTimer = setTimeout(() => {
      if (this.desired === target) {
        this.phase = 'starting';
        this.emit('change', this.snapshot());
        this._spawnDesired().catch(() => {});
      }
    }, delayMs);
    this.restartTimer.unref?.();
  }

  async _trySingleProvider(target, prov, errorsOut) {
    let binPath = '';
    let args = [];
    let exeTag = 'cloudflared';
    let connectTimeoutMs = 15_000;

    if (prov === 'named') {
      try {
        binPath = await ensureCloudflaredBinary({ stateDir: this.stateDir });
      } catch (err) {
        errorsOut.push(`cloudflared 准备失败: ${err.message}`);
        return false;
      }
      args = ['tunnel', '--no-autoupdate', '--protocol', 'http2', 'run', '--token', target.token];
      connectTimeoutMs = 18_000;
    } else if (prov === 'cloudflare') {
      try {
        binPath = await ensureCloudflaredBinary({ stateDir: this.stateDir });
      } catch (err) {
        errorsOut.push(`cloudflared 不可用: ${err.message}`);
        return false;
      }
      args = ['tunnel', '--no-autoupdate', '--protocol', 'http2', '--url', `http://127.0.0.1:${target.localPort}`];
      connectTimeoutMs = 15_000;
    } else if (prov === 'localhost.run') {
      binPath = locateSshBinary();
      if (!binPath) {
        errorsOut.push('系统未安装 OpenSSH 客户端 (ssh)');
        return false;
      }
      exeTag = 'ssh';
      const nullKnown = process.platform === 'win32' ? 'NUL' : '/dev/null';
      args = [
        '-T',
        '-o',
        'StrictHostKeyChecking=no',
        '-o',
        `UserKnownHostsFile=${nullKnown}`,
        '-o',
        'BatchMode=yes',
        '-o',
        'ConnectTimeout=9',
        '-o',
        'ServerAliveInterval=25',
        '-o',
        'ServerAliveCountMax=3',
        '-o',
        'ExitOnForwardFailure=yes',
        '-R',
        `80:127.0.0.1:${target.localPort}`,
        'nokey@localhost.run',
      ];
      connectTimeoutMs = 11_000;
    } else {
      return false;
    }

    return new Promise((resolve) => {
      let settled = false;
      let established = false;
      let candidateUrl = prov === 'named' ? target.publicUrl : '';
      let edgeRegistered = prov === 'localhost.run';
      let zombieHits = 0;
      let lastLogErr = '';

      const finish = (ok) => {
        if (settled) return;
        settled = true;
        resolve(ok);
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
      this.provider = prov;
      if (child.pid) {
        writeAtomicJson(this.orphanFile, { pid: child.pid, exe: exeTag, mode: target.mode, startedAt: Date.now() });
      }

      const timeout = setTimeout(() => {
        // If cloudflared already printed a trycloudflare URL and stays alive past 15s, accept it; otherwise fail over
        if (!established && prov === 'cloudflare' && candidateUrl) {
          markConnected(candidateUrl);
          return;
        }
        if (!established) {
          errorsOut.push(`${prov} 连接超时`);
          if (this.child === child) this.child = null;
          try {
            child.kill();
          } catch {}
          finish(false);
        }
      }, connectTimeoutMs);
      timeout.unref?.();

      const markConnected = (assignedUrl) => {
        clearTimeout(timeout);
        const wasEstablished = established;
        established = true;
        this.publicUrl = assignedUrl;
        this.provider = prov;
        this.phase = 'running';
        this.error = '';
        zombieHits = 0;
        if (!wasEstablished) {
          clearTimeout(this.stableRunTimer);
          this.stableRunTimer = setTimeout(() => {
            if (this.phase === 'running') this.reconnectAttempt = 0;
          }, 15_000);
          this.stableRunTimer.unref?.();
          this._startHealthMonitor();
        }
        this.emit('change', this.snapshot());
        finish(true);
      };

      const handleLine = (line) => {
        const clean = String(line || '').trim();
        if (!clean) return;

        if (prov === 'cloudflare' && /status 429|429 Too Many Requests/i.test(clean)) {
          this.cfRateLimitedUntil = Date.now() + CF_429_COOLDOWN_MS;
          lastLogErr = 'Cloudflare 临时隧道触发 429 限流';
        } else if (/permission denied|connection refused|failed|error/i.test(clean)) {
          if (!/metrics server|ICMP|buffer size/i.test(clean)) {
            lastLogErr = clean.slice(0, 120);
          }
        }

        // Zombie tunnel self-healing (proven in production cloudflared runs)
        if ((prov === 'cloudflare' || prov === 'named') && CF_ZOMBIE_TUNNEL_RE.test(clean)) {
          zombieHits += 1;
          if (zombieHits >= 3 && established && this.child === child) {
            zombieHits = 0;
            try {
              child.kill();
            } catch {}
            return;
          }
        }

        if (prov === 'cloudflare' || prov === 'named') {
          if (prov === 'cloudflare') {
            const m = clean.match(CF_QUICK_URL_RE);
            if (m) candidateUrl = m[0];
          }
          if (CF_EDGE_REGISTERED_RE.test(clean)) {
            edgeRegistered = true;
          }
          if (candidateUrl && edgeRegistered && (!established || this.publicUrl !== candidateUrl)) {
            markConnected(candidateUrl);
          }
        } else if (prov === 'localhost.run') {
          const m = clean.match(LHR_URL_RE);
          if (m && (!established || this.publicUrl !== m[0])) {
            markConnected(m[0]);
          }
        }
      };

      let stdoutRem = '';
      let stderrRem = '';
      child.stdout?.on('data', (chunk) => {
        stdoutRem += chunk.toString('utf8');
        const lines = stdoutRem.split(/\r?\n/);
        stdoutRem = lines.pop() || '';
        for (const l of lines) handleLine(l);
      });
      child.stderr?.on('data', (chunk) => {
        stderrRem += chunk.toString('utf8');
        const lines = stderrRem.split(/\r?\n/);
        stderrRem = lines.pop() || '';
        for (const l of lines) handleLine(l);
      });

      child.on('error', (err) => {
        clearTimeout(timeout);
        if (this.child === child) this.child = null;
        errorsOut.push(`${prov}: ${err.message}`);
        finish(false);
      });

      child.on('exit', (code) => {
        clearTimeout(timeout);
        if (stdoutRem) handleLine(stdoutRem);
        if (stderrRem) handleLine(stderrRem);

        if (!established) {
          if (this.child === child) this.child = null;
          errorsOut.push(lastLogErr || `${prov} 退出 (code=${code})`);
          finish(false);
          return;
        }

        if (this.child === child) {
          this.child = null;
          clearTimeout(this.stableRunTimer);
          this._stopHealthMonitor();
          try {
            fs.rmSync(this.orphanFile, { force: true });
          } catch {}
          if (this.desired === target) {
            const delayMs = Math.min(60_000, 4000 * Math.pow(2, Math.min(this.reconnectAttempt, 4)));
            this.reconnectAttempt += 1;
            this.phase = 'starting';
            this.publicUrl = '';
            this.error = `隧道连接中断 (${prov}, code=${code})，${Math.round(delayMs / 1000)} 秒后自动重连...`;
            this.emit('change', this.snapshot());
            this.restartTimer = setTimeout(() => {
              if (this.desired === target) {
                this._spawnDesired().catch(() => {});
              }
            }, delayMs);
            this.restartTimer.unref?.();
          }
        }
      });
    });
  }

  async stop({ clearSaved = false } = {}) {
    this.desired = null;
    clearTimeout(this.stableRunTimer);
    this._stopHealthMonitor();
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
    this.provider = '';
    this.publicUrl = '';
    this.error = '';
    this.emit('change', this.snapshot());
    return this.snapshot();
  }
}
