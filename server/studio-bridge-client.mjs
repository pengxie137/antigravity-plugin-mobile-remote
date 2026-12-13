// studio-bridge-client.mjs: Zero-dependency read-only AGY Studio IPC & filesystem bridge
// plus hardened local git status/worktree/diff inspection helpers.

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { readJsonSafe } from './paths.mjs';

const SAFE_CID_RE = /^[A-Za-z0-9_-]{4,128}$/;
const ALLOWED_READ_METHODS = new Set(['studio.overview', 'project.gitStatus']);
const MAX_PIPE_BUFFER_BYTES = 2 * 1024 * 1024;
const MAX_DIFF_BYTES = 128 * 1024;
const MAX_UNTRACKED_BYTES = 64 * 1024;
const GIT_EXEC_TIMEOUT_MS = 4000;

export function resolveStudioPipePath(appDataDir, platform = process.platform) {
  const base = String(appDataDir || '').trim();
  if (!base) return '';
  const remoteDir = path.resolve(base, 'anti-claude', 'remote');
  const hash = crypto.createHash('sha256').update(remoteDir).digest('hex').slice(0, 16);
  if (platform === 'win32') {
    return `\\\\.\\pipe\\maga-rem-${hash}`;
  }
  return path.join(remoteDir, 'bridge.sock');
}

const SENSITIVE_BASENAME_RE =
  /^(?:\.env(?:\..+)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?|\.npmrc|\.netrc|\.pypirc|credentials(?:\..+)?|secrets?(?:\..+)?)$/i;
const SENSITIVE_EXT_RE = /\.(?:pem|key|p12|pfx|jks|keystore|kdbx)$/i;
const SENSITIVE_NAME_TOKEN_RE = /(?:^|[-_.])(?:secret|secrets|credential|credentials|private[-_]?key)(?:[-_.]|$)/i;

export function isSensitiveGitPath(relPath) {
  const norm = String(relPath || '').replace(/\\/g, '/').trim();
  if (!norm) return true;
  const parts = norm.split('/').filter(Boolean);
  if (parts.some((seg) => seg === '.git' || seg === '.ssh' || seg === '.aws')) return true;
  const base = parts[parts.length - 1] || '';
  if (SENSITIVE_BASENAME_RE.test(base)) return true;
  if (SENSITIVE_EXT_RE.test(base)) return true;
  if (SENSITIVE_NAME_TOKEN_RE.test(base)) return true;
  return false;
}

function execGit(args, { timeout = GIT_EXEC_TIMEOUT_MS, maxBuffer = 4 * 1024 * 1024 } = {}) {
  const safeArgs = ['--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false', ...args];
  return new Promise((resolve) => {
    execFile(
      'git',
      safeArgs,
      {
        timeout,
        maxBuffer,
        windowsHide: true,
        encoding: 'utf8',
        env: { ...process.env, GIT_LITERAL_PATHSPECS: '1' },
      },
      (err, stdout = '', stderr = '') => {
        if (err) {
          if (err.code === 'ERR_CHILD_PROCESS_MAXBUFFER' && stdout) {
            resolve({
              ok: true,
              stdout: String(stdout),
              stderr: String(stderr || ''),
              err: null,
              bufferTruncated: true,
            });
            return;
          }
          resolve({ ok: false, stdout: String(stdout || ''), stderr: String(stderr || ''), err, bufferTruncated: false });
          return;
        }
        resolve({ ok: true, stdout: String(stdout || ''), stderr: String(stderr || ''), err: null, bufferTruncated: false });
      }
    );
  });
}

