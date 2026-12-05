import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AntigravityUpstream, discoverLiveHubDaemon, normalizeTranscriptStep } from '../server/agy-upstream.mjs';
import { MobileRemoteGateway } from '../server/gateway.mjs';
import {
  parseModelDisplay,
  readConversationTelemetry,
  readQuotaSnapshot,
} from '../server/metrics-quota.mjs';

test('parseModelDisplay handles slugs, tiered hydrogen IDs, and parenthesized labels', () => {
  const carbon = parseModelDisplay('Gemini 4 Carbon (Medium)');
  assert.equal(carbon.modelId, 'gemini-4-carbon-medium');
  assert.equal(carbon.familyName, 'Gemini 4 Carbon');
  assert.equal(carbon.effortLabel, 'Medium');

  const hydrogen = parseModelDisplay('gemini-4-hydrogen-tiered-xhigh');
  assert.equal(hydrogen.familyId, 'gemini-4-hydrogen');
  assert.equal(hydrogen.effortLabel, 'Extra');

  const opus = parseModelDisplay('claude-opus-5-5-high');
  assert.equal(opus.familyName, 'Claude Opus 5.5');
  assert.equal(opus.effortLabel, 'High');

  const orch = parseModelDisplay('gemini-pro-orchestrator');
  assert.equal(orch.familyId, 'orchestrator');
  assert.equal(orch.effortLabel, '');
});

