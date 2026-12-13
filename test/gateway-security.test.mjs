import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AntigravityUpstream } from '../server/agy-upstream.mjs';
import { MobileRemoteGateway, clientIpOf, safeSecretEquals } from '../server/gateway.mjs';
import { upgradeToWebSocket } from '../server/ws-codec.mjs';

function encodeMaskedTextFrame(text) {
  const payload = Buffer.from(String(text), 'utf8');
  const mask = crypto.randomBytes(4);
  let header;
  if (payload.length < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x81;
    header[1] = 0x80 | payload.length;
  } else {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x81;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
  }
  const masked = Buffer.allocUnsafe(payload.length);
  for (let i = 0; i < payload.length; i++) {
    masked[i] = payload[i] ^ mask[i & 3];
  }
  return Buffer.concat([header, mask, masked]);
}

function parseServerWsFrames(buf) {
  const frames = [];
  let offset = 0;
  while (offset + 2 <= buf.length) {
    const opcode = buf[offset] & 0x0f;
    const masked = (buf[offset + 1] & 0x80) !== 0;
    let len = buf[offset + 1] & 0x7f;
    let pos = offset + 2;
    if (len === 126) {
      if (pos + 2 > buf.length) break;
      len = buf.readUInt16BE(pos);
      pos += 2;
    } else if (len === 127) {
      if (pos + 8 > buf.length) break;
      len = Number(buf.readBigUInt64BE(pos));
      pos += 8;
    }
    if (masked) pos += 4;
    if (pos + len > buf.length) break;
    frames.push({ opcode, masked, payload: buf.subarray(pos, pos + len) });
    offset = pos + len;
  }
  return frames;
}

function rawHttpUpgrade({ port, reqPath, origin = null, host = null }) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
      const wsKey = crypto.randomBytes(16).toString('base64');
      const lines = [
        `GET ${reqPath} HTTP/1.1`,
        `Host: ${host || `127.0.0.1:${port}`}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${wsKey}`,
        'Sec-WebSocket-Version: 13',
      ];
      if (origin !== null) lines.push(`Origin: ${origin}`);
      lines.push('', '');
      sock.write(lines.join('\r\n'));
    });

    let raw = Buffer.alloc(0);
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      const idx = raw.indexOf('\r\n\r\n');
      const headText = idx >= 0 ? raw.subarray(0, idx).toString('utf8') : raw.toString('utf8');
      const rest = idx >= 0 ? raw.subarray(idx + 4) : Buffer.alloc(0);
      const statusMatch = headText.match(/^HTTP\/1\.1\s+(\d{3})/);
      resolve({
        status: statusMatch ? Number(statusMatch[1]) : 0,
        headText,
        rest,
        socket: sock,
      });
    };

    const onData = (chunk) => {
      raw = Buffer.concat([raw, chunk]);
      if (raw.includes('\r\n\r\n')) {
        sock.pause();
        sock.removeListener('data', onData);
        finish();
      }
    };
    sock.on('data', onData);
    sock.on('end', finish);
    sock.on('close', finish);
    sock.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

function createRpcClient(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const events = [];
    const pending = new Map();
    let nextId = 1;

    ws.addEventListener('open', () => {
      const rpc = (m, p = {}) =>
        new Promise((res, rej) => {
          const id = nextId++;
          pending.set(id, { resolve: res, reject: rej });
          ws.send(JSON.stringify({ t: 'req', id, m, p }));
        });
      resolve({ ws, events, rpc });
    });

    ws.addEventListener('error', (ev) => reject(ev?.error || new Error('WS connection error')));

    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.t === 'res' && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.ok) {
          entry.resolve(msg.r);
        } else {
          const err = new Error(msg.e?.msg || 'rpc_error');
          err.code = msg.e?.code || 'rpc_error';
          entry.reject(err);
        }
      } else if (msg.t === 'evt') {
        events.push(msg);
      }
    });
  });
}

