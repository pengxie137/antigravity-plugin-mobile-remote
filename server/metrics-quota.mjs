// metrics-quota.mjs: Zero-dependency read-only SQLite + Protobuf conversation telemetry engine,
// Antigravity dual-pool quota reader (Gemini & Claude/GPT 5h/Weekly), and Model + Effort catalog.

import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readJsonSafe } from './paths.mjs';

let DatabaseSync = null;
try {
  const req = createRequire(import.meta.url);
  ({ DatabaseSync } = req('node:sqlite'));
} catch {}

const SAFE_CID_RE = /^[A-Za-z0-9_-]{4,128}$/;
const FIVE_HOURS_SEC = 5 * 3600;
const SEVEN_DAYS_SEC = 7 * 86400;

export const MODEL_FAMILIES = [
  {
    id: 'gemini-4-carbon',
    name: 'Gemini 4 Carbon',
    shortName: 'Carbon',
    provider: 'gemini',
    color: '#d97706',
    description: '旗舰深度架构与复杂推理模型',
    efforts: [
      { tier: 'low', label: 'Low', modelId: 'gemini-4-carbon-low' },
      { tier: 'medium', label: 'Medium', modelId: 'gemini-4-carbon-medium' },
      { tier: 'high', label: 'High', modelId: 'gemini-4-carbon-high' },
    ],
    defaultTier: 'medium',
  },
  {
    id: 'gemini-4-neon',
    name: 'Gemini 4 Neon',
    shortName: 'Neon',
    provider: 'gemini',
    color: '#3b82f6',
    description: '全能前沿推理模型，支持 Extra 极高思考档位',
    efforts: [
      { tier: 'low', label: 'Low', modelId: 'gemini-4-neon-low' },
      { tier: 'medium', label: 'Medium', modelId: 'gemini-4-neon-medium' },
      { tier: 'high', label: 'High', modelId: 'gemini-4-neon-high' },
      { tier: 'xhigh', label: 'Extra', modelId: 'gemini-4-neon-xhigh' },
    ],
    defaultTier: 'medium',
  },
  {
    id: 'gemini-4-hydrogen',
    name: 'Gemini 4 Hydrogen',
    shortName: 'Hydrogen',
    provider: 'gemini',
    color: '#06b6d4',
    description: '高速高性价比主力编码模型',
    efforts: [
      { tier: 'low', label: 'Low', modelId: 'gemini-4-hydrogen-tiered-low' },
      { tier: 'medium', label: 'Medium', modelId: 'gemini-4-hydrogen-tiered-medium' },
      { tier: 'high', label: 'High', modelId: 'gemini-4-hydrogen-tiered-high' },
      { tier: 'xhigh', label: 'Extra', modelId: 'gemini-4-hydrogen-tiered-xhigh' },
    ],
    defaultTier: 'high',
  },
  {
    id: 'orchestrator',
    name: 'Orchestrator',
    shortName: 'Orchestrator',
    provider: 'gemini',
    color: '#8b5cf6',
    description: '自动协同旗舰规划器 (Planner) 与高速执行器 (Executor)',
    efforts: [{ tier: '', label: 'Auto', modelId: 'gemini-pro-orchestrator' }],
    defaultTier: '',
  },
  {
    id: 'claude-opus-5-5',
    name: 'Claude Opus 5.5',
    shortName: 'Opus 5.5',
    provider: 'claude',
    color: '#e07b53',
    description: 'Anthropic 旗舰深度思考与代码审查模型',
    efforts: [
      { tier: 'low', label: 'Low', modelId: 'claude-opus-5-5-low' },
      { tier: 'medium', label: 'Medium', modelId: 'claude-opus-5-5-medium' },
      { tier: 'high', label: 'High', modelId: 'claude-opus-5-5-high' },
    ],
    defaultTier: 'high',
  },
  {
    id: 'claude-sonnet-5-5',
    name: 'Claude Sonnet 5.5',
    shortName: 'Sonnet 5.5',
    provider: 'claude',
    color: '#f97316',
    description: 'Anthropic 均衡编码与快速迭代模型',
    efforts: [
      { tier: 'low', label: 'Low', modelId: 'claude-sonnet-5-5-low' },
      { tier: 'medium', label: 'Medium', modelId: 'claude-sonnet-5-5-medium' },
      { tier: 'high', label: 'High', modelId: 'claude-sonnet-5-5-high' },
    ],
    defaultTier: 'medium',
  },
  {
    id: 'tier-aliases',
    name: '通用档位别名 (Aliases)',
    shortName: 'Alias',
    provider: 'gemini',
    color: '#10b981',
    description: '自动映射到当前账号对应档位的可用模型',
    efforts: [
      { tier: 'flash_lite', label: 'Flash Lite', modelId: 'flash_lite' },
      { tier: 'flash', label: 'Flash', modelId: 'flash' },
      { tier: 'pro', label: 'Pro', modelId: 'pro' },
    ],
    defaultTier: 'pro',
  },
];

