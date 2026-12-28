/**
 * @file backupArchive.ts
 * @description Full-fidelity zero-knowledge vault backup & restore engine.
 * Captures encrypted Drive binary blobs (OPFS + IDB), Yjs CRDT update logs,
 * Sheets, Boards, Calendar events, Contacts, Mail, Comments, Share links,
 * and Activity history inside a single AES-256-GCM encrypted archive.
 */

import { decryptSnapshot, encryptSnapshot, randomB64 } from './crypto';
import { db } from './db';
import { readEncryptedBlob, writeEncryptedBlob } from './opfsStorage';
import { zeroizeBytes } from './sessionDek';
import type {
  ActivityAuditRecord,
  BoardRecord,
  CalendarEventRecord,
  ContactRecord,
  CustomDomainRecord,
  DeviceSubkey,
  DocCommentRecord,
  DocRecord,
  DriveNode,
  EncryptedBackupSnapshot,
  IdentityAliasRecord,
  InboxMessage,
  PhotoAlbumRecord,
  PhotoMetaRecord,
  ShareCapabilityRecord,
  SheetRecord,
  VaultRecord,
} from './types';
import { filterByVault, getActiveVaultId, withVaultScope } from './vaultScope';
import { deriveKeyBytesWithFallback } from './workerClient';
import { OWASP_PBKDF2_ITERATIONS } from './crypto';

export interface SerializedDocUpdate {
  docId: string;
  updateB64: string;
  createdAt: number;
}

export interface SerializedDriveBlob {
  nodeId: string;
  sha256: string;
  dataB64: string;
}

export interface FullBackupPayload {
  archiveVersion: 4;
  handle: string;
  username: string;
  domain: string;
  contacts: ContactRecord[];
  messages: InboxMessage[];
  docs: DocRecord[];
  docUpdates: SerializedDocUpdate[];
  driveNodes: DriveNode[];
  driveBlobs: SerializedDriveBlob[];
  devices: DeviceSubkey[];
  calendarEvents: CalendarEventRecord[];
  aliases: IdentityAliasRecord[];
  customDomains: CustomDomainRecord[];
  sheets: SheetRecord[];
  boards: BoardRecord[];
  comments: DocCommentRecord[];
  shareLinks: ShareCapabilityRecord[];
  activityLogs: ActivityAuditRecord[];
  photos: PhotoMetaRecord[];
  albums: PhotoAlbumRecord[];
}

export function arrayBufferToBase64(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const chunkSize = 0x8000;
  let bin = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(bytes.length, i + chunkSize));
    bin += String.fromCharCode(...slice);
  }
  return btoa(bin);
}

