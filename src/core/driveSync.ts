/**
 * @file driveSync.ts
 * @description Background batch synchronization and conflict resolution engine
 * between mounted local File System Access folders and encrypted nWokspace Drive.
 * Uses SHA-256 content hashes + lastModified timestamps for deterministic diffs.
 */

import { randomId } from './crypto';
import { db } from './db';
import {
  readEncryptedBlob,
  writeEncryptedBlob,
} from './opfsStorage';
import {
  ensureDirectoryPermission,
  readDirectoryEntries,
  writeLocalBinaryFile,
} from './nativeApis';
import { recordDiagnostic, safeDbQuery } from './safeAsync';
import type { DriveNode } from './types';
import { filterByVault, getActiveVaultId } from './vaultScope';
import { decryptFileOffThread, encryptFileOffThread, sha256OffThread } from './workerClient';

export type SyncActionKind = 'pull' | 'push' | 'conflict' | 'synced';
export type ConflictResolution = 'keep_disk' | 'keep_drive' | 'keep_both' | 'skip';

export interface SyncDiffItem {
  id: string;
  name: string;
  kind: SyncActionKind;
  diskSize?: number;
  diskModifiedAt?: number;
  diskSha256?: string;
  diskHandle?: FileSystemFileHandle;
  driveNode?: DriveNode;
  driveSize?: number;
  driveModifiedAt?: number;
  driveSha256?: string;
  resolution: ConflictResolution;
}

export interface SyncScanSummary {
  scannedAt: number;
  items: SyncDiffItem[];
  pullCount: number;
  pushCount: number;
  conflictCount: number;
  syncedCount: number;
}

export interface SyncBatchProgress {
  completed: number;
  total: number;
  currentName: string;
  pulled: number;
  pushed: number;
  conflictsCopied: number;
  skipped: number;
  errors: string[];
}

const SYNC_META_PREFIX = 'nw-fs-sync-meta-v1-';

function getLastSyncMap(mountId: string): Record<string, number> {
  try {
    const raw = window.localStorage.getItem(`${SYNC_META_PREFIX}${mountId}`);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, number>) : {};
  } catch {
    return {};
  }
}

function saveLastSyncMap(mountId: string, map: Record<string, number>): void {
  try {
    window.localStorage.setItem(`${SYNC_META_PREFIX}${mountId}`, JSON.stringify(map));
  } catch {
    // Ignore quota errors
  }
}

export interface FolderSyncStatus {
  mountId: string;
  lastScannedAt: number;
  pullCount: number;
  pushCount: number;
  conflictCount: number;
  syncedCount: number;
}

const SYNC_STATUS_KEY = 'nw-fs-sync-status-v1';

export function getAllFolderSyncStatuses(): Record<string, FolderSyncStatus> {
  try {
    const raw = window.localStorage.getItem(SYNC_STATUS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, FolderSyncStatus>) : {};
  } catch {
    return {};
  }
}

function saveFolderSyncStatus(mountId: string, status: FolderSyncStatus): void {
  try {
    const all = getAllFolderSyncStatuses();
    all[mountId] = status;
    window.localStorage.setItem(SYNC_STATUS_KEY, JSON.stringify(all));
  } catch {
    // Ignore quota errors
  }
}

function appendConflictSuffix(name: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const dot = name.lastIndexOf('.');
  if (dot > 0) {
    return `${name.slice(0, dot)}-conflict-${stamp}${name.slice(dot)}`;
  }
  return `${name}-conflict-${stamp}`;
}

/**
 * Compares top-level files in a mounted disk folder with encrypted Drive files
 * in the target Drive parent folder (default root).
 */