const EFFORT_LABELS = {
  off: 'Off',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra',
  extra: 'Extra',
  max: 'Max',
};

export function parseModelDisplay(rawModelId = '') {
  const raw = String(rawModelId || '').trim();
  if (!raw) {
    return {
      modelId: '',
      familyId: '',
      familyName: 'Auto Model',
      shortName: 'Auto',
      effortLabel: '',
      color: '#3b82f6',
    };
  }

  // Match parenthesized display string e.g. "Gemini 4 Carbon (Medium)"
  const parenMatch = raw.match(/^(.*?)\s*\((off|minimal|low|medium|high|xhigh|extra|max)(?:\s+thinking)?\)$/i);
  if (parenMatch) {
    const famLabel = parenMatch[1].trim();
    const effRaw = parenMatch[2].toLowerCase();
    const normEff = effRaw === 'extra' ? 'xhigh' : effRaw;
    for (const fam of MODEL_FAMILIES) {
      if (fam.name.toLowerCase() === famLabel.toLowerCase()) {
        const foundEff = fam.efforts.find((e) => e.tier === normEff) || fam.efforts[0];
        return {
          modelId: foundEff.modelId,
          familyId: fam.id,
          familyName: fam.name,
          shortName: fam.shortName,
          effortLabel: EFFORT_LABELS[effRaw] || parenMatch[2],
          color: fam.color,
        };
      }
    }
    return {
      modelId: raw,
      familyId: famLabel.toLowerCase().replace(/\s+/g, '-'),
      familyName: famLabel,
      shortName: famLabel,
      effortLabel: EFFORT_LABELS[effRaw] || parenMatch[2],
      color: /carbon/i.test(famLabel)
        ? '#d97706'
        : /claude|opus|sonnet/i.test(famLabel)
          ? '#e07b53'
          : /hydrogen/i.test(famLabel)
            ? '#06b6d4'
            : '#3b82f6',
    };
  }

  for (const fam of MODEL_FAMILIES) {
    if (fam.name.toLowerCase() === raw.toLowerCase()) {
      const defEff = fam.efforts.find((e) => e.tier === fam.defaultTier) || fam.efforts[0];
      return {
        modelId: defEff.modelId,
        familyId: fam.id,
        familyName: fam.name,
        shortName: fam.shortName,
        effortLabel: defEff.tier ? defEff.label : '',
        color: fam.color,
      };
    }
    for (const ef of fam.efforts) {
      if (ef.modelId.toLowerCase() === raw.toLowerCase()) {
        return {
          modelId: ef.modelId,
          familyId: fam.id,
          familyName: fam.name,
          shortName: fam.shortName,
          effortLabel: ef.tier ? ef.label : '',
          color: fam.color,
        };
      }
    }
  }

  // Generic slug parser e.g. gemini-4-hydrogen-medium, claude-opus-4-6-thinking
  const tierMatch = raw.match(/^(.*?)(?:-tiered)?-(off|minimal|low|medium|high|xhigh|extra|max)(?:-thinking)?$/i);
  const baseSlug = tierMatch ? tierMatch[1] : raw;
  const rawTier = tierMatch ? tierMatch[2].toLowerCase() : '';
  const effortLabel = EFFORT_LABELS[rawTier] || '';

  let familyName = baseSlug
    .replace(/-5-5$/i, ' 5.5')
    .replace(/-4-6$/i, ' 4.6')
    .replace(/-3-8-/i, ' 3.8 ')
    .replace(/-3-7-/i, ' 3.7 ')
    .replace(/-/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .replace(/\bGpt\b/g, 'GPT');

  let color = '#3b82f6';
  if (/carbon/i.test(raw)) color = '#d97706';
  else if (/hydrogen/i.test(raw)) color = '#06b6d4';
  else if (/claude|opus|sonnet/i.test(raw)) color = '#e07b53';
  else if (/orchestrator/i.test(raw)) color = '#8b5cf6';
  else if (/flash/i.test(raw)) color = '#10b981';

  return {
    modelId: raw,
    familyId: baseSlug.toLowerCase(),
    familyName,
    shortName: familyName,
    effortLabel,
    color,
  };
}

// ---------- Minimal Zero-Dep Protobuf Wire Reader ----------

function parseProtoMap(buf) {
  const bytes = buf instanceof Uint8Array ? buf : Buffer.from(buf || []);
  const out = new Map();
  let pos = 0;
  const len = bytes.length;

  const readVarint = () => {
    let result = 0;
    let shift = 0;
    while (pos < len) {
      const b = bytes[pos++];
      result += (b & 0x7f) * Math.pow(2, shift);
      if ((b & 0x80) === 0) return result;
      shift += 7;
      if (shift > 53) {
        while (pos < len && (bytes[pos++] & 0x80) !== 0) {}
        return result;
      }
    }
    return result;
  };

  while (pos < len) {
    const tag = readVarint();
    if (!tag) break;
    const fieldNo = Math.floor(tag / 8);
    const wireType = tag & 7;
    if (wireType === 0) {
      out.set(fieldNo, readVarint());
    } else if (wireType === 1) {
      pos += 8;
    } else if (wireType === 2) {
      const subLen = readVarint();
      if (subLen < 0 || pos + subLen > len) break;
      out.set(fieldNo, bytes.subarray(pos, pos + subLen));
      pos += subLen;
    } else if (wireType === 5) {
      pos += 4;
    } else {
      break;
    }
  }
  return out;
}

function readPbString(val) {
  if (!(val instanceof Uint8Array)) return '';
  return Buffer.from(val.buffer, val.byteOffset, val.byteLength).toString('utf8').trim();
}

function parseGenMetadataRow(row) {
  const top = parseProtoMap(row.data);
  const chatRaw = top.get(1);
  const chat = chatRaw instanceof Uint8Array ? parseProtoMap(chatRaw) : new Map();
  const usageRaw = chat.get(4);
  const usage = usageRaw instanceof Uint8Array ? parseProtoMap(usageRaw) : new Map();
  const chatStartRaw = chat.get(9);
  const chatStart = chatStartRaw instanceof Uint8Array ? parseProtoMap(chatStartRaw) : new Map();
  const ctxWinRaw = chatStart.get(10);
  const ctxWin = ctxWinRaw instanceof Uint8Array ? parseProtoMap(ctxWinRaw) : new Map();
  const ttftRaw = chat.get(11);
  const ttftMap = ttftRaw instanceof Uint8Array ? parseProtoMap(ttftRaw) : new Map();
  const streamRaw = chat.get(12);
  const streamMap = streamRaw instanceof Uint8Array ? parseProtoMap(streamRaw) : new Map();

  const inTok = Number(usage.get(2) || 0);
  const outTok = Number(usage.get(3) || 0);
  const cacheWrite = Number(usage.get(4) || 0);
  const cacheRead = Number(usage.get(5) || 0);
  const thinkTok = Number(usage.get(9) || 0);
  const respTok = Number(usage.get(10) || 0);
  const maxCtx = Number(ctxWin.get(4) || 0);
  const ttft = Number(ttftMap.get(1) || 0) + Number(ttftMap.get(2) || 0) / 1e9;
  const streamDur = Number(streamMap.get(1) || 0) + Number(streamMap.get(2) || 0) / 1e9;
  const modelId = readPbString(chat.get(21)) || readPbString(chat.get(19));

  return {
    idx: row.idx,
    modelId,
    inTok,
    outTok,
    cacheWrite,
    cacheRead,
    ctx: inTok + cacheRead,
    maxCtx,
    thinkTok,
    respTok,
    ttft,
    streamDur,
    totDur: ttft + streamDur,
  };
}

function openReadOnlySqlite(dbPath) {
  if (!DatabaseSync || !fs.existsSync(dbPath)) return null;
  let hasWal = false;
  try {
    hasWal = (fs.statSync(`${dbPath}-wal`, { throwIfNoEntry: false })?.size || 0) > 0;
  } catch {}
  if (!hasWal) {
    const url = pathToFileURL(dbPath);
    url.searchParams.set('immutable', '1');
    return new DatabaseSync(url, { readOnly: true, timeout: 80 });
  }
  return new DatabaseSync(dbPath, { readOnly: true, timeout: 80 });
}

function resolveDefaultContextLimit(appDataDir, modelMaxCtx = 0) {
  const studioCfg = readJsonSafe(path.join(appDataDir, 'anti-claude', 'user', 'config.json'), null);
  const override = Number(studioCfg?.contextLimitOverride || 0);
  if (override > 0) return override;
  if (modelMaxCtx > 0) return modelMaxCtx;
  const fallback = Number(studioCfg?.contextLimit || 0);
  return fallback > 0 ? fallback : 512_000;
}

// ---------- Per-Conversation Context & Speed Telemetry ----------

const telemetryCache = new Map();

export function readConversationTelemetry(conversationId, appDataDir) {
  const cid = String(conversationId || '').trim();
  if (!SAFE_CID_RE.test(cid) || !appDataDir) return null;

  const dbPath = path.join(appDataDir, 'conversations', `${cid}.db`);
  if (DatabaseSync && fs.existsSync(dbPath)) {
    try {
      const st = fs.statSync(dbPath);
      const wst = fs.statSync(`${dbPath}-wal`, { throwIfNoEntry: false });
      const sig = `${st.size}:${Math.floor(st.mtimeMs)}:${wst ? wst.size : 0}`;
      const hit = telemetryCache.get(dbPath);
      if (hit && hit.sig === sig) return hit.data;

      const db = openReadOnlySqlite(dbPath);
      if (db) {
        try {
          const rows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC').all();
          const userRow = db.prepare('SELECT COUNT(*) AS cnt FROM steps WHERE step_type = 14').get();
          const turns = Number(userRow?.cnt || 0);

          const valid = [];
          let totalIn = 0;
          let totalCache = 0;
          let totalOut = 0;
          let totalThink = 0;
          let totalResp = 0;
          let latestModelId = '';

          for (const r of rows) {
            const p = parseGenMetadataRow(r);
            if (p.modelId) latestModelId = p.modelId;
            totalIn += p.inTok;
            totalCache += p.cacheRead;
            totalOut += p.outTok;
            totalThink += p.thinkTok;
            totalResp += p.respTok;
            if (p.ctx > 0 || p.outTok > 0) valid.push(p);
          }

          if (valid.length > 0) {
            // Prefer latest completed generation row (outTok > 0) so in-flight rows with partial stats don't skew cache/tok/s
            let last = valid[valid.length - 1];
            for (let i = valid.length - 1; i >= 0; i--) {
              if (valid[i].outTok > 0 && valid[i].ctx > 0) {
                last = valid[i];
                break;
              }
            }
            const limit = resolveDefaultContextLimit(appDataDir, last.maxCtx);
            const used = last.ctx;
            const cached = last.cacheRead;
            const uncached = last.inTok;
            const free = Math.max(0, limit - used);
            const usedPct = limit > 0 ? Math.min(100, Math.round((used / limit) * 1000) / 10) : 0;
            const cachedPct = limit > 0 ? Math.min(100, Math.round((cached / limit) * 1000) / 10) : 0;
            const uncachedPct = limit > 0 ? Math.min(100, Math.round((uncached / limit) * 1000) / 10) : 0;
            const freePct = Math.max(0, Math.round((100 - cachedPct - uncachedPct) * 10) / 10);

            const lastCacheHitPct = used > 0 ? Math.round((cached / used) * 1000) / 10 : 0;
            const avgCacheHitPct =
              totalIn + totalCache > 0 ? Math.round((totalCache / (totalIn + totalCache)) * 1000) / 10 : 0;

            const rawStreamTps = last.streamDur >= 0.5 ? last.outTok / last.streamDur : 0;
            const e2eTps = last.totDur > 0 ? last.outTok / last.totDur : 0;
            const streamRatio = last.totDur > 0 ? last.streamDur / last.totDur : 0;
            const useStream =
              rawStreamTps > 0 &&
              rawStreamTps <= 600 &&
              (streamRatio >= 0.15 || (last.streamDur >= 2.0 && rawStreamTps <= 250));
            const tokPerSec = Math.round(useStream ? rawStreamTps : e2eTps);

            // Fallback model name from transcript if absent in protobuf
            if (!latestModelId) {
              latestModelId = readLatestModelFromTranscript(cid, appDataDir);
            }

            const data = {
              hasData: true,
              source: 'sqlite',
              model: parseModelDisplay(latestModelId),
              context: {
                used,
                limit,
                cached,
                uncached,
                free,
                usedPct,
                cachedPct,
                uncachedPct,
                freePct,
                lastCacheHitPct,
                avgCacheHitPct,
                totalThink,
                totalResp: totalResp || Math.max(0, totalOut - totalThink),
                totalOut,
                turns,
                calls: valid.length,
              },
              speed: {
                tokPerSec,
                ttftSec: Math.round(last.ttft * 10) / 10,
                mode: useStream ? 'TTFT' : 'Hold',
                streamSec: Math.round(last.streamDur * 10) / 10,
                lastOutTok: last.outTok,
              },
            };

            telemetryCache.set(dbPath, { sig, data });
            if (telemetryCache.size > 64) telemetryCache.delete(telemetryCache.keys().next().value);
            return data;
          }
        } finally {
          try {
            db.close();
          } catch {}
        }
      }
    } catch {}
  }

  // Fallback: compute from transcript.jsonl when SQLite DB is absent
  return readTelemetryFromTranscriptFallback(cid, appDataDir);
}

function readLatestModelFromTranscript(cid, appDataDir) {
  const tf = path.join(appDataDir, 'brain', cid, '.system_generated', 'logs', 'transcript.jsonl');
  if (!fs.existsSync(tf)) return '';
  try {
    const st = fs.statSync(tf);
    const readLen = Math.min(st.size, 65536);
    const fd = fs.openSync(tf, 'r');
    const buf = Buffer.alloc(readLen);
    fs.readSync(fd, buf, 0, readLen, st.size - readLen);
    fs.closeSync(fd);
    const lines = buf.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"model"')) continue;
      try {
        const obj = JSON.parse(lines[i]);
        if (obj.model) return String(obj.model);
      } catch {}
    }
  } catch {}
  return '';
}

