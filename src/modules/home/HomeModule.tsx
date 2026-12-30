import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Camera,
  FilePlus2,
  FileText,
  Folder,
  FolderOpen,
  HardDrive,
  Inbox,
  KeyRound,
  NotebookPen,
  Pin,
  Plug,
  Search,
  UserPlus,
  Users,
  Wallet,
} from 'lucide-react';
import { db, formatBytes, formatRelativeTime } from '../../core/db';
import { filterByVault } from '../../core/vaultScope';
import { getAllFolderSyncStatuses, type FolderSyncStatus } from '../../core/driveSync';
import { getRecentItems, type RecentItemEntry } from '../../core/recentItems';
import { safeDbQuery, useMountedRef } from '../../core/safeAsync';
import { Calendar } from 'lucide-react';
import { expandEventsInRange, toIsoDate } from '../../core/calendarRecurrence';
import type {
  CalendarEventRecord,
  CaptureTab,
  ContactRecord,
  DocRecord,
  DriveNode,
  InboxMessage,
  LinkedFolderRecord,
  McpServerRecord,
  PluginManifest,
  VaultItemRecord,
  VaultRecord,
  WalletPassRecord,
  WalletReceiptRecord,
  WorkspaceModule,
} from '../../core/types';
import { AuthenticatorQuickCopyStrip } from '../../components/AuthenticatorQuickCopyStrip';
import { PluginWidgetFrame } from '../../components/PluginWidgetFrame';
import { Button, Input, SegmentedControl } from '../../components/ui/primitives';

type ActivityFilter = 'all' | 'docs' | 'drive' | 'inbox' | 'contacts';

interface ActivityEntry {
  id: string;
  kind: 'doc' | 'drive' | 'inbox' | 'contact' | 'mount';
  title: string;
  meta: string;
  timestamp: number;
  pinned?: boolean;
  onOpen: () => void;
}

interface HomeModuleProps {
  vault: VaultRecord | null;
  clearSeconds?: number;
  harnessEnabled?: boolean;
  enabledWidgetPlugins?: PluginManifest[];
  onNavigate: (mod: WorkspaceModule) => void;
  onOpenAuthenticator?: () => void;
  onOpenDoc: (docId: string) => void;
  onOpenDriveNode: (nodeId: string, parentId: string | null) => void;
  onOpenContact: (contactId: string) => void;
  onOpenThread: (peerHandle: string) => void;
  onNewDoc: () => void;
  onOpenQuickCapture: () => void;
  onOpenCapture: (tab?: CaptureTab) => void;
  onOpenMountFolder: () => void;
  onBreadcrumbChange: (label: string) => void;
  onNotify?: (msg: string, tone?: 'neutral' | 'ok' | 'warn' | 'err') => void;
}

