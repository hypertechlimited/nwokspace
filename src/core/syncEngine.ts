/**
 * @file syncEngine.ts
 * @description Multi-device encrypted delta synchronization + Drive blob replication.
 *
 * Security invariants:
 * - Never derives encryption keys from public vault fingerprints.
 * - Requires the in-memory unlocked AES-256-GCM session DEK (CryptoKey) or an
 *   explicit 256-bit secret key buffer (>= 32 bytes). Fails closed if unavailable.
 * - Binds Additional Authenticated Data (AAD) to entity kind and ID (`afno-sync-v2|<kind>|<id>`).
 * - Validates decrypted record shape and rejects prototype-pollution keys before DB writes.
 */

import { recordActivity } from './activityLog';
import { arrayBufferToBase64, base64ToUint8Array } from './backupArchive';
import {
  fetchEncryptedBlob,
  pullEncryptedDeltas,
  pushEncryptedDeltas,
  uploadEncryptedBlob,
  type RemoteEncryptedDelta,
} from './byoServer';
import { b64ToBytes, bytesToB64 } from './crypto';
import { db } from './db';
import { readEncryptedBlob, writeEncryptedBlob } from './opfsStorage';
import { getSessionDek } from './sessionDek';
import type {
  BoardRecord,
  ByoServerConfig,
  CalendarEventRecord,
  ContactRecord,
  DocRecord,
  DriveNode,
  SheetRecord,
  VaultRecord,
} from './types';
import { belongsToVault, filterByVault, getActiveVaultId, withVaultScope } from './vaultScope';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export type DeltaEntityKind = 'doc' | 'sheet' | 'board' | 'calendar' | 'contact' | 'driveNode';
export type SyncSecretKey = CryptoKey | Uint8Array;

interface PlainDeltaEnvelope {
  kind: DeltaEntityKind;
  record: unknown;
}

function isSafeRecordObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) return false;
  }
  return true;
}

async function resolveSyncCryptoKey(secretKey: SyncSecretKey): Promise<CryptoKey> {
  if (secretKey instanceof Uint8Array) {
    if (secretKey.byteLength < 32) {
      throw new Error('Sync encryption key must contain at least 256 bits (32 bytes) of secret entropy.');
    }
    const raw = new Uint8Array(new ArrayBuffer(32));
    raw.set(secretKey.subarray(0, 32));
    return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM', length: 256 }, false, [
      'encrypt',
      'decrypt',
    ]);
  }
  if (secretKey && secretKey.type === 'secret' && secretKey.algorithm.name === 'AES-GCM') {
    return secretKey;
  }
  throw new Error('Unlock your vault to obtain the secret AES-256-GCM session key before syncing.');
}

export async function encryptSyncRecord(
  secretKey: SyncSecretKey,
  id: string,
  kind: DeltaEntityKind,
  record: unknown,
  deviceId: string,
  updatedAt: number
): Promise<RemoteEncryptedDelta> {
  const key = await resolveSyncCryptoKey(secretKey);
  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
  const aad = encoder.encode(`afno-sync-v2|${kind}|${id}`);
  const plain = encoder.encode(JSON.stringify({ kind, record }));
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, plain);
  return {
    id,
    kind,
    deviceId,
    ivB64: bytesToB64(iv),
    ciphertextB64: bytesToB64(cipher),
    updatedAt,
  };
}

export async function decryptSyncRecord(
  secretKey: SyncSecretKey,
  delta: RemoteEncryptedDelta
): Promise<PlainDeltaEnvelope> {
  const key = await resolveSyncCryptoKey(secretKey);
  const aad = encoder.encode(`afno-sync-v2|${delta.kind}|${delta.id}`);
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: b64ToBytes(delta.ivB64), additionalData: aad },
    key,
    b64ToBytes(delta.ciphertextB64)
  );
  const parsed = JSON.parse(decoder.decode(plain)) as unknown;
  if (!isSafeRecordObject(parsed) || parsed.kind !== delta.kind || !isSafeRecordObject(parsed.record)) {
    throw new Error('Decrypted sync delta failed schema validation.');
  }
  return { kind: parsed.kind as DeltaEntityKind, record: parsed.record };
}

export interface SyncRunSummary {
  pushedDeltas: number;
  pulledDeltas: number;
  blobsUploaded: number;
  blobsDownloaded: number;
  latestSeq: number;
}