test('Telemetry, Quota, /compact & Context-Carryover Model Switch over WebSocket RPC', async () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tm-test-'));
  const stateDir = path.join(rootDir, 'state');
  const appDataDir = path.join(rootDir, 'appdata');
  const convId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const convBrainDir = path.join(appDataDir, 'brain', convId);
  const logDir = path.join(convBrainDir, '.system_generated', 'logs');
  const quotaDir = path.join(appDataDir, 'anti-claude');
  fs.mkdirSync(logDir, { recursive: true });
  fs.mkdirSync(quotaDir, { recursive: true });

  // Seed quota-state.json
  const nowSec = Math.floor(Date.now() / 1000);
  fs.writeFileSync(
    path.join(quotaDir, 'quota-state.json'),
    JSON.stringify({
      tierName: 'Google AI Ultra',
      updatedAt: Date.now(),
      gemini: {
        fiveHourRemainingPct: 72.9,
        weeklyRemainingPct: 60.7,
        fiveHourResetSec: nowSec + 3 * 3600,
        weeklyResetSec: nowSec + 4 * 86400,
      },
      claude: {
        fiveHourRemainingPct: 96.4,
        weeklyRemainingPct: 98.2,
        fiveHourResetSec: nowSec + 4 * 3600,
        weeklyResetSec: nowSec + 5 * 86400,
      },
    }),
    'utf8'
  );

  // Verify direct quota snapshot reader
  const qSnap = readQuotaSnapshot(appDataDir);
  assert.equal(qSnap.available, true);
  assert.equal(qSnap.tierName, 'Google AI Ultra');
  assert.equal(qSnap.gemini.fiveHour.usedPct, 27.1);
  assert.equal(qSnap.claude.weekly.usedPct, 1.8);
  assert.ok(typeof qSnap.gemini.fiveHour.pacePct === 'number');

  // Seed transcript with token usage & artifact
  fs.writeFileSync(
    path.join(logDir, 'transcript.jsonl'),
    [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        content: '<USER_REQUEST>\n分析移动端上下文监控方案\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-carbon-medium',
        input_tokens: 2700,
        cache_read_tokens: 372200,
        output_tokens: 1800,
        content: '已完成方案分析并整理好接口结构。',
      }),
    ].join('\n') + '\n',
    'utf8'
  );
  fs.writeFileSync(path.join(convBrainDir, 'implementation_plan.md'), '# Plan\n', 'utf8');

  const directTm = readConversationTelemetry(convId, appDataDir);
  assert.equal(directTm.hasData, true);
  assert.equal(directTm.model.familyName, 'Gemini 4 Carbon');
  assert.equal(directTm.context.used, 374900);
  assert.equal(directTm.context.cached, 372200);
  assert.equal(directTm.context.uncached, 2700);

  const sentAgentApiCalls = [];
  const createPayloads = [];
  const switchedConvId = 'ffffffff-1111-2222-3333-444444444444';

  const upstream = new AntigravityUpstream({
    env: { ANTIGRAVITY_APP_DATA_DIR: appDataDir },
    sharedRuntimeDir: stateDir,
    fetchImpl: async (url, init) => {
      const u = String(url);
      if (u.endsWith('/healthz')) return new Response('ok', { status: 200 });
      if (u.endsWith('/GetConversation')) {
        const body = JSON.parse(String(init?.body || '{}'));
        return new Response(
          JSON.stringify({
            id: body.id || convId,
            metadata: { projectId: 'proj-mobile' },
            annotations: { title: '监控测试对话' },
            state: { runState: 'RUN_STATE_IDLE', updateTime: new Date().toISOString() },
          }),
          { status: 200 }
        );
      }
      if (u.endsWith('/CreateConversation')) {
        const body = JSON.parse(String(init?.body || '{}'));
        createPayloads.push(body);
        return new Response(
          JSON.stringify({
            id: switchedConvId,
            metadata: { projectId: body.projectId || 'proj-mobile' },
            annotations: { title: body.title || '监控测试对话' },
            state: { runState: 'RUN_STATE_RUNNING', updateTime: new Date().toISOString() },
          }),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected fetch: ${u}`);
    },
    execFileImpl: (_exe, args, _opts, cb) => {
      sentAgentApiCalls.push(args);
      cb(null, 'Delivered', '');
    },
  });

  upstream.updateRuntime({
    lsAddress: '127.0.0.1:59998',
    csrfToken: 'test-csrf',
    appDataDir,
    projectId: 'proj-mobile',
    cwd: rootDir,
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
    const pin = (await offerRes.json()).network.offer.pin;
    const claimRes = await fetch(`http://127.0.0.1:${gw.dataPort}/api/pair/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin }),
    });
    const { deviceToken } = await claimRes.json();

    const ws = new WebSocket(`ws://127.0.0.1:${gw.dataPort}/ws?auth=${encodeURIComponent(deviceToken)}`);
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
      }
    });
    const rpc = (m, p = {}) =>
      new Promise((resolve, reject) => {
        const id = seq++;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ t: 'req', id, m, p }));
      });

    // 1. telemetry.get returns context breakdown + quota + model catalog
    const tmRes = await rpc('telemetry.get', { conversationId: convId });
    assert.equal(tmRes.quota.tierName, 'Google AI Ultra');
    assert.equal(tmRes.telemetry.context.used, 374900);
    assert.ok(tmRes.models.families.length >= 6);

    // 2. session.compact sends /compact to active conversation
    await rpc('session.compact', { conversationId: convId });
    assert.deepEqual(sentAgentApiCalls[0].slice(-2), [convId, '/compact']);

    // 3. session.switchModel creates continuation conversation pinned to new model with carryover link
    const swRes = await rpc('session.switchModel', {
      conversationId: convId,
      model: 'claude-opus-5-5-high',
      prompt: '请用 Opus 5.5 审查架构方案',
    });
    assert.equal(swRes.conversation.id, switchedConvId);
    assert.equal(swRes.model.familyName, 'Claude Opus 5.5');
    assert.equal(createPayloads.length, 1);
    assert.equal(createPayloads[0].model, 'claude-opus-5-5-high');
    assert.equal(createPayloads[0].projectId, 'proj-mobile');
    const promptSent = createPayloads[0].prompt[0].text;
    assert.match(promptSent, new RegExp(`conversation://${convId}`));
    assert.match(promptSent, /implementation_plan\.md/);
    assert.match(promptSent, /请用 Opus 5\.5 审查架构方案/);

    // 4. Read-only mode blocks session.compact and session.switchModel
    await fetch(`http://127.0.0.1:${gw.adminPort}/api/admin/policy`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-agy-admin-secret': gw.adminSecret,
      },
      body: JSON.stringify({ accessMode: 'readonly' }),
    });
    await assert.rejects(() => rpc('session.compact', { conversationId: convId }), /只读观察模式/);
    await assert.rejects(
      () => rpc('session.switchModel', { conversationId: convId, model: 'gemini-4-neon-high' }),
      /只读观察模式/
    );

    ws.close();
  } finally {
    await gw.close();
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('discoverLiveHubDaemon, isolated agentapi env & mobile SYSTEM_MESSAGE transcript normalization', async () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hub-test-'));
  try {
    const appDataDir = path.join(rootDir, 'appdata');
    const daemonDir = path.join(appDataDir, 'daemon');
    fs.mkdirSync(daemonDir, { recursive: true });

    // Stale dead PID file + live current process PID file
    fs.writeFileSync(
      path.join(daemonDir, 'hub_11111.json'),
      JSON.stringify({ pid: 99999999, httpPort: 11111, csrfToken: 'stale-tok' }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(daemonDir, 'hub_22222.json'),
      JSON.stringify({ pid: process.pid, httpPort: 22222, csrfToken: 'live-tok', lsVersion: '2.37.0' }),
      'utf8'
    );

    const live = discoverLiveHubDaemon(appDataDir);
    assert.ok(live);
    assert.equal(live.lsAddress, '127.0.0.1:22222');
    assert.equal(live.csrfToken, 'live-tok');

    const capturedEnvs = [];
    const upstream = new AntigravityUpstream({
      env: {
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
        ANTIGRAVITY_PROJECT_ID: 'stale-proj',
        ANTIGRAVITY_TRAJECTORY_ID: 'stale-traj',
        HTTP_PROXY: 'http://127.0.0.1:7897',
      },
      sharedRuntimeDir: path.join(rootDir, 'state'),
      execFileImpl: (_exe, _args, opts, cb) => {
        capturedEnvs.push(opts.env);
        cb(null, '{"response":{"sendMessage":{}}}', '');
      },
    });

    // In-project send passes exact projectId & strips stale trajectory/proxy vars
    await upstream.sendMessageToConversation('11111111-2222-3333-4444-555555555555', 'hello', {
      projectId: 'target-proj-1',
    });
    assert.equal(capturedEnvs[0].ANTIGRAVITY_LS_ADDRESS, '127.0.0.1:22222');
    assert.equal(capturedEnvs[0].ANTIGRAVITY_CSRF_TOKEN, 'live-tok');
    assert.equal(capturedEnvs[0].ANTIGRAVITY_CONVERSATION_ID, '11111111-2222-3333-4444-555555555555');
    assert.equal(capturedEnvs[0].ANTIGRAVITY_PROJECT_ID, 'target-proj-1');
    assert.equal(capturedEnvs[0].ANTIGRAVITY_TRAJECTORY_ID, undefined);
    assert.equal(capturedEnvs[0].HTTP_PROXY, undefined);

    // Outside-of-project send leaves ANTIGRAVITY_PROJECT_ID unset
    await upstream.sendMessageToConversation('11111111-2222-3333-4444-555555555555', 'hi', {
      projectId: '',
    });
    assert.equal(capturedEnvs[1].ANTIGRAVITY_PROJECT_ID, undefined);

    // Mobile-delivered SYSTEM_MESSAGE normalizes back into a persistent user bubble
    const norm = normalizeTranscriptStep({
      step_index: 5,
      type: 'SYSTEM_MESSAGE',
      content:
        'The following is a <SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-05T16:46:10Z sender=system priority=MESSAGE_PRIORITY_HIGH content=手机发来的指令\n</SYSTEM_MESSAGE>',
    });
    assert.equal(norm?.kind, 'user');
    assert.equal(norm?.text, '手机发来的指令');
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});
