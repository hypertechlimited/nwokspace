/**
 * @file photosEngine.ts
 * @description Unified E2EE Photos & Memories engine for Afno Workspace.
 *  - Indexes image/video DriveNodes directly (zero blob duplication, Nextcloud Memories style).
 *  - Stores encrypted 320px WebP thumbnails in OPFS/IDB for smooth 60fps timelines (Ente model).
 *  - Computes local "On This Day" Memories and GPS Place clusters purely on-device.
 */

import { randomId } from './crypto';
import { db } from './db';
import { parseImageExifBuffer } from './exifParser';
import { lookupNearestCity } from './offlineGazetteer';
import { deleteEncryptedBlob, readEncryptedBlob, writeEncryptedBlob } from './opfsStorage';
import { moveDriveSubtreeToTrash } from './trash';
import type { DriveNode, PhotoAlbumRecord, PhotoMetaRecord } from './types';
import { filterByVault, getActiveVaultId } from './vaultScope';
import { decryptFileOffThread, encryptFileOffThread } from './workerClient';

export function isMediaMime(mimeType: string, fileName = ''): 'image' | 'video' | null {
  const m = (mimeType || '').toLowerCase();
  if (m.startsWith('image/')) return 'image';
  if (m.startsWith('video/')) return 'video';
  const ext = fileName.toLowerCase().split('.').pop() || '';
  if (['jpg', 'jpeg', 'png', 'webp', 'gif', 'heic', 'avif', 'bmp'].includes(ext)) return 'image';
  if (['mp4', 'webm', 'mov', 'm4v', 'mkv'].includes(ext)) return 'video';
  return null;
}

export async function generateThumbnailBlob(
  blob: Blob,
  mediaKind: 'image' | 'video',
  maxEdge = 320
): Promise<{ blob: Blob; width?: number; height?: number } | null> {
  if (typeof document === 'undefined') return null;

  if (mediaKind === 'image' && typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(blob);
      const srcW = bitmap.width;
      const srcH = bitmap.height;
      const scale = Math.min(1, maxEdge / Math.max(srcW, srcH, 1));
      const tw = Math.max(1, Math.round(srcW * scale));
      const th = Math.max(1, Math.round(srcH * scale));
      const canvas = document.createElement('canvas');
      canvas.width = tw;
      canvas.height = th;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        bitmap.close();
        return null;
      }
      ctx.drawImage(bitmap, 0, 0, tw, th);
      bitmap.close();
      const thumbBlob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob((b) => resolve(b), 'image/webp', 0.78)
      );
      if (!thumbBlob) return null;
      return { blob: thumbBlob, width: srcW, height: srcH };
    } catch {
      return null;
    }
  }

  if (mediaKind === 'video') {
    try {
      const videoUrl = URL.createObjectURL(blob);
      try {
        const result = await new Promise<{ blob: Blob; width?: number; height?: number } | null>(
          (resolve) => {
            const video = document.createElement('video');
            video.muted = true;
            video.playsInline = true;
            video.preload = 'metadata';
            const timer = window.setTimeout(() => resolve(null), 5000);
            const cleanup = () => window.clearTimeout(timer);
            video.onloadedmetadata = () => {
              const targetTime = Number.isFinite(video.duration) && video.duration > 0 ? Math.min(1, video.duration * 0.1) : 0;
              video.currentTime = targetTime;
            };
            video.onseeked = () => {
              cleanup();
              const vw = video.videoWidth || 320;
              const vh = video.videoHeight || 180;
              const scale = Math.min(1, maxEdge / Math.max(vw, vh, 1));
              const cw = Math.max(1, Math.round(vw * scale));
              const ch = Math.max(1, Math.round(vh * scale));
              const canvas = document.createElement('canvas');
              canvas.width = cw;
              canvas.height = ch;
              const ctx = canvas.getContext('2d');
              if (!ctx) {
                resolve(null);
                return;
              }
              ctx.drawImage(video, 0, 0, cw, ch);
              canvas.toBlob(
                (b) => resolve(b ? { blob: b, width: vw, height: vh } : null),
                'image/webp',
                0.78
              );
            };
            video.onerror = () => {
              cleanup();
              resolve(null);
            };
            video.src = videoUrl;
          }
        );
        return result;
      } finally {
        URL.revokeObjectURL(videoUrl);
      }
    } catch {
      return null;
    }
  }

  return null;
}