function unquoteGitPath(rawPath) {
  const s = String(rawPath || '');
  if (s.length < 2 || !s.startsWith('"') || !s.endsWith('"')) return s;
  const inner = s.slice(1, -1);
  const bytes = [];
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === '\\' && i + 1 < inner.length) {
      const oct = inner.slice(i + 1, i + 4);
      if (/^[0-7]{3}$/.test(oct)) {
        bytes.push(parseInt(oct, 8));
        i += 3;
        continue;
      }
      const next = inner[++i];
      if (next === 'n') bytes.push(0x0a);
      else if (next === 't') bytes.push(0x09);
      else if (next === 'r') bytes.push(0x0d);
      else bytes.push(...Buffer.from(next, 'utf8'));
    } else {
      bytes.push(...Buffer.from(inner[i], 'utf8'));
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function truncateUtf8Bytes(text, maxBytes) {
  const str = String(text || '');
  const buf = Buffer.from(str, 'utf8');
  if (buf.length <= maxBytes) {
    return { text: str, truncated: false };
  }
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return { text: buf.subarray(0, end).toString('utf8'), truncated: true };
}

function isInsideRoot(realRoot, candidate) {
  const rel = path.relative(realRoot, candidate);
  if (rel === '') return true;
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

function normalizePrefs(pipePrefs, studioPrefs, daemonOptions) {
  const sources = [pipePrefs, studioPrefs, daemonOptions].filter((s) => s && typeof s === 'object');
  const pick = (getter, fallback = null) => {
    for (const s of sources) {
      const val = getter(s);
      if (val !== undefined && val !== null) return val;
    }
    return fallback;
  };

  const strOrNull = (val) => (typeof val === 'string' && val.trim() ? val.trim() : null);
  const numOrNull = (val) => {
    if (val === null || val === undefined || val === '') return null;
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
  };
  const boolOrNull = (val) => (typeof val === 'boolean' ? val : null);

  const rawHidden = pick((s) => (Array.isArray(s.hiddenModels) ? s.hiddenModels : undefined), []);
  const hiddenModels = Array.isArray(rawHidden)
    ? rawHidden.map((m) => String(m || '').trim()).filter(Boolean)
    : [];

  const rawTiers = pick(
    (s) =>
      s.defaultTierByFamily && typeof s.defaultTierByFamily === 'object' && !Array.isArray(s.defaultTierByFamily)
        ? s.defaultTierByFamily
        : undefined,
    {}
  );
  const defaultTierByFamily = {};
  if (rawTiers && typeof rawTiers === 'object') {
    for (const [k, v] of Object.entries(rawTiers)) {
      const key = String(k || '').trim();
      const val = String(v || '').trim();
      if (key && val) defaultTierByFamily[key] = val;
    }
  }

  return {
    autonomyProfile: strOrNull(pick((s) => s.autonomyProfile)),
    autoCompactMode: strOrNull(pick((s) => s.autoCompactMode ?? s.autoCompact?.mode)),
    autoCompactThresholdPct: numOrNull(pick((s) => s.autoCompactThresholdPct ?? s.autoCompact?.thresholdPct)),
    opusGateMode: strOrNull(pick((s) => s.opusGateMode ?? s.opusGate?.mode)),
    opusGateModel: strOrNull(pick((s) => s.opusGateModel ?? s.opusGate?.model)),
    anchorsMode: strOrNull(pick((s) => s.anchorsMode ?? s.anchors?.mode)),
    fleetDelegationEnabled: boolOrNull(pick((s) => s.fleetDelegationEnabled ?? s.fleet?.delegationEnabled)),
    hiddenModels,
    defaultTierByFamily,
  };
}

function normalizeOpusGate(pipeGate, diskGate) {
  const hasPipe = Boolean(pipeGate && typeof pipeGate === 'object');
  const hasDisk = Boolean(diskGate && typeof diskGate === 'object');
  if (!hasPipe && !hasDisk) return null;
  const pick = (key) => {
    if (hasPipe && pipeGate[key] !== undefined) return pipeGate[key];
    if (hasDisk && diskGate[key] !== undefined) return diskGate[key];
    return null;
  };
  return {
    pendingPlanHash: pick('pendingPlanHash'),
    blockingPlanHash: pick('blockingPlanHash'),
    blockingLandingHash: pick('blockingLandingHash'),
    activeReviewWorker: pick('activeReviewWorker'),
  };
}

function normalizeLineage(pipeLineage, diskLineage) {
  const hasPipe = Boolean(pipeLineage && typeof pipeLineage === 'object');
  const hasDisk = Boolean(diskLineage && typeof diskLineage === 'object');
  if (!hasPipe && !hasDisk) return null;

  const primary = hasPipe ? pipeLineage : diskLineage;
  const fallback = hasPipe ? diskLineage : null;

  const rootUserGoal = String(
    primary?.rootUserGoal ?? primary?.rootGoal ?? fallback?.rootUserGoal ?? fallback?.rootGoal ?? ''
  );

  const extractMilestones = (obj) => {
    if (!obj || typeof obj !== 'object') return null;
    if (Array.isArray(obj.milestones)) return obj.milestones;
    if (obj.milestones && typeof obj.milestones === 'object') {
      return Object.entries(obj.milestones).map(([stageKey, v]) => ({ stageKey, ...(v || {}) }));
    }
    return null;
  };

  const rawMilestones = extractMilestones(primary) || extractMilestones(fallback) || [];
  const milestones = rawMilestones
    .filter((m) => m && typeof m === 'object')
    .map((m) => ({
      stageKey: String(m.stageKey ?? m.stage_key ?? m.key ?? ''),
      title: String(m.title ?? ''),
      status: String(m.status ?? 'pending'),
      detail: String(m.detail ?? ''),
    }));

  const extractAnchors = (obj) => {
    if (!obj || typeof obj !== 'object') return null;
    if (Array.isArray(obj.v4Items)) return obj.v4Items;
    if (Array.isArray(obj.anchors)) return obj.anchors;
    if (Array.isArray(obj.items)) return obj.items;
    return null;
  };

  const rawAnchors = extractAnchors(primary) || extractAnchors(fallback) || [];
  const anchors = rawAnchors
    .filter((a) => a && typeof a === 'object')
    .map((a) => ({
      kind: String(a.kind ?? a.type ?? ''),
      statement: String(a.statement ?? a.summary ?? a.text ?? ''),
      detail: String(a.detail ?? ''),
    }));

  return {
    rootUserGoal,
    milestones,
    anchors,
  };
}

function normalizeWorktrees(rawList) {
  if (!Array.isArray(rawList)) return [];
  return rawList
    .filter((wt) => wt && typeof wt === 'object')
    .map((wt, idx) => ({
      path: String(wt.path ?? ''),
      branch: String(wt.branch ?? ''),
      head: String(wt.head ?? ''),
      isMain: typeof wt.isMain === 'boolean' ? wt.isMain : idx === 0,
    }));
}

function parsePorcelainStatus(stdout) {
  let branch = '';
  let ahead = 0;
  let behind = 0;
  const files = [];

  const lines = String(stdout || '').split(/\r?\n/);
  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith('## ')) {
      const hdr = line.slice(3).trim();
      const noCommits = hdr.match(/^(?:No commits yet|Initial commit) on (.+)$/i);
      if (noCommits) {
        branch = noCommits[1].trim();
      } else if (hdr.startsWith('HEAD')) {
        branch = 'HEAD';
      } else {
        const bracketMatch = hdr.match(/\[([^\]]+)\]\s*$/);
        if (bracketMatch) {
          const bracket = bracketMatch[1];
          const am = bracket.match(/ahead\s+(\d+)/i);
          const bm = bracket.match(/behind\s+(\d+)/i);
          if (am) ahead = Number(am[1]);
          if (bm) behind = Number(bm[1]);
        }
        const withoutBracket = hdr.replace(/\s*\[[^\]]+\]\s*$/, '');
        const dotIdx = withoutBracket.indexOf('...');
        branch = (dotIdx >= 0 ? withoutBracket.slice(0, dotIdx) : withoutBracket).trim();
      }
      continue;
    }

    if (line.length < 4 || line[2] !== ' ') continue;
    const x = line[0];
    const y = line[1];
    if (x === '!' && y === '!') continue;

    let rawPath = line.slice(3);
    if ((x === 'R' || x === 'C') && rawPath.includes(' -> ')) {
      rawPath = rawPath.slice(rawPath.indexOf(' -> ') + 4);
    }
    const filePath = unquoteGitPath(rawPath);
    const untracked = x === '?' && y === '?';
    const staged = !untracked && x !== ' ';
    const unstaged = !untracked && y !== ' ';
    const status = untracked ? '??' : `${x}${y}`.trim();

    files.push({
      path: filePath,
      status,
      staged,
      unstaged,
      untracked,
    });
  }

  return { branch, ahead, behind, files };
}