export async function runEncryptedWorkspaceSync(
  config: ByoServerConfig,
  vault: VaultRecord,
  deviceLabel = 'primary-browser'
): Promise<SyncRunSummary> {
  const sessionDek = getSessionDek();
  if (!sessionDek) {
    throw new Error('Vault session key is locked. Lock and unlock with your PIN/passkey to run encrypted delta sync.');
  }

  const vaultId = getActiveVaultId();
  const sinceSeq = config.lastDeltaSeq ?? 0;

  const [docs, sheets, boards, events, contacts, driveNodes] = await Promise.all([
    db.docs.toArray().then((r) => filterByVault(r, vaultId)),
    db.sheets.toArray().then((r) => filterByVault(r, vaultId)),
    db.boards.toArray().then((r) => filterByVault(r, vaultId)),
    db.calendarEvents.toArray().then((r) => filterByVault(r, vaultId)),
    db.contacts.toArray().then((r) => filterByVault(r, vaultId)),
    db.driveNodes.toArray().then((r) => filterByVault(r, vaultId)),
  ]);

  const lastPushAt = config.lastBackupSyncAt ?? 0;
  const outbound: RemoteEncryptedDelta[] = [];

  for (const d of docs) {
    if (d.updatedAt > lastPushAt) {
      outbound.push(await encryptSyncRecord(sessionDek, d.id, 'doc', d, deviceLabel, d.updatedAt));
    }
  }
  for (const s of sheets) {
    if (s.updatedAt > lastPushAt) {
      outbound.push(await encryptSyncRecord(sessionDek, s.id, 'sheet', s, deviceLabel, s.updatedAt));
    }
  }
  for (const b of boards) {
    if (b.updatedAt > lastPushAt) {
      outbound.push(await encryptSyncRecord(sessionDek, b.id, 'board', b, deviceLabel, b.updatedAt));
    }
  }
  for (const ev of events) {
    if (ev.updatedAt > lastPushAt) {
      outbound.push(
        await encryptSyncRecord(sessionDek, ev.id, 'calendar', ev, deviceLabel, ev.updatedAt)
      );
    }
  }
  for (const c of contacts) {
    if (c.addedAt > lastPushAt) {
      outbound.push(await encryptSyncRecord(sessionDek, c.id, 'contact', c, deviceLabel, c.addedAt));
    }
  }
  for (const n of driveNodes) {
    if (n.updatedAt > lastPushAt) {
      outbound.push(
        await encryptSyncRecord(sessionDek, n.id, 'driveNode', n, deviceLabel, n.updatedAt)
      );
    }
  }

  const pushWithBase = outbound.map((d) => ({ ...d, baseSeq: sinceSeq }));
  let pushedDeltas = 0;
  if (pushWithBase.length > 0) {
    const pushRes = await pushEncryptedDeltas(config, vault.fingerprint, pushWithBase);
    pushedDeltas = pushRes.acceptedCount;
    if (pushRes.conflicts && pushRes.conflicts.length > 0) {
      const { syncCoordinator } = await import('./syncCoordinator');
      await syncCoordinator.enqueueRemoteConflicts(pushRes.conflicts, async (kind, id) => {
        if (kind === 'doc') return (await db.docs.get(id)) as unknown as Record<string, unknown> | undefined;
        if (kind === 'sheet') return (await db.sheets.get(id)) as unknown as Record<string, unknown> | undefined;
        if (kind === 'board') return (await db.boards.get(id)) as unknown as Record<string, unknown> | undefined;
        if (kind === 'calendar') return (await db.calendarEvents.get(id)) as unknown as Record<string, unknown> | undefined;
        if (kind === 'contact') return (await db.contacts.get(id)) as unknown as Record<string, unknown> | undefined;
        if (kind === 'driveNode') return (await db.driveNodes.get(id)) as unknown as Record<string, unknown> | undefined;
        return undefined;
      });
    }
  }

  let blobsUploaded = 0;
  for (const node of driveNodes) {
    if (node.type === 'file' && node.updatedAt > lastPushAt) {
      const cipher = await readEncryptedBlob(node.id, node.storageBackend);
      if (cipher && cipher.byteLength > 0) {
        await uploadEncryptedBlob(
          config,
          vault.fingerprint,
          node.id,
          arrayBufferToBase64(cipher),
          node.sha256
        );
        blobsUploaded += 1;
      }
    }
  }

  const pulled = await pullEncryptedDeltas(config, vault.fingerprint, sinceSeq);
  let pulledDeltas = 0;
  let blobsDownloaded = 0;

  for (const delta of pulled.deltas) {
    if (delta.deviceId === deviceLabel) continue;
    try {
      const decoded = await decryptSyncRecord(sessionDek, delta);
      const rec = decoded.record as Record<string, unknown>;
      if (typeof rec.id !== 'string' || rec.id !== delta.id) continue;

      if (decoded.kind === 'doc') {
        const inc = decoded.record as DocRecord;
        if (typeof inc.updatedAt !== 'number' || !Number.isFinite(inc.updatedAt)) continue;
        const cur = await db.docs.get(inc.id);
        if (!cur || (belongsToVault(cur, vaultId) && inc.updatedAt > cur.updatedAt)) {
          await db.docs.put(withVaultScope(inc, vaultId));
          pulledDeltas += 1;
        }
      } else if (decoded.kind === 'sheet') {
        const inc = decoded.record as SheetRecord;
        if (typeof inc.updatedAt !== 'number' || !Number.isFinite(inc.updatedAt)) continue;
        const cur = await db.sheets.get(inc.id);
        if (!cur || (belongsToVault(cur, vaultId) && inc.updatedAt > cur.updatedAt)) {
          await db.sheets.put(withVaultScope(inc, vaultId));
          pulledDeltas += 1;
        }
      } else if (decoded.kind === 'board') {
        const inc = decoded.record as BoardRecord;
        if (typeof inc.updatedAt !== 'number' || !Number.isFinite(inc.updatedAt)) continue;
        const cur = await db.boards.get(inc.id);
        if (!cur || (belongsToVault(cur, vaultId) && inc.updatedAt > cur.updatedAt)) {
          await db.boards.put(withVaultScope(inc, vaultId));
          pulledDeltas += 1;
        }
      } else if (decoded.kind === 'calendar') {
        const inc = decoded.record as CalendarEventRecord;
        if (typeof inc.updatedAt !== 'number' || !Number.isFinite(inc.updatedAt)) continue;
        const cur = await db.calendarEvents.get(inc.id);
        if (!cur || (belongsToVault(cur, vaultId) && inc.updatedAt > cur.updatedAt)) {
          await db.calendarEvents.put(withVaultScope(inc, vaultId));
          pulledDeltas += 1;
        }
      } else if (decoded.kind === 'contact') {
        const inc = decoded.record as ContactRecord;
        if (typeof inc.handle !== 'string' || !inc.handle) continue;
        const cur = await db.contacts.where('handle').equals(inc.handle).first();
        if (!cur) {
          await db.contacts.put(withVaultScope(inc, vaultId));
          pulledDeltas += 1;
        }
      } else if (decoded.kind === 'driveNode') {
        const inc = decoded.record as DriveNode;
        if (typeof inc.updatedAt !== 'number' || !Number.isFinite(inc.updatedAt)) continue;
        const cur = await db.driveNodes.get(inc.id);
        if (!cur || (belongsToVault(cur, vaultId) && inc.updatedAt > cur.updatedAt)) {
          let backend = inc.storageBackend;
          if (inc.type === 'file') {
            try {
              const remoteBlob = await fetchEncryptedBlob(config, vault.fingerprint, inc.id);
              if (remoteBlob?.dataB64) {
                backend = await writeEncryptedBlob(inc.id, base64ToUint8Array(remoteBlob.dataB64).buffer);
                blobsDownloaded += 1;
              }
            } catch {
              // Blob may be unavailable if node hasn't finished uploading
            }
          }
          await db.driveNodes.put(withVaultScope({ ...inc, storageBackend: backend }, vaultId));
          pulledDeltas += 1;
        }
      }
    } catch {
      // Skip deltas encrypted with a different session key or failing integrity checks
    }
  }

  await recordActivity({
    actorHandle: vault.handle,
    action: 'sync:run',
    targetKind: 'vault',
    targetTitle: vault.label || 'Personal Vault',
    detail: `Pushed ${pushedDeltas} deltas / ${blobsUploaded} blobs · Pulled ${pulledDeltas} deltas / ${blobsDownloaded} blobs`,
  });

  return {
    pushedDeltas,
    pulledDeltas,
    blobsUploaded,
    blobsDownloaded,
    latestSeq: Math.max(sinceSeq, pulled.latestSeq),
  };
}