function readTelemetryFromTranscriptFallback(cid, appDataDir) {
  const tf = path.join(appDataDir, 'brain', cid, '.system_generated', 'logs', 'transcript.jsonl');
  if (!fs.existsSync(tf)) return null;
  try {
    const lines = fs.readFileSync(tf, 'utf8').split('\n');
    let turns = 0;
    let calls = 0;
    let lastIn = 0;
    let lastCache = 0;
    let totalIn = 0;
    let totalCache = 0;
    let totalOut = 0;
    let latestModelId = '';

    for (const line of lines) {
      if (!line.trim()) continue;
      let o;
      try {
        o = JSON.parse(line);
      } catch {
        continue;
      }
      if (o.type === 'USER_INPUT') turns += 1;
      if (o.type === 'PLANNER_RESPONSE') {
        calls += 1;
        if (o.model) latestModelId = String(o.model);
        const inTok = Number(o.input_tokens || 0);
        const cacheTok = Number(o.cache_read_tokens || 0);
        const outTok = Number(o.output_tokens || 0);
        if (inTok > 0 || cacheTok > 0) {
          lastIn = inTok;
          lastCache = cacheTok;
        }
        totalIn += inTok;
        totalCache += cacheTok;
        totalOut += outTok;
      }
    }

    if (calls === 0) return null;
    const limit = resolveDefaultContextLimit(appDataDir, 0);
    const used = lastIn + lastCache;
    const free = Math.max(0, limit - used);
    const usedPct = limit > 0 ? Math.min(100, Math.round((used / limit) * 1000) / 10) : 0;
    const cachedPct = limit > 0 ? Math.min(100, Math.round((lastCache / limit) * 1000) / 10) : 0;
    const uncachedPct = limit > 0 ? Math.min(100, Math.round((lastIn / limit) * 1000) / 10) : 0;

    return {
      hasData: true,
      source: 'transcript',
      model: parseModelDisplay(latestModelId),
      context: {
        used,
        limit,
        cached: lastCache,
        uncached: lastIn,
        free,
        usedPct,
        cachedPct,
        uncachedPct,
        freePct: Math.max(0, Math.round((100 - cachedPct - uncachedPct) * 10) / 10),
        lastCacheHitPct: used > 0 ? Math.round((lastCache / used) * 1000) / 10 : 0,
        avgCacheHitPct: totalIn + totalCache > 0 ? Math.round((totalCache / (totalIn + totalCache)) * 1000) / 10 : 0,
        totalThink: 0,
        totalResp: totalOut,
        totalOut,
        turns,
        calls,
      },
      speed: null,
    };
  } catch {
    return null;
  }
}