function parseWorktreeListPorcelain(stdout) {
  const worktrees = [];
  const blocks = String(stdout || '')
    .split(/\r?\n\r?\n/)
    .map((b) => b.trim())
    .filter(Boolean);

  blocks.forEach((block, idx) => {
    let wtPath = '';
    let head = '';
    let branch = '';
    let detached = false;

    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) {
        wtPath = line.slice('worktree '.length).trim();
      } else if (line.startsWith('HEAD ')) {
        head = line.slice('HEAD '.length).trim();
      } else if (line.startsWith('branch ')) {
        branch = line
          .slice('branch '.length)
          .trim()
          .replace(/^refs\/heads\//, '');
      } else if (line.trim() === 'detached') {
        detached = true;
      }
    }

    if (wtPath) {
      worktrees.push({
        path: wtPath,
        branch: branch || (detached ? 'HEAD' : ''),
        head,
        isMain: idx === 0,
      });
    }
  });

  return worktrees;
}

function readUntrackedPreview(fullPath, gitRelPath) {
  let fd;
  try {
    const stat = fs.statSync(fullPath);
    if (!stat.isFile()) return { diff: '', truncated: false };
    const toRead = Math.min(stat.size, MAX_UNTRACKED_BYTES + 1);
    const buf = Buffer.alloc(toRead);
    fd = fs.openSync(fullPath, 'r');
    const bytesRead = toRead > 0 ? fs.readSync(fd, buf, 0, toRead, 0) : 0;
    const truncated = stat.size > MAX_UNTRACKED_BYTES || bytesRead > MAX_UNTRACKED_BYTES;
    const slice = buf.subarray(0, Math.min(bytesRead, MAX_UNTRACKED_BYTES));

    if (slice.includes(0)) {
      return {
        diff: `--- /dev/null\n+++ b/${gitRelPath}\nBinary untracked file (${stat.size} bytes)\n`,
        truncated,
      };
    }

    const content = slice.toString('utf8');
    const lines = content ? content.replace(/\r\n/g, '\n').split('\n') : [];
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    const header = `--- /dev/null\n+++ b/${gitRelPath}\n@@ -0,0 +1,${lines.length} @@\n`;
    const body = lines.map((l) => `+${l}`).join('\n');
    return {
      diff: body ? `${header}${body}\n` : header,
      truncated,
    };
  } catch {
    return { diff: '', truncated: false };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

export class StudioBridgeClient {
  constructor({ getAppDataDir } = {}) {
    this._getAppDataDir = typeof getAppDataDir === 'function' ? getAppDataDir : () => '';
    this._reqSeq = 0;
  }

  // Strictly read-only NDJSON IPC client limited to an explicit 2-method allowlist.
  _callPipe(action, params = {}, timeoutMs = 2000) {
    return new Promise((resolve) => {
      if (!action || typeof action !== 'string' || !ALLOWED_READ_METHODS.has(action)) {
        resolve(null);
        return;
      }
      const appDataDir = String(this._getAppDataDir?.() || '').trim();
      if (!appDataDir) {
        resolve(null);
        return;
      }
      const pipePath = resolveStudioPipePath(appDataDir);
      if (!pipePath) {
        resolve(null);
        return;
      }

      const reqId = `mr-${Date.now().toString(36)}-${++this._reqSeq}`;
      let settled = false;
      let sock = null;
      let buf = '';

      const finish = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (sock) {
          try {
            sock.removeAllListeners();
            sock.destroy();
          } catch {}
          sock = null;
        }
        resolve(val);
      };

      const timer = setTimeout(() => finish(null), Math.max(50, Number(timeoutMs) || 2000));
      timer.unref?.();

      const processLine = (rawLine) => {
        const line = rawLine.trim();
        if (!line) return;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          return;
        }
        if (!msg || typeof msg !== 'object') return;
        // Ignore unsolicited tap / event frames
        if (msg.event !== undefined && msg.id === undefined) return;
        if (msg.id !== reqId) return;
        if (msg.ok === false || (msg.error && msg.result === undefined && msg.data === undefined)) {
          finish(null);
          return;
        }
        if (msg.result !== undefined) {
          finish(msg.result);
          return;
        }
        if (msg.data !== undefined) {
          finish(msg.data);
          return;
        }
        finish(msg);
      };

      try {
        sock = net.createConnection(pipePath);
      } catch {
        finish(null);
        return;
      }

      sock.setEncoding('utf8');
      sock.on('connect', () => {
        try {
          const safeParams = params && typeof params === 'object' ? { ...params } : {};
          delete safeParams.udsWriteToken;
          delete safeParams.udsToken;
          sock.write(`${JSON.stringify({ id: reqId, method: action, params: safeParams })}\n`);
        } catch {
          finish(null);
        }
      });

      sock.on('data', (chunk) => {
        if (settled) return;
        buf += chunk;
        if (buf.length > MAX_PIPE_BUFFER_BYTES) {
          finish(null);
          return;
        }
        let nlIdx;
        while ((nlIdx = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nlIdx);
          buf = buf.slice(nlIdx + 1);
          processLine(line);
          if (settled) return;
        }
      });

      sock.on('end', () => {
        if (!settled && buf.trim()) processLine(buf);
        finish(null);
      });
      sock.on('close', () => finish(null));
      sock.on('error', () => finish(null));
    });
  }

  async getStudioOverview(conversationId = '') {
    const appDataDir = String(this._getAppDataDir?.() || '').trim();
    const studioDir = appDataDir ? path.join(appDataDir, 'anti-claude') : '';
    const rawCid = String(conversationId || '').trim();
    const validCid = SAFE_CID_RE.test(rawCid) ? rawCid : '';

    const dirExists = Boolean(studioDir && fs.existsSync(studioDir));
    const studioPrefs = studioDir ? readJsonSafe(path.join(studioDir, 'studio-prefs.json'), null) : null;
    const daemonOptions = studioDir ? readJsonSafe(path.join(studioDir, 'daemon-options.json'), null) : null;
    const installState = studioDir ? readJsonSafe(path.join(studioDir, 'install-state.json'), null) : null;
    const deployMeta = studioDir ? readJsonSafe(path.join(studioDir, 'deploy-meta.json'), null) : null;
    const deployedPkgVer =
      deployMeta?.worktreePath && typeof deployMeta.worktreePath === 'string'
        ? readJsonSafe(path.join(deployMeta.worktreePath, 'package.json'), null)?.version || ''
        : '';
    const readLatestLineageFile = (dir, cid) => {
      if (!dir || !cid) return null;
      const lineageDir = path.join(dir, 'lineage-v4');
      const direct = path.join(lineageDir, `${cid}.json`);
      if (fs.existsSync(direct)) return readJsonSafe(direct, null);
      if (!fs.existsSync(lineageDir)) return null;
      try {
        const prefix = `${cid}--`;
        const matches = fs
          .readdirSync(lineageDir)
          .filter((name) => name.startsWith(prefix) && name.endsWith('.json'))
          .map((name) => {
            const full = path.join(lineageDir, name);
            try {
              return { full, mtimeMs: fs.statSync(full).mtimeMs };
            } catch {
              return null;
            }
          })
          .filter(Boolean)
          .sort((a, b) => b.mtimeMs - a.mtimeMs);
        if (matches.length > 0) return readJsonSafe(matches[0].full, null);
      } catch {}
      return null;
    };

    const lineageRaw = readLatestLineageFile(studioDir, validCid);
    const opusGateRaw =
      studioDir && validCid ? readJsonSafe(path.join(studioDir, 'opus-gate-data', `${validCid}.json`), null) : null;

    const pipeResp = await this._callPipe('studio.overview', { cascadeId: validCid });
    const pipeConnected = Boolean(pipeResp && typeof pipeResp === 'object');
    const installed = Boolean(dirExists || studioPrefs || daemonOptions || installState || pipeConnected);

    const version = String(
      pipeResp?.version ??
        pipeResp?.studioVersion ??
        installState?.version ??
        installState?.studioVersion ??
        installState?.installedVersion ??
        (deployMeta?.releaseTag || deployedPkgVer || deployMeta?.shortSha || '')
    );

    const pipeWorktrees = Array.isArray(pipeResp?.worktrees)
      ? pipeResp.worktrees
      : Array.isArray(pipeResp?.projects)
        ? pipeResp.projects.flatMap((p) => (Array.isArray(p?.worktrees) ? p.worktrees : []))
        : [];

    return {
      installed,
      pipeConnected,
      version,
      prefs: normalizePrefs(pipeResp?.studioPrefs ?? pipeResp?.prefs, studioPrefs, daemonOptions),
      opusGate: normalizeOpusGate(pipeResp?.opusGate ?? pipeResp?.activeCascade?.opusGate, opusGateRaw),
      lineage: normalizeLineage(pipeResp?.lineage ?? pipeResp?.activeCascade?.lineage, lineageRaw),
      worktrees: normalizeWorktrees(pipeWorktrees),
    };
  }

  async getProjectGitStatus(projectCwd) {
    const empty = { available: false, branch: '', ahead: 0, behind: 0, files: [], worktrees: [] };
    const cwd = String(projectCwd || '').trim();
    if (!cwd) return empty;
    try {
      if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) return empty;
    } catch {
      return empty;
    }

    const pipeRes = await this._callPipe('project.gitStatus', { projectPath: cwd });
    if (pipeRes && typeof pipeRes === 'object' && (pipeRes.available === true || Array.isArray(pipeRes.files))) {
      const files = Array.isArray(pipeRes.files)
        ? pipeRes.files
            .filter((f) => f && typeof f === 'object')
            .map((f) => ({
              path: String(f.path ?? ''),
              status: String(f.status ?? ''),
              staged: Boolean(f.staged),
              unstaged: Boolean(f.unstaged),
              untracked: Boolean(f.untracked),
            }))
        : [];
      return {
        available: true,
        branch: String(pipeRes.branch ?? ''),
        ahead: Number(pipeRes.ahead || 0),
        behind: Number(pipeRes.behind || 0),
        files,
        worktrees: normalizeWorktrees(pipeRes.worktrees),
      };
    }

    const [statusRes, wtRes] = await Promise.all([
      execGit(['-C', cwd, 'status', '--porcelain=v1', '-b']),
      execGit(['-C', cwd, 'worktree', 'list', '--porcelain']),
    ]);

    if (!statusRes.ok) return empty;

    const parsed = parsePorcelainStatus(statusRes.stdout);
    const worktrees = wtRes.ok ? parseWorktreeListPorcelain(wtRes.stdout) : [];

    return {
      available: true,
      branch: parsed.branch,
      ahead: parsed.ahead,
      behind: parsed.behind,
      files: parsed.files,
      worktrees,
    };
  }

  async getProjectGitDiff(projectCwd, relPath) {
    const cwd = String(projectCwd || '').trim();
    if (!cwd || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
      throw new Error('Invalid project directory');
    }
    if (typeof relPath !== 'string' || !relPath.trim()) {
      throw new Error('Invalid relative path: path is required');
    }
    if (relPath.includes('\0')) {
      throw new Error('Invalid relative path: null byte not allowed');
    }
    const trimmed = relPath.trim();
    if (relPath.startsWith('-') || trimmed.startsWith('-')) {
      throw new Error('Invalid relative path: leading dash not allowed');
    }
    if (path.isAbsolute(relPath) || /^[A-Za-z]:/.test(relPath) || /^[/\\]/.test(relPath)) {
      throw new Error('Invalid relative path: absolute path not allowed');
    }
    const segments = relPath.split(/[/\\]/);
    if (segments.some((seg) => seg === '..')) {
      throw new Error('Invalid relative path: path traversal not allowed');
    }
    if (isSensitiveGitPath(relPath)) {
      const err = new Error('Sensitive credential or secret file cannot be previewed remotely');
      err.code = 'forbidden';
      throw err;
    }

    const realRoot = fs.realpathSync(cwd);
    const full = path.resolve(realRoot, relPath);
    if (!isInsideRoot(realRoot, full)) {
      throw new Error('Invalid relative path: escapes project root');
    }

    let exists = false;
    let lstat = null;
    try {
      lstat = fs.lstatSync(full);
      exists = true;
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        throw err;
      }
    }

    if (exists) {
      let realFull;
      try {
        realFull = fs.realpathSync(full);
      } catch {
        throw new Error('Invalid relative path: unresolvable symlink');
      }
      if (!isInsideRoot(realRoot, realFull)) {
        throw new Error('Invalid relative path: symlink escapes project root');
      }
      if (lstat.isDirectory() || fs.statSync(realFull).isDirectory()) {
        throw new Error('Invalid relative path: target is a directory');
      }
    } else {
      // Deleted file: verify nearest existing parent directory stays within realRoot
      let probe = path.dirname(full);
      while (!fs.existsSync(probe)) {
        const next = path.dirname(probe);
        if (next === probe) break;
        probe = next;
      }
      const realParent = fs.realpathSync(probe);
      if (!isInsideRoot(realRoot, realParent)) {
        throw new Error('Invalid relative path: parent directory escapes project root');
      }
    }

    const gitRelPath = relPath.replace(/\\/g, '/');
    let diffText = '';
    let truncated = false;

    const unstagedRes = await execGit(['-C', realRoot, 'diff', '--no-ext-diff', '--no-textconv', '--', gitRelPath]);
    if (unstagedRes.ok && unstagedRes.stdout) {
      diffText = unstagedRes.stdout;
      truncated = Boolean(unstagedRes.bufferTruncated);
    } else {
      const stagedRes = await execGit([
        '-C',
        realRoot,
        'diff',
        '--cached',
        '--no-ext-diff',
        '--no-textconv',
        '--',
        gitRelPath,
      ]);
      if (stagedRes.ok && stagedRes.stdout) {
        diffText = stagedRes.stdout;
        truncated = Boolean(stagedRes.bufferTruncated);
      } else if (exists) {
        const untrackedRes = await execGit([
          '-C',
          realRoot,
          'ls-files',
          '--others',
          '--exclude-standard',
          '--',
          gitRelPath,
        ]);
        if (untrackedRes.ok && untrackedRes.stdout.trim()) {
          const preview = readUntrackedPreview(full, gitRelPath);
          diffText = preview.diff;
          truncated = preview.truncated;
        }
      }
    }

    // Defense-in-depth: reject if any diff header references a sensitive path
    if (diffText) {
      for (const line of diffText.split(/\r?\n/)) {
        const hm = line.match(/^diff --git a\/(.+) b\/(.+)$/);
        if (hm && (isSensitiveGitPath(unquoteGitPath(hm[1])) || isSensitiveGitPath(unquoteGitPath(hm[2])))) {
          const err = new Error('Sensitive credential or secret file cannot be previewed remotely');
          err.code = 'forbidden';
          throw err;
        }
      }
    }

    const capped = truncateUtf8Bytes(diffText, MAX_DIFF_BYTES);
    return {
      path: relPath,
      diff: capped.text,
      truncated: truncated || capped.truncated,
    };
  }
}
