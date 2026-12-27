import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronRight,
  Copy,
  Download,
  Eye,
  File,
  Folder,
  FolderInput,
  FolderPlus,
  HardDrive,
  LayoutGrid,
  List,
  Pencil,
  Pin,
  Search,
  Send,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { randomId } from '../../core/crypto';
import { db, formatBytes, formatRelativeTime } from '../../core/db';
import { classifyDrivePreview, type DrivePreviewKind } from '../../core/exportHelpers';
import {
  readDecryptedDriveFile,
  renameEncryptedDriveFile,
  saveBlobToEncryptedDrive,
} from '../../core/nativeApis';
import { recordRecentItem } from '../../core/recentItems';
import { safeDbQuery, useMountedRef } from '../../core/safeAsync';
import { moveDriveSubtreeToTrash, restoreTrashItem } from '../../core/trash';
import type {
  ActiveTransfer,
  DriveNode,
  HarnessPrefs,
} from '../../core/types';
import {
  CHUNK_SIZE,
  createDriveP2PChannel,
  type DriveP2PChannel,
} from '../../transport/driveTransfer';
import { ProgressArc, StatusMark } from '../../components/ui/marks';
import {
  Button,
  EmptyState,
  IconButton,
  Input,
  MetaLine,
  ModalFrame,
  SegmentedControl,
} from '../../components/ui/primitives';
import { MountedFoldersView } from './MountedFoldersView';

interface DriveModuleProps {
  prefs: HarnessPrefs;
  initialTarget?: { nodeId: string; parentId: string | null } | null;
  onConsumeInitialTarget?: () => void;
  createFolderSignal?: number;
  mountFolderSignal?: number;
  onUpdatePrefs?: (patch: Partial<HarnessPrefs>) => void;
  onTrashChanged: () => void;
  onBreadcrumbChange: (label: string) => void;
  onNotify: (
    msg: string,
    tone?: 'neutral' | 'ok' | 'warn' | 'err',
    action?: { label: string; onAction: () => void }
  ) => void;
}