// ---------- Antigravity Tri-Pool Quota Snapshot (Gemini, Claude/GPT, Codex) ----------

function parseNullableNumber(val) {
  if (val === null || val === undefined || val === '') return NaN;
  return Number(val);
}

function formatQuotaPool(rawPool, nowSec) {
  if (!rawPool || typeof rawPool !== 'object') return null;
  const rem5h = parseNullableNumber(rawPool.fiveHourRemainingPct);
  const remWeek = parseNullableNumber(rawPool.weeklyRemainingPct);
  const reset5hSec = Number(rawPool.fiveHourResetSec || 0);
  const resetWeekSec = Number(rawPool.weeklyResetSec || 0);

  const buildWindow = (remPct, resetSec, windowDurationSec) => {
    if (!Number.isFinite(remPct)) return null;
    const clampedRem = Math.max(0, Math.min(100, remPct));
    const usedPct = Math.round((100 - clampedRem) * 10) / 10;
    let pacePct = null;
    if (resetSec > nowSec && windowDurationSec > 0) {
      const remainSec = resetSec - nowSec;
      const elapsedSec = Math.max(0, windowDurationSec - remainSec);
      pacePct = Math.max(0, Math.min(100, Math.round((elapsedSec / windowDurationSec) * 1000) / 10));
    }
    return {
      usedPct,
      remainingPct: clampedRem,
      resetSec: resetSec > 0 ? resetSec : null,
      pacePct,
    };
  };

  const fiveHour = buildWindow(rem5h, reset5hSec, FIVE_HOURS_SEC);
  const weekly = buildWindow(remWeek, resetWeekSec, SEVEN_DAYS_SEC);
  if (!fiveHour && !weekly) return null;
  return { fiveHour, weekly };
}

