import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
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
  Link2,
  List,
  Pencil,
  Pin,
  Search,
  Send,
  ShieldCheck,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { randomId } from '../../core/crypto';
import { db, formatBytes, formatRelativeTime } from '../../core/db';
import { toSafeErrorMessage } from '../../core/safeError';
import {
  createEncryptedShareLink,
  decryptShareEnvelopeWithFragment,
  type EncryptedShareEnvelope,
} from '../../core/driveShareLink';
import { classifyDrivePreview, type DrivePreviewKind } from '../../core/exportHelpers';
import {
  readEncryptedBlob,
  writeEncryptedBlob,
} from '../../core/opfsStorage';
import { recordRecentItem } from '../../core/recentItems';
import { safeDbQuery, useMountedRef } from '../../core/safeAsync';
import {
  createShareCapability,
  isShareCurrentlyValid,
  listSharesForResource,
  revokeShareCapability,
  type ShareTtlOption,
} from '../../core/shareManager';
import { moveDriveSubtreeToTrash, restoreTrashItem } from '../../core/trash';
import { filterByVault, getActiveVaultId } from '../../core/vaultScope';
import { decryptFileOffThread, encryptFileOffThread } from '../../core/workerClient';
import type {
  ActiveTransfer,
  DriveNode,
  HarnessPrefs,
  ShareCapabilityRecord,
  ShareRole,
} from '../../core/types';
import {
  CHUNK_SIZE,
  createDriveP2PChannel,
  type DriveP2PChannel,
} from '../../transport/driveTransfer';
import { ProgressArc, StatusMark } from '../../components/ui/marks';
import {
  AdaptiveInspector,
  Button,
  EmptyState,
  IconButton,
  Input,
  MetaLine,
  ModalFrame,
  SegmentedControl,
} from '../../components/ui/primitives';
import { DriveBatchBar } from './DriveBatchBar';
import { MountedFoldersView } from './MountedFoldersView';

