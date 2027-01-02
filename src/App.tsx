/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * @file App.tsx
 * @description Root orchestrator for Afno Workspace.
 * Coordinates:
 *  - Multi-vault EntryScreen & Lock Hub (Personal, Work, Custom profiles)
 *  - BroadcastChannel cross-tab vault lock sync + idle & hidden-tab auto-lock
 *  - Lazy-loaded sub-app bundles (Afno Mail, Docs, Drive, Calendar, Vault, Settings)
 *  - Global Cmd/Ctrl+K Command Palette & Cmd/Ctrl+\ Focus Mode
 *  - OfflineIndicator, per-module ErrorBoundary, and Toast notifications
 */

import React, { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { CommandPalette } from './components/CommandPalette';
import { ConflictReviewDrawer } from './components/ConflictReviewDrawer';
import { EntryScreen } from './components/EntryScreen';
import { ErrorBoundary } from './components/ErrorBoundary';
import { FlowVisualizerModal } from './components/FlowVisualizerModal';
import { HelpDrawer } from './components/HelpDrawer';
import { LockScreen } from './components/LockScreen';
import { OfflineIndicator } from './components/OfflineIndicator';
import { PluginsMarketplaceModal } from './components/PluginsMarketplaceModal';
import { QuickCaptureModal } from './components/QuickCaptureModal';
import {
  parseShareLocationHash,
  ShareDecryptViewer,
  type ParsedShareHash,
} from './components/ShareDecryptViewer';
import { ToastStack } from './components/Toast';
import { StatusMark } from './components/ui/marks';
import { Button, ModalFrame } from './components/ui/primitives';
import { WorkspaceShell } from './components/WorkspaceShell';
import { collectDueReminders } from './core/calendarRecurrence';
import {
  clearInviteHashFromLocation,
  extractInviteCardFromLocationHash,
} from './core/contactShare';
import { CrossTabLockSync } from './core/crossTabLock';
import { generateEpochKeyB64, randomId } from './core/crypto';
import { db, ensureStarterWorkspaceData } from './core/db';
import { clearAllUnlockedDocs } from './core/docLock';
import { clearInMemorySearchIndex } from './core/fullTextSearch';
import {
  BUILTIN_PLUGINS,
  HARNESS_PLUGIN_ID,
  isHarnessEnabled,
  isPluginEnabled,
} from './core/pluginSdk';
import { clearRecentItems } from './core/recentItems';
import {
  purgeLegacyPlaintextStorage,
  saveSecureDraft,
  wipeAllEncryptedSessionDrafts,
} from './core/secureDrafts';
import { wipeSessionDek } from './core/sessionDek';
import { syncCoordinator, type SyncConflictItem } from './core/syncCoordinator';
import { getTrashCount, purgeExpiredTrash } from './core/trash';
import {
  DEFAULT_VAULT_ID,
  filterByVault,
  getActiveVaultId,
  setActiveBaseVaultId,
  setActiveMode,
} from './core/vaultScope';
import type {
  CaptureTab,
  PluginManifest,
  ToastMessage,
  VaultPublicCard,
  VaultRecord,
  WorkspaceMode,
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
const SheetsModule = React.lazy(() =>
  import('./modules/sheets/SheetsModule').then((m) => ({ default: m.SheetsModule }))
);
const BoardsModule = React.lazy(() =>
  import('./modules/boards/BoardsModule').then((m) => ({ default: m.BoardsModule }))
);
const TalkModule = React.lazy(() =>
  import('./modules/talk/TalkModule').then((m) => ({ default: m.TalkModule }))
);
const ActivityModule = React.lazy(() =>
  import('./modules/activity/ActivityModule').then((m) => ({ default: m.ActivityModule }))
);
const DriveModule = React.lazy(() =>
  import('./modules/drive/DriveModule').then((m) => ({ default: m.DriveModule }))
);
const PhotosModule = React.lazy(() =>
  import('./modules/photos/PhotosModule').then((m) => ({ default: m.PhotosModule }))
);
const TrashModule = React.lazy(() =>
  import('./modules/trash/TrashModule').then((m) => ({ default: m.TrashModule }))
);
const VaultModule = React.lazy(() =>
  import('./modules/vault/VaultModule').then((m) => ({ default: m.VaultModule }))
);
const CalendarModule = React.lazy(() =>
  import('./modules/calendar/CalendarModule').then((m) => ({ default: m.CalendarModule }))
);
const WalletModule = React.lazy(() =>
  import('./modules/wallet/WalletModule').then((m) => ({ default: m.WalletModule }))
);
const HarnessModule = React.lazy(() =>
  import('./modules/harness/HarnessModule').then((m) => ({ default: m.HarnessModule }))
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
  const [vaults, setVaults] = useState<VaultRecord[]>([]);
  const [vault, setVault] = useState<VaultRecord | null>(null);
  const [locked, setLocked] = useState(false);
  const [guestMode, setGuestMode] = useState(false);
  const [showCreateOverlay, setShowCreateOverlay] = useState(false);
  const [activeModule, setActiveModule] = useState<WorkspaceModule>('home');
  const [activeMode, setActiveModeState] = useState<WorkspaceMode>('self');
  const [breadcrumbSub, setBreadcrumbSub] = useState('');
  const [focusMode, setFocusMode] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [quickCaptureOpen, setQuickCaptureOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [pluginsOpen, setPluginsOpen] = useState(false);
  const [visualizerOpen, setVisualizerOpen] = useState(false);
  const harnessEnabled = isHarnessEnabled(prefs.enabledPlugins);
  const enabledWidgetPlugins = [...BUILTIN_PLUGINS, ...(prefs.customPluginManifests ?? [])].filter(
    (p) => isPluginEnabled(p.id, prefs.enabledPlugins) && Boolean(p.widgetSlot)
  );
  const [unreadCount, setUnreadCount] = useState(0);
  const [trashCount, setTrashCount] = useState(0);
  const [checklistCounts, setChecklistCounts] = useState({ contacts: 0, docs: 0 });
  const [pendingPeerHandle, setPendingPeerHandle] = useState<string | null>(null);
  const [composeSignal, setComposeSignal] = useState(0);
  const [pendingDocId, setPendingDocId] = useState<string | null>(null);
  const [pendingSheetId, setPendingSheetId] = useState<string | null>(null);
  const [pendingBoardId, setPendingBoardId] = useState<string | null>(null);
  const [pendingDriveTarget, setPendingDriveTarget] = useState<{
    nodeId: string;
    parentId: string | null;
  } | null>(null);
  const [createFolderSignal, setCreateFolderSignal] = useState(0);
  const [mountFolderSignal, setMountFolderSignal] = useState(0);
  const [captureInitialTab, setCaptureInitialTab] = useState<CaptureTab>('camera');
  const [pendingContactId, setPendingContactId] = useState<string | null>(null);
  const [openRestoreSignal, setOpenRestoreSignal] = useState(0);
  const [openAuthenticatorSignal, setOpenAuthenticatorSignal] = useState(0);
  const [pendingInviteCard, setPendingInviteCard] = useState<VaultPublicCard | null>(null);
  const [activeShareLink, setActiveShareLink] = useState<ParsedShareHash | null>(() =>
    typeof window !== 'undefined' ? parseShareLocationHash(window.location.hash) : null
  );
  const [syncConflicts, setSyncConflicts] = useState<SyncConflictItem[]>([]);
  const [conflictDrawerOpen, setConflictDrawerOpen] = useState(false);
  const [chordPending, setChordPending] = useState(false);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);

  const lockSyncRef = useRef<CrossTabLockSync | null>(null);
  const lastActivityRef = useRef(Date.now());
  const hiddenSinceRef = useRef<number | null>(null);
  const chordTimerRef = useRef<number | null>(null);

  const refreshMetaCounts = useCallback(async () => {
    const [tr, allContacts, allDocs, allMsgs] = await Promise.all([
      getTrashCount(),
      db.contacts.toArray(),
      db.docs.toArray(),
      db.messages.toArray(),
    ]);
    setTrashCount(tr);
    setChecklistCounts({
      contacts: filterByVault(allContacts).length,
      docs: filterByVault(allDocs).length,
    });
    const unread = filterByVault(allMsgs).filter((m) => m.direction === 'in' && !m.readAt).length;
    setUnreadCount(unread);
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

  const wipeSensitiveRuntimeState = useCallback(() => {
    wipeSessionDek();
    clearAllUnlockedDocs();
    clearInMemorySearchIndex();
    clearRecentItems();
    wipeAllEncryptedSessionDrafts();
    purgeLegacyPlaintextStorage();
    releaseAllDocSessions();
    leaveAllRooms();
  }, []);

  const loadAllVaults = useCallback(async (preferredId?: string) => {
    const all = await db.vault.toArray();
    all.sort((a, b) => (b.lastUsedAt ?? b.createdAt) - (a.lastUsedAt ?? a.createdAt));
    setVaults(all);
    if (all.length === 0) {
      setVault(null);
      setActiveBaseVaultId(DEFAULT_VAULT_ID);
      return all;
    }
    const chosen =
      (preferredId ? all.find((v) => v.id === preferredId) : undefined) ?? all[0];
    setVault(chosen);
    setActiveBaseVaultId(chosen.id);
    return all;
  }, []);

  const handleSwitchMode = useCallback(
    (nextMode: WorkspaceMode) => {
      if (nextMode === activeMode) return;
      // Clear ephemeral runtime caches without wiping sessionDek (same identity keypair!)
      clearAllUnlockedDocs();
      clearInMemorySearchIndex();
      clearRecentItems();
      wipeAllEncryptedSessionDrafts();
      releaseAllDocSessions();
      leaveAllRooms();
      setActiveMode(nextMode);
      setActiveModeState(nextMode);
      void updatePrefs({ activeMode: nextMode });
      void ensureStarterWorkspaceData(getActiveVaultId()).then(() => refreshMetaCounts());
      setPaletteOpen(false);
      setQuickCaptureOpen(false);
      const label = prefs.modeLabels?.[nextMode] || (nextMode === 'work' ? 'Work' : 'Self');
      notify(`Switched to ${label} mode — data isolated under this identity.`, 'neutral');
    },
    [activeMode, updatePrefs, refreshMetaCounts, prefs.modeLabels, notify]
  );

  const lockVault = useCallback(
    (broadcast = true) => {
      if (!vault) return;
      wipeSensitiveRuntimeState();
      setLocked(true);
      setPaletteOpen(false);
      setQuickCaptureOpen(false);
      if (broadcast) {
        lockSyncRef.current?.broadcastLock();
      }
    },
    [vault, wipeSensitiveRuntimeState]
  );

  const handleSwitchVault = useCallback(
    (targetVaultId: string) => {
      const target = vaults.find((v) => v.id === targetVaultId);
      if (!target) return;
      wipeSensitiveRuntimeState();
      setActiveBaseVaultId(target.id);
      setVault(target);
      void updatePrefs({ activeVaultId: target.id });
      setLocked(true);
      setPaletteOpen(false);
      setQuickCaptureOpen(false);
      lockSyncRef.current?.broadcastLock();
      notify(`Switched to ${target.label || 'Personal'} vault — enter PIN to unlock.`, 'neutral');
    },
    [vaults, wipeSensitiveRuntimeState, updatePrefs, notify]
  );

  // Hydrate vaults, purge legacy plaintext localStorage keys, auto-purge expired Trash
  useEffect(() => {
    void (async () => {
      purgeLegacyPlaintextStorage();
      const storedPrefs = await db.prefs.get('default');
      const bootMode: WorkspaceMode = storedPrefs?.activeMode === 'work' ? 'work' : 'self';
      setActiveMode(bootMode);
      setActiveModeState(bootMode);
      const all = await loadAllVaults(storedPrefs?.activeVaultId);
      await ensureStarterWorkspaceData(getActiveVaultId());
      await purgeExpiredTrash();
      await refreshMetaCounts();
      if (all.length > 0) {
        setLocked(true);
      } else {
        const enteredGuest = sessionStorage.getItem('nw-guest-mode') === '1';
        setGuestMode(enteredGuest);
      }
      const invite = extractInviteCardFromLocationHash();
      if (invite) {
        setPendingInviteCard(invite);
        clearInviteHashFromLocation();
      }
      // Handle incoming PWA Web Share Target payload (?share=1&title=...&text=...&url=...)
      // and PWA app shortcut deep links (?module=docs|drive|vault|capture|...)
      try {
        const params = new URLSearchParams(window.location.search);
        let shouldCleanQuery = false;
        const requestedModule = params.get('module');
        const allowedModules: ReadonlySet<string> = new Set<WorkspaceModule>([
          'home',
          'inbox',
          'calendar',
          'docs',
          'sheets',
          'boards',
          'talk',
          'drive',
          'photos',
          'capture',
          'wallet',
          'activity',
          'harness',
          'trash',
          'contacts',
          'vault',
          'settings',
        ]);
        if (requestedModule && allowedModules.has(requestedModule)) {
          setActiveModule(requestedModule as WorkspaceModule);
          shouldCleanQuery = true;
        }
        if (params.get('share') === '1') {
          const shareTitle = params.get('title') ?? '';
          const shareBody = [params.get('text'), params.get('url')].filter(Boolean).join('\n');
          if (shareTitle || shareBody) {
            void saveSecureDraft('quick-capture', { title: shareTitle, body: shareBody });
            setQuickCaptureOpen(true);
          }
          shouldCleanQuery = true;
        }
        if (shouldCleanQuery) {
          window.history.replaceState(null, '', window.location.pathname + window.location.hash);
        }
      } catch {
        // Ignore URL parsing issues
      }
      setBooted(true);
    })();
  }, [refreshMetaCounts, loadAllVaults]);

  // Cross-tab BroadcastChannel lock synchronization
  useEffect(() => {
    const sync = new CrossTabLockSync(
      () => {
        wipeSensitiveRuntimeState();
        setLocked(true);
        setPaletteOpen(false);
        setQuickCaptureOpen(false);
        notify('Vault locked from another tab.', 'neutral');
      },
      () => {
        void loadAllVaults(vault?.id);
      }
    );
    lockSyncRef.current = sync;
    return () => {
      sync.destroy();
      lockSyncRef.current = null;
    };
  }, [notify, wipeSensitiveRuntimeState, loadAllVaults, vault?.id]);

  // Listen for hash changes matching #album=, #file=, #doc=, or #share= capability links
  useEffect(() => {
    const onHash = () => {
      setActiveShareLink(parseShareLocationHash(window.location.hash));
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  // Subscribe to live background delta sync coordinator & remote device revocation
  useEffect(() => {
    const unsub = syncCoordinator.subscribe((snap) => {
      setSyncConflicts(snap.conflicts);
    });
    return () => {
      unsub();
    };
  }, []);

  useEffect(() => {
    if (!vault || locked || !prefs.byoServer?.enabled) {
      syncCoordinator.stop();
      return;
    }
    const localDeviceId = vault.id || 'primary-browser';
    syncCoordinator.start(
      prefs.byoServer,
      vault,
      localDeviceId,
      (revokedDeviceId) => {
        if (revokedDeviceId === localDeviceId) {
          wipeSensitiveRuntimeState();
          setLocked(true);
          notify('This device was revoked remotely. Vault locked and session key cleared.', 'warn');
        } else {
          notify(`Paired device "${revokedDeviceId}" was revoked.`, 'neutral');
        }
      }
    );
    return () => syncCoordinator.stop();
  }, [vault, locked, prefs.byoServer, wipeSensitiveRuntimeState, notify]);

  // Hardened idle + background visibility + pagehide auto-lock guard
  useEffect(() => {
    if (!vault || locked) return;

    const bump = () => {
      lastActivityRef.current = Date.now();
    };
    const onVisibility = () => {
      const hiddenLockSec = prefs.lockOnHiddenSeconds ?? 300;
      if (hiddenLockSec <= 0) return;
      if (document.hidden) {
        hiddenSinceRef.current = Date.now();
      } else if (hiddenSinceRef.current !== null) {
        const awayMs = Date.now() - hiddenSinceRef.current;
        hiddenSinceRef.current = null;
        if (awayMs >= hiddenLockSec * 1000) {
          lockVault(true);
          return;
        }
        bump();
      }
    };
    const onPageHide = () => {
      wipeSensitiveRuntimeState();
    };

    window.addEventListener('pointerdown', bump);
    window.addEventListener('keydown', bump);
    window.addEventListener('touchstart', bump);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPageHide);

    const timer = window.setInterval(() => {
      if (prefs.autoLockMinutes > 0) {
        const idleMs = Date.now() - lastActivityRef.current;
        if (idleMs >= prefs.autoLockMinutes * 60_000) {
          lockVault(true);
        }
      }
      const hiddenLockSec = prefs.lockOnHiddenSeconds ?? 300;
      if (hiddenLockSec > 0 && hiddenSinceRef.current !== null) {
        if (Date.now() - hiddenSinceRef.current >= hiddenLockSec * 1000) {
          lockVault(true);
        }
      }
    }, 10_000);

    return () => {
      window.removeEventListener('pointerdown', bump);
      window.removeEventListener('keydown', bump);
      window.removeEventListener('touchstart', bump);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onPageHide);
      window.clearInterval(timer);
    };
  }, [vault, locked, prefs.autoLockMinutes, prefs.lockOnHiddenSeconds, lockVault, wipeSensitiveRuntimeState]);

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
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'm') {
        e.preventDefault();
        clearChord();
        if (!locked) {
          handleSwitchMode(activeMode === 'work' ? 'self' : 'work');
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
          l: 'calendar',
          d: 'docs',
          x: 'sheets',
          b: 'boards',
          k: 'talk',
          f: 'drive',
          p: 'photos',
          m: 'capture',
          c: 'contacts',
          t: 'trash',
          y: 'activity',
          v: 'vault',
          s: 'settings',
        };
        if (harnessEnabled) map.a = 'harness';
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
  }, [paletteOpen, quickCaptureOpen, locked, harnessEnabled, refreshMetaCounts, activeMode, handleSwitchMode]);

  // Live background Calendar reminder scheduler (checks every 30s while open)
  useEffect(() => {
    if (!booted || locked) return;
    const check = async () => {
      try {
        const allEvents = filterByVault(await db.calendarEvents.toArray());
        const due = collectDueReminders(allEvents, Date.now());
        for (const occ of due) {
          const msg = `Reminder: ${occ.base.title}${occ.base.allDay ? ' (All day)' : ` at ${occ.base.startTime}`}`;
          setToasts((prev) => [
            ...prev.slice(-3),
            { id: `rem-${occ.occurrenceKey}`, message: msg, tone: 'neutral' },
          ]);
          if (
            prefs.notificationsEnabled &&
            typeof Notification !== 'undefined' &&
            Notification.permission === 'granted'
          ) {
            try {
              new Notification('Afno Calendar', { body: msg });
            } catch {
              // Ignore browser notification errors in restricted iframes
            }
          }
        }
      } catch {
        // Ignore transient storage reads
      }
    };
    void check();
    const timer = window.setInterval(() => void check(), 30_000);
    return () => window.clearInterval(timer);
  }, [booted, locked, prefs.notificationsEnabled]);

  const handleTogglePlugin = useCallback(
    (pluginId: string, enable: boolean) => {
      const current = Array.isArray(prefs.enabledPlugins) ? prefs.enabledPlugins : [];
      const next = enable
        ? Array.from(new Set([...current, pluginId]))
        : current.filter((id) => id !== pluginId);
      void updatePrefs({ enabledPlugins: next });
      if (!enable && pluginId === HARNESS_PLUGIN_ID && activeModule === 'harness') {
        setActiveModule('home');
      }
      const label = pluginId === HARNESS_PLUGIN_ID ? 'Afno Harness' : pluginId;
      setToasts((prev) => [
        ...prev.slice(-3),
        {
          id: `plg-${Date.now()}`,
          message: enable ? `Enabled plugin: ${label}.` : `Disabled plugin: ${label}.`,
          tone: enable ? 'ok' : 'neutral',
        },
      ]);
    },
    [prefs.enabledPlugins, updatePrefs, activeModule]
  );

  const handleAddCustomManifest = useCallback(
    (manifest: PluginManifest) => {
      const existing = Array.isArray(prefs.customPluginManifests)
        ? prefs.customPluginManifests
        : [];
      void updatePrefs({ customPluginManifests: [...existing, manifest] });
    },
    [prefs.customPluginManifests, updatePrefs]
  );

  const handleRemoveCustomManifest = useCallback(
    (pluginId: string) => {
      const existing = Array.isArray(prefs.customPluginManifests)
        ? prefs.customPluginManifests
        : [];
      const enabled = Array.isArray(prefs.enabledPlugins) ? prefs.enabledPlugins : [];
      void updatePrefs({
        customPluginManifests: existing.filter((m) => m.id !== pluginId),
        enabledPlugins: enabled.filter((id) => id !== pluginId),
      });
    },
    [prefs.customPluginManifests, prefs.enabledPlugins, updatePrefs]
  );

  const handleCreateDocNow = useCallback(async () => {
    const now = Date.now();
    const id = `doc-${randomId(6)}`;
    await db.docs.put({
      id,
      vaultId: getActiveVaultId(),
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
        vaultId: getActiveVaultId(),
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

  const handleAcceptInviteCard = useCallback(async () => {
    const parsed = pendingInviteCard;
    if (!parsed) return;
    setPendingInviteCard(null);

    const existing = filterByVault(await db.contacts.toArray()).find((c) => c.handle === parsed.handle);
    if (existing) {
      if (existing.fingerprint !== parsed.fingerprint) {
        await db.contacts.update(existing.id, {
          pendingKeyChange: {
            newSigningPublicJwk: parsed.signingPublicJwk,
            newExchangePublicJwk: parsed.exchangePublicJwk,
            newFingerprint: parsed.fingerprint,
            detectedAt: Date.now(),
            messagePreview: 'Opened invite link with a mismatched safety number.',
          },
          trustLevel: 'changed',
          verified: false,
        });
        setPendingContactId(existing.id);
        setActiveModule('contacts');
        void refreshMetaCounts();
        notify(`Key change detected for ${existing.handle}. Review safety number.`, 'warn');
        return;
      }
      setPendingContactId(existing.id);
      setActiveModule('contacts');
      notify(`${existing.handle} is already saved with a matching key.`, 'neutral');
      return;
    }

    const id = `cnt_${randomId(6)}`;
    await db.contacts.put({
      id,
      vaultId: getActiveVaultId(),
      handle: parsed.handle,
      displayName: parsed.handle.split('@')[1] || parsed.handle,
      signingPublicJwk: parsed.signingPublicJwk,
      exchangePublicJwk: parsed.exchangePublicJwk,
      keySuite: parsed.keySuite,
      fingerprint: parsed.fingerprint,
      verified: true,
      trustLevel: 'verified',
      notes: '',
      tags: [],
      pinned: false,
      previousFingerprints: [],
      addedAt: Date.now(),
    });
    setPendingContactId(id);
    setActiveModule('contacts');
    void refreshMetaCounts();
    notify(`Added verified contact ${parsed.handle}.`, 'ok');
  }, [pendingInviteCard, refreshMetaCounts, notify]);

  // Unauthenticated read-only encrypted share decrypt viewer (#album=, #file=, #doc=, #share=)
  if (activeShareLink) {
    return (
      <ShareDecryptViewer
        share={activeShareLink}
        onExit={() => {
          window.history.replaceState(null, '', window.location.pathname + window.location.search);
          setActiveShareLink(null);
        }}
      />
    );
  }

  if (!booted || !prefsLoaded) {
    return (
      <div
        className="flex nw-h-dvh w-full items-center justify-center text-xs"
        style={{ backgroundColor: 'var(--bg-canvas)', color: 'var(--text-faint)' }}
      >
        Opening Afno Workspace…
      </div>
    );
  }

  // Show Entry Screen when no vault exists or when adding a new vault profile
  if ((!vault && !guestMode) || showCreateOverlay) {
    return (
      <>
        <EntryScreen
          defaultDomain={prefs.defaultDomain}
          powDifficulty={prefs.powDifficulty}
          initialMode={showCreateOverlay ? 'create' : 'welcome'}
          existingVaultCount={vaults.length}
          onCancelToLock={vaults.length > 0 ? () => setShowCreateOverlay(false) : undefined}
          onVaultCreated={(created) => {
            setActiveBaseVaultId(created.id);
            setActiveMode('self');
            setActiveModeState('self');
            setVaults((prev) => [created, ...prev.filter((v) => v.id !== created.id)]);
            setVault(created);
            void updatePrefs({ activeVaultId: created.id, activeMode: 'self' });
            void ensureStarterWorkspaceData(created.id).then(() => refreshMetaCounts());
            setLocked(false);
            setGuestMode(false);
            setShowCreateOverlay(false);
            lastActivityRef.current = Date.now();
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

  // Multi-Vault Lock Hub (PIN / WebAuthn PRF)
  if (vault && locked) {
    return (
      <>
        <LockScreen
          vault={vault}
          vaults={vaults}
          onSelectVault={(targetId) => {
            const next = vaults.find((v) => v.id === targetId);
            if (!next) return;
            setActiveBaseVaultId(next.id);
            setVault(next);
            void updatePrefs({ activeVaultId: next.id });
          }}
          onAddVault={() => setShowCreateOverlay(true)}
          onUnlock={(updatedVault) => {
            setActiveBaseVaultId(updatedVault.id);
            setVault(updatedVault);
            setVaults((prev) =>
              [updatedVault, ...prev.filter((v) => v.id !== updatedVault.id)].sort(
                (a, b) => (b.lastUsedAt ?? b.createdAt) - (a.lastUsedAt ?? a.createdAt)
              )
            );
            void updatePrefs({ activeVaultId: updatedVault.id });
            void ensureStarterWorkspaceData(getActiveVaultId()).then(() => refreshMetaCounts());
            lockSyncRef.current?.broadcastVaultUpdated();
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
          if (typeof window !== 'undefined' && window.innerWidth < 1024 && prefs.inspectorOpen) {
            void updatePrefs({ inspectorOpen: false });
          }
          void refreshMetaCounts();
        }}
        prefs={prefs}
        onUpdatePrefs={(patch) => void updatePrefs(patch)}
        focusMode={focusMode}
        onToggleFocus={() => setFocusMode((v) => !v)}
        onOpenPalette={() => setPaletteOpen(true)}
        onOpenHelp={() => setHelpOpen(true)}
        vault={vault}
        vaults={vaults}
        activeMode={activeMode}
        onSwitchMode={handleSwitchMode}
        onSwitchVault={handleSwitchVault}
        onAddVault={() => setShowCreateOverlay(true)}
        onLockVault={() => lockVault(true)}
        onStartClaimVault={() => setShowCreateOverlay(true)}
        unreadCount={unreadCount}
        trashCount={trashCount}
        conflictCount={syncConflicts.length}
        onOpenConflicts={() => setConflictDrawerOpen(true)}
        breadcrumbSub={breadcrumbSub}
        onOpenPlugins={() => setPluginsOpen(true)}
      >
        <Suspense key={`${vault?.id ?? 'guest'}-${activeMode}`} fallback={<ModuleFallback />}>
          {activeModule === 'home' && (
            <ErrorBoundary label="Home">
              <HomeModule
                vault={vault}
                clearSeconds={prefs.clipboardClearSeconds ?? 30}
                harnessEnabled={harnessEnabled}
                enabledWidgetPlugins={enabledWidgetPlugins}
                onNavigate={setActiveModule}
                onOpenAuthenticator={() => {
                  setOpenAuthenticatorSignal((n) => n + 1);
                  setActiveModule('vault');
                }}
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
                onNotify={notify}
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
                onOpenDoc={(docId) => {
                  setPendingDocId(docId);
                  setActiveModule('docs');
                }}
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
          {activeModule === 'sheets' && (
            <ErrorBoundary label="Sheets">
              <SheetsModule
                vault={vault}
                prefs={prefs}
                initialSheetId={pendingSheetId}
                onConsumeInitialSheet={() => setPendingSheetId(null)}
                onBreadcrumbChange={setBreadcrumbSub}
                onNotify={notify}
              />
            </ErrorBoundary>
          )}
          {activeModule === 'boards' && (
            <ErrorBoundary label="Boards">
              <BoardsModule
                vault={vault}
                initialBoardId={pendingBoardId}
                onConsumeInitialBoard={() => setPendingBoardId(null)}
                onOpenDoc={(docId) => {
                  setPendingDocId(docId);
                  setActiveModule('docs');
                }}
                onBreadcrumbChange={setBreadcrumbSub}
                onNotify={notify}
              />
            </ErrorBoundary>
          )}
          {activeModule === 'talk' && (
            <ErrorBoundary label="Talk">
              <TalkModule
                vault={vault}
                prefs={prefs}
                onBreadcrumbChange={setBreadcrumbSub}
                onNotify={notify}
              />
            </ErrorBoundary>
          )}
          {activeModule === 'activity' && (
            <ErrorBoundary label="Activity">
              <ActivityModule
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
          {activeModule === 'photos' && (
            <ErrorBoundary label="Photos">
              <PhotosModule
                vault={vault}
                prefs={prefs}
                onOpenDriveNode={(nodeId, parentId) => {
                  setPendingDriveTarget({ nodeId, parentId });
                  setActiveModule('drive');
                }}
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
                vaults={vaults}
                prefs={prefs}
                openRestoreSignal={openRestoreSignal}
                openAuthenticatorSignal={openAuthenticatorSignal}
                onUpdatePrefs={(patch) => void updatePrefs(patch)}
                onVaultUpdated={(next) => {
                  setVault(next);
                  setVaults((prev) => prev.map((v) => (v.id === next.id ? next : v)));
                  lockSyncRef.current?.broadcastVaultUpdated();
                }}
                onSwitchVault={handleSwitchVault}
                onVaultDeleted={async (deletedId) => {
                  wipeSensitiveRuntimeState();
                  const remaining = await loadAllVaults();
                  if (remaining.length === 0) {
                    setLocked(false);
                    setGuestMode(false);
                    sessionStorage.removeItem('nw-guest-mode');
                  } else {
                    setLocked(true);
                    void updatePrefs({ activeVaultId: remaining[0].id });
                  }
                  await refreshMetaCounts();
                  lockSyncRef.current?.broadcastVaultUpdated();
                  notify(`Deleted vault profile (${deletedId}).`, 'neutral');
                }}
                onLockVault={() => lockVault(true)}
                onStartClaimVault={() => setShowCreateOverlay(true)}
                onBreadcrumbChange={setBreadcrumbSub}
                onNotify={notify}
              />
            </ErrorBoundary>
          )}
          {activeModule === 'calendar' && (
            <ErrorBoundary label="Calendar">
              <CalendarModule
                onBreadcrumbChange={setBreadcrumbSub}
                onNotify={notify}
              />
            </ErrorBoundary>
          )}
          {activeModule === 'wallet' && (
            <ErrorBoundary label="Wallet">
              <WalletModule
                vault={vault}
                prefs={prefs}
                onOpenVaultAutofill={() => {
                  setOpenAuthenticatorSignal((n) => n + 1);
                  setActiveModule('vault');
                }}
                onBreadcrumbChange={setBreadcrumbSub}
                onNotify={notify}
              />
            </ErrorBoundary>
          )}
          {activeModule === 'harness' && (
            <ErrorBoundary label="Plugins & Agent Harness">
              <HarnessModule
                prefs={prefs}
                onUpdatePrefs={(patch) => void updatePrefs(patch)}
                onBreadcrumbChange={setBreadcrumbSub}
                onOpenDoc={(docId) => {
                  setPendingDocId(docId);
                  setActiveModule('docs');
                }}
                onNotify={notify}
              />
            </ErrorBoundary>
          )}
          {activeModule === 'settings' && (
            <ErrorBoundary label="Settings">
              <SettingsModule
                prefs={prefs}
                vaultHandle={vault?.handle}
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
        harnessEnabled={harnessEnabled}
        theme={prefs.theme}
        density={prefs.density}
        onNavigate={setActiveModule}
        onOpenPlugins={() => setPluginsOpen(true)}
        onOpenDoc={(docId) => {
          setPendingDocId(docId);
          setActiveModule('docs');
        }}
        onOpenSheet={(sheetId) => {
          setPendingSheetId(sheetId);
          setActiveModule('sheets');
        }}
        onOpenBoard={(boardId) => {
          setPendingBoardId(boardId);
          setActiveModule('boards');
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
        activeMode={activeMode}
        onSwitchMode={handleSwitchMode}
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
        onOpenVisualizer={() => {
          setHelpOpen(false);
          setVisualizerOpen(true);
        }}
        onWorkspaceSeeded={() => void refreshMetaCounts()}
        onNotify={notify}
      />

      <FlowVisualizerModal
        open={visualizerOpen}
        onClose={() => setVisualizerOpen(false)}
      />

      <PluginsMarketplaceModal
        open={pluginsOpen}
        onClose={() => setPluginsOpen(false)}
        enabledPlugins={prefs.enabledPlugins ?? []}
        customManifests={prefs.customPluginManifests ?? []}
        onTogglePlugin={handleTogglePlugin}
        onAddCustomManifest={handleAddCustomManifest}
        onRemoveCustomManifest={handleRemoveCustomManifest}
        onOpenModule={(mod) => setActiveModule(mod)}
        onNotify={notify}
      />

      <QuickCaptureModal
        open={quickCaptureOpen}
        onClose={() => setQuickCaptureOpen(false)}
        onSaveAsDoc={handleSaveQuickCapture}
        onNotify={notify}
      />

      <ModalFrame
        open={Boolean(pendingInviteCard)}
        onClose={() => setPendingInviteCard(null)}
        ariaLabel="Add invited contact"
        maxWidthClass="max-w-sm"
      >
        {pendingInviteCard && (
          <div className="p-5">
            <div className="flex items-center gap-2">
              <StatusMark variant="verified" size={14} />
              <h3 className="text-[14px] font-semibold tracking-[-0.014em]">
                Add Contact from Link
              </h3>
            </div>
            <p className="mt-1.5 text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
              Confirm this public identity card before saving it to your local directory.
            </p>
            <div
              className="mt-4 rounded-[6px] border px-3 py-2.5 text-xs"
              style={{
                borderColor: 'var(--border-hairline)',
                backgroundColor: 'var(--bg-rail)',
              }}
            >
              <p className="font-mono-tabular text-[12.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
                {pendingInviteCard.handle}
              </p>
              <p className="font-mono-tabular mt-1 text-[10.5px]" style={{ color: 'var(--text-faint)' }}>
                {pendingInviteCard.keySuite} · {pendingInviteCard.fingerprint}
              </p>
            </div>
            <div className="mt-4 flex justify-end gap-2">
              <Button variant="ghost" size="sm" onClick={() => setPendingInviteCard(null)}>
                Dismiss
              </Button>
              <Button variant="primary" size="sm" onClick={() => void handleAcceptInviteCard()}>
                Verify & Save Contact
              </Button>
            </div>
          </div>
        )}
      </ModalFrame>

      {chordPending && (
        <div className="nw-float nw-animate-float fixed bottom-4 left-4 z-40 flex items-center gap-2 px-3 py-1.5 text-[11px]">
          <span className="nw-keycap">G</span>
          <span style={{ color: 'var(--text-muted)' }}>
            H Home · I Mail · L Calendar · D Docs · X Sheets · B Boards · K Talk · F Drive · P Photos · M Capture · C Contacts · Y Activity · V Vault · S Settings{harnessEnabled ? ' · A Harness' : ''}
          </span>
        </div>
      )}

      <ConflictReviewDrawer
        open={conflictDrawerOpen}
        conflicts={syncConflicts}
        onClose={() => setConflictDrawerOpen(false)}
        onResolve={(conflictId, choice) => {
          void syncCoordinator.resolveConflict(conflictId, choice).then(() => {
            notify(
              choice === 'both'
                ? 'Saved remote version as a copy.'
                : choice === 'remote'
                ? 'Accepted remote version.'
                : 'Kept local version.',
              'ok'
            );
          });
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