function thumbStorageKey(driveNodeId: string): string {
  return `pthumb-${driveNodeId}`;
}

export async function decryptDriveNodeToBlob(node: DriveNode): Promise<Blob | null> {
  if (!node.ivB64 || !node.fileKeyB64) return null;
  const cipher = await readEncryptedBlob(node.id, node.storageBackend);
  if (!cipher) return null;
  const plain = await decryptFileOffThread(cipher, node.ivB64, node.fileKeyB64, node.id, node.name);
  return new Blob([plain], { type: node.mimeType || 'application/octet-stream' });
}

export async function ensureEncryptedThumbnail(
  meta: PhotoMetaRecord,
  node: DriveNode,
  rawBlob?: Blob
): Promise<{ meta: PhotoMetaRecord; thumbUrl: string | null }> {
  // 1. Try existing encrypted thumbnail first
  if (meta.thumbReady && meta.thumbIvB64 && meta.thumbKeyB64) {
    try {
      const cipher = await readEncryptedBlob(thumbStorageKey(meta.driveNodeId), meta.thumbBackend);
      if (cipher) {
        const plain = await decryptFileOffThread(
          cipher,
          meta.thumbIvB64,
          meta.thumbKeyB64,
          thumbStorageKey(meta.driveNodeId),
          `thumb-${meta.name}`
        );
        const blob = new Blob([plain], { type: 'image/webp' });
        return { meta, thumbUrl: URL.createObjectURL(blob) };
      }
    } catch {
      // Fall through to regenerate
    }
  }

  try {
    const source = rawBlob ?? (await decryptDriveNodeToBlob(node));
    if (!source) return { meta, thumbUrl: null };

    const generated = await generateThumbnailBlob(source, meta.mediaKind, 320);
    if (!generated) {
      return { meta, thumbUrl: meta.mediaKind === 'image' ? URL.createObjectURL(source) : null };
    }

    const buf = await generated.blob.arrayBuffer();
    const tId = thumbStorageKey(meta.driveNodeId);
    const enc = await encryptFileOffThread(buf, tId, `thumb-${meta.name}`);
    const backend = await writeEncryptedBlob(tId, enc.ciphertext);

    const updated: PhotoMetaRecord = {
      ...meta,
      width: meta.width ?? generated.width,
      height: meta.height ?? generated.height,
      thumbIvB64: enc.ivB64,
      thumbKeyB64: enc.fileKeyB64,
      thumbBackend: backend,
      thumbReady: true,
      updatedAt: Date.now(),
    };
    await db.photoMeta.put(updated);
    return { meta: updated, thumbUrl: URL.createObjectURL(generated.blob) };
  } catch {
    return { meta, thumbUrl: null };
  }
}

/**
 * Indexes all image/video DriveNodes in the active vault/mode into photoMeta
 * without duplicating original encrypted files.
 */
export async function syncDriveMediaToPhotos(): Promise<PhotoMetaRecord[]> {
  const scopeId = getActiveVaultId();
  const [allNodes, allMeta] = await Promise.all([
    db.driveNodes.toArray(),
    db.photoMeta.toArray(),
  ]);
  const scopedNodes = filterByVault(allNodes, scopeId);
  const scopedMeta = filterByVault(allMeta, scopeId);
  const metaMap = new Map(scopedMeta.map((m) => [m.driveNodeId, m]));
  const nodeMap = new Map(scopedNodes.map((n) => [n.id, n]));

  const toAdd: PhotoMetaRecord[] = [];
  for (const node of scopedNodes) {
    if (node.type !== 'file') continue;
    const kind = isMediaMime(node.mimeType, node.name);
    if (!kind) continue;
    if (!metaMap.has(node.id)) {
      const rec: PhotoMetaRecord = {
        driveNodeId: node.id,
        name: node.name,
        mimeType: node.mimeType || (kind === 'image' ? 'image/jpeg' : 'video/webm'),
        mediaKind: kind,
        size: node.size,
        dateTaken: node.createdAt || node.updatedAt || Date.now(),
        favorite: Boolean(node.pinned),
        albumIds: [],
        captureSource: node.name.startsWith('capture-') || node.name.startsWith('video-') ? 'capture' : 'drive',
        thumbReady: false,
        updatedAt: Date.now(),
        vaultId: scopeId,
      };
      toAdd.push(rec);
      metaMap.set(node.id, rec);
    }
  }

  if (toAdd.length > 0) {
    await db.photoMeta.bulkPut(toAdd);
  }

  // Drop stale metadata records whose Drive node was trashed/deleted
  const staleIds: string[] = [];
  for (const m of scopedMeta) {
    if (!nodeMap.has(m.driveNodeId)) staleIds.push(m.driveNodeId);
  }
  if (staleIds.length > 0) {
    await db.photoMeta.bulkDelete(staleIds);
    for (const id of staleIds) {
      metaMap.delete(id);
    }
  }

  return Array.from(metaMap.values()).sort((a, b) => b.dateTaken - a.dateTaken);
}

