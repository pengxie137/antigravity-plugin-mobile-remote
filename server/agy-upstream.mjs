// agy-upstream.mjs: Sanctioned bridge to Google Antigravity's ConversationService (Connect HTTP+JSON),
// agentapi CLI (`send-message` / `new-conversation`), and real-time `<appDataDir>/brain/<cid>`
// transcript.jsonl + Artifact incremental streaming with offline disk fallback.

import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  listAvailableModels,
  parseModelDisplay,
  readConversationTelemetry,
  readQuotaSnapshot,
} from './metrics-quota.mjs';
import { readJsonSafe, resolveAppDataDir, resolveSharedRuntimeDir } from './paths.mjs';

const SAFE_CID_RE = /^[A-Za-z0-9_-]{4,128}$/;
const ARTIFACT_EXT_MIME = {
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
};

function unwrapJsonString(val) {
  if (typeof val !== 'string') return val;
  const trimmed = val.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return val;
    }
  }
  return val;
}

function normalizeToolArgs(rawArgs) {
  if (!rawArgs || typeof rawArgs !== 'object') return {};
  const out = {};
  for (const [k, v] of Object.entries(rawArgs)) {
    out[k] = unwrapJsonString(v);
  }
  return out;
}

export function extractCleanUserInput(rawContent = '') {
  const str = String(rawContent || '');
  const commentsMatch = str.match(/^Comments on artifact URI:\s*([^\r\n]+)[\r\n]+([\s\S]*?)(?=<USER_REQUEST>|$)/i);
  const reqMatch = str.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);

  const parts = [];
  if (commentsMatch) {
    const uri = commentsMatch[1].trim();
    const fileBase = decodeURIComponent(uri.split('/').pop() || uri);
    const body = commentsMatch[2].trim();
    parts.push(body ? `📋 [${fileBase}] ${body}` : `📋 已审阅文档: ${fileBase}`);
  }
  if (reqMatch) {
    const reqText = reqMatch[1].trim();
    if (reqText) parts.push(reqText);
  }
  if (parts.length > 0) return parts.join('\n\n');
  return str.replace(/<ADDITIONAL_METADATA>[\s\S]*$/i, '').trim();
}

function summarizeToolCall(call) {
  const name = String(call?.name || 'tool');
  const args = normalizeToolArgs(call?.args);
  const label =
    args.toolSummary ||
    args.focus ||
    args.Role ||
    (args.Path ? `${name}: ${path.basename(String(args.Path))}` : '') ||
    (args.query ? `${name}: ${String(args.query).slice(0, 48)}` : '') ||
    (args.CommandLine ? `${name}: ${String(args.CommandLine).slice(0, 56)}` : '') ||
    name;

  const detail =
    args.CommandLine ||
    args.Path ||
    args.query ||
    args.Prompt ||
    (Array.isArray(args.steps)
      ? args.steps.map((s) => `[${s.status}] ${s.title}`).join('\n')
      : '');

  return {
    name,
    label: String(label).slice(0, 120),
    detail: detail ? String(detail).slice(0, 800) : '',
  };
}

function cleanToolResultContent(raw = '') {
  let s = String(raw || '');
  s = s.replace(/^(?:Created At:[^\n]*\n|Completed At:[^\n]*\n)+/g, '').trim();
  return s;
}

export function normalizeTranscriptStep(rawObj, fullObj = null) {
  const obj = fullObj || rawObj;
  if (!obj || typeof obj !== 'object') return null;

  const stepIndex = Number.isFinite(Number(obj.step_index)) ? Number(obj.step_index) : 0;
  const type = String(obj.type || 'GENERIC');
  const source = String(obj.source || '');
  const createdAt = obj.created_at || null;
  const status = obj.status || 'DONE';

  if (type === 'USER_INPUT' || source === 'USER_EXPLICIT') {
    const text = extractCleanUserInput(obj.content || '');
    if (!text) return null;
    // Skip auto resume boilerplate if empty
    return {
      stepIndex,
      kind: 'user',
      createdAt,
      text,
    };
  }

  if (type === 'PLANNER_RESPONSE') {
    const rawToolCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
    let stepsChecklist = null;
    for (const tc of rawToolCalls) {
      if (tc?.name === 'update_steps') {
        const normArgs = normalizeToolArgs(tc.args);
        if (Array.isArray(normArgs.steps)) {
          stepsChecklist = normArgs.steps.map((s) => ({
            title: String(s?.title || '').slice(0, 80),
            status: String(s?.status || 'pending'),
          }));
        }
      }
    }
    const toolCalls = rawToolCalls
      .filter((tc) => tc?.name !== 'update_focus' && tc?.name !== 'update_steps')
      .map(summarizeToolCall);
    const thinking = String(obj.thinking || '').trim();
    const text = String(obj.content || '').trim();
    if (!text && !thinking && toolCalls.length === 0 && !stepsChecklist) return null;
    return {
      stepIndex,
      kind: 'assistant',
      createdAt,
      model: obj.model || '',
      thinking: thinking.slice(0, 6000),
      text,
      toolCalls,
      ...(stepsChecklist ? { stepsChecklist } : {}),
    };
  }

  if (type === 'ERROR_MESSAGE') {
    return {
      stepIndex,
      kind: 'error',
      createdAt,
      text: String(obj.content || obj.error || '执行出错').slice(0, 2000),
    };
  }

  if (type === 'SYSTEM_MESSAGE') {
    const raw = String(obj.content || '');
    const noticeMatch = raw.match(/\[Notice\]\s*([^\n<]+)/i);
    if (noticeMatch) {
      return {
        stepIndex,
        kind: 'system',
        createdAt,
        text: noticeMatch[1].trim(),
      };
    }
    // Preserve messages delivered from mobile/external agentapi send-message across reloads
    const msgMatch = raw.match(
      /\[Message\][^\n]*\bsender=system\b[^\n]*\bpriority=MESSAGE_PRIORITY_HIGH\b[^\n]*\bcontent=([\s\S]*?)\s*(?:<\/SYSTEM_MESSAGE>|$)/i
    );
    if (msgMatch) {
      const body = msgMatch[1].trim();
      if (body && !/^Task id\s+"|^\[Notice\]/i.test(body)) {
        return {
          stepIndex,
          kind: 'user',
          createdAt,
          text: body,
        };
      }
    }
    return null;
  }

  if (type === 'GENERIC') {
    const cleaned = cleanToolResultContent(obj.content || '');
    if (!cleaned || cleaned === 'OK') return null;
    return {
      stepIndex,
      kind: 'tool_result',
      createdAt,
      status,
      preview: cleaned.slice(0, 220),
      output: cleaned.slice(0, 4000),
    };
  }

  return null;
}

