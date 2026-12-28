import React, { useMemo, useState } from 'react';
import { Copy, HelpCircle, Search, Sparkles, X } from 'lucide-react';
import { generateByoServerSpecMarkdown } from '../core/byoServer';
import { seedSampleWorkspace } from '../core/sampleWorkspace';
import type { WorkspaceModule } from '../core/types';
import { StatusMark } from './ui/marks';
import { Button, IconButton, Input, Shortcut } from './ui/primitives';

interface HelpDrawerProps {
  open: boolean;
  onClose: () => void;
  checklist: {
    hasVault: boolean;
    hasContacts: boolean;
    hasDocs: boolean;
    hasByoServer: boolean;
  };
  onNavigate: (mod: WorkspaceModule) => void;
  onStartClaimVault: () => void;
  onOpenVisualizer?: () => void;
  onWorkspaceSeeded?: () => void;
  onNotify: (msg: string, tone?: 'neutral' | 'ok' | 'warn' | 'err') => void;
}

interface HelpGuide {
  id: string;
  category: string;
  title: string;
  body: string;
  actionLabel?: string;
  actionModule?: WorkspaceModule;
}

const HELP_GUIDES: HelpGuide[] = [
  {
    id: 'getting-started',
    category: 'Basics',
    title: 'How Afno works without a server',
    body: 'Everything—your identity keys, messages, Calendar, collaborative Docs, encrypted files, optional plugins like Harness, and 30-day Trash—lives directly in your browser using IndexedDB and OPFS. Public Nostr or MQTT relays only exchange WebRTC handshakes; your content flows peer-to-peer and stays end-to-end encrypted.',
    actionLabel: 'Open Identity Vault',
    actionModule: 'vault',
  },
  {
    id: 'p2p-offline',
    category: 'Sync & Messaging',
    title: 'Offline messages & live peer sync',
    body: 'Because there is no central database, live messaging and document co-editing require both devices to be online at the same time. When a peer is offline, Inbox queues Sealed-Sender v3 envelopes locally. You can export the JSON envelope manually, or connect an optional BYO Server blind dropbox.',
    actionLabel: 'Open Inbox',
    actionModule: 'inbox',
  },
  {
    id: 'safety-numbers',
    category: 'Security',
    title: 'Safety numbers & key-change alerts',
    body: 'Every contact card pins a signing key fingerprint. If an incoming message or card arrives with a different key for the same handle, Afno Workspace shows an alert comparing the Old and New safety numbers. Verify out-of-band before choosing Trust New Key.',
    actionLabel: 'Open Contacts',
    actionModule: 'contacts',
  },
  {
    id: 'trash-recovery',
    category: 'Data Safety',
    title: '30-day Trash & automatic cleanup',
    body: 'Deleting a Doc, Drive file/folder, Mail message, or Contact moves it to Trash for 30 days. Encrypted blobs and edit histories stay intact so Restore brings everything back completely. Expired items purge automatically when Afno Workspace opens.',
    actionLabel: 'Open Trash',
    actionModule: 'trash',
  },
  {
    id: 'byo-server',
    category: 'Self-Hosting',
    title: 'Connecting your own server API (BYO)',
    body: 'Self-host the supported Express + SQLite backend in self-host/ and connect it in Settings. It exposes the versioned v3.1 API (/v1/health, /v1/capabilities, /v1/tokens, /v1/devices, /v1/dropbox, /v1/backups, /v1/blobs, /v1/sync, /v1/shares, /v1/bridge/probe, /v1/mcp/proxy, and WS /v1/ws). Production fails closed without authentication.',
    actionLabel: 'Configure in Settings',
    actionModule: 'settings',
  },
  {
    id: 'github-pages',
    category: 'Hosting',
    title: 'Running on GitHub Pages',
    body: 'Afno Workspace builds as a static HTTPS web app and works on GitHub Pages with zero backend. Enable Pages (GitHub Actions source) in your repository settings—the included deploy workflow sets the correct subpath automatically so icons and offline caching work cleanly.',
  },
  {
    id: 'backups',
    category: 'Data Safety',
    title: 'Protecting against cleared browser data',
    body: 'Clearing browser site data deletes local IndexedDB/OPFS storage. Request persistent storage in Identity Vault and regularly export passphrase-encrypted backups (v3 JSON snapshots or per-document .nwdoc.json files).',
    actionLabel: 'Export Backup',
    actionModule: 'vault',
  },
];