/** Uploads a photo/video straight into encrypted Drive + EXIF/thumbnail PhotoMeta. */
export async function ingestPhotoFile(
  file: Blob,
  name: string,
  mimeType: string,
  source: 'upload' | 'capture' = 'upload',
  optionalGps?: { lat: number; lon: number }
): Promise<{ node: DriveNode; meta: PhotoMetaRecord }> {
  const scopeId = getActiveVaultId();
  const buffer = await file.arrayBuffer();
  const mediaKind = isMediaMime(mimeType, name) ?? 'image';
  const exif = mediaKind === 'image' ? parseImageExifBuffer(buffer) : {};

  const now = Date.now();
  const id = `file-${randomId(8)}`;
  const enc = await encryptFileOffThread(buffer, id, name);
  const backend = await writeEncryptedBlob(id, enc.ciphertext);

  const node: DriveNode = {
    id,
    parentId: null,
    type: 'file',
    name,
    mimeType: mimeType || (mediaKind === 'image' ? 'image/jpeg' : 'video/webm'),
    size: file.size,
    sha256: enc.sha256,
    ivB64: enc.ivB64,
    fileKeyB64: enc.fileKeyB64,
    storageBackend: backend,
    createdAt: exif.dateTaken ?? now,
    updatedAt: now,
    vaultId: scopeId,
  };

  let thumbIvB64: string | undefined;
  let thumbKeyB64: string | undefined;
  let thumbBackend: 'opfs' | 'idb' | undefined;
  let thumbReady = false;
  let width = exif.width;
  let height = exif.height;

  if (mediaKind === 'image') {
    const generated = await generateThumbnailBlob(file, 'image', 320);
    if (generated) {
      width = width ?? generated.width;
      height = height ?? generated.height;
      const tBuf = await generated.blob.arrayBuffer();
      const tId = thumbStorageKey(id);
      const tEnc = await encryptFileOffThread(tBuf, tId, `thumb-${name}`);
      thumbBackend = await writeEncryptedBlob(tId, tEnc.ciphertext);
      thumbIvB64 = tEnc.ivB64;
      thumbKeyB64 = tEnc.fileKeyB64;
      thumbReady = true;
    }
  }

  const meta: PhotoMetaRecord = {
    driveNodeId: id,
    name,
    mimeType: node.mimeType,
    mediaKind,
    size: file.size,
    dateTaken: exif.dateTaken ?? now,
    width,
    height,
    cameraMake: exif.cameraMake,
    cameraModel: exif.cameraModel,
    gpsLat: optionalGps?.lat ?? exif.gpsLat,
    gpsLon: optionalGps?.lon ?? exif.gpsLon,
    favorite: false,
    albumIds: [],
    captureSource: source,
    thumbIvB64,
    thumbKeyB64,
    thumbBackend,
    thumbReady,
    updatedAt: now,
    vaultId: scopeId,
  };

  await db.transaction('rw', [db.driveNodes, db.photoMeta], async () => {
    await db.driveNodes.put(node);
    await db.photoMeta.put(meta);
  });

  return { node, meta };
}

export async function trashPhotoAndNode(
  meta: PhotoMetaRecord,
  allDriveNodes: DriveNode[]
): Promise<void> {
  const node = allDriveNodes.find((n) => n.id === meta.driveNodeId);
  if (node) {
    await moveDriveSubtreeToTrash(node, allDriveNodes);
  }
  await db.photoMeta.delete(meta.driveNodeId);
  if (meta.thumbReady) {
    await deleteEncryptedBlob(thumbStorageKey(meta.driveNodeId), meta.thumbBackend).catch(() => undefined);
  }
}