export function base64ToUint8Array(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const buffer = new ArrayBuffer(bin.length);
  const out = new Uint8Array(buffer);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

export interface BackupProgressInfo {
  stage: string;
  completed: number;
  total: number;
}

export async function buildFullEncryptedBackup(
  vault: VaultRecord | null,
  passphrase: string,
  onProgress?: (info: BackupProgressInfo) => void
): Promise<EncryptedBackupSnapshot> {
  const vaultId = getActiveVaultId();
  onProgress?.({ stage: 'Reading metadata stores', completed: 1, total: 5 });

  const [
    rawContacts,
    rawMessages,
    rawDocs,
    allDocUpdates,
    rawDriveNodes,
    allDevices,
    rawCalendarEvents,
    rawAliases,
    rawCustomDomains,
    rawSheets,
    rawBoards,
    rawComments,
    rawShareLinks,
    rawActivity,
    rawPhotos,
    rawAlbums,
  ] = await Promise.all([
    db.contacts.toArray(),
    db.messages.toArray(),
    db.docs.toArray(),
    db.docUpdates.toArray(),
    db.driveNodes.toArray(),
    db.devices.toArray(),
    db.calendarEvents.toArray(),
    db.aliases.toArray(),
    db.customDomains.toArray(),
    db.sheets.toArray(),
    db.boards.toArray(),
    db.docComments.toArray(),
    db.shareCapabilities.toArray(),
    db.activityLogs.toArray(),
    db.photoMeta.toArray(),
    db.photoAlbums.toArray(),
  ]);

  const contacts = filterByVault(rawContacts, vaultId);
  const messages = filterByVault(rawMessages, vaultId);
  const docs = filterByVault(rawDocs, vaultId);
  const docIdSet = new Set(docs.map((d) => d.id));
  const docUpdates: SerializedDocUpdate[] = allDocUpdates
    .filter((u) => docIdSet.has(u.docId) && u.update instanceof Uint8Array)
    .map((u) => ({
      docId: u.docId,
      updateB64: arrayBufferToBase64(u.update),
      createdAt: u.createdAt,
    }));

  const driveNodes = filterByVault(rawDriveNodes, vaultId);
  const fileNodes = driveNodes.filter((n) => n.type === 'file');

  onProgress?.({
    stage: `Packing ${fileNodes.length} encrypted Drive blobs`,
    completed: 2,
    total: 5,
  });

  const driveBlobs: SerializedDriveBlob[] = [];
  const missingBlobs: string[] = [];
  let totalBlobBytes = 0;
  for (const node of fileNodes) {
    try {
      const cipher = await readEncryptedBlob(node.id, node.storageBackend);
      if (cipher && cipher.byteLength > 0) {
        totalBlobBytes += cipher.byteLength;
        driveBlobs.push({
          nodeId: node.id,
          sha256: node.sha256,
          dataB64: arrayBufferToBase64(cipher),
        });
      } else {
        missingBlobs.push(node.id);
      }
    } catch {
      missingBlobs.push(node.id);
    }
  }
  if (missingBlobs.length > 0) {
    throw new Error(
      `Backup aborted to prevent silent data loss: ${missingBlobs.length} encrypted Drive blob(s) could not be read (${missingBlobs.slice(0, 5).join(', ')}).`
    );
  }

  const calendarEvents = filterByVault(rawCalendarEvents, vaultId);
  const aliases = filterByVault(rawAliases, vaultId);
  const customDomains = filterByVault(rawCustomDomains, vaultId);
  const sheets = filterByVault(rawSheets, vaultId);
  const boards = filterByVault(rawBoards, vaultId);
  const comments = filterByVault(rawComments, vaultId);
  const shareLinks = filterByVault(rawShareLinks, vaultId);
  const activityLogs = filterByVault(rawActivity, vaultId);
  const photos = filterByVault(rawPhotos, vaultId);
  const albums = filterByVault(rawAlbums, vaultId);

  onProgress?.({ stage: 'Deriving encryption key', completed: 3, total: 5 });

  const payload: FullBackupPayload = {
    archiveVersion: 4,
    handle: vault?.handle ?? 'local',
    username: vault?.username ?? 'local',
    domain: vault?.domain ?? 'afno.me',
    contacts,
    messages,
    docs,
    docUpdates,
    driveNodes,
    driveBlobs,
    devices: filterByVault(allDevices, vaultId),
    calendarEvents,
    aliases,
    customDomains,
    sheets,
    boards,
    comments,
    shareLinks,
    activityLogs,
    photos,
    albums,
  };

  const saltB64 = randomB64(16);
  const keyRes = await deriveKeyBytesWithFallback(
    passphrase,
    saltB64,
    'argon2id',
    OWASP_PBKDF2_ITERATIONS
  );

  onProgress?.({ stage: 'Encrypting AES-256-GCM archive', completed: 4, total: 5 });

  try {
    const snap = await encryptSnapshot(
      payload,
      passphrase,
      {
        contacts: contacts.length,
        messages: messages.length,
        docs: docs.length,
        driveNodes: driveNodes.length,
        devices: filterByVault(allDevices, vaultId).length,
        docUpdates: docUpdates.length,
        blobs: driveBlobs.length,
        blobBytes: totalBlobBytes,
        sheets: sheets.length,
        boards: boards.length,
        comments: comments.length,
        shareLinks: shareLinks.length,
        photos: photos.length,
        albums: albums.length,
      },
      { saltB64, keyBytes: keyRes.keyBytes, kdfAlgo: keyRes.algo }
    );
    onProgress?.({ stage: 'Archive ready', completed: 5, total: 5 });
    return {
      ...snap,
      app: 'Afno',
      version: 4,
    };
  } finally {
    zeroizeBytes(new Uint8Array(keyRes.keyBytes));
  }
}

export interface RestoredBackupSummary {
  contacts: number;
  messages: number;
  docs: number;
  docUpdates: number;
  driveNodes: number;
  blobs: number;
  calendarEvents: number;
  sheets: number;
  boards: number;
  comments: number;
  shareLinks: number;
  photos: number;
  albums: number;
}

export async function decryptBackupArchive(
  snapshot: EncryptedBackupSnapshot,
  passphrase: string
): Promise<Partial<FullBackupPayload>> {
  const keyRes = await deriveKeyBytesWithFallback(
    passphrase,
    snapshot.saltB64,
    snapshot.kdfAlgo ?? 'pbkdf2',
    snapshot.iterations || OWASP_PBKDF2_ITERATIONS
  );
  try {
    return await decryptSnapshot<Partial<FullBackupPayload>>(
      snapshot,
      passphrase,
      keyRes.keyBytes
    );
  } finally {
    zeroizeBytes(new Uint8Array(keyRes.keyBytes));
  }
}

export async function restoreFullBackupPayload(
  decrypted: Partial<FullBackupPayload>
): Promise<RestoredBackupSummary> {
  const vaultId = getActiveVaultId();

  // Preflight and restore OPFS / IDB Drive blobs first; fail closed on any missing/corrupt blob
  const blobsToRestore = decrypted.driveBlobs ?? [];
  const preparedBlobs: Array<{ nodeId: string; bytes: Uint8Array }> = [];
  for (const blob of blobsToRestore) {
    if (!blob.nodeId || !blob.dataB64) {
      throw new Error('Restore aborted: archive contains a malformed Drive blob entry.');
    }
    preparedBlobs.push({
      nodeId: blob.nodeId,
      bytes: base64ToUint8Array(blob.dataB64),
    });
  }

  let restoredBlobs = 0;
  const failedBlobIds: string[] = [];
  const restoredBackendByNode = new Map<string, 'opfs' | 'idb'>();
  for (const item of preparedBlobs) {
    try {
      const ab = item.bytes.buffer.slice(
        item.bytes.byteOffset,
        item.bytes.byteOffset + item.bytes.byteLength
      ) as ArrayBuffer;
      const backend = await writeEncryptedBlob(item.nodeId, ab);
      restoredBackendByNode.set(item.nodeId, backend);
      restoredBlobs += 1;
    } catch {
      failedBlobIds.push(item.nodeId);
    }
  }
  if (failedBlobIds.length > 0) {
    throw new Error(
      `Restore aborted before committing metadata: failed to restore ${failedBlobIds.length} encrypted blob(s) (${failedBlobIds.slice(0, 5).join(', ')}).`
    );
  }

  await db.transaction(
    'rw',
    [
      db.contacts,
      db.messages,
      db.docs,
      db.docUpdates,
      db.driveNodes,
      db.devices,
      db.calendarEvents,
      db.aliases,
      db.customDomains,
      db.sheets,
      db.boards,
      db.docComments,
      db.shareCapabilities,
      db.activityLogs,
      db.photoMeta,
      db.photoAlbums,
    ],
    async () => {
      if (decrypted.contacts?.length) {
        await db.contacts.bulkPut(decrypted.contacts.map((x) => withVaultScope(x, vaultId)));
      }
      if (decrypted.messages?.length) {
        await db.messages.bulkPut(decrypted.messages.map((x) => withVaultScope(x, vaultId)));
      }
      if (decrypted.docs?.length) {
        await db.docs.bulkPut(decrypted.docs.map((x) => withVaultScope(x, vaultId)));
      }
      if (decrypted.docUpdates?.length) {
        const docIdsToRefresh = new Set(decrypted.docUpdates.map((u) => u.docId));
        for (const docId of docIdsToRefresh) {
          await db.docUpdates.where('docId').equals(docId).delete();
        }
        await db.docUpdates.bulkAdd(
          decrypted.docUpdates.map((u) => ({
            docId: u.docId,
            update: base64ToUint8Array(u.updateB64),
            createdAt: u.createdAt || Date.now(),
          }))
        );
      }
      if (decrypted.driveNodes?.length) {
        await db.driveNodes.bulkPut(
          decrypted.driveNodes.map((n) => {
            const backend = restoredBackendByNode.get(n.id) ?? n.storageBackend;
            return withVaultScope({ ...n, storageBackend: backend }, vaultId);
          })
        );
      }
      if (decrypted.devices?.length) {
        await db.devices.bulkPut(decrypted.devices.map((x) => withVaultScope(x, vaultId)));
      }
      if (decrypted.calendarEvents?.length) {
        await db.calendarEvents.bulkPut(
          decrypted.calendarEvents.map((x) => withVaultScope(x, vaultId))
        );
      }
      if (decrypted.aliases?.length) {
        await db.aliases.bulkPut(decrypted.aliases.map((x) => withVaultScope(x, vaultId)));
      }
      if (decrypted.customDomains?.length) {
        await db.customDomains.bulkPut(
          decrypted.customDomains.map((x) => withVaultScope(x, vaultId))
        );
      }
      if (decrypted.sheets?.length) {
        await db.sheets.bulkPut(decrypted.sheets.map((x) => withVaultScope(x, vaultId)));
      }
      if (decrypted.boards?.length) {
        await db.boards.bulkPut(decrypted.boards.map((x) => withVaultScope(x, vaultId)));
      }
      if (decrypted.comments?.length) {
        await db.docComments.bulkPut(decrypted.comments.map((x) => withVaultScope(x, vaultId)));
      }
      if (decrypted.shareLinks?.length) {
        await db.shareCapabilities.bulkPut(
          decrypted.shareLinks.map((x) => withVaultScope(x, vaultId))
        );
      }
      if (decrypted.activityLogs?.length) {
        await db.activityLogs.bulkPut(
          decrypted.activityLogs.map((x) => withVaultScope(x, vaultId))
        );
      }
      if (decrypted.photos?.length) {
        await db.photoMeta.bulkPut(decrypted.photos.map((x) => withVaultScope(x, vaultId)));
      }
      if (decrypted.albums?.length) {
        await db.photoAlbums.bulkPut(decrypted.albums.map((x) => withVaultScope(x, vaultId)));
      }
    }
  );

  return {
    contacts: decrypted.contacts?.length ?? 0,
    messages: decrypted.messages?.length ?? 0,
    docs: decrypted.docs?.length ?? 0,
    docUpdates: decrypted.docUpdates?.length ?? 0,
    driveNodes: decrypted.driveNodes?.length ?? 0,
    blobs: restoredBlobs,
    calendarEvents: decrypted.calendarEvents?.length ?? 0,
    sheets: decrypted.sheets?.length ?? 0,
    boards: decrypted.boards?.length ?? 0,
    comments: decrypted.comments?.length ?? 0,
    shareLinks: decrypted.shareLinks?.length ?? 0,
    photos: decrypted.photos?.length ?? 0,
    albums: decrypted.albums?.length ?? 0,
  };
}
