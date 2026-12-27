/**
 * @file nativeApis.ts
 * @description Strictly typed browser Native API helpers for nWokspace:
 *  - File System Access API (read/write mounted local folders & direct file I/O)
 *  - Capability probes (Camera, Microphone, Geolocation, Clipboard, Notifications, Wake Lock)
 *  - Drive blob persistence helper for captured photos, videos, voice memos, and GPS cards
 *  - Clipboard history persistence & DMS coordinate formatting utilities
 */

import {
  generateEpochKeyB64,
  randomId,
  unwrapDriveFileKey,
  wrapDriveFileKey,
} from './crypto';
import { db } from './db';
import { readEncryptedBlob, writeEncryptedBlob } from './opfsStorage';
import { recordDiagnostic, safeDbQuery } from './safeAsync';
import { getSessionDek } from './sessionDek';
import type { ClipboardEntryRecord, DriveNode } from './types';
import { decryptFileOffThread, encryptFileOffThread } from './workerClient';

// Extended File System Access API types not present in every TS lib target
type DirectoryPickerWindow = Window & {
  showDirectoryPicker?: (options?: {
    id?: string;
    mode?: 'read' | 'readwrite';
    startIn?: 'desktop' | 'documents' | 'downloads' | 'music' | 'pictures' | 'videos';
  }) => Promise<FileSystemDirectoryHandle>;
  showOpenFilePicker?: (options?: {
    multiple?: boolean;
  }) => Promise<FileSystemFileHandle[]>;
  showSaveFilePicker?: (options?: {
    suggestedName?: string;
  }) => Promise<FileSystemFileHandle>;
};

type PermissionCapableHandle = FileSystemHandle & {
  queryPermission?: (descriptor: { mode: 'read' | 'readwrite' }) => Promise<PermissionState>;
  requestPermission?: (descriptor: { mode: 'read' | 'readwrite' }) => Promise<PermissionState>;
};

type IterableDirectoryHandle = FileSystemDirectoryHandle & {
  values: () => AsyncIterable<FileSystemHandle>;
};

export const MAX_DRIVE_FILE_BYTES = 64 * 1024 * 1024;

export interface NativeCapabilityItem {
  id: 'fs' | 'camera' | 'microphone' | 'geolocation' | 'clipboard' | 'notifications' | 'wakelock' | 'opfs';
  label: string;
  supported: boolean;
  detail: string;
  permissionState?: string;
}

export function isFileSystemAccessSupported(): boolean {
  if (typeof window === 'undefined') return false;
  return typeof (window as DirectoryPickerWindow).showDirectoryPicker === 'function';
}

