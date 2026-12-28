import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  FolderPlus,
  Heart,
  Image as ImageIcon,
  Info,
  Link2,
  MapPin,
  Plus,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
  Video,
  X,
} from 'lucide-react';
import {
  Button,
  EmptyState,
  FieldLabel,
  IconButton,
  Input,
  MetaLine,
  ModalFrame,
  SegmentedControl,
} from '../../components/ui/primitives';
import { DuplicatesModal } from '../../components/photos/DuplicatesModal';
import { OfflinePlaceMap } from '../../components/photos/OfflinePlaceMap';
import { arrayBufferToBase64 } from '../../core/backupArchive';
import { db, formatBytes } from '../../core/db';
import { stripImageExifToBlob } from '../../core/exifParser';
import {
  clusterDuplicatesAndBursts,
  computeImageDHash,
  type DedupCandidate,
  type DuplicateGroup,
} from '../../core/photoDedup';
import {
  clusterPhotoPlaces,
  computeMemories,
  createPhotoAlbum,
  decryptDriveNodeToBlob,
  ensureEncryptedThumbnail,
  groupPhotosByMonth,
  ingestPhotoFile,
  syncDriveMediaToPhotos,
  trashPhotoAndNode,
} from '../../core/photosEngine';
import { recordActivity } from '../../core/activityLog';
import { createShareCapability } from '../../core/shareManager';
import { useMountedRef } from '../../core/safeAsync';
import { filterByVault, getActiveVaultId } from '../../core/vaultScope';
import type {
  DriveNode,
  HarnessPrefs,
  PhotoAlbumRecord,
  PhotoMetaRecord,
  VaultRecord,
} from '../../core/types';

type PhotosViewTab = 'timeline' | 'memories' | 'albums' | 'places' | 'favorites';

interface PhotosModuleProps {
  vault: VaultRecord | null;
  prefs: HarnessPrefs;
  onOpenDriveNode?: (nodeId: string, parentId: string | null) => void;
  onTrashChanged?: () => void;
  onBreadcrumbChange: (label: string) => void;
  onNotify: (msg: string, tone?: 'neutral' | 'ok' | 'warn' | 'err') => void;
}