export function readQuotaSnapshot(appDataDir) {
  const candidates = [
    appDataDir ? path.join(appDataDir, 'anti-claude', 'quota-state.json') : '',
    path.join(os.homedir(), '.gemini', 'antigravity', 'anti-claude', 'quota-state.json'),
  ].filter(Boolean);

  for (const file of candidates) {
    const raw = readJsonSafe(file, null);
    if (!raw || typeof raw !== 'object') continue;
    const nowSec = Math.floor(Date.now() / 1000);
    const gemini = formatQuotaPool(raw.gemini, nowSec);
    const claude = formatQuotaPool(raw.claude, nowSec);
    const codex = formatQuotaPool(raw.codex, nowSec);
    if (!gemini && !claude && !codex) continue;
    return {
      available: true,
      tierName: typeof raw.tierName === 'string' && raw.tierName ? raw.tierName : 'Antigravity Plan',
      updatedAt: Number(raw.updatedAt || Date.now()),
      gemini,
      claude,
      codex: codex ? { ...codex, planType: String(raw.codexPlanType || raw.codex?.planType || '') } : null,
    };
  }
  return { available: false };
}

// ---------- Model Catalog & Discovered Account Models ----------

export function listAvailableModels(appDataDir) {
  const discovered = new Set();
  const brainDir = appDataDir ? path.join(appDataDir, 'brain') : '';
  if (brainDir && fs.existsSync(brainDir)) {
    try {
      const dirs = fs.readdirSync(brainDir).slice(0, 40);
      for (const id of dirs) {
        const m = readLatestModelFromTranscript(id, appDataDir);
        if (m) discovered.add(m);
      }
    } catch {}
  }

  const studioPrefs = appDataDir
    ? readJsonSafe(path.join(appDataDir, 'anti-claude', 'studio-prefs.json'), null)
    : null;
  const hiddenSet = new Set(
    Array.isArray(studioPrefs?.hiddenModels)
      ? studioPrefs.hiddenModels.map((s) => String(s || '').trim().toLowerCase()).filter(Boolean)
      : []
  );
  const tierOverrides =
    studioPrefs?.defaultTierByFamily &&
    typeof studioPrefs.defaultTierByFamily === 'object' &&
    !Array.isArray(studioPrefs.defaultTierByFamily)
      ? studioPrefs.defaultTierByFamily
      : null;

  let studioPrefsApplied = false;
  let families = MODEL_FAMILIES.map((fam) => ({
    ...fam,
    efforts: fam.efforts.map((ef) => ({ ...ef })),
  }));

  if (hiddenSet.size > 0) {
    const filtered = [];
    let hidSomething = false;
    for (const fam of families) {
      if (hiddenSet.has(fam.id.toLowerCase()) || hiddenSet.has(fam.name.toLowerCase())) {
        hidSomething = true;
        continue;
      }
      const nextEfforts = fam.efforts.filter((ef) => !hiddenSet.has(ef.modelId.toLowerCase()));
      if (nextEfforts.length === 0) {
        hidSomething = true;
        continue;
      }
      if (nextEfforts.length !== fam.efforts.length) {
        hidSomething = true;
      }
      const nextDefault = nextEfforts.some((ef) => ef.tier === fam.defaultTier)
        ? fam.defaultTier
        : nextEfforts[0].tier;
      filtered.push({
        ...fam,
        efforts: nextEfforts,
        defaultTier: nextDefault,
      });
    }
    if (filtered.length > 0) {
      families = filtered;
      if (hidSomething) studioPrefsApplied = true;
    }
  }

  if (tierOverrides) {
    const lowerOverrides = new Map();
    for (const [k, v] of Object.entries(tierOverrides)) {
      if (typeof v === 'string') lowerOverrides.set(String(k).trim().toLowerCase(), v);
    }
    for (const fam of families) {
      const rawOverride =
        tierOverrides[fam.id] ??
        tierOverrides[fam.name] ??
        lowerOverrides.get(fam.id.toLowerCase()) ??
        lowerOverrides.get(fam.name.toLowerCase());
      if (typeof rawOverride !== 'string') continue;
      const norm = rawOverride.trim().toLowerCase();
      const targetTier = norm === 'extra' ? 'xhigh' : norm;
      const matched = fam.efforts.find((ef) => ef.tier.toLowerCase() === targetTier);
      if (matched) {
        fam.defaultTier = matched.tier;
        studioPrefsApplied = true;
      }
    }
  }

  const knownSet = new Set();
  for (const fam of MODEL_FAMILIES) {
    for (const ef of fam.efforts) knownSet.add(ef.modelId.toLowerCase());
  }

  const extraModels = [];
  for (const m of discovered) {
    if (!knownSet.has(m.toLowerCase())) {
      const parsed = parseModelDisplay(m);
      if (
        hiddenSet.size > 0 &&
        (hiddenSet.has(parsed.modelId.toLowerCase()) || hiddenSet.has(parsed.familyId.toLowerCase()))
      ) {
        studioPrefsApplied = true;
        continue;
      }
      extraModels.push(parsed);
    }
  }

  return {
    families,
    discoveredIds: [...discovered],
    extraModels,
    studioPrefsApplied,
  };
}
