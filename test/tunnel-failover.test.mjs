import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { TunnelManager } from '../server/network-tunnel.mjs';

test('TunnelManager: provider candidate ordering deprioritizes Cloudflare during 429 cooldown and supports custom/explicit providers', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tun-test-'));
  try {
    const tm = new TunnelManager({ stateDir: dir });

    // Default auto order starts with cloudflare -> localhost.run -> pinggy
    assert.deepEqual(tm._buildCandidateProviders({ mode: 'quick', provider: 'auto' }), [
      'cloudflare',
      'localhost.run',
      'pinggy',
    ]);

    // When Cloudflare hits 429 cooldown, localhost.run & pinggy move ahead immediately
    tm.cfRateLimitedUntil = Date.now() + 60_000;
    assert.deepEqual(tm._buildCandidateProviders({ mode: 'quick', provider: 'auto' }), [
      'localhost.run',
      'pinggy',
      'cloudflare',
    ]);

    // Explicit provider selection only uses requested provider
    assert.deepEqual(tm._buildCandidateProviders({ mode: 'quick', provider: 'localhost.run' }), [
      'localhost.run',
    ]);

    // Custom URL mode validates and persists cleanly
    const snap = await tm.start({ mode: 'custom', publicUrl: 'https://remote.example.com/' });
    assert.equal(snap.phase, 'running');
    assert.equal(snap.provider, 'custom');
    assert.equal(snap.publicUrl, 'https://remote.example.com');

    await tm.stop({ clearSaved: true });
    assert.equal(tm.snapshot().phase, 'stopped');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
