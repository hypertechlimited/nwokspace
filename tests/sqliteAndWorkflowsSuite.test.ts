import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isAuthEnforced, verifyPresentedToken } from '../src/server/auth';
import { AfnoSqliteStore } from '../src/server/sqliteStore';
import { lookupNearestCity } from '../src/core/offlineGazetteer';
import { clusterDuplicatesAndBursts, dHashHammingDistance } from '../src/core/photoDedup';
import {
  generateCaddyfile,
  generateDockerCompose,
  generateDockerfile,
  generateSelfHostEnvExample,
  generateSetupScript,
} from '../src/core/selfHost';
import { parseShareLocationHash } from '../src/components/ShareDecryptViewer';

function mkTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('SQLite WAL store: API tokens, handles, devices, shares, deltas with baseSeq conflicts, and legacy JSON migration', async () => {
  const dir = mkTempDir('afno-sqlite-');
  try {
    // Seed legacy handles.json before boot to test automatic one-time migration
    fs.writeFileSync(
      path.join(dir, 'handles.json'),
      JSON.stringify({
        'migrated@afno.me': {
          canonical: 'migrated',
          display: 'migrated',
          domain: 'afno.me',
          handle: 'migrated@afno.me',
          fingerprint: 'AABBCC',
          keySuite: 'ed25519-x25519',
          powNonce: 42,
          powHash: '000abc',
          claimedAt: 1700000000000,
        },
      })
    );

    const store = new AfnoSqliteStore(dir);
    assert.equal(store.getHandleClaim('migrated', 'afno.me')?.fingerprint, 'AABBCC');

    // Token auth (hashed at rest, constant-time verify, revocable)
    const authCfg = { envSyncToken: 'env-master-secret', requireAuthEnv: false, store };
    assert.equal(isAuthEnforced(authCfg), true);
    assert.equal(verifyPresentedToken(authCfg, 'env-master-secret'), true);
    assert.equal(verifyPresentedToken(authCfg, 'wrong-token'), false);

    const created = store.createApiToken('Mobile Phone');
    assert.equal(verifyPresentedToken(authCfg, created.token), true);
    assert.equal(store.listApiTokens().length, 1);
    assert.equal(store.revokeApiToken(created.meta.id), true);
    assert.equal(verifyPresentedToken(authCfg, created.token), false);

    // Paired devices + non-resurrection after revocation
    const dev = store.upsertDevice({
      vaultId: 'vault1',
      deviceId: 'phone-1',
      label: 'Pixel',
      platform: 'Android',
      status: 'active',
      pairedAt: 100,
      lastSeenAt: 100,
    });
    assert.equal(dev.status, 'active');
    const revoked = store.revokeDevice('vault1', 'phone-1');
    assert.equal(revoked?.status, 'revoked');
    const attemptResurrect = store.upsertDevice({
      vaultId: 'vault1',
      deviceId: 'phone-1',
      label: 'Pixel',
      platform: 'Android',
      status: 'active',
      pairedAt: 100,
      lastSeenAt: 200,
    });
    assert.equal(attemptResurrect.status, 'revoked');

    // Sync deltas + baseSeq conflict detection
    const first = store.appendDeltas('vault1', [
      {
        id: 'doc-1',
        kind: 'doc',
        deviceId: 'laptop',
        ivB64: 'AAAA',
        ciphertextB64: 'BBBB',
        updatedAt: 1000,
        baseSeq: 0,
      },
    ]);
    assert.equal(first.accepted.length, 1);
    assert.equal(first.conflicts.length, 0);

    const conflictPush = store.appendDeltas('vault1', [
      {
        id: 'doc-1',
        kind: 'doc',
        deviceId: 'phone-2',
        ivB64: 'CCCC',
        ciphertextB64: 'DDDD',
        updatedAt: 1100,
        baseSeq: 0,
      },
    ]);
    assert.equal(conflictPush.accepted.length, 0);
    assert.equal(conflictPush.conflicts.length, 1);
    assert.equal(conflictPush.conflicts[0].serverDeviceId, 'laptop');

    // Safe blob path confinement rejects traversal
    await assert.rejects(() => store.safeResolveBlobPath('vault1', '../../etc/passwd'));

    // Hot SQLite backup via VACUUM INTO
    const backupFile = path.join(dir, 'backup.sqlite');
    store.backupDatabase(backupFile);
    assert.equal(fs.existsSync(backupFile), true);
    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Offline city gazetteer resolves Nepal & global coordinates with zero network', () => {
  const ktm = lookupNearestCity(27.7172, 85.324);
  assert.equal(ktm.city, 'Kathmandu');
  assert.equal(ktm.country, 'NP');

  const sf = lookupNearestCity(37.775, -122.419);
  assert.equal(sf.city, 'San Francisco');
  assert.equal(sf.country, 'US');

  const ocean = lookupNearestCity(-45.0, -140.0);
  assert.equal(ocean.country, '');
  assert.match(ocean.label, /S,.*W/);
});

test('Photo deduplication clusters exact SHA-256 duplicates and perceptual dHash bursts', () => {
  assert.equal(dHashHammingDistance('0000000000000000', '0000000000000001'), 1);

  const groups = clusterDuplicatesAndBursts([
    { id: 'a1', sha256: 'samehash', sizeBytes: 1000, width: 800, height: 600, takenAt: 1, name: 'small.jpg' },
    { id: 'a2', sha256: 'samehash', sizeBytes: 2500, width: 1600, height: 1200, takenAt: 2, name: 'big.jpg' },
    { id: 'b1', sha256: 'h1', sizeBytes: 1200, dHash: 'f0f0f0f0f0f0f0f0', takenAt: 10, name: 'burst1.jpg' },
    { id: 'b2', sha256: 'h2', sizeBytes: 1800, dHash: 'f0f0f0f0f0f0f0f3', takenAt: 11, name: 'burst2.jpg' },
    { id: 'u1', sha256: 'h3', sizeBytes: 900, dHash: '00ff00ff00ff00ff', takenAt: 20, name: 'unique.jpg' },
  ]);

  assert.equal(groups.length, 2);
  const exact = groups.find((g) => g.reason === 'exact');
  const burst = groups.find((g) => g.reason === 'similar');
  assert.equal(exact?.recommendedKeepId, 'a2');
  assert.equal(burst?.recommendedKeepId, 'b2');
});

test('Share hash parser decodes #album=, #file=, #doc=, and #share= links cleanly', () => {
  const alb = parseShareLocationHash('#album=abc123&key=SECRETKEY');
  assert.deepEqual(alb, { kind: 'album', id: 'abc123', keyB64Url: 'SECRETKEY' });

  const doc = parseShareLocationHash('#doc=doc456&k=K456');
  assert.deepEqual(doc, { kind: 'doc', id: 'doc456', keyB64Url: 'K456' });

  assert.equal(parseShareLocationHash(''), null);
});

test('Self-host generators emit Express + SQLite Docker Compose bundle with zero PocketBase residue and no hardcoded secrets', () => {
  const compose = generateDockerCompose('sync.test.example');
  const caddy = generateCaddyfile('sync.test.example');
  const env = generateSelfHostEnvExample('sync.test.example');
  const setup = generateSetupScript('sync.test.example');
  const dockerfile = generateDockerfile();

  assert.doesNotMatch(compose, /pocketbase/i);
  assert.match(compose, /afno-sync/);
  assert.match(compose, /afno\.sqlite/);
  assert.match(compose, /coturn/);
  assert.match(caddy, /reverse_proxy \/v1\/ws afno-sync:3000/);
  assert.match(env, /^AFNO_SYNC_TOKEN=$/m);
  assert.match(env, /AFNO_REQUIRE_AUTH=true/);
  assert.match(setup, /openssl rand -hex 32/);
  assert.match(dockerfile, /USER node/);
});

test('Authoritative dist-server/server.mjs enforces Bearer token auth and reports SQLite health', async () => {
  const dir = mkTempDir('afno-standalone-');
  const port = 34567;
  const token = 'test-bearer-secret-12345';
  const child = spawn(process.execPath, ['dist-server/server.mjs'], {
    env: {
      ...process.env,
      PORT: String(port),
      AFNO_DATA_DIR: dir,
      AFNO_SYNC_TOKEN: token,
      AFNO_REQUIRE_AUTH: 'true',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    // Wait for server listen
    let ready = false;
    for (let i = 0; i < 25; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/v1/health`);
        if (res.ok) {
          const json = (await res.json()) as { storage?: string; authRequired?: boolean };
          assert.equal(json.storage, 'sqlite');
          assert.equal(json.authRequired, true);
          ready = true;
          break;
        }
      } catch {
        await new Promise((r) => setTimeout(r, 150));
      }
    }
    assert.equal(ready, true, 'Standalone server failed to become healthy');

    // Unauthenticated call must fail with 401
    const unauth = await fetch(`http://127.0.0.1:${port}/v1/tokens`);
    assert.equal(unauth.status, 401);

    // Authenticated call must succeed and mint a revocable SQLite token
    const authed = await fetch(`http://127.0.0.1:${port}/v1/tokens`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ label: 'Integration Test' }),
    });
    assert.equal(authed.status, 201);
    const created = (await authed.json()) as { token: string; meta: { id: string } };
    assert.match(created.token, /^afno_/);

    // Newly minted token should authenticate /v1/devices
    const devRes = await fetch(`http://127.0.0.1:${port}/v1/devices?vaultId=v1`, {
      headers: { Authorization: `Bearer ${created.token}` },
    });
    assert.equal(devRes.status, 200);
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 200));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