export const DriveModule: React.FC<DriveModuleProps> = ({
  prefs,
  initialTarget,
  onConsumeInitialTarget,
  createFolderSignal = 0,
  mountFolderSignal = 0,
  onUpdatePrefs,
  onTrashChanged,
  onBreadcrumbChange,
  onNotify,
}) => {
  const mountedRef = useMountedRef();
  const [driveMode, setDriveMode] = useState<'encrypted' | 'mounted'>('encrypted');
  const prevMountSignalRef = useRef(mountFolderSignal);
  const [nodes, setNodes] = useState<DriveNode[]>([]);
  const [currentFolderId, setCurrentFolderId] = useState<string | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [dragOver, setDragOver] = useState(false);
  const [showNewFolder, setShowNewFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [renameTarget, setRenameTarget] = useState<DriveNode | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [moveTarget, setMoveTarget] = useState<DriveNode | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkMoveOpen, setBulkMoveOpen] = useState(false);
  const [draggingNodeId, setDraggingNodeId] = useState<string | null>(null);
  const [dropTargetFolderId, setDropTargetFolderId] = useState<string | 'root' | null>(null);
  const [previewState, setPreviewState] = useState<{
    node: DriveNode;
    kind: DrivePreviewKind;
    blobUrl?: string;
    text?: string;
    loading: boolean;
    error?: string;
  } | null>(null);
  const [driveRoomId, setDriveRoomId] = useState('nw-drive-share-local');
  const [connectedPeers, setConnectedPeers] = useState<string[]>([]);
  const [transfers, setTransfers] = useState<ActiveTransfer[]>([]);

  const viewMode: 'list' | 'grid' = prefs.driveViewMode === 'grid' ? 'grid' : 'list';
  const dragDepthRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const channelRef = useRef<DriveP2PChannel | null>(null);
  const abortMapRef = useRef<Map<string, AbortController>>(new Map());
  const prevFolderSignalRef = useRef(createFolderSignal);

  const loadNodes = useCallback(async () => {
    const all = await safeDbQuery(
      () => db.driveNodes.orderBy('updatedAt').reverse().toArray(),
      [],
      'drive.loadNodes'
    );
    if (mountedRef.current) setNodes(all);
  }, [mountedRef]);

  useEffect(() => {
    void loadNodes();
  }, [loadNodes]);

  useEffect(() => {
    if (createFolderSignal > prevFolderSignalRef.current) {
      prevFolderSignalRef.current = createFolderSignal;
      setDriveMode('encrypted');
      setShowNewFolder(true);
    }
  }, [createFolderSignal]);

  useEffect(() => {
    if (mountFolderSignal > prevMountSignalRef.current) {
      prevMountSignalRef.current = mountFolderSignal;
      setDriveMode('mounted');
    }
  }, [mountFolderSignal]);

  useEffect(() => {
    if (!initialTarget) return;
    setCurrentFolderId(initialTarget.parentId);
    setSelectedNodeId(initialTarget.nodeId);
    onConsumeInitialTarget?.();
  }, [initialTarget, onConsumeInitialTarget]);

  // Revoke preview blob URL on close / unmount to prevent memory leaks
  useEffect(() => {
    const url = previewState?.blobUrl;
    return () => {
      if (url) URL.revokeObjectURL(url);
    };
  }, [previewState?.blobUrl]);

  // Connect Drive chunked P2P channel
  useEffect(() => {
    const roomId = driveRoomId.trim() || 'nw-drive-share-local';
    try {
      const ch = createDriveP2PChannel(
        roomId,
        {
          strategy: prefs.relayStrategy,
          customRelays: prefs.customRelays,
          turnUrls: prefs.turnUrls,
        },
        {
          onPeersChange: setConnectedPeers,
          onReceiveProgress: (meta, receivedBytes, peerId) => {
            setTransfers((prev) => {
              const exists = prev.find((t) => t.id === meta.transferId);
              if (exists) {
                return prev.map((t) =>
                  t.id === meta.transferId
                    ? { ...t, transferredBytes: receivedBytes, status: 'active' }
                    : t
                );
              }
              return [
                {
                  id: meta.transferId,
                  fileName: meta.fileName,
                  peerId,
                  direction: 'receive',
                  totalBytes: meta.totalBytes,
                  transferredBytes: receivedBytes,
                  status: 'active',
                  speedBps: 0,
                  startedAt: Date.now(),
                },
                ...prev,
              ];
            });
          },
          onReceiveComplete: async ({ meta, buffer, verified }) => {
            if (!verified) {
              onNotify(`Integrity check failed for "${meta.fileName}".`, 'err');
              return;
            }
            try {
              const node = await saveBlobToEncryptedDrive(
                meta.fileName,
                meta.mimeType,
                new Blob([buffer], { type: meta.mimeType }),
                currentFolderId
              );
              await db.driveNodes.update(node.id, { chunkCount: meta.chunkCount });
              setTransfers((prev) =>
                prev.map((t) =>
                  t.id === meta.transferId
                    ? { ...t, transferredBytes: meta.totalBytes, status: 'completed' }
                    : t
                )
              );
              await loadNodes();
              onNotify(`Received & verified ${meta.fileName} (${formatBytes(meta.totalBytes)}).`, 'ok');
            } catch (err) {
              const message = err instanceof Error ? err.message : 'Could not save the received file.';
              setTransfers((prev) =>
                prev.map((t) =>
                  t.id === meta.transferId ? { ...t, status: 'failed', error: message } : t
                )
              );
              onNotify(message, 'err');
            }
          },
          onError: (msg) => onNotify(msg, 'err'),
        }
      );
      channelRef.current = ch;
      return () => {
        ch.destroy();
        channelRef.current = null;
      };
    } catch {
      return;
    }
  }, [driveRoomId, prefs.relayStrategy, prefs.customRelays, prefs.turnUrls, currentFolderId, loadNodes, onNotify]);

  const currentFolder = nodes.find((n) => n.id === currentFolderId) ?? null;
  const selectedNode = nodes.find((n) => n.id === selectedNodeId) ?? null;

  useEffect(() => {
    onBreadcrumbChange(currentFolder?.name ?? 'Root');
  }, [currentFolder?.name, onBreadcrumbChange]);

  useEffect(() => {
    if (!selectedNode) return;
    recordRecentItem({
      id: selectedNode.id,
      kind: 'drive',
      module: 'drive',
      label: selectedNode.name,
      subtitle: selectedNode.type === 'folder' ? 'Folder' : formatBytes(selectedNode.size),
    });
  }, [selectedNode?.id, selectedNode?.name, selectedNode?.type, selectedNode?.size]);

  const visibleNodes = useMemo(() => {
    const q = search.trim().toLowerCase();
    return nodes
      .filter((n) => {
        if (q) return n.name.toLowerCase().includes(q);
        return n.parentId === currentFolderId;
      })
      .sort((a, b) => {
        if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
        if (a.type !== b.type) return a.type === 'folder' ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
  }, [nodes, currentFolderId, search]);

  const allFolders = useMemo(
    () => nodes.filter((n) => n.type === 'folder').sort((a, b) => a.name.localeCompare(b.name)),
    [nodes]
  );

  const breadcrumbChain = useMemo(() => {
    const chain: DriveNode[] = [];
    let cursor = currentFolderId;
    const guard = new Set<string>();
    while (cursor && !guard.has(cursor)) {
      guard.add(cursor);
      const node = nodes.find((n) => n.id === cursor);
      if (!node) break;
      chain.unshift(node);
      cursor = node.parentId;
    }
    return chain;
  }, [nodes, currentFolderId]);

  const ingestFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    for (const file of Array.from(fileList)) {
      try {
        const node = await saveBlobToEncryptedDrive(
          file.name,
          file.type || 'application/octet-stream',
          file,
          currentFolderId
        );
        await db.driveNodes.update(node.id, {
          chunkCount: Math.max(1, Math.ceil(file.size / CHUNK_SIZE)),
        });
        onNotify(`Encrypted & stored ${file.name} (${node.storageBackend?.toUpperCase() ?? 'LOCAL'}).`, 'ok');
      } catch (err) {
        onNotify(
          err instanceof Error &&
          (err.message.startsWith('Unlock or create a vault') ||
            err.message.startsWith('Encrypted Drive currently supports'))
            ? err.message
            : `Failed to encrypt ${file.name}.`,
          'err'
        );
      }
    }
    await loadNodes();
  };

  const handleCreateFolder = async () => {
    const name = newFolderName.trim();
    if (!name) return;
    const now = Date.now();
    await db.driveNodes.put({
      id: `folder-${randomId(6)}`,
      parentId: currentFolderId,
      type: 'folder',
      name,
      mimeType: 'inode/directory',
      size: 0,
      sha256: '',
      createdAt: now,
      updatedAt: now,
    });
    setNewFolderName('');
    setShowNewFolder(false);
    await loadNodes();
  };

  const handleDownload = async (node: DriveNode) => {
    if (node.type !== 'file') return;
    try {
      const plaintext = await readDecryptedDriveFile(node);
      const blob = new Blob([plaintext], { type: node.mimeType });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = node.name;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      onNotify(`Decrypted & downloaded ${node.name}.`, 'ok');
    } catch {
      onNotify('Decryption failed — AAD verification rejected tampered data.', 'err');
    }
  };

  const handleSendP2P = async (node: DriveNode) => {
    if (node.type !== 'file') return;
    if (!channelRef.current || connectedPeers.length === 0) {
      onNotify('No peers connected in this Drive room yet. Share the room code first.', 'warn');
      return;
    }

    try {
      const plaintext = await readDecryptedDriveFile(node);

      const controller = new AbortController();
      const txId = `send-${Date.now()}`;
      abortMapRef.current.set(txId, controller);

      setTransfers((prev) => [
        {
          id: txId,
          nodeId: node.id,
          fileName: node.name,
          peerId: `${connectedPeers.length} peer(s)`,
          direction: 'send',
          totalBytes: node.size,
          transferredBytes: 0,
          status: 'active',
          speedBps: 0,
          startedAt: Date.now(),
        },
        ...prev,
      ]);

      await channelRef.current.sendFile(
        node.name,
        node.mimeType,
        plaintext,
        (sent, total, speed) => {
          setTransfers((prev) =>
            prev.map((t) =>
              t.id === txId ? { ...t, transferredBytes: sent, totalBytes: total, speedBps: speed } : t
            )
          );
        },
        controller.signal
      );

      setTransfers((prev) =>
        prev.map((t) => (t.id === txId ? { ...t, status: 'completed', transferredBytes: node.size } : t))
      );
      onNotify(`Sent ${node.name} in 64KB chunks over WebRTC.`, 'ok');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Transfer aborted.', 'warn');
    }
  };

  const handleDelete = async (node: DriveNode) => {
    const entry = await moveDriveSubtreeToTrash(node, nodes);
    if (selectedNodeId === node.id) setSelectedNodeId(null);
    if (currentFolderId === node.id) setCurrentFolderId(null);
    await loadNodes();
    onTrashChanged();
    onNotify(`Moved "${node.name}" to Trash (30 days).`, 'neutral', {
      label: 'Undo',
      onAction: () => {
        void restoreTrashItem(entry).then(async () => {
          await loadNodes();
          onTrashChanged();
        });
      },
    });
  };

  const handleTogglePin = async (node: DriveNode) => {
    const nextPinned = !node.pinned;
    await db.driveNodes.update(node.id, { pinned: nextPinned });
    await loadNodes();
    onNotify(nextPinned ? `Pinned "${node.name}".` : `Unpinned "${node.name}".`, 'neutral');
  };

  const handleCommitRename = async () => {
    if (!renameTarget) return;
    const trimmed = renameValue.trim();
    if (!trimmed) return;
    try {
      if (renameTarget.type === 'file') {
        await renameEncryptedDriveFile(renameTarget, trimmed);
      } else {
        await db.driveNodes.update(renameTarget.id, { name: trimmed, updatedAt: Date.now() });
      }
      setRenameTarget(null);
      setRenameValue('');
      await loadNodes();
      onNotify(`Renamed to "${trimmed}".`, 'ok');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Could not rename this Drive item.', 'err');
    }
  };

  const isDescendant = (folderId: string | null, ancestorId: string): boolean => {
    let cursor = folderId;
    const guard = new Set<string>();
    while (cursor && !guard.has(cursor)) {
      if (cursor === ancestorId) return true;
      guard.add(cursor);
      cursor = nodes.find((n) => n.id === cursor)?.parentId ?? null;
    }
    return false;
  };

  const handleMoveNode = async (nodeId: string, destinationParentId: string | null) => {
    const node = nodes.find((n) => n.id === nodeId);
    if (!node || node.parentId === destinationParentId) return;
    if (node.id === destinationParentId || (node.type === 'folder' && isDescendant(destinationParentId, node.id))) {
      onNotify('Cannot move a folder inside itself.', 'warn');
      return;
    }
    await db.driveNodes.update(node.id, {
      parentId: destinationParentId,
      updatedAt: Date.now(),
    });
    setMoveTarget(null);
    await loadNodes();
    const destName =
      destinationParentId === null
        ? 'Drive root'
        : nodes.find((n) => n.id === destinationParentId)?.name ?? 'folder';
    onNotify(`Moved "${node.name}" to ${destName}.`, 'ok');
  };

  const toggleSelectId = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleToggleSelectAll = () => {
    if (visibleNodes.length === 0) return;
    const allSelected = visibleNodes.every((n) => selectedIds.has(n.id));
    if (allSelected) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(visibleNodes.map((n) => n.id)));
    }
  };

  const handleBulkPin = async () => {
    const targets = nodes.filter((n) => selectedIds.has(n.id));
    if (targets.length === 0) return;
    const shouldPin = targets.some((n) => !n.pinned);
    await db.transaction('rw', db.driveNodes, async () => {
      for (const t of targets) {
        await db.driveNodes.update(t.id, { pinned: shouldPin });
      }
    });
    await loadNodes();
    onNotify(`${shouldPin ? 'Pinned' : 'Unpinned'} ${targets.length} item${targets.length === 1 ? '' : 's'}.`, 'ok');
  };

  const handleBulkMove = async (destinationParentId: string | null) => {
    const targets = nodes.filter((n) => selectedIds.has(n.id));
    if (targets.length === 0) return;
    let moved = 0;
    for (const t of targets) {
      if (t.parentId === destinationParentId) continue;
      if (t.id === destinationParentId || (t.type === 'folder' && isDescendant(destinationParentId, t.id))) {
        continue;
      }
      await db.driveNodes.update(t.id, { parentId: destinationParentId, updatedAt: Date.now() });
      moved += 1;
    }
    setBulkMoveOpen(false);
    setSelectedIds(new Set());
    await loadNodes();
    const destName =
      destinationParentId === null
        ? 'Drive root'
        : nodes.find((n) => n.id === destinationParentId)?.name ?? 'folder';
    onNotify(`Moved ${moved} item${moved === 1 ? '' : 's'} to ${destName}.`, 'ok');
  };

  const handleBulkTrash = async () => {
    const targets = nodes.filter((n) => selectedIds.has(n.id));
    if (targets.length === 0) return;
    for (const t of targets) {
      await moveDriveSubtreeToTrash(t, nodes);
    }
    if (selectedNodeId && selectedIds.has(selectedNodeId)) setSelectedNodeId(null);
    if (currentFolderId && selectedIds.has(currentFolderId)) setCurrentFolderId(null);
    setSelectedIds(new Set());
    await loadNodes();
    onTrashChanged();
    onNotify(`Moved ${targets.length} item${targets.length === 1 ? '' : 's'} to Trash.`, 'neutral');
  };

  const handlePreview = async (node: DriveNode) => {
    if (node.type !== 'file') return;
    const kind = classifyDrivePreview(node.mimeType, node.name);
    setPreviewState({ node, kind, loading: true });
    if (kind === 'unsupported') {
      setPreviewState({ node, kind, loading: false });
      return;
    }
    try {
      const plaintext = await readDecryptedDriveFile(node);
      if (kind === 'text') {
        const text = new TextDecoder().decode(plaintext.slice(0, 250_000));
        setPreviewState({ node, kind, loading: false, text });
      } else {
        const blob = new Blob([plaintext], {
          type: kind === 'pdf' ? 'application/pdf' : node.mimeType || 'image/png',
        });
        const blobUrl = URL.createObjectURL(blob);
        setPreviewState({ node, kind, loading: false, blobUrl });
      }
    } catch {
      setPreviewState({
        node,
        kind,
        loading: false,
        error: 'Decryption failed — AAD verification rejected tampered data.',
      });
    }
  };

  return (
    <div
      className="flex h-full w-full overflow-hidden"
      onDragEnter={(e) => {
        if (draggingNodeId || !Array.from(e.dataTransfer.types).includes('Files')) return;
        e.preventDefault();
        dragDepthRef.current += 1;
        setDragOver(true);
      }}
      onDragOver={(e) => {
        if (draggingNodeId || !Array.from(e.dataTransfer.types).includes('Files')) return;
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => {
        if (dragDepthRef.current > 0) dragDepthRef.current -= 1;
        if (dragDepthRef.current === 0) setDragOver(false);
      }}
      onDrop={(e) => {
        dragDepthRef.current = 0;
        if (draggingNodeId) {
          setDraggingNodeId(null);
          setDropTargetFolderId(null);
          return;
        }
        e.preventDefault();
        setDragOver(false);
        void ingestFiles(e.dataTransfer.files);
      }}
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          void ingestFiles(e.target.files);
          e.target.value = '';
        }}
      />

      {/* Main Drive File Canvas */}
      <section className="relative flex min-w-0 flex-1 flex-col">
        {/* Drive Mode Header (Encrypted vs Mounted on Disk) */}
        <div
          className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2"
          style={{
            borderColor: 'var(--border-hairline)',
            backgroundColor: 'var(--bg-rail)',
          }}
        >
          <SegmentedControl<'encrypted' | 'mounted'>
            ariaLabel="Drive storage mode"
            value={driveMode}
            onChange={setDriveMode}
            options={[
              { value: 'encrypted', label: 'Encrypted Drive' },
              { value: 'mounted', label: 'Mounted on Disk' },
            ]}
          />
          <span className="text-[11px]" style={{ color: 'var(--text-faint)' }}>
            {driveMode === 'encrypted'
              ? 'AES-256-GCM local OPFS / IndexedDB storage'
              : 'Direct read/write access via File System Access API'}
          </span>
        </div>

        {driveMode === 'mounted' ? (
          <MountedFoldersView
            onImportedToDrive={() => void loadNodes()}
            onNotify={onNotify}
          />
        ) : (
          <>
        {/* Toolbar */}
        <div
          className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2.5"
          style={{ borderColor: 'var(--border-hairline)' }}
        >
          <div className="flex min-w-0 items-center gap-1 text-[12.5px]">
            <button
              type="button"
              onClick={() => setCurrentFolderId(null)}
              onDragOver={(e) => {
                if (!draggingNodeId) return;
                e.preventDefault();
                setDropTargetFolderId('root');
              }}
              onDragLeave={() => setDropTargetFolderId(null)}
              onDrop={(e) => {
                if (!draggingNodeId) return;
                e.preventDefault();
                void handleMoveNode(draggingNodeId, null);
                setDraggingNodeId(null);
                setDropTargetFolderId(null);
              }}
              className="rounded px-1 py-0.5 font-medium transition-colors hover:text-[var(--text-primary)] whitespace-nowrap"
              style={{
                color: breadcrumbChain.length > 0 ? 'var(--text-muted)' : 'var(--text-primary)',
                backgroundColor: dropTargetFolderId === 'root' ? 'var(--accent-subtle)' : 'transparent',
              }}
            >
              Drive
            </button>
            {breadcrumbChain.map((crumb, idx) => (
              <React.Fragment key={crumb.id}>
                <ChevronRight className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} style={{ color: 'var(--text-faint)' }} />
                <button
                  type="button"
                  onClick={() => setCurrentFolderId(crumb.id)}
                  onDragOver={(e) => {
                    if (!draggingNodeId || draggingNodeId === crumb.id) return;
                    e.preventDefault();
                    setDropTargetFolderId(crumb.id);
                  }}
                  onDragLeave={() => setDropTargetFolderId(null)}
                  onDrop={(e) => {
                    if (!draggingNodeId) return;
                    e.preventDefault();
                    void handleMoveNode(draggingNodeId, crumb.id);
                    setDraggingNodeId(null);
                    setDropTargetFolderId(null);
                  }}
                  className="truncate rounded px-1 py-0.5 font-medium hover:underline"
                  style={{
                    color: idx === breadcrumbChain.length - 1 ? 'var(--text-primary)' : 'var(--text-muted)',
                    backgroundColor: dropTargetFolderId === crumb.id ? 'var(--accent-subtle)' : 'transparent',
                  }}
                >
                  {crumb.name}
                </button>
              </React.Fragment>
            ))}
          </div>

          <div className="flex items-center gap-2">
            <div className="relative">
              <Search
                className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2"
                strokeWidth={1.5}
                style={{ color: 'var(--text-faint)' }}
              />
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Filter files…"
                className="h-[30px] w-32 pl-8 text-xs sm:w-44"
              />
            </div>

            <div
              className="hidden items-center rounded-[6px] border p-0.5 sm:flex"
              style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-subtle)' }}
              role="group"
              aria-label="Drive view mode"
            >
              <button
                type="button"
                onClick={() => onUpdatePrefs?.({ driveViewMode: 'list' })}
                title="List view"
                aria-label="List view"
                className="flex h-[24px] w-[26px] items-center justify-center rounded-[4px] transition-colors"
                style={{
                  backgroundColor: viewMode === 'list' ? 'var(--bg-elevated)' : 'transparent',
                  color: viewMode === 'list' ? 'var(--text-primary)' : 'var(--text-faint)',
                }}
              >
                <List className="h-3.5 w-3.5" strokeWidth={1.5} />
              </button>
              <button
                type="button"
                onClick={() => onUpdatePrefs?.({ driveViewMode: 'grid' })}
                title="Grid view"
                aria-label="Grid view"
                className="flex h-[24px] w-[26px] items-center justify-center rounded-[4px] transition-colors"
                style={{
                  backgroundColor: viewMode === 'grid' ? 'var(--bg-elevated)' : 'transparent',
                  color: viewMode === 'grid' ? 'var(--text-primary)' : 'var(--text-faint)',
                }}
              >
                <LayoutGrid className="h-3.5 w-3.5" strokeWidth={1.5} />
              </button>
            </div>

            <Button variant="secondary" size="sm" onClick={() => setShowNewFolder(true)}>
              <FolderPlus className="h-3.5 w-3.5" strokeWidth={1.5} />
              Folder
            </Button>
            <Button variant="primary" size="sm" onClick={() => fileInputRef.current?.click()}>
              <Upload className="h-3.5 w-3.5" strokeWidth={1.5} />
              Encrypt & Upload
            </Button>
          </div>
        </div>

        {/* Multi-Select Bulk Action Bar */}
        {selectedIds.size > 0 && (
          <div
            className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2 text-xs"
            style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--accent-subtle)' }}
          >
            <span className="font-medium" style={{ color: 'var(--text-primary)' }}>
              {selectedIds.size} selected
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button variant="secondary" size="xs" onClick={() => void handleBulkPin()}>
                <Pin className="h-3 w-3" strokeWidth={1.5} />
                Pin
              </Button>
              <Button variant="secondary" size="xs" onClick={() => setBulkMoveOpen(true)}>
                <FolderInput className="h-3 w-3" strokeWidth={1.5} />
                Move
              </Button>
              <Button variant="danger" size="xs" onClick={() => void handleBulkTrash()}>
                <Trash2 className="h-3 w-3" strokeWidth={1.5} />
                Trash
              </Button>
              <Button variant="ghost" size="xs" onClick={() => setSelectedIds(new Set())}>
                Clear
              </Button>
            </div>
          </div>
        )}

        {/* File List / Grid */}
        <div className="flex-1 overflow-y-auto">
          {viewMode === 'list' && (
            <div
              className="grid grid-cols-[28px_minmax(0,1fr)_96px_110px_110px] items-center border-b px-4 py-2 text-[11px] font-medium"
              style={{
                borderColor: 'var(--border-hairline)',
                backgroundColor: 'var(--bg-rail)',
                color: 'var(--text-faint)',
              }}
            >
              <button
                type="button"
                onClick={handleToggleSelectAll}
                aria-label="Select all visible items"
                className="flex h-4 w-4 items-center justify-center rounded-[4px] border transition-colors"
                style={{
                  borderColor:
                    visibleNodes.length > 0 && visibleNodes.every((n) => selectedIds.has(n.id))
                      ? 'var(--accent)'
                      : 'var(--border-strong)',
                  backgroundColor:
                    visibleNodes.length > 0 && visibleNodes.every((n) => selectedIds.has(n.id))
                      ? 'var(--accent)'
                      : 'transparent',
                  color: '#fff',
                }}
              >
                {visibleNodes.length > 0 && visibleNodes.every((n) => selectedIds.has(n.id)) && (
                  <Check className="h-2.5 w-2.5" strokeWidth={2.2} />
                )}
              </button>
              <span>Name</span>
              <span className="text-right">Size</span>
              <span className="hidden text-right sm:block">Storage</span>
              <span className="text-right">Modified</span>
            </div>
          )}

          {visibleNodes.length === 0 ? (
            <EmptyState
              icon={<HardDrive className="h-4 w-4" strokeWidth={1.5} />}
              title="Drop files here to encrypt locally"
              description="Files are encrypted via AES-256-GCM in a background worker and stored in OPFS (or IndexedDB fallback)."
              action={
                <Button variant="secondary" size="sm" onClick={() => fileInputRef.current?.click()}>
                  <Upload className="h-3.5 w-3.5" strokeWidth={1.5} />
                  Choose files
                </Button>
              }
            />
          ) : viewMode === 'grid' ? (
            <div className="grid grid-cols-2 gap-2.5 p-4 sm:grid-cols-3 xl:grid-cols-4">
              {visibleNodes.map((node) => {
                const selected = node.id === selectedNodeId;
                const checked = selectedIds.has(node.id);
                const isDropTarget = dropTargetFolderId === node.id;
                return (
                  <div
                    key={node.id}
                    draggable
                    onDragStart={() => setDraggingNodeId(node.id)}
                    onDragEnd={() => {
                      setDraggingNodeId(null);
                      setDropTargetFolderId(null);
                    }}
                    onDragOver={(e) => {
                      if (!draggingNodeId || node.type !== 'folder' || draggingNodeId === node.id) return;
                      e.preventDefault();
                      e.stopPropagation();
                      setDropTargetFolderId(node.id);
                    }}
                    onDragLeave={() => {
                      if (dropTargetFolderId === node.id) setDropTargetFolderId(null);
                    }}
                    onDrop={(e) => {
                      if (!draggingNodeId || node.type !== 'folder') return;
                      e.preventDefault();
                      e.stopPropagation();
                      void handleMoveNode(draggingNodeId, node.id);
                      setDraggingNodeId(null);
                      setDropTargetFolderId(null);
                    }}
                    onClick={() => setSelectedNodeId(node.id)}
                    onDoubleClick={() => {
                      if (node.type === 'folder') setCurrentFolderId(node.id);
                      else void handlePreview(node);
                    }}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        if (node.type === 'folder') setCurrentFolderId(node.id);
                        else void handlePreview(node);
                      }
                    }}
                    className="group relative flex cursor-pointer flex-col gap-3 rounded-[6px] border p-3.5 transition-colors hover:bg-[var(--bg-hover)]"
                    style={{
                      borderColor: isDropTarget || checked ? 'var(--accent)' : 'var(--border-hairline)',
                      backgroundColor: isDropTarget
                        ? 'var(--accent-subtle)'
                        : selected
                          ? 'var(--bg-active)'
                          : 'var(--bg-surface)',
                      boxShadow: 'inset 0 1px 0 var(--sheen-top)',
                    }}
                  >
                    <div className="flex items-start justify-between">
                      {node.type === 'folder' ? (
                        <Folder className="h-5 w-5" strokeWidth={1.5} style={{ color: 'var(--accent)' }} />
                      ) : (
                        <File className="h-5 w-5" strokeWidth={1.5} style={{ color: 'var(--text-muted)' }} />
                      )}
                      <div className="flex items-center gap-1">
                        {node.pinned && (
                          <Pin className="h-3 w-3" strokeWidth={1.5} style={{ color: 'var(--accent)' }} />
                        )}
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleSelectId(node.id);
                          }}
                          aria-label={`Select ${node.name}`}
                          className={`flex h-4 w-4 items-center justify-center rounded-[4px] border transition-opacity ${
                            checked ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
                          }`}
                          style={{
                            borderColor: checked ? 'var(--accent)' : 'var(--border-strong)',
                            backgroundColor: checked ? 'var(--accent)' : 'var(--bg-canvas)',
                            color: '#fff',
                          }}
                        >
                          {checked && <Check className="h-2.5 w-2.5" strokeWidth={2.2} />}
                        </button>
                      </div>
                    </div>
                    <div className="min-w-0">
                      <p className="truncate text-[12.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
                        {node.name}
                      </p>
                      <p className="font-mono-tabular mt-1 text-[10.5px]" style={{ color: 'var(--text-faint)' }}>
                        {node.type === 'folder' ? 'Folder' : formatBytes(node.size)} · {formatRelativeTime(node.updatedAt)}
                      </p>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            visibleNodes.map((node) => {
              const selected = node.id === selectedNodeId;
              const checked = selectedIds.has(node.id);
              const isDropTarget = dropTargetFolderId === node.id;
              return (
                <div
                  key={node.id}
                  draggable
                  onDragStart={() => setDraggingNodeId(node.id)}
                  onDragEnd={() => {
                    setDraggingNodeId(null);
                    setDropTargetFolderId(null);
                  }}
                  onDragOver={(e) => {
                    if (!draggingNodeId || node.type !== 'folder' || draggingNodeId === node.id) return;
                    e.preventDefault();
                    e.stopPropagation();
                    setDropTargetFolderId(node.id);
                  }}
                  onDragLeave={() => {
                    if (dropTargetFolderId === node.id) setDropTargetFolderId(null);
                  }}
                  onDrop={(e) => {
                    if (!draggingNodeId || node.type !== 'folder') return;
                    e.preventDefault();
                    e.stopPropagation();
                    void handleMoveNode(draggingNodeId, node.id);
                    setDraggingNodeId(null);
                    setDropTargetFolderId(null);
                  }}
                  onClick={() => setSelectedNodeId(node.id)}
                  onDoubleClick={() => {
                    if (node.type === 'folder') {
                      setCurrentFolderId(node.id);
                    } else {
                      void handlePreview(node);
                    }
                  }}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      if (node.type === 'folder') setCurrentFolderId(node.id);
                      else void handlePreview(node);
                    }
                  }}
                  className="group grid cursor-pointer grid-cols-[28px_minmax(0,1fr)_96px_110px_110px] items-center border-b px-4 text-[12.5px] transition-colors hover:bg-[var(--bg-hover)]"
                  style={{
                    minHeight: 'var(--row-height)',
                    borderColor: isDropTarget ? 'var(--accent)' : 'var(--border-hairline)',
                    backgroundColor: isDropTarget
                      ? 'var(--accent-subtle)'
                      : selected
                        ? 'var(--bg-active)'
                        : 'transparent',
                  }}
                >
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleSelectId(node.id);
                    }}
                    aria-label={`Select ${node.name}`}
                    className={`flex h-4 w-4 items-center justify-center rounded-[4px] border transition-opacity ${
                      checked ? 'opacity-100' : 'opacity-40 group-hover:opacity-100'
                    }`}
                    style={{
                      borderColor: checked ? 'var(--accent)' : 'var(--border-strong)',
                      backgroundColor: checked ? 'var(--accent)' : 'transparent',
                      color: '#fff',
                    }}
                  >
                    {checked && <Check className="h-2.5 w-2.5" strokeWidth={2.2} />}
                  </button>
                  <span className="flex min-w-0 items-center gap-2.5">
                    {node.type === 'folder' ? (
                      <Folder className="h-4 w-4 shrink-0" strokeWidth={1.5} style={{ color: 'var(--accent)' }} />
                    ) : (
                      <File className="h-4 w-4 shrink-0" strokeWidth={1.5} style={{ color: 'var(--text-muted)' }} />
                    )}
                    <span className="truncate font-medium" style={{ color: selected ? 'var(--text-primary)' : 'var(--text-secondary)' }}>
                      {node.name}
                    </span>
                    {node.pinned && (
                      <Pin className="h-3 w-3 shrink-0" strokeWidth={1.5} style={{ color: 'var(--accent)' }} />
                    )}
                    <span className="ml-auto hidden items-center gap-0.5 pr-2 group-hover:flex">
                      {node.type === 'file' && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            void handlePreview(node);
                          }}
                          aria-label={`Preview ${node.name}`}
                          className="rounded p-1 hover:bg-[var(--bg-active)]"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          <Eye className="h-3 w-3" strokeWidth={1.5} />
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleTogglePin(node);
                        }}
                        aria-label={node.pinned ? 'Unpin' : 'Pin'}
                        className="rounded p-1 hover:bg-[var(--bg-active)]"
                        style={{ color: node.pinned ? 'var(--accent)' : 'var(--text-muted)' }}
                      >
                        <Pin className="h-3 w-3" strokeWidth={1.5} />
                      </button>
                    </span>
                  </span>
                  <span className="font-mono-tabular text-right text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    {node.type === 'folder' ? '—' : formatBytes(node.size)}
                  </span>
                  <span className="font-mono-tabular hidden text-right text-[11px] sm:block" style={{ color: 'var(--text-faint)' }}>
                    {node.type === 'folder' ? '—' : (node.storageBackend ?? 'idb').toUpperCase()}
                  </span>
                  <span className="font-mono-tabular text-right text-[11px]" style={{ color: 'var(--text-faint)' }}>
                    {formatRelativeTime(node.updatedAt)}
                  </span>
                </div>
              );
            })
          )}
        </div>

        {/* Active Chunked P2P Transfers Bar */}
        {transfers.length > 0 && (
          <div
            className="max-h-40 space-y-2.5 overflow-y-auto border-t px-4 py-3"
            style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-rail)' }}
          >
            {transfers.slice(0, 4).map((tx) => {
              const ratio = tx.totalBytes > 0 ? Math.min(1, tx.transferredBytes / tx.totalBytes) : 0;
              const pct = Math.round(ratio * 100);
              return (
                <div key={tx.id} className="text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex min-w-0 items-center gap-2 font-medium">
                      {tx.status === 'completed' ? (
                        <StatusMark variant="verified" size={14} />
                      ) : (
                        <ProgressArc value={ratio} size={14} />
                      )}
                      <span className="truncate">
                        {tx.direction === 'send' ? 'Sending' : 'Receiving'} {tx.fileName}
                      </span>
                    </span>
                    <span className="font-mono-tabular shrink-0 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                      {pct}% · {formatBytes(tx.transferredBytes)} / {formatBytes(tx.totalBytes)} · {tx.status}
                    </span>
                  </div>
                  <div className="mt-1.5 h-[2px] w-full overflow-hidden rounded-full" style={{ backgroundColor: 'var(--border-hairline)' }}>
                    <div
                      className="h-full origin-left transition-all duration-150"
                      style={{
                        backgroundColor: tx.status === 'completed' ? 'var(--semantic-ok)' : 'var(--accent)',
                        width: `${pct}%`,
                      }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {dragOver && (
          <div
            className="nw-backdrop pointer-events-none fixed inset-0 z-40 flex items-center justify-center border border-dashed"
            style={{ borderColor: 'var(--accent)' }}
          >
            <div className="nw-float px-6 py-4 text-[13px] font-medium">
              Drop to encrypt & save to nWokspace Drive
            </div>
          </div>
        )}
          </>
        )}
      </section>

      {/* Right Drive Inspector & P2P Transfer Room */}
      {driveMode === 'encrypted' && prefs.inspectorOpen && (
        <aside
          className="hidden h-full w-[292px] shrink-0 overflow-y-auto border-l lg:block"
          style={{
            borderColor: 'var(--border-hairline)',
            backgroundColor: 'var(--bg-rail)',
          }}
        >
          <div className="divide-y" style={{ borderColor: 'var(--border-hairline)' }}>
            <div className="p-4">
              <p className="text-[12px] font-medium" style={{ color: 'var(--text-primary)' }}>
                P2P transfer room
              </p>
              <p className="mt-1 text-[11.5px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                Open the same room code on another device to stream files in 64KB chunks directly via WebRTC.
              </p>
              <div className="mt-3 flex items-center gap-1.5">
                <Input
                  mono
                  value={driveRoomId}
                  onChange={(e) => setDriveRoomId(e.target.value)}
                  className="h-[30px] flex-1 text-[11px]"
                />
                <IconButton
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    void navigator.clipboard.writeText(driveRoomId);
                    onNotify('Drive room code copied.', 'ok');
                  }}
                  aria-label="Copy room code"
                >
                  <Copy className="h-3.5 w-3.5" strokeWidth={1.5} />
                </IconButton>
              </div>
              <div className="mt-2.5 flex items-center gap-2 text-[11px]" style={{ color: 'var(--text-faint)' }}>
                <StatusMark variant={connectedPeers.length > 0 ? 'connected' : 'offline'} size={12} />
                <span className="font-mono-tabular">
                  {connectedPeers.length} peer{connectedPeers.length === 1 ? '' : 's'} connected
                </span>
              </div>
            </div>

            {selectedNode && (
              <div className="p-4" style={{ borderColor: 'var(--border-hairline)' }}>
                <p className="text-[12px] font-medium" style={{ color: 'var(--text-primary)' }}>
                  Selected item
                </p>
                <dl className="mt-3 space-y-2.5 text-xs">
                  <div>
                    <dt style={{ color: 'var(--text-faint)' }}>Name</dt>
                    <dd className="mt-0.5 break-all font-medium">{selectedNode.name}</dd>
                  </div>
                  {selectedNode.type === 'file' && (
                    <>
                      <div>
                        <dt style={{ color: 'var(--text-faint)' }}>Size & chunks</dt>
                        <dd className="font-mono-tabular mt-0.5">
                          {formatBytes(selectedNode.size)} · {selectedNode.chunkCount ?? 1} chunks (64KB)
                        </dd>
                      </div>
                      <div>
                        <dt style={{ color: 'var(--text-faint)' }}>SHA-256 digest</dt>
                        <dd className="font-mono-tabular mt-0.5 break-all text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                          {selectedNode.sha256}
                        </dd>
                      </div>
                      <div>
                        <dt style={{ color: 'var(--text-faint)' }}>Storage engine</dt>
                        <dd className="font-mono-tabular mt-0.5">
                          {(selectedNode.storageBackend ?? 'idb').toUpperCase()} · AES-256-GCM (AAD)
                        </dd>
                      </div>
                    </>
                  )}
                </dl>

                <div className="mt-4 flex flex-col gap-2">
                  {selectedNode.type === 'file' && (
                    <>
                      <Button
                        variant="primary"
                        size="sm"
                        fullWidth
                        onClick={() => void handlePreview(selectedNode)}
                      >
                        <Eye className="h-3.5 w-3.5" strokeWidth={1.5} />
                        Preview
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        fullWidth
                        onClick={() => void handleDownload(selectedNode)}
                      >
                        <Download className="h-3.5 w-3.5" strokeWidth={1.5} />
                        Decrypt & Download
                      </Button>
                      <Button
                        variant="accent"
                        size="sm"
                        fullWidth
                        onClick={() => void handleSendP2P(selectedNode)}
                      >
                        <Send className="h-3.5 w-3.5" strokeWidth={1.5} />
                        Send via P2P
                      </Button>
                    </>
                  )}
                  <div className="grid grid-cols-2 gap-1.5">
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => {
                        setRenameTarget(selectedNode);
                        setRenameValue(selectedNode.name);
                      }}
                    >
                      <Pencil className="h-3 w-3" strokeWidth={1.5} />
                      Rename
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => setMoveTarget(selectedNode)}
                    >
                      <FolderInput className="h-3 w-3" strokeWidth={1.5} />
                      Move
                    </Button>
                  </div>
                  <Button
                    variant="secondary"
                    size="sm"
                    fullWidth
                    onClick={() => void handleTogglePin(selectedNode)}
                  >
                    <Pin className="h-3.5 w-3.5" strokeWidth={1.5} />
                    {selectedNode.pinned ? 'Unpin' : 'Pin'}
                  </Button>
                  <Button
                    variant="danger"
                    size="sm"
                    fullWidth
                    onClick={() => void handleDelete(selectedNode)}
                  >
                    <Trash2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                    Move to Trash
                  </Button>
                </div>
              </div>
            )}
          </div>
        </aside>
      )}

      {/* New Folder Modal */}
      <ModalFrame
        open={showNewFolder}
        onClose={() => setShowNewFolder(false)}
        ariaLabel="Create folder"
        maxWidthClass="max-w-sm"
      >
        <div className="p-5">
          <div className="flex items-center justify-between">
            <h3 className="text-[13.5px] font-semibold">Create folder</h3>
            <IconButton size="xs" onClick={() => setShowNewFolder(false)} aria-label="Close">
              <X className="h-4 w-4" strokeWidth={1.5} />
            </IconButton>
          </div>
          <Input
            autoFocus
            value={newFolderName}
            onChange={(e) => setNewFolderName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void handleCreateFolder();
            }}
            placeholder="Folder name"
            className="mt-4"
          />
          <div className="mt-5 flex justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => setShowNewFolder(false)}>
              Cancel
            </Button>
            <Button variant="primary" size="sm" onClick={() => void handleCreateFolder()}>
              Create
            </Button>
          </div>
        </div>
      </ModalFrame>

      {/* Rename Modal */}
      <ModalFrame
        open={Boolean(renameTarget)}
        onClose={() => setRenameTarget(null)}
        ariaLabel="Rename item"
        maxWidthClass="max-w-sm"
      >
        <div className="p-5">
          <div className="flex items-center justify-between">
            <h3 className="text-[13.5px] font-semibold">Rename item</h3>
            <IconButton size="xs" onClick={() => setRenameTarget(null)} aria-label="Close">
              <X className="h-4 w-4" strokeWidth={1.5} />
            </IconButton>
          </div>
          <Input
            autoFocus
            value={renameValue}
            onChange={(e) => setRenameValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void handleCommitRename();
            }}
            className="mt-4"
          />
          <div className="mt-5 flex justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => setRenameTarget(null)}>
              Cancel
            </Button>
            <Button variant="primary" size="sm" onClick={() => void handleCommitRename()}>
              Save Name
            </Button>
          </div>
        </div>
      </ModalFrame>

      {/* Bulk Move Modal */}
      <ModalFrame
        open={bulkMoveOpen}
        onClose={() => setBulkMoveOpen(false)}
        ariaLabel="Move selected items"
        maxWidthClass="max-w-sm"
      >
        <div className="p-5">
          <div className="flex items-center justify-between">
            <h3 className="text-[13.5px] font-semibold">Move {selectedIds.size} selected item{selectedIds.size === 1 ? '' : 's'}</h3>
            <IconButton size="xs" onClick={() => setBulkMoveOpen(false)} aria-label="Close">
              <X className="h-4 w-4" strokeWidth={1.5} />
            </IconButton>
          </div>
          <div className="mt-3 max-h-56 divide-y overflow-y-auto rounded-[6px] border" style={{ borderColor: 'var(--border-hairline)' }}>
            <button
              type="button"
              onClick={() => void handleBulkMove(null)}
              className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs transition-colors hover:bg-[var(--bg-hover)]"
            >
              <HardDrive className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} style={{ color: 'var(--text-muted)' }} />
              <span>Drive root</span>
            </button>
            {allFolders
              .filter((f) => !selectedIds.has(f.id))
              .map((folder) => (
                <button
                  key={folder.id}
                  type="button"
                  onClick={() => void handleBulkMove(folder.id)}
                  className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs transition-colors hover:bg-[var(--bg-hover)]"
                  style={{ borderColor: 'var(--border-hairline)' }}
                >
                  <Folder className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} style={{ color: 'var(--accent)' }} />
                  <span className="truncate">{folder.name}</span>
                </button>
              ))}
          </div>
        </div>
      </ModalFrame>

      {/* Move to Folder Modal */}
      <ModalFrame
        open={Boolean(moveTarget)}
        onClose={() => setMoveTarget(null)}
        ariaLabel="Move item"
        maxWidthClass="max-w-sm"
      >
        {moveTarget && (
          <div className="p-5">
            <div className="flex items-center justify-between">
              <h3 className="text-[13.5px] font-semibold">Move &ldquo;{moveTarget.name}&rdquo;</h3>
              <IconButton size="xs" onClick={() => setMoveTarget(null)} aria-label="Close">
                <X className="h-4 w-4" strokeWidth={1.5} />
              </IconButton>
            </div>
            <div className="mt-3 max-h-56 divide-y overflow-y-auto rounded-[6px] border" style={{ borderColor: 'var(--border-hairline)' }}>
              <button
                type="button"
                disabled={moveTarget.parentId === null}
                onClick={() => void handleMoveNode(moveTarget.id, null)}
                className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-40"
              >
                <HardDrive className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} style={{ color: 'var(--text-muted)' }} />
                <span>Drive root</span>
              </button>
              {allFolders
                .filter((f) => f.id !== moveTarget.id && !(moveTarget.type === 'folder' && isDescendant(f.id, moveTarget.id)))
                .map((folder) => (
                  <button
                    key={folder.id}
                    type="button"
                    disabled={moveTarget.parentId === folder.id}
                    onClick={() => void handleMoveNode(moveTarget.id, folder.id)}
                    className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-40"
                    style={{ borderColor: 'var(--border-hairline)' }}
                  >
                    <Folder className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} style={{ color: 'var(--accent)' }} />
                    <span className="truncate">{folder.name}</span>
                  </button>
                ))}
            </div>
            <div className="mt-4 flex justify-end">
              <Button variant="ghost" size="sm" onClick={() => setMoveTarget(null)}>
                Close
              </Button>
            </div>
          </div>
        )}
      </ModalFrame>

      {/* Inline Decrypted File Preview Modal */}
      <ModalFrame
        open={Boolean(previewState)}
        onClose={() => setPreviewState(null)}
        ariaLabel="File preview"
        maxWidthClass="max-w-3xl"
      >
        {previewState && (
          <div className="flex max-h-[82vh] flex-col">
            <div
              className="flex items-center justify-between gap-3 border-b px-5 py-3"
              style={{ borderColor: 'var(--border-hairline)' }}
            >
              <div className="min-w-0">
                <p className="truncate text-[13.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                  {previewState.node.name}
                </p>
                <MetaLine
                  mono
                  className="mt-0.5"
                  items={[
                    formatBytes(previewState.node.size),
                    previewState.node.mimeType || 'binary',
                    'Decrypted in memory',
                  ]}
                />
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {previewState.text !== undefined && (
                  <Button
                    variant="secondary"
                    size="xs"
                    onClick={() => {
                      void navigator.clipboard.writeText(previewState.text ?? '');
                      onNotify('Copied text preview to clipboard.', 'ok');
                    }}
                  >
                    <Copy className="h-3 w-3" strokeWidth={1.5} />
                    Copy
                  </Button>
                )}
                <Button
                  variant="secondary"
                  size="xs"
                  onClick={() => void handleDownload(previewState.node)}
                >
                  <Download className="h-3 w-3" strokeWidth={1.5} />
                  Download
                </Button>
                <IconButton size="xs" onClick={() => setPreviewState(null)} aria-label="Close preview">
                  <X className="h-4 w-4" strokeWidth={1.5} />
                </IconButton>
              </div>
            </div>

            <div className="min-h-[260px] flex-1 overflow-auto p-5" style={{ backgroundColor: 'var(--bg-canvas)' }}>
              {previewState.loading ? (
                <div className="flex h-60 items-center justify-center gap-2 text-xs" style={{ color: 'var(--text-muted)' }}>
                  <StatusMark variant="syncing" size={14} />
                  Decrypting locally…
                </div>
              ) : previewState.error ? (
                <EmptyState
                  icon={<StatusMark variant="error" size={16} />}
                  title="Could not preview file"
                  description={previewState.error}
                />
              ) : previewState.kind === 'image' && previewState.blobUrl ? (
                <div className="flex items-center justify-center">
                  <img
                    src={previewState.blobUrl}
                    alt={previewState.node.name}
                    className="max-h-[64vh] max-w-full rounded-[6px] border object-contain"
                    style={{ borderColor: 'var(--border-hairline)' }}
                  />
                </div>
              ) : previewState.kind === 'pdf' && previewState.blobUrl ? (
                <iframe
                  src={previewState.blobUrl}
                  title={previewState.node.name}
                  className="h-[64vh] w-full rounded-[6px] border"
                  style={{ borderColor: 'var(--border-hairline)' }}
                />
              ) : previewState.kind === 'text' ? (
                <pre
                  className="nw-card-subtle font-mono-tabular max-h-[64vh] overflow-auto whitespace-pre-wrap break-words p-4 text-[12px] leading-relaxed"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {previewState.text}
                </pre>
              ) : (
                <EmptyState
                  icon={<File className="h-4 w-4" strokeWidth={1.5} />}
                  title="No inline preview for this file type"
                  description="Download the decrypted file to open it locally on your device."
                  action={
                    <Button variant="primary" size="sm" onClick={() => void handleDownload(previewState.node)}>
                      <Download className="h-3.5 w-3.5" strokeWidth={1.5} />
                      Decrypt & Download
                    </Button>
                  }
                />
              )}
            </div>
          </div>
        )}
      </ModalFrame>
    </div>
  );
};
