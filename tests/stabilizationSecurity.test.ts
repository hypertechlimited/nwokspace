import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  assertSafeStartupAuth,
  principalCanAccessVault,
  principalHasScope,
  resolvePresentedPrincipal,
} from '../src/server/auth';
import { createCoordinatedBackup, verifyAndStageRestore } from '../src/server/backupUtils';
import { buildHealthPayload } from '../src/server/contract';
import { AfnoSqliteStore } from '../src/server/sqliteStore';
import { sanitizeHtml } from '../src/core/htmlSanitizer';

function mkTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('fail-closed startup auth rejects production without auth and non-loopback local-only mode', () => {
  const dir = mkTempDir('afno-auth-start-');
  const store = new AfnoSqliteStore(dir);
  try {
    assert.throws(
      () =>
        assertSafeStartupAuth(
          { envSyncToken: '', requireAuthEnv: false, store, localOnly: false },
          { nodeEnv: 'production', host: '0.0.0.0' }
        ),
      /Refusing to start in production/i
    );

    assert.throws(
      () =>
        assertSafeStartupAuth(
          { envSyncToken: '', requireAuthEnv: false, store, localOnly: true },
          { nodeEnv: 'production', host: '0.0.0.0' }
        ),
      /loopback HOST/i
    );

    assert.doesNotThrow(() =>
      assertSafeStartupAuth(
        { envSyncToken: '', requireAuthEnv: false, store, localOnly: true },
        { nodeEnv: 'production', host: '127.0.0.1' }
      )
    );

    assert.doesNotThrow(() =>
      assertSafeStartupAuth(
        { envSyncToken: 'strong-secret-token', requireAuthEnv: true, store, localOnly: false },
        { nodeEnv: 'production', host: '0.0.0.0' }
      )
    );
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('principal authorization enforces scopes, vault binding, revocation, and expiry', () => {
  const dir = mkTempDir('afno-authz-');
  const store = new AfnoSqliteStore(dir);
  try {
    const authCfg = { envSyncToken: 'master-admin-token', requireAuthEnv: true, store };

    const admin = resolvePresentedPrincipal(authCfg, 'master-admin-token');
    assert.ok(admin);
    assert.equal(principalHasScope(admin, 'admin'), true);
    assert.equal(principalHasScope(admin, 'mcp'), true);
    assert.equal(principalCanAccessVault(admin, 'any-vault'), true);

    const scoped = store.createApiToken('Vault A Device', 'sync', {
      vaultIds: ['vault-a'],
      deviceId: 'dev-1',
    });
    const scopedPrincipal = resolvePresentedPrincipal(authCfg, scoped.token);
    assert.ok(scopedPrincipal);
    assert.equal(principalCanAccessVault(scopedPrincipal, 'vault-a'), true);
    assert.equal(principalCanAccessVault(scopedPrincipal, 'vault-b'), false);
    assert.equal(principalHasScope(scopedPrincipal, 'sync'), true);
    assert.equal(principalHasScope(scopedPrincipal, 'admin'), false);
    assert.equal(principalHasScope(scopedPrincipal, 'mcp'), false);
    assert.equal(scopedPrincipal.deviceId, 'dev-1');

    const expired = store.createApiToken('Expired Token', 'sync', {
      expiresAt: Date.now() - 1000,
    });
    assert.equal(resolvePresentedPrincipal(authCfg, expired.token), null);

    store.revokeApiToken(scoped.meta.id);
    assert.equal(resolvePresentedPrincipal(authCfg, scoped.token), null);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('versioned migrations and auditable legacy migration refuse to mark partial errors complete', () => {
  const dir = mkTempDir('afno-migrate-');
  let store: AfnoSqliteStore | undefined;
  try {
    fs.writeFileSync(path.join(dir, 'handles.json'), '{broken-json');
    store = new AfnoSqliteStore(dir);
    assert.ok(store.schemaVersion >= 4);
    assert.equal(store.legacyMigrationReport.completed, false);
    assert.equal(store.legacyMigrationReport.errors.length, 1);

    const flag = store.db
      .prepare('SELECT value FROM schema_flags WHERE flag = ?')
      .get('legacy_json_migrated');
    assert.equal(flag, undefined);
  } finally {
    store?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('coordinated SQLite + blob backup verifies integrity and detects tampering/orphans', async () => {
  const dir = mkTempDir('afno-recovery-');
  const backupDir = path.join(dir, 'gen-1');
  const restoreDir = path.join(dir, 'restored');
  const dataDir = path.join(dir, 'data');
  const store = new AfnoSqliteStore(dataDir);
  try {
    await store.writeEncryptedBlob('vault-1', 'blob-1', Buffer.from('cipher-payload').toString('base64'), 'abc123');
    const recOk = await store.reconcileBlobs();
    assert.equal(recOk.ok, true);

    const backup = await createCoordinatedBackup(store, backupDir);
    assert.equal(backup.manifest.blobCount, 1);
    assert.equal(fs.existsSync(backup.manifestPath), true);

    const verified = await verifyAndStageRestore(backupDir, restoreDir);
    assert.equal(verified.ok, true);
    assert.equal(verified.integrityCheck, 'ok');
    assert.equal(verified.blobCountVerified, 1);
    assert.equal(fs.existsSync(path.join(restoreDir, 'blobs', 'vault-1', 'blob-1.json')), true);

    // Tamper backed-up blob file and ensure restore verifier fails closed
    const backedUpBlob = path.join(backupDir, 'blobs', 'vault-1', 'blob-1.json');
    fs.writeFileSync(backedUpBlob, '{"tampered":true}', 'utf8');
    const tampered = await verifyAndStageRestore(backupDir);
    assert.equal(tampered.ok, false);
    assert.equal(tampered.mismatchedBlobs.length, 1);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('operational health payload omits unproven zeroKnowledge assertion', () => {
  const payload = buildHealthPayload({
    authRequired: true,
    authMode: 'token',
    synchronousMode: 'FULL',
    schemaVersion: 4,
  }) as Record<string, unknown>;
  assert.equal(payload.zeroKnowledge, undefined);
  assert.equal(payload.storage, 'sqlite');
  assert.equal(payload.synchronousMode, 'FULL');
  assert.equal(payload.authRequired, true);
  assert.ok(payload.retentionLimits);
});

test('authoritative server bundle fails closed when started in production without auth', async () => {
  const dir = mkTempDir('afno-sh-failclosed-');
  try {
    const exitCode = await new Promise<number | null>((resolve) => {
      const child = spawn(process.execPath, ['dist-server/server.mjs'], {
        env: {
          ...process.env,
          NODE_ENV: 'production',
          PORT: '34599',
          AFNO_DATA_DIR: dir,
          AFNO_SYNC_TOKEN: '',
          AFNO_REQUIRE_AUTH: 'false',
          AFNO_LOCAL_ONLY: 'false',
        },
        stdio: 'ignore',
      });
      child.on('exit', (code) => resolve(code));
      setTimeout(() => {
        child.kill('SIGKILL');
        resolve(null);
      }, 4000).unref();
    });
    assert.notEqual(exitCode, 0);
    assert.notEqual(exitCode, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('HTML sanitizer rejects adversarial SVG, MathML, srcdoc, style, and javascript URI payloads', () => {
  const samples = [
    '<svg onload="alert(1)"><script>alert(1)</script></svg>',
    '<math><mtext><img src=x onerror=alert(1)></mtext></math>',
    '<iframe srcdoc="<script>alert(1)</script>"></iframe>',
    '<a href="javascript:alert(1)">click</a>',
    '<div style="background:url(javascript:alert(1))" onclick="alert(1)">safe</div>',
    '<base href="https://evil.example/">',
  ];
  for (const s of samples) {
    const clean = sanitizeHtml(s);
    // In Node (no DOMParser), all angle brackets are HTML-escaped so no active tags/attrs can exist
    assert.doesNotMatch(clean, /<script|<iframe|<svg|<math|<base|<img/i);
    if (clean.includes('<')) {
      assert.doesNotMatch(clean, /\s(?:onerror|onload|onclick|srcdoc)\s*=|href\s*=\s*["']?javascript:/i);
    } else {
      assert.equal(clean.includes('>'), false);
    }
  }
});
