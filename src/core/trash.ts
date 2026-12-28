/**
 * @file trash.ts
 * @description 30-day recoverable soft-delete manager for nWokspace.
 * Preserves linked Yjs CRDT update logs and encrypted OPFS/IDB Drive blobs
 * while items sit in Trash, and wipes them cleanly on permanent purge or
 * automatic 30-day expiration.
 */

import { randomId } from './crypto';
import { db } from './db';
import { deletePersistedDocUpdates } from './dexieYjsPersistence';
import { deleteEncryptedBlob } from './opfsStorage';
import type {
  BoardRecord,
  ContactRecord,
  DocRecord,
  DriveNode,
  InboxMessage,
  SheetRecord,
  TrashRecord,
} from './types';
import { filterByVault, getActiveVaultId, withVaultScope } from './vaultScope';

export const TRASH_RETENTION_DAYS = 30;
export const TRASH_RETENTION_MS = TRASH_RETENTION_DAYS * 24 * 60 * 60 * 1000;

export function daysRemainingInTrash(expiresAt: number): number {
  const diff = expiresAt - Date.now();
  if (diff <= 0) return 0;
  return Math.max(1, Math.ceil(diff / (24 * 60 * 60 * 1000)));
}

export async function moveDocToTrash(doc: DocRecord): Promise<TrashRecord> {
  const now = Date.now();
  const entry: TrashRecord = {
    id: `tr_${randomId(8)}`,
    itemType: 'doc',
    originalId: doc.id,
    title: doc.title || 'Untitled Document',
    subtitle: doc.previewText || `Room ${doc.roomId}`,
    sizeBytes: doc.rawBytesEstimate || doc.compactedBytesEstimate || 0,
    payloadJson: JSON.stringify(doc),
    deletedAt: now,
    expiresAt: now + TRASH_RETENTION_MS,
    vaultId: getActiveVaultId(),
  };
  await db.transaction('rw', [db.docs, db.trash], async () => {
    await db.trash.put(entry);
    await db.docs.delete(doc.id);
  });
  return entry;
}

/** Moves a Drive file or folder subtree into Trash without deleting encrypted blobs yet. */
export async function moveDriveSubtreeToTrash(
  rootNode: DriveNode,
  allNodes: DriveNode[]
): Promise<TrashRecord> {
  const collected: DriveNode[] = [];
  const queue: DriveNode[] = [rootNode];
  const seen = new Set<string>();

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (seen.has(current.id)) continue;
    seen.add(current.id);
    collected.push(current);
    if (current.type === 'folder') {
      for (const child of allNodes) {
        if (child.parentId === current.id && !seen.has(child.id)) {
          queue.push(child);
        }
      }
    }
  }

  const now = Date.now();
  const totalBytes = collected.reduce((sum, n) => sum + (n.type === 'file' ? n.size : 0), 0);
  const childCount = Math.max(0, collected.length - 1);
  const entry: TrashRecord = {
    id: `tr_${randomId(8)}`,
    itemType: 'drive',
    originalId: rootNode.id,
    title: rootNode.name,
    subtitle:
      rootNode.type === 'folder'
        ? `Folder · ${childCount} nested item${childCount === 1 ? '' : 's'}`
        : `${rootNode.mimeType || 'File'} · ${(rootNode.storageBackend ?? 'idb').toUpperCase()}`,
    sizeBytes: totalBytes,
    payloadJson: JSON.stringify(collected),
    deletedAt: now,
    expiresAt: now + TRASH_RETENTION_MS,
    vaultId: getActiveVaultId(),
  };

  await db.transaction('rw', [db.driveNodes, db.trash], async () => {
    await db.trash.put(entry);
    await db.driveNodes.bulkDelete(collected.map((n) => n.id));
  });
  return entry;
}

export async function moveContactToTrash(contact: ContactRecord): Promise<TrashRecord> {
  const now = Date.now();
  const entry: TrashRecord = {
    id: `tr_${randomId(8)}`,
    itemType: 'contact',
    originalId: contact.id,
    title: contact.displayName || contact.handle,
    subtitle: contact.handle,
    sizeBytes: JSON.stringify(contact).length,
    payloadJson: JSON.stringify(contact),
    deletedAt: now,
    expiresAt: now + TRASH_RETENTION_MS,
    vaultId: getActiveVaultId(),
  };
  await db.transaction('rw', [db.contacts, db.trash], async () => {
    await db.trash.put(entry);
    await db.contacts.delete(contact.id);
  });
  return entry;
}

export async function moveMessageToTrash(message: InboxMessage): Promise<TrashRecord> {
  const now = Date.now();
  const entry: TrashRecord = {
    id: `tr_${randomId(8)}`,
    itemType: 'message',
    originalId: message.id,
    title: message.subject || (message.direction === 'out' ? `To ${message.recipientHandle}` : `From ${message.senderHandle}`),
    subtitle: message.body.slice(0, 120),
    sizeBytes: JSON.stringify(message).length,
    payloadJson: JSON.stringify([message]),
    deletedAt: now,
    expiresAt: now + TRASH_RETENTION_MS,
    vaultId: getActiveVaultId(),
  };
  await db.transaction('rw', [db.messages, db.trash], async () => {
    await db.trash.put(entry);
    await db.messages.delete(message.id);
  });
  return entry;
}