export const HomeModule: React.FC<HomeModuleProps> = ({
  vault,
  clearSeconds = 30,
  harnessEnabled = false,
  enabledWidgetPlugins = [],
  onNavigate,
  onOpenAuthenticator,
  onOpenDoc,
  onOpenDriveNode,
  onOpenContact,
  onOpenThread,
  onNewDoc,
  onOpenQuickCapture,
  onOpenCapture,
  onOpenMountFolder,
  onBreadcrumbChange,
  onNotify,
}) => {
  const mountedRef = useMountedRef();
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [filter, setFilter] = useState<ActivityFilter>('all');
  const [search, setSearch] = useState('');

  const [docs, setDocs] = useState<DocRecord[]>([]);
  const [driveNodes, setDriveNodes] = useState<DriveNode[]>([]);
  const [messages, setMessages] = useState<InboxMessage[]>([]);
  const [contacts, setContacts] = useState<ContactRecord[]>([]);
  const [linkedFolders, setLinkedFolders] = useState<LinkedFolderRecord[]>([]);
  const [syncStatuses, setSyncStatuses] = useState<Record<string, FolderSyncStatus>>({});
  const [recentVisits, setRecentVisits] = useState<RecentItemEntry[]>([]);
  const [upcomingEvents, setUpcomingEvents] = useState<CalendarEventRecord[]>([]);
  const [walletPasses, setWalletPasses] = useState<WalletPassRecord[]>([]);
  const [walletReceipts, setWalletReceipts] = useState<WalletReceiptRecord[]>([]);
  const [vaultItems, setVaultItems] = useState<VaultItemRecord[]>([]);
  const [mcpServers, setMcpServers] = useState<McpServerRecord[]>([]);

  const loadOverview = useCallback(async () => {
    setLoadError(null);
    try {
      const [rawD, rawN, rawM, rawC, rawLf] = await Promise.all([
        safeDbQuery(() => db.docs.orderBy('updatedAt').reverse().toArray(), [], 'home.docs'),
        safeDbQuery(
          () => db.driveNodes.orderBy('updatedAt').reverse().toArray(),
          [],
          'home.driveNodes'
        ),
        safeDbQuery(
          () => db.messages.orderBy('timestamp').reverse().toArray(),
          [],
          'home.messages'
        ),
        safeDbQuery(
          () => db.contacts.orderBy('addedAt').reverse().toArray(),
          [],
          'home.contacts'
        ),
        safeDbQuery(
          () => db.linkedFolders.orderBy('lastAccessedAt').reverse().toArray(),
          [],
          'home.linkedFolders'
        ),
      ]);
      const d = filterByVault(rawD).slice(0, 40);
      const n = filterByVault(rawN).slice(0, 40);
      const m = filterByVault(rawM).slice(0, 40);
      const c = filterByVault(rawC).slice(0, 30);
      const lf = filterByVault(rawLf);
      const today = new Date();
      const todayIso = toIsoDate(today);
      const endIso = toIsoDate(new Date(today.getTime() + 86_400_000 * 60));
      const evRows = filterByVault(
        await safeDbQuery(() => db.calendarEvents.orderBy('date').toArray(), [], 'home.calendar')
      );
      const [rawWP, rawWR, rawVI, rawMCP] = await Promise.all([
        safeDbQuery(() => db.walletPasses.toArray(), [], 'home.walletPasses'),
        safeDbQuery(() => db.walletReceipts.toArray(), [], 'home.walletReceipts'),
        safeDbQuery(() => db.vaultItems.toArray(), [], 'home.vaultItems'),
        safeDbQuery(() => db.mcpServers.toArray(), [], 'home.mcpServers'),
      ]);
      const expanded = expandEventsInRange(evRows, todayIso, endIso, 4);
      if (!mountedRef.current) return;
      setDocs(d);
      setDriveNodes(n);
      setMessages(m);
      setContacts(c);
      setLinkedFolders(lf);
      setWalletPasses(filterByVault(rawWP));
      setWalletReceipts(filterByVault(rawWR));
      setVaultItems(filterByVault(rawVI));
      setMcpServers(filterByVault(rawMCP));
      setSyncStatuses(getAllFolderSyncStatuses());
      setRecentVisits(getRecentItems());
      setUpcomingEvents(
        expanded.slice(0, 4).map((occ) => ({ ...occ.base, date: occ.occurrenceDate }))
      );
    } catch (err) {
      if (typeof console !== 'undefined') {
        console.error('[home.loadOverview]', err);
      }
      if (!mountedRef.current) return;
      setLoadError('Unable to load workspace overview. Try again or inspect Settings → Health Check.');
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [mountedRef]);

  useEffect(() => {
    onBreadcrumbChange('Overview');
  }, [onBreadcrumbChange]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const unreadCount = useMemo(
    () => messages.filter((m) => m.direction === 'in' && !m.readAt).length,
    [messages]
  );

  const pinnedItems = useMemo<ActivityEntry[]>(() => {
    const items: ActivityEntry[] = [];
    for (const d of docs) {
      if (d.pinned) {
        items.push({
          id: `pin-doc-${d.id}`,
          kind: 'doc',
          title: d.title || 'Untitled Document',
          meta: `Doc · ${formatRelativeTime(d.updatedAt)}`,
          timestamp: d.updatedAt,
          pinned: true,
          onOpen: () => onOpenDoc(d.id),
        });
      }
    }
    for (const n of driveNodes) {
      if (n.pinned) {
        items.push({
          id: `pin-drive-${n.id}`,
          kind: 'drive',
          title: n.name,
          meta: `${n.type === 'folder' ? 'Folder' : formatBytes(n.size)} · ${formatRelativeTime(n.updatedAt)}`,
          timestamp: n.updatedAt,
          pinned: true,
          onOpen: () => onOpenDriveNode(n.id, n.parentId),
        });
      }
    }
    for (const c of contacts) {
      if (c.pinned) {
        items.push({
          id: `pin-contact-${c.id}`,
          kind: 'contact',
          title: c.displayName || c.handle,
          meta: `Contact · ${c.handle}`,
          timestamp: c.lastSeenAt ?? c.addedAt,
          pinned: true,
          onOpen: () => onOpenContact(c.id),
        });
      }
    }
    return items.sort((a, b) => b.timestamp - a.timestamp).slice(0, 8);
  }, [docs, driveNodes, contacts, onOpenDoc, onOpenDriveNode, onOpenContact]);

  const recentCards = useMemo<ActivityEntry[]>(() => {
    const mapped: ActivityEntry[] = [];
    for (const visit of recentVisits) {
      if (visit.kind === 'doc') {
        mapped.push({
          id: `rec-doc-${visit.id}`,
          kind: 'doc',
          title: visit.label,
          meta: `Doc · Viewed ${formatRelativeTime(visit.visitedAt)}`,
          timestamp: visit.visitedAt,
          onOpen: () => onOpenDoc(visit.id),
        });
      } else if (visit.kind === 'drive') {
        const node = driveNodes.find((n) => n.id === visit.id);
        mapped.push({
          id: `rec-drive-${visit.id}`,
          kind: 'drive',
          title: visit.label,
          meta: `Drive · Viewed ${formatRelativeTime(visit.visitedAt)}`,
          timestamp: visit.visitedAt,
          onOpen: () => onOpenDriveNode(visit.id, node?.parentId ?? null),
        });
      } else if (visit.kind === 'contact') {
        mapped.push({
          id: `rec-contact-${visit.id}`,
          kind: 'contact',
          title: visit.label,
          meta: `Contact · Viewed ${formatRelativeTime(visit.visitedAt)}`,
          timestamp: visit.visitedAt,
          onOpen: () => onOpenContact(visit.id),
        });
      } else if (visit.kind === 'thread') {
        mapped.push({
          id: `rec-thread-${visit.id}`,
          kind: 'inbox',
          title: visit.label,
          meta: `Inbox · Viewed ${formatRelativeTime(visit.visitedAt)}`,
          timestamp: visit.visitedAt,
          onOpen: () => onOpenThread(visit.id),
        });
      }
    }
    if (mapped.length === 0) {
      return docs.slice(0, 6).map((d) => ({
        id: `rec-fallback-doc-${d.id}`,
        kind: 'doc',
        title: d.title || 'Untitled Document',
        meta: `Doc · Updated ${formatRelativeTime(d.updatedAt)}`,
        timestamp: d.updatedAt,
        onOpen: () => onOpenDoc(d.id),
      }));
    }
    return mapped.slice(0, 6);
  }, [recentVisits, driveNodes, docs, onOpenDoc, onOpenDriveNode, onOpenContact, onOpenThread]);

  const timeline = useMemo<ActivityEntry[]>(() => {
    const entries: ActivityEntry[] = [];

    for (const d of docs) {
      entries.push({
        id: `tl-doc-${d.id}`,
        kind: 'doc',
        title: d.title || 'Untitled Document',
        meta: d.previewText ? `Docs · ${d.previewText.slice(0, 72)}` : 'Docs · Collaborative note',
        timestamp: d.updatedAt,
        pinned: d.pinned,
        onOpen: () => onOpenDoc(d.id),
      });
    }

    for (const n of driveNodes) {
      entries.push({
        id: `tl-drive-${n.id}`,
        kind: 'drive',
        title: n.name,
        meta:
          n.type === 'folder'
            ? 'Drive · Folder'
            : `Drive · ${formatBytes(n.size)} · ${n.storageBackend === 'opfs' ? 'OPFS' : 'IndexedDB'}`,
        timestamp: n.updatedAt,
        pinned: n.pinned,
        onOpen: () => onOpenDriveNode(n.id, n.parentId),
      });
    }

    for (const m of messages) {
      entries.push({
        id: `tl-msg-${m.id}`,
        kind: 'inbox',
        title: m.subject?.trim() || m.peerHandle,
        meta: `Inbox · ${m.direction === 'in' ? 'From' : 'To'} ${m.peerHandle} · ${m.body.slice(0, 56)}`,
        timestamp: m.timestamp,
        onOpen: () => onOpenThread(m.peerHandle),
      });
    }

    for (const c of contacts) {
      entries.push({
        id: `tl-contact-${c.id}`,
        kind: 'contact',
        title: c.displayName || c.handle,
        meta: `Contacts · ${c.handle} · ${c.verified ? 'Verified' : 'Unverified'}`,
        timestamp: c.lastSeenAt ?? c.addedAt,
        pinned: c.pinned,
        onOpen: () => onOpenContact(c.id),
      });
    }

    for (const lf of linkedFolders) {
      entries.push({
        id: `tl-mount-${lf.id}`,
        kind: 'mount',
        title: lf.label,
        meta: 'Drive · Mounted local folder',
        timestamp: lf.lastAccessedAt,
        onOpen: () => onNavigate('drive'),
      });
    }

    const q = search.trim().toLowerCase();
    return entries
      .filter((item) => {
        if (filter === 'docs' && item.kind !== 'doc') return false;
        if (filter === 'drive' && item.kind !== 'drive' && item.kind !== 'mount') return false;
        if (filter === 'inbox' && item.kind !== 'inbox') return false;
        if (filter === 'contacts' && item.kind !== 'contact') return false;
        if (q && !`${item.title} ${item.meta}`.toLowerCase().includes(q)) return false;
        return true;
      })
      .sort((a, b) => b.timestamp - a.timestamp)
      .slice(0, 30);
  }, [
    docs,
    driveNodes,
    messages,
    contacts,
    linkedFolders,
    filter,
    search,
    onOpenDoc,
    onOpenDriveNode,
    onOpenThread,
    onOpenContact,
    onNavigate,
  ]);

  const renderIcon = (kind: ActivityEntry['kind']) => {
    switch (kind) {
      case 'doc':
        return <FileText className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} />;
      case 'drive':
        return <HardDrive className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} />;
      case 'mount':
        return <FolderOpen className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} />;
      case 'inbox':
        return <Inbox className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} />;
      case 'contact':
        return <Users className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} />;
    }
  };

  const upcomingBillsCount = useMemo(() => {
    const today = toIsoDate(new Date());
    return walletReceipts.filter((r) => r.recurringCycle !== 'none' && r.nextDueDate && r.nextDueDate >= today).length;
  }, [walletReceipts]);

  const missingTotpCount = useMemo(
    () => vaultItems.filter((i) => i.kind === 'login' && !i.hasTotp).length,
    [vaultItems]
  );

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-[1160px] space-y-7 px-3.5 py-5 sm:px-6 sm:py-7">
        {/* Header & Primary Actions */}
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="min-w-0">
            <h1
              className="text-[22px] font-semibold tracking-[-0.024em]"
              style={{ color: 'var(--text-primary)', textWrap: 'balance' }}
            >
              {vault ? `Welcome back, ${vault.username}` : 'Workspace Home'}
            </h1>
            <p className="mt-1 text-[13px]" style={{ color: 'var(--text-muted)' }}>
              {vault
                ? `${vault.handle} · Everything encrypted and stored locally`
                : 'Recent activity, pinned items, and quick capture across your local workspace'}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <Button variant="primary" size="sm" onClick={onNewDoc}>
              <FilePlus2 className="h-3.5 w-3.5" strokeWidth={1.5} />
              New Doc
            </Button>
            <Button variant="secondary" size="sm" onClick={onOpenQuickCapture}>
              <NotebookPen className="h-3.5 w-3.5" strokeWidth={1.5} />
              Quick Capture
            </Button>
            <Button variant="secondary" size="sm" onClick={() => onOpenCapture('camera')}>
              <Camera className="h-3.5 w-3.5" strokeWidth={1.5} />
              Capture
            </Button>
            <Button variant="secondary" size="sm" onClick={onOpenMountFolder}>
              <Folder className="h-3.5 w-3.5" strokeWidth={1.5} />
              Mount Folder
            </Button>
          </div>
        </div>

        {/* Error Recovery Banner */}
        {loadError && (
          <div
            role="alert"
            aria-live="polite"
            className="flex items-center justify-between gap-3 rounded-[6px] border px-4 py-3 text-xs"
            style={{
              borderColor: 'var(--semantic-err)',
              backgroundColor: 'var(--semantic-err-subtle)',
              color: 'var(--semantic-err)',
            }}
          >
            <span>{loadError}</span>
            <Button variant="secondary" size="xs" onClick={() => void loadOverview()}>
              Retry
            </Button>
          </div>
        )}

        {/* Quiet Single-Level Metric Strip */}
        <div
          className="grid grid-cols-2 divide-y rounded-[8px] border sm:grid-cols-4 sm:divide-x sm:divide-y-0"
          style={{
            borderColor: 'var(--border-hairline)',
            backgroundColor: 'var(--bg-rail)',
          }}
        >
          {[
            { label: 'Documents', value: docs.length, onClick: () => onNavigate('docs') },
            { label: 'Drive items', value: driveNodes.length, onClick: () => onNavigate('drive') },
            { label: 'Unread mail', value: unreadCount, onClick: () => onNavigate('inbox') },
            {
              label: 'Mounted folders',
              value: linkedFolders.length,
              onClick: () => onNavigate('drive'),
            },
          ].map((stat) => (
            <button
              key={stat.label}
              type="button"
              onClick={stat.onClick}
              className="flex flex-col items-start px-4 py-3.5 text-left transition-colors hover:bg-[var(--bg-hover)]"
              style={{ borderColor: 'var(--border-hairline)' }}
            >
              <span className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                {stat.label}
              </span>
              <span
                className="font-mono-tabular mt-1 text-[20px] font-semibold tracking-[-0.02em]"
                style={{ color: 'var(--text-primary)' }}
              >
                {loading ? '—' : stat.value}
              </span>
            </button>
          ))}
        </div>

        {/* Responsive Hub Shortcuts: Wallet, Vault Autofill, People Lookup, MCP Tools */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <button
            type="button"
            onClick={() => onNavigate('wallet')}
            className="flex items-start gap-3 rounded-[8px] border p-3.5 text-left transition-colors hover:bg-[var(--bg-hover)]"
            style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-canvas)' }}
          >
            <Wallet className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={1.5} style={{ color: 'var(--accent)' }} />
            <div className="min-w-0">
              <p className="text-[12.5px] font-semibold">Afno Wallet</p>
              <p className="font-mono-tabular mt-0.5 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                {walletPasses.length} passes · {upcomingBillsCount} due
              </p>
            </div>
          </button>
          <button
            type="button"
            onClick={() => onNavigate('vault')}
            className="flex items-start gap-3 rounded-[8px] border p-3.5 text-left transition-colors hover:bg-[var(--bg-hover)]"
            style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-canvas)' }}
          >
            <KeyRound className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={1.5} style={{ color: 'var(--accent)' }} />
            <div className="min-w-0">
              <p className="text-[12.5px] font-semibold">Vault Autofill</p>
              <p className="font-mono-tabular mt-0.5 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                {vaultItems.length} items{missingTotpCount > 0 ? ` · ${missingTotpCount} no 2FA` : ''}
              </p>
            </div>
          </button>
          <button
            type="button"
            onClick={() => onNavigate('contacts')}
            className="flex items-start gap-3 rounded-[8px] border p-3.5 text-left transition-colors hover:bg-[var(--bg-hover)]"
            style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-canvas)' }}
          >
            <UserPlus className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={1.5} style={{ color: 'var(--accent)' }} />
            <div className="min-w-0">
              <p className="text-[12.5px] font-semibold">Find by Username</p>
              <p className="font-mono-tabular mt-0.5 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                {contacts.length} saved · WebFinger / NIP-05
              </p>
            </div>
          </button>
          <button
            type="button"
            onClick={() => onNavigate(harnessEnabled ? 'harness' : 'settings')}
            className="flex items-start gap-3 rounded-[8px] border p-3.5 text-left transition-colors hover:bg-[var(--bg-hover)]"
            style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-canvas)' }}
          >
            <Plug className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={1.5} style={{ color: 'var(--accent)' }} />
            <div className="min-w-0">
              <p className="text-[12.5px] font-semibold">
                {harnessEnabled ? 'MCP & Recipes' : 'Plugins & MCP'}
              </p>
              <p className="font-mono-tabular mt-0.5 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                {harnessEnabled
                  ? `${mcpServers.length} connectors active`
                  : 'Disabled · Enable in Settings'}
              </p>
            </div>
          </button>
        </div>

        {/* 1-Tap 2FA Authenticator Quick Copy Strip */}
        <AuthenticatorQuickCopyStrip
          vault={vault}
          clearSeconds={clearSeconds}
          onOpenAuthenticator={onOpenAuthenticator ?? (() => onNavigate('vault'))}
          onNotify={onNotify ?? (() => {})}
        />

        {/* Disk Folder Sync Status & Conflicts */}
        {linkedFolders.length > 0 && (
          <section
            className="rounded-[8px] border"
            style={{
              borderColor: 'var(--border-hairline)',
              backgroundColor: 'var(--bg-rail)',
            }}
          >
            <div
              className="flex items-center justify-between border-b px-4 py-2.5"
              style={{ borderColor: 'var(--border-hairline)' }}
            >
              <span className="flex items-center gap-2 text-[12.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                <FolderOpen className="h-3.5 w-3.5" strokeWidth={1.5} style={{ color: 'var(--text-faint)' }} />
                Disk Folder Sync
              </span>
              <button
                type="button"
                onClick={() => onNavigate('drive')}
                className="text-[11.5px] transition-colors hover:underline"
                style={{ color: 'var(--text-muted)' }}
              >
                Open Drive
              </button>
            </div>
            <div className="divide-y" style={{ borderColor: 'var(--border-hairline)' }}>
              {linkedFolders.slice(0, 4).map((lf) => {
                const st = syncStatuses[lf.id];
                const hasConflicts = Boolean(st && st.conflictCount > 0);
                return (
                  <button
                    key={lf.id}
                    type="button"
                    onClick={() => onNavigate('drive')}
                    className="flex w-full items-center justify-between gap-3 px-4 py-2.5 text-left text-xs transition-colors hover:bg-[var(--bg-hover)]"
                    style={{ borderColor: 'var(--border-hairline)' }}
                  >
                    <span className="truncate font-medium" style={{ color: 'var(--text-primary)' }}>
                      {lf.label}
                    </span>
                    <span
                      className="font-mono-tabular shrink-0 text-[11px]"
                      style={{ color: hasConflicts ? 'var(--semantic-warn)' : 'var(--text-faint)' }}
                    >
                      {st
                        ? `${hasConflicts ? `${st.conflictCount} conflict${st.conflictCount === 1 ? '' : 's'} · ` : ''}${st.pullCount}↓ ${st.pushCount}↑ · ${formatRelativeTime(st.lastScannedAt)}`
                        : 'Not scanned yet'}
                    </span>
                  </button>
                );
              })}
            </div>
          </section>
        )}

        {/* Calm Overview: Pinned & Recently Visited */}
        <div className="grid grid-cols-1 gap-8 lg:grid-cols-2">
          <section className="space-y-3">
            <div className="flex items-center justify-between">
              <h2
                className="text-[13px] font-semibold tracking-[-0.01em]"
                style={{ color: 'var(--text-primary)' }}
              >
                Recent
              </h2>
              <button
                type="button"
                onClick={() => onNavigate('docs')}
                className="text-[11.5px] transition-colors hover:underline"
                style={{ color: 'var(--text-muted)' }}
              >
                Open Docs
              </button>
            </div>

            {loading ? (
              <div className="space-y-2">
                {[0, 1, 2].map((i) => (
                  <div
                    key={i}
                    className="h-[44px] rounded-[6px] border"
                    style={{
                      borderColor: 'var(--border-hairline)',
                      backgroundColor: 'var(--bg-rail)',
                    }}
                  />
                ))}
              </div>
            ) : recentCards.length === 0 ? (
              <div
                className="flex flex-col items-start gap-2.5 rounded-[8px] border px-4 py-5"
                style={{
                  borderColor: 'var(--border-hairline)',
                  backgroundColor: 'var(--bg-rail)',
                }}
              >
                <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                  Items you open across Docs, Drive, Inbox, and Contacts appear here.
                </p>
                <Button variant="secondary" size="xs" onClick={onNewDoc}>
                  Create your first doc
                </Button>
              </div>
            ) : (
              <div
                className="divide-y rounded-[8px] border"
                style={{
                  borderColor: 'var(--border-hairline)',
                  backgroundColor: 'var(--bg-canvas)',
                }}
              >
                {recentCards.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={item.onOpen}
                    className="flex h-[44px] w-full items-center justify-between gap-3 px-3.5 text-left transition-colors hover:bg-[var(--bg-hover)]"
                    style={{ borderColor: 'var(--border-hairline)' }}
                  >
                    <span className="flex min-w-0 items-center gap-2.5" style={{ color: 'var(--text-secondary)' }}>
                      {renderIcon(item.kind)}
                      <span
                        className="truncate text-[12.5px] font-medium"
                        style={{ color: 'var(--text-primary)' }}
                      >
                        {item.title}
                      </span>
                    </span>
                    <span
                      className="font-mono-tabular shrink-0 text-[11px]"
                      style={{ color: 'var(--text-faint)' }}
                    >
                      {formatRelativeTime(item.timestamp)}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </section>

          <section className="space-y-3">
            <div className="flex items-center justify-between">
              <h2
                className="text-[13px] font-semibold tracking-[-0.01em]"
                style={{ color: 'var(--text-primary)' }}
              >
                Pinned
              </h2>
              <span className="text-[11.5px]" style={{ color: 'var(--text-faint)' }}>
                {pinnedItems.length} pinned
              </span>
            </div>

            {loading ? (
              <div className="space-y-2">
                {[0, 1, 2].map((i) => (
                  <div
                    key={i}
                    className="h-[44px] rounded-[6px] border"
                    style={{
                      borderColor: 'var(--border-hairline)',
                      backgroundColor: 'var(--bg-rail)',
                    }}
                  />
                ))}
              </div>
            ) : pinnedItems.length === 0 ? (
              <div
                className="flex flex-col items-start gap-2 rounded-[8px] border px-4 py-5"
                style={{
                  borderColor: 'var(--border-hairline)',
                  backgroundColor: 'var(--bg-rail)',
                }}
              >
                <p className="text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                  Pin important docs, Drive files, or contacts to keep them anchored on Home.
                </p>
                <button
                  type="button"
                  onClick={() => onNavigate('drive')}
                  className="text-[11.5px] font-medium hover:underline"
                  style={{ color: 'var(--accent)' }}
                >
                  Browse Drive
                </button>
              </div>
            ) : (
              <div
                className="divide-y rounded-[8px] border"
                style={{
                  borderColor: 'var(--border-hairline)',
                  backgroundColor: 'var(--bg-canvas)',
                }}
              >
                {pinnedItems.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={item.onOpen}
                    className="flex h-[44px] w-full items-center justify-between gap-3 px-3.5 text-left transition-colors hover:bg-[var(--bg-hover)]"
                    style={{ borderColor: 'var(--border-hairline)' }}
                  >
                    <span className="flex min-w-0 items-center gap-2.5" style={{ color: 'var(--text-secondary)' }}>
                      <Pin
                        className="h-3 w-3 shrink-0"
                        strokeWidth={1.5}
                        style={{ color: 'var(--accent)' }}
                      />
                      <span
                        className="truncate text-[12.5px] font-medium"
                        style={{ color: 'var(--text-primary)' }}
                      >
                        {item.title}
                      </span>
                    </span>
                    <span
                      className="shrink-0 truncate text-[11px]"
                      style={{ color: 'var(--text-faint)' }}
                    >
                      {item.meta}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </section>
        </div>

        {/* Chronological Activity Timeline */}
        <section className="space-y-3.5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2
              className="text-[13px] font-semibold tracking-[-0.01em]"
              style={{ color: 'var(--text-primary)' }}
            >
              Activity feed
            </h2>

            <div className="flex flex-wrap items-center gap-2">
              <SegmentedControl<ActivityFilter>
                ariaLabel="Filter activity feed"
                value={filter}
                onChange={setFilter}
                options={[
                  { value: 'all', label: 'All' },
                  { value: 'docs', label: 'Docs' },
                  { value: 'drive', label: 'Drive' },
                  { value: 'inbox', label: 'Inbox' },
                  { value: 'contacts', label: 'Contacts' },
                ]}
              />
              <div className="relative w-full sm:w-[190px]">
                <Search
                  className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2"
                  strokeWidth={1.5}
                  style={{ color: 'var(--text-faint)' }}
                />
                <Input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Filter timeline…"
                  className="h-[30px] pl-8 text-xs"
                />
              </div>
            </div>
          </div>

          {loading ? (
            <div className="space-y-2">
              {[0, 1, 2, 3].map((i) => (
                <div
                  key={i}
                  className="h-[46px] rounded-[6px] border"
                  style={{
                    borderColor: 'var(--border-hairline)',
                    backgroundColor: 'var(--bg-rail)',
                  }}
                />
              ))}
            </div>
          ) : timeline.length === 0 ? (
            <div
              className="rounded-[8px] border px-5 py-8 text-center text-xs"
              style={{
                borderColor: 'var(--border-hairline)',
                backgroundColor: 'var(--bg-rail)',
                color: 'var(--text-muted)',
              }}
            >
              No matching activity yet. Create a document, capture media, or mount a folder to begin.
            </div>
          ) : (
            <div
              className="divide-y rounded-[8px] border"
              style={{
                borderColor: 'var(--border-hairline)',
                backgroundColor: 'var(--bg-canvas)',
              }}
            >
              {timeline.map((entry) => (
                <button
                  key={entry.id}
                  type="button"
                  onClick={entry.onOpen}
                  className="flex w-full items-center justify-between gap-4 px-4 py-2.5 text-left transition-colors hover:bg-[var(--bg-hover)]"
                  style={{ borderColor: 'var(--border-hairline)' }}
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <span style={{ color: 'var(--text-faint)' }}>{renderIcon(entry.kind)}</span>
                    <div className="min-w-0">
                      <p
                        className="truncate text-[12.5px] font-medium"
                        style={{ color: 'var(--text-primary)' }}
                      >
                        {entry.title}
                      </p>
                      <p
                        className="truncate text-[11.5px]"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        {entry.meta}
                      </p>
                    </div>
                  </div>
                  <span
                    className="font-mono-tabular shrink-0 text-[11px]"
                    style={{ color: 'var(--text-faint)' }}
                  >
                    {formatRelativeTime(entry.timestamp)}
                  </span>
                </button>
              ))}
            </div>
          )}
        </section>

        {/* Afno Upcoming Calendar Agenda */}
        {upcomingEvents.length > 0 && (
          <section>
            <div
              className="rounded-[8px] border p-4"
              style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-rail)' }}
            >
              <div className="mb-2.5 flex items-center justify-between">
                <span className="inline-flex items-center gap-2 text-[12.5px] font-semibold">
                  <Calendar className="h-3.5 w-3.5" strokeWidth={1.5} style={{ color: 'var(--accent)' }} />
                  Upcoming Events
                </span>
                <button
                  type="button"
                  onClick={() => onNavigate('calendar')}
                  className="text-[11.5px] font-medium hover:underline"
                  style={{ color: 'var(--accent)' }}
                >
                  Open Calendar
                </button>
              </div>
              <div className="divide-y" style={{ borderColor: 'var(--border-hairline)' }}>
                {upcomingEvents.map((ev, idx) => (
                  <div
                    key={`${ev.id}-${ev.date}-${idx}`}
                    className="flex items-center justify-between gap-2 py-2 text-[12px]"
                    style={{ borderColor: 'var(--border-hairline)' }}
                  >
                    <span className="truncate font-medium">
                      {ev.title}
                      {ev.recurrence && ev.recurrence !== 'none' && (
                        <span className="ml-1.5 text-[11px] font-normal" style={{ color: 'var(--text-faint)' }}>
                          · {ev.recurrence}
                        </span>
                      )}
                    </span>
                    <span className="font-mono-tabular shrink-0 text-[11px]" style={{ color: 'var(--text-faint)' }}>
                      {ev.date} {ev.allDay ? '' : ev.startTime}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </section>
        )}

        {/* Sandboxed Plugin Widget Slots */}
        {enabledWidgetPlugins.length > 0 && (
          <section className="space-y-3">
            <h2 className="text-[13px] font-semibold tracking-[-0.01em]" style={{ color: 'var(--text-primary)' }}>
              Plugin Widgets
            </h2>
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              {enabledWidgetPlugins.map((plugin) => (
                <PluginWidgetFrame key={plugin.id} manifest={plugin} />
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  );
};