export async function scanFolderSyncDiff(
  mountId: string,
  dirHandle: FileSystemDirectoryHandle,
  targetDriveParentId: string | null = null
): Promise<SyncScanSummary> {
  const [diskEntries, allDriveNodes] = await Promise.all([
    readDirectoryEntries(dirHandle),
    safeDbQuery(() => db.driveNodes.toArray(), [], 'sync.driveNodes'),
  ]);

  const diskFiles = diskEntries.filter((e) => e.kind === 'file');
  const driveFiles = filterByVault(allDriveNodes).filter(
    (n) => n.type === 'file' && n.parentId === targetDriveParentId
  );

  const driveByName = new Map<string, DriveNode>();
  for (const node of driveFiles) {
    driveByName.set(node.name, node);
  }

  const lastSyncMap = getLastSyncMap(mountId);
  const seenNames = new Set<string>();
  const items: SyncDiffItem[] = [];

  for (const entry of diskFiles) {
    seenNames.add(entry.name);
    const fileHandle = entry.handle as FileSystemFileHandle;
    const matchedDrive = driveByName.get(entry.name);
    let diskSha = '';
    try {
      const file = await fileHandle.getFile();
      const buf = await file.arrayBuffer();
      diskSha = await sha256OffThread(buf);
    } catch (err) {
      recordDiagnostic('sync.hashDisk', err);
      continue;
    }

    if (!matchedDrive) {
      items.push({
        id: `sync-pull-${entry.name}`,
        name: entry.name,
        kind: 'pull',
        diskSize: entry.size,
        diskModifiedAt: entry.lastModified,
        diskSha256: diskSha,
        diskHandle: fileHandle,
        resolution: 'keep_disk',
      });
      continue;
    }

    if (matchedDrive.sha256 && matchedDrive.sha256 === diskSha) {
      items.push({
        id: `sync-ok-${entry.name}`,
        name: entry.name,
        kind: 'synced',
        diskSize: entry.size,
        diskModifiedAt: entry.lastModified,
        diskSha256: diskSha,
        diskHandle: fileHandle,
        driveNode: matchedDrive,
        driveSize: matchedDrive.size,
        driveModifiedAt: matchedDrive.updatedAt,
        driveSha256: matchedDrive.sha256,
        resolution: 'skip',
      });
      continue;
    }

    // Content differs — determine whether one side changed or both diverged since last sync
    const lastSyncedAt = lastSyncMap[entry.name] ?? 0;
    const diskChanged = lastSyncedAt === 0 ? true : entry.lastModified > lastSyncedAt + 1000;
    const driveChanged = lastSyncedAt === 0 ? true : matchedDrive.updatedAt > lastSyncedAt + 1000;

    if (diskChanged && driveChanged) {
      items.push({
        id: `sync-conflict-${entry.name}`,
        name: entry.name,
        kind: 'conflict',
        diskSize: entry.size,
        diskModifiedAt: entry.lastModified,
        diskSha256: diskSha,
        diskHandle: fileHandle,
        driveNode: matchedDrive,
        driveSize: matchedDrive.size,
        driveModifiedAt: matchedDrive.updatedAt,
        driveSha256: matchedDrive.sha256,
        resolution: 'keep_both',
      });
    } else if (diskChanged) {
      items.push({
        id: `sync-pull-${entry.name}`,
        name: entry.name,
        kind: 'pull',
        diskSize: entry.size,
        diskModifiedAt: entry.lastModified,
        diskSha256: diskSha,
        diskHandle: fileHandle,
        driveNode: matchedDrive,
        driveSize: matchedDrive.size,
        driveModifiedAt: matchedDrive.updatedAt,
        driveSha256: matchedDrive.sha256,
        resolution: 'keep_disk',
      });
    } else {
      items.push({
        id: `sync-push-${entry.name}`,
        name: entry.name,
        kind: 'push',
        diskSize: entry.size,
        diskModifiedAt: entry.lastModified,
        diskSha256: diskSha,
        diskHandle: fileHandle,
        driveNode: matchedDrive,
        driveSize: matchedDrive.size,
        driveModifiedAt: matchedDrive.updatedAt,
        driveSha256: matchedDrive.sha256,
        resolution: 'keep_drive',
      });
    }
  }

  for (const node of driveFiles) {
    if (seenNames.has(node.name)) continue;
    items.push({
      id: `sync-push-${node.name}`,
      name: node.name,
      kind: 'push',
      driveNode: node,
      driveSize: node.size,
      driveModifiedAt: node.updatedAt,
      driveSha256: node.sha256,
      resolution: 'keep_drive',
    });
  }

  // Sort conflicts first, then pull, push, synced
  const order: Record<SyncActionKind, number> = {
    conflict: 0,
    pull: 1,
    push: 2,
    synced: 3,
  };
  items.sort((a, b) => order[a.kind] - order[b.kind] || a.name.localeCompare(b.name));

  const summary: SyncScanSummary = {
    scannedAt: Date.now(),
    items,
    pullCount: items.filter((i) => i.kind === 'pull').length,
    pushCount: items.filter((i) => i.kind === 'push').length,
    conflictCount: items.filter((i) => i.kind === 'conflict').length,
    syncedCount: items.filter((i) => i.kind === 'synced').length,
  };
  saveFolderSyncStatus(mountId, {
    mountId,
    lastScannedAt: summary.scannedAt,
    pullCount: summary.pullCount,
    pushCount: summary.pushCount,
    conflictCount: summary.conflictCount,
    syncedCount: summary.syncedCount,
  });
  return summary;
}

