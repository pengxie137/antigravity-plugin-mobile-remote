// paths.mjs: Shared cross-platform path resolution & atomic JSON helpers
// used by hooks, MCP server, and background gateway daemon.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const RETRY_BUF = typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;

export function resolveAppDataDir(env = process.env) {
  if (env.ANTIGRAVITY_APP_DATA_DIR && String(env.ANTIGRAVITY_APP_DATA_DIR).trim()) {
    return path.resolve(String(env.ANTIGRAVITY_APP_DATA_DIR).trim());
  }
  const execDataDir = env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (execDataDir) {
    for (let d = path.resolve(execDataDir); d !== path.dirname(d); d = path.dirname(d)) {
      if (path.basename(d) === 'sidecar_data' || path.basename(d) === 'plugin_data') {
        return path.dirname(d);
      }
    }
  }
  const geminiRoot = path.join(os.homedir(), '.gemini');
  for (const candidate of ['antigravity', 'antigravity-ide', 'antigravity-cli']) {
    const full = path.join(geminiRoot, candidate);
    if (fs.existsSync(path.join(full, 'brain')) || fs.existsSync(full)) {
      return full;
    }
  }
  return path.join(geminiRoot, 'antigravity');
}

export function resolveStateDir({ pluginDataArg = null, env = process.env } = {}) {
  if (env.AGY_MOBILE_REMOTE_STATE_DIR && String(env.AGY_MOBILE_REMOTE_STATE_DIR).trim()) {
    return path.resolve(String(env.AGY_MOBILE_REMOTE_STATE_DIR).trim());
  }
  if (pluginDataArg && String(pluginDataArg).trim()) {
    return path.resolve(String(pluginDataArg).trim());
  }
  return path.join(resolveAppDataDir(env), 'mobile-remote');
}

export function resolveSharedRuntimeDir(env = process.env) {
  if (env.AGY_MOBILE_REMOTE_STATE_DIR && String(env.AGY_MOBILE_REMOTE_STATE_DIR).trim()) {
    return path.resolve(String(env.AGY_MOBILE_REMOTE_STATE_DIR).trim());
  }
  return path.join(resolveAppDataDir(env), 'mobile-remote');
}

export function parseCliFlag(argv, flagName) {
  const prefix = `--${flagName}=`;
  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i] || '');
    if (arg.startsWith(prefix)) {
      const val = arg.slice(prefix.length);
      if (val && !val.includes('${')) return val;
    }
    if (arg === `--${flagName}` && argv[i + 1]) {
      const val = String(argv[++i]);
      if (val && !val.includes('${')) return val;
    }
  }
  return null;
}

export function ensurePrivateDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  return dirPath;
}

export function readJsonSafe(filePath, fallback = null) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function writeAtomicJson(filePath, data, { mode = 0o600 } = {}) {
  const dir = path.dirname(filePath);
  ensurePrivateDir(dir);
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode });
    if (process.platform === 'win32') {
      for (let attempt = 0; attempt < 6; attempt++) {
        try {
          fs.renameSync(tmp, filePath);
          break;
        } catch (err) {
          const code = err?.code;
          if ((code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') || attempt === 5) throw err;
          if (RETRY_BUF) {
            try {
              Atomics.wait(RETRY_BUF, 0, 0, 20);
            } catch {}
          }
        }
      }
    } else {
      fs.renameSync(tmp, filePath);
      try {
        fs.chmodSync(filePath, mode);
      } catch {}
    }
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
    throw err;
  }
}

export function appendJsonlSafe(filePath, record, { maxBytes = 2 * 1024 * 1024 } = {}) {
  try {
    ensurePrivateDir(path.dirname(filePath));
    try {
      const st = fs.statSync(filePath);
      if (st.size > maxBytes) {
        const bak = `${filePath}.1`;
        try {
          fs.rmSync(bak, { force: true });
          fs.renameSync(filePath, bak);
        } catch {}
      }
    } catch {}
    fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch {}
}
