import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PairingStore, sha256Hex } from '../server/pairing-store.mjs';
import { encodeQrMatrix, renderQrSvg } from '../server/qr-svg.mjs';

test('QR encoder produces valid matrix & crisp SVG across short and long tunnel URLs', () => {
  const shortMatrix = encodeQrMatrix('http://198.51.100.10:6879/pair?id=abc');
  assert.equal(shortMatrix.size, shortMatrix.version * 4 + 17);
  assert.equal(shortMatrix.modules[0][0], 1);
  assert.equal(shortMatrix.modules[0][6], 1);
  assert.equal(shortMatrix.modules[6][0], 1);

  const longUrl = 'https://agy-remote-gateway-demo.example.com/pair?session=0123456789abcdef0123456789abcdef';
  const svg = renderQrSvg(longUrl);
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(svg, /<path d="M/);
});

test('PairingStore: offer lifecycle, repeatable scan window, refresh invalidation, SHA-256 storage & rate limit', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-pair-test-'));
  let fakeNow = 1_700_000_000_000;
  try {
    const store = new PairingStore({ stateDir: tmpDir, now: () => fakeNow });

    const offer1 = store.issueOffer({ ttlMs: 120_000 });
    assert.equal(offer1.pin.length, 6);
    assert.ok(offer1.token.length >= 24);

    // Same token can be accepted twice within window (camera preview -> system browser)
    const devA = store.acceptToken(offer1.token, {
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Version/18.0 Mobile Safari/604.1',
      ip: '198.51.100.25',
    });
    const devB = store.claimPin(offer1.pin, {
      userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9 Build/AP3A) Chrome/131.0 Mobile Safari/537.36',
      ip: '198.51.100.26',
    });
    assert.equal(devA.ok, true);
    assert.equal(devB.ok, true);
    assert.match(devA.displayName, /iPhone/);
    assert.match(devB.displayName, /Android/);

    // Verify raw deviceToken is NEVER persisted on disk (only SHA-256 hash)
    const rawDisk = fs.readFileSync(path.join(tmpDir, 'devices.json'), 'utf8');
    assert.ok(!rawDisk.includes(devA.deviceToken), 'raw deviceToken must never touch disk');
    assert.ok(rawDisk.includes(sha256Hex(devA.deviceToken)), 'SHA-256 hash must be stored');

    // Refreshing offer immediately invalidates previous token/PIN
    const offer2 = store.issueOffer({ ttlMs: 60_000 });
    assert.equal(store.acceptToken(offer1.token).ok, false);

    // Brute-force 6-digit PIN rate limiter triggers after 8 failures from same IP
    for (let i = 0; i < 8; i++) {
      const bad = store.claimPin('999999', { ip: '203.0.113.99' });
      if (offer2.pin !== '999999') assert.equal(bad.code, 'invalid_or_expired_pin');
    }
    const blocked = store.claimPin(offer2.pin, { ip: '203.0.113.99' });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'rate_limited');

    // Different IP is unaffected
    assert.equal(store.claimPin(offer2.pin, { ip: '203.0.113.50' }).ok, true);

    // Expiry invalidates offer
    fakeNow += 61_000;
    assert.equal(store.getActiveOffer(), null);
    assert.equal(store.acceptToken(offer2.token).ok, false);

    // Revoke single device & stopAll
    assert.ok(store.authenticateToken(devA.deviceToken));
    store.revokeDevice(devA.deviceId);
    assert.equal(store.authenticateToken(devA.deviceToken), null);
    assert.ok(store.authenticateToken(devB.deviceToken));

    store.stopAll();
    assert.equal(store.authenticateToken(devB.deviceToken), null);
    assert.equal(store.listDevicesSnapshot().length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PairingStore: visibility allowlist & readonly policy enforcement', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-pol-test-'));
  try {
    const store = new PairingStore({ stateDir: tmpDir });
    assert.equal(store.canWrite(), true);
    assert.equal(store.isConversationVisible({ id: 'c1', projectId: 'p1' }), true);

    store.updatePolicy({
      accessMode: 'readonly',
      visibilityMode: 'allowlist',
      allowedProjects: ['proj-allowed'],
      allowedConversations: ['conv-special'],
    });

    assert.equal(store.canWrite(), false);
    assert.equal(store.isConversationVisible({ id: 'c1', projectId: 'proj-other' }), false);
    assert.equal(store.isConversationVisible({ id: 'c2', projectId: 'proj-allowed' }), true);
    assert.equal(store.isConversationVisible({ id: 'conv-special', projectId: 'proj-other' }), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