export async function probeNativeCapabilities(): Promise<NativeCapabilityItem[]> {
  const hasWindow = typeof window !== 'undefined';
  const hasNav = typeof navigator !== 'undefined';
  const inIframe = hasWindow && window.self !== window.top;

  const fsSupported = isFileSystemAccessSupported();
  const mediaDevices = hasNav && Boolean(navigator.mediaDevices?.getUserMedia);
  const geoSupported = hasNav && Boolean(navigator.geolocation);
  const clipboardSupported = hasNav && Boolean(navigator.clipboard);
  const notificationsSupported = hasWindow && 'Notification' in window;
  const wakeLockSupported = hasNav && 'wakeLock' in navigator;
  const opfsSupported = hasNav && typeof navigator.storage?.getDirectory === 'function';

  let geoPerm: string | undefined;
  let camPerm: string | undefined;
  let micPerm: string | undefined;

  if (hasNav && navigator.permissions?.query) {
    const queryPerm = async (name: string): Promise<string | undefined> => {
      try {
        const res = await navigator.permissions.query({ name: name as PermissionName });
        return res.state;
      } catch {
        return undefined;
      }
    };
    [geoPerm, camPerm, micPerm] = await Promise.all([
      queryPerm('geolocation'),
      queryPerm('camera'),
      queryPerm('microphone'),
    ]);
  }

  return [
    {
      id: 'fs',
      label: 'File System Access',
      supported: fsSupported,
      detail: fsSupported
        ? inIframe
          ? 'API available (embedded frames may block picker)'
          : 'Direct read/write folder mounting supported'
        : 'Fallback folder upload & download active',
    },
    {
      id: 'opfs',
      label: 'Origin Private FS',
      supported: opfsSupported,
      detail: opfsSupported ? 'High-capacity OPFS blob storage ready' : 'Using IndexedDB blob fallback',
    },
    {
      id: 'camera',
      label: 'Camera (Photo & Video)',
      supported: mediaDevices,
      detail: mediaDevices ? 'MediaDevices capture supported' : 'Camera API unavailable in this browser',
      permissionState: camPerm,
    },
    {
      id: 'microphone',
      label: 'Microphone & Web Audio',
      supported: mediaDevices && typeof window.MediaRecorder !== 'undefined',
      detail:
        mediaDevices && typeof window.MediaRecorder !== 'undefined'
          ? 'Voice memo recording & waveform ready'
          : 'Recording API unavailable',
      permissionState: micPerm,
    },
    {
      id: 'geolocation',
      label: 'GPS Geolocation',
      supported: geoSupported,
      detail: geoSupported ? 'Local coordinate tagging ready' : 'Geolocation unavailable',
      permissionState: geoPerm,
    },
    {
      id: 'clipboard',
      label: 'Clipboard API',
      supported: clipboardSupported,
      detail: clipboardSupported ? 'Read/write clipboard supported' : 'Manual paste fallback only',
    },
    {
      id: 'notifications',
      label: 'Desktop Notifications',
      supported: notificationsSupported,
      detail: notificationsSupported
        ? `Permission: ${Notification.permission}`
        : 'Notification API unavailable',
      permissionState: notificationsSupported ? Notification.permission : undefined,
    },
    {
      id: 'wakelock',
      label: 'Screen Wake Lock',
      supported: wakeLockSupported,
      detail: wakeLockSupported ? 'Screen keep-awake supported' : 'Wake Lock API unavailable',
    },
  ];
}

export async function pickLocalDirectory(): Promise<FileSystemDirectoryHandle> {
  const picker = (window as DirectoryPickerWindow).showDirectoryPicker;
  if (!picker) {
    throw new Error('Direct folder mounting is not supported in this browser. Try Chromium or use folder upload.');
  }
  return picker({ id: 'nwokspace-drive-mount', mode: 'readwrite' });
}

export async function queryDirectoryPermission(
  handle: FileSystemDirectoryHandle,
  mode: 'read' | 'readwrite' = 'readwrite'
): Promise<PermissionState> {
  const h = handle as PermissionCapableHandle;
  if (!h.queryPermission) return 'granted';
  try {
    return await h.queryPermission({ mode });
  } catch (err) {
    recordDiagnostic('fs.queryPermission', err);
    return 'prompt';
  }
}

export async function ensureDirectoryPermission(
  handle: FileSystemDirectoryHandle,
  mode: 'read' | 'readwrite' = 'readwrite'
): Promise<boolean> {
  const h = handle as PermissionCapableHandle;
  if (!h.queryPermission || !h.requestPermission) return true;
  try {
    const current = await h.queryPermission({ mode });
    if (current === 'granted') return true;
    const requested = await h.requestPermission({ mode });
    return requested === 'granted';
  } catch (err) {
    recordDiagnostic('fs.requestPermission', err);
    return false;
  }
}

export interface LocalFsEntry {
  name: string;
  kind: 'file' | 'directory';
  handle: FileSystemHandle;
  size: number;
  lastModified: number;
  mimeType: string;
}

