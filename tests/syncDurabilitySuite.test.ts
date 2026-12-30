import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  principalCanAccessVault,
  resolvePresentedPrincipal,
} from '../src/server/auth';
import { AfnoSqliteStore } from '../src/server/sqliteStore';

function mkTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('sync deltas: duplicate IDs and out-of-order timestamps preserve monotonic latestSeq', () => {
  const dir = mkTempDir('afno-sync-order-');
  const store = new AfnoSqliteStore(dir);
  try {
    const iv = crypto.randomBytes(12).toString('base64');
    const ct1 = Buffer.from('payload-v1').toString('base64');
    const ct2 = Buffer.from('payload-v2').toString('base64');

    const first = store.appendDeltas('vault-1', [
      { id: 'doc-1', kind: 'doc', deviceId: 'dev-a', ivB64: iv, ciphertextB64: ct1, updatedAt: 2000 },
    ]);
    assert.equal(first.accepted.length, 1);
    assert.equal(first.conflicts.length, 0);
    const seq1 = first.latestSeq;
    assert.ok(seq1 >= 1);

    // Older timestamp / duplicate id without stale baseSeq still keeps latestSeq monotonic
    const second = store.appendDeltas('vault-1', [
      { id: 'doc-1', kind: 'doc', deviceId: 'dev-b', ivB64: iv, ciphertextB64: ct2, updatedAt: 1000 },
    ]);
    assert.ok(second.latestSeq >= seq1);

    const fetched = store.getDeltasSince('vault-1', 0);
    assert.ok(fetched.deltas.length >= 1);
    assert.equal(fetched.latestSeq, second.latestSeq);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sync deltas: stale baseSeq emits conflict record without silently dropping server delta', () => {
  const dir = mkTempDir('afno-sync-conflict-');
  const store = new AfnoSqliteStore(dir);
  try {
    const iv = crypto.randomBytes(12).toString('base64');
    const ctA = Buffer.from('device-a-edit').toString('base64');
    const ctB = Buffer.from('device-b-stale-edit').toString('base64');

    const resA = store.appendDeltas('vault-conflict', [
      { id: 'note-42', kind: 'doc', deviceId: 'dev-a', ivB64: iv, ciphertextB64: ctA, updatedAt: 5000 },
    ]);
    assert.equal(resA.accepted.length, 1);
    assert.equal(resA.conflicts.length, 0);

    // Device B edits the same entity based on seq 0 (stale)
    const resB = store.appendDeltas('vault-conflict', [
      {
        id: 'note-42',
        kind: 'doc',
        deviceId: 'dev-b',
        ivB64: iv,
        ciphertextB64: ctB,
        updatedAt: 5001,
        baseSeq: 0,
      },
    ]);
    assert.equal(resB.conflicts.length, 1);
    assert.equal(resB.conflicts[0].id, 'note-42');
    assert.equal(resB.conflicts[0].serverDeviceId, 'dev-a');
    assert.equal(resB.conflicts[0].serverDelta.ciphertextB64, ctA);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cross-vault isolation and revocation/expiry enforce strict token boundaries', () => {
  const dir = mkTempDir('afno-sync-isolation-');
  const store = new AfnoSqliteStore(dir);
  try {
    const authCfg = { envSyncToken: 'env-admin-secret', requireAuthEnv: true, store };

    const alpha = store.createApiToken('Alpha Sync', 'sync', {
      vaultIds: ['vault-alpha'],
      deviceId: 'dev-alpha',
    });
    const principal = resolvePresentedPrincipal(authCfg, alpha.token);
    assert.ok(principal);
    assert.equal(principalCanAccessVault(principal, 'vault-alpha'), true);
    assert.equal(principalCanAccessVault(principal, 'vault-beta'), false);

    // Revoke and assert principal resolution fails closed
    store.revokeApiToken(alpha.meta.id);
    assert.equal(resolvePresentedPrincipal(authCfg, alpha.token), null);

    // Expired token fails closed immediately
    const expired = store.createApiToken('Expired Sync', 'sync', {
      vaultIds: ['vault-alpha'],
      expiresAt: Date.now() - 5000,
    });
    assert.equal(resolvePresentedPrincipal(authCfg, expired.token), null);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('WAL durability: encrypted blob and delta persist across close/reopen and delete is idempotent', async () => {
  const dir = mkTempDir('afno-wal-restart-');
  const dataB64 = Buffer.from('durable-encrypted-blob-bytes').toString('base64');
  const sha256 = crypto.createHash('sha256').update(Buffer.from(dataB64, 'base64')).digest('hex');

  let store = new AfnoSqliteStore(dir);
  await store.writeEncryptedBlob('vault-wal', 'blob-1', dataB64, sha256);
  store.appendDeltas('vault-wal', [
    {
      id: 'delta-wal-1',
      kind: 'doc',
      deviceId: 'dev-wal',
      ivB64: crypto.randomBytes(12).toString('base64'),
      ciphertextB64: Buffer.from('wal-ciphertext').toString('base64'),
      updatedAt: Date.now(),
    },
  ]);
  store.close();

  // Reopen from disk to confirm WAL persistence
  store = new AfnoSqliteStore(dir);
  try {
    const rawBlob = await store.readEncryptedBlob('vault-wal', 'blob-1');
    assert.ok(rawBlob);
    assert.equal(JSON.parse(rawBlob).dataB64, dataB64);

    const deltas = store.getDeltasSince('vault-wal', 0);
    assert.equal(deltas.deltas.some((d) => d.id === 'delta-wal-1'), true);

    // Deleting the same blob twice must be idempotent
    await store.deleteEncryptedBlob('vault-wal', 'blob-1');
    await store.deleteEncryptedBlob('vault-wal', 'blob-1');
    assert.equal(await store.readEncryptedBlob('vault-wal', 'blob-1'), null);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
