import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { AntigravityUpstream } from '../server/agy-upstream.mjs';
import { MobileRemoteGateway } from '../server/gateway.mjs';
import { COOKIE_NAME } from '../server/pairing-store.mjs';

test('Gateway E2E: PIN claim, authenticated WS RPC, stepsChecklist, workspace.readFile confinement & instant revocation', async () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-gw-test-'));
  const stateDir = path.join(rootDir, 'state');
  const appDataDir = path.join(rootDir, 'appdata');
  const projDir = path.join(rootDir, 'workspace-proj');
  const convId = '11111111-2222-3333-4444-555555555555';
  const convBrainDir = path.join(appDataDir, 'brain', convId);
  const logDir = path.join(convBrainDir, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  fs.mkdirSync(projDir, { recursive: true });

  const sampleSrcFile = path.join(projDir, 'hello.mjs');
  fs.writeFileSync(sampleSrcFile, 'export const answer = 42;\n', 'utf8');

  // Seed transcript & plan artifact
  const transcriptPath = path.join(logDir, 'transcript.jsonl');
  fs.writeFileSync(
    transcriptPath,
    [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>\n帮我检查网关测试\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        thinking: 'Checking gateway routes...',
        content: '已完成初步检查，一切正常。',
        tool_calls: [
          {
            name: 'update_steps',
            args: {
              steps: JSON.stringify([
                { title: '初始化网关', status: 'done' },
                { title: '执行联调测试', status: 'in_progress' },
              ]),
            },
          },
          { name: 'run_command', args: { toolSummary: '"执行网关自检"' } },
        ],
      }),
    ].join('\n') + '\n',
    'utf8'
  );
  fs.writeFileSync(path.join(convBrainDir, 'implementation_plan.md'), '# 测试计划\n\n详细步骤说明。\n', 'utf8');
  const secretOutsidePath = path.join(appDataDir, 'secret-outside.txt');
  fs.writeFileSync(secretOutsidePath, 'TOP_SECRET', 'utf8');

  const sentMessages = [];
  const upstream = new AntigravityUpstream({
    env: { ANTIGRAVITY_APP_DATA_DIR: appDataDir },
    sharedRuntimeDir: stateDir,
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.endsWith('/healthz')) return new Response('ok', { status: 200 });
      if (u.endsWith('/ListConversations')) {
        return new Response(
          JSON.stringify({
            conversations: [
              {
                id: convId,
                metadata: { projectId: 'proj-1', createTime: '2026-11-30T00:00:00Z' },
                annotations: { title: '网关测试会话', pinned: true },
                state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-11-30T00:05:00Z' },
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (u.endsWith('/GetConversation')) {
        return new Response(
          JSON.stringify({
            id: convId,
            metadata: { projectId: 'proj-1' },
            annotations: { title: '网关测试会话' },
            state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-11-30T00:05:00Z' },
          }),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected fetch: ${u}`);
    },
    execFileImpl: (_exe, args, _opts, cb) => {
      sentMessages.push(args);
      cb(null, 'Message delivered', '');
    },
  });
  upstream.updateRuntime({
    lsAddress: '127.0.0.1:59999',
    csrfToken: 'test-csrf',
    appDataDir,
    projectId: 'proj-1',
    cwd: projDir,
  });

  const gw = new MobileRemoteGateway({
    stateDir,
    sharedRuntimeDir: stateDir,
    bindMode: 'loopback',
    dataPort: 0,
    upstream,
  });

  await gw.start({ restoreTunnel: false });
  try {
    const offerRes = await fetch(`http://127.0.0.1:${gw.adminPort}/api/admin/offer`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-agy-admin-secret': gw.adminSecret,
      },
      body: JSON.stringify({ ttlSec: 120 }),
    });
    const adminData = await offerRes.json();
    assert.equal(adminData.ok, true);
    const pin = adminData.network.offer.pin;
    const dataBase = `http://127.0.0.1:${gw.dataPort}`;

    // Unauthenticated /api/me must return 401
    const unauthMe = await fetch(`${dataBase}/api/me`);
    assert.equal(unauthMe.status, 401);

    // Claim 6-digit PIN
    const claimRes = await fetch(`${dataBase}/api/pair/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'iPhone Safari Test' },
      body: JSON.stringify({ pin }),
    });
    assert.equal(claimRes.status, 200);
    const claimData = await claimRes.json();
    assert.ok(claimData.deviceToken);
    const setCookie = claimRes.headers.get('set-cookie') || '';
    const tokenMatch = setCookie.match(new RegExp(`${COOKIE_NAME}=([^;]+)`));
    assert.ok(tokenMatch, 'Must set HttpOnly device cookie');
    const deviceToken = decodeURIComponent(tokenMatch[1]);

    // Artifact path traversal attempt MUST fail with 404
    const travRes = await fetch(`${dataBase}/api/artifact/raw?cid=${convId}&name=../secret-outside.txt`, {
      headers: { 'x-agy-remote-token': deviceToken },
    });
    assert.equal(travRes.status, 404);

    // Connect authenticated WebSocket via ?auth= fallback query
    const ws = new WebSocket(`ws://127.0.0.1:${gw.dataPort}/ws?auth=${encodeURIComponent(deviceToken)}`);

    const events = [];
    const pending = new Map();
    let seq = 1;

    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve);
      ws.addEventListener('error', reject);
    });

    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.t === 'res' && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.ok) p.resolve(msg.r);
        else p.reject(new Error(msg.e?.msg || 'rpc error'));
      } else if (msg.t === 'evt') {
        events.push(msg);
      }
    });

    const rpc = (m, p = {}) =>
      new Promise((resolve, reject) => {
        const id = seq++;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ t: 'req', id, m, p }));
      });

    // 1. List sessions
    const listRes = await rpc('session.list');
    assert.equal(listRes.conversations.length, 1);
    assert.equal(listRes.conversations[0].title, '网关测试会话');
    assert.equal(listRes.conversations[0].hasPlan, true);

    // 2. Get session + verify stepsChecklist & artifacts
    const getRes = await rpc('session.get', { conversationId: convId });
    assert.equal(getRes.entries.length, 2);
    assert.equal(getRes.entries[1].stepsChecklist.length, 2);
    assert.equal(getRes.entries[1].stepsChecklist[0].title, '初始化网关');
    assert.equal(getRes.entries[1].toolCalls[0].label, '执行网关自检');

    // 3. Workspace file preview inside registered project succeeds; outside fails!
    const fileOk = await rpc('workspace.readFile', { path: `${pathToFileURL(sampleSrcFile).href}#L1` });
    assert.match(fileOk.text, /answer = 42/);
    await assert.rejects(() => rpc('workspace.readFile', { path: pathToFileURL(secretOutsidePath).href }));

    // 4. Send message -> triggers agentapi send-message
    await rpc('session.send', { conversationId: convId, text: '批准计划，继续执行' });
    assert.equal(sentMessages.length, 1);
    assert.deepEqual(sentMessages[0].slice(-2), [convId, '批准计划，继续执行']);

    // 5. Append new line to transcript.jsonl -> verify live session.delta event arrives!
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        content: '收到手机端指令，正在继续执行！',
      }) + '\n',
      'utf8'
    );
    await gw.transcriptHub.nudgeConversation(convId);
    await new Promise((r) => setTimeout(r, 80));

    const deltaEvt = events.find((e) => e.e === 'session.delta');
    assert.ok(deltaEvt, 'Should push live session.delta over WebSocket');
    assert.equal(deltaEvt.d.entries[0].text, '收到手机端指令，正在继续执行！');

    // 6. Desktop revokes all devices -> WS immediately closes with 4001
    const closedPromise = new Promise((resolve) => ws.addEventListener('close', (ev) => resolve(ev.code)));
    await fetch(`http://127.0.0.1:${gw.adminPort}/api/admin/devices`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-agy-admin-secret': gw.adminSecret,
      },
      body: JSON.stringify({ action: 'stop_all' }),
    });
    const closeCode = await closedPromise;
    assert.equal(closeCode, 4001);
  } finally {
    await gw.close();
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});