const SHORTCUTS: { keys: string[]; label: string }[] = [
  { keys: ['⌘', 'K'], label: 'Open Command Palette' },
  { keys: ['⌘', '⇧', 'N'], label: 'Quick Capture scratchpad' },
  { keys: ['Ctrl', '\\'], label: 'Toggle Focus Mode' },
  { keys: ['G', 'H / M'], label: 'Go to Home or Capture' },
  { keys: ['G', 'I / D / F'], label: 'Go to Inbox, Docs, or Drive' },
  { keys: ['G', 'L'], label: 'Go to Calendar (or G+A if Harness enabled)' },
  { keys: ['G', 'C / V / S'], label: 'Go to Contacts, Vault, or Settings' },
  { keys: ['J / K'], label: 'Move down / up in lists' },
  { keys: ['/'], label: 'Insert block in Docs editor' },
  { keys: ['⌘', '↵'], label: 'Send encrypted Inbox message' },
  { keys: ['Esc'], label: 'Close palette, modal, or drawer' },
];

export const HelpDrawer: React.FC<HelpDrawerProps> = ({
  open,
  onClose,
  checklist,
  onNavigate,
  onStartClaimVault,
  onOpenVisualizer,
  onWorkspaceSeeded,
  onNotify,
}) => {
  const [query, setQuery] = useState('');
  const [seeding, setSeeding] = useState(false);

  const filteredGuides = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return HELP_GUIDES;
    return HELP_GUIDES.filter(
      (g) =>
        g.title.toLowerCase().includes(q) ||
        g.category.toLowerCase().includes(q) ||
        g.body.toLowerCase().includes(q)
    );
  }, [query]);

  if (!open) return null;

  const steps = [
    {
      done: checklist.hasVault,
      label: 'Create your @username@domain vault',
      action: onStartClaimVault,
    },
    {
      done: checklist.hasContacts,
      label: 'Save your first verified contact',
      action: () => {
        onNavigate('contacts');
        onClose();
      },
    },
    {
      done: checklist.hasDocs,
      label: 'Create or edit a collaborative Doc',
      action: () => {
        onNavigate('docs');
        onClose();
      },
    },
    {
      done: checklist.hasByoServer,
      label: 'Optional: connect your own zero-knowledge server API',
      action: () => {
        onNavigate('settings');
        onClose();
      },
    },
  ];
  const doneCount = steps.filter((s) => s.done).length;

  return (
    <div
      className="nw-backdrop fixed inset-0 z-50 flex justify-end"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside
        role="dialog"
        aria-modal="true"
        aria-label="Help and quick-start guides"
        className="flex h-full w-full max-w-[430px] flex-col border-l nw-animate-in"
        style={{
          backgroundColor: 'var(--bg-elevated)',
          borderColor: 'var(--border-strong)',
          color: 'var(--text-primary)',
          boxShadow: '-16px 0 40px -12px rgba(0,0,0,0.4)',
        }}
      >
        <div
          className="flex h-[44px] shrink-0 items-center justify-between border-b px-4"
          style={{ borderColor: 'var(--border-hairline)' }}
        >
          <span className="inline-flex items-center gap-2 text-[12.5px] font-medium">
            <HelpCircle className="h-3.5 w-3.5" strokeWidth={1.5} style={{ color: 'var(--accent)' }} />
            Help & Quick Start
          </span>
          <IconButton size="xs" onClick={onClose} aria-label="Close help drawer">
            <X className="h-4 w-4" strokeWidth={1.5} />
          </IconButton>
        </div>

        <div
          className="border-b px-4 py-3"
          style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-surface)' }}
        >
          <div className="relative">
            <Search
              className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2"
              strokeWidth={1.5}
              style={{ color: 'var(--text-faint)' }}
            />
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search guides, API, Trash…"
              className="h-[32px] pl-8"
            />
          </div>
        </div>

        <div className="flex-1 space-y-6 overflow-y-auto p-5">
          {!query.trim() && (
            <section>
              <div className="flex items-center justify-between pb-2.5">
                <p className="text-[12px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                  Quick-start checklist
                </p>
                <span className="font-mono-tabular text-[11px]" style={{ color: 'var(--text-faint)' }}>
                  {doneCount}/{steps.length}
                </span>
              </div>
              <div
                className="divide-y border-y"
                style={{ borderColor: 'var(--border-hairline)' }}
              >
                {steps.map((step) => (
                  <button
                    key={step.label}
                    type="button"
                    onClick={step.action}
                    className="flex w-full items-center gap-2.5 py-2.5 text-left text-[12.5px] transition-colors hover:opacity-85"
                    style={{ borderColor: 'var(--border-hairline)' }}
                  >
                    <StatusMark
                      variant={step.done ? 'verified' : 'unverified'}
                      size={14}
                    />
                    <span
                      style={{
                        color: step.done ? 'var(--text-muted)' : 'var(--text-primary)',
                        textDecoration: step.done ? 'line-through' : 'none',
                      }}
                    >
                      {step.label}
                    </span>
                  </button>
                ))}
              </div>
              <div className="mt-3 flex flex-col gap-2">
                {onOpenVisualizer && (
                  <Button
                    variant="primary"
                    size="sm"
                    fullWidth
                    onClick={onOpenVisualizer}
                  >
                    Interactive Flow: How Afno Works
                  </Button>
                )}
                <Button
                  variant="secondary"
                  size="sm"
                  fullWidth
                  disabled={seeding}
                  onClick={() => {
                    setSeeding(true);
                    void seedSampleWorkspace()
                      .then((res) => {
                        onWorkspaceSeeded?.();
                        const total = res.docsAdded + res.foldersAdded + res.contactsAdded;
                        onNotify(
                          total > 0
                            ? `Loaded ${res.docsAdded} docs, ${res.foldersAdded} folders, and ${res.contactsAdded} sample contacts.`
                            : 'Sample workspace items are already loaded.',
                          'ok'
                        );
                      })
                      .finally(() => setSeeding(false));
                  }}
                >
                  <Sparkles className="h-3.5 w-3.5" strokeWidth={1.5} />
                  {seeding ? 'Loading samples…' : 'Load Sample Starter Workspace'}
                </Button>
              </div>
            </section>
          )}

          <section className="divide-y" style={{ borderColor: 'var(--border-hairline)' }}>
            {filteredGuides.length === 0 ? (
              <p className="py-8 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
                No guides match &ldquo;{query}&rdquo;.
              </p>
            ) : (
              filteredGuides.map((g) => (
                <article
                  key={g.id}
                  className="py-4 first:pt-0"
                  style={{ borderColor: 'var(--border-hairline)' }}
                >
                  <p className="text-[11px] font-medium" style={{ color: 'var(--text-faint)' }}>
                    {g.category}
                  </p>
                  <h3 className="mt-0.5 text-[13px] font-medium tracking-[-0.01em]">
                    {g.title}
                  </h3>
                  <p className="mt-1.5 text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                    {g.body}
                  </p>
                  <div className="mt-2.5 flex flex-wrap items-center gap-2.5">
                    {g.actionLabel && g.actionModule && (
                      <button
                        type="button"
                        onClick={() => {
                          onNavigate(g.actionModule!);
                          onClose();
                        }}
                        className="text-[11.5px] font-medium underline-offset-2 hover:underline"
                        style={{ color: 'var(--accent)' }}
                      >
                        {g.actionLabel}
                      </button>
                    )}
                    {g.id === 'byo-server' && (
                      <Button
                        variant="ghost"
                        size="xs"
                        onClick={() => {
                          void navigator.clipboard.writeText(generateByoServerSpecMarkdown());
                          onNotify('Copied BYO Server API v1 spec to clipboard.', 'ok');
                        }}
                      >
                        <Copy className="h-3 w-3" strokeWidth={1.5} />
                        Copy API spec
                      </Button>
                    )}
                  </div>
                </article>
              ))
            )}
          </section>

          {!query.trim() && (
            <section className="border-t pt-4" style={{ borderColor: 'var(--border-hairline)' }}>
              <p className="text-[12px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                Keyboard shortcuts
              </p>
              <dl className="mt-3 space-y-2.5 text-xs">
                {SHORTCUTS.map((sc) => (
                  <div key={sc.label} className="flex items-center justify-between gap-2">
                    <dt style={{ color: 'var(--text-muted)' }}>{sc.label}</dt>
                    <dd>
                      <Shortcut keys={sc.keys} />
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
          )}
        </div>
      </aside>
    </div>
  );
};
