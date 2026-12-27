/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * @file App.tsx
 * @description Root orchestrator for nWokspace Self-Custody Workspace.
 * Coordinates:
 *  - Dual-path EntryScreen (Create Vault OR Enter Workspace Now)
 *  - BroadcastChannel cross-tab vault lock sync + idle auto-lock
 *  - Lazy-loaded module bundles (Inbox, Docs, Drive, Vault, Settings)
 *  - Global Cmd/Ctrl+K Command Palette & Cmd/Ctrl+\ Focus Mode
 *  - OfflineIndicator, per-module ErrorBoundary, and Toast notifications
 */

import React, { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { CommandPalette } from './components/CommandPalette';
import { EntryScreen } from './components/EntryScreen';
import { ErrorBoundary } from './components/ErrorBoundary';
import { HelpDrawer } from './components/HelpDrawer';
import { LockScreen } from './components/LockScreen';
import { OfflineIndicator } from './components/OfflineIndicator';
import { QuickCaptureModal } from './components/QuickCaptureModal';
import { ToastStack } from './components/Toast';
import { WorkspaceShell } from './components/WorkspaceShell';
import { CrossTabLockSync } from './core/crossTabLock';
import { generateEpochKeyB64, randomId } from './core/crypto';
import { db, ensureStarterWorkspaceData } from './core/db';
import { wipeSessionDek } from './core/sessionDek';
import { getTrashCount, purgeExpiredTrash } from './core/trash';
import type {
  CaptureTab,
  ToastMessage,
  VaultRecord,
  WorkspaceModule,
} from './core/types';
import { useHarness } from './hooks/useHarness';
import { releaseAllDocSessions } from './transport/yjsTrysteroProvider';
import { leaveAllRooms } from './transport/trysteroService';

// Route-level code splitting for fast initial boot & low RAM footprint
const HomeModule = React.lazy(() =>
  import('./modules/home/HomeModule').then((m) => ({ default: m.HomeModule }))
);
const CaptureModule = React.lazy(() =>
  import('./modules/capture/CaptureModule').then((m) => ({ default: m.CaptureModule }))
);
const InboxModule = React.lazy(() =>
  import('./modules/inbox/InboxModule').then((m) => ({ default: m.InboxModule }))
);
const ContactsModule = React.lazy(() =>
  import('./modules/contacts/ContactsModule').then((m) => ({ default: m.ContactsModule }))
);
const DocsModule = React.lazy(() =>
  import('./modules/docs/DocsModule').then((m) => ({ default: m.DocsModule }))
);
const DriveModule = React.lazy(() =>
  import('./modules/drive/DriveModule').then((m) => ({ default: m.DriveModule }))
);
const TrashModule = React.lazy(() =>
  import('./modules/trash/TrashModule').then((m) => ({ default: m.TrashModule }))
);
const VaultModule = React.lazy(() =>
  import('./modules/vault/VaultModule').then((m) => ({ default: m.VaultModule }))
);
const SettingsModule = React.lazy(() =>
  import('./modules/settings/SettingsModule').then((m) => ({ default: m.SettingsModule }))
);

const ModuleFallback: React.FC = () => (
  <div
    className="flex h-full w-full items-center justify-center text-xs"
    style={{ color: 'var(--text-faint)' }}
  >
    Loading module…
  </div>
);

export default function App() {
  const { prefs, loaded: prefsLoaded, updatePrefs } = useHarness();
  const [booted, setBooted] = useState(false);
  const [vault, setVault] = useState<VaultRecord | null>(null);
  const [locked, setLocked] = useState(false);
  const [guestMode, setGuestMode] = useState(false);
  const [showCreateOverlay, setShowCreateOverlay] = useState(false);
  const [activeModule, setActiveModule] = useState<WorkspaceModule>('home');
  const [breadcrumbSub, setBreadcrumbSub] = useState('');
  const [focusMode, setFocusMode] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [quickCaptureOpen, setQuickCaptureOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const [trashCount, setTrashCount] = useState(0);
  const [checklistCounts, setChecklistCounts] = useState({ contacts: 0, docs: 0 });
  const [pendingPeerHandle, setPendingPeerHandle] = useState<string | null>(null);
  const [composeSignal, setComposeSignal] = useState(0);
  const [pendingDocId, setPendingDocId] = useState<string | null>(null);
  const [pendingDriveTarget, setPendingDriveTarget] = useState<{
    nodeId: string;
    parentId: string | null;
  } | null>(null);
  const [createFolderSignal, setCreateFolderSignal] = useState(0);
  const [mountFolderSignal, setMountFolderSignal] = useState(0);
  const [captureInitialTab, setCaptureInitialTab] = useState<CaptureTab>('camera');
  const [pendingContactId, setPendingContactId] = useState<string | null>(null);
  const [openRestoreSignal, setOpenRestoreSignal] = useState(0);
  const [chordPending, setChordPending] = useState(false);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);

  const lockSyncRef = useRef<CrossTabLockSync | null>(null);
  const lastActivityRef = useRef(Date.now());
  const chordTimerRef = useRef<number | null>(null);

  const refreshMetaCounts = useCallback(async () => {
    const [tr, cnt, dc] = await Promise.all([
      getTrashCount(),
      db.contacts.count(),
      db.docs.count(),
    ]);
    setTrashCount(tr);
    setChecklistCounts({ contacts: cnt, docs: dc });
  }, []);

  const handleTrashCountChange = useCallback(
    (c: number) => {
      setTrashCount(c);
      void refreshMetaCounts();
    },
    [refreshMetaCounts]
  );

  const notify = useCallback(
    (
      message: string,
      tone: ToastMessage['tone'] = 'neutral',
      action?: { label: string; onAction: () => void }
    ) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      setToasts((prev) => [
        ...prev.slice(-3),
        { id, message, tone, actionLabel: action?.label, onAction: action?.onAction },
      ]);
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, action ? 6500 : 4000);
    },
    []
  );

  const lockVault = useCallback(
    (broadcast = true) => {
      if (!vault) return;
      wipeSessionDek();
      setLocked(true);
      setPaletteOpen(false);
      setQuickCaptureOpen(false);
      releaseAllDocSessions();
      leaveAllRooms();
      if (broadcast) {
        lockSyncRef.current?.broadcastLock();
      }
    },
    [vault]
  );

  // Hydrate initial vault, auto-purge expired Trash (>30 days) & starter workspace data
  useEffect(() => {
    void (async () => {
      await ensureStarterWorkspaceData();
      await purgeExpiredTrash();
      await refreshMetaCounts();
      const storedVault = await db.vault.get('primary');
      if (storedVault) {
        setVault(storedVault);
        setLocked(true);
      } else {
        const enteredGuest = sessionStorage.getItem('nw-guest-mode') === '1';
        setGuestMode(enteredGuest);
      }
      setBooted(true);
    })();
  }, [refreshMetaCounts]);

  // Cross-tab BroadcastChannel lock synchronization
  useEffect(() => {
    const sync = new CrossTabLockSync(
      () => {
        wipeSessionDek();
        setLocked(true);
        setPaletteOpen(false);
        setQuickCaptureOpen(false);
        releaseAllDocSessions();
        leaveAllRooms();
        notify('Vault locked from another tab.', 'neutral');
      },
      () => {
        void db.vault.get('primary').then((v) => {
          if (v) setVault(v);
        });
      }
    );
    lockSyncRef.current = sync;
    return () => {
      sync.destroy();
      lockSyncRef.current = null;
    };
  }, [notify]);

  // Idle auto-lock guard
  useEffect(() => {
    if (!vault || locked || prefs.autoLockMinutes <= 0) return;

    const bump = () => {
      lastActivityRef.current = Date.now();
    };
    window.addEventListener('pointerdown', bump);
    window.addEventListener('keydown', bump);

    const timer = window.setInterval(() => {
      const idleMs = Date.now() - lastActivityRef.current;
      if (idleMs >= prefs.autoLockMinutes * 60_000) {
        lockVault(true);
      }
    }, 15_000);

    return () => {
      window.removeEventListener('pointerdown', bump);
      window.removeEventListener('keydown', bump);
      window.clearInterval(timer);
    };
  }, [vault, locked, prefs.autoLockMinutes, lockVault]);

  // Global keyboard shortcuts: Cmd/Ctrl + K (Palette), Cmd/Ctrl + \ (Focus Mode), Linear G-chord navigation
  useEffect(() => {
    const clearChord = () => {
      if (chordTimerRef.current !== null) {
        window.clearTimeout(chordTimerRef.current);
        chordTimerRef.current = null;
      }
      setChordPending(false);
    };

    const isEditable = (target: EventTarget | null) => {
      if (!(target instanceof HTMLElement)) return false;
      const tag = target.tagName;
      return (
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        tag === 'SELECT' ||
        target.isContentEditable
      );
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        clearChord();
        setQuickCaptureOpen(false);
        setPaletteOpen((v) => !v);
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        clearChord();
        if (!locked) {
          setPaletteOpen(false);
          setQuickCaptureOpen((v) => !v);
        }
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key === '\\') {
        e.preventDefault();
        clearChord();
        setFocusMode((v) => !v);
        return;
      }
      if (e.key === 'Escape') {
        clearChord();
        setHelpOpen(false);
        setQuickCaptureOpen(false);
        return;
      }

      if (
        e.metaKey ||
        e.ctrlKey ||
        e.altKey ||
        paletteOpen ||
        quickCaptureOpen ||
        locked ||
        isEditable(e.target)
      ) {
        return;
      }

      const key = e.key.toLowerCase();
      if (chordTimerRef.current !== null) {
        const map: Record<string, WorkspaceModule> = {
          h: 'home',
          i: 'inbox',
          d: 'docs',
          f: 'drive',
          m: 'capture',
          c: 'contacts',
          t: 'trash',
          v: 'vault',
          s: 'settings',
        };
        const dest = map[key];
        clearChord();
        if (dest) {
          e.preventDefault();
          setActiveModule(dest);
          void refreshMetaCounts();
        }
        return;
      }

      if (key === 'g') {
        setChordPending(true);
        chordTimerRef.current = window.setTimeout(() => {
          chordTimerRef.current = null;
          setChordPending(false);
        }, 900);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      if (chordTimerRef.current !== null) {
        window.clearTimeout(chordTimerRef.current);
      }
    };
  }, [paletteOpen, quickCaptureOpen, locked, refreshMetaCounts]);

  const handleCreateDocNow = useCallback(async () => {
    const now = Date.now();
    const id = `doc-${randomId(6)}`;
    await db.docs.put({
      id,
      title: 'Untitled Document',
      roomId: `nw-doc-${randomId(8)}`,
      epoch: 1,
      epochKeyB64: generateEpochKeyB64(),
      collaborators: [
        {
          handle: vault?.handle ?? 'Local Workspace',
          fingerprint: vault?.fingerprint ?? 'LOCAL DRAFT',
          role: 'owner',
          addedAt: now,
        },
      ],
      createdAt: now,
      updatedAt: now,
      rawBytesEstimate: 64,
      compactedBytesEstimate: 64,
      updateCountSinceCompact: 0,
      previewText: 'Empty collaborative document',
    });
    setPendingDocId(id);
    setActiveModule('docs');
    void refreshMetaCounts();
    notify('Created collaborative document.', 'ok');
  }, [vault?.handle, vault?.fingerprint, refreshMetaCounts, notify]);

  const handleSaveQuickCapture = useCallback(
    async (title: string, body: string, html: string) => {
      const now = Date.now();
      const id = `doc-${randomId(6)}`;
      const previewText = body.replace(/\s+/g, ' ').trim().slice(0, 180) || title;
      window.sessionStorage.setItem(`nw-doc-seed-${id}`, html);
      await db.docs.put({
        id,
        title,
        roomId: `nw-doc-${randomId(8)}`,
        epoch: 1,
        epochKeyB64: generateEpochKeyB64(),
        collaborators: [
          {
            handle: vault?.handle ?? 'Local Workspace',
            fingerprint: vault?.fingerprint ?? 'LOCAL DRAFT',
            role: 'owner',
            addedAt: now,
          },
        ],
        createdAt: now,
        updatedAt: now,
        rawBytesEstimate: Math.max(64, html.length),
        compactedBytesEstimate: Math.max(64, html.length),
        updateCountSinceCompact: 0,
        previewText,
      });
      setPendingDocId(id);
      setActiveModule('docs');
      void refreshMetaCounts();
      notify(`Saved "${title}" to Docs.`, 'ok');
    },
    [vault?.handle, vault?.fingerprint, refreshMetaCounts, notify]
  );

  if (!booted || !prefsLoaded) {
    return (
      <div
        className="flex h-screen w-screen items-center justify-center text-xs"
        style={{ backgroundColor: 'var(--bg-canvas)', color: 'var(--text-faint)' }}
      >
        Opening nWokspace…
      </div>
    );
  }

  // Show dual-path Entry Screen when no vault exists and user hasn't entered workspace yet
  if ((!vault && !guestMode) || showCreateOverlay) {
    return (
      <>
        <EntryScreen
          defaultDomain={prefs.defaultDomain}
          powDifficulty={prefs.powDifficulty}
          initialMode={showCreateOverlay ? 'create' : 'welcome'}
          onVaultCreated={(created) => {
            setVault(created);
            setLocked(false);
            setGuestMode(false);
            setShowCreateOverlay(false);
            lockSyncRef.current?.broadcastVaultUpdated();
          }}
          onExploreWorkspace={() => {
            sessionStorage.setItem('nw-guest-mode', '1');
            setGuestMode(true);
            setShowCreateOverlay(false);
          }}
          onNotify={notify}
        />
        <OfflineIndicator />
        <ToastStack
          toasts={toasts}
          onDismiss={(id) => setToasts((prev) => prev.filter((t) => t.id !== id))}
        />
      </>
    );
  }

  // Locked Vault PIN / WebAuthn PRF Overlay
  if (vault && locked) {
    return (
      <>
        <LockScreen
          vault={vault}
          onUnlock={(updatedVault) => {
            if (updatedVault) {
              setVault(updatedVault);
              lockSyncRef.current?.broadcastVaultUpdated();
            }
            lastActivityRef.current = Date.now();
            setLocked(false);
          }}
        />
        <OfflineIndicator />
        <ToastStack
          toasts={toasts}
          onDismiss={(id) => setToasts((prev) => prev.filter((t) => t.id !== id))}
        />
      </>
    );
  }

  return (
    <>
      <WorkspaceShell
        activeModule={activeModule}
        onSelectModule={(mod) => {
          setActiveModule(mod);
          void refreshMetaCounts();
        }}
        prefs={prefs}
        onUpdatePrefs={(patch) => void updatePrefs(patch)}
        focusMode={focusMode}
        onToggleFocus={() => setFocusMode((v) => !v)}
        onOpenPalette={() => setPaletteOpen(true)}
        onOpenHelp={() => setHelpOpen(true)}
        vault={vault}
        onLockVault={() => lockVault(true)}
        onStartClaimVault={() => setShowCreateOverlay(true)}
        unreadCount={unreadCount}
        trashCount={trashCount}
        breadcrumbSub={breadcrumbSub}
      >
        <Suspense fallback={<ModuleFallback />}>
          {activeModule === 'home' && (
            <ErrorBoundary label="Home">
              <HomeModule
                vault={vault}
                onNavigate={setActiveModule}
                onOpenDoc={(docId) => {
                  setPendingDocId(docId);
                  setActiveModule('docs');
                }}
                onOpenDriveNode={(nodeId, parentId) => {
                  setPendingDriveTarget({ nodeId, parentId });
                  setActiveModule('drive');
                }}
                onOpenContact={(contactId) => {
                  setPendingContactId(contactId);
                  setActiveModule('contacts');
                }}
                onOpenThread={(peerHandle) => {
                  setPendingPeerHandle(peerHandle);
                  setActiveModule('inbox');
                }}
                onNewDoc={() => void handleCreateDocNow()}
                onOpenQuickCapture={() => setQuickCaptureOpen(true)}
                onOpenCapture={(tab) => {
                  setCaptureInitialTab(tab ?? 'camera');
                  setActiveModule('capture');
                }}
                onOpenMountFolder={() => {
                  setActiveModule('drive');
                  setMountFolderSignal((n) => n + 1);
                }}
                onBreadcrumbChange={setBreadcrumbSub}
              />
            </ErrorBoundary>
          )}
          {activeModule === 'capture' && (
            <ErrorBoundary label="Capture">
              <CaptureModule
                vault={vault}
                prefs={prefs}
                initialTab={captureInitialTab}
                onUpdatePrefs={(patch) => void updatePrefs(patch)}
                onOpenDoc={(docId) => {
                  setPendingDocId(docId);
                  setActiveModule('docs');
                }}
                onOpenDriveNode={(nodeId, parentId) => {
                  setPendingDriveTarget({ nodeId, parentId });
                  setActiveModule('drive');
                }}
                onBreadcrumbChange={setBreadcrumbSub}
                onNotify={notify}
              />
            </ErrorBoundary>
          )}
          {activeModule === 'inbox' && (
            <ErrorBoundary label="Inbox">
              <InboxModule
                vault={vault}
                prefs={prefs}
                onUpdatePrefs={(patch) => void updatePrefs(patch)}
                initialPeerHandle={pendingPeerHandle}
                onConsumeInitialPeer={() => setPendingPeerHandle(null)}
                composeSignal={composeSignal}
                onStartClaimVault={() => setShowCreateOverlay(true)}
                onUnreadChange={setUnreadCount}
                onTrashChanged={() => void refreshMetaCounts()}
                onBreadcrumbChange={setBreadcrumbSub}
                onNotify={notify}
              />
            </ErrorBoundary>
          )}
          {activeModule === 'contacts' && (
            <ErrorBoundary label="Contacts">
              <ContactsModule
                vault={vault}
                prefs={prefs}
                onUpdatePrefs={(patch) => void updatePrefs(patch)}
                initialContactId={pendingContactId}
                onConsumeInitialContact={() => setPendingContactId(null)}
                onMessagePeer={(handle) => {
                  setPendingPeerHandle(handle);
                  setActiveModule('inbox');
                }}
                onOpenDocs={() => setActiveModule('docs')}
                onOpenDocById={(docId) => {
                  setPendingDocId(docId);
                  setActiveModule('docs');
                }}
                onOpenDrive={() => setActiveModule('drive')}
                onStartClaimVault={() => setShowCreateOverlay(true)}
                onTrashChanged={() => void refreshMetaCounts()}
                onBreadcrumbChange={setBreadcrumbSub}
                onNotify={notify}
              />
            </ErrorBoundary>
          )}
          {activeModule === 'docs' && (
            <ErrorBoundary label="Docs">
              <DocsModule
                vault={vault}
                prefs={prefs}
                onUpdatePrefs={(patch) => void updatePrefs(patch)}
                initialDocId={pendingDocId}
                onConsumeInitialDoc={() => setPendingDocId(null)}
                onTrashChanged={() => void refreshMetaCounts()}
                onBreadcrumbChange={setBreadcrumbSub}
                onNotify={notify}
              />
            </ErrorBoundary>
          )}
          {activeModule === 'drive' && (
            <ErrorBoundary label="Drive">
              <DriveModule
                prefs={prefs}
                onUpdatePrefs={(patch) => void updatePrefs(patch)}
                initialTarget={pendingDriveTarget}
                onConsumeInitialTarget={() => setPendingDriveTarget(null)}
                createFolderSignal={createFolderSignal}
                mountFolderSignal={mountFolderSignal}
                onTrashChanged={() => void refreshMetaCounts()}
                onBreadcrumbChange={setBreadcrumbSub}
                onNotify={notify}
              />
            </ErrorBoundary>
          )}
          {activeModule === 'trash' && (
            <ErrorBoundary label="Trash">
              <TrashModule
                onTrashCountChange={handleTrashCountChange}
                onBreadcrumbChange={setBreadcrumbSub}
                onNotify={notify}
              />
            </ErrorBoundary>
          )}
          {activeModule === 'vault' && (
            <ErrorBoundary label="Identity Vault">
              <VaultModule
                vault={vault}
                prefs={prefs}
                openRestoreSignal={openRestoreSignal}
                onUpdatePrefs={(patch) => void updatePrefs(patch)}
                onVaultUpdated={(next) => {
                  setVault(next);
                  lockSyncRef.current?.broadcastVaultUpdated();
                }}
                onLockVault={() => lockVault(true)}
                onStartClaimVault={() => setShowCreateOverlay(true)}
                onBreadcrumbChange={setBreadcrumbSub}
                onNotify={notify}
              />
            </ErrorBoundary>
          )}
          {activeModule === 'settings' && (
            <ErrorBoundary label="Settings">
              <SettingsModule
                prefs={prefs}
                onUpdatePrefs={(patch) => void updatePrefs(patch)}
                onBreadcrumbChange={setBreadcrumbSub}
                onNotify={notify}
              />
            </ErrorBoundary>
          )}
        </Suspense>
      </WorkspaceShell>

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        hasVault={Boolean(vault)}
        theme={prefs.theme}
        density={prefs.density}
        onNavigate={setActiveModule}
        onOpenDoc={(docId) => {
          setPendingDocId(docId);
          setActiveModule('docs');
        }}
        onOpenDriveNode={(nodeId, parentId) => {
          setPendingDriveTarget({ nodeId, parentId });
          setActiveModule('drive');
        }}
        onOpenContact={(contactId) => {
          setPendingContactId(contactId);
          setActiveModule('contacts');
        }}
        onOpenThread={(peerHandle) => {
          setPendingPeerHandle(peerHandle);
          setActiveModule('inbox');
        }}
        onNewDoc={() => void handleCreateDocNow()}
        onNewFolder={() => {
          setActiveModule('drive');
          setCreateFolderSignal((n) => n + 1);
        }}
        onComposeMessage={() => {
          setActiveModule('inbox');
          setComposeSignal((n) => n + 1);
        }}
        onImportBackup={() => {
          setActiveModule('vault');
          setOpenRestoreSignal((n) => n + 1);
        }}
        onToggleFocus={() => setFocusMode((v) => !v)}
        onSetTheme={(theme) => void updatePrefs({ theme })}
        onToggleDensity={() =>
          void updatePrefs({
            density: prefs.density === 'comfortable' ? 'compact' : 'comfortable',
          })
        }
        onLockVault={() => lockVault(true)}
        onExportBackup={() => setActiveModule('vault')}
        onOpenHelp={() => setHelpOpen(true)}
      />

      <HelpDrawer
        open={helpOpen}
        onClose={() => setHelpOpen(false)}
        checklist={{
          hasVault: Boolean(vault),
          hasContacts: checklistCounts.contacts > 0,
          hasDocs: checklistCounts.docs > 0,
          hasByoServer: Boolean(prefs.byoServer?.enabled && prefs.byoServer?.baseUrl),
        }}
        onNavigate={setActiveModule}
        onStartClaimVault={() => {
          setHelpOpen(false);
          setShowCreateOverlay(true);
        }}
        onWorkspaceSeeded={() => void refreshMetaCounts()}
        onNotify={notify}
      />

      <QuickCaptureModal
        open={quickCaptureOpen}
        onClose={() => setQuickCaptureOpen(false)}
        onSaveAsDoc={handleSaveQuickCapture}
        onNotify={notify}
      />

      {chordPending && (
        <div className="nw-float nw-animate-float fixed bottom-4 left-4 z-40 flex items-center gap-2 px-3 py-1.5 text-[11px]">
          <span className="nw-keycap">G</span>
          <span style={{ color: 'var(--text-muted)' }}>
            H Home · I Inbox · D Docs · F Drive · M Capture · C Contacts · V Vault · S Settings
          </span>
        </div>
      )}

      <OfflineIndicator />
      <ToastStack
        toasts={toasts}
        onDismiss={(id) => setToasts((prev) => prev.filter((t) => t.id !== id))}
      />
    </>
  );
}