async function pairDevice(gw) {
  const offerRes = await fetch(`http://127.0.0.1:${gw.adminPort}/api/admin/offer`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-agy-admin-secret': gw.adminSecret,
    },
    body: JSON.stringify({ ttlSec: 120 }),
  });
  const offerData = await offerRes.json();
  assert.equal(offerData.ok, true);

  const claimRes = await fetch(`http://127.0.0.1:${gw.dataPort}/api/pair/claim`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'SecurityTestPhone Safari' },
    body: JSON.stringify({ pin: offerData.network.offer.pin }),
  });
  assert.equal(claimRes.status, 200);
  const claimData = await claimRes.json();
  assert.ok(claimData.deviceToken);
  return claimData.deviceToken;
}

test('ws-codec rejects unmasked client frames with RFC 6455 close code 1002', async () => {
  const receivedMessages = [];
  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  server.on('upgrade', (req, socket, head) => {
    const client = upgradeToWebSocket(req, socket, head, { pingIntervalMs: 0 });
    client?.on('message', (msg) => receivedMessages.push(msg));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const { status, rest, socket } = await rawHttpUpgrade({ port, reqPath: '/ws' });
    assert.equal(status, 101);

    const trailingChunks = rest.length ? [rest] : [];
    const closed = new Promise((resolve) => {
      socket.on('data', (chunk) => trailingChunks.push(chunk));
      socket.on('end', () => {
        socket.end();
        resolve();
      });
      socket.on('close', resolve);
    });
    socket.resume();

    // Send raw unmasked client text frame (FIN=1, opcode=0x1, MASK=0, len=5, "hello")
    const unmasked = Buffer.concat([Buffer.from([0x81, 0x05]), Buffer.from('hello', 'utf8')]);
    socket.write(unmasked);

    await closed;
    const frames = parseServerWsFrames(Buffer.concat(trailingChunks));
    const closeFrame = frames.find((f) => f.opcode === 0x8);
    assert.ok(closeFrame, 'Server must send a Close frame on unmasked client frame');
    assert.equal(closeFrame.masked, false, 'Server frames must not be masked');
    assert.equal(closeFrame.payload.readUInt16BE(0), 1002);
    assert.match(closeFrame.payload.subarray(2).toString('utf8'), /must be masked/i);
    assert.equal(receivedMessages.length, 0, 'Unmasked frame payload must never be delivered');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Security helpers: clientIpOf proxy trust boundary and timing-safe secret check', () => {
  // Untrusted remote IP (RFC 5737 doc range) must ignore spoofed forwarding headers
  assert.equal(
    clientIpOf({
      socket: { remoteAddress: '192.0.2.10' },
      headers: {
        'cf-connecting-ip': '198.51.100.1',
        'x-forwarded-for': '203.0.113.5',
      },
    }),
    '192.0.2.10'
  );
  // RFC1918 LAN peers cannot spoof forwarding headers to bypass PIN rate limit
  const sampleLanIp = ['172', '16', '0', '9'].join('.');
  assert.equal(
    clientIpOf({
      socket: { remoteAddress: sampleLanIp },
      headers: { 'cf-connecting-ip': '198.51.100.77', 'x-forwarded-for': '203.0.113.88' },
    }),
    sampleLanIp
  );

  // Loopback proxy may supply cf-connecting-ip / x-forwarded-for
  assert.equal(
    clientIpOf({
      socket: { remoteAddress: '127.0.0.1' },
      headers: { 'cf-connecting-ip': '198.51.100.2' },
    }),
    '198.51.100.2'
  );
  assert.equal(
    clientIpOf({
      socket: { remoteAddress: '::1' },
      headers: { 'x-forwarded-for': '203.0.113.9, 198.51.100.2' },
    }),
    '203.0.113.9'
  );
  assert.equal(
    clientIpOf({
      socket: { remoteAddress: '::ffff:127.0.0.1' },
      headers: { 'cf-connecting-ip': '198.51.100.7' },
    }),
    '198.51.100.7'
  );
  // Non-Cloudflare loopback tunnel (e.g. localhost.run) must ignore cf-connecting-ip when trustCfHeader=false
  assert.equal(
    clientIpOf(
      {
        socket: { remoteAddress: '127.0.0.1' },
        headers: { 'cf-connecting-ip': '198.51.100.7', 'x-forwarded-for': '203.0.113.55' },
      },
      { trustCfHeader: false }
    ),
    '203.0.113.55'
  );

  assert.equal(safeSecretEquals('fake-admin-secret-01', 'fake-admin-secret-01'), true);
  assert.equal(safeSecretEquals('fake-admin-secret-01', 'fake-admin-secret-02'), false);
  assert.equal(safeSecretEquals('short', 'longer-secret'), false);
  assert.equal(safeSecretEquals('', ''), false);
});

test('Gateway security, write idempotency/rate-limit, Studio RPC allowlist & sinceSeq replay', async () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-gw-sec-'));
  const stateDir = path.join(rootDir, 'state');
  const appDataDir = path.join(rootDir, 'appdata');
  const projADir = path.join(rootDir, 'proj-alpha');
  const projBDir = path.join(rootDir, 'proj-beta');
  const convA = 'aaaa1111-2222-3333-4444-555555555555';
  const convB = 'bbbb1111-2222-3333-4444-555555555555';

  const convABrainDir = path.join(appDataDir, 'brain', convA);
  const convALogDir = path.join(convABrainDir, '.system_generated', 'logs');
  fs.mkdirSync(convALogDir, { recursive: true });
  fs.mkdirSync(projADir, { recursive: true });
  fs.mkdirSync(projBDir, { recursive: true });

  const transcriptAPath = path.join(convALogDir, 'transcript.jsonl');
  fs.writeFileSync(
    transcriptAPath,
    JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      content: '<USER_REQUEST>\ninitial prompt\n</USER_REQUEST>',
    }) + '\n',
    'utf8'
  );

  const execCalls = [];
  let failTransientRemaining = 0;

  const upstream = new AntigravityUpstream({
    env: { ANTIGRAVITY_APP_DATA_DIR: appDataDir },
    sharedRuntimeDir: stateDir,
    fetchImpl: async (url, init) => {
      const u = String(url);
      if (u.endsWith('/healthz')) return new Response('ok', { status: 200 });
      if (u.endsWith('/GetConversation')) {
        const body = JSON.parse(String(init?.body || '{}'));
        const id = body.conversationId;
        if (id === convA) {
          return new Response(
            JSON.stringify({
              id: convA,
              metadata: { projectId: 'proj-a' },
              annotations: { title: 'Alpha Session' },
              state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-01T00:00:00Z' },
            }),
            { status: 200 }
          );
        }
        if (id === convB) {
          return new Response(
            JSON.stringify({
              id: convB,
              metadata: { projectId: 'proj-b' },
              annotations: { title: 'Beta Secret Session' },
              state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-01T00:00:00Z' },
            }),
            { status: 200 }
          );
        }
      }
      throw new Error(`Unexpected fetch: ${u}`);
    },
    execFileImpl: (_exe, args, _opts, cb) => {
      execCalls.push(args);
      setTimeout(() => {
        if (failTransientRemaining > 0) {
          failTransientRemaining -= 1;
          cb(new Error('transient upstream failure'), '', 'transient upstream failure');
          return;
        }
        cb(null, `delivered-${execCalls.length}`, '');
      }, 15);
    },
  });

  // Register both projects in ls-runtime.json so both convA and convB have distinct projectCwds
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, 'ls-runtime.json'),
    JSON.stringify({
      lsAddress: '127.0.0.1:59998',
      csrfToken: 'fake-csrf-token',
      appDataDir,
      projects: {
        'proj-a': { projectId: 'proj-a', cwd: projADir, name: 'AlphaRepo' },
        'proj-b': { projectId: 'proj-b', cwd: projBDir, name: 'BetaRepo' },
      },
    }),
    'utf8'
  );

  const studioCalls = [];
  const mockStudioBridge = {
    async getStudioOverview(cid) {
      studioCalls.push(['overview', cid]);
      return { available: true, conversationId: cid, anchors: [{ id: 'anc-1' }], milestones: [] };
    },
    async getProjectGitStatus(projectCwd) {
      studioCalls.push(['gitStatus', projectCwd]);
      return {
        available: true,
        branch: 'feat/security',
        files: [{ path: 'server/gateway.mjs', status: 'M' }],
        worktrees: [{ path: projectCwd, branch: 'feat/security' }],
      };
    },
    async getProjectGitDiff(projectCwd, relPath) {
      studioCalls.push(['gitDiff', projectCwd, relPath]);
      return { available: true, path: relPath, diff: '@@ -1 +1 @@\n+hardened\n' };
    },
  };

  const mockTunnel = {
    on() {},
    snapshot() {
      return { phase: 'running', publicUrl: 'https://tunnel-demo.example' };
    },
    async restoreIfSaved() {},
    async stop() {},
  };

  const gw = new MobileRemoteGateway({
    stateDir,
    sharedRuntimeDir: stateDir,
    bindMode: 'loopback',
    dataPort: 0,
    upstream,
    tunnelManager: mockTunnel,
    studioBridge: mockStudioBridge,
  });

  await gw.start({ restoreTunnel: false });

  try {
    // Admin secret rejection check (timingSafeEqual path)
    const badAdmin = await fetch(`http://127.0.0.1:${gw.adminPort}/api/admin/status`, {
      headers: { 'x-agy-admin-secret': 'wrong-fake-secret' },
    });
    assert.equal(badAdmin.status, 401);
    await badAdmin.text();

    const deviceToken = await pairDevice(gw);

    // 1. Cross-origin and null-origin WS upgrades MUST return 403 Forbidden
    const evilRes = await rawHttpUpgrade({
      port: gw.dataPort,
      reqPath: `/ws?auth=${encodeURIComponent(deviceToken)}`,
      origin: 'https://evil.example',
    });
    assert.equal(evilRes.status, 403);
    evilRes.socket.destroy();

    const nullOriginRes = await rawHttpUpgrade({
      port: gw.dataPort,
      reqPath: `/ws?auth=${encodeURIComponent(deviceToken)}`,
      origin: 'null',
    });
    assert.equal(nullOriginRes.status, 403);
    nullOriginRes.socket.destroy();

    // Tunnel publicUrl origin MUST be allowed (101)
    const tunnelOriginRes = await rawHttpUpgrade({
      port: gw.dataPort,
      reqPath: `/ws?auth=${encodeURIComponent(deviceToken)}`,
      origin: 'https://tunnel-demo.example',
    });
    assert.equal(tunnelOriginRes.status, 101);
    tunnelOriginRes.socket.destroy();

    // 2. Same-host WS upgrade (Origin: http://127.0.0.1:<port>) MUST succeed (101) & speak WS
    const okOriginRes = await rawHttpUpgrade({
      port: gw.dataPort,
      reqPath: `/ws?auth=${encodeURIComponent(deviceToken)}`,
      origin: `http://127.0.0.1:${gw.dataPort}`,
    });
    assert.equal(okOriginRes.status, 101);
    const pingReply = await new Promise((resolve, reject) => {
      let acc = okOriginRes.rest;
      let done = false;
      const check = () => {
        if (done) return true;
        for (const f of parseServerWsFrames(acc)) {
          if (f.opcode === 0x1) {
            const parsed = JSON.parse(f.payload.toString('utf8'));
            if (parsed.t === 'res' && parsed.id === 99) {
              done = true;
              resolve(parsed);
              return true;
            }
          }
        }
        return false;
      };
      okOriginRes.socket.on('data', (chunk) => {
        acc = Buffer.concat([acc, chunk]);
        check();
      });
      okOriginRes.socket.on('error', reject);
      okOriginRes.socket.resume();
      okOriginRes.socket.write(encodeMaskedTextFrame(JSON.stringify({ t: 'req', id: 99, m: 'ping', p: {} })));
      check();
    });
    assert.equal(pingReply.ok, true);
    okOriginRes.socket.destroy();

    // 3. clientMsgId idempotency: concurrent double-tap AND sequential retry execute execFileImpl ONLY ONCE
    const client1 = await createRpcClient(`ws://127.0.0.1:${gw.dataPort}/ws?auth=${encodeURIComponent(deviceToken)}`);
    try {
      const [r1, r2] = await Promise.all([
        client1.rpc('session.send', { conversationId: convA, text: 'hello once', clientMsgId: 'idem-001' }),
        client1.rpc('session.send', { conversationId: convA, text: 'hello once', clientMsgId: 'idem-001' }),
      ]);
      assert.deepEqual(r1, r2);
      assert.equal(execCalls.length, 1);

      const r3 = await client1.rpc('session.send', {
        conversationId: convA,
        text: 'hello once',
        clientMsgId: 'idem-001',
      });
      assert.deepEqual(r3, r1);
      assert.equal(execCalls.length, 1);

      // Failed call must be evicted from idempotency cache so retries work
      // (sendMessageToConversation retries once internally, so fail 2 exec calls to force rejection)
      failTransientRemaining = 2;
      await assert.rejects(() =>
        client1.rpc('session.send', { conversationId: convA, text: 'retry me', clientMsgId: 'idem-retry' })
      );
      const retryOk = await client1.rpc('session.send', {
        conversationId: convA,
        text: 'retry me',
        clientMsgId: 'idem-retry',
      });
      assert.equal(retryOk.ok, true);

      // 4. Studio & Git RPCs (unrestricted mode, then allowlist enforcement)
      const ovAll = await client1.rpc('studio.overview', { conversationId: convA });
      assert.equal(ovAll.available, true);
      assert.equal(ovAll.conversationId, convA);

      const gsAll = await client1.rpc('project.gitStatus', { conversationId: convA });
      assert.equal(gsAll.available, true);
      assert.equal(gsAll.projectName, 'AlphaRepo');
      assert.equal(gsAll.files[0].path, 'server/gateway.mjs');

      const gdAll = await client1.rpc('project.gitDiff', {
        conversationId: convA,
        path: 'server/gateway.mjs',
      });
      assert.equal(gdAll.available, true);
      assert.match(gdAll.diff, /\+hardened/);

      // Switch to allowlist permitting ONLY convA
      const policyRes = await fetch(`http://127.0.0.1:${gw.adminPort}/api/admin/policy`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-agy-admin-secret': gw.adminSecret,
        },
        body: JSON.stringify({
          visibilityMode: 'allowlist',
          allowedConversations: [convA],
          allowedProjects: [],
        }),
      });
      assert.equal(policyRes.status, 200);
      await policyRes.text();

      studioCalls.length = 0;
      const ovAllowed = await client1.rpc('studio.overview', { conversationId: convA });
      assert.equal(ovAllowed.conversationId, convA);
      const gsAllowed = await client1.rpc('project.gitStatus', { conversationId: convA });
      assert.equal(gsAllowed.projectName, 'AlphaRepo');
      const gdAllowed = await client1.rpc('project.gitDiff', {
        conversationId: convA,
        path: 'server/gateway.mjs',
      });
      assert.equal(gdAllowed.available, true);

      // convB MUST be rejected with forbidden across all 3 RPCs without calling studioBridge
      await assert.rejects(
        () => client1.rpc('studio.overview', { conversationId: convB }),
        (err) => err.code === 'forbidden'
      );
      await assert.rejects(
        () => client1.rpc('project.gitStatus', { conversationId: convB }),
        (err) => err.code === 'forbidden'
      );
      await assert.rejects(
        () => client1.rpc('project.gitDiff', { conversationId: convB, path: 'secret.txt' }),
        (err) => err.code === 'forbidden'
      );
      assert.equal(
        studioCalls.some((c) => c.includes(convB) || c.includes(projBDir)),
        false,
        'Blocked conversation must never reach studioBridge'
      );

      // 5. Monotonic seq & session.subscribe(sinceSeq) ring buffer replay
      await client1.rpc('session.get', { conversationId: convA });

      fs.appendFileSync(
        transcriptAPath,
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          content: 'first delta message',
        }) + '\n',
        'utf8'
      );
      await gw.transcriptHub.nudgeConversation(convA);
      await new Promise((r) => setTimeout(r, 40));

      const firstDelta = client1.events.find(
        (e) => e.e === 'session.delta' && e.d.entries?.[0]?.text === 'first delta message'
      );
      const stateEvt = client1.events.find((e) => e.e === 'session.state');
      assert.ok(firstDelta && Number.isInteger(firstDelta.d.seq));
      assert.ok(stateEvt && stateEvt.d.seq > firstDelta.d.seq);
      const seq1 = firstDelta.d.seq;

      fs.appendFileSync(
        transcriptAPath,
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          content: 'second delta message',
        }) + '\n',
        'utf8'
      );
      fs.writeFileSync(path.join(convABrainDir, 'notes.md'), '# Notes\n', 'utf8');
      await gw.transcriptHub.nudgeConversation(convA);
      await new Promise((r) => setTimeout(r, 40));

      const secondDelta = client1.events.find(
        (e) => e.e === 'session.delta' && e.d.entries?.[0]?.text === 'second delta message'
      );
      const artUpdated = client1.events.find((e) => e.e === 'artifact.updated');
      assert.ok(secondDelta && secondDelta.d.seq > stateEvt.d.seq);
      assert.ok(artUpdated && artUpdated.d.seq > secondDelta.d.seq);

      // Reconnecting client subscribes with sinceSeq = seq1 -> replays stateEvt, secondDelta & artUpdated
      const clientReplay = await createRpcClient(
        `ws://127.0.0.1:${gw.dataPort}/ws?auth=${encodeURIComponent(deviceToken)}`
      );
      try {
        const subRes = await clientReplay.rpc('session.subscribe', {
          conversationId: convA,
          sinceSeq: seq1,
        });
        assert.equal(subRes.subscribed, convA);
        assert.equal(subRes.replayed, 3);
        assert.equal(subRes.latestSeq, artUpdated.d.seq);

        const replayedSeqs = clientReplay.events
          .filter((e) => e.e === 'session.delta' || e.e === 'session.state' || e.e === 'artifact.updated')
          .map((e) => e.d.seq);
        assert.deepEqual(replayedSeqs, [stateEvt.d.seq, secondDelta.d.seq, artUpdated.d.seq]);
      } finally {
        clientReplay.ws.close();
      }
    } finally {
      client1.ws.close();
    }

    // 6. Per-device write rate limit: 20 writes allowed in 60s, 21st rejected with 'rate_limited'
    const rateToken = await pairDevice(gw);
    const rateClient = await createRpcClient(`ws://127.0.0.1:${gw.dataPort}/ws?auth=${encodeURIComponent(rateToken)}`);
    try {
      for (let i = 1; i <= 20; i++) {
        const res = await rateClient.rpc('session.send', {
          conversationId: convA,
          text: `msg-${i}`,
          clientMsgId: `rl-${i}`,
        });
        assert.equal(res.ok, true);
      }

      // 21st distinct write within 60s MUST be rejected with rate_limited
      await assert.rejects(
        () =>
          rateClient.rpc('session.send', {
            conversationId: convA,
            text: 'msg-21',
            clientMsgId: 'rl-21',
          }),
        (err) => err.code === 'rate_limited'
      );

      // Retrying an already-cached clientMsgId still returns the cached result cleanly
      const cachedRetry = await rateClient.rpc('session.send', {
        conversationId: convA,
        text: 'msg-20',
        clientMsgId: 'rl-20',
      });
      assert.equal(cachedRetry.ok, true);
    } finally {
      rateClient.ws.close();
    }
    // 7. Rotating-IP PIN brute-force burns the active offer after global OFFER_MAX_FAILURES (20)
    const burnOfferRes = await fetch(`http://127.0.0.1:${gw.adminPort}/api/admin/offer`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-agy-admin-secret': gw.adminSecret,
      },
      body: JSON.stringify({ ttlSec: 120 }),
    });
    const burnPin = (await burnOfferRes.json()).network.offer.pin;
    const wrongPin = burnPin === '000000' ? '999999' : '000000';
    for (let i = 1; i <= 20; i++) {
      const failRes = await fetch(`http://127.0.0.1:${gw.dataPort}/api/pair/claim`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-forwarded-for': `203.0.113.${i}`,
        },
        body: JSON.stringify({ pin: wrongPin }),
      });
      assert.equal(failRes.status, 403);
    }
    // Even the real PIN must now fail because the offer self-destructed after 20 total failures
    const afterBurn = await fetch(`http://127.0.0.1:${gw.dataPort}/api/pair/claim`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-forwarded-for': '203.0.113.200',
      },
      body: JSON.stringify({ pin: burnPin }),
    });
    assert.equal(afterBurn.status, 403);
  } finally {
    await gw.close();
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});
