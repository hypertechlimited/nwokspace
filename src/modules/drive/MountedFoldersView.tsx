import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ChevronRight,
  Download,
  Eye,
  File,
  FilePlus2,
  Folder,
  FolderOpen,
  FolderPlus,
  HardDrive,
  RefreshCw,
  Save,
  ShieldAlert,
  Trash2,
  Unlink,
  Upload,
  X,
} from 'lucide-react';
import { randomId, sha256Hex } from '../../core/crypto';
import { db, formatBytes } from '../../core/db';
import {
  createLocalSubfolder,
  deleteLocalEntry,
  ensureDirectoryPermission,
  isFileSystemAccessSupported,
  pickLocalDirectory,
  queryDirectoryPermission,
  readDecryptedDriveFile,
  readDirectoryEntries,
  replaceEncryptedDriveFile,
  saveBlobToEncryptedDrive,
  writeLocalBinaryFile,
  writeLocalTextFile,
  type LocalFsEntry,
} from '../../core/nativeApis';
import { recordDiagnostic, safeDbQuery, useMountedRef } from '../../core/safeAsync';
import type { DriveNode, LinkedFolderRecord, LinkedFolderSyncEntry } from '../../core/types';
import { sha256OffThread } from '../../core/workerClient';
import {
  Button,
  EmptyState,
  FieldLabel,
  IconButton,
  Input,
  ModalFrame,
  Textarea,
} from '../../components/ui/primitives';

interface MountedFoldersViewProps {
  onImportedToDrive: () => void;
  onNotify: (msg: string, tone?: 'neutral' | 'ok' | 'warn' | 'err') => void;
}

interface DirCrumb {
  name: string;
  handle: FileSystemDirectoryHandle;
}

interface SyncLocalFile {
  path: string;
  parentHandle: FileSystemDirectoryHandle;
  entry: LocalFsEntry;
}

interface SyncConflict {
  path: string;
  parentHandle: FileSystemDirectoryHandle;
  entry: LocalFsEntry;
  file: File;
  node: DriveNode;
  localHash: string;
}

const MAX_SYNC_FILE_BYTES = 64 * 1024 * 1024;

async function getSyncNodeId(
  folderId: string,
  path: string,
  kind: 'file' | 'folder'
): Promise<string> {
  const digest = await sha256Hex(JSON.stringify({
    domain: 'nwokspace-folder-sync-node-v1',
    folderId,
    path,
    kind,
  }));
  return `sync-${kind}-${digest}`;
}

function isEditableTextMime(name: string, mime: string): boolean {
  if (mime.startsWith('text/')) return true;
  if (mime === 'application/json' || mime === 'application/xml' || mime === 'application/javascript') return true;
  return /\.(txt|md|markdown|json|csv|ts|tsx|js|jsx|css|html|xml|yml|yaml|log|env|ini|sh)$/i.test(name);
}