export async function readDirectoryEntries(
  dirHandle: FileSystemDirectoryHandle
): Promise<LocalFsEntry[]> {
  const iterable = dirHandle as IterableDirectoryHandle;
  const entries: LocalFsEntry[] = [];
  for await (const handle of iterable.values()) {
    if (handle.kind === 'file') {
      try {
        const file = await (handle as FileSystemFileHandle).getFile();
        entries.push({
          name: handle.name,
          kind: 'file',
          handle,
          size: file.size,
          lastModified: file.lastModified,
          mimeType: file.type || 'application/octet-stream',
        });
      } catch {
        entries.push({
          name: handle.name,
          kind: 'file',
          handle,
          size: 0,
          lastModified: Date.now(),
          mimeType: 'application/octet-stream',
        });
      }
    } else {
      entries.push({
        name: handle.name,
        kind: 'directory',
        handle,
        size: 0,
        lastModified: Date.now(),
        mimeType: 'inode/directory',
      });
    }
  }
  entries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'directory' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return entries;
}

export async function writeLocalTextFile(
  dirHandle: FileSystemDirectoryHandle,
  fileName: string,
  contents: string
): Promise<void> {
  const fileHandle = await dirHandle.getFileHandle(fileName, { create: true });
  const writable = await fileHandle.createWritable();
  try {
    await writable.write(contents);
  } finally {
    await writable.close();
  }
}

export async function writeLocalBinaryFile(
  dirHandle: FileSystemDirectoryHandle,
  fileName: string,
  data: Blob | ArrayBuffer
): Promise<void> {
  const fileHandle = await dirHandle.getFileHandle(fileName, { create: true });
  const writable = await fileHandle.createWritable();
  try {
    await writable.write(data);
  } finally {
    await writable.close();
  }
}

export async function createLocalSubfolder(
  dirHandle: FileSystemDirectoryHandle,
  folderName: string
): Promise<FileSystemDirectoryHandle> {
  return dirHandle.getDirectoryHandle(folderName, { create: true });
}

export async function deleteLocalEntry(
  dirHandle: FileSystemDirectoryHandle,
  name: string,
  recursive = true
): Promise<void> {
  await dirHandle.removeEntry(name, { recursive });
}

export async function saveBlobToEncryptedDrive(
  fileName: string,
  mimeType: string,
  blob: Blob,
  parentId: string | null = null,
  stableNodeId?: string
): Promise<DriveNode> {
  if (!getSessionDek()) {
    throw new Error('Unlock or create a vault before adding files to encrypted Drive.');
  }
  if (blob.size > MAX_DRIVE_FILE_BYTES) {
    throw new Error('Encrypted Drive currently supports files up to 64 MiB.');
  }
  const buffer = await blob.arrayBuffer();
  const now = Date.now();
  const id = stableNodeId ?? `file-${randomId(8)}`;
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) {
    throw new Error('Drive file ID is invalid.');
  }
  const { ciphertext, ivB64, fileKeyB64, sha256 } = await encryptFileOffThread(
    buffer,
    id,
    fileName
  );
  const keyFields = await wrapDriveKeyForSession(id, fileKeyB64);
  const backend = await writeEncryptedBlob(id, ciphertext);
  const node: DriveNode = {
    id,
    parentId,
    type: 'file',
    name: fileName,
    mimeType: mimeType || 'application/octet-stream',
    size: blob.size,
    sha256,
    ivB64,
    ...keyFields,
    storageBackend: backend,
    createdAt: now,
    updatedAt: now,
  };
  await db.driveNodes.put(node);
  return node;
}