function findDefaultAgentApiExe() {
  if (process.env.ANTIGRAVITY_AGENTAPI_EXE && fs.existsSync(process.env.ANTIGRAVITY_AGENTAPI_EXE)) {
    return process.env.ANTIGRAVITY_AGENTAPI_EXE;
  }
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const candidate = path.join(localAppData, 'Programs', 'antigravity', 'resources', 'bin', 'language_server.exe');
    if (fs.existsSync(candidate)) return candidate;
  } else if (process.platform === 'darwin') {
    for (const c of [
      '/Applications/Antigravity.app/Contents/Resources/bin/language_server',
      path.join(os.homedir(), 'Applications', 'Antigravity.app', 'Contents', 'Resources', 'bin', 'language_server'),
    ]) {
      if (fs.existsSync(c)) return c;
    }
  } else {
    for (const c of [
      '/usr/share/antigravity/resources/bin/language_server',
      '/opt/antigravity/resources/bin/language_server',
    ]) {
      if (fs.existsSync(c)) return c;
    }
  }
  return 'agentapi';
}

function isPidAlive(pid) {
  const n = Number(pid || 0);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function discoverLiveHubDaemon(appDataDir) {
  if (!appDataDir) return null;
  const daemonDir = path.join(appDataDir, 'daemon');
  if (!fs.existsSync(daemonDir)) return null;
  let files = [];
  try {
    files = fs
      .readdirSync(daemonDir)
      .filter((name) => /^hub_\d+\.json$/i.test(name))
      .map((name) => {
        const full = path.join(daemonDir, name);
        try {
          const st = fs.statSync(full);
          return { full, mtimeMs: st.mtimeMs };
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
  } catch {
    return null;
  }

  for (const item of files.slice(0, 12)) {
    const data = readJsonSafe(item.full, null);
    const httpPort = Number(data?.httpPort || 0);
    const pid = Number(data?.pid || 0);
    const csrfToken = String(data?.csrfToken || '').trim();
    if (!httpPort || !csrfToken || !pid) continue;
    if (!isPidAlive(pid)) continue;
    return {
      lsAddress: `127.0.0.1:${httpPort}`,
      csrfToken,
      pid,
      lsVersion: String(data?.lsVersion || ''),
      sourceFile: item.full,
    };
  }
  return null;
}

export class AntigravityUpstream {
  constructor({ env = process.env, sharedRuntimeDir = resolveSharedRuntimeDir(env), fetchImpl = fetch, execFileImpl = execFile } = {}) {
    this.env = env;
    this.sharedRuntimeDir = sharedRuntimeDir;
    this.fetchImpl = fetchImpl;
    this.execFileImpl = execFileImpl;
    this.overrideRuntime = {};
    this._hubCache = { checkedAt: 0, appDataDir: '', value: null };
  }

  invalidateRuntimeCache() {
    this._hubCache = { checkedAt: 0, appDataDir: '', value: null };
  }

  _getLiveHubCached(appDataDir) {
    const now = Date.now();
    if (
      this._hubCache.appDataDir === appDataDir &&
      now - this._hubCache.checkedAt < 2500 &&
      (!this._hubCache.value || isPidAlive(this._hubCache.value.pid))
    ) {
      return this._hubCache.value;
    }
    const found = discoverLiveHubDaemon(appDataDir);
    this._hubCache = { checkedAt: now, appDataDir, value: found };
    return found;
  }

  updateRuntime(patch = {}) {
    for (const key of ['lsAddress', 'csrfToken', 'agentApiExe', 'appDataDir', 'projectId', 'cwd']) {
      if (patch[key]) this.overrideRuntime[key] = patch[key];
    }
  }

  getRuntimeInfo() {
    const saved = readJsonSafe(path.join(this.sharedRuntimeDir, 'ls-runtime.json'), {}) || {};
    const appDataDir =
      this.overrideRuntime.appDataDir ||
      saved.appDataDir ||
      resolveAppDataDir(this.env);

    // Prefer live language_server daemon discovery (survives Antigravity desktop restarts automatically)
    const liveHub = this._getLiveHubCached(appDataDir);

    const rawLsAddress =
      liveHub?.lsAddress ||
      this.overrideRuntime.lsAddress ||
      this.env.ANTIGRAVITY_LS_ADDRESS ||
      saved.lsAddress ||
      '';
    const lsAddress = String(rawLsAddress).replace(/^localhost:/i, '127.0.0.1:');
    const csrfToken =
      liveHub?.csrfToken ||
      this.overrideRuntime.csrfToken ||
      this.env.ANTIGRAVITY_CSRF_TOKEN ||
      saved.csrfToken ||
      '';
    const agentApiExe =
      this.overrideRuntime.agentApiExe ||
      this.env.ANTIGRAVITY_AGENTAPI_EXE ||
      saved.agentApiExe ||
      findDefaultAgentApiExe();
    const projects = { ...(saved.projects && typeof saved.projects === 'object' ? saved.projects : {}) };
    const envPid = this.overrideRuntime.projectId || this.env.ANTIGRAVITY_PROJECT_ID || '';
    const envCwd = this.overrideRuntime.cwd || process.cwd();
    if (envPid && !projects[envPid]) {
      projects[envPid] = {
        projectId: envPid,
        cwd: envCwd,
        name: path.basename(envCwd) || envCwd,
      };
    }

    return {
      lsAddress,
      csrfToken,
      agentApiExe,
      appDataDir,
      lastProjectId: envPid || saved.lastProjectId || '',
      projects,
    };
  }

  async checkHealth() {
    const rt = this.getRuntimeInfo();
    if (!rt.lsAddress) {
      return { lsConnected: false, lsAddress: '', appDataDir: rt.appDataDir, projects: Object.values(rt.projects) };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1200);
    try {
      const res = await this.fetchImpl(`http://${rt.lsAddress}/healthz`, { signal: controller.signal });
      await res.body?.cancel().catch(() => {});
      return {
        lsConnected: res.ok,
        lsAddress: rt.lsAddress,
        appDataDir: rt.appDataDir,
        projects: Object.values(rt.projects),
      };
    } catch {
      return {
        lsConnected: false,
        lsAddress: rt.lsAddress,
        appDataDir: rt.appDataDir,
        projects: Object.values(rt.projects),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async callConversationRpc(method, body = {}, { _retried = false } = {}) {
    const rt = this.getRuntimeInfo();
    if (!rt.lsAddress || !rt.csrfToken) {
      throw new Error('Language Server 连接参数尚未就绪，请在 Antigravity 中触发任意对话或刷新面板');
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    try {
      const res = await this.fetchImpl(`http://${rt.lsAddress}/product.v1.ConversationService/${method}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': rt.csrfToken,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await res.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : {};
      } catch {
        throw new Error(`ConversationService/${method} 返回非 JSON (HTTP ${res.status}): ${text.slice(0, 180)}`);
      }
      if (!res.ok) {
        if ((res.status === 401 || res.status === 403) && !_retried) {
          this.invalidateRuntimeCache();
          return this.callConversationRpc(method, body, { _retried: true });
        }
        throw new Error(json?.message || `ConversationService/${method} 失败 (HTTP ${res.status})`);
      }
      return json;
    } catch (err) {
      if (!_retried) {
        this.invalidateRuntimeCache();
        const fresh = this.getRuntimeInfo();
        if (fresh.lsAddress && (fresh.lsAddress !== rt.lsAddress || fresh.csrfToken !== rt.csrfToken)) {
          return this.callConversationRpc(method, body, { _retried: true });
        }
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  _decorateConversation(raw, rt) {
    const id = String(raw?.id || '');
    const pid = String(raw?.metadata?.projectId || raw?.projectId || '');
    const proj = pid ? rt.projects[pid] : null;
    const artifacts = this.listArtifacts(id);
    const title =
      raw?.annotations?.title ||
      raw?.state?.summary ||
      this._fallbackTitleFromBrain(id, rt.appDataDir) ||
      `对话 ${id.slice(0, 8)}`;

    return {
      id,
      title,
      summary: raw?.state?.summary || '',
      runState: raw?.state?.runState || this._inferRunStateFromBrain(id, rt.appDataDir),
      updateTime: raw?.state?.updateTime || raw?.updateTime || new Date().toISOString(),
      createTime: raw?.metadata?.createTime || raw?.createTime || new Date().toISOString(),
      projectId: pid,
      projectName: proj?.name || (pid ? `项目 ${pid.slice(0, 6)}` : ''),
      projectCwd: proj?.cwd || '',
      pinned: Boolean(raw?.annotations?.pinned),
      starred: Boolean(raw?.annotations?.starred),
      archived: Boolean(raw?.annotations?.archived),
      tags: raw?.annotations?.tags || raw?.metadata?.tags || [],
      artifactCount: artifacts.length,
      hasPlan: artifacts.some((a) => a.isPlan),
    };
  }

  async listConversations({ pageSize = 50, includeArchived = false, projectId = '', query = '' } = {}) {
    const rt = this.getRuntimeInfo();
    let list = [];
    let source = 'rpc';
    try {
      const reqBody = {
        pageSize: Math.min(100, Math.max(1, Number(pageSize) || 50)),
        includeArchived: Boolean(includeArchived),
      };
      if (projectId) reqBody.projectId = String(projectId);
      const res = await this.callConversationRpc('ListConversations', reqBody);
      list = (res?.conversations || []).map((c) => this._decorateConversation(c, rt));
    } catch {
      source = 'disk_fallback';
      list = this._scanBrainConversations(rt, { includeArchived });
    }

    const q = String(query || '').trim().toLowerCase();
    if (q) {
      list = list.filter(
        (c) =>
          c.title.toLowerCase().includes(q) ||
          c.summary.toLowerCase().includes(q) ||
          c.projectName.toLowerCase().includes(q) ||
          c.id.toLowerCase().includes(q)
      );
    }

    list.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return String(b.updateTime).localeCompare(String(a.updateTime));
    });
    return { conversations: list, source };
  }

  async getConversation(conversationId) {
    if (!SAFE_CID_RE.test(String(conversationId || ''))) {
      throw new Error('无效的 conversationId');
    }
    const rt = this.getRuntimeInfo();
    try {
      const raw = await this.callConversationRpc('GetConversation', { conversationId });
      const conv = raw?.conversation || raw;
      return this._decorateConversation(conv, rt);
    } catch {
      const scanned = this._scanBrainConversations(rt, { onlyId: conversationId });
      if (scanned.length > 0) return scanned[0];
      throw new Error(`未找到对话: ${conversationId}`);
    }
  }

  async createConversation({ title = '', model = 'flash', projectId = '', prompt = '' } = {}) {
    const rt = this.getRuntimeInfo();
    const effectiveProjectId = projectId || rt.lastProjectId || '';
    const body = {};
    if (effectiveProjectId) body.projectId = effectiveProjectId;
    if (title) body.title = String(title).slice(0, 120);
    if (model) body.model = String(model);
    if (prompt && String(prompt).trim()) {
      body.prompt = [{ text: String(prompt).trim() }];
    }

    try {
      const res = await this.callConversationRpc('CreateConversation', body);
      const conv = res?.conversation || res;
      return this._decorateConversation(conv, rt);
    } catch (rpcErr) {
      if (!prompt || !String(prompt).trim()) throw rpcErr;
      // Fallback to agentapi new-conversation
      const args = ['agentapi', 'new-conversation'];
      if (model) args.push(`--model=${model}`);
      if (title) args.push(`--title=${title}`);
      args.push(String(prompt).trim());
      const stdout = await this._execAgentApi(args, rt, effectiveProjectId);
      const idMatch = stdout.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
      return {
        id: idMatch ? idMatch[0] : '',
        title: title || String(prompt).trim().slice(0, 48),
        runState: 'RUN_STATE_RUNNING',
        rawOutput: stdout.trim(),
      };
    }
  }

  async updateConversation(conversationId, annotations = {}) {
    if (!SAFE_CID_RE.test(String(conversationId || ''))) {
      throw new Error('无效的 conversationId');
    }
    const clean = {};
    if (typeof annotations.title === 'string') clean.title = annotations.title.slice(0, 120);
    if (typeof annotations.pinned === 'boolean') clean.pinned = annotations.pinned;
    if (typeof annotations.starred === 'boolean') clean.starred = annotations.starred;
    if (typeof annotations.archived === 'boolean') clean.archived = annotations.archived;

    const rt = this.getRuntimeInfo();
    const res = await this.callConversationRpc('UpdateConversation', {
      conversationId,
      annotations: clean,
    });
    return this._decorateConversation(res?.conversation || res, rt);
  }

  async sendMessageToConversation(conversationId, content, { title = '', projectId = null } = {}) {
    const cid = String(conversationId || '').trim();
    const text = String(content || '').trim();
    if (!SAFE_CID_RE.test(cid)) throw new Error('无效的 conversationId');
    if (!text) throw new Error('消息内容不能为空');

    let targetProjectId = projectId;
    if (targetProjectId === null || targetProjectId === undefined) {
      try {
        const conv = await this.getConversation(cid);
        targetProjectId = conv?.projectId || '';
      } catch {
        targetProjectId = '';
      }
    }

    const args = ['agentapi', 'send-message'];
    if (title) args.push(`--title=${String(title).slice(0, 80)}`);
    args.push(cid, text);

    const execOpts = {
      conversationId: cid,
      projectId: String(targetProjectId || ''),
      explicitProject: true,
    };

    try {
      const rt = this.getRuntimeInfo();
      const stdout = await this._execAgentApi(args, rt, execOpts);
      return { ok: true, conversationId: cid, output: stdout.trim() };
    } catch (err) {
      // If Antigravity LS restarted right before this send, refresh hub discovery and retry once
      this.invalidateRuntimeCache();
      const freshRt = this.getRuntimeInfo();
      const stdout = await this._execAgentApi(args, freshRt, execOpts);
      return { ok: true, conversationId: cid, output: stdout.trim() };
    }
  }

  getConversationTelemetry(conversationId) {
    const rt = this.getRuntimeInfo();
    return readConversationTelemetry(conversationId, rt.appDataDir);
  }

  getQuotaAndModels(conversationId = '') {
    const rt = this.getRuntimeInfo();
    return {
      telemetry: conversationId ? readConversationTelemetry(conversationId, rt.appDataDir) : null,
      quota: readQuotaSnapshot(rt.appDataDir),
      models: listAvailableModels(rt.appDataDir),
    };
  }

  async compactConversation(conversationId, instructions = '') {
    const cid = String(conversationId || '').trim();
    if (!SAFE_CID_RE.test(cid)) throw new Error('无效的 conversationId');
    const suffix = String(instructions || '').trim();
    const cmd = suffix ? `/compact ${suffix}` : '/compact';
    return this.sendMessageToConversation(cid, cmd);
  }

  async switchConversationModel({ conversationId = '', model, prompt = '', title = '' } = {}) {
    const targetModel = String(model || '').trim();
    if (!targetModel) throw new Error('未指定目标模型');

    const cid = String(conversationId || '').trim();
    if (!cid) {
      const created = await this.createConversation({
        title,
        model: targetModel,
        prompt: String(prompt || '').trim() || '你好，请准备开始新的任务。',
      });
      return { conversation: created, model: parseModelDisplay(targetModel) };
    }

    const prevConv = await this.getConversation(cid);
    const recent = this.readTranscriptEntries(cid, { limit: 6 });
    const arts = this.listArtifacts(cid);
    const digestLines = [];
    for (const entry of recent.entries || []) {
      if (entry.kind === 'user' && entry.text) {
        digestLines.push(`- 用户: ${entry.text.replace(/\s+/g, ' ').slice(0, 180)}`);
      } else if (entry.kind === 'assistant' && entry.text) {
        digestLines.push(`- 助手: ${entry.text.replace(/\s+/g, ' ').slice(0, 220)}`);
      }
    }

    const headerParts = [
      `请继续承接上一轮对话 [${prevConv.title}](conversation://${cid}) 的上下文与工作进度。`,
    ];
    if (arts.length > 0) {
      headerParts.push(`关联产物文件：${arts.map((a) => a.name).join(', ')}`);
    }
    if (digestLines.length > 0) {
      headerParts.push(`近期对话摘要：\n${digestLines.join('\n')}`);
    }
    const userInstruction = String(prompt || '').trim() || '请基于上述上下文确认当前状态并等待或继续下一步。';
    headerParts.push(`当前任务指令：\n${userInstruction}`);

    const parsedModel = parseModelDisplay(targetModel);
    const nextTitle = title || prevConv.title;
    const created = await this.createConversation({
      title: nextTitle,
      model: parsedModel.modelId || targetModel,
      projectId: prevConv.projectId || '',
      prompt: headerParts.join('\n\n'),
    });

    return {
      conversation: created,
      previousConversationId: cid,
      model: parsedModel,
    };
  }

  _execAgentApi(args, rt, projectOrOpts = '') {
    const opts =
      typeof projectOrOpts === 'object' && projectOrOpts !== null
        ? projectOrOpts
        : { projectId: String(projectOrOpts || ''), explicitProject: false };

    return new Promise((resolve, reject) => {
      const env = { ...this.env };
      // Strip inherited parent-conversation context and proxy vars so Go agentapi connects
      // directly to loopback LS with the exact target conversation's project scope.
      for (const k of [
        'ANTIGRAVITY_TRAJECTORY_ID',
        'ANTIGRAVITY_SOURCE_METADATA',
        'ANTIGRAVITY_CONVERSATION_ID',
        'ANTIGRAVITY_PROJECT_ID',
        'HTTP_PROXY',
        'HTTPS_PROXY',
        'ALL_PROXY',
        'http_proxy',
        'https_proxy',
        'all_proxy',
      ]) {
        delete env[k];
      }
      env.NO_PROXY = '127.0.0.1,localhost,::1';
      env.no_proxy = '127.0.0.1,localhost,::1';

      if (rt.lsAddress) env.ANTIGRAVITY_LS_ADDRESS = rt.lsAddress;
      if (rt.csrfToken) env.ANTIGRAVITY_CSRF_TOKEN = rt.csrfToken;
      if (rt.appDataDir) env.ANTIGRAVITY_APP_DATA_DIR = rt.appDataDir;
      if (opts.conversationId) env.ANTIGRAVITY_CONVERSATION_ID = String(opts.conversationId);

      const resolvedPid = opts.explicitProject ? opts.projectId : opts.projectId || rt.lastProjectId;
      if (resolvedPid && resolvedPid !== 'outside-of-project') {
        env.ANTIGRAVITY_PROJECT_ID = resolvedPid;
      }

      const exe = rt.agentApiExe || findDefaultAgentApiExe();
      const finalArgs = path.basename(exe).toLowerCase().startsWith('agentapi') ? args.slice(1) : args;

      this.execFileImpl(
        exe,
        finalArgs,
        { env, timeout: 10_000, windowsHide: true, maxBuffer: 1024 * 1024 },
        (err, stdout, stderr) => {
          const outText = String(stdout || '').trim();
          const errText = String(stderr || '').trim();
          if (err) {
            let parsedErr = '';
            if (outText.startsWith('{')) {
              try {
                const j = JSON.parse(outText);
                if (j?.error) parsedErr = String(j.error);
              } catch {}
            }
            reject(new Error((parsedErr || errText || err.message || 'agentapi 调用失败').trim()));
            return;
          }
          resolve(outText);
        }
      );
    });
  }

  // ---------- Brain Transcript & Artifact Readers ----------

  _brainConvDir(conversationId, appDataDir = this.getRuntimeInfo().appDataDir) {
    if (!SAFE_CID_RE.test(String(conversationId || ''))) return null;
    return path.join(appDataDir, 'brain', String(conversationId));
  }

  _fallbackTitleFromBrain(conversationId, appDataDir) {
    const convDir = this._brainConvDir(conversationId, appDataDir);
    if (!convDir) return '';
    const transcriptPath = path.join(convDir, '.system_generated', 'logs', 'transcript.jsonl');
    try {
      if (!fs.existsSync(transcriptPath)) return '';
      const fd = fs.openSync(transcriptPath, 'r');
      const buf = Buffer.alloc(16384);
      const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
      fs.closeSync(fd);
      const head = buf.subarray(0, bytes).toString('utf8');
      for (const line of head.split('\n')) {
        if (!line.trim()) continue;
        try {
          const obj = JSON.parse(line);
          if (obj.type === 'USER_INPUT' || obj.source === 'USER_EXPLICIT') {
            const clean = extractCleanUserInput(obj.content || '').replace(/\s+/g, ' ').trim();
            if (clean) return clean.slice(0, 64);
          }
        } catch {}
      }
    } catch {}
    return '';
  }

  _inferRunStateFromBrain(conversationId, appDataDir) {
    const convDir = this._brainConvDir(conversationId, appDataDir);
    if (!convDir) return 'RUN_STATE_IDLE';
    const transcriptPath = path.join(convDir, '.system_generated', 'logs', 'transcript.jsonl');
    try {
      const st = fs.statSync(transcriptPath);
      if (Date.now() - st.mtimeMs > 180_000) return 'RUN_STATE_IDLE';
      const size = st.size;
      const readLen = Math.min(size, 32768);
      const fd = fs.openSync(transcriptPath, 'r');
      const buf = Buffer.alloc(readLen);
      fs.readSync(fd, buf, 0, readLen, size - readLen);
      fs.closeSync(fd);
      const lines = buf.toString('utf8').trim().split('\n').filter(Boolean);
      const last = lines.length ? JSON.parse(lines[lines.length - 1]) : null;
      if (last?.type === 'PLANNER_RESPONSE' && Array.isArray(last.tool_calls) && last.tool_calls.length > 0) {
        return 'RUN_STATE_RUNNING';
      }
      if (last?.type === 'USER_INPUT') return 'RUN_STATE_RUNNING';
    } catch {}
    return 'RUN_STATE_IDLE';
  }

  _scanBrainConversations(rt, { onlyId = '' } = {}) {
    const brainRoot = path.join(rt.appDataDir, 'brain');
    if (!fs.existsSync(brainRoot)) return [];
    const dirs = onlyId ? [onlyId] : fs.readdirSync(brainRoot);
    const out = [];
    for (const id of dirs) {
      if (!SAFE_CID_RE.test(id)) continue;
      const transcriptPath = path.join(brainRoot, id, '.system_generated', 'logs', 'transcript.jsonl');
      try {
        const st = fs.statSync(transcriptPath);
        const artifacts = this.listArtifacts(id);
        out.push({
          id,
          title: this._fallbackTitleFromBrain(id, rt.appDataDir) || `对话 ${id.slice(0, 8)}`,
          summary: '',
          runState: this._inferRunStateFromBrain(id, rt.appDataDir),
          updateTime: new Date(st.mtimeMs).toISOString(),
          createTime: new Date(st.birthtimeMs || st.mtimeMs).toISOString(),
          projectId: '',
          projectName: '',
          projectCwd: '',
          pinned: false,
          starred: false,
          archived: false,
          tags: [],
          artifactCount: artifacts.length,
          hasPlan: artifacts.some((a) => a.isPlan),
        });
      } catch {}
    }
    return out;
  }

  readTranscriptEntries(conversationId, { limit = 80, beforeStep = null } = {}) {
    const rt = this.getRuntimeInfo();
    const convDir = this._brainConvDir(conversationId, rt.appDataDir);
    if (!convDir) return { entries: [], hasMore: false, nextBeforeStep: null, byteLength: 0 };

    const compactFile = path.join(convDir, '.system_generated', 'logs', 'transcript.jsonl');
    const fullFile = path.join(convDir, '.system_generated', 'logs', 'transcript_full.jsonl');
    if (!fs.existsSync(compactFile)) {
      return { entries: [], hasMore: false, nextBeforeStep: null, byteLength: 0 };
    }

    const rawBuf = fs.readFileSync(compactFile);
    const byteLength = rawBuf.length;
    const rawLines = rawBuf.toString('utf8').split('\n');

    // Lazily load full lines only if needed for truncated user/assistant messages
    let fullLines = null;
    const getFullObj = (lineIdx) => {
      if (fullLines === null) {
        try {
          fullLines = fs.existsSync(fullFile) ? fs.readFileSync(fullFile, 'utf8').split('\n') : [];
        } catch {
          fullLines = [];
        }
      }
      const fl = fullLines[lineIdx];
      if (!fl) return null;
      try {
        return JSON.parse(fl);
      } catch {
        return null;
      }
    };

    const parsed = [];
    for (let i = 0; i < rawLines.length; i++) {
      const line = rawLines[i].trim();
      if (!line) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      let fullObj = null;
      if (
        Array.isArray(obj.truncated_fields) &&
        obj.truncated_fields.includes('content') &&
        (obj.type === 'PLANNER_RESPONSE' || obj.type === 'USER_INPUT')
      ) {
        fullObj = getFullObj(i);
      }
      const norm = normalizeTranscriptStep(obj, fullObj);
      if (!norm) continue;

      // Fold consecutive tool_result into preceding assistant message's toolOutputs for clean mobile UI
      if (norm.kind === 'tool_result' && parsed.length > 0 && parsed[parsed.length - 1].kind === 'assistant') {
        const prev = parsed[parsed.length - 1];
        if (!prev.toolResults) prev.toolResults = [];
        if (prev.toolResults.length < 12) {
          prev.toolResults.push({
            stepIndex: norm.stepIndex,
            status: norm.status,
            preview: norm.preview,
            output: norm.output,
          });
        }
        continue;
      }
      parsed.push(norm);
    }

    let filtered = parsed;
    if (beforeStep !== null && beforeStep !== undefined && Number.isFinite(Number(beforeStep))) {
      const cutoff = Number(beforeStep);
      filtered = parsed.filter((item) => item.stepIndex < cutoff);
    }

    const safeLimit = Math.min(200, Math.max(10, Number(limit) || 80));
    const hasMore = filtered.length > safeLimit;
    const slice = hasMore ? filtered.slice(filtered.length - safeLimit) : filtered;
    const nextBeforeStep = hasMore && slice.length > 0 ? slice[0].stepIndex : null;

    return {
      entries: slice,
      hasMore,
      nextBeforeStep,
      byteLength,
    };
  }

  readIncrementalTranscript(conversationId, fromByteOffset = 0) {
    const rt = this.getRuntimeInfo();
    const convDir = this._brainConvDir(conversationId, rt.appDataDir);
    if (!convDir) return { entries: [], nextByteOffset: fromByteOffset };

    const compactFile = path.join(convDir, '.system_generated', 'logs', 'transcript.jsonl');
    if (!fs.existsSync(compactFile)) return { entries: [], nextByteOffset: 0 };

    const st = fs.statSync(compactFile);
    if (st.size <= fromByteOffset) {
      return { entries: [], nextByteOffset: st.size };
    }

    const readLen = st.size - fromByteOffset;
    const fd = fs.openSync(compactFile, 'r');
    const buf = Buffer.alloc(readLen);
    fs.readSync(fd, buf, 0, readLen, fromByteOffset);
    fs.closeSync(fd);

    const chunkText = buf.toString('utf8');
    const lastNewline = chunkText.lastIndexOf('\n');
    if (lastNewline < 0) {
      return { entries: [], nextByteOffset: fromByteOffset };
    }

    const completeText = chunkText.slice(0, lastNewline + 1);
    const consumedBytes = Buffer.byteLength(completeText, 'utf8');
    const nextByteOffset = fromByteOffset + consumedBytes;

    const entries = [];
    for (const line of completeText.split('\n')) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line);
        const norm = normalizeTranscriptStep(obj, null);
        if (norm) entries.push(norm);
      } catch {}
    }

    return { entries, nextByteOffset };
  }

  listArtifacts(conversationId) {
    const convDir = this._brainConvDir(conversationId);
    if (!convDir || !fs.existsSync(convDir)) return [];
    const out = [];
    try {
      for (const ent of fs.readdirSync(convDir, { withFileTypes: true })) {
        if (!ent.isFile() || ent.name.startsWith('.')) continue;
        const ext = path.extname(ent.name).toLowerCase();
        if (!ARTIFACT_EXT_MIME[ext]) continue;
        const full = path.join(convDir, ent.name);
        const st = fs.statSync(full);
        out.push({
          name: ent.name,
          ext,
          mime: ARTIFACT_EXT_MIME[ext],
          size: st.size,
          updatedAt: st.mtimeMs,
          isPlan: /(?:^|[_-])plan\.md$/i.test(ent.name) || ent.name.toLowerCase() === 'implementation_plan.md',
          isWalkthrough: /walkthrough/i.test(ent.name),
          isImage: ext === '.png' || ext === '.jpg' || ext === '.jpeg' || ext === '.webp' || ext === '.gif' || ext === '.svg',
        });
      }
    } catch {}
    out.sort((a, b) => Number(b.isPlan) - Number(a.isPlan) || b.updatedAt - a.updatedAt);
    return out;
  }

  readArtifactSafe(conversationId, fileName) {
    const convDir = this._brainConvDir(conversationId);
    const base = String(fileName || '').trim();
    if (!convDir || !base || base.includes('/') || base.includes('\\') || base.includes('..') || base.includes('\0')) {
      return null;
    }
    const ext = path.extname(base).toLowerCase();
    const mime = ARTIFACT_EXT_MIME[ext];
    if (!mime) return null;

    try {
      const convReal = fs.realpathSync(convDir);
      const targetReal = fs.realpathSync(path.join(convDir, base));
      const prefix = convReal.endsWith(path.sep) ? convReal : convReal + path.sep;
      if (!targetReal.startsWith(prefix)) return null;
      const st = fs.statSync(targetReal);
      if (!st.isFile() || st.size > 8 * 1024 * 1024) return null;
      const buffer = fs.readFileSync(targetReal);
      const isBinary = mime.startsWith('image/');
      return {
        name: base,
        mime,
        size: st.size,
        updatedAt: st.mtimeMs,
        isBinary,
        buffer,
        text: isBinary ? undefined : buffer.toString('utf8'),
      };
    } catch {
      return null;
    }
  }

  readWorkspaceFileSafe(rawFilePathOrUri) {
    let target = String(rawFilePathOrUri || '').trim();
    if (!target || target.includes('\0')) return null;
    if (target.startsWith('file://')) {
      try {
        const u = new URL(target);
        target = decodeURIComponent(u.pathname);
        if (process.platform === 'win32' && /^\/[A-Za-z]:/.test(target)) {
          target = target.slice(1);
        }
      } catch {
        return null;
      }
    }
    // Strip optional #L10-L20 anchor
    target = target.replace(/#L\d+(?:-L?\d+)?$/i, '');

    const rt = this.getRuntimeInfo();
    const allowedRoots = Object.values(rt.projects || {})
      .map((p) => p?.cwd)
      .filter(Boolean);
    if (allowedRoots.length === 0) return null;

    try {
      const fileReal = fs.realpathSync(target);
      const isInsideProject = allowedRoots.some((rootDir) => {
        try {
          const rootReal = fs.realpathSync(rootDir);
          const prefix = rootReal.endsWith(path.sep) ? rootReal : rootReal + path.sep;
          return fileReal.startsWith(prefix);
        } catch {
          return false;
        }
      });
      if (!isInsideProject) return null;

      const st = fs.statSync(fileReal);
      if (!st.isFile() || st.size > 256 * 1024) return null;
      const buf = fs.readFileSync(fileReal);
      if (buf.includes(0)) return null; // binary file guard
      return {
        name: path.basename(fileReal),
        path: fileReal,
        size: st.size,
        text: buf.toString('utf8'),
      };
    } catch {
      return null;
    }
  }
}

export class TranscriptHub extends EventEmitter {
  constructor(upstream, { pollIntervalMs = 1000 } = {}) {
    super();
    this.upstream = upstream;
    this.pollIntervalMs = pollIntervalMs;
    this.watchers = new Map(); // cid -> { subs: Set<client>, byteOffset, runState, artifactKey, fsWatcher, timer }
  }

  subscribe(conversationId, client, initialByteOffset = null) {
    if (!SAFE_CID_RE.test(String(conversationId || ''))) return;
    let entry = this.watchers.get(conversationId);
    if (!entry) {
      const convDir = this.upstream._brainConvDir(conversationId);
      const logFile = convDir ? path.join(convDir, '.system_generated', 'logs', 'transcript.jsonl') : '';
      let startOffset = 0;
      if (initialByteOffset !== null && Number.isFinite(Number(initialByteOffset))) {
        startOffset = Number(initialByteOffset);
      } else if (logFile && fs.existsSync(logFile)) {
        try {
          startOffset = fs.statSync(logFile).size;
        } catch {}
      }

      entry = {
        conversationId,
        subs: new Set(),
        byteOffset: startOffset,
        runState: '',
        artifactSig: this._artifactSignature(conversationId),
        fsWatcher: null,
        timer: null,
        checking: false,
      };

      const logDir = logFile ? path.dirname(logFile) : '';
      if (logDir && fs.existsSync(logDir)) {
        try {
          entry.fsWatcher = fs.watch(logDir, () => this._tick(entry));
          entry.fsWatcher.on('error', () => {});
        } catch {}
      }
      entry.timer = setInterval(() => this._tick(entry), this.pollIntervalMs);
      entry.timer.unref?.();
      this.watchers.set(conversationId, entry);
    }
    entry.subs.add(client);
  }

  unsubscribe(conversationId, client) {
    const entry = this.watchers.get(conversationId);
    if (!entry) return;
    entry.subs.delete(client);
    if (entry.subs.size === 0) {
      this._disposeEntry(entry);
      this.watchers.delete(conversationId);
    }
  }

  unsubscribeAllForClient(client) {
    for (const [cid, entry] of this.watchers.entries()) {
      entry.subs.delete(client);
      if (entry.subs.size === 0) {
        this._disposeEntry(entry);
        this.watchers.delete(cid);
      }
    }
  }

  async nudgeConversation(conversationId) {
    const entry = this.watchers.get(conversationId);
    if (entry) await this._tick(entry);
  }

  _artifactSignature(conversationId) {
    return this.upstream
      .listArtifacts(conversationId)
      .map((a) => `${a.name}:${a.size}:${Math.floor(a.updatedAt)}`)
      .join('|');
  }

  async _tick(entry) {
    if (entry.checking || entry.subs.size === 0) return;
    entry.checking = true;
    try {
      const cid = entry.conversationId;
      const { entries, nextByteOffset } = this.upstream.readIncrementalTranscript(cid, entry.byteOffset);
      entry.byteOffset = nextByteOffset;
      if (entries.length > 0) {
        this._broadcast(entry, 'session.delta', {
          conversationId: cid,
          entries,
          telemetry: this.upstream.getConversationTelemetry(cid),
        });
      }

      const nextArtSig = this._artifactSignature(cid);
      if (nextArtSig !== entry.artifactSig) {
        entry.artifactSig = nextArtSig;
        this._broadcast(entry, 'artifact.updated', {
          conversationId: cid,
          artifacts: this.upstream.listArtifacts(cid),
        });
      }

      try {
        const conv = await this.upstream.getConversation(cid);
        if (conv?.runState && conv.runState !== entry.runState) {
          const prev = entry.runState;
          entry.runState = conv.runState;
          this._broadcast(entry, 'session.state', {
            conversationId: cid,
            runState: conv.runState,
            prevRunState: prev,
            title: conv.title,
            updateTime: conv.updateTime,
            telemetry: this.upstream.getConversationTelemetry(cid),
          });
        }
      } catch {}
    } finally {
      entry.checking = false;
    }
  }

  _broadcast(entry, eventName, data) {
    for (const client of entry.subs) {
      try {
        client.sendJson({ t: 'evt', e: eventName, d: data });
      } catch {}
    }
  }

  _disposeEntry(entry) {
    if (entry.fsWatcher) {
      try {
        entry.fsWatcher.close();
      } catch {}
      entry.fsWatcher = null;
    }
    if (entry.timer) {
      clearInterval(entry.timer);
      entry.timer = null;
    }
  }

  closeAll() {
    for (const entry of this.watchers.values()) this._disposeEntry(entry);
    this.watchers.clear();
  }
}