export const MountedFoldersView: React.FC<MountedFoldersViewProps> = ({
  onImportedToDrive,
  onNotify,
}) => {
  const mountedRef = useMountedRef();
  const fsSupported = isFileSystemAccessSupported();
  const fallbackFolderRef = useRef<HTMLInputElement>(null);
  const uploadToDiskRef = useRef<HTMLInputElement>(null);

  const [folders, setFolders] = useState<LinkedFolderRecord[]>([]);
  const [activeFolderId, setActiveFolderId] = useState<string | null>(null);
  const [permissionState, setPermissionState] = useState<PermissionState>('granted');
  const [stack, setStack] = useState<DirCrumb[]>([]);
  const [entries, setEntries] = useState<LocalFsEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [fsError, setFsError] = useState<string | null>(null);

  // Dialogs
  const [newSubfolderOpen, setNewSubfolderOpen] = useState(false);
  const [newSubfolderName, setNewSubfolderName] = useState('');
  const [newFileOpen, setNewFileOpen] = useState(false);
  const [newFileName, setNewFileName] = useState('');
  const [newFileContent, setNewFileContent] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<LocalFsEntry | null>(null);

  // Preview / Direct Disk Editor
  const [editorState, setEditorState] = useState<{
    entry: LocalFsEntry;
    kind: 'text' | 'image' | 'pdf' | 'binary';
    text?: string;
    dirty?: boolean;
    blobUrl?: string;
    saving?: boolean;
  } | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [syncProgress, setSyncProgress] = useState({ done: 0, total: 0 });
  const [syncConflict, setSyncConflict] = useState<SyncConflict | null>(null);
  const [lastSyncAt, setLastSyncAt] = useState<number | null>(null);
  const [missingLocalPaths, setMissingLocalPaths] = useState(0);
  const syncLockRef = useRef(false);
  const syncConflictRef = useRef<SyncConflict | null>(null);
  const syncManifestRef = useRef<{
    folderId: string;
    manifest: Record<string, LinkedFolderSyncEntry>;
  } | null>(null);

  const activeFolder = folders.find((f) => f.id === activeFolderId) ?? null;
  const currentDir = stack.length > 0 ? stack[stack.length - 1] : null;

  const loadLinkedFolders = useCallback(async () => {
    const rows = await safeDbQuery(
      () => db.linkedFolders.orderBy('lastAccessedAt').reverse().toArray(),
      [],
      'fs.loadLinked'
    );
    if (!mountedRef.current) return;
    setFolders(rows);
    if (!activeFolderId && rows.length > 0) {
      setActiveFolderId(rows[0].id);
    }
  }, [activeFolderId, mountedRef]);

  useEffect(() => {
    void loadLinkedFolders();
  }, [loadLinkedFolders]);

  useEffect(() => {
    const url = editorState?.blobUrl;
    return () => {
      if (url) URL.revokeObjectURL(url);
    };
  }, [editorState?.blobUrl]);

  const refreshDir = useCallback(
    async (dirHandle: FileSystemDirectoryHandle) => {
      setLoading(true);
      setFsError(null);
      try {
        const perm = await queryDirectoryPermission(dirHandle, 'readwrite');
        if (!mountedRef.current) return;
        setPermissionState(perm);
        if (perm !== 'granted') {
          setEntries([]);
          return;
        }
        const list = await readDirectoryEntries(dirHandle);
        if (!mountedRef.current) return;
        setEntries(list);
      } catch (err) {
        recordDiagnostic('fs.readDir', err);
        if (mountedRef.current) {
          setFsError(err instanceof Error ? err.message : 'Unable to read folder contents.');
        }
      } finally {
        if (mountedRef.current) setLoading(false);
      }
    },
    [mountedRef]
  );

  const runFolderSync = useCallback(async (manual = false) => {
    if (!activeFolder || syncLockRef.current || syncConflictRef.current) return;
    syncLockRef.current = true;
    setSyncing(true);
    setFsError(null);
    let imported = 0;
    let downloaded = 0;
    let failed = 0;
    const oversizedPaths: string[] = [];
    let manifest: Record<string, LinkedFolderSyncEntry> = {
      ...(syncManifestRef.current?.folderId === activeFolder.id
        ? syncManifestRef.current.manifest
        : activeFolder.syncManifest ?? {}),
    };
    try {
      const permission = await queryDirectoryPermission(activeFolder.handle, 'readwrite');
      if (mountedRef.current) setPermissionState(permission);
      if (permission !== 'granted') {
        if (manual) onNotify('Grant read/write access before syncing this folder.', 'warn');
        return;
      }
      if (syncManifestRef.current?.folderId !== activeFolder.id) {
        const storedFolder = await db.linkedFolders.get(activeFolder.id);
        manifest = { ...(storedFolder?.syncManifest ?? activeFolder.syncManifest ?? {}) };
      }

      const files: SyncLocalFile[] = [];
      const walk = async (dir: FileSystemDirectoryHandle, prefix = ''): Promise<void> => {
        const children = await readDirectoryEntries(dir);
        for (const child of children) {
          const path = prefix ? `${prefix}/${child.name}` : child.name;
          if (child.kind === 'directory') {
            await walk(child.handle as FileSystemDirectoryHandle, path);
          } else {
            files.push({ path, parentHandle: dir, entry: child });
          }
        }
      };
      await walk(activeFolder.handle);
      setSyncProgress({ done: 0, total: files.length });

      let allNodes = await db.driveNodes.toArray();
      const currentPaths = new Set(files.map((item) => item.path));
      const missingPaths = Object.entries(manifest).filter(([path, checkpoint]) => {
        if (currentPaths.has(path)) return false;
        return allNodes.some((node) => node.id === checkpoint.nodeId && node.type === 'file');
      });
      setMissingLocalPaths(missingPaths.length);
      const ensureDriveParent = async (path: string): Promise<string | null> => {
        const segments = path.split('/').slice(0, -1).filter(Boolean);
        let parentId: string | null = null;
        const folderPathParts: string[] = [];
        for (const segment of segments) {
          folderPathParts.push(segment);
          let folder = allNodes.find(
            (node) => node.type === 'folder' && node.parentId === parentId && node.name === segment
          );
          if (!folder) {
            const now = Date.now();
            folder = {
              id: await getSyncNodeId(activeFolder.id, folderPathParts.join('/'), 'folder'),
              parentId,
              type: 'folder',
              name: segment,
              mimeType: 'inode/directory',
              size: 0,
              sha256: '',
              createdAt: now,
              updatedAt: now,
            };
            await db.driveNodes.put(folder);
            allNodes = [...allNodes, folder];
          }
          parentId = folder.id;
        }
        return parentId;
      };

      for (let index = 0; index < files.length; index += 1) {
        const item = files[index];
        try {
          const file = await (item.entry.handle as FileSystemFileHandle).getFile();
          if (file.size > MAX_SYNC_FILE_BYTES) {
            failed += 1;
            oversizedPaths.push(item.path);
            setSyncProgress({ done: index + 1, total: files.length });
            continue;
          }
          const checkpoint = manifest[item.path];
          const node = checkpoint ? await db.driveNodes.get(checkpoint.nodeId) : undefined;
          // Size and modification time can be preserved across edits, so each
          // eligible file gets a content hash on every scan.
          const localHash = await sha256OffThread(await file.arrayBuffer());

          if (!checkpoint || !node || node.type !== 'file') {
            const parentId = await ensureDriveParent(item.path);
            const deterministicNodeId = await getSyncNodeId(activeFolder.id, item.path, 'file');
            const created = await saveBlobToEncryptedDrive(
              file.name,
              file.type || item.entry.mimeType || 'application/octet-stream',
              file,
              parentId,
              deterministicNodeId
            );
            manifest[item.path] = {
              nodeId: created.id,
              localHash: created.sha256,
              driveHash: created.sha256,
              localSize: file.size,
              localModifiedAt: file.lastModified,
              lastSyncedAt: Date.now(),
            };
            imported += 1;
          } else {
            const localChanged = localHash !== checkpoint.localHash;
            const driveChanged = node.sha256 !== checkpoint.driveHash;
            if (localChanged && driveChanged && localHash !== node.sha256) {
              const conflict: SyncConflict = {
                path: item.path,
                parentHandle: item.parentHandle,
                entry: item.entry,
                file,
                node,
                localHash,
              };
              manifest = { ...manifest };
              await db.linkedFolders.update(activeFolder.id, { syncManifest: manifest });
              syncManifestRef.current = { folderId: activeFolder.id, manifest };
              syncConflictRef.current = conflict;
              setSyncConflict(conflict);
              setSyncProgress({ done: index, total: files.length });
              return;
            }

            if (localChanged && localHash !== node.sha256) {
              const updated = await replaceEncryptedDriveFile(node, file);
              manifest[item.path] = {
                nodeId: updated.id,
                localHash: localHash ?? updated.sha256,
                driveHash: updated.sha256,
                localSize: file.size,
                localModifiedAt: file.lastModified,
                lastSyncedAt: Date.now(),
              };
              imported += 1;
            } else if (driveChanged && !localChanged) {
              if (node.size > MAX_SYNC_FILE_BYTES) {
                oversizedPaths.push(item.path);
                throw new Error(`Skipped ${item.path}: Drive files over 64 MiB are not supported by folder sync.`);
              }
              const plaintext = await readDecryptedDriveFile(node);
              await writeLocalBinaryFile(
                item.parentHandle,
                item.entry.name,
                new Blob([plaintext], { type: node.mimeType })
              );
              const refreshed = await (item.entry.handle as FileSystemFileHandle).getFile();
              const refreshedHash = await sha256OffThread(await refreshed.arrayBuffer());
              manifest[item.path] = {
                nodeId: node.id,
                localHash: refreshedHash,
                driveHash: node.sha256,
                localSize: refreshed.size,
                localModifiedAt: refreshed.lastModified,
                lastSyncedAt: Date.now(),
              };
              downloaded += 1;
            } else {
              manifest[item.path] = {
                ...checkpoint,
                localHash,
                driveHash: node.sha256,
                localSize: file.size,
                localModifiedAt: file.lastModified,
                lastSyncedAt: Date.now(),
              };
            }
          }
        } catch (err) {
          failed += 1;
          if (err instanceof Error && err.message.startsWith('Unlock')) {
            setFsError(err.message);
          }
          recordDiagnostic('fs.batchSyncFile', err);
        }

        setSyncProgress({ done: index + 1, total: files.length });
        await db.linkedFolders.update(activeFolder.id, { syncManifest: manifest });
        syncManifestRef.current = { folderId: activeFolder.id, manifest };
        if ((index + 1) % 4 === 0) {
          await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
        }
      }

      const completedAt = Date.now();
      await db.linkedFolders.update(activeFolder.id, {
        syncManifest: manifest,
        lastAccessedAt: completedAt,
        permissionHint: 'granted',
      });
      syncManifestRef.current = { folderId: activeFolder.id, manifest };
      setLastSyncAt(completedAt);
      if (imported > 0) onImportedToDrive();
      if (manual || oversizedPaths.length > 0) {
        onNotify(
          failed
            ? `Sync finished with ${failed} file${failed === 1 ? '' : 's'} skipped.${oversizedPaths.length ? ` Files over 64 MiB: ${oversizedPaths.slice(0, 3).join(', ')}${oversizedPaths.length > 3 ? ', …' : ''}.` : ''}${missingPaths.length ? ` ${missingPaths.length} missing or renamed local path${missingPaths.length === 1 ? '' : 's'} still have Drive copies; review them manually.` : ''}`
            : `Sync complete · ${imported} updated in Drive · ${downloaded} written to disk.${missingPaths.length ? ` ${missingPaths.length} missing or renamed local path${missingPaths.length === 1 ? '' : 's'} still have Drive copies; review them manually.` : ''}`,
          failed || missingPaths.length > 0 ? 'warn' : 'ok'
        );
      }
    } catch (err) {
      recordDiagnostic('fs.batchSync', err);
      const message = err instanceof Error ? err.message : 'Folder sync failed.';
      setFsError(message);
      if (manual) onNotify(message, 'err');
    } finally {
      syncLockRef.current = false;
      if (mountedRef.current) setSyncing(false);
    }
  }, [activeFolder, mountedRef, onImportedToDrive, onNotify]);

  const resolveSyncConflict = async (choice: 'local' | 'drive' | 'both') => {
    const conflict = syncConflictRef.current;
    if (!activeFolder || !conflict) return;
    setSyncing(true);
    try {
      const latestNode = await db.driveNodes.get(conflict.node.id);
      if (!latestNode || latestNode.type !== 'file') {
        throw new Error('The Drive copy was removed while resolving this conflict.');
      }
      const latestFile = await (conflict.entry.handle as FileSystemFileHandle).getFile();
      if (latestFile.size > MAX_SYNC_FILE_BYTES) {
        throw new Error('Local sync files over 64 MiB are not supported.');
      }
      const latestLocalHash = await sha256OffThread(await latestFile.arrayBuffer());
      const storedFolder = await db.linkedFolders.get(activeFolder.id);
      const manifest = {
        ...(syncManifestRef.current?.folderId === activeFolder.id
          ? syncManifestRef.current.manifest
          : storedFolder?.syncManifest ?? activeFolder.syncManifest ?? {}),
      };
      if (choice === 'local') {
        const updated = await replaceEncryptedDriveFile(latestNode, latestFile);
        manifest[conflict.path] = {
          nodeId: updated.id,
          localHash: updated.sha256,
          driveHash: updated.sha256,
          localSize: latestFile.size,
          localModifiedAt: latestFile.lastModified,
          lastSyncedAt: Date.now(),
        };
      } else if (choice === 'drive') {
        if (latestNode.size > MAX_SYNC_FILE_BYTES) {
          throw new Error('Drive sync files over 64 MiB are not supported.');
        }
        const plaintext = await readDecryptedDriveFile(latestNode);
        await writeLocalBinaryFile(
          conflict.parentHandle,
          conflict.entry.name,
          new Blob([plaintext], { type: latestNode.mimeType })
        );
        const replacedFile = await (conflict.entry.handle as FileSystemFileHandle).getFile();
        const replacedHash = await sha256OffThread(await replacedFile.arrayBuffer());
        manifest[conflict.path] = {
          nodeId: latestNode.id,
          localHash: replacedHash,
          driveHash: latestNode.sha256,
          localSize: replacedFile.size,
          localModifiedAt: replacedFile.lastModified,
          lastSyncedAt: Date.now(),
        };
      } else {
        // Keep both versions in place and checkpoint each side independently.
        manifest[conflict.path] = {
          nodeId: latestNode.id,
          localHash: latestLocalHash,
          driveHash: latestNode.sha256,
          localSize: latestFile.size,
          localModifiedAt: latestFile.lastModified,
          lastSyncedAt: Date.now(),
        };
      }
      await db.linkedFolders.update(activeFolder.id, {
        syncManifest: manifest,
        lastAccessedAt: Date.now(),
        permissionHint: 'granted',
      });
      syncManifestRef.current = { folderId: activeFolder.id, manifest };
      syncConflictRef.current = null;
      setSyncConflict(null);
      setLastSyncAt(Date.now());
      if (choice === 'local') onImportedToDrive();
      onNotify(
        choice === 'local'
          ? `Kept the local version of "${conflict.path}".`
          : choice === 'drive'
            ? `Restored the Drive version of "${conflict.path}" to disk.`
            : `Kept one copy of "${conflict.path}" at each endpoint.`,
        'ok'
      );
      window.setTimeout(() => void runFolderSync(), 0);
    } catch (err) {
      recordDiagnostic('fs.resolveConflict', err);
      onNotify(err instanceof Error ? err.message : 'Could not resolve the file conflict.', 'err');
    } finally {
      setSyncing(false);
    }
  };

  useEffect(() => {
    if (!activeFolder || !activeFolder.backgroundSyncEnabled || permissionState !== 'granted') return;
    void runFolderSync();
    const intervalId = window.setInterval(() => {
      if (document.visibilityState === 'visible') void runFolderSync();
    }, 60_000);
    const onVisible = () => {
      if (document.visibilityState === 'visible') void runFolderSync();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(intervalId);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [activeFolder?.backgroundSyncEnabled, activeFolder?.id, permissionState, runFolderSync]);

  useEffect(() => {
    if (!activeFolder) {
      setStack([]);
      setEntries([]);
      return;
    }
    const rootCrumb: DirCrumb = { name: activeFolder.label, handle: activeFolder.handle };
    setStack([rootCrumb]);
    void refreshDir(activeFolder.handle);
  }, [activeFolder?.id, activeFolder?.label, activeFolder?.handle, refreshDir]);

  const handleMountFolder = async () => {
    setFsError(null);
    try {
      const handle = await pickLocalDirectory();
      const now = Date.now();
      const rec: LinkedFolderRecord = {
        id: `mount-${randomId(6)}`,
        label: handle.name || 'Local Folder',
        handle,
        createdAt: now,
        lastAccessedAt: now,
        permissionHint: 'granted',
      };
      await db.linkedFolders.put(rec);
      await loadLinkedFolders();
      setActiveFolderId(rec.id);
      onNotify(`Mounted "${rec.label}" with read/write access.`, 'ok');
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      recordDiagnostic('fs.mount', err);
      const msg =
        err instanceof Error ? err.message : 'Could not mount folder in this browser frame.';
      setFsError(msg);
      onNotify(msg, 'warn');
    }
  };

  const handleReauthorize = async () => {
    if (!activeFolder) return;
    const ok = await ensureDirectoryPermission(activeFolder.handle, 'readwrite');
    if (ok) {
      setPermissionState('granted');
      await db.linkedFolders.update(activeFolder.id, {
        lastAccessedAt: Date.now(),
        permissionHint: 'granted',
      });
      await refreshDir(currentDir?.handle ?? activeFolder.handle);
      onNotify(`Restored read/write access to "${activeFolder.label}".`, 'ok');
    } else {
      onNotify('Permission was denied.', 'warn');
    }
  };

  const handleUnmount = async (folder: LinkedFolderRecord) => {
    await db.linkedFolders.delete(folder.id);
    if (activeFolderId === folder.id) {
      setActiveFolderId(null);
      setStack([]);
      setEntries([]);
    }
    await loadLinkedFolders();
    onNotify(`Unmounted "${folder.label}". Your disk files were not modified.`, 'neutral');
  };

  const handleToggleBackgroundSync = async () => {
    if (!activeFolder) return;
    const enabled = !activeFolder.backgroundSyncEnabled;
    await db.linkedFolders.update(activeFolder.id, { backgroundSyncEnabled: enabled });
    setFolders((prev) =>
      prev.map((folder) =>
        folder.id === activeFolder.id ? { ...folder, backgroundSyncEnabled: enabled } : folder
      )
    );
    onNotify(
      enabled
        ? `Auto sync enabled for "${activeFolder.label}" while this Drive screen is open and the tab is visible.`
        : `Auto sync paused for "${activeFolder.label}".`,
      'neutral'
    );
  };

  const handleEnterSubdir = (entry: LocalFsEntry) => {
    if (entry.kind !== 'directory') return;
    const dir = entry.handle as FileSystemDirectoryHandle;
    setStack((prev) => [...prev, { name: entry.name, handle: dir }]);
    void refreshDir(dir);
  };

  const handleJumpCrumb = (index: number) => {
    const target = stack[index];
    if (!target) return;
    setStack((prev) => prev.slice(0, index + 1));
    void refreshDir(target.handle);
  };

  const handleOpenEntry = async (entry: LocalFsEntry) => {
    if (entry.kind === 'directory') {
      handleEnterSubdir(entry);
      return;
    }
    try {
      const file = await (entry.handle as FileSystemFileHandle).getFile();
      if (isEditableTextMime(entry.name, file.type)) {
        const text = await file.text();
        setEditorState({ entry, kind: 'text', text, dirty: false });
      } else if (file.type.startsWith('image/')) {
        setEditorState({
          entry,
          kind: 'image',
          blobUrl: URL.createObjectURL(file),
        });
      } else if (file.type === 'application/pdf') {
        setEditorState({
          entry,
          kind: 'pdf',
          blobUrl: URL.createObjectURL(file),
        });
      } else {
        setEditorState({
          entry,
          kind: 'binary',
          blobUrl: URL.createObjectURL(file),
        });
      }
    } catch (err) {
      recordDiagnostic('fs.openFile', err);
      onNotify(`Could not open ${entry.name}.`, 'err');
    }
  };

  const handleSaveEditorText = async () => {
    if (!editorState || editorState.kind !== 'text' || !currentDir) return;
    const allowed = await ensureDirectoryPermission(currentDir.handle, 'readwrite');
    if (!allowed) {
      onNotify('Write permission required to save to disk.', 'warn');
      return;
    }
    setEditorState((prev) => (prev ? { ...prev, saving: true } : null));
    try {
      await writeLocalTextFile(currentDir.handle, editorState.entry.name, editorState.text ?? '');
      setEditorState((prev) => (prev ? { ...prev, dirty: false, saving: false } : null));
      await refreshDir(currentDir.handle);
      onNotify(`Saved "${editorState.entry.name}" directly to disk.`, 'ok');
    } catch (err) {
      recordDiagnostic('fs.saveText', err);
      setEditorState((prev) => (prev ? { ...prev, saving: false } : null));
      onNotify('Failed to write file to disk.', 'err');
    }
  };

  const handleCopyToEncryptedDrive = async (entry: LocalFsEntry) => {
    if (entry.kind !== 'file') return;
    try {
      const file = await (entry.handle as FileSystemFileHandle).getFile();
      await saveBlobToEncryptedDrive(file.name, file.type || 'application/octet-stream', file);
      onImportedToDrive();
      onNotify(`Copied "${file.name}" into encrypted Drive.`, 'ok');
    } catch (err) {
      recordDiagnostic('fs.importToDrive', err);
      onNotify('Failed to copy file into encrypted Drive.', 'err');
    }
  };

  const handleCreateSubfolder = async () => {
    const name = newSubfolderName.trim();
    if (!name || !currentDir) return;
    const allowed = await ensureDirectoryPermission(currentDir.handle, 'readwrite');
    if (!allowed) return;
    try {
      await createLocalSubfolder(currentDir.handle, name);
      setNewSubfolderName('');
      setNewSubfolderOpen(false);
      await refreshDir(currentDir.handle);
      onNotify(`Created folder "${name}" on disk.`, 'ok');
    } catch (err) {
      recordDiagnostic('fs.mkdir', err);
      onNotify('Could not create folder on disk.', 'err');
    }
  };

  const handleCreateTextFile = async () => {
    const name = newFileName.trim();
    if (!name || !currentDir) return;
    const allowed = await ensureDirectoryPermission(currentDir.handle, 'readwrite');
    if (!allowed) return;
    try {
      await writeLocalTextFile(currentDir.handle, name, newFileContent);
      setNewFileName('');
      setNewFileContent('');
      setNewFileOpen(false);
      await refreshDir(currentDir.handle);
      onNotify(`Created "${name}" on disk.`, 'ok');
    } catch (err) {
      recordDiagnostic('fs.createFile', err);
      onNotify('Could not write new file to disk.', 'err');
    }
  };

  const handleUploadFilesToDisk = async (files: FileList | null) => {
    if (!files || files.length === 0 || !currentDir) return;
    const allowed = await ensureDirectoryPermission(currentDir.handle, 'readwrite');
    if (!allowed) return;
    let saved = 0;
    for (const file of Array.from(files)) {
      try {
        await writeLocalBinaryFile(currentDir.handle, file.name, file);
        saved += 1;
      } catch (err) {
        recordDiagnostic('fs.writeUpload', err);
      }
    }
    await refreshDir(currentDir.handle);
    onNotify(`Wrote ${saved} file${saved === 1 ? '' : 's'} to disk.`, saved > 0 ? 'ok' : 'err');
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget || !currentDir) return;
    const allowed = await ensureDirectoryPermission(currentDir.handle, 'readwrite');
    if (!allowed) return;
    try {
      await deleteLocalEntry(currentDir.handle, deleteTarget.name, true);
      setDeleteTarget(null);
      await refreshDir(currentDir.handle);
      onNotify(`Deleted "${deleteTarget.name}" from disk.`, 'neutral');
    } catch (err) {
      recordDiagnostic('fs.delete', err);
      onNotify('Could not delete entry from disk.', 'err');
    }
  };

  // Fallback import for browsers without File System Access API
  const handleFallbackImport = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    let count = 0;
    for (const file of Array.from(files)) {
      try {
        await saveBlobToEncryptedDrive(file.name, file.type || 'application/octet-stream', file);
        count += 1;
      } catch (err) {
        recordDiagnostic('fs.fallbackImport', err);
      }
    }
    onImportedToDrive();
    onNotify(`Imported ${count} file${count === 1 ? '' : 's'} into encrypted Drive.`, 'ok');
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <input
        ref={uploadToDiskRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          void handleUploadFilesToDisk(e.target.files);
          e.target.value = '';
        }}
      />
      <input
        ref={fallbackFolderRef}
        type="file"
        multiple
        {...({ webkitdirectory: '' } as React.InputHTMLAttributes<HTMLInputElement>)}
        className="hidden"
        onChange={(e) => {
          void handleFallbackImport(e.target.files);
          e.target.value = '';
        }}
      />

      {/* Mounted Toolbar */}
      <div
        className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2.5"
        style={{ borderColor: 'var(--border-hairline)' }}
      >
        <div className="flex min-w-0 flex-wrap items-center gap-1 text-[12.5px]">
          {stack.length === 0 ? (
            <span className="font-medium" style={{ color: 'var(--text-muted)' }}>
              Mounted local folders
            </span>
          ) : (
            stack.map((crumb, idx) => (
              <React.Fragment key={`${crumb.name}-${idx}`}>
                {idx > 0 && (
                  <ChevronRight className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} style={{ color: 'var(--text-faint)' }} />
                )}
                <button
                  type="button"
                  onClick={() => handleJumpCrumb(idx)}
                  className="truncate rounded px-1 py-0.5 font-medium hover:underline"
                  style={{
                    color: idx === stack.length - 1 ? 'var(--text-primary)' : 'var(--text-muted)',
                  }}
                >
                  {crumb.name}
                </button>
              </React.Fragment>
            ))
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {activeFolder && permissionState === 'granted' && (
            <>
              <span className="hidden text-[10.5px] sm:inline" style={{ color: 'var(--text-faint)' }}>
                {syncing
                  ? `Syncing ${syncProgress.done}/${syncProgress.total}`
                  : missingLocalPaths > 0
                    ? `${missingLocalPaths} missing/renamed · Drive copy kept`
                  : activeFolder.backgroundSyncEnabled
                    ? 'Auto sync · open & visible'
                    : lastSyncAt
                    ? `Synced ${new Date(lastSyncAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`
                    : 'Auto sync off'}
              </span>
              <Button variant="secondary" size="xs" onClick={() => void handleToggleBackgroundSync()}>
                {activeFolder.backgroundSyncEnabled ? 'Pause Auto' : 'Enable Auto'}
              </Button>
              <Button
                variant="secondary"
                size="xs"
                disabled={syncing || Boolean(syncConflict)}
                onClick={() => void runFolderSync(true)}
              >
                <RefreshCw className={`h-3.5 w-3.5 ${syncing ? 'animate-spin' : ''}`} strokeWidth={1.5} />
                {syncing ? 'Syncing' : 'Sync Now'}
              </Button>
            </>
          )}
          {currentDir && permissionState === 'granted' && (
            <>
              <Button variant="secondary" size="xs" onClick={() => setNewFileOpen(true)}>
                <FilePlus2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                New File
              </Button>
              <Button variant="secondary" size="xs" onClick={() => setNewSubfolderOpen(true)}>
                <FolderPlus className="h-3.5 w-3.5" strokeWidth={1.5} />
                Folder
              </Button>
              <Button variant="secondary" size="xs" onClick={() => uploadToDiskRef.current?.click()}>
                <Upload className="h-3.5 w-3.5" strokeWidth={1.5} />
                Write Files
              </Button>
              <IconButton
                size="xs"
                aria-label="Refresh folder"
                onClick={() => void refreshDir(currentDir.handle)}
              >
                <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.5} />
              </IconButton>
            </>
          )}
          <Button variant="primary" size="sm" onClick={() => void handleMountFolder()}>
            <FolderOpen className="h-3.5 w-3.5" strokeWidth={1.5} />
            Mount Folder
          </Button>
        </div>
      </div>

      {/* Body Layout: Mounted List Rail + Entries */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Left List of Mounted Handles */}
        <aside
          className="hidden w-[224px] shrink-0 overflow-y-auto border-r p-3 md:block"
          style={{
            borderColor: 'var(--border-hairline)',
            backgroundColor: 'var(--bg-rail)',
          }}
        >
          <p className="mb-2 px-1.5 text-[11px] font-medium" style={{ color: 'var(--text-faint)' }}>
            Mounted on disk
          </p>
          {folders.length === 0 ? (
            <p className="px-1.5 text-xs leading-relaxed" style={{ color: 'var(--text-faint)' }}>
              No local folders mounted yet.
            </p>
          ) : (
            <div className="space-y-0.5">
              {folders.map((folder) => {
                const active = folder.id === activeFolderId;
                return (
                  <div
                    key={folder.id}
                    className="group flex items-center justify-between gap-1 rounded-[6px] px-2 py-1.5 transition-colors"
                    style={{
                      backgroundColor: active ? 'var(--bg-active)' : 'transparent',
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => setActiveFolderId(folder.id)}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left text-[12.5px] font-medium"
                      style={{ color: active ? 'var(--text-primary)' : 'var(--text-muted)' }}
                    >
                      <FolderOpen className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} />
                      <span className="truncate">{folder.label}</span>
                    </button>
                    <IconButton
                      size="xs"
                      aria-label={`Unmount ${folder.label}`}
                      title="Unmount folder"
                      className="opacity-0 transition-opacity group-hover:opacity-100"
                      onClick={() => void handleUnmount(folder)}
                    >
                      <Unlink className="h-3 w-3" strokeWidth={1.5} />
                    </IconButton>
                  </div>
                );
              })}
            </div>
          )}
        </aside>

        {/* Entries Pane */}
        <div className="flex-1 overflow-y-auto p-4">
          {!fsSupported && (
            <div
              className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-[8px] border px-4 py-3 text-xs"
              style={{
                borderColor: 'var(--semantic-warn)',
                backgroundColor: 'var(--semantic-warn-subtle)',
                color: 'var(--text-primary)',
              }}
            >
              <span className="flex items-center gap-2">
                <ShieldAlert className="h-4 w-4 shrink-0" strokeWidth={1.5} style={{ color: 'var(--semantic-warn)' }} />
                Direct read/write directory handles are unavailable in this browser. Import a folder into encrypted Drive instead.
              </span>
              <Button variant="secondary" size="xs" onClick={() => fallbackFolderRef.current?.click()}>
                Import Folder Copy
              </Button>
            </div>
          )}

          {fsError && (
            <div
              className="mb-4 rounded-[8px] border px-4 py-3 text-xs"
              style={{
                borderColor: 'var(--semantic-err)',
                backgroundColor: 'var(--semantic-err-subtle)',
                color: 'var(--semantic-err)',
              }}
            >
              {fsError}
            </div>
          )}

          {!activeFolder ? (
            <EmptyState
              icon={<FolderOpen className="h-5 w-5" strokeWidth={1.5} />}
              title="Mount a local folder"
              description="Link a real folder on your computer for direct read and write access inside nWokspace without copying everything into IndexedDB."
              action={
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <Button variant="primary" size="sm" onClick={() => void handleMountFolder()}>
                    <FolderOpen className="h-3.5 w-3.5" strokeWidth={1.5} />
                    Mount Folder
                  </Button>
                  <Button variant="secondary" size="sm" onClick={() => fallbackFolderRef.current?.click()}>
                    Import Copy to Drive
                  </Button>
                </div>
              }
            />
          ) : permissionState !== 'granted' ? (
            <EmptyState
              icon={<ShieldAlert className="h-5 w-5" strokeWidth={1.5} />}
              title={`Re-authorize "${activeFolder.label}"`}
              description="Browsers pause local disk write permission between reloads. Click below to restore read/write access."
              action={
                <Button variant="primary" size="sm" onClick={() => void handleReauthorize()}>
                  Grant Read/Write Access
                </Button>
              }
            />
          ) : loading ? (
            <div className="space-y-2">
              {[0, 1, 2, 3].map((i) => (
                <div
                  key={i}
                  className="h-[42px] animate-pulse rounded-[6px] border"
                  style={{
                    borderColor: 'var(--border-hairline)',
                    backgroundColor: 'var(--bg-rail)',
                  }}
                />
              ))}
            </div>
          ) : entries.length === 0 ? (
            <EmptyState
              icon={<Folder className="h-5 w-5" strokeWidth={1.5} />}
              title="This folder is empty"
              description="Create a subfolder, write a new text file, or copy files directly onto disk."
              action={
                <div className="flex items-center gap-2">
                  <Button variant="secondary" size="sm" onClick={() => setNewFileOpen(true)}>
                    New File
                  </Button>
                  <Button variant="secondary" size="sm" onClick={() => setNewSubfolderOpen(true)}>
                    New Folder
                  </Button>
                </div>
              }
            />
          ) : (
            <div
              className="divide-y rounded-[8px] border"
              style={{
                borderColor: 'var(--border-hairline)',
                backgroundColor: 'var(--bg-canvas)',
              }}
            >
              {entries.map((entry) => (
                <div
                  key={`${entry.kind}-${entry.name}`}
                  className="flex h-[42px] items-center justify-between gap-3 px-3.5 transition-colors hover:bg-[var(--bg-hover)]"
                  style={{ borderColor: 'var(--border-hairline)' }}
                >
                  <button
                    type="button"
                    onClick={() => void handleOpenEntry(entry)}
                    className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                  >
                    {entry.kind === 'directory' ? (
                      <Folder className="h-4 w-4 shrink-0" strokeWidth={1.5} style={{ color: 'var(--accent)' }} />
                    ) : (
                      <File className="h-4 w-4 shrink-0" strokeWidth={1.5} style={{ color: 'var(--text-faint)' }} />
                    )}
                    <span
                      className="truncate text-[12.5px] font-medium"
                      style={{ color: 'var(--text-primary)' }}
                    >
                      {entry.name}
                    </span>
                  </button>

                  <div className="flex shrink-0 items-center gap-2">
                    <span
                      className="hidden font-mono-tabular text-[11px] sm:inline"
                      style={{ color: 'var(--text-faint)' }}
                    >
                      {entry.kind === 'directory' ? 'Folder' : formatBytes(entry.size)}
                    </span>
                    {entry.kind === 'file' && (
                      <>
                        <IconButton
                          size="xs"
                          title="Preview or edit"
                          aria-label={`Open ${entry.name}`}
                          onClick={() => void handleOpenEntry(entry)}
                        >
                          <Eye className="h-3.5 w-3.5" strokeWidth={1.5} />
                        </IconButton>
                        <IconButton
                          size="xs"
                          title="Copy into encrypted Drive"
                          aria-label={`Copy ${entry.name} to encrypted Drive`}
                          onClick={() => void handleCopyToEncryptedDrive(entry)}
                        >
                          <HardDrive className="h-3.5 w-3.5" strokeWidth={1.5} />
                        </IconButton>
                      </>
                    )}
                    <IconButton
                      size="xs"
                      title="Delete from disk"
                      aria-label={`Delete ${entry.name}`}
                      onClick={() => setDeleteTarget(entry)}
                    >
                      <Trash2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                    </IconButton>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* New Subfolder Modal */}
      <ModalFrame
        open={newSubfolderOpen}
        onClose={() => setNewSubfolderOpen(false)}
        ariaLabel="Create subfolder on disk"
        maxWidthClass="max-w-sm"
      >
        <div className="space-y-4 p-5">
          <h3 className="text-[14px] font-semibold">New folder on disk</h3>
          <FieldLabel label="Folder name">
            <Input
              autoFocus
              value={newSubfolderName}
              onChange={(e) => setNewSubfolderName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleCreateSubfolder();
              }}
              placeholder="e.g. Assets"
            />
          </FieldLabel>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => setNewSubfolderOpen(false)}>
              Cancel
            </Button>
            <Button variant="primary" size="sm" onClick={() => void handleCreateSubfolder()}>
              Create
            </Button>
          </div>
        </div>
      </ModalFrame>

      {/* New Text File Modal */}
      <ModalFrame
        open={newFileOpen}
        onClose={() => setNewFileOpen(false)}
        ariaLabel="Create file on disk"
        maxWidthClass="max-w-md"
      >
        <div className="space-y-4 p-5">
          <h3 className="text-[14px] font-semibold">New text file on disk</h3>
          <FieldLabel label="Filename">
            <Input
              autoFocus
              value={newFileName}
              onChange={(e) => setNewFileName(e.target.value)}
              placeholder="notes.md"
            />
          </FieldLabel>
          <FieldLabel label="Initial contents">
            <Textarea
              rows={5}
              value={newFileContent}
              onChange={(e) => setNewFileContent(e.target.value)}
              placeholder="Write Markdown, JSON, or plain text…"
              className="font-mono-tabular text-xs"
            />
          </FieldLabel>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => setNewFileOpen(false)}>
              Cancel
            </Button>
            <Button variant="primary" size="sm" onClick={() => void handleCreateTextFile()}>
              Write to Disk
            </Button>
          </div>
        </div>
      </ModalFrame>

      {/* Sync Conflict Modal */}
      <ModalFrame
        open={Boolean(syncConflict)}
        onClose={() => undefined}
        ariaLabel={syncConflict ? `Resolve sync conflict for ${syncConflict.path}` : 'Resolve sync conflict'}
        maxWidthClass="max-w-lg"
      >
        {syncConflict && (
          <div className="space-y-4 p-5">
            <div>
              <h3 className="text-[14px] font-semibold">Both copies changed</h3>
              <p className="mt-1 break-all text-xs" style={{ color: 'var(--text-muted)' }}>
                {syncConflict.path}
              </p>
              <p className="mt-3 text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                The local file and encrypted Drive copy have both changed since their last sync. Choose which copy to use, or keep both: one copy on this device and one copy in encrypted Drive.
              </p>
            </div>
            <div
              className="grid gap-2 rounded-[8px] border p-3 text-[11.5px] sm:grid-cols-2"
              style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-rail)' }}
            >
              <div>
                <p className="font-medium">On this device</p>
                <p style={{ color: 'var(--text-faint)' }}>{formatBytes(syncConflict.file.size)}</p>
              </div>
              <div>
                <p className="font-medium">Encrypted Drive</p>
                <p style={{ color: 'var(--text-faint)' }}>{formatBytes(syncConflict.node.size)}</p>
              </div>
            </div>
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="secondary" size="sm" disabled={syncing} onClick={() => void resolveSyncConflict('both')}>
                Keep Both
              </Button>
              <Button variant="secondary" size="sm" disabled={syncing} onClick={() => void resolveSyncConflict('drive')}>
                Use Drive Copy
              </Button>
              <Button variant="primary" size="sm" disabled={syncing} onClick={() => void resolveSyncConflict('local')}>
                Use Local Copy
              </Button>
            </div>
          </div>
        )}
      </ModalFrame>

      {/* Confirm Delete Modal */}
      <ModalFrame
        open={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        ariaLabel="Confirm delete from disk"
        maxWidthClass="max-w-sm"
      >
        <div className="space-y-4 p-5">
          <h3 className="text-[14px] font-semibold">Delete from disk?</h3>
          <p className="text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
            This permanently removes <strong style={{ color: 'var(--text-primary)' }}>{deleteTarget?.name}</strong> from your mounted local folder. It bypasses nWokspace Trash.
          </p>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => setDeleteTarget(null)}>
              Cancel
            </Button>
            <Button variant="danger" size="sm" onClick={() => void handleConfirmDelete()}>
              Delete Permanently
            </Button>
          </div>
        </div>
      </ModalFrame>

      {/* File Preview & Direct Disk Editor Modal */}
      <ModalFrame
        open={Boolean(editorState)}
        onClose={() => setEditorState(null)}
        ariaLabel={editorState ? `Open ${editorState.entry.name}` : 'Disk file preview'}
        maxWidthClass="max-w-3xl"
      >
        {editorState && (
          <div className="flex flex-col">
            <div
              className="flex items-center justify-between gap-3 border-b px-5 py-3"
              style={{ borderColor: 'var(--border-hairline)' }}
            >
              <div className="min-w-0">
                <p className="truncate text-[13px] font-semibold">{editorState.entry.name}</p>
                <p className="font-mono-tabular text-[11px]" style={{ color: 'var(--text-faint)' }}>
                  {formatBytes(editorState.entry.size)}
                  {editorState.dirty ? ' · Unsaved changes' : ''}
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {editorState.kind === 'text' && (
                  <Button
                    variant="accent"
                    size="xs"
                    disabled={editorState.saving || !editorState.dirty}
                    onClick={() => void handleSaveEditorText()}
                  >
                    <Save className="h-3 w-3" strokeWidth={1.5} />
                    {editorState.saving ? 'Saving…' : 'Save to Disk'}
                  </Button>
                )}
                {editorState.blobUrl && (
                  <a
                    href={editorState.blobUrl}
                    download={editorState.entry.name}
                    className="inline-flex h-[26px] items-center gap-1.5 rounded-[6px] border px-2.5 text-[11.5px] font-medium hover:bg-[var(--bg-hover)]"
                    style={{
                      borderColor: 'var(--border-hairline)',
                      color: 'var(--text-secondary)',
                    }}
                  >
                    <Download className="h-3 w-3" strokeWidth={1.5} />
                    Download
                  </a>
                )}
                <IconButton size="xs" aria-label="Close preview" onClick={() => setEditorState(null)}>
                  <X className="h-3.5 w-3.5" strokeWidth={1.5} />
                </IconButton>
              </div>
            </div>

            <div className="p-4">
              {editorState.kind === 'text' ? (
                <Textarea
                  value={editorState.text ?? ''}
                  onChange={(e) =>
                    setEditorState((prev) =>
                      prev ? { ...prev, text: e.target.value, dirty: true } : null
                    )
                  }
                  rows={18}
                  className="font-mono-tabular w-full text-xs leading-relaxed"
                />
              ) : editorState.kind === 'image' && editorState.blobUrl ? (
                <img
                  src={editorState.blobUrl}
                  alt={editorState.entry.name}
                  className="mx-auto max-h-[65vh] rounded-[6px] object-contain"
                />
              ) : editorState.kind === 'pdf' && editorState.blobUrl ? (
                <iframe
                  title={editorState.entry.name}
                  src={editorState.blobUrl}
                  className="h-[65vh] w-full rounded-[6px] border"
                  style={{ borderColor: 'var(--border-hairline)' }}
                />
              ) : (
                <EmptyState
                  icon={<File className="h-5 w-5" strokeWidth={1.5} />}
                  title="Binary file preview unavailable"
                  description="You can copy this file into encrypted Drive or download it."
                  action={
                    <Button
                      variant="primary"
                      size="sm"
                      onClick={() => void handleCopyToEncryptedDrive(editorState.entry)}
                    >
                      Copy to Encrypted Drive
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
