import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeftRight,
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
import { randomId } from '../../core/crypto';
import { db, formatBytes, formatRelativeTime } from '../../core/db';
import { toSafeErrorMessage } from '../../core/safeError';
import { filterByVault, getActiveVaultId } from '../../core/vaultScope';
import {
  executeBatchSync,
  scanFolderSyncDiff,
  type ConflictResolution,
  type SyncBatchProgress,
  type SyncDiffItem,
  type SyncScanSummary,
} from '../../core/driveSync';
import {
  createLocalSubfolder,
  deleteLocalEntry,
  ensureDirectoryPermission,
  isFileSystemAccessSupported,
  pickLocalDirectory,
  queryDirectoryPermission,
  readDirectoryEntries,
  saveBlobToEncryptedDrive,
  writeLocalBinaryFile,
  writeLocalTextFile,
  type LocalFsEntry,
} from '../../core/nativeApis';
import { recordDiagnostic, safeDbQuery, useMountedRef } from '../../core/safeAsync';
import type { LinkedFolderRecord } from '../../core/types';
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

  // Batch Sync & Conflict Resolution
  const [autoSyncSec, setAutoSyncSec] = useState<number>(0);
  const [syncModalOpen, setSyncModalOpen] = useState(false);
  const [scanningSync, setScanningSync] = useState(false);
  const [syncSummary, setSyncSummary] = useState<SyncScanSummary | null>(null);
  const [syncItems, setSyncItems] = useState<SyncDiffItem[]>([]);
  const [syncProgress, setSyncProgress] = useState<SyncBatchProgress | null>(null);
  const [syncRunning, setSyncRunning] = useState(false);
  const [lastSyncLabel, setLastSyncLabel] = useState<string>('');
  const syncAbortRef = useRef<AbortController | null>(null);

  const activeFolder = folders.find((f) => f.id === activeFolderId) ?? null;
  const currentDir = stack.length > 0 ? stack[stack.length - 1] : null;

  const loadLinkedFolders = useCallback(async () => {
    const rows = await safeDbQuery(
      () => db.linkedFolders.orderBy('lastAccessedAt').reverse().toArray(),
      [],
      'fs.loadLinked'
    );
    if (!mountedRef.current) return;
    const scoped = filterByVault(rows);
    setFolders(scoped);
    if (!activeFolderId && scoped.length > 0) {
      setActiveFolderId(scoped[0].id);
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
          setFsError(toSafeErrorMessage(err, 'Unable to read folder contents.', 'mountedFolders.read'));
        }
      } finally {
        if (mountedRef.current) setLoading(false);
      }
    },
    [mountedRef]
  );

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
        vaultId: getActiveVaultId(),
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
      const msg = toSafeErrorMessage(
        err,
        'Could not mount folder in this browser frame.',
        'mountedFolders.mount'
      );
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

  // Batch Sync & Conflict Resolution Handlers
  const runSyncScan = useCallback(
    async (openModal = true) => {
      if (!activeFolder || permissionState !== 'granted') return;
      setScanningSync(true);
      setSyncProgress(null);
      try {
        const summary = await scanFolderSyncDiff(
          activeFolder.id,
          currentDir?.handle ?? activeFolder.handle
        );
        if (!mountedRef.current) return;
        setSyncSummary(summary);
        setSyncItems(summary.items);
        if (openModal) setSyncModalOpen(true);
      } catch (err) {
        recordDiagnostic('sync.scan', err);
        onNotify('Failed to scan folder differences.', 'err');
      } finally {
        if (mountedRef.current) setScanningSync(false);
      }
    },
    [activeFolder, currentDir?.handle, permissionState, mountedRef, onNotify]
  );

  const handleRunBatchSync = useCallback(
    async (itemsOverride?: SyncDiffItem[], silent = false) => {
      if (!activeFolder || syncRunning) return;
      const targetHandle = currentDir?.handle ?? activeFolder.handle;
      const toRun = itemsOverride ?? syncItems;
      const controller = new AbortController();
      syncAbortRef.current = controller;
      setSyncRunning(true);
      try {
        const result = await executeBatchSync(activeFolder.id, targetHandle, toRun, {
          signal: controller.signal,
          onProgress: (p) => {
            if (mountedRef.current) setSyncProgress({ ...p });
          },
        });
        if (!mountedRef.current) return;
        setLastSyncLabel(
          `Synced ${result.pulled} in · ${result.pushed} out${
            result.conflictsCopied > 0 ? ` · ${result.conflictsCopied} dual-copied` : ''
          }`
        );
        onImportedToDrive();
        await refreshDir(targetHandle);
        if (!silent) {
          onNotify(
            result.errors.length > 0
              ? `Batch sync completed with ${result.errors.length} error(s).`
              : `Sync complete (${result.pulled} pulled, ${result.pushed} pushed, ${result.conflictsCopied} preserved as both).`,
            result.errors.length > 0 ? 'warn' : 'ok'
          );
        }
        const refreshed = await scanFolderSyncDiff(activeFolder.id, targetHandle);
        if (mountedRef.current) {
          setSyncSummary(refreshed);
          setSyncItems(refreshed.items);
        }
      } finally {
        syncAbortRef.current = null;
        if (mountedRef.current) setSyncRunning(false);
      }
    },
    [activeFolder, currentDir?.handle, syncItems, syncRunning, mountedRef, onImportedToDrive, refreshDir, onNotify]
  );

  // Background auto-sync (never silently overwrites conflicts)
  useEffect(() => {
    if (!autoSyncSec || !activeFolder || permissionState !== 'granted') return;
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'visible' || syncRunning) return;
      void (async () => {
        try {
          const targetHandle = currentDir?.handle ?? activeFolder.handle;
          const summary = await scanFolderSyncDiff(activeFolder.id, targetHandle);
          if (!mountedRef.current) return;
          setSyncSummary(summary);
          setSyncItems(summary.items);
          if (summary.conflictCount > 0) {
            setLastSyncLabel(`${summary.conflictCount} conflict(s) paused auto-sync`);
            return;
          }
          const pending = summary.items.filter((i) => i.kind === 'pull' || i.kind === 'push');
          if (pending.length > 0) {
            await handleRunBatchSync(summary.items, true);
          }
        } catch (err) {
          recordDiagnostic('sync.background', err);
        }
      })();
    }, autoSyncSec * 1000);
    return () => window.clearInterval(timer);
  }, [autoSyncSec, activeFolder, currentDir?.handle, permissionState, syncRunning, mountedRef, handleRunBatchSync]);

  const setConflictBulk = (resolution: ConflictResolution) => {
    setSyncItems((prev) =>
      prev.map((item) => (item.kind === 'conflict' ? { ...item, resolution } : item))
    );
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
          {currentDir && permissionState === 'granted' && (
            <>
              <select
                aria-label="Background auto-sync interval"
                value={autoSyncSec}
                onChange={(e) => setAutoSyncSec(Number(e.target.value))}
                className="h-[26px] rounded-[6px] border px-2 text-[11px] outline-none"
                style={{
                  borderColor: 'var(--border-hairline)',
                  backgroundColor: 'var(--bg-input)',
                  color: 'var(--text-secondary)',
                }}
              >
                <option value={0}>Auto-sync: Off</option>
                <option value={30}>Auto-sync: 30s</option>
                <option value={60}>Auto-sync: 1m</option>
                <option value={300}>Auto-sync: 5m</option>
              </select>
              <Button
                variant="secondary"
                size="xs"
                disabled={scanningSync || syncRunning}
                onClick={() => void runSyncScan(true)}
              >
                <ArrowLeftRight className="h-3.5 w-3.5" strokeWidth={1.5} />
                {scanningSync ? 'Scanning…' : 'Sync'}
                {syncSummary && syncSummary.conflictCount > 0 ? ` (${syncSummary.conflictCount}!)` : ''}
              </Button>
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

      {lastSyncLabel && (
        <div
          className="flex items-center justify-between gap-2 border-b px-4 py-1.5 text-[11px]"
          style={{
            borderColor: 'var(--border-hairline)',
            backgroundColor: 'var(--bg-rail)',
            color: 'var(--text-muted)',
          }}
        >
          <span className="font-mono-tabular">{lastSyncLabel}</span>
          <button
            type="button"
            onClick={() => setLastSyncLabel('')}
            className="text-[11px] hover:underline"
            style={{ color: 'var(--text-faint)' }}
          >
            Dismiss
          </button>
        </div>
      )}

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
                      className="opacity-75 transition-opacity sm:opacity-0 sm:group-hover:opacity-100"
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
              description="Link a real folder on your computer for direct read and write access inside Afno Drive without copying everything into IndexedDB."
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
                  className="h-[42px] rounded-[6px] border"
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
            This permanently removes <strong style={{ color: 'var(--text-primary)' }}>{deleteTarget?.name}</strong> from your mounted local folder. It bypasses Afno Trash.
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

      {/* Batch Sync & Conflict Resolution Modal */}
      <ModalFrame
        open={syncModalOpen}
        onClose={() => {
          if (!syncRunning) setSyncModalOpen(false);
        }}
        ariaLabel="Batch sync and conflict resolution"
        maxWidthClass="max-w-2xl"
      >
        <div className="flex flex-col">
          <div
            className="flex items-center justify-between gap-3 border-b px-5 py-3.5"
            style={{ borderColor: 'var(--border-hairline)' }}
          >
            <div>
              <h3 className="text-[14px] font-semibold">Batch Sync & Conflict Resolution</h3>
              <p className="mt-0.5 text-xs" style={{ color: 'var(--text-muted)' }}>
                {syncSummary
                  ? `${syncSummary.pullCount} to pull · ${syncSummary.pushCount} to push · ${syncSummary.conflictCount} conflicts · ${syncSummary.syncedCount} in sync`
                  : 'Compare mounted local folder with encrypted Drive.'}
              </p>
            </div>
            <IconButton
              size="xs"
              aria-label="Close sync dialog"
              disabled={syncRunning}
              onClick={() => setSyncModalOpen(false)}
            >
              <X className="h-3.5 w-3.5" strokeWidth={1.5} />
            </IconButton>
          </div>

          {syncSummary && syncSummary.conflictCount > 0 && (
            <div
              className="flex flex-wrap items-center justify-between gap-2 border-b px-5 py-2.5 text-xs"
              style={{
                borderColor: 'var(--border-hairline)',
                backgroundColor: 'var(--semantic-warn-subtle)',
              }}
            >
              <span className="flex items-center gap-2 font-medium" style={{ color: 'var(--semantic-warn)' }}>
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} />
                Both sides changed — choose how to resolve conflicts
              </span>
              <div className="flex flex-wrap items-center gap-1.5">
                <Button variant="secondary" size="xs" onClick={() => setConflictBulk('keep_both')}>
                  Keep Both
                </Button>
                <Button variant="secondary" size="xs" onClick={() => setConflictBulk('keep_disk')}>
                  Prefer Disk
                </Button>
                <Button variant="secondary" size="xs" onClick={() => setConflictBulk('keep_drive')}>
                  Prefer Drive
                </Button>
              </div>
            </div>
          )}

          <div className="max-h-[360px] divide-y overflow-y-auto" style={{ borderColor: 'var(--border-hairline)' }}>
            {syncItems.length === 0 ? (
              <p className="px-5 py-10 text-center text-xs" style={{ color: 'var(--text-faint)' }}>
                No top-level files found on either side yet.
              </p>
            ) : (
              syncItems.map((item) => (
                <div
                  key={item.id}
                  className="flex flex-wrap items-center justify-between gap-3 px-5 py-2.5 text-xs"
                  style={{ borderColor: 'var(--border-hairline)' }}
                >
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium" style={{ color: 'var(--text-primary)' }}>
                      {item.name}
                    </p>
                    <p className="font-mono-tabular mt-0.5 text-[11px]" style={{ color: 'var(--text-faint)' }}>
                      {item.kind === 'conflict'
                        ? 'Conflict'
                        : item.kind === 'pull'
                          ? 'Disk → Drive'
                          : item.kind === 'push'
                            ? 'Drive → Disk'
                            : 'In sync'}
                      {item.diskSize !== undefined ? ` · Disk ${formatBytes(item.diskSize)}` : ''}
                      {item.driveSize !== undefined ? ` · Drive ${formatBytes(item.driveSize)}` : ''}
                      {item.diskModifiedAt ? ` · ${formatRelativeTime(item.diskModifiedAt)}` : ''}
                    </p>
                  </div>
                  {item.kind === 'synced' ? (
                    <span className="font-mono-tabular text-[11px]" style={{ color: 'var(--semantic-ok)' }}>
                      Verified
                    </span>
                  ) : (
                    <select
                      aria-label={`Resolution for ${item.name}`}
                      value={item.resolution}
                      disabled={syncRunning}
                      onChange={(e) => {
                        const val = e.target.value as ConflictResolution;
                        setSyncItems((prev) =>
                          prev.map((row) => (row.id === item.id ? { ...row, resolution: val } : row))
                        );
                      }}
                      className="h-[26px] rounded-[6px] border px-2 text-[11px] outline-none"
                      style={{
                        borderColor:
                          item.kind === 'conflict' ? 'var(--semantic-warn)' : 'var(--border-hairline)',
                        backgroundColor: 'var(--bg-input)',
                        color: 'var(--text-primary)',
                      }}
                    >
                      {item.diskHandle && <option value="keep_disk">Keep Disk (→ Drive)</option>}
                      {item.driveNode && <option value="keep_drive">Keep Drive (→ Disk)</option>}
                      {item.diskHandle && item.driveNode && (
                        <option value="keep_both">Keep Both (conflict copy)</option>
                      )}
                      <option value="skip">Skip</option>
                    </select>
                  )}
                </div>
              ))
            )}
          </div>

          {syncProgress && (
            <div
              className="space-y-1.5 border-t px-5 py-3 text-xs"
              style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-rail)' }}
            >
              <div className="flex items-center justify-between font-mono-tabular text-[11px]">
                <span style={{ color: 'var(--text-secondary)' }}>
                  {syncRunning ? `Syncing ${syncProgress.currentName}…` : 'Sync finished'}
                </span>
                <span style={{ color: 'var(--text-faint)' }}>
                  {syncProgress.completed} / {syncProgress.total}
                </span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full" style={{ backgroundColor: 'var(--bg-active)' }}>
                <div
                  className="h-full transition-all"
                  style={{
                    width: `${syncProgress.total > 0 ? Math.round((syncProgress.completed / syncProgress.total) * 100) : 100}%`,
                    backgroundColor: 'var(--accent)',
                  }}
                />
              </div>
              {syncProgress.errors.length > 0 && (
                <p className="text-[11px]" style={{ color: 'var(--semantic-err)' }}>
                  {syncProgress.errors[0]}
                </p>
              )}
            </div>
          )}

          <div
            className="flex items-center justify-between gap-2 border-t px-5 py-3"
            style={{ borderColor: 'var(--border-hairline)' }}
          >
            <Button
              variant="ghost"
              size="sm"
              disabled={syncRunning}
              onClick={() => void runSyncScan(true)}
            >
              <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.5} />
              Re-scan
            </Button>
            <div className="flex items-center gap-2">
              {syncRunning ? (
                <Button variant="danger" size="sm" onClick={() => syncAbortRef.current?.abort()}>
                  Cancel Batch
                </Button>
              ) : (
                <>
                  <Button variant="ghost" size="sm" onClick={() => setSyncModalOpen(false)}>
                    Close
                  </Button>
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={syncItems.filter((i) => i.kind !== 'synced' && i.resolution !== 'skip').length === 0}
                    onClick={() => void handleRunBatchSync()}
                  >
                    Run Batch Sync ({syncItems.filter((i) => i.kind !== 'synced' && i.resolution !== 'skip').length})
                  </Button>
                </>
              )}
            </div>
          </div>
        </div>
      </ModalFrame>
    </div>
  );
};
