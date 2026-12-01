#!/usr/bin/env node
// mcp-server.mjs: Zero-dependency Antigravity MCP Server + MCP App UI host (`ui://mobile-remote/panel.html`)
// Automatically launches/connects to the persistent dual-plane gateway daemon and exposes both
// model-callable tools and interactive Side Pane / Global Sidebar UI controls.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  ensurePrivateDir,
  parseCliFlag,
  readJsonSafe,
  resolveSharedRuntimeDir,
  resolveStateDir,
} from './paths.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const GATEWAY_SCRIPT = path.join(__dirname, 'gateway.mjs');
const DESKTOP_HTML_PATH = path.resolve(__dirname, '..', 'web', 'desktop-panel.html');
const APP_URI = 'ui://mobile-remote/panel.html';
const SERVER_INFO = { name: 'mobile-remote', version: '0.3.2' };

const pluginDataArg = parseCliFlag(process.argv.slice(2), 'plugin-data');
const STATE_DIR = ensurePrivateDir(resolveStateDir({ pluginDataArg }));
const SHARED_DIR = ensurePrivateDir(resolveSharedRuntimeDir());

const TOOLS = [
  {
    name: 'open_mobile_remote',
    title: '手机远程访问面板',
    description:
      '打开 Antigravity 手机远程访问控制面板，自动确保后台网关已启动并生成最新扫码二维码与 6 位数字配对码，返回局域网地址、公网隧道状态及在线设备列表。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        refreshOffer: {
          type: 'boolean',
          description: '是否强制刷新生成新的二维码与 6 位 PIN 配对码（旧码立即作废）。',
        },
        bindMode: {
          type: 'string',
          enum: ['lan', 'loopback'],
          description: '可选：切换数据面监听模式（lan 允许同局域网/Tailscale 直连；loopback 仅限本机或公网隧道）。',
        },
      },
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
        visibility: ['model', 'app'],
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: '手机远程' },
          { type: 'global', title: '手机远程' },
        ],
      },
    },
  },
  {
    name: 'remote_pair_offer',
    title: '生成/刷新手机配对码',
    description: '签发或刷新手机远程配对二维码链接与 6 位数字 PIN 码，可选切换局域网网卡 IP 或绑定模式。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ttlSec: {
          type: 'number',
          description: '配对码有效期（秒，默认 300 秒，范围 30-1800）。',
        },
        bindMode: {
          type: 'string',
          enum: ['lan', 'loopback'],
          description: '监听模式：lan（0.0.0.0 局域网可达）或 loopback（127.0.0.1 仅隧道可达）。',
        },
        preferredLanIp: {
          type: 'string',
          description: '可选：指定二维码优先使用的本机局域网/Tailscale IPv4 地址。',
        },
      },
    },
    _meta: {
      ui: { visibility: ['model', 'app'] },
    },
  },
  {
    name: 'remote_tunnel',
    title: '管理手机公网隧道',
    description:
      '开启、关闭或查询手机远程访问的公网隧道（支持免账号 Cloudflare Quick Tunnel、固定域名 Cloudflare Named Tunnel 与自定义公网反代地址）。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['start', 'stop', 'status'],
          description: '操作类型：start 开启隧道、stop 关闭隧道、status 查看状态。',
        },
        mode: {
          type: 'string',
          enum: ['quick', 'named', 'custom'],
          description: '隧道模式：quick（免账号双通道快速隧道：自动优选 Cloudflare / localhost.run）、named（Cloudflare 固定域名 Token）、custom（自定义公网 URL）。',
        },
        provider: {
          type: 'string',
          enum: ['auto', 'cloudflare', 'localhost.run'],
          description: 'quick 模式下的公网通道：auto（默认，遇 Cloudflare 429 自动秒切 localhost.run）、cloudflare、localhost.run。',
        },
        token: {
          type: 'string',
          description: 'named 模式下的 Cloudflare Tunnel Token。',
        },
        publicUrl: {
          type: 'string',
          description: 'named 或 custom 模式下的公网访问根地址（如 https://agy.example.com）。',
        },
      },
    },
    _meta: {
      ui: { visibility: ['model', 'app'] },
    },
  },
  {
    name: 'remote_devices',
    title: '管理已配对手机设备',
    description: '列出当前已配对的手机设备及在线状态，支持重命名设备、踢出单台设备或一键断开全部远程设备。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'rename', 'revoke', 'stop_all'],
          description: '操作：list 查看列表、rename 重命名、revoke 踢出单台设备、stop_all 撤销全部设备与配对码。',
        },
        deviceId: {
          type: 'string',
          description: '目标设备 ID（rename 或 revoke 时必填）。',
        },
        name: {
          type: 'string',
          description: '设备自定义显示名称（rename 时必填）。',
        },
      },
    },
    _meta: {
      ui: { visibility: ['model', 'app'] },
    },
  },
  {
    name: 'remote_policy',
    title: '配置手机远程权限与可见性',
    description: '设置配对手机的操作模式（完整交互 interactive 或只读观察 readonly）以及会话可见范围（全部可见 all 或指定项目/对话白名单 allowlist）。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        accessMode: {
          type: 'string',
          enum: ['interactive', 'readonly'],
          description: 'interactive 允许发消息/新建会话/审批计划；readonly 仅允许实时观看。',
        },
        visibilityMode: {
          type: 'string',
          enum: ['all', 'allowlist'],
          description: 'all 允许查看所有对话；allowlist 仅允许查看白名单内的项目或对话。',
        },
        allowedProjects: {
          type: 'array',
          items: { type: 'string' },
          description: 'allowlist 模式下允许手机访问的 projectId 列表。',
        },
        allowedConversations: {
          type: 'array',
          items: { type: 'string' },
          description: 'allowlist 模式下允许手机访问的 conversationId 列表。',
        },
      },
    },
    _meta: {
      ui: { visibility: ['model', 'app'] },
    },
  },
  {
    name: 'app_poll_status',
    title: 'App Status Poll',
    description: 'Internal status poll for the Mobile Remote MCP App panel.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        bindMode: { type: 'string', enum: ['lan', 'loopback'] },
        preferredLanIp: { type: 'string' },
      },
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
];

