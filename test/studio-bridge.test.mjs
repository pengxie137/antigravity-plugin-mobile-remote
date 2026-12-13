import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { listAvailableModels, MODEL_FAMILIES, readQuotaSnapshot } from '../server/metrics-quota.mjs';
import { TunnelManager } from '../server/network-tunnel.mjs';
import { resolveStudioPipePath, StudioBridgeClient } from '../server/studio-bridge-client.mjs';

function runGit(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

test('resolveStudioPipePath hashes anti-claude/remote dir for win32 named pipe and POSIX socket', () => {
  const appDataDir = path.join(os.tmpdir(), 'agy-pipe-hash-fixture');
  const remoteDir = path.join(appDataDir, 'anti-claude', 'remote');
  const expectedHash = crypto.createHash('sha256').update(remoteDir).digest('hex').slice(0, 16);

  assert.equal(resolveStudioPipePath(appDataDir, 'win32'), `\\\\.\\pipe\\maga-rem-${expectedHash}`);
  assert.equal(resolveStudioPipePath(appDataDir, 'linux'), path.join(remoteDir, 'bridge.sock'));
  assert.equal(resolveStudioPipePath(appDataDir, 'darwin'), path.join(remoteDir, 'bridge.sock'));
  assert.equal(
    resolveStudioPipePath(appDataDir),
    process.platform === 'win32'
      ? `\\\\.\\pipe\\maga-rem-${expectedHash}`
      : path.join(remoteDir, 'bridge.sock')
  );
  assert.equal(resolveStudioPipePath(''), '');
});

test('readQuotaSnapshot supports 3-pool quota including codex and codex-only snapshots', () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-quota3-test-'));
  try {
    const appDataDir = path.join(rootDir, 'appdata');
    const studioDir = path.join(appDataDir, 'anti-claude');
    fs.mkdirSync(studioDir, { recursive: true });
    const nowSec = Math.floor(Date.now() / 1000);

    // 1. All 3 pools present
    fs.writeFileSync(
      path.join(studioDir, 'quota-state.json'),
      JSON.stringify({
        tierName: 'AI Ultra',
        updatedAt: Date.now(),
        codexPlanType: 'pro',
        gemini: {
          fiveHourRemainingPct: 80,
          weeklyRemainingPct: 70,
          fiveHourResetSec: nowSec + 7200,
          weeklyResetSec: nowSec + 3 * 86400,
        },
        claude: {
          fiveHourRemainingPct: 90,
          weeklyRemainingPct: 85,
          fiveHourResetSec: nowSec + 10800,
          weeklyResetSec: nowSec + 4 * 86400,
        },
        codex: {
          fiveHourRemainingPct: 62.5,
          weeklyRemainingPct: 44,
          fiveHourResetSec: nowSec + 9000,
          weeklyResetSec: nowSec + 5 * 86400,
        },
      }),
      'utf8'
    );

    const triSnap = readQuotaSnapshot(appDataDir);
    assert.equal(triSnap.available, true);
    assert.equal(triSnap.gemini.fiveHour.usedPct, 20);
    assert.equal(triSnap.claude.weekly.usedPct, 15);
    assert.equal(triSnap.codex.fiveHour.usedPct, 37.5);
    assert.equal(triSnap.codex.weekly.usedPct, 56);
    assert.equal(triSnap.codex.planType, 'pro');

    // 2. Codex-only snapshot still succeeds
    fs.writeFileSync(
      path.join(studioDir, 'quota-state.json'),
      JSON.stringify({
        tierName: 'Codex Plan',
        codexPlanType: 'plus',
        codex: {
          fiveHourRemainingPct: 55,
          weeklyRemainingPct: 75,
          fiveHourResetSec: nowSec + 3600,
          weeklyResetSec: nowSec + 2 * 86400,
        },
      }),
      'utf8'
    );

    const codexOnly = readQuotaSnapshot(appDataDir);
    assert.equal(codexOnly.available, true);
    assert.equal(codexOnly.gemini, null);
    assert.equal(codexOnly.claude, null);
    assert.equal(codexOnly.codex.fiveHour.usedPct, 45);
    assert.equal(codexOnly.codex.planType, 'plus');
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('listAvailableModels respects studio-prefs hiddenModels and defaultTierByFamily safely', () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-models-prefs-test-'));
  try {
    const appDataDir = path.join(rootDir, 'appdata');
    const studioDir = path.join(appDataDir, 'anti-claude');
    fs.mkdirSync(studioDir, { recursive: true });

    // Without studio-prefs.json
    const baseline = listAvailableModels(appDataDir);
    assert.equal(baseline.studioPrefsApplied, false);
    assert.equal(baseline.families.length, MODEL_FAMILIES.length);

    // Hide one full family + one individual effort, and override defaultTier for two families
    fs.writeFileSync(
      path.join(studioDir, 'studio-prefs.json'),
      JSON.stringify({
        hiddenModels: ['tier-aliases', 'gemini-4-neon-low'],
        defaultTierByFamily: {
          'gemini-4-neon': 'high',
          'claude-sonnet-5-5': 'low',
        },
      }),
      'utf8'
    );

    const filtered = listAvailableModels(appDataDir);
    assert.equal(filtered.studioPrefsApplied, true);
    assert.equal(
      filtered.families.some((f) => f.id === 'tier-aliases'),
      false
    );

    const neon = filtered.families.find((f) => f.id === 'gemini-4-neon');
    assert.ok(neon);
    assert.equal(neon.defaultTier, 'high');
    assert.equal(
      neon.efforts.some((e) => e.modelId === 'gemini-4-neon-low'),
      false
    );
    assert.equal(neon.efforts.length, 3);

    const sonnet = filtered.families.find((f) => f.id === 'claude-sonnet-5-5');
    assert.ok(sonnet);
    assert.equal(sonnet.defaultTier, 'low');

    // Original MODEL_FAMILIES constant must remain unmutated
    const origNeon = MODEL_FAMILIES.find((f) => f.id === 'gemini-4-neon');
    assert.equal(origNeon.defaultTier, 'medium');
    assert.equal(origNeon.efforts.length, 4);

    // Safety guard: hiding every family falls back to full family list
    fs.writeFileSync(
      path.join(studioDir, 'studio-prefs.json'),
      JSON.stringify({
        hiddenModels: MODEL_FAMILIES.map((f) => f.id),
      }),
      'utf8'
    );
    const guardRes = listAvailableModels(appDataDir);
    assert.equal(guardRes.families.length, MODEL_FAMILIES.length);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('StudioBridgeClient.getStudioOverview reads lineage-v4, opus-gate-data, prefs & live read-only NDJSON pipe', async () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-studio-ov-test-'));
  let server = null;
  try {
    const appDataDir = path.join(rootDir, 'appdata');
    const studioDir = path.join(appDataDir, 'anti-claude');
    const cid = 'conv-1234-abcd-5678';
    fs.mkdirSync(path.join(studioDir, 'lineage-v4'), { recursive: true });
    fs.mkdirSync(path.join(studioDir, 'opus-gate-data'), { recursive: true });
    fs.mkdirSync(path.join(studioDir, 'remote'), { recursive: true });

    fs.writeFileSync(
      path.join(studioDir, 'install-state.json'),
      JSON.stringify({ version: '1.9.4' }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(studioDir, 'studio-prefs.json'),
      JSON.stringify({
        autonomyProfile: 'balanced',
        autoCompactMode: 'auto',
        autoCompactThresholdPct: 78,
        opusGateMode: 'split',
        opusGateModel: 'codex',
        anchorsMode: 'auto',
        fleetDelegationEnabled: true,
        hiddenModels: ['tier-aliases'],
        defaultTierByFamily: { 'gemini-4-neon': 'high' },
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(studioDir, 'daemon-options.json'),
      JSON.stringify({ autonomyProfile: 'cautious' }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(studioDir, 'lineage-v4', `${cid}.json`),
      JSON.stringify({
        rootUserGoal: 'Implement studio bridge',
        milestones: [
          {
            stage_key: 'phase-1',
            title: 'Bridge client',
            status: 'done',
            detail: 'Read-only IPC and git helpers',
          },
        ],
        v4Items: [
          {
            kind: 'quant_anchor',
            statement: 'Diff output capped at 128 KiB',
            detail: 'MAX_DIFF_BYTES = 131072',
          },
        ],
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(studioDir, 'opus-gate-data', `${cid}.json`),
      JSON.stringify({
        pendingPlanHash: 'plan-aaa',
        blockingPlanHash: null,
        blockingLandingHash: 'land-bbb',
        activeReviewWorker: 'review-opus',
      }),
      'utf8'
    );

    const client = new StudioBridgeClient({ getAppDataDir: () => appDataDir });

    // 1. Offline (no pipe server): ENOENT handled gracefully, reads disk files cleanly
    const offline = await client.getStudioOverview(cid);
    assert.equal(offline.installed, true);
    assert.equal(offline.pipeConnected, false);
    assert.equal(offline.version, '1.9.4');
    assert.equal(offline.prefs.autonomyProfile, 'balanced');
    assert.equal(offline.prefs.autoCompactMode, 'auto');
    assert.equal(offline.prefs.autoCompactThresholdPct, 78);
    assert.equal(offline.prefs.opusGateMode, 'split');
    assert.equal(offline.prefs.opusGateModel, 'codex');
    assert.equal(offline.prefs.anchorsMode, 'auto');
    assert.equal(offline.prefs.fleetDelegationEnabled, true);
    assert.deepEqual(offline.prefs.hiddenModels, ['tier-aliases']);
    assert.deepEqual(offline.prefs.defaultTierByFamily, { 'gemini-4-neon': 'high' });
    assert.deepEqual(offline.opusGate, {
      pendingPlanHash: 'plan-aaa',
      blockingPlanHash: null,
      blockingLandingHash: 'land-bbb',
      activeReviewWorker: 'review-opus',
    });
    assert.deepEqual(offline.lineage, {
      rootUserGoal: 'Implement studio bridge',
      milestones: [
        {
          stageKey: 'phase-1',
          title: 'Bridge client',
          status: 'done',
          detail: 'Read-only IPC and git helpers',
        },
      ],
      anchors: [
        {
          kind: 'quant_anchor',
          statement: 'Diff output capped at 128 KiB',
          detail: 'MAX_DIFF_BYTES = 131072',
        },
      ],
    });
    assert.deepEqual(offline.worktrees, []);

    // 2. Invalid conversationId never traverses disk
    const invalidCidOv = await client.getStudioOverview('../escape');
    assert.equal(invalidCidOv.lineage, null);
    assert.equal(invalidCidOv.opusGate, null);

    // 3. Live read-only NDJSON pipe ignores unsolicited { event: 'tap' } lines and merges live data
    const receivedRequests = [];
    const pipePath = resolveStudioPipePath(appDataDir);
    server = net.createServer((socket) => {
      let buf = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const req = JSON.parse(line);
          receivedRequests.push(req);
          // Emit unsolicited tap event before actual matching reply
          socket.write(`${JSON.stringify({ event: 'tap', ts: Date.now() })}\n`);
          socket.write(
            `${JSON.stringify({
              id: req.id,
              ok: true,
              result: {
                version: '2.0.1',
                worktrees: [
                  { path: '/tmp/wt-main', branch: 'main', head: '1111111', isMain: true },
                  { path: '/tmp/wt-feat', branch: 'feat-ui', head: '2222222', isMain: false },
                ],
              },
            })}\n`
          );
        }
      });
    });

    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(pipePath, resolve);
    });

    const online = await client.getStudioOverview(cid);
    assert.equal(online.pipeConnected, true);
    assert.equal(online.version, '2.0.1');
    assert.equal(online.worktrees.length, 2);
    assert.equal(online.worktrees[1].branch, 'feat-ui');
    assert.equal(receivedRequests.length, 1);
    assert.equal(receivedRequests[0].method, 'studio.overview');
    assert.equal(receivedRequests[0].params.cascadeId, cid);
    assert.equal('udsWriteToken' in receivedRequests[0].params, false);

    // 3b. Real agy-studio lineage-v4 `<cid>--<hash>.json` naming & null Codex quota guard
    const cidHashed = '11223344-5566-7788-99aa-bbccddeeff00';
    fs.writeFileSync(
      path.join(studioDir, 'lineage-v4', `${cidHashed}--abcd1234.json`),
      JSON.stringify({
        rootUserGoal: 'Hashed lineage goal',
        milestones: [{ stageKey: 's1', title: 'Done stage', status: 'done', detail: '' }],
        v4Items: [],
      }),
      'utf8'
    );
    const hashedOv = await client.getStudioOverview(cidHashed);
    assert.equal(hashedOv.lineage?.rootUserGoal, 'Hashed lineage goal');
    assert.equal(hashedOv.lineage?.milestones.length, 1);

    fs.writeFileSync(
      path.join(studioDir, 'quota-state.json'),
      JSON.stringify({
        tierName: 'Test Tier',
        gemini: { fiveHourRemainingPct: 90, weeklyRemainingPct: 80 },
        codex: { fiveHourRemainingPct: null, weeklyRemainingPct: null },
      }),
      'utf8'
    );
    const qNullCodex = readQuotaSnapshot(appDataDir);
    assert.equal(qNullCodex.codex, null);

    fs.writeFileSync(
      path.join(studioDir, 'studio-prefs.json'),
      JSON.stringify({ defaultTierByFamily: { 'Gemini 4 Neon': 'xhigh' } }),
      'utf8'
    );
    const namedPrefModels = listAvailableModels(appDataDir);
    assert.equal(namedPrefModels.families.find((f) => f.id === 'gemini-4-neon')?.defaultTier, 'xhigh');

    // 4. Write actions are strictly rejected by _callPipe
    const reqCountBeforeWrite = receivedRequests.length;
    const blocked = await client._callPipe('studio.setPrefs', { autonomyProfile: 'yolo' });
    assert.equal(blocked, null);
    assert.equal(receivedRequests.length, reqCountBeforeWrite);
  } finally {
    if (server) {
      await new Promise((resolve) => server.close(() => resolve()));
    }
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('StudioBridgeClient.getProjectGitStatus & getProjectGitDiff handle git states, truncation & path security', async () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-git-bridge-test-'));
  try {
    const appDataDir = path.join(rootDir, 'appdata');
    const repoDir = path.join(rootDir, 'repo');
    const nonGitDir = path.join(rootDir, 'plain-dir');
    fs.mkdirSync(appDataDir, { recursive: true });
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(nonGitDir, { recursive: true });

    // Initialize isolated temporary git repo on branch main
    runGit(repoDir, ['init']);
    runGit(repoDir, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
    runGit(repoDir, ['config', 'user.name', 'Test Bot']);
    runGit(repoDir, ['config', 'user.email', 'test@example.com']);
    runGit(repoDir, ['config', 'core.autocrlf', 'false']);

    fs.writeFileSync(path.join(repoDir, 'README.md'), 'line-1\nline-2\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'deleted.txt'), 'goodbye\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'big.txt'), 'seed\n', 'utf8');
    runGit(repoDir, ['add', 'README.md', 'deleted.txt', 'big.txt']);
    runGit(repoDir, ['commit', '-m', 'initial commit']);

    // Unstaged modification
    fs.writeFileSync(path.join(repoDir, 'README.md'), 'line-1\nline-2\nline-3-added\n', 'utf8');
    // Staged new file
    fs.writeFileSync(path.join(repoDir, 'staged.txt'), 'staged-content\n', 'utf8');
    runGit(repoDir, ['add', 'staged.txt']);
    // Untracked file
    fs.writeFileSync(path.join(repoDir, 'untracked.txt'), 'hello untracked\nsecond line\n', 'utf8');
    // Deleted file
    fs.rmSync(path.join(repoDir, 'deleted.txt'));
    // Large unstaged diff (> 128 KiB)
    fs.writeFileSync(path.join(repoDir, 'big.txt'), `${'x'.repeat(120)}\n`.repeat(1400), 'utf8');

    const client = new StudioBridgeClient({ getAppDataDir: () => appDataDir });

    // Non-git directory returns available: false
    const nonGitStatus = await client.getProjectGitStatus(nonGitDir);
    assert.equal(nonGitStatus.available, false);
    assert.deepEqual(nonGitStatus.files, []);

    // Git status parses branch, files, flags, and worktrees
    const st = await client.getProjectGitStatus(repoDir);
    assert.equal(st.available, true);
    assert.equal(st.branch, 'main');
    assert.equal(st.ahead, 0);
    assert.equal(st.behind, 0);

    const byPath = new Map(st.files.map((f) => [f.path, f]));
    assert.equal(byPath.get('README.md')?.unstaged, true);
    assert.equal(byPath.get('README.md')?.staged, false);
    assert.equal(byPath.get('staged.txt')?.staged, true);
    assert.equal(byPath.get('staged.txt')?.unstaged, false);
    assert.equal(byPath.get('untracked.txt')?.untracked, true);
    assert.equal(byPath.get('deleted.txt')?.unstaged, true);
    assert.ok(st.worktrees.length >= 1);
    assert.equal(st.worktrees[0].isMain, true);
    assert.equal(st.worktrees[0].branch, 'main');

    // Unstaged diff
    const readmeDiff = await client.getProjectGitDiff(repoDir, 'README.md');
    assert.equal(readmeDiff.path, 'README.md');
    assert.equal(readmeDiff.truncated, false);
    assert.match(readmeDiff.diff, /\+line-3-added/);

    // Staged diff fallback (git diff --cached)
    const stagedDiff = await client.getProjectGitDiff(repoDir, 'staged.txt');
    assert.equal(stagedDiff.truncated, false);
    assert.match(stagedDiff.diff, /\+staged-content/);

    // Untracked file preview fallback
    const untrackedDiff = await client.getProjectGitDiff(repoDir, 'untracked.txt');
    assert.equal(untrackedDiff.truncated, false);
    assert.match(untrackedDiff.diff, /--- \/dev\/null/);
    assert.match(untrackedDiff.diff, /\+hello untracked/);

    // Deleted file passes parent realpath check and returns deletion diff
    const deletedDiff = await client.getProjectGitDiff(repoDir, 'deleted.txt');
    assert.equal(deletedDiff.truncated, false);
    assert.match(deletedDiff.diff, /-goodbye/);

    // Large diff truncates at 128 KiB
    const bigDiff = await client.getProjectGitDiff(repoDir, 'big.txt');
    assert.equal(bigDiff.truncated, true);
    assert.ok(Buffer.byteLength(bigDiff.diff, 'utf8') <= 128 * 1024);

    // Security rejections (including staged secret + glob pathspec bypass `[.]env`)
    fs.writeFileSync(path.join(repoDir, '.env'), 'SECRET_KEY=top-secret-test\n', 'utf8');
    runGit(repoDir, ['add', '.env']);
    await assert.rejects(() => client.getProjectGitDiff(repoDir, '.env'), /sensitive|credential|secret/i);
    const globAttempt = await client.getProjectGitDiff(repoDir, '[.]env');
    assert.equal(globAttempt.diff, '', 'Literal pathspecs must prevent [.]env glob from matching .env');
    await assert.rejects(() => client.getProjectGitDiff(repoDir, '../escape'), /traversal|escapes/i);
    await assert.rejects(() => client.getProjectGitDiff(repoDir, 'sub/../../escape'), /traversal|escapes/i);
    await assert.rejects(() => client.getProjectGitDiff(repoDir, '--flag'), /leading dash/i);
    await assert.rejects(() => client.getProjectGitDiff(repoDir, '--output=pwn.txt'), /leading dash/i);
    await assert.rejects(() => client.getProjectGitDiff(repoDir, ''), /required/i);
    await assert.rejects(() => client.getProjectGitDiff(repoDir, 'README.md\0'), /null byte/i);
    await assert.rejects(
      () => client.getProjectGitDiff(repoDir, path.resolve(repoDir, 'README.md')),
      /absolute/i
    );
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('TunnelManager._shouldTriggerWakeHeal enforces 120s cooldown and 3/hr rolling cap', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-wake-heal-test-'));
  try {
    const tm = new TunnelManager({ stateDir });
    const t0 = 1_700_000_000_000;

    // 1st wake heal allowed
    assert.equal(tm._shouldTriggerWakeHeal(t0), true);
    assert.equal(tm._wakeRestarts.length, 1);

    // Blocked within 120s cooldown
    assert.equal(tm._shouldTriggerWakeHeal(t0 + 30_000), false);
    assert.equal(tm._shouldTriggerWakeHeal(t0 + 119_999), false);

    // 2nd and 3rd wake heals allowed once cooldown expires
    assert.equal(tm._shouldTriggerWakeHeal(t0 + 120_000), true);
    assert.equal(tm._shouldTriggerWakeHeal(t0 + 240_000), true);
    assert.equal(tm._wakeRestarts.length, 3);

    // 4th within rolling hour blocked even after cooldown elapsed
    assert.equal(tm._shouldTriggerWakeHeal(t0 + 360_000), false);
    assert.equal(tm._shouldTriggerWakeHeal(t0 + 1_800_000), false);

    // Once oldest entry ages out (> 1 hour), healing is permitted again
    assert.equal(tm._shouldTriggerWakeHeal(t0 + 3_600_001), true);
    assert.equal(tm._wakeRestarts.length, 3);

    // Health monitor starts for running quick/named tunnel and stop() clears it
    tm.phase = 'running';
    tm.mode = 'quick';
    tm._startHealthMonitor();
    assert.ok(tm.healthTimer !== null);
    await tm.stop();
    assert.equal(tm.healthTimer, null);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