/** Replaces a linked Drive file's encrypted payload while preserving its node identity. */
export async function replaceEncryptedDriveFile(
  node: DriveNode,
  file: File,
  nextName = node.name
): Promise<DriveNode> {
  if (node.type !== 'file') throw new Error('Only Drive files can be synchronized.');
  if (!getSessionDek()) {
    throw new Error('Unlock the vault before updating files in encrypted Drive.');
  }
  if (file.size > MAX_DRIVE_FILE_BYTES) {
    throw new Error('Encrypted Drive currently supports files up to 64 MiB.');
  }
  const buffer = await file.arrayBuffer();
  const encrypted = await encryptFileOffThread(buffer, node.id, nextName);
  const keyFields = await wrapDriveKeyForSession(node.id, encrypted.fileKeyB64);
  const storageBackend = await writeEncryptedBlob(node.id, encrypted.ciphertext);
  const updated: DriveNode = {
    ...node,
    name: nextName,
    mimeType: file.type || node.mimeType || 'application/octet-stream',
    size: file.size,
    sha256: encrypted.sha256,
    ivB64: encrypted.ivB64,
    fileKeyB64: undefined,
    wrappedFileKeyB64: undefined,
    wrappedFileKeyIvB64: undefined,
    fileKeyWrapVersion: undefined,
    ...keyFields,
    storageBackend,
    updatedAt: Date.now(),
  };
  await db.driveNodes.put(updated);
  return updated;
}

/** Re-encrypts a file when its name changes because the filename is bound into file AAD. */
export async function renameEncryptedDriveFile(node: DriveNode, nextName: string): Promise<DriveNode> {
  if (node.type !== 'file' || !nextName.trim()) {
    throw new Error('A non-empty name is required to rename a Drive file.');
  }
  const plaintext = await readDecryptedDriveFile(node);
  const file = new File([plaintext], nextName, { type: node.mimeType });
  return replaceEncryptedDriveFile(node, file, nextName);
}

async function wrapDriveKeyForSession(
  nodeId: string,
  rawFileKeyB64: string
): Promise<Pick<DriveNode, 'fileKeyB64' | 'wrappedFileKeyB64' | 'wrappedFileKeyIvB64' | 'fileKeyWrapVersion'>> {
  const dek = getSessionDek();
  if (!dek) {
    throw new Error('Unlock or create a vault before adding files to encrypted Drive.');
  }
  return wrapDriveFileKey(rawFileKeyB64, nodeId, dek);
}

async function resolveDriveFileKey(node: DriveNode): Promise<string> {
  if (node.wrappedFileKeyB64 && node.wrappedFileKeyIvB64 && node.fileKeyWrapVersion === 1) {
    const dek = getSessionDek();
    if (!dek) throw new Error('Unlock the vault to open this protected Drive file.');
    return unwrapDriveFileKey(
      node.wrappedFileKeyB64,
      node.wrappedFileKeyIvB64,
      node.id,
      dek
    );
  }

  if (!node.fileKeyB64) throw new Error('Drive file key metadata is missing.');
  const dek = getSessionDek();
  if (dek) {
    const wrapped = await wrapDriveFileKey(node.fileKeyB64, node.id, dek);
    const migrated: DriveNode = { ...node, ...wrapped };
    delete migrated.fileKeyB64;
    await db.driveNodes.put(migrated);
  }
  return node.fileKeyB64;
}

/** Reads and authenticates the plaintext for a local Drive file. */
export async function readDecryptedDriveFile(node: DriveNode): Promise<ArrayBuffer> {
  if (node.type !== 'file' || !node.ivB64) {
    throw new Error('Drive file encryption metadata is missing.');
  }
  const ciphertext = await readEncryptedBlob(node.id, node.storageBackend);
  if (!ciphertext) throw new Error('Encrypted Drive file is missing from local storage.');
  const fileKeyB64 = await resolveDriveFileKey(node);
  return decryptFileOffThread(ciphertext, node.ivB64, fileKeyB64, node.id, node.name);
}