function checkGatewayEndpoint(ep) {
  if (!ep?.adminPort || !ep?.adminSecret) return Promise.resolve(false);
  return new Promise((resolve) => {
    const req = http.get(
      {
        hostname: '127.0.0.1',
        port: Number(ep.adminPort),
        path: '/healthz',
        timeout: 2200,
      },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
  });
}

let launchingPromise = null;
async function ensureGatewayRunning() {
  for (const dir of [STATE_DIR, SHARED_DIR]) {
    const ep = readJsonSafe(path.join(dir, 'gateway-endpoint.json'), null);
    if (await checkGatewayEndpoint(ep)) return ep;
  }

  if (launchingPromise) return launchingPromise;

  launchingPromise = (async () => {
    const child = spawn(process.execPath, [GATEWAY_SCRIPT, `--plugin-data=${STATE_DIR}`], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env },
    });
    child.unref();

    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 120));
      const ep = readJsonSafe(path.join(STATE_DIR, 'gateway-endpoint.json'), null);
      if (await checkGatewayEndpoint(ep)) return ep;
    }
    throw new Error('无法拉起手机远程访问后台网关进程 (gateway.mjs 启动超时)');
  })();

  try {
    return await launchingPromise;
  } finally {
    launchingPromise = null;
  }
}

let syncedGatewayPid = 0;
async function callGatewayAdmin(method, routePath, body = null) {
  const ep = await ensureGatewayRunning();
  if (ep.pid && ep.pid !== syncedGatewayPid && process.env.ANTIGRAVITY_LS_ADDRESS) {
    syncedGatewayPid = ep.pid;
    fetch(`http://127.0.0.1:${ep.adminPort}/api/admin/hook-event`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-agy-admin-secret': String(ep.adminSecret),
      },
      body: JSON.stringify({
        event: 'McpSync',
        lsAddress: process.env.ANTIGRAVITY_LS_ADDRESS,
        csrfToken: process.env.ANTIGRAVITY_CSRF_TOKEN || '',
        agentApiExe: process.env.ANTIGRAVITY_AGENTAPI_EXE || '',
        appDataDir: process.env.ANTIGRAVITY_APP_DATA_DIR || '',
        projectId: process.env.ANTIGRAVITY_PROJECT_ID || '',
        cwd: process.cwd(),
        timestamp: Date.now(),
      }),
    }).catch(() => {});
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  try {
    const res = await fetch(`http://127.0.0.1:${ep.adminPort}${routePath}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'x-agy-admin-secret': String(ep.adminSecret),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const data = await res.json();
    if (!res.ok || data?.ok === false) {
      throw new Error(data?.error || `Gateway admin error (${res.status})`);
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

function summarizeStatusForModel(status) {
  const net = status?.network || {};
  const tun = status?.tunnel || {};
  const offer = net.offer;
  const devs = status?.devices || [];
  const onlineCount = devs.filter((d) => d.online).length;
  const lines = [
    `📱 Antigravity 手机远程访问网关已运行 (端口: ${net.port || '-'}, 模式: ${net.bindMode === 'lan' ? '局域网直连' : '仅回环/隧道'})`,
  ];
  if (net.lanUrl) lines.push(`- 局域网访问地址: ${net.lanUrl}`);
  if (tun.phase === 'running' && tun.publicUrl) {
    const provTag = tun.provider && tun.provider !== tun.mode ? `${tun.mode} · ${tun.provider}` : tun.mode;
    lines.push(`- 公网隧道已连通 (${provTag}): ${tun.publicUrl}/m`);
  } else if (tun.error) {
    lines.push(`- 隧道状态 (${tun.phase}): ${tun.error}`);
  }
  if (offer) {
    const remainSec = Math.max(0, Math.round((offer.expiresAt - Date.now()) / 1000));
    lines.push(`- 6 位数字配对码: ${offer.pin} (有效期剩余 ${remainSec} 秒)`);
    if (net.pairUrl) lines.push(`- 扫码配对直链: ${net.pairUrl}`);
  } else {
    lines.push(`- 当前无活动配对码（可刷新二维码生成）`);
  }
  lines.push(`- 已配对设备: ${devs.length} 台 (${onlineCount} 台在线)`);
  lines.push(
    `- 权限策略: ${status?.policy?.accessMode === 'readonly' ? '只读观察' : '完整交互'} | 可见范围: ${
      status?.policy?.visibilityMode === 'allowlist' ? '白名单过滤' : '全部对话'
    }`
  );
  return lines.join('\n');
}

async function dispatchTool(name, args = {}) {
  switch (name) {
    case 'open_mobile_remote': {
      let status = await callGatewayAdmin('GET', '/api/admin/status');
      if (args.bindMode && args.bindMode !== status.network?.bindMode) {
        status = await callGatewayAdmin('POST', '/api/admin/bind', { bindMode: args.bindMode });
      }
      if (args.refreshOffer || !status.network?.offer) {
        status = await callGatewayAdmin('POST', '/api/admin/offer', {
          bindMode: args.bindMode,
        });
      }
      return {
        text: summarizeStatusForModel(status),
        structuredContent: status,
      };
    }

    case 'remote_pair_offer': {
      const status = await callGatewayAdmin('POST', '/api/admin/offer', {
        ttlSec: args.ttlSec,
        bindMode: args.bindMode,
        preferredLanIp: args.preferredLanIp,
      });
      return {
        text: summarizeStatusForModel(status),
        structuredContent: status,
      };
    }

    case 'remote_tunnel': {
      const action = args.action || 'status';
      const status =
        action === 'status'
          ? await callGatewayAdmin('GET', '/api/admin/status')
          : await callGatewayAdmin('POST', '/api/admin/tunnel', {
              action,
              mode: args.mode || 'quick',
              provider: args.provider || 'auto',
              token: args.token || '',
              publicUrl: args.publicUrl || '',
            });
      return {
        text: summarizeStatusForModel(status),
        structuredContent: status,
      };
    }

    case 'remote_devices': {
      const action = args.action || 'list';
      const status =
        action === 'list'
          ? await callGatewayAdmin('GET', '/api/admin/status')
          : await callGatewayAdmin('POST', '/api/admin/devices', {
              action,
              deviceId: args.deviceId,
              name: args.name,
            });
      return {
        text: summarizeStatusForModel(status),
        structuredContent: status,
      };
    }

    case 'remote_policy': {
      const status = await callGatewayAdmin('POST', '/api/admin/policy', args);
      return {
        text: summarizeStatusForModel(status),
        structuredContent: status,
      };
    }

    case 'app_poll_status': {
      let status;
      if (args.bindMode || typeof args.preferredLanIp === 'string') {
        status = await callGatewayAdmin('POST', '/api/admin/bind', {
          bindMode: args.bindMode,
          preferredLanIp: args.preferredLanIp,
        });
      } else {
        status = await callGatewayAdmin('GET', '/api/admin/status');
      }
      return {
        text: 'ok',
        structuredContent: status,
      };
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

export function startMcpServer() {
  const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);

  async function handle(msg) {
    const { id, method, params } = msg;
    const isRequest = id !== undefined && id !== null;
    try {
      switch (method) {
        case 'initialize':
          return (
            isRequest &&
            send({
              jsonrpc: '2.0',
              id,
              result: {
                protocolVersion: params?.protocolVersion || '2025-06-18',
                capabilities: {
                  tools: { listChanged: false },
                  resources: { subscribe: false, listChanged: false },
                },
                serverInfo: SERVER_INFO,
              },
            })
          );

        case 'ping':
          return isRequest && send({ jsonrpc: '2.0', id, result: {} });

        case 'tools/list':
          return (
            isRequest &&
            send({
              jsonrpc: '2.0',
              id,
              result: { tools: TOOLS },
            })
          );

        case 'resources/list':
          return (
            isRequest &&
            send({
              jsonrpc: '2.0',
              id,
              result: {
                resources: [
                  {
                    uri: APP_URI,
                    name: 'Mobile Remote Control Panel',
                    description: 'Antigravity 手机远程访问配对与设备控制面板',
                    mimeType: 'text/html;profile=mcp-app',
                    _meta: {
                      ui: { prefersBorder: false },
                    },
                  },
                ],
              },
            })
          );

        case 'resources/read': {
          const uri = params?.uri;
          if (uri !== APP_URI) {
            throw new Error(`Unknown resource URI: ${uri}`);
          }
          const html = fs.readFileSync(DESKTOP_HTML_PATH, 'utf8');
          return (
            isRequest &&
            send({
              jsonrpc: '2.0',
              id,
              result: {
                contents: [
                  {
                    uri: APP_URI,
                    mimeType: 'text/html;profile=mcp-app',
                    text: html,
                    _meta: {
                      ui: { prefersBorder: false },
                    },
                  },
                ],
              },
            })
          );
        }

        case 'tools/call': {
          const res = await dispatchTool(params?.name, params?.arguments || {});
          return (
            isRequest &&
            send({
              jsonrpc: '2.0',
              id,
              result: {
                content: [{ type: 'text', text: String(res.text || '') }],
                structuredContent: res.structuredContent,
                isError: Boolean(res.isError),
              },
            })
          );
        }

        default:
          if (isRequest) {
            send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
          }
      }
    } catch (err) {
      if (method === 'tools/call' && isRequest) {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: `Error: ${err.message}` }],
            isError: true,
          },
        });
      } else if (isRequest) {
        send({ jsonrpc: '2.0', id, error: { code: -32603, message: err.message } });
      }
    }
  }

  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    }
    void handle(parsed);
  });
  rl.on('close', () => process.exit(0));
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  startMcpServer();
}