export async function moveThreadToTrash(
  peerHandle: string,
  threadMessages: InboxMessage[]
): Promise<TrashRecord | null> {
  if (threadMessages.length === 0) return null;
  const now = Date.now();
  const serialized = JSON.stringify(threadMessages);
  const entry: TrashRecord = {
    id: `tr_${randomId(8)}`,
    itemType: 'message',
    originalId: peerHandle,
    title: `Thread with ${peerHandle}`,
    subtitle: `${threadMessages.length} encrypted message${threadMessages.length === 1 ? '' : 's'}`,
    sizeBytes: serialized.length,
    payloadJson: serialized,
    deletedAt: now,
    expiresAt: now + TRASH_RETENTION_MS,
    vaultId: getActiveVaultId(),
  };
  await db.transaction('rw', [db.messages, db.trash], async () => {
    await db.trash.put(entry);
    await db.messages.bulkDelete(threadMessages.map((m) => m.id));
  });
  return entry;
}

/** Restores a trashed item back into its original Dexie store. */
export async function restoreTrashItem(entry: TrashRecord): Promise<void> {
  const parsed = JSON.parse(entry.payloadJson) as unknown;

  const targetVault = entry.vaultId || getActiveVaultId();
  if (entry.itemType === 'doc') {
    await db.transaction('rw', [db.docs, db.trash], async () => {
      await db.docs.put(withVaultScope(parsed as DocRecord, targetVault));
      await db.trash.delete(entry.id);
    });
    return;
  }

  if (entry.itemType === 'drive') {
    const nodes = Array.isArray(parsed) ? (parsed as DriveNode[]) : [parsed as DriveNode];
    await db.transaction('rw', [db.driveNodes, db.trash], async () => {
      // If original parent folder no longer exists, safely restore root node to Drive root
      const existingIds = new Set(await db.driveNodes.toCollection().primaryKeys());
      const restoringIds = new Set(nodes.map((n) => n.id));
      const sanitized = nodes.map((n) => {
        const scoped = withVaultScope(n, targetVault);
        if (scoped.parentId && !existingIds.has(scoped.parentId) && !restoringIds.has(scoped.parentId)) {
          return { ...scoped, parentId: null };
        }
        return scoped;
      });
      await db.driveNodes.bulkPut(sanitized);
      await db.trash.delete(entry.id);
    });
    return;
  }

  if (entry.itemType === 'contact') {
    await db.transaction('rw', [db.contacts, db.trash], async () => {
      await db.contacts.put(withVaultScope(parsed as ContactRecord, targetVault));
      await db.trash.delete(entry.id);
    });
    return;
  }

  if (entry.itemType === 'message') {
    const msgs = Array.isArray(parsed) ? (parsed as InboxMessage[]) : [parsed as InboxMessage];
    await db.transaction('rw', [db.messages, db.trash], async () => {
      await db.messages.bulkPut(msgs.map((m) => withVaultScope(m, targetVault)));
      await db.trash.delete(entry.id);
    });
    return;
  }

  if (entry.itemType === 'sheet') {
    await db.transaction('rw', [db.sheets, db.trash], async () => {
      await db.sheets.put(withVaultScope(parsed as SheetRecord, targetVault));
      await db.trash.delete(entry.id);
    });
    return;
  }

  if (entry.itemType === 'board') {
    await db.transaction('rw', [db.boards, db.trash], async () => {
      await db.boards.put(withVaultScope(parsed as BoardRecord, targetVault));
      await db.trash.delete(entry.id);
    });
  }
}

/** Permanently deletes one trash item along with any linked CRDT logs or encrypted blobs. */
export async function purgeTrashItem(entry: TrashRecord): Promise<void> {
  try {
    const parsed = JSON.parse(entry.payloadJson) as unknown;
    if (entry.itemType === 'doc') {
      const doc = parsed as DocRecord;
      if (doc?.id) await deletePersistedDocUpdates(doc.id);
    } else if (entry.itemType === 'drive') {
      const nodes = Array.isArray(parsed) ? (parsed as DriveNode[]) : [parsed as DriveNode];
      for (const n of nodes) {
        if (n.type === 'file') {
          await deleteEncryptedBlob(n.id, n.storageBackend);
        }
      }
    }
  } catch {
    // Still delete the trash entry cleanly if payload is malformed
  }
  await db.trash.delete(entry.id);
}

export async function emptyAllTrash(): Promise<number> {
  const all = filterByVault(await db.trash.toArray());
  for (const item of all) {
    await purgeTrashItem(item);
  }
  return all.length;
}

/** Silently removes any trash items older than 30 days. */
export async function purgeExpiredTrash(): Promise<number> {
  const now = Date.now();
  const expired = await db.trash.where('expiresAt').belowOrEqual(now).toArray();
  for (const item of expired) {
    await purgeTrashItem(item);
  }
  return expired.length;
}

export async function getTrashCount(): Promise<number> {
  return filterByVault(await db.trash.toArray()).length;
}
