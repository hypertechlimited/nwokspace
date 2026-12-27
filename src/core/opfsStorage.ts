/**
 * @file opfsStorage.ts
 * @description Encrypted binary storage layer using Origin Private File System
 * (OPFS) when available for high-throughput, low-RAM persistence of large Drive
 * files, automatically falling back to Dexie IndexedDB blobs in restricted
 * browser contexts or nested iframes.
 */

import { db } from './db';
import type { StorageBackend } from './types';

const OPFS_DIR_NAME = 'nwokspace-encrypted-blobs';

async function getOpfsDir(): Promise<FileSystemDirectoryHandle | null> {
  try {
    if (typeof navigator === 'undefined' || typeof navigator.storage?.getDirectory !== 'function') {
      return null;
    }
    const root = await navigator.storage.getDirectory();
    return await root.getDirectoryHandle(OPFS_DIR_NAME, { create: true });
  } catch {
    return null;
  }
}

export async function writeEncryptedBlob(
  nodeId: string,
  ciphertext: ArrayBuffer
): Promise<StorageBackend> {
  const dir = await getOpfsDir();
  if (dir) {
    try {
      const fileHandle = await dir.getFileHandle(`${nodeId}.enc`, { create: true });
      if (typeof fileHandle.createWritable === 'function') {
        const writable = await fileHandle.createWritable();
        await writable.write(ciphertext);
        await writable.close();
        return 'opfs';
      }
    } catch {
      // Fall through cleanly to IndexedDB blob storage
    }
  }

  await db.driveBlobs.put({
    nodeId,
    data: ciphertext,
    storedAt: Date.now(),
  });
  return 'idb';
}

export async function readEncryptedBlob(
  nodeId: string,
  preferredBackend?: StorageBackend
): Promise<ArrayBuffer | null> {
  if (preferredBackend === 'opfs' || !preferredBackend) {
    const dir = await getOpfsDir();
    if (dir) {
      try {
        const fileHandle = await dir.getFileHandle(`${nodeId}.enc`);
        const file = await fileHandle.getFile();
        return await file.arrayBuffer();
      } catch {
        // Check fallback store
      }
    }
  }

  const fallback = await db.driveBlobs.get(nodeId);
  return fallback?.data ?? null;
}

export async function deleteEncryptedBlob(
  nodeId: string,
  backend?: StorageBackend
): Promise<void> {
  if (backend === 'opfs' || !backend) {
    const dir = await getOpfsDir();
    if (dir) {
      try {
        await dir.removeEntry(`${nodeId}.enc`);
      } catch {
        // Entry may not exist
      }
    }
  }
  await db.driveBlobs.delete(nodeId);
}