interface DropFsEntry {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  file?: (cb: (f: File) => void, err?: (e: unknown) => void) => void;
  createReader?: () => {
    readEntries: (cb: (entries: DropFsEntry[]) => void, err?: (e: unknown) => void) => void;
  };
}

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
  const [bulkDownloading, setBulkDownloading] = useState(false);
  const [batchEncryptState, setBatchEncryptState] = useState<{
    completed: number;
    total: number;
    currentName: string;
  } | null>(null);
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
  const [shareState, setShareState] = useState<{
    node: DriveNode;
    envelope: EncryptedShareEnvelope | null;
    loading: boolean;
    error?: string;
    verifyStatus: 'idle' | 'ok' | 'error';
    verifyMessage?: string;
    isMetadataOnly?: boolean;
    role: ShareRole;
    ttl: ShareTtlOption;
    history: ShareCapabilityRecord[];
  } | null>(null);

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
    if (mountedRef.current) setNodes(filterByVault(all));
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
            const nodeId = `file-${randomId(6)}`;
            const enc = await encryptFileOffThread(buffer, nodeId, meta.fileName);
            const backend = await writeEncryptedBlob(nodeId, enc.ciphertext);
            const now = Date.now();
            await db.driveNodes.put({
              id: nodeId,
              vaultId: getActiveVaultId(),
              parentId: currentFolderId,
              type: 'file',
              name: meta.fileName,
              mimeType: meta.mimeType,
              size: meta.totalBytes,
              sha256: enc.sha256,
              ivB64: enc.ivB64,
              fileKeyB64: enc.fileKeyB64,
              storageBackend: backend,
              chunkCount: meta.chunkCount,
              createdAt: now,
              updatedAt: now,
            });
            setTransfers((prev) =>
              prev.map((t) =>
                t.id === meta.transferId
                  ? { ...t, transferredBytes: meta.totalBytes, status: 'completed' }
                  : t
              )
            );
            await loadNodes();
            onNotify(
              verified
                ? `Received & verified ${meta.fileName} (${formatBytes(meta.totalBytes)}).`
                : `Received ${meta.fileName} — SHA-256 mismatch warning.`,
              verified ? 'ok' : 'warn'
            );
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

  const encryptBatchItems = async (
    items: Array<{ file: File; parentId: string | null }>
  ) => {
    if (items.length === 0) return;
    const vaultId = getActiveVaultId();
    let encryptedCount = 0;
    let failedCount = 0;
    setBatchEncryptState({ completed: 0, total: items.length, currentName: items[0].file.name });
    try {
      for (let i = 0; i < items.length; i++) {
        const { file, parentId } = items[i];
        if (mountedRef.current) {
          setBatchEncryptState({ completed: i, total: items.length, currentName: file.name });
        }
        try {
          const buffer = await file.arrayBuffer();
          const nodeId = `file-${randomId(6)}`;
          const enc = await encryptFileOffThread(buffer, nodeId, file.name);
          const backend = await writeEncryptedBlob(nodeId, enc.ciphertext);
          const now = Date.now();
          await db.driveNodes.put({
            id: nodeId,
            vaultId,
            parentId,
            type: 'file',
            name: file.name,
            mimeType: file.type || 'application/octet-stream',
            size: file.size,
            sha256: enc.sha256,
            ivB64: enc.ivB64,
            fileKeyB64: enc.fileKeyB64,
            storageBackend: backend,
            chunkCount: Math.max(1, Math.ceil(file.size / CHUNK_SIZE)),
            createdAt: now,
            updatedAt: now,
          });
          encryptedCount += 1;
        } catch {
          failedCount += 1;
        }
      }
    } finally {
      if (mountedRef.current) setBatchEncryptState(null);
    }
    await loadNodes();
    if (encryptedCount === 1 && failedCount === 0) {
      onNotify(`Encrypted & stored ${items[0].file.name}.`, 'ok');
    } else if (encryptedCount > 0) {
      onNotify(
        `Encrypted ${encryptedCount} file${encryptedCount === 1 ? '' : 's'} with AES-256-GCM${
          failedCount > 0 ? ` (${failedCount} failed)` : ''
        }.`,
        failedCount > 0 ? 'warn' : 'ok'
      );
    } else {
      onNotify('Failed to encrypt dropped files.', 'err');
    }
  };

  const ingestFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    await encryptBatchItems(Array.from(fileList).map((file) => ({ file, parentId: currentFolderId })));
  };

  const ingestDataTransfer = async (transfer: DataTransfer) => {
    const items = Array.from(transfer.items ?? []);
    const entries: DropFsEntry[] = [];
    for (const item of items) {
      const raw = typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null;
      if (raw) entries.push(raw as unknown as DropFsEntry);
    }

    if (entries.length === 0 || !entries.some((e) => e.isDirectory)) {
      await ingestFiles(transfer.files);
      return;
    }

    const queue: Array<{ file: File; parentId: string | null }> = [];
    const vaultId = getActiveVaultId();

    const walkEntry = async (entry: DropFsEntry, parentId: string | null): Promise<void> => {
      if (entry.isFile && entry.file) {
        const file = await new Promise<File>((resolve, reject) => {
          entry.file!(resolve, reject);
        });
        queue.push({ file, parentId });
        return;
      }
      if (entry.isDirectory && entry.createReader) {
        const now = Date.now();
        const folderId = `folder-${randomId(6)}`;
        await db.driveNodes.put({
          id: folderId,
          vaultId,
          parentId,
          type: 'folder',
          name: entry.name || 'Imported Folder',
          mimeType: 'inode/directory',
          size: 0,
          sha256: '',
          createdAt: now,
          updatedAt: now,
        });
        const reader = entry.createReader();
        const readAll = async (): Promise<DropFsEntry[]> => {
          const all: DropFsEntry[] = [];
          while (true) {
            const batch = await new Promise<DropFsEntry[]>((resolve, reject) => {
              reader.readEntries(resolve, reject);
            });
            if (batch.length === 0) break;
            all.push(...batch);
          }
          return all;
        };
        const children = await readAll();
        for (const child of children) {
          await walkEntry(child, folderId);
        }
      }
    };

    for (const entry of entries) {
      await walkEntry(entry, currentFolderId);
    }
    if (queue.length > 0) {
      await encryptBatchItems(queue);
    } else {
      await loadNodes();
      onNotify('Created encrypted folder structure.', 'ok');
    }
  };

  const handleCreateFolder = async () => {
    const name = newFolderName.trim();
    if (!name) return;
    const now = Date.now();
    await db.driveNodes.put({
      id: `folder-${randomId(6)}`,
      vaultId: getActiveVaultId(),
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
    if (node.type !== 'file' || !node.ivB64 || !node.fileKeyB64) return;
    try {
      const cipher = await readEncryptedBlob(node.id, node.storageBackend);
      if (!cipher) {
        onNotify('Encrypted blob missing from local storage.', 'err');
        return;
      }
      const plaintext = await decryptFileOffThread(
        cipher,
        node.ivB64,
        node.fileKeyB64,
        node.id,
        node.name
      );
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
    if (node.type !== 'file' || !node.ivB64 || !node.fileKeyB64) return;
    if (!channelRef.current || connectedPeers.length === 0) {
      onNotify('No peers connected in this Drive room yet. Share the room code first.', 'warn');
      return;
    }

    try {
      const cipher = await readEncryptedBlob(node.id, node.storageBackend);
      if (!cipher) return;
      const plaintext = await decryptFileOffThread(
        cipher,
        node.ivB64,
        node.fileKeyB64,
        node.id,
        node.name
      );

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
      onNotify(toSafeErrorMessage(err, 'Transfer aborted.', 'drive.transfer'), 'warn');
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
    await db.driveNodes.update(renameTarget.id, { name: trimmed, updatedAt: Date.now() });
    setRenameTarget(null);
    setRenameValue('');
    await loadNodes();
    onNotify(`Renamed to "${trimmed}".`, 'ok');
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

  const handleBulkDownload = async () => {
    const targets = nodes.filter(
      (n) => selectedIds.has(n.id) && n.type === 'file' && n.ivB64 && n.fileKeyB64
    );
    if (targets.length === 0) return;
    setBulkDownloading(true);
    let okCount = 0;
    try {
      for (const node of targets) {
        try {
          const cipher = await readEncryptedBlob(node.id, node.storageBackend);
          if (!cipher) continue;
          const plaintext = await decryptFileOffThread(
            cipher,
            node.ivB64!,
            node.fileKeyB64!,
            node.id,
            node.name
          );
          const blob = new Blob([plaintext], { type: node.mimeType });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = node.name;
          a.click();
          window.setTimeout(() => URL.revokeObjectURL(url), 1000);
          okCount += 1;
        } catch {
          // Continue remaining selected files
        }
      }
      onNotify(
        `Decrypted & downloaded ${okCount} of ${targets.length} file${targets.length === 1 ? '' : 's'}.`,
        okCount === targets.length ? 'ok' : 'warn'
      );
    } finally {
      if (mountedRef.current) setBulkDownloading(false);
    }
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
    if (node.type !== 'file' || !node.ivB64 || !node.fileKeyB64) return;
    const kind = classifyDrivePreview(node.mimeType, node.name);
    setPreviewState({ node, kind, loading: true });
    if (kind === 'unsupported') {
      setPreviewState({ node, kind, loading: false });
      return;
    }
    try {
      const cipher = await readEncryptedBlob(node.id, node.storageBackend);
      if (!cipher) {
        setPreviewState({
          node,
          kind,
          loading: false,
          error: 'Encrypted blob missing from local storage.',
        });
        return;
      }
      const plaintext = await decryptFileOffThread(
        cipher,
        node.ivB64,
        node.fileKeyB64,
        node.id,
        node.name
      );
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

  const handleCreateShareLink = async (
    node: DriveNode,
    role: ShareRole = 'view',
    ttl: ShareTtlOption = '7d'
  ) => {
    if (node.type !== 'file' || !node.ivB64 || !node.fileKeyB64) return;
    setShareState((prev) => ({
      node,
      envelope: null,
      loading: true,
      verifyStatus: 'idle',
      role,
      ttl,
      history: prev?.node.id === node.id ? prev.history : [],
    }));
    try {
      let bytesToShare: ArrayBuffer;
      let isMetadataOnly = false;
      if (node.size <= 250_000) {
        const cipher = await readEncryptedBlob(node.id, node.storageBackend);
        if (!cipher) throw new Error('Encrypted blob missing from local storage.');
        bytesToShare = await decryptFileOffThread(
          cipher,
          node.ivB64,
          node.fileKeyB64,
          node.id,
          node.name
        );
      } else {
        isMetadataOnly = true;
        const manifest = JSON.stringify({
          name: node.name,
          mimeType: node.mimeType,
          size: node.size,
          sha256: node.sha256,
          note: 'File exceeds 250 KB inline link cap; transfer full binary via WebRTC P2P.',
        });
        bytesToShare = new TextEncoder().encode(manifest).buffer;
      }
      const envelope = await createEncryptedShareLink(
        node.id,
        node.name,
        node.mimeType,
        node.size,
        bytesToShare,
        prefs.defaultDomain || 'afno.me'
      );
      await createShareCapability({
        resourceKind: 'drive',
        resourceId: node.id,
        resourceTitle: node.name,
        role,
        ttl,
        url: envelope.url,
        ivB64: envelope.ivB64,
        ciphertextB64: envelope.ciphertextB64,
        name: node.name,
        mimeType: node.mimeType,
        size: node.size,
        byoServer: prefs.byoServer,
      });
      const history = await listSharesForResource(node.id);
      setShareState({
        node,
        envelope,
        loading: false,
        verifyStatus: 'idle',
        isMetadataOnly,
        role,
        ttl,
        history,
      });
    } catch (err) {
      const history = await listSharesForResource(node.id).catch(() => []);
      setShareState({
        node,
        envelope: null,
        loading: false,
        error: toSafeErrorMessage(err, 'Failed to create encrypted share link.', 'drive.shareCreate'),
        verifyStatus: 'idle',
        role,
        ttl,
        history,
      });
    }
  };

  const handleVerifyShareDecrypt = async () => {
    if (!shareState?.envelope) return;
    try {
      const plain = await decryptShareEnvelopeWithFragment(
        shareState.envelope.ivB64,
        shareState.envelope.ciphertextB64,
        shareState.envelope.url
      );
      setShareState((prev) =>
        prev
          ? {
              ...prev,
              verifyStatus: 'ok',
              verifyMessage: `Decrypted ${formatBytes(plain.byteLength)} locally using #fragment key.`,
            }
          : prev
      );
    } catch (err) {
      setShareState((prev) =>
        prev
          ? {
              ...prev,
              verifyStatus: 'error',
              verifyMessage: toSafeErrorMessage(err, 'Round-trip decryption failed.', 'drive.shareVerify'),
            }
          : prev
      );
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
        void ingestDataTransfer(e.dataTransfer);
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
          className="flex flex-wrap items-center justify-between gap-2 border-b px-3 py-2.5 sm:px-4"
          style={{ borderColor: 'var(--border-hairline)' }}
        >
          <div className="flex min-w-0 items-center gap-1 text-[12.5px]">
            {breadcrumbChain.length > 0 && (
              <IconButton
                size="sm"
                className="min-w-[40px] md:hidden"
                onClick={() => {
                  const parentCrumb =
                    breadcrumbChain.length > 1
                      ? breadcrumbChain[breadcrumbChain.length - 2].id
                      : null;
                  setCurrentFolderId(parentCrumb);
                }}
                aria-label="Up one folder"
                title="Up one folder"
              >
                <ArrowLeft className="h-4 w-4" strokeWidth={1.5} />
              </IconButton>
            )}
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

          <div className="flex w-full items-center justify-between gap-2 sm:w-auto sm:justify-end">
            <div className="relative min-w-0 flex-1 sm:flex-initial">
              <Search
                className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2"
                strokeWidth={1.5}
                style={{ color: 'var(--text-faint)' }}
              />
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Filter files…"
                className="h-[30px] w-full pl-8 text-xs sm:w-44"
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
              <span className="hidden sm:inline">Folder</span>
            </Button>
            <Button variant="primary" size="sm" onClick={() => fileInputRef.current?.click()}>
              <Upload className="h-3.5 w-3.5" strokeWidth={1.5} />
              <span className="sm:hidden">Upload</span>
              <span className="hidden sm:inline">Encrypt &amp; Upload</span>
            </Button>
          </div>
        </div>

        {/* Batch AES-256-GCM Encryption Queue Bar */}
        {batchEncryptState && (
          <div
            className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2 text-xs"
            style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-rail)' }}
          >
            <div className="flex min-w-0 items-center gap-2">
              <ProgressArc
                value={batchEncryptState.completed / Math.max(1, batchEncryptState.total)}
                size={14}
              />
              <span className="truncate font-medium" style={{ color: 'var(--text-primary)' }}>
                Encrypting {batchEncryptState.currentName}
              </span>
            </div>
            <span className="font-mono-tabular text-[11px]" style={{ color: 'var(--text-muted)' }}>
              {batchEncryptState.completed + 1} / {batchEncryptState.total} files (AES-256-GCM)
            </span>
          </div>
        )}

        {/* Multi-Select Bulk Action Bar */}
        <DriveBatchBar
          selectedCount={selectedIds.size}
          selectedFileCount={
            nodes.filter((n) => selectedIds.has(n.id) && n.type === 'file').length
          }
          downloading={bulkDownloading}
          onDownloadSelected={() => void handleBulkDownload()}
          onPinSelected={() => void handleBulkPin()}
          onMoveSelected={() => setBulkMoveOpen(true)}
          onTrashSelected={() => void handleBulkTrash()}
          onClearSelection={() => setSelectedIds(new Set())}
        />

        {/* File List / Grid */}
        <div className="flex-1 overflow-y-auto">
          {viewMode === 'list' && (
            <div
              className="grid grid-cols-[28px_minmax(0,1fr)_auto] items-center border-b px-3 py-2 text-[11px] font-medium sm:grid-cols-[28px_minmax(0,1fr)_96px_110px_110px] sm:px-4"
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
              <span className="hidden text-right sm:block">Size</span>
              <span className="hidden text-right sm:block">Storage</span>
              <span className="hidden text-right sm:block">Modified</span>
              <span className="text-right sm:hidden">Actions</span>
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
                          className={`flex h-5 w-5 items-center justify-center rounded-[4px] border transition-opacity sm:h-4 sm:w-4 ${
                            checked ? 'opacity-100' : 'opacity-70 sm:opacity-0 sm:group-hover:opacity-100'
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
                  onClick={() => {
                    setSelectedNodeId(node.id);
                    if (typeof window !== 'undefined' && window.innerWidth < 768) {
                      if (node.type === 'folder') {
                        setCurrentFolderId(node.id);
                      } else {
                        onUpdatePrefs?.({ inspectorOpen: true });
                      }
                    }
                  }}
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
                  className="group grid cursor-pointer grid-cols-[28px_minmax(0,1fr)_auto] items-center border-b px-3 py-1.5 text-[12.5px] transition-colors hover:bg-[var(--bg-hover)] sm:grid-cols-[28px_minmax(0,1fr)_96px_110px_110px] sm:px-4 sm:py-0"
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
                    className={`flex h-5 w-5 items-center justify-center rounded-[4px] border transition-opacity sm:h-4 sm:w-4 ${
                      checked ? 'opacity-100' : 'opacity-65 sm:opacity-40 sm:group-hover:opacity-100'
                    }`}
                    style={{
                      borderColor: checked ? 'var(--accent)' : 'var(--border-strong)',
                      backgroundColor: checked ? 'var(--accent)' : 'transparent',
                      color: '#fff',
                    }}
                  >
                    {checked && <Check className="h-2.5 w-2.5" strokeWidth={2.2} />}
                  </button>
                  <div className="flex min-w-0 items-center gap-2.5">
                    {node.type === 'folder' ? (
                      <Folder className="h-4 w-4 shrink-0" strokeWidth={1.5} style={{ color: 'var(--accent)' }} />
                    ) : (
                      <File className="h-4 w-4 shrink-0" strokeWidth={1.5} style={{ color: 'var(--text-muted)' }} />
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate font-medium" style={{ color: selected ? 'var(--text-primary)' : 'var(--text-secondary)' }}>
                          {node.name}
                        </span>
                        {node.pinned && (
                          <Pin className="h-3 w-3 shrink-0" strokeWidth={1.5} style={{ color: 'var(--accent)' }} />
                        )}
                      </div>
                      <p className="font-mono-tabular mt-0.5 truncate text-[10.5px] sm:hidden" style={{ color: 'var(--text-faint)' }}>
                        {node.type === 'folder' ? 'Folder' : formatBytes(node.size)} · {formatRelativeTime(node.updatedAt)}
                      </p>
                    </div>
                    <span className="ml-auto hidden items-center gap-0.5 pr-2 sm:hidden sm:group-hover:flex">
                      {node.type === 'file' && (
                        <>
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
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleCreateShareLink(node);
                            }}
                            aria-label={`Encrypt and share ${node.name}`}
                            title="Create #key encrypted share link"
                            className="rounded p-1 hover:bg-[var(--bg-active)]"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            <Link2 className="h-3 w-3" strokeWidth={1.5} />
                          </button>
                        </>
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
                  </div>
                  <span className="flex items-center justify-end gap-1 sm:hidden">
                    {node.type === 'file' ? (
                      <IconButton
                        size="xs"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handlePreview(node);
                        }}
                        aria-label={`Preview ${node.name}`}
                      >
                        <Eye className="h-3.5 w-3.5" strokeWidth={1.5} />
                      </IconButton>
                    ) : (
                      <ChevronRight className="h-4 w-4" strokeWidth={1.5} style={{ color: 'var(--text-faint)' }} />
                    )}
                  </span>
                  <span className="font-mono-tabular hidden text-right text-[11px] sm:block" style={{ color: 'var(--text-muted)' }}>
                    {node.type === 'folder' ? '—' : formatBytes(node.size)}
                  </span>
                  <span className="font-mono-tabular hidden text-right text-[11px] sm:block" style={{ color: 'var(--text-faint)' }}>
                    {node.type === 'folder' ? '—' : (node.storageBackend ?? 'idb').toUpperCase()}
                  </span>
                  <span className="font-mono-tabular hidden text-right text-[11px] sm:block" style={{ color: 'var(--text-faint)' }}>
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
            <div className="nw-float space-y-1 px-6 py-4 text-center">
              <p className="text-[13px] font-medium">
                Drop files or folders to batch-encrypt into Afno Drive
              </p>
              <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                Encrypted locally with AES-256-GCM before saving to OPFS / IndexedDB
              </p>
            </div>
          </div>
        )}
          </>
        )}
      </section>

      {/* Right Drive Inspector & P2P Transfer Room (Docked lg+ · Slide-over drawer <1024px) */}
      <AdaptiveInspector
        open={driveMode === 'encrypted' && Boolean(prefs.inspectorOpen)}
        onClose={() => onUpdatePrefs?.({ inspectorOpen: false })}
        title={selectedNode ? selectedNode.name : 'Drive & P2P'}
        widthClass="w-[292px]"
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
                      <Button
                        variant="secondary"
                        size="sm"
                        fullWidth
                        onClick={() => void handleCreateShareLink(selectedNode)}
                      >
                        <Link2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                        Encrypt &amp; Share (#key)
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
      </AdaptiveInspector>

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

      {/* Zero-Knowledge #fragment Share Link Modal */}
      <ModalFrame
        open={Boolean(shareState)}
        onClose={() => setShareState(null)}
        ariaLabel="Encrypted share link"
        maxWidthClass="max-w-lg"
      >
        {shareState && (
          <div className="p-5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Link2 className="h-4 w-4" strokeWidth={1.5} style={{ color: 'var(--accent)' }} />
                <h3 className="text-[13.5px] font-semibold">Encrypt &amp; Share (#key)</h3>
              </div>
              <IconButton size="xs" onClick={() => setShareState(null)} aria-label="Close">
                <X className="h-4 w-4" strokeWidth={1.5} />
              </IconButton>
            </div>
            <p className="mt-1.5 text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
              The AES-256-GCM key lives strictly in the URL <code className="font-mono-tabular">#fragment</code>,
              so servers and HTTP logs never see the decryption key.
            </p>

            {shareState.loading ? (
              <div className="flex items-center gap-2 py-8 text-xs" style={{ color: 'var(--text-faint)' }}>
                <StatusMark variant="syncing" size={14} />
                Encrypting fresh share envelope…
              </div>
            ) : shareState.error ? (
              <p className="mt-4 text-xs" style={{ color: 'var(--semantic-err)' }}>
                {shareState.error}
              </p>
            ) : shareState.envelope ? (
              <div className="mt-4 space-y-3">
                <div className="grid grid-cols-2 gap-2.5">
                  <label className="text-[11px]" style={{ color: 'var(--text-faint)' }}>
                    Permission
                    <select
                      value={shareState.role}
                      onChange={(e) =>
                        void handleCreateShareLink(
                          shareState.node,
                          e.target.value as ShareRole,
                          shareState.ttl
                        )
                      }
                      className="nw-input mt-1 h-[32px] w-full px-2 text-xs"
                    >
                      <option value="view">Viewer (read-only)</option>
                      <option value="comment">Commenter</option>
                      <option value="edit">Editor</option>
                    </select>
                  </label>
                  <label className="text-[11px]" style={{ color: 'var(--text-faint)' }}>
                    Expiration
                    <select
                      value={shareState.ttl}
                      onChange={(e) =>
                        void handleCreateShareLink(
                          shareState.node,
                          shareState.role,
                          e.target.value as ShareTtlOption
                        )
                      }
                      className="nw-input mt-1 h-[32px] w-full px-2 text-xs"
                    >
                      <option value="1h">1 hour</option>
                      <option value="24h">24 hours</option>
                      <option value="7d">7 days</option>
                      <option value="none">No expiration</option>
                    </select>
                  </label>
                </div>

                <div>
                  <p className="text-[11px]" style={{ color: 'var(--text-faint)' }}>
                    {shareState.node.name} · {formatBytes(shareState.node.size)}
                    {shareState.isMetadataOnly ? ' · manifest envelope (>250 KB)' : ' · full ciphertext'}
                  </p>
                  <div className="mt-1.5 flex items-center gap-1.5">
                    <Input
                      mono
                      readOnly
                      value={shareState.envelope.url}
                      className="h-[32px] flex-1 text-[11px]"
                    />
                    <Button
                      variant="primary"
                      size="sm"
                      onClick={() => {
                        if (!shareState.envelope) return;
                        void navigator.clipboard.writeText(shareState.envelope.url);
                        onNotify('Zero-knowledge #key share link copied.', 'ok');
                      }}
                    >
                      <Copy className="h-3.5 w-3.5" strokeWidth={1.5} />
                      Copy
                    </Button>
                  </div>
                </div>

                <div
                  className="flex flex-wrap items-center justify-between gap-2 rounded-[6px] border px-3 py-2.5 text-xs"
                  style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-rail)' }}
                >
                  <span className="font-mono-tabular text-[11px]" style={{ color: 'var(--text-faint)' }}>
                    IV: {shareState.envelope.ivB64.slice(0, 14)}… · Cipher: {formatBytes(shareState.envelope.ciphertextB64.length)} b64
                  </span>
                  <Button
                    variant="secondary"
                    size="xs"
                    onClick={() => void handleVerifyShareDecrypt()}
                  >
                    <ShieldCheck className="h-3 w-3" strokeWidth={1.5} />
                    Verify Decrypt
                  </Button>
                </div>

                {shareState.verifyStatus === 'ok' && (
                  <p className="text-[11.5px]" style={{ color: 'var(--semantic-ok)' }}>
                    {shareState.verifyMessage}
                  </p>
                )}
                {shareState.verifyStatus === 'error' && (
                  <p className="text-[11.5px]" style={{ color: 'var(--semantic-err)' }}>
                    {shareState.verifyMessage}
                  </p>
                )}

                {shareState.history.length > 0 && (
                  <div className="space-y-1.5 border-t pt-3" style={{ borderColor: 'var(--border-hairline)' }}>
                    <p className="text-[11px] font-medium" style={{ color: 'var(--text-faint)' }}>
                      Issued share capabilities ({shareState.history.length})
                    </p>
                    <div className="max-h-32 divide-y overflow-y-auto rounded-[6px] border" style={{ borderColor: 'var(--border-hairline)' }}>
                      {shareState.history.map((item) => {
                        const valid = isShareCurrentlyValid(item);
                        return (
                          <div
                            key={item.id}
                            className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-[11px]"
                            style={{ borderColor: 'var(--border-hairline)' }}
                          >
                            <span className="font-mono-tabular truncate" style={{ color: valid ? 'var(--text-secondary)' : 'var(--text-faint)' }}>
                              {item.role} · {item.revoked ? 'revoked' : item.expiresAt ? `exp ${formatRelativeTime(item.expiresAt)}` : 'no expiry'}
                            </span>
                            {!item.revoked && (
                              <button
                                type="button"
                                onClick={() => {
                                  void revokeShareCapability(item.id, prefs.byoServer).then(async () => {
                                    const updated = await listSharesForResource(shareState.node.id);
                                    setShareState((prev) => (prev ? { ...prev, history: updated } : prev));
                                    onNotify('Revoked share link.', 'neutral');
                                  });
                                }}
                                className="font-medium hover:underline"
                                style={{ color: 'var(--semantic-err)' }}
                              >
                                Revoke
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            ) : null}

            <div className="mt-5 flex justify-end">
              <Button variant="ghost" size="sm" onClick={() => setShareState(null)}>
                Close
              </Button>
            </div>
          </div>
        )}
      </ModalFrame>
    </div>
  );
};
