import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readJsonSafe } from '../server/paths.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MCP_SERVER_PATH = path.resolve(__dirname, '..', 'server', 'mcp-server.mjs');

test('MCP Server stdio E2E: initialize, tools/list, resources/read (ui://), and open_mobile_remote auto-spawning gateway', async () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mcp-e2e-'));
  const child = spawn(process.execPath, [MCP_SERVER_PATH, `--plugin-data=${tmpState}`], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, AGY_MOBILE_REMOTE_STATE_DIR: tmpState },
  });

  const rl = readline.createInterface({ input: child.stdout });
  const pending = new Map();
  let seq = 1;

  rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.id !== undefined && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      p(msg);
    }
  });

  const callMcp = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = seq++;
      const t = setTimeout(() => reject(new Error(`MCP timeout: ${method}`)), 10_000);
      pending.set(id, (msg) => {
        clearTimeout(t);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  try {
    const initRes = await callMcp('initialize', { protocolVersion: '2025-06-18' });
    assert.equal(initRes.serverInfo.name, 'mobile-remote');
    assert.ok(initRes.capabilities.tools);
    assert.ok(initRes.capabilities.resources);

    const toolsRes = await callMcp('tools/list');
    const openTool = toolsRes.tools.find((t) => t.name === 'open_mobile_remote');
    assert.ok(openTool);
    assert.equal(openTool._meta.ui.resourceUri, 'ui://mobile-remote/panel.html');
    assert.equal(openTool._meta['com.google.antigravity/ui'].entrypoints.length, 2);

    const resRead = await callMcp('resources/read', { uri: 'ui://mobile-remote/panel.html' });
    assert.equal(resRead.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.match(resRead.contents[0].text, /ui\/initialize/);

    const openCall = await callMcp('tools/call', {
      name: 'open_mobile_remote',
      arguments: { bindMode: 'loopback' },
    });
    assert.equal(openCall.isError, false);
    assert.ok(openCall.structuredContent.network.offer.pin);
    assert.match(openCall.structuredContent.network.qrSvg, /<svg/);
  } finally {
    child.kill();
    // Clean up detached gateway spawned during the test
    const ep = readJsonSafe(path.join(tmpState, 'gateway-endpoint.json'), null);
    if (ep?.pid) {
      try {
        process.kill(Number(ep.pid));
      } catch {}
    }
    await new Promise((r) => setTimeout(r, 200));
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});
