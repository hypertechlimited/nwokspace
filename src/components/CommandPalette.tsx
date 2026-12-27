import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Camera,
  Clock,
  CornerDownLeft,
  Download,
  File,
  FilePlus2,
  FileText,
  Folder,
  FolderPlus,
  HardDrive,
  HelpCircle,
  Home,
  Inbox,
  KeyRound,
  Lock,
  Maximize2,
  MessageSquarePlus,
  Moon,
  Pin,
  Rows3,
  Search,
  Settings,
  Sun,
  Trash2,
  Upload,
  Users,
} from 'lucide-react';
import { db } from '../core/db';
import { getRecentItems, type RecentItemEntry } from '../core/recentItems';
import type {
  ContactRecord,
  DensityMode,
  DocRecord,
  DriveNode,
  InboxMessage,
  ThemeMode,
  WorkspaceModule,
} from '../core/types';
import { Keycap, ModalFrame, Shortcut } from './ui/primitives';

interface PaletteAction {
  id: string;
  label: string;
  subtitle?: string;
  group: string;
  shortcutKeys?: string[];
  previewTheme?: ThemeMode;
  icon: React.ReactNode;
  run: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  hasVault: boolean;
  theme: ThemeMode;
  density: DensityMode;
  onNavigate: (mod: WorkspaceModule) => void;
  onOpenDoc: (docId: string) => void;
  onOpenDriveNode: (nodeId: string, parentId: string | null) => void;
  onOpenContact: (contactId: string) => void;
  onOpenThread: (peerHandle: string) => void;
  onNewDoc: () => void;
  onNewFolder: () => void;
  onComposeMessage: () => void;
  onImportBackup: () => void;
  onToggleFocus: () => void;
  onSetTheme: (theme: ThemeMode) => void;
  onToggleDensity: () => void;
  onLockVault: () => void;
  onExportBackup: () => void;
  onOpenHelp: () => void;
}