async function encryptAndPutDriveNode(
  fileName: string,
  mimeType: string,
  buffer: ArrayBuffer,
  parentId: string | null,
  existingNodeId?: string
): Promise<DriveNode> {
  const now = Date.now();
  const id = existingNodeId ?? `file-${randomId(8)}`;
  const { ciphertext, ivB64, fileKeyB64, sha256 } = await encryptFileOffThread(
    buffer,
    id,
    fileName
  );
  const backend = await writeEncryptedBlob(id, ciphertext);
  const node: DriveNode = {
    id,
    vaultId: getActiveVaultId(),
    parentId,
    type: 'file',
    name: fileName,
    mimeType: mimeType || 'application/octet-stream',
    size: ciphertext.byteLength,
    sha256,
    ivB64,
    fileKeyB64,
    storageBackend: backend,
    createdAt: existingNodeId ? now : now,
    updatedAt: now,
  };
  await db.driveNodes.put(node);
  return node;
}

async function decryptDriveNodeBytes(node: DriveNode): Promise<ArrayBuffer> {
  const cipher = await readEncryptedBlob(node.id, node.storageBackend);
  if (!cipher) throw new Error(`Missing encrypted blob for ${node.name}`);
  if (!node.ivB64 || !node.fileKeyB64) return cipher;
  return decryptFileOffThread(cipher, node.ivB64, node.fileKeyB64, node.id, node.name);
}

/**
 * Executes a batch sync plan with progress updates, cancellation support,
 * and non-destructive conflict resolution.
 */
export async function executeBatchSync(
  mountId: string,
  dirHandle: FileSystemDirectoryHandle,
  items: SyncDiffItem[],
  options: {
    targetDriveParentId?: string | null;
    signal?: AbortSignal;
    onProgress?: (progress: SyncBatchProgress) => void;
  } = {}
): Promise<SyncBatchProgress> {
  const targetParent = options.targetDriveParentId ?? null;
  const actionable = items.filter((i) => i.kind !== 'synced' && i.resolution !== 'skip');
  const progress: SyncBatchProgress = {
    completed: 0,
    total: actionable.length,
    currentName: '',
    pulled: 0,
    pushed: 0,
    conflictsCopied: 0,
    skipped: items.length - actionable.length,
    errors: [],
  };

  if (actionable.length === 0) {
    options.onProgress?.({ ...progress });
    return progress;
  }

  const permitted = await ensureDirectoryPermission(dirHandle, 'readwrite');
  if (!permitted) {
    progress.errors.push('Read/write permission is required on the mounted folder.');
    options.onProgress?.({ ...progress });
    return progress;
  }

  const syncMap = getLastSyncMap(mountId);

  for (const item of actionable) {
    if (options.signal?.aborted) break;
    progress.currentName = item.name;
    options.onProgress?.({ ...progress });

    try {
      if (item.resolution === 'keep_disk' && item.diskHandle) {
        const file = await item.diskHandle.getFile();
        const buf = await file.arrayBuffer();
        const size = buf.byteLength;
        const node = await encryptAndPutDriveNode(
          item.name,
          file.type || 'application/octet-stream',
          buf,
          targetParent,
          item.driveNode?.id
        );
        // Preserve unencrypted byte length on Drive node for accurate UX display
        await db.driveNodes.update(node.id, { size });
        syncMap[item.name] = Date.now();
        progress.pulled += 1;
      } else if (item.resolution === 'keep_drive' && item.driveNode) {
        const plain = await decryptDriveNodeBytes(item.driveNode);
        await writeLocalBinaryFile(dirHandle, item.name, plain);
        syncMap[item.name] = Date.now();
        progress.pushed += 1;
      } else if (item.resolution === 'keep_both' && item.diskHandle && item.driveNode) {
        const conflictName = appendConflictSuffix(item.name);
        // Save disk copy into Drive with conflict suffix
        const diskFile = await item.diskHandle.getFile();
        const diskBuf = await diskFile.arrayBuffer();
        const diskSize = diskBuf.byteLength;
        const copyNode = await encryptAndPutDriveNode(
          conflictName,
          diskFile.type || 'application/octet-stream',
          diskBuf,
          targetParent
        );
        await db.driveNodes.update(copyNode.id, { size: diskSize });
        // Save Drive version to disk with conflict suffix
        const drivePlain = await decryptDriveNodeBytes(item.driveNode);
        await writeLocalBinaryFile(dirHandle, conflictName, drivePlain);
        syncMap[item.name] = Date.now();
        progress.conflictsCopied += 1;
      }
    } catch (err) {
      recordDiagnostic(`sync:${item.name}`, err);
      progress.errors.push(
        `${item.name}: ${err instanceof Error ? err.message : 'Sync failed'}`
      );
    }

    progress.completed += 1;
    options.onProgress?.({ ...progress });
  }

  saveLastSyncMap(mountId, syncMap);
  return progress;
}
