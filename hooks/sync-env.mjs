#!/usr/bin/env node
// sync-env.mjs: Lightweight, non-blocking Antigravity hook that keeps Language Server
// connection metadata (LS address, CSRF token, agentapi exe, known projects) fresh for
// the mobile-remote gateway daemon, and notifies the gateway when a turn completes.

import http from 'node:http';
import path from 'node:path';
import {
  parseCliFlag,
  readJsonSafe,
  resolveAppDataDir,
  resolveSharedRuntimeDir,
  writeAtomicJson,
} from '../server/paths.mjs';

const eventName = parseCliFlag(process.argv.slice(2), 'event') || 'Unknown';

async function main() {
  const sharedDir = resolveSharedRuntimeDir(process.env);
  const runtimeFile = path.join(sharedDir, 'ls-runtime.json');
  const prev = readJsonSafe(runtimeFile, {}) || {};

  const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS || prev.lsAddress || '';
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || prev.csrfToken || '';
  const agentApiExe = process.env.ANTIGRAVITY_AGENTAPI_EXE || prev.agentApiExe || '';
  const appDataDir = resolveAppDataDir(process.env);
  const projectId = process.env.ANTIGRAVITY_PROJECT_ID || '';
  const conversationId = process.env.ANTIGRAVITY_CONVERSATION_ID || '';
  const cwd = process.cwd();

  const projects = { ...(prev.projects && typeof prev.projects === 'object' ? prev.projects : {}) };
  if (projectId && cwd) {
    projects[projectId] = {
      projectId,
      cwd,
      name: path.basename(cwd) || cwd,
      updatedAt: Date.now(),
    };
  }

  const next = {
    lsAddress,
    csrfToken,
    agentApiExe,
    appDataDir,
    lastProjectId: projectId || prev.lastProjectId || '',
    lastConversationId: conversationId || prev.lastConversationId || '',
    projects,
    updatedAt: Date.now(),
  };

  const changed =
    prev.lsAddress !== next.lsAddress ||
    prev.csrfToken !== next.csrfToken ||
    prev.agentApiExe !== next.agentApiExe ||
    prev.appDataDir !== next.appDataDir ||
    (projectId && prev.projects?.[projectId]?.cwd !== cwd);

  if (changed || !prev.updatedAt || Date.now() - Number(prev.updatedAt || 0) > 60_000) {
    try {
      writeAtomicJson(runtimeFile, next);
    } catch {}
  }

  // Notify running gateway on Stop or SessionStart if active
  const gwInfo = readJsonSafe(path.join(sharedDir, 'gateway-endpoint.json'), null);
  if (gwInfo?.adminPort && gwInfo?.adminSecret && (eventName === 'Stop' || changed)) {
    await notifyGateway(gwInfo, {
      event: eventName,
      conversationId,
      projectId,
      cwd,
      lsAddress,
      csrfToken,
      agentApiExe,
      appDataDir,
      timestamp: Date.now(),
    });
  }
}

function notifyGateway(gwInfo, payload) {
  return new Promise((resolve) => {
    try {
      const body = Buffer.from(JSON.stringify(payload), 'utf8');
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: Number(gwInfo.adminPort),
          path: '/api/admin/hook-event',
          method: 'POST',
          timeout: 350,
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': body.length,
            'x-agy-admin-secret': String(gwInfo.adminSecret),
          },
        },
        (res) => {
          res.resume();
          res.on('end', resolve);
        }
      );
      req.on('timeout', () => {
        req.destroy();
        resolve();
      });
      req.on('error', () => resolve());
      req.end(body);
    } catch {
      resolve();
    }
  });
}

main().catch(() => process.exit(0));