export const CommandPalette: React.FC<CommandPaletteProps> = ({
  open,
  onClose,
  hasVault,
  theme,
  density,
  onNavigate,
  onOpenDoc,
  onOpenDriveNode,
  onOpenContact,
  onOpenThread,
  onNewDoc,
  onNewFolder,
  onComposeMessage,
  onImportBackup,
  onToggleFocus,
  onSetTheme,
  onToggleDensity,
  onLockVault,
  onExportBackup,
  onOpenHelp,
}) => {
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const committedRef = useRef(false);
  const initialThemeRef = useRef<ThemeMode>(theme);

  // Live IndexedDB snapshot for instant universal search
  const [docs, setDocs] = useState<DocRecord[]>([]);
  const [contacts, setContacts] = useState<ContactRecord[]>([]);
  const [driveNodes, setDriveNodes] = useState<DriveNode[]>([]);
  const [threads, setThreads] = useState<InboxMessage[]>([]);
  const [recents, setRecents] = useState<RecentItemEntry[]>([]);

  useEffect(() => {
    if (!open) return;
    committedRef.current = false;
    initialThemeRef.current = theme;
    setQuery('');
    setSelectedIndex(0);
    setRecents(getRecentItems());
    window.setTimeout(() => inputRef.current?.focus(), 10);

    void Promise.all([
      db.docs.orderBy('updatedAt').reverse().limit(40).toArray(),
      db.contacts.toArray(),
      db.driveNodes.orderBy('updatedAt').reverse().limit(60).toArray(),
      db.messages.orderBy('timestamp').reverse().limit(80).toArray(),
    ]).then(([d, c, f, msgs]) => {
      setDocs(d);
      setContacts(c);
      setDriveNodes(f);
      // Deduplicate latest message per peerHandle
      const seen = new Set<string>();
      const latestThreads: InboxMessage[] = [];
      for (const m of msgs) {
        if (!seen.has(m.peerHandle)) {
          seen.add(m.peerHandle);
          latestThreads.push(m);
        }
      }
      setThreads(latestThreads);
    });
  }, [open]);

  const handleDismiss = () => {
    if (!committedRef.current && initialThemeRef.current !== theme) {
      document.documentElement.setAttribute('data-theme', initialThemeRef.current);
      document.documentElement.classList.toggle(
        'dark',
        initialThemeRef.current === 'dark' || initialThemeRef.current === 'oled'
      );
    }
    onClose();
  };

  const baseActions = useMemo<PaletteAction[]>(() => {
    const items: PaletteAction[] = [
      {
        id: 'act-new-doc',
        label: 'Create Collaborative Doc',
        group: 'Actions',
        icon: <FilePlus2 className="h-[15px] w-[15px]" strokeWidth={1.5} />,
        run: onNewDoc,
      },
      {
        id: 'act-new-folder',
        label: 'Create Drive Folder',
        group: 'Actions',
        icon: <FolderPlus className="h-[15px] w-[15px]" strokeWidth={1.5} />,
        run: onNewFolder,
      },
      {
        id: 'act-compose',
        label: 'Compose Encrypted Message',
        group: 'Actions',
        icon: <MessageSquarePlus className="h-[15px] w-[15px]" strokeWidth={1.5} />,
        run: onComposeMessage,
      },
      {
        id: 'nav-inbox',
        label: 'Go to Inbox',
        group: 'Navigation',
        shortcutKeys: ['G', 'I'],
        icon: <Inbox className="h-[15px] w-[15px]" strokeWidth={1.5} />,
        run: () => onNavigate('inbox'),
      },
      {
        id: 'nav-docs',
        label: 'Go to Docs',
        group: 'Navigation',
        shortcutKeys: ['G', 'D'],
        icon: <FileText className="h-[15px] w-[15px]" strokeWidth={1.5} />,
        run: () => onNavigate('docs'),
      },
      {
        id: 'nav-drive',
        label: 'Go to Drive',
        group: 'Navigation',
        shortcutKeys: ['G', 'F'],
        icon: <HardDrive className="h-[15px] w-[15px]" strokeWidth={1.5} />,
        run: () => onNavigate('drive'),
      },
      {
        id: 'nav-home',
        label: 'Go to Home',
        group: 'Navigation',
        shortcutKeys: ['G', 'H'],
        icon: <Home className="h-[15px] w-[15px]" strokeWidth={1.5} />,
        run: () => onNavigate('home'),
      },
      {
        id: 'nav-capture',
        label: 'Go to Capture (Camera, Voice, GPS)',
        group: 'Navigation',
        shortcutKeys: ['G', 'M'],
        icon: <Camera className="h-[15px] w-[15px]" strokeWidth={1.5} />,
        run: () => onNavigate('capture'),
      },
      {
        id: 'nav-contacts',
        label: 'Go to Contacts',
        group: 'Navigation',
        shortcutKeys: ['G', 'C'],
        icon: <Users className="h-[15px] w-[15px]" strokeWidth={1.5} />,
        run: () => onNavigate('contacts'),
      },
      {
        id: 'nav-trash',
        label: 'Go to Trash',
        group: 'Navigation',
        shortcutKeys: ['G', 'T'],
        icon: <Trash2 className="h-[15px] w-[15px]" strokeWidth={1.5} />,
        run: () => onNavigate('trash'),
      },
      {
        id: 'nav-vault',
        label: 'Go to Identity Vault',
        group: 'Navigation',
        shortcutKeys: ['G', 'V'],
        icon: <KeyRound className="h-[15px] w-[15px]" strokeWidth={1.5} />,
        run: () => onNavigate('vault'),
      },
      {
        id: 'nav-settings',
        label: 'Go to Settings',
        group: 'Navigation',
        shortcutKeys: ['G', 'S'],
        icon: <Settings className="h-[15px] w-[15px]" strokeWidth={1.5} />,
        run: () => onNavigate('settings'),
      },
      {
        id: 'act-focus',
        label: 'Toggle Focus Mode',
        group: 'Workspace',
        shortcutKeys: ['Ctrl', '\\'],
        icon: <Maximize2 className="h-[15px] w-[15px]" strokeWidth={1.5} />,
        run: onToggleFocus,
      },
      {
        id: 'act-density',
        label: `Switch Density to ${density === 'comfortable' ? 'Compact (32px)' : 'Comfortable (44px)'}`,
        group: 'Workspace',
        icon: <Rows3 className="h-[15px] w-[15px]" strokeWidth={1.5} />,
        run: onToggleDensity,
      },
      {
        id: 'theme-dark',
        label: `Theme: Obsidian Dark${theme === 'dark' ? ' (active)' : ''}`,
        subtitle: 'Preview on hover',
        group: 'Appearance',
        previewTheme: 'dark',
        icon: <Moon className="h-[15px] w-[15px]" strokeWidth={1.5} />,
        run: () => onSetTheme('dark'),
      },
      {
        id: 'theme-light',
        label: `Theme: Alabaster Light${theme === 'light' ? ' (active)' : ''}`,
        subtitle: 'Preview on hover',
        group: 'Appearance',
        previewTheme: 'light',
        icon: <Sun className="h-[15px] w-[15px]" strokeWidth={1.5} />,
        run: () => onSetTheme('light'),
      },
      {
        id: 'theme-oled',
        label: `Theme: True OLED${theme === 'oled' ? ' (active)' : ''}`,
        subtitle: 'Preview on hover',
        group: 'Appearance',
        previewTheme: 'oled',
        icon: <Moon className="h-[15px] w-[15px]" strokeWidth={1.5} />,
        run: () => onSetTheme('oled'),
      },
      {
        id: 'act-backup',
        label: 'Export Encrypted Vault Backup',
        group: 'Security',
        icon: <Download className="h-[15px] w-[15px]" strokeWidth={1.5} />,
        run: onExportBackup,
      },
      {
        id: 'act-restore',
        label: 'Restore Local Encrypted Backup (.json)',
        group: 'Security',
        icon: <Upload className="h-[15px] w-[15px]" strokeWidth={1.5} />,
        run: onImportBackup,
      },
      {
        id: 'act-help',
        label: 'Open Help & Quick Start',
        group: 'Help',
        icon: <HelpCircle className="h-[15px] w-[15px]" strokeWidth={1.5} />,
        run: onOpenHelp,
      },
    ];

    if (hasVault) {
      items.push({
        id: 'act-lock',
        label: 'Lock Vault Across All Tabs',
        group: 'Security',
        icon: <Lock className="h-[15px] w-[15px]" strokeWidth={1.5} />,
        run: onLockVault,
      });
    }

    return items;
  }, [
    hasVault,
    density,
    theme,
    onNavigate,
    onNewDoc,
    onNewFolder,
    onComposeMessage,
    onImportBackup,
    onToggleFocus,
    onToggleDensity,
    onSetTheme,
    onExportBackup,
    onLockVault,
    onOpenHelp,
  ]);

  const recentActions = useMemo<PaletteAction[]>(() => {
    return recents.map((item) => {
      const icon =
        item.kind === 'doc' ? (
          <FileText className="h-[15px] w-[15px]" strokeWidth={1.5} />
        ) : item.kind === 'drive' ? (
          <HardDrive className="h-[15px] w-[15px]" strokeWidth={1.5} />
        ) : item.kind === 'contact' ? (
          <Users className="h-[15px] w-[15px]" strokeWidth={1.5} />
        ) : (
          <Clock className="h-[15px] w-[15px]" strokeWidth={1.5} />
        );
      return {
        id: `recent-${item.kind}-${item.id}`,
        label: item.label,
        subtitle: item.subtitle,
        group: 'Recent',
        icon,
        run: () => {
          if (item.kind === 'doc') onOpenDoc(item.id);
          else if (item.kind === 'contact') onOpenContact(item.id);
          else if (item.kind === 'thread') onOpenThread(item.id);
          else {
            const found = driveNodes.find((n) => n.id === item.id);
            onOpenDriveNode(item.id, found?.parentId ?? null);
          }
        },
      };
    });
  }, [recents, driveNodes, onOpenDoc, onOpenContact, onOpenThread, onOpenDriveNode]);

  const filtered = useMemo<PaletteAction[]>(() => {
    const q = query.trim().toLowerCase();
    if (!q) {
      return [...recentActions.slice(0, 5), ...baseActions];
    }

    const matchedDocs: PaletteAction[] = docs
      .filter(
        (d) =>
          (d.title || '').toLowerCase().includes(q) ||
          (d.previewText || '').toLowerCase().includes(q)
      )
      .slice(0, 5)
      .map((d) => ({
        id: `doc-${d.id}`,
        label: d.title || 'Untitled Document',
        subtitle: d.pinned ? 'Pinned doc' : 'Doc',
        group: 'Docs',
        icon: d.pinned ? (
          <Pin className="h-[15px] w-[15px]" strokeWidth={1.5} />
        ) : (
          <FileText className="h-[15px] w-[15px]" strokeWidth={1.5} />
        ),
        run: () => onOpenDoc(d.id),
      }));

    const matchedContacts: PaletteAction[] = contacts
      .filter(
        (c) =>
          c.handle.toLowerCase().includes(q) ||
          (c.displayName || '').toLowerCase().includes(q) ||
          (c.tags || []).some((t) => t.toLowerCase().includes(q))
      )
      .slice(0, 5)
      .map((c) => ({
        id: `cnt-${c.id}`,
        label: c.displayName || c.handle,
        subtitle: c.handle,
        group: 'Contacts',
        icon: <Users className="h-[15px] w-[15px]" strokeWidth={1.5} />,
        run: () => onOpenContact(c.id),
      }));

    const matchedDrive: PaletteAction[] = driveNodes
      .filter((n) => n.name.toLowerCase().includes(q))
      .slice(0, 5)
      .map((n) => ({
        id: `drv-${n.id}`,
        label: n.name,
        subtitle: n.type === 'folder' ? 'Folder' : 'Encrypted file',
        group: 'Drive',
        icon:
          n.type === 'folder' ? (
            <Folder className="h-[15px] w-[15px]" strokeWidth={1.5} />
          ) : (
            <File className="h-[15px] w-[15px]" strokeWidth={1.5} />
          ),
        run: () => onOpenDriveNode(n.id, n.parentId),
      }));

    const matchedThreads: PaletteAction[] = threads
      .filter(
        (t) =>
          t.peerHandle.toLowerCase().includes(q) ||
          (t.subject || '').toLowerCase().includes(q) ||
          t.body.toLowerCase().includes(q)
      )
      .slice(0, 4)
      .map((t) => ({
        id: `thr-${t.peerHandle}`,
        label: t.peerHandle,
        subtitle: t.subject || t.body.slice(0, 48),
        group: 'Inbox',
        icon: <Inbox className="h-[15px] w-[15px]" strokeWidth={1.5} />,
        run: () => onOpenThread(t.peerHandle),
      }));

    const matchedCommands = baseActions.filter(
      (a) => a.label.toLowerCase().includes(q) || a.group.toLowerCase().includes(q)
    );

    return [
      ...matchedDocs,
      ...matchedContacts,
      ...matchedDrive,
      ...matchedThreads,
      ...matchedCommands,
    ];
  }, [
    query,
    recentActions,
    baseActions,
    docs,
    contacts,
    driveNodes,
    threads,
    onOpenDoc,
    onOpenContact,
    onOpenDriveNode,
    onOpenThread,
  ]);

  // Live theme preview when hovering / arrowing over theme commands
  useEffect(() => {
    if (!open) return;
    const item = filtered[selectedIndex];
    const targetTheme = item?.previewTheme ?? initialThemeRef.current;
    document.documentElement.setAttribute('data-theme', targetTheme);
    document.documentElement.classList.toggle(
      'dark',
      targetTheme === 'dark' || targetTheme === 'oled'
    );
  }, [open, selectedIndex, filtered]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  const execute = (action?: PaletteAction) => {
    if (!action) return;
    committedRef.current = true;
    onClose();
    action.run();
  };

  return (
    <ModalFrame
      open={open}
      onClose={handleDismiss}
      ariaLabel="Command palette"
      maxWidthClass="max-w-[560px]"
      alignTop
    >
      <div
        className="flex items-center gap-3 border-b px-4 py-3"
        style={{ borderColor: 'var(--border-hairline)' }}
      >
        <Search className="h-4 w-4 shrink-0" strokeWidth={1.5} style={{ color: 'var(--text-faint)' }} />
        <input
          ref={inputRef}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              setSelectedIndex((i) => Math.min(i + 1, Math.max(0, filtered.length - 1)));
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              setSelectedIndex((i) => Math.max(i - 1, 0));
            } else if (e.key === 'Enter') {
              e.preventDefault();
              execute(filtered[selectedIndex]);
            }
          }}
          placeholder="Search docs, files, contacts, messages, or run a command…"
          className="w-full bg-transparent text-[13.5px] outline-none placeholder:text-[var(--text-faint)]"
          style={{ color: 'var(--text-primary)' }}
        />
        <Keycap>Esc</Keycap>
      </div>

      <div className="max-h-[380px] overflow-y-auto p-1.5">
        {filtered.length === 0 ? (
          <p className="px-4 py-10 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
            No matching records or commands found.
          </p>
        ) : (
          filtered.map((item, idx) => {
            const active = idx === selectedIndex;
            const prevGroup = idx > 0 ? filtered[idx - 1].group : null;
            const showGroup = item.group !== prevGroup;
            return (
              <React.Fragment key={item.id}>
                {showGroup && (
                  <p
                    className="px-2.5 pb-1 pt-2.5 text-[11px] font-medium"
                    style={{ color: 'var(--text-faint)' }}
                  >
                    {item.group}
                  </p>
                )}
                <button
                  type="button"
                  onMouseEnter={() => setSelectedIndex(idx)}
                  onClick={() => execute(item)}
                  className="flex h-[36px] w-full items-center justify-between gap-2 rounded-[6px] px-2.5 text-left text-[12.5px] transition-colors"
                  style={{
                    backgroundColor: active ? 'var(--bg-active)' : 'transparent',
                    color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                    boxShadow: active ? 'inset 0 1px 0 var(--sheen-top)' : 'none',
                  }}
                >
                  <span className="flex min-w-0 items-center gap-2.5">
                    <span
                      style={{ color: active ? 'var(--accent)' : 'var(--text-muted)' }}
                      className="shrink-0"
                    >
                      {item.icon}
                    </span>
                    <span className="truncate font-medium">{item.label}</span>
                    {item.subtitle && (
                      <span
                        className="hidden truncate text-[11px] sm:inline"
                        style={{ color: 'var(--text-faint)' }}
                      >
                        {item.subtitle}
                      </span>
                    )}
                  </span>
                  <span className="ml-2 shrink-0">
                    {item.shortcutKeys ? (
                      <Shortcut keys={item.shortcutKeys} />
                    ) : active ? (
                      <CornerDownLeft
                        className="h-3.5 w-3.5"
                        strokeWidth={1.5}
                        style={{ color: 'var(--text-faint)' }}
                      />
                    ) : (
                      <span className="text-[11px]" style={{ color: 'var(--text-faint)' }}>
                        {item.group}
                      </span>
                    )}
                  </span>
                </button>
              </React.Fragment>
            );
          })
        )}
      </div>

      <div
        className="flex items-center justify-between border-t px-3.5 py-2 text-[11px]"
        style={{
          borderColor: 'var(--border-hairline)',
          backgroundColor: 'var(--bg-surface)',
          color: 'var(--text-faint)',
        }}
      >
        <div className="flex items-center gap-3">
          <span className="inline-flex items-center gap-1.5">
            <Shortcut keys={['↑', '↓']} />
            <span>Navigate</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <Keycap>↵</Keycap>
            <span>Open</span>
          </span>
          <span className="hidden items-center gap-1.5 sm:inline-flex">
            <Shortcut keys={['G', 'I']} />
            <span>Chord nav</span>
          </span>
        </div>
        <span className="font-mono-tabular">nWokspace</span>
      </div>
    </ModalFrame>
  );
};