export const PhotosModule: React.FC<PhotosModuleProps> = ({
  vault,
  prefs,
  onOpenDriveNode,
  onTrashChanged,
  onBreadcrumbChange,
  onNotify,
}) => {
  const mountedRef = useMountedRef();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const thumbUrlsRef = useRef<Map<string, string>>(new Map());
  const pendingThumbsRef = useRef<Set<string>>(new Set());

  const [tab, setTab] = useState<PhotosViewTab>('timeline');
  const [photos, setPhotos] = useState<PhotoMetaRecord[]>([]);
  const [driveNodes, setDriveNodes] = useState<DriveNode[]>([]);
  const [albums, setAlbums] = useState<PhotoAlbumRecord[]>([]);
  const [selectedAlbumId, setSelectedAlbumId] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [thumbUrls, setThumbUrls] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [dragOver, setDragOver] = useState(false);

  // Lightbox state
  const [lightboxId, setLightboxId] = useState<string | null>(null);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);
  const [lightboxInfoOpen, setLightboxInfoOpen] = useState(true);
  const [stripExifOnExport, setStripExifOnExport] = useState(true);

  // Create Album modal
  const [showAlbumModal, setShowAlbumModal] = useState(false);
  const [newAlbumTitle, setNewAlbumTitle] = useState('');
  const [newAlbumDesc, setNewAlbumDesc] = useState('');

  // Add-to-album picker modal
  const [showAddToAlbum, setShowAddToAlbum] = useState(false);

  // Shared album link modal
  const [shareModalText, setShareModalText] = useState<string | null>(null);

  // Offline Places map selection & Duplicates/Bursts cleanup modal
  const [selectedPlaceId, setSelectedPlaceId] = useState<string | null>(null);
  const [duplicatesOpen, setDuplicatesOpen] = useState(false);
  const [duplicatesScanning, setDuplicatesScanning] = useState(false);
  const [duplicateGroups, setDuplicateGroups] = useState<DuplicateGroup[]>([]);

  // Video playback ref & rate control
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [playbackRate, setPlaybackRate] = useState<1 | 1.5 | 2>(1);

  const loadLibrary = useCallback(async () => {
    const scopeId = getActiveVaultId();
    const [syncedPhotos, allNodes, allAlbums] = await Promise.all([
      syncDriveMediaToPhotos(),
      db.driveNodes.toArray(),
      db.photoAlbums.toArray(),
    ]);
    if (!mountedRef.current) return;
    const scopedNodes = filterByVault(allNodes, scopeId);
    const scopedAlbums = filterByVault(allAlbums, scopeId).sort((a, b) => b.updatedAt - a.updatedAt);
    setPhotos(syncedPhotos);
    setDriveNodes(scopedNodes);
    setAlbums(scopedAlbums);
    setLoading(false);

    // Lazily decrypt/generate encrypted thumbnails in small batches
    const nodeMap = new Map(scopedNodes.map((n) => [n.id, n]));
    const queue = syncedPhotos
      .filter((p) => p.mediaKind === 'image' && !thumbUrlsRef.current.has(p.driveNodeId) && !pendingThumbsRef.current.has(p.driveNodeId))
      .slice(0, 36);

    for (const item of queue) {
      const node = nodeMap.get(item.driveNodeId);
      if (!node) continue;
      pendingThumbsRef.current.add(item.driveNodeId);
      void ensureEncryptedThumbnail(item, node).then(({ thumbUrl }) => {
        pendingThumbsRef.current.delete(item.driveNodeId);
        if (!thumbUrl) return;
        if (!mountedRef.current) {
          URL.revokeObjectURL(thumbUrl);
          return;
        }
        thumbUrlsRef.current.set(item.driveNodeId, thumbUrl);
        setThumbUrls((prev) => ({ ...prev, [item.driveNodeId]: thumbUrl }));
      });
    }
  }, [mountedRef]);

  useEffect(() => {
    void loadLibrary();
    return () => {
      for (const u of thumbUrlsRef.current.values()) {
        URL.revokeObjectURL(u);
      }
      thumbUrlsRef.current.clear();
    };
  }, [loadLibrary]);

  useEffect(() => {
    const labels: Record<PhotosViewTab, string> = {
      timeline: 'Timeline',
      memories: 'Memories',
      albums: selectedAlbumId
        ? albums.find((a) => a.id === selectedAlbumId)?.title || 'Album'
        : 'Albums',
      places: 'Places',
      favorites: 'Favorites',
    };
    onBreadcrumbChange(labels[tab]);
  }, [tab, selectedAlbumId, albums, onBreadcrumbChange]);

  const memories = useMemo(() => computeMemories(photos), [photos]);
  const places = useMemo(() => clusterPhotoPlaces(photos), [photos]);
  const favorites = useMemo(() => photos.filter((p) => p.favorite), [photos]);
  const activeAlbum = useMemo(
    () => albums.find((a) => a.id === selectedAlbumId) ?? null,
    [albums, selectedAlbumId]
  );

  const visiblePhotos = useMemo(() => {
    if (tab === 'favorites') return favorites;
    if (tab === 'albums' && activeAlbum) {
      return photos.filter((p) => p.albumIds.includes(activeAlbum.id));
    }
    return photos;
  }, [tab, favorites, activeAlbum, photos]);

  const groupedTimeline = useMemo(() => groupPhotosByMonth(visiblePhotos), [visiblePhotos]);
  const nodeMap = useMemo(() => new Map(driveNodes.map((n) => [n.id, n])), [driveNodes]);

  // Lightbox full-resolution decryption
  const lightboxItem = useMemo(
    () => photos.find((p) => p.driveNodeId === lightboxId) ?? null,
    [photos, lightboxId]
  );

  useEffect(() => {
    let activeUrl: string | null = null;
    if (!lightboxId) {
      setLightboxUrl(null);
      return;
    }
    const node = nodeMap.get(lightboxId);
    if (!node) {
      setLightboxUrl(null);
      return;
    }
    void decryptDriveNodeToBlob(node).then((blob) => {
      if (!blob || !mountedRef.current) return;
      activeUrl = URL.createObjectURL(blob);
      setLightboxUrl(activeUrl);
    });
    return () => {
      if (activeUrl) URL.revokeObjectURL(activeUrl);
    };
  }, [lightboxId, nodeMap, mountedRef]);

  // Lightbox keyboard shortcuts
  useEffect(() => {
    if (!lightboxId) return;
    const onKey = (e: KeyboardEvent) => {
      const idx = visiblePhotos.findIndex((p) => p.driveNodeId === lightboxId);
      if (e.key === 'Escape') {
        setLightboxId(null);
      } else if (e.key === 'ArrowRight' && idx >= 0 && idx < visiblePhotos.length - 1) {
        setLightboxId(visiblePhotos[idx + 1].driveNodeId);
      } else if (e.key === 'ArrowLeft' && idx > 0) {
        setLightboxId(visiblePhotos[idx - 1].driveNodeId);
      } else if (e.key.toLowerCase() === 'f' && lightboxItem) {
        void handleToggleFavorite(lightboxItem);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const handleUploadFiles = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList).filter(
      (f) => f.type.startsWith('image/') || f.type.startsWith('video/')
    );
    if (files.length === 0) {
      onNotify('Select one or more image or video files.', 'warn');
      return;
    }
    setUploading(true);
    let added = 0;
    try {
      for (const file of files) {
        await ingestPhotoFile(file, file.name, file.type || 'image/jpeg', 'upload');
        added += 1;
      }
      await recordActivity({
        actorHandle: vault?.handle ?? 'local',
        action: 'photos.upload',
        targetKind: 'photo',
        targetTitle: `${added} media item${added === 1 ? '' : 's'}`,
        detail: 'Encrypted with OPFS thumbnails and on-device EXIF parse',
      });
      await loadLibrary();
      onNotify(`Encrypted & added ${added} photo${added === 1 ? '' : 's'} to timeline.`, 'ok');
    } catch {
      onNotify('Failed to encrypt one or more media files.', 'err');
    } finally {
      if (mountedRef.current) setUploading(false);
    }
  };

  const handleToggleFavorite = async (item: PhotoMetaRecord) => {
    const next: PhotoMetaRecord = { ...item, favorite: !item.favorite, updatedAt: Date.now() };
    await db.photoMeta.put(next);
    setPhotos((prev) => prev.map((p) => (p.driveNodeId === item.driveNodeId ? next : p)));
  };

  const handleBatchFavorite = async (fav: boolean) => {
    const updates = photos
      .filter((p) => selectedIds.has(p.driveNodeId))
      .map((p) => ({ ...p, favorite: fav, updatedAt: Date.now() }));
    if (updates.length === 0) return;
    await db.photoMeta.bulkPut(updates);
    setSelectedIds(new Set());
    await loadLibrary();
    onNotify(`${fav ? 'Favorited' : 'Unfavorited'} ${updates.length} item(s).`, 'ok');
  };

  const handleBatchTrash = async () => {
    const targets = photos.filter((p) => selectedIds.has(p.driveNodeId));
    if (targets.length === 0) return;
    for (const target of targets) {
      await trashPhotoAndNode(target, driveNodes);
    }
    setSelectedIds(new Set());
    if (lightboxId && targets.some((t) => t.driveNodeId === lightboxId)) {
      setLightboxId(null);
    }
    onTrashChanged?.();
    await loadLibrary();
    onNotify(`Moved ${targets.length} item(s) to 30-day Trash.`, 'neutral');
  };

  const handleDownloadPhoto = async (item: PhotoMetaRecord, stripExif: boolean) => {
    const node = nodeMap.get(item.driveNodeId);
    if (!node) return;
    try {
      const raw = await decryptDriveNodeToBlob(node);
      if (!raw) throw new Error('Missing encrypted blob');
      let outBlob = raw;
      if (stripExif && item.mediaKind === 'image') {
        const mime =
          item.mimeType === 'image/png'
            ? 'image/png'
            : item.mimeType === 'image/webp'
              ? 'image/webp'
              : 'image/jpeg';
        outBlob = await stripImageExifToBlob(raw, mime);
      }
      const url = URL.createObjectURL(outBlob);
      const a = document.createElement('a');
      a.href = url;
      a.download = stripExif && item.mediaKind === 'image' ? `clean-${item.name}` : item.name;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      onNotify(
        stripExif && item.mediaKind === 'image'
          ? `Downloaded ${item.name} with EXIF/GPS stripped.`
          : `Downloaded ${item.name}.`,
        'ok'
      );
    } catch {
      onNotify('Could not decrypt media for download.', 'err');
    }
  };

  const handleCreateAlbum = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newAlbumTitle.trim()) return;
    const cover = Array.from(selectedIds)[0] ?? photos[0]?.driveNodeId;
    const alb = await createPhotoAlbum(newAlbumTitle, newAlbumDesc, cover);
    if (selectedIds.size > 0) {
      const targets = photos.filter((p) => selectedIds.has(p.driveNodeId));
      await db.photoMeta.bulkPut(
        targets.map((p) => ({
          ...p,
          albumIds: Array.from(new Set([...p.albumIds, alb.id])),
          updatedAt: Date.now(),
        }))
      );
      setSelectedIds(new Set());
    }
    setNewAlbumTitle('');
    setNewAlbumDesc('');
    setShowAlbumModal(false);
    await loadLibrary();
    onNotify(`Created album "${alb.title}".`, 'ok');
  };

  const handleAssignToAlbum = async (albumId: string) => {
    const targets = photos.filter((p) => selectedIds.has(p.driveNodeId));
    if (targets.length === 0) return;
    await db.photoMeta.bulkPut(
      targets.map((p) => ({
        ...p,
        albumIds: Array.from(new Set([...p.albumIds, albumId])),
        updatedAt: Date.now(),
      }))
    );
    setShowAddToAlbum(false);
    setSelectedIds(new Set());
    await loadLibrary();
    onNotify(`Added ${targets.length} item(s) to album.`, 'ok');
  };

  const handleShareAlbumLink = async (album: PhotoAlbumRecord) => {
    const items = photos.filter((p) => p.albumIds.includes(album.id));
    const manifest = JSON.stringify({
      app: 'afno-album',
      version: 1,
      title: album.title,
      count: items.length,
      items: items.map((i) => ({ name: i.name, dateTaken: i.dateTaken, mediaKind: i.mediaKind })),
      createdAt: Date.now(),
    });
    try {
      const keyBytes = crypto.getRandomValues(new Uint8Array(32));
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const key = await crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['encrypt']);
      const encoded = new TextEncoder().encode(manifest);
      const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoded);
      const keyFrag = encodeURIComponent(arrayBufferToBase64(keyBytes));
      const baseOrigin = typeof window !== 'undefined' ? window.location.origin : 'https://afno.me';
      const url = `${baseOrigin}/#album=${encodeURIComponent(album.id)}&key=${keyFrag}`;
      const share = await createShareCapability({
        resourceKind: 'drive',
        resourceId: album.id,
        resourceTitle: `Album: ${album.title}`,
        role: 'view',
        ttl: '7d',
        url,
        ivB64: arrayBufferToBase64(iv),
        ciphertextB64: arrayBufferToBase64(cipher),
        name: `${album.title}.album.json`,
        mimeType: 'application/json',
        size: encoded.byteLength,
        byoServer: prefs.byoServer,
        actorHandle: vault?.handle,
      });
      await db.photoAlbums.update(album.id, {
        kind: 'shared',
        shareUrl: share.url,
        expiresAt: share.expiresAt,
        updatedAt: Date.now(),
      });
      setShareModalText(share.url);
      await loadLibrary();
      onNotify('Created 7-day encrypted #key album link.', 'ok');
    } catch {
      onNotify('Could not create encrypted album share link.', 'err');
    }
  };

  const toggleSelect = (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const totalBytes = useMemo(() => photos.reduce((s, p) => s + (p.size || 0), 0), [photos]);

  const renderTile = (item: PhotoMetaRecord) => {
    const selected = selectedIds.has(item.driveNodeId);
    const thumb = thumbUrls[item.driveNodeId];
    return (
      <div
        key={item.driveNodeId}
        role="button"
        tabIndex={0}
        onClick={() => setLightboxId(item.driveNodeId)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') setLightboxId(item.driveNodeId);
        }}
        className="group relative aspect-square cursor-pointer overflow-hidden rounded-[6px] border transition-colors"
        style={{
          backgroundColor: 'var(--bg-rail)',
          borderColor: selected ? 'var(--accent)' : 'var(--border-hairline)',
        }}
      >
        {thumb ? (
          <img
            src={thumb}
            alt={item.name}
            loading="lazy"
            className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.02]"
          />
        ) : (
          <div className="flex h-full w-full flex-col items-center justify-center gap-1.5 px-2 text-center">
            {item.mediaKind === 'video' ? (
              <Video className="h-5 w-5" strokeWidth={1.5} style={{ color: 'var(--text-faint)' }} />
            ) : (
              <ImageIcon className="h-5 w-5" strokeWidth={1.5} style={{ color: 'var(--text-faint)' }} />
            )}
            <span className="max-w-full truncate text-[10.5px]" style={{ color: 'var(--text-faint)' }}>
              {item.name}
            </span>
          </div>
        )}

        {/* Hover/Selection Controls */}
        <button
          type="button"
          onClick={(e) => toggleSelect(item.driveNodeId, e)}
          aria-label={`Select ${item.name}`}
          className={`absolute left-1.5 top-1.5 flex h-5 w-5 items-center justify-center rounded-[4px] border transition-opacity ${
            selected ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
          }`}
          style={{
            backgroundColor: selected ? 'var(--accent)' : 'rgba(15,17,22,0.72)',
            borderColor: selected ? 'var(--accent)' : 'rgba(255,255,255,0.35)',
            color: '#fff',
          }}
        >
          {selected && <Check className="h-3 w-3" strokeWidth={2} />}
        </button>

        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            void handleToggleFavorite(item);
          }}
          aria-label={item.favorite ? 'Remove favorite' : 'Mark favorite'}
          className={`absolute right-1.5 top-1.5 flex h-5 w-5 items-center justify-center rounded-[4px] transition-opacity ${
            item.favorite ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
          }`}
          style={{
            backgroundColor: 'rgba(15,17,22,0.72)',
            color: item.favorite ? '#f43f5e' : '#e5e7eb',
          }}
        >
          <Heart className="h-3 w-3" strokeWidth={1.6} fill={item.favorite ? 'currentColor' : 'none'} />
        </button>

        <div
          className="pointer-events-none absolute inset-x-0 bottom-0 flex items-center justify-between px-2 py-1 text-[10px] opacity-0 transition-opacity group-hover:opacity-100"
          style={{
            background: 'linear-gradient(to top, rgba(10,12,16,0.82), transparent)',
            color: '#f3f4f6',
          }}
        >
          <span className="font-mono-tabular">
            {new Date(item.dateTaken).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}
          </span>
          {item.mediaKind === 'video' && <span>VIDEO</span>}
          {typeof item.gpsLat === 'number' && <MapPin className="h-2.5 w-2.5" strokeWidth={1.5} />}
        </div>
      </div>
    );
  };

  return (
    <div
      className="flex h-full w-full flex-col overflow-hidden"
      style={{ backgroundColor: 'var(--bg-canvas)' }}
      onDragOver={(e) => {
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragOver(false);
        if (e.dataTransfer.files?.length) void handleUploadFiles(e.dataTransfer.files);
      }}
    >
      {/* Top Toolbar */}
      <div
        className="flex flex-wrap items-center justify-between gap-3 border-b px-5 py-3"
        style={{ borderColor: 'var(--border-hairline)' }}
      >
        <div className="flex flex-wrap items-center gap-3">
          <SegmentedControl<PhotosViewTab>
            ariaLabel="Photos section"
            value={tab}
            onChange={(next) => {
              setTab(next);
              if (next !== 'albums') setSelectedAlbumId(null);
            }}
            options={[
              { value: 'timeline', label: 'Timeline' },
              { value: 'memories', label: 'Memories' },
              { value: 'albums', label: 'Albums' },
              { value: 'places', label: 'Places' },
              { value: 'favorites', label: 'Favorites' },
            ]}
          />
          <MetaLine
            mono
            items={[
              `${photos.length} item${photos.length === 1 ? '' : 's'}`,
              formatBytes(totalBytes),
              'E2EE OPFS',
            ]}
          />
        </div>

        <div className="flex items-center gap-2">
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*,video/*"
            multiple
            className="hidden"
            onChange={(e) => {
              if (e.target.files?.length) void handleUploadFiles(e.target.files);
              e.target.value = '';
            }}
          />
          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              setDuplicatesOpen(true);
              setDuplicatesScanning(true);
              void (async () => {
                try {
                  const candidates: DedupCandidate[] = [];
                  for (const p of photos) {
                    const node = nodeMap.get(p.driveNodeId);
                    let dHash: string | undefined;
                    if (p.mediaKind === 'image' && thumbUrls[p.driveNodeId]) {
                      dHash = await computeImageDHash(thumbUrls[p.driveNodeId]);
                    }
                    candidates.push({
                      id: p.driveNodeId,
                      sha256: node?.sha256 || '',
                      sizeBytes: p.size,
                      width: p.width,
                      height: p.height,
                      dHash,
                      takenAt: p.dateTaken,
                      name: p.name,
                    });
                  }
                  setDuplicateGroups(clusterDuplicatesAndBursts(candidates));
                } finally {
                  setDuplicatesScanning(false);
                }
              })();
            }}
          >
            <Copy className="h-3.5 w-3.5" strokeWidth={1.5} />
            Duplicates
          </Button>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => setShowAlbumModal(true)}
          >
            <FolderPlus className="h-3.5 w-3.5" strokeWidth={1.5} />
            New Album
          </Button>
          <Button
            variant="accent"
            size="sm"
            disabled={uploading}
            onClick={() => fileInputRef.current?.click()}
          >
            <Upload className="h-3.5 w-3.5" strokeWidth={1.5} />
            {uploading ? 'Encrypting…' : 'Add Photos'}
          </Button>
        </div>
      </div>

      {/* Batch Action Bar */}
      {selectedIds.size > 0 && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 border-b px-5 py-2 text-xs"
          style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-rail)' }}
        >
          <span className="font-mono-tabular font-medium">
            {selectedIds.size} selected
          </span>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button variant="secondary" size="xs" onClick={() => void handleBatchFavorite(true)}>
              <Heart className="h-3 w-3" strokeWidth={1.5} />
              Favorite
            </Button>
            <Button variant="secondary" size="xs" onClick={() => setShowAddToAlbum(true)}>
              <Plus className="h-3 w-3" strokeWidth={1.5} />
              Add to Album
            </Button>
            <Button variant="danger" size="xs" onClick={() => void handleBatchTrash()}>
              <Trash2 className="h-3 w-3" strokeWidth={1.5} />
              Trash
            </Button>
            <Button variant="ghost" size="xs" onClick={() => setSelectedIds(new Set())}>
              Clear
            </Button>
          </div>
        </div>
      )}

      {/* Main Content Area */}
      <div
        className={`relative min-h-0 flex-1 overflow-y-auto px-5 py-5 ${
          dragOver ? 'ring-2 ring-inset ring-[var(--accent)]' : ''
        }`}
      >
        {loading ? (
          <p className="py-12 text-center text-xs" style={{ color: 'var(--text-faint)' }}>
            Decrypting photo index…
          </p>
        ) : photos.length === 0 && tab !== 'albums' ? (
          <EmptyState
            icon={<ImageIcon className="h-4 w-4" strokeWidth={1.5} />}
            title="No encrypted photos yet"
            description="Drop images or videos here, click Add Photos, or save shots directly from Afno Capture. Existing Drive images appear automatically without duplicating storage."
            action={
              <Button variant="accent" size="sm" onClick={() => fileInputRef.current?.click()}>
                <Upload className="h-3.5 w-3.5" strokeWidth={1.5} />
                Upload Photos
              </Button>
            }
          />
        ) : tab === 'memories' ? (
          <div className="space-y-7">
            {memories.length === 0 ? (
              <EmptyState
                icon={<Sparkles className="h-4 w-4" strokeWidth={1.5} />}
                title="Memories appear as your library grows"
                description="On This Day highlights, starred moments, and Capture reels are computed strictly on-device from your encrypted EXIF dates."
              />
            ) : (
              memories.map((mem) => (
                <section key={mem.id} className="space-y-3">
                  <div className="flex items-baseline justify-between gap-2">
                    <h3 className="text-[14px] font-semibold tracking-[-0.015em]">{mem.title}</h3>
                    <span className="font-mono-tabular text-[11px]" style={{ color: 'var(--text-faint)' }}>
                      {mem.subtitle}
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6">
                    {mem.items.map(renderTile)}
                  </div>
                </section>
              ))
            )}
          </div>
        ) : tab === 'places' ? (
          <div className="space-y-6">
            {places.length === 0 ? (
              <EmptyState
                icon={<MapPin className="h-4 w-4" strokeWidth={1.5} />}
                title="No geo-tagged photos found"
                description="GPS coordinates are parsed purely on-device from JPEG EXIF headers or Afno Capture — zero external map tracking."
              />
            ) : (
              <>
                <OfflinePlaceMap
                  pins={places.map((c) => ({
                    id: c.id,
                    label: c.label,
                    lat: c.lat,
                    lon: c.lon,
                    count: c.items.length,
                  }))}
                  selectedPlaceId={selectedPlaceId}
                  onSelectPlace={(id) => setSelectedPlaceId((cur) => (cur === id ? null : id))}
                />
                {(selectedPlaceId ? places.filter((p) => p.id === selectedPlaceId) : places).map((cluster) => (
                  <section key={cluster.id} className="space-y-3">
                    <div className="flex items-baseline justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <MapPin className="h-3.5 w-3.5" strokeWidth={1.5} style={{ color: 'var(--accent)' }} />
                        <h3 className="text-[13px] font-semibold">{cluster.label}</h3>
                      </div>
                      <span className="font-mono-tabular text-[11px]" style={{ color: 'var(--text-faint)' }}>
                        {cluster.items.length} item{cluster.items.length === 1 ? '' : 's'}
                      </span>
                    </div>
                    <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 md:grid-cols-6">
                      {cluster.items.map(renderTile)}
                    </div>
                  </section>
                ))}
              </>
            )}
          </div>
        ) : tab === 'albums' && !activeAlbum ? (
          albums.length === 0 ? (
            <EmptyState
              icon={<FolderPlus className="h-4 w-4" strokeWidth={1.5} />}
              title="No albums yet"
              description="Group encrypted photos into albums and generate expiring #key shared album links."
              action={
                <Button variant="primary" size="sm" onClick={() => setShowAlbumModal(true)}>
                  <Plus className="h-3.5 w-3.5" strokeWidth={1.5} />
                  Create Album
                </Button>
              }
            />
          ) : (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {albums.map((alb) => {
                const count = photos.filter((p) => p.albumIds.includes(alb.id)).length;
                const coverUrl = alb.coverNodeId ? thumbUrls[alb.coverNodeId] : undefined;
                return (
                  <div
                    key={alb.id}
                    className="overflow-hidden rounded-[8px] border transition-colors hover:border-[var(--border-strong)]"
                    style={{
                      borderColor: 'var(--border-hairline)',
                      backgroundColor: 'var(--bg-rail)',
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => setSelectedAlbumId(alb.id)}
                      className="block w-full text-left"
                    >
                      <div
                        className="flex aspect-[16/9] w-full items-center justify-center overflow-hidden border-b"
                        style={{
                          borderColor: 'var(--border-hairline)',
                          backgroundColor: 'var(--bg-canvas)',
                        }}
                      >
                        {coverUrl ? (
                          <img src={coverUrl} alt={alb.title} className="h-full w-full object-cover" />
                        ) : (
                          <ImageIcon className="h-6 w-6" strokeWidth={1.5} style={{ color: 'var(--text-faint)' }} />
                        )}
                      </div>
                      <div className="p-3">
                        <p className="truncate text-[13px] font-semibold">{alb.title}</p>
                        <MetaLine
                          mono
                          className="mt-0.5"
                          items={[
                            `${count} item${count === 1 ? '' : 's'}`,
                            alb.kind === 'shared' ? 'Shared link' : 'Private',
                          ]}
                        />
                      </div>
                    </button>
                    <div
                      className="flex items-center justify-end gap-1 border-t px-2.5 py-1.5"
                      style={{ borderColor: 'var(--border-hairline)' }}
                    >
                      <Button variant="ghost" size="xs" onClick={() => void handleShareAlbumLink(alb)}>
                        <Link2 className="h-3 w-3" strokeWidth={1.5} />
                        Share
                      </Button>
                      <IconButton
                        size="xs"
                        aria-label={`Delete album ${alb.title}`}
                        onClick={async () => {
                          await db.photoAlbums.delete(alb.id);
                          await loadLibrary();
                          onNotify(`Deleted album "${alb.title}".`, 'neutral');
                        }}
                      >
                        <Trash2 className="h-3 w-3" strokeWidth={1.5} />
                      </IconButton>
                    </div>
                  </div>
                );
              })}
            </div>
          )
        ) : (
          <div className="space-y-6">
            {tab === 'albums' && activeAlbum && (
              <div className="flex flex-wrap items-center justify-between gap-2 pb-1">
                <div className="flex items-center gap-2">
                  <Button variant="ghost" size="xs" onClick={() => setSelectedAlbumId(null)}>
                    <ChevronLeft className="h-3.5 w-3.5" strokeWidth={1.5} />
                    All Albums
                  </Button>
                  <h3 className="text-[14px] font-semibold">{activeAlbum.title}</h3>
                </div>
                <Button variant="secondary" size="xs" onClick={() => void handleShareAlbumLink(activeAlbum)}>
                  <Link2 className="h-3 w-3" strokeWidth={1.5} />
                  Create 72h Share Link
                </Button>
              </div>
            )}

            {/* Quick-jump Month Scrubber */}
            {groupedTimeline.length > 1 && (
              <div className="flex flex-wrap items-center gap-1.5 pb-1">
                {groupedTimeline.map((g) => (
                  <button
                    key={g.key}
                    type="button"
                    onClick={() => {
                      document.getElementById(`photos-month-${g.key}`)?.scrollIntoView({ behavior: 'smooth' });
                    }}
                    className="rounded-[4px] border px-2 py-0.5 font-mono-tabular text-[10.5px] transition-colors hover:bg-[var(--bg-hover)]"
                    style={{
                      borderColor: 'var(--border-hairline)',
                      color: 'var(--text-muted)',
                    }}
                  >
                    {g.label}
                  </button>
                ))}
              </div>
            )}

            {groupedTimeline.length === 0 ? (
              <EmptyState
                icon={<ImageIcon className="h-4 w-4" strokeWidth={1.5} />}
                title={tab === 'favorites' ? 'No starred favorites yet' : 'This album is empty'}
                description="Use the heart icon or multi-select toolbar to organize your encrypted library."
              />
            ) : (
              groupedTimeline.map((group) => (
                <section key={group.key} id={`photos-month-${group.key}`} className="space-y-2.5">
                  <div
                    className="sticky top-0 z-10 flex items-baseline justify-between border-b py-1.5"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      borderColor: 'var(--border-hairline)',
                    }}
                  >
                    <h3 className="text-[13px] font-semibold tracking-[-0.01em]">{group.label}</h3>
                    <span className="font-mono-tabular text-[11px]" style={{ color: 'var(--text-faint)' }}>
                      {group.items.length}
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6">
                    {group.items.map(renderTile)}
                  </div>
                </section>
              ))
            )}
          </div>
        )}
      </div>

      {/* Fullscreen Lightbox */}
      {lightboxItem && (
        <div
          className="fixed inset-0 z-50 flex"
          style={{ backgroundColor: 'rgba(6, 7, 10, 0.96)', color: '#f3f4f6' }}
        >
          <div className="relative flex min-w-0 flex-1 flex-col">
            <div className="flex items-center justify-between px-4 py-3">
              <div className="min-w-0">
                <p className="truncate text-xs font-medium">{lightboxItem.name}</p>
                <p className="font-mono-tabular text-[10.5px] text-neutral-400">
                  {new Date(lightboxItem.dateTaken).toLocaleString()} · {formatBytes(lightboxItem.size)}
                </p>
              </div>
              <div className="flex items-center gap-1.5">
                <IconButton
                  size="xs"
                  aria-label="Toggle favorite"
                  onClick={() => void handleToggleFavorite(lightboxItem)}
                >
                  <Heart
                    className="h-4 w-4"
                    strokeWidth={1.5}
                    fill={lightboxItem.favorite ? '#f43f5e' : 'none'}
                    style={lightboxItem.favorite ? { color: '#f43f5e' } : { color: '#e5e7eb' }}
                  />
                </IconButton>
                <IconButton
                  size="xs"
                  aria-label="Download media"
                  onClick={() => void handleDownloadPhoto(lightboxItem, stripExifOnExport)}
                >
                  <Download className="h-4 w-4 text-neutral-200" strokeWidth={1.5} />
                </IconButton>
                <IconButton
                  size="xs"
                  aria-label="Toggle metadata inspector"
                  onClick={() => setLightboxInfoOpen((o) => !o)}
                >
                  <Info className="h-4 w-4 text-neutral-200" strokeWidth={1.5} />
                </IconButton>
                <IconButton
                  size="xs"
                  aria-label="Close lightbox"
                  onClick={() => setLightboxId(null)}
                >
                  <X className="h-4 w-4 text-neutral-200" strokeWidth={1.5} />
                </IconButton>
              </div>
            </div>

            <div className="relative flex min-h-0 flex-1 items-center justify-center p-4">
              {lightboxUrl ? (
                lightboxItem.mediaKind === 'video' ? (
                  <div className="flex max-h-full w-full max-w-4xl flex-col items-center gap-2">
                    <video
                      ref={videoRef}
                      src={lightboxUrl}
                      controls
                      onLoadedMetadata={(e) => {
                        e.currentTarget.playbackRate = playbackRate;
                      }}
                      className="max-h-[75vh] w-full rounded-[6px] bg-black"
                    />
                    <div className="flex items-center gap-1.5 text-[11px] text-neutral-300">
                      <button
                        type="button"
                        onClick={() => {
                          if (videoRef.current) videoRef.current.currentTime = Math.max(0, videoRef.current.currentTime - 5);
                        }}
                        className="rounded border border-white/15 px-2 py-0.5 hover:bg-white/10"
                      >
                        −5s
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          if (videoRef.current) videoRef.current.currentTime += 5;
                        }}
                        className="rounded border border-white/15 px-2 py-0.5 hover:bg-white/10"
                      >
                        +5s
                      </button>
                      {([1, 1.5, 2] as const).map((r) => (
                        <button
                          key={r}
                          type="button"
                          onClick={() => {
                            setPlaybackRate(r);
                            if (videoRef.current) videoRef.current.playbackRate = r;
                          }}
                          className={`rounded border px-2 py-0.5 font-mono-tabular ${
                            playbackRate === r ? 'border-white/50 bg-white/20 text-white' : 'border-white/15 hover:bg-white/10'
                          }`}
                        >
                          {r}×
                        </button>
                      ))}
                    </div>
                  </div>
                ) : (
                  <img
                    src={lightboxUrl}
                    alt={lightboxItem.name}
                    className="max-h-full max-w-full rounded-[6px] object-contain"
                  />
                )
              ) : (
                <p className="text-xs text-neutral-400">Decrypting full-resolution media…</p>
              )}

              {visiblePhotos.findIndex((p) => p.driveNodeId === lightboxItem.driveNodeId) > 0 && (
                <button
                  type="button"
                  aria-label="Previous photo"
                  onClick={() => {
                    const idx = visiblePhotos.findIndex((p) => p.driveNodeId === lightboxItem.driveNodeId);
                    if (idx > 0) setLightboxId(visiblePhotos[idx - 1].driveNodeId);
                  }}
                  className="absolute left-3 rounded-full bg-black/50 p-2 text-white hover:bg-black/80"
                >
                  <ChevronLeft className="h-5 w-5" strokeWidth={1.5} />
                </button>
              )}
              {visiblePhotos.findIndex((p) => p.driveNodeId === lightboxItem.driveNodeId) <
                visiblePhotos.length - 1 && (
                <button
                  type="button"
                  aria-label="Next photo"
                  onClick={() => {
                    const idx = visiblePhotos.findIndex((p) => p.driveNodeId === lightboxItem.driveNodeId);
                    if (idx < visiblePhotos.length - 1) setLightboxId(visiblePhotos[idx + 1].driveNodeId);
                  }}
                  className="absolute right-3 rounded-full bg-black/50 p-2 text-white hover:bg-black/80"
                >
                  <ChevronRight className="h-5 w-5" strokeWidth={1.5} />
                </button>
              )}
            </div>
          </div>

          {lightboxInfoOpen && (
            <aside
              className="nw-safe-bottom fixed inset-x-0 bottom-0 z-20 flex max-h-[65dvh] flex-col overflow-y-auto rounded-t-2xl border-t p-4 text-xs sm:static sm:z-auto sm:max-h-none sm:w-[280px] sm:shrink-0 sm:rounded-none sm:border-l sm:border-t-0"
              style={{ borderColor: 'rgba(255,255,255,0.14)', backgroundColor: '#111318' }}
            >
              <div className="flex items-center justify-between">
                <h4 className="text-[12.5px] font-semibold">Encrypted Media Details</h4>
                <button
                  type="button"
                  onClick={() => setLightboxInfoOpen(false)}
                  aria-label="Close media details"
                  className="rounded px-2 py-1 text-xs text-neutral-400 hover:text-white sm:hidden"
                >
                  Close
                </button>
              </div>
              <dl className="mt-4 space-y-3 text-[11.5px]">
                <div>
                  <dt className="text-neutral-500">Source</dt>
                  <dd className="mt-0.5 capitalize">{lightboxItem.captureSource}</dd>
                </div>
                <div>
                  <dt className="text-neutral-500">Dimensions</dt>
                  <dd className="font-mono-tabular mt-0.5">
                    {lightboxItem.width && lightboxItem.height
                      ? `${lightboxItem.width} × ${lightboxItem.height}`
                      : '—'}
                  </dd>
                </div>
                {(lightboxItem.cameraMake || lightboxItem.cameraModel) && (
                  <div>
                    <dt className="text-neutral-500">Camera</dt>
                    <dd className="mt-0.5">
                      {[lightboxItem.cameraMake, lightboxItem.cameraModel].filter(Boolean).join(' ')}
                    </dd>
                  </div>
                )}
                {typeof lightboxItem.gpsLat === 'number' && typeof lightboxItem.gpsLon === 'number' && (
                  <div>
                    <dt className="text-neutral-500">Coordinates (on-device)</dt>
                    <dd className="font-mono-tabular mt-0.5">
                      {lightboxItem.gpsLat.toFixed(5)}, {lightboxItem.gpsLon.toFixed(5)}
                    </dd>
                  </div>
                )}
                <div>
                  <dt className="text-neutral-500">Privacy</dt>
                  <dd className="mt-1 inline-flex items-center gap-1.5 text-emerald-400">
                    <ShieldCheck className="h-3.5 w-3.5" strokeWidth={1.5} />
                    AES-256-GCM at rest
                  </dd>
                </div>
              </dl>

              {lightboxItem.mediaKind === 'image' && (
                <label className="mt-5 flex cursor-pointer items-center gap-2 border-t border-white/10 pt-4 text-[11.5px] text-neutral-300">
                  <input
                    type="checkbox"
                    checked={stripExifOnExport}
                    onChange={(e) => setStripExifOnExport(e.target.checked)}
                    className="h-3.5 w-3.5"
                  />
                  Strip EXIF / GPS on download
                </label>
              )}

              <div className="mt-auto space-y-2 pt-4">
                {onOpenDriveNode && (
                  <Button
                    variant="secondary"
                    size="sm"
                    fullWidth
                    onClick={() => {
                      const n = nodeMap.get(lightboxItem.driveNodeId);
                      setLightboxId(null);
                      if (n) onOpenDriveNode(n.id, n.parentId);
                    }}
                  >
                    Open in Drive
                  </Button>
                )}
                <Button
                  variant="danger"
                  size="sm"
                  fullWidth
                  onClick={async () => {
                    await trashPhotoAndNode(lightboxItem, driveNodes);
                    setLightboxId(null);
                    onTrashChanged?.();
                    await loadLibrary();
                    onNotify('Moved photo to 30-day Trash.', 'neutral');
                  }}
                >
                  <Trash2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                  Move to Trash
                </Button>
              </div>
            </aside>
          )}
        </div>
      )}

      {/* Create Album Modal */}
      <ModalFrame
        open={showAlbumModal}
        onClose={() => setShowAlbumModal(false)}
        ariaLabel="Create photo album"
        maxWidthClass="max-w-sm"
      >
        <form onSubmit={(e) => void handleCreateAlbum(e)} className="space-y-4 p-5">
          <div className="flex items-center justify-between">
            <h3 className="text-[14px] font-semibold">Create Album</h3>
            <IconButton size="xs" aria-label="Close" onClick={() => setShowAlbumModal(false)}>
              <X className="h-3.5 w-3.5" strokeWidth={1.5} />
            </IconButton>
          </div>
          <FieldLabel label="Album title">
            <Input
              value={newAlbumTitle}
              onChange={(e) => setNewAlbumTitle(e.target.value)}
              placeholder="e.g. Pokhara Trip, Receipts"
              autoFocus
            />
          </FieldLabel>
          <FieldLabel label="Description" hint="Optional">
            <Input
              value={newAlbumDesc}
              onChange={(e) => setNewAlbumDesc(e.target.value)}
              placeholder="Private notes"
            />
          </FieldLabel>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => setShowAlbumModal(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" size="sm">
              Create
            </Button>
          </div>
        </form>
      </ModalFrame>

      {/* Add to Album Modal */}
      <ModalFrame
        open={showAddToAlbum}
        onClose={() => setShowAddToAlbum(false)}
        ariaLabel="Add selected photos to album"
        maxWidthClass="max-w-sm"
      >
        <div className="space-y-3 p-5">
          <div className="flex items-center justify-between">
            <h3 className="text-[14px] font-semibold">Add to Album</h3>
            <IconButton size="xs" aria-label="Close" onClick={() => setShowAddToAlbum(false)}>
              <X className="h-3.5 w-3.5" strokeWidth={1.5} />
            </IconButton>
          </div>
          {albums.length === 0 ? (
            <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
              Create an album first to organize selected media.
            </p>
          ) : (
            <div className="divide-y rounded-[6px] border" style={{ borderColor: 'var(--border-hairline)' }}>
              {albums.map((a) => (
                <button
                  key={a.id}
                  type="button"
                  onClick={() => void handleAssignToAlbum(a.id)}
                  className="flex w-full items-center justify-between px-3 py-2 text-left text-xs hover:bg-[var(--bg-hover)]"
                >
                  <span className="font-medium">{a.title}</span>
                  <Plus className="h-3.5 w-3.5" strokeWidth={1.5} style={{ color: 'var(--text-faint)' }} />
                </button>
              ))}
            </div>
          )}
        </div>
      </ModalFrame>

      {/* Shared Album Link Modal */}
      <ModalFrame
        open={Boolean(shareModalText)}
        onClose={() => setShareModalText(null)}
        ariaLabel="Encrypted album share link"
        maxWidthClass="max-w-md"
      >
        <div className="space-y-3 p-5">
          <div className="flex items-center justify-between">
            <h3 className="text-[14px] font-semibold">72h Encrypted Album Link</h3>
            <IconButton size="xs" aria-label="Close" onClick={() => setShareModalText(null)}>
              <X className="h-3.5 w-3.5" strokeWidth={1.5} />
            </IconButton>
          </div>
          <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
            Decryption key remains strictly inside the URL #fragment and never touches the server.
          </p>
          <Input readOnly mono value={shareModalText ?? ''} />
          <div className="flex justify-end gap-2">
            <Button
              variant="primary"
              size="sm"
              onClick={() => {
                if (shareModalText) {
                  void navigator.clipboard?.writeText(shareModalText).then(
                    () => onNotify('Copied encrypted album link.', 'ok'),
                    () => onNotify('Select and copy the link manually.', 'warn')
                  );
                }
              }}
            >
              Copy Link
            </Button>
          </div>
        </div>
      </ModalFrame>
      <DuplicatesModal
        open={duplicatesOpen}
        groups={duplicateGroups}
        scanning={duplicatesScanning}
        onClose={() => setDuplicatesOpen(false)}
        onTrashExtras={async (trashIds) => {
          const targets = photos.filter((p) => trashIds.includes(p.driveNodeId));
          for (const t of targets) {
            await trashPhotoAndNode(t, driveNodes);
          }
          await loadLibrary();
          onTrashChanged?.();
          setDuplicatesOpen(false);
          onNotify(`Moved ${targets.length} duplicate/burst item${targets.length === 1 ? '' : 's'} to Trash.`, 'ok');
        }}
      />
    </div>
  );
};