export function escapeDocHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export async function createDocWithSeed(
  title: string,
  previewText: string,
  html: string,
  ownerHandle = 'Local Workspace',
  ownerFingerprint = 'LOCAL DRAFT'
): Promise<string> {
  const now = Date.now();
  const id = `doc-${randomId(6)}`;
  window.sessionStorage.setItem(`nw-doc-seed-${id}`, html);
  await db.docs.put({
    id,
    title,
    roomId: `nw-doc-${randomId(8)}`,
    epoch: 1,
    epochKeyB64: generateEpochKeyB64(),
    collaborators: [
      {
        handle: ownerHandle,
        fingerprint: ownerFingerprint,
        role: 'owner',
        addedAt: now,
      },
    ],
    createdAt: now,
    updatedAt: now,
    rawBytesEstimate: Math.max(64, html.length),
    compactedBytesEstimate: Math.max(64, html.length),
    updateCountSinceCompact: 0,
    previewText: previewText.slice(0, 180) || title,
  });
  return id;
}

export function formatDms(deg: number, isLat: boolean): string {
  const abs = Math.abs(deg);
  const d = Math.floor(abs);
  const minFloat = (abs - d) * 60;
  const m = Math.floor(minFloat);
  const s = ((minFloat - m) * 60).toFixed(1);
  const dir = isLat ? (deg >= 0 ? 'N' : 'S') : deg >= 0 ? 'E' : 'W';
  return `${d}° ${m}′ ${s}″ ${dir}`;
}

export interface GeoSnapshot {
  latitude: number;
  longitude: number;
  accuracy: number;
  altitude: number | null;
  heading: number | null;
  speed: number | null;
  timestamp: number;
}

export function buildGeoUri(snap: GeoSnapshot): string {
  return `geo:${snap.latitude.toFixed(6)},${snap.longitude.toFixed(6)}?u=${Math.round(snap.accuracy)}`;
}

export function formatLocationMarkdown(label: string, snap: GeoSnapshot): string {
  const lines = [
    `# ${label || 'Location Snapshot'}`,
    '',
    `- **Coordinates**: ${snap.latitude.toFixed(6)}, ${snap.longitude.toFixed(6)}`,
    `- **DMS**: ${formatDms(snap.latitude, true)}, ${formatDms(snap.longitude, false)}`,
    `- **Accuracy**: ±${Math.round(snap.accuracy)} m`,
    `- **Geo URI**: \`${buildGeoUri(snap)}\``,
  ];
  if (snap.altitude !== null) lines.push(`- **Altitude**: ${snap.altitude.toFixed(1)} m`);
  if (snap.speed !== null && Number.isFinite(snap.speed)) {
    lines.push(`- **Speed**: ${(snap.speed * 3.6).toFixed(1)} km/h`);
  }
  lines.push(`- **Captured**: ${new Date(snap.timestamp).toLocaleString()}`);
  return lines.join('\n');
}

export async function addClipboardHistoryEntry(
  text: string,
  source: ClipboardEntryRecord['source'] = 'manual',
  limit = 40
): Promise<ClipboardEntryRecord | null> {
  const cleaned = text.trim();
  if (!cleaned) return null;
  return safeDbQuery(
    async () => {
      const entry: ClipboardEntryRecord = {
        id: `clip-${randomId(8)}`,
        text,
        source,
        pinned: false,
        createdAt: Date.now(),
      };
      await db.clipboardHistory.put(entry);
      const unpinned = await db.clipboardHistory
        .orderBy('createdAt')
        .reverse()
        .filter((item) => !item.pinned)
        .toArray();
      if (unpinned.length > limit) {
        const overflow = unpinned.slice(limit).map((i) => i.id);
        await db.clipboardHistory.bulkDelete(overflow);
      }
      return entry;
    },
    null,
    'clipboard.add'
  );
}

export function sendDesktopNotification(title: string, body: string): boolean {
  if (typeof window === 'undefined' || !('Notification' in window)) return false;
  if (Notification.permission !== 'granted') return false;
  try {
    new Notification(title, { body, tag: `nw-${Date.now()}` });
    return true;
  } catch (err) {
    recordDiagnostic('notification.send', err);
    return false;
  }
}