export interface MemoryCluster {
  id: string;
  title: string;
  subtitle: string;
  items: PhotoMetaRecord[];
}

/** Computes "On This Day" memories and recent highlight reels strictly on-device. */
export function computeMemories(
  photos: PhotoMetaRecord[],
  referenceDate = new Date()
): MemoryCluster[] {
  const memories: MemoryCluster[] = [];
  const month = referenceDate.getMonth();
  const day = referenceDate.getDate();
  const year = referenceDate.getFullYear();

  // Group past-year exact month/day matches
  const byYearsAgo = new Map<number, PhotoMetaRecord[]>();
  for (const p of photos) {
    const dt = new Date(p.dateTaken);
    const diffY = year - dt.getFullYear();
    if (diffY >= 1 && dt.getMonth() === month && dt.getDate() === day) {
      const list = byYearsAgo.get(diffY) ?? [];
      list.push(p);
      byYearsAgo.set(diffY, list);
    }
  }
  for (const [yearsAgo, items] of Array.from(byYearsAgo.entries()).sort((a, b) => a[0] - b[0])) {
    memories.push({
      id: `mem-otd-${yearsAgo}`,
      title: `${yearsAgo} Year${yearsAgo === 1 ? '' : 's'} Ago Today`,
      subtitle: `${items.length} photo${items.length === 1 ? '' : 's'}`,
      items,
    });
  }

  // Favorites spotlight
  const favs = photos.filter((p) => p.favorite);
  if (favs.length > 0) {
    memories.push({
      id: 'mem-favorites',
      title: 'Starred Highlights',
      subtitle: `${favs.length} favorite${favs.length === 1 ? '' : 's'}`,
      items: favs.slice(0, 12),
    });
  }

  // Recent Captures spotlight
  const captures = photos.filter((p) => p.captureSource === 'capture');
  if (captures.length > 0) {
    memories.push({
      id: 'mem-captures',
      title: 'Recent Captures',
      subtitle: `${captures.length} shot${captures.length === 1 ? '' : 's'} from Capture`,
      items: captures.slice(0, 12),
    });
  }

  return memories;
}

export interface PlaceCluster {
  id: string;
  label: string;
  lat: number;
  lon: number;
  items: PhotoMetaRecord[];
}

/** Clusters geo-tagged photos into local buckets named with the offline city gazetteer. */
export function clusterPhotoPlaces(photos: PhotoMetaRecord[]): PlaceCluster[] {
  const buckets = new Map<string, PlaceCluster>();
  for (const p of photos) {
    if (typeof p.gpsLat !== 'number' || typeof p.gpsLon !== 'number') continue;
    const city = lookupNearestCity(p.gpsLat, p.gpsLon);
    const key = city.country ? `${city.city},${city.country}` : `${p.gpsLat.toFixed(2)},${p.gpsLon.toFixed(2)}`;
    const existing = buckets.get(key);
    if (existing) {
      existing.items.push(p);
    } else {
      buckets.set(key, {
        id: `place-${key}`,
        label: city.label,
        lat: p.gpsLat,
        lon: p.gpsLon,
        items: [p],
      });
    }
  }
  return Array.from(buckets.values()).sort((a, b) => b.items.length - a.items.length);
}

export function groupPhotosByMonth(
  photos: PhotoMetaRecord[]
): Array<{ key: string; label: string; items: PhotoMetaRecord[] }> {
  const map = new Map<string, { key: string; label: string; items: PhotoMetaRecord[] }>();
  for (const p of photos) {
    const dt = new Date(p.dateTaken);
    const key = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}`;
    const label = dt.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
    const group = map.get(key);
    if (group) group.items.push(p);
    else map.set(key, { key, label, items: [p] });
  }
  return Array.from(map.values()).sort((a, b) => b.key.localeCompare(a.key));
}

export async function createPhotoAlbum(
  title: string,
  description?: string,
  coverNodeId?: string
): Promise<PhotoAlbumRecord> {
  const now = Date.now();
  const album: PhotoAlbumRecord = {
    id: `alb-${randomId(8)}`,
    title: title.trim() || 'Untitled Album',
    description: description?.trim() || undefined,
    coverNodeId,
    kind: 'manual',
    createdAt: now,
    updatedAt: now,
    vaultId: getActiveVaultId(),
  };
  await db.photoAlbums.put(album);
  return album;
}
