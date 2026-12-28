import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import QRCode from 'qrcode';
import {
  ArrowLeft,
  Check,
  Copy,
  Download,
  FileText,
  HardDrive,
  Link2,
  MessageSquare,
  Pin,
  Plus,
  Search,
  Share2,
  Trash2,
  Upload,
  UserPlus,
  X,
} from 'lucide-react';
import { ShareMyCardModal } from '../../components/ShareMyCardModal';
import { StatusMark, type StatusMarkVariant } from '../../components/ui/marks';
import {
  AdaptiveInspector,
  Button,
  EmptyState,
  FieldLabel,
  IconButton,
  Input,
  MetaLine,
  ModalFrame,
  SegmentedControl,
  SurfaceCard,
  Textarea,
} from '../../components/ui/primitives';
import { lookupPersonByUsername, type ResolvedDirectoryPerson } from '../../core/directoryLookup';
import { copySensitiveText } from '../../core/clipboard';
import { buildContactInviteUrl, parseContactShareInput } from '../../core/contactShare';
import { randomId } from '../../core/crypto';
import { db, formatRelativeTime } from '../../core/db';
import { filterByVault, getActiveVaultId } from '../../core/vaultScope';
import { safeDbQuery, useMountedRef } from '../../core/safeAsync';
import { recordRecentItem } from '../../core/recentItems';
import { downloadTextFile } from '../../core/selfHost';
import { moveContactToTrash, restoreTrashItem } from '../../core/trash';
import type {
  ContactRecord,
  DocRecord,
  HarnessPrefs,
  VaultPublicCard,
  VaultRecord,
} from '../../core/types';

interface ContactsModuleProps {
  vault: VaultRecord | null;
  prefs: HarnessPrefs;
  initialContactId?: string | null;
  onConsumeInitialContact?: () => void;
  onUpdatePrefs?: (patch: Partial<HarnessPrefs>) => void;
  onOpenDocById?: (docId: string) => void;
  onMessagePeer: (peerHandle: string) => void;
  onOpenDocs: () => void;
  onOpenDrive: () => void;
  onStartClaimVault: () => void;
  onTrashChanged: () => void;
  onBreadcrumbChange: (label: string) => void;
  onNotify: (
    msg: string,
    tone?: 'neutral' | 'ok' | 'warn' | 'err',
    action?: { label: string; onAction: () => void }
  ) => void;
}

type ContactFilter = 'all' | 'pinned' | 'verified' | 'alerts';

export const ContactsModule: React.FC<ContactsModuleProps> = ({
  vault,
  prefs,
  initialContactId,
  onConsumeInitialContact,
  onUpdatePrefs,
  onOpenDocById,
  onMessagePeer,
  onOpenDocs,
  onOpenDrive,
  onStartClaimVault,
  onTrashChanged,
  onBreadcrumbChange,
  onNotify,
}) => {
  const [contacts, setContacts] = useState<ContactRecord[]>([]);
  const [allDocs, setAllDocs] = useState<DocRecord[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<ContactFilter>('all');
  const [activeTag, setActiveTag] = useState<string | null>(null);
  const [listWidth, setListWidth] = useState(prefs.listPaneWidth || 296);
  const [mobileShowList, setMobileShowList] = useState(true);

  // Editable detail fields
  const [editDisplayName, setEditDisplayName] = useState('');
  const [editTags, setEditTags] = useState('');
  const [editNotes, setEditNotes] = useState('');
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [copiedCard, setCopiedCard] = useState(false);

  // Add Contact & Share modals
  const [showAddModal, setShowAddModal] = useState(false);
  const [showShareModal, setShowShareModal] = useState(false);
  const [addMode, setAddMode] = useState<'lookup' | 'card' | 'manual'>('lookup');
  const [lookupInput, setLookupInput] = useState('');
  const [lookupBusy, setLookupBusy] = useState(false);
  const [lookupResult, setLookupResult] = useState<ResolvedDirectoryPerson | null>(null);
  const [lookupMsg, setLookupMsg] = useState('');
  const [cardInput, setCardInput] = useState('');
  const [cardDragOver, setCardDragOver] = useState(false);
  const cardFileInputRef = useRef<HTMLInputElement | null>(null);
  const [manualHandle, setManualHandle] = useState('');
  const [manualName, setManualName] = useState('');
  const [manualTags, setManualTags] = useState('');
  const [manualNotes, setManualNotes] = useState('');

  const parsedCardPreview = useMemo(() => parseContactShareInput(cardInput), [cardInput]);

  const mountedRef = useMountedRef();
  const loadContacts = useCallback(async () => {
    const [rawAll, rawDocs] = await Promise.all([
      safeDbQuery(() => db.contacts.toArray(), [], 'contacts.load'),
      safeDbQuery(() => db.docs.orderBy('updatedAt').reverse().toArray(), [], 'contacts.docs'),
    ]);
    const all = filterByVault(rawAll);
    const docsList = filterByVault(rawDocs);
    if (!mountedRef.current) return;
    // Sort pinned first, then alphabetical by display name / handle
    all.sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return (a.displayName || a.handle).localeCompare(b.displayName || b.handle);
    });
    setContacts(all);
    setAllDocs(docsList);
    setSelectedId((cur) => {
      if (cur && all.some((c) => c.id === cur)) return cur;
      return all[0]?.id ?? null;
    });
  }, [mountedRef]);

  useEffect(() => {
    void loadContacts();
  }, [loadContacts]);

  // Honor cross-module handoff (e.g., Command Palette -> Contact)
  useEffect(() => {
    if (initialContactId) {
      setSelectedId(initialContactId);
      setMobileShowList(false);
      onConsumeInitialContact?.();
    }
  }, [initialContactId, onConsumeInitialContact]);

  const activeContact = useMemo(
    () => contacts.find((c) => c.id === selectedId) ?? null,
    [contacts, selectedId]
  );

  useEffect(() => {
    onBreadcrumbChange(activeContact?.displayName || activeContact?.handle || 'Directory');
    if (activeContact) {
      recordRecentItem({
        id: activeContact.id,
        kind: 'contact',
        module: 'contacts',
        label: activeContact.displayName || activeContact.handle,
        subtitle: activeContact.handle,
      });
    }
  }, [activeContact?.id, activeContact?.displayName, activeContact?.handle, onBreadcrumbChange]);

  // Sync editor fields & QR code when active contact changes
  useEffect(() => {
    if (!activeContact) {
      setEditDisplayName('');
      setEditTags('');
      setEditNotes('');
      setQrDataUrl('');
      return;
    }
    setEditDisplayName(activeContact.displayName || '');
    setEditTags((activeContact.tags ?? []).join(', '));
    setEditNotes(activeContact.notes ?? '');

    if (activeContact.signingPublicJwk?.x && activeContact.exchangePublicJwk?.x) {
      const card: VaultPublicCard = {
        app: 'nWokspace-card',
        version: 2,
        handle: activeContact.handle,
        keySuite: activeContact.keySuite,
        signingPublicJwk: activeContact.signingPublicJwk,
        exchangePublicJwk: activeContact.exchangePublicJwk,
        fingerprint: activeContact.fingerprint,
        createdAt: activeContact.addedAt,
      };
      void QRCode.toDataURL(JSON.stringify(card), {
        margin: 1,
        width: 180,
        color: { dark: '#111318', light: '#FFFFFF' },
      })
        .then(setQrDataUrl)
        .catch(() => setQrDataUrl(''));
    } else {
      setQrDataUrl('');
    }
  }, [activeContact]);

  const uniqueTags = useMemo(() => {
    const set = new Set<string>();
    for (const c of contacts) {
      for (const t of c.tags ?? []) {
        const clean = t.trim().toLowerCase();
        if (clean) set.add(clean);
      }
    }
    return Array.from(set).sort().slice(0, 12);
  }, [contacts]);

  const sharedDocs = useMemo(() => {
    if (!activeContact) return [];
    const target = activeContact.handle.toLowerCase();
    return allDocs.filter((d) =>
      d.collaborators.some((col) => col.handle.toLowerCase() === target)
    );
  }, [allDocs, activeContact]);

  const filteredContacts = useMemo(() => {
    const q = search.trim().toLowerCase();
    return contacts.filter((c) => {
      if (filter === 'pinned' && !c.pinned) return false;
      if (filter === 'verified' && !(c.trustLevel === 'verified' || (c.verified && !c.pendingKeyChange))) {
        return false;
      }
      if (filter === 'alerts' && !c.pendingKeyChange && c.trustLevel !== 'changed') return false;
      if (activeTag && !(c.tags ?? []).some((t) => t.trim().toLowerCase() === activeTag)) {
        return false;
      }
      if (!q) return true;
      return (
        c.handle.toLowerCase().includes(q) ||
        (c.displayName ?? '').toLowerCase().includes(q) ||
        (c.notes ?? '').toLowerCase().includes(q) ||
        (c.tags ?? []).some((t) => t.toLowerCase().includes(q)) ||
        c.fingerprint.toLowerCase().includes(q)
      );
    });
  }, [contacts, filter, activeTag, search]);

  // Keyboard J/K navigation across contacts
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target;
      if (
        t instanceof HTMLElement &&
        (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)
      ) {
        return;
      }
      if (filteredContacts.length === 0) return;
      const k = e.key.toLowerCase();
      if (k !== 'j' && k !== 'k') return;
      e.preventDefault();
      const idx = filteredContacts.findIndex((c) => c.id === selectedId);
      const nextIdx =
        k === 'j'
          ? Math.min(idx < 0 ? 0 : idx + 1, filteredContacts.length - 1)
          : Math.max(idx <= 0 ? 0 : idx - 1, 0);
      setSelectedId(filteredContacts[nextIdx].id);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [filteredContacts, selectedId]);

  const alertCount = useMemo(
    () => contacts.filter((c) => Boolean(c.pendingKeyChange) || c.trustLevel === 'changed').length,
    [contacts]
  );

  const handleSaveDetails = async () => {
    if (!activeContact) return;
    const tags = editTags
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    await db.contacts.update(activeContact.id, {
      displayName: editDisplayName.trim() || activeContact.handle,
      tags,
      notes: editNotes.trim(),
    });
    await loadContacts();
    onNotify(`Saved contact details for ${activeContact.handle}.`, 'ok');
  };

  const handleTogglePin = async (contact: ContactRecord) => {
    await db.contacts.update(contact.id, { pinned: !contact.pinned });
    await loadContacts();
  };

  const handleTrustNewKey = async (contact: ContactRecord) => {
    if (!contact.pendingKeyChange) return;
    const prevList = Array.from(
      new Set([...(contact.previousFingerprints ?? []), contact.fingerprint])
    );
    await db.contacts.update(contact.id, {
      signingPublicJwk: contact.pendingKeyChange.newSigningPublicJwk,
      exchangePublicJwk:
        contact.pendingKeyChange.newExchangePublicJwk ?? contact.exchangePublicJwk,
      fingerprint: contact.pendingKeyChange.newFingerprint,
      previousFingerprints: prevList,
      pendingKeyChange: undefined,
      verified: true,
      trustLevel: 'verified',
    });
    await loadContacts();
    onNotify(`Trusted updated signing key for ${contact.handle}.`, 'ok');
  };

  const handleKeepKeyBlocked = async (contact: ContactRecord) => {
    await db.contacts.update(contact.id, {
      trustLevel: 'changed',
      verified: false,
    });
    await loadContacts();
    onNotify(`Kept previous key pinned for ${contact.handle}.`, 'warn');
  };

  const handleDeleteContact = async (contact: ContactRecord) => {
    const entry = await moveContactToTrash(contact);
    await loadContacts();
    onTrashChanged();
    onNotify(`Moved ${contact.handle} to Trash (30 days).`, 'neutral', {
      label: 'Undo',
      onAction: () => {
        void restoreTrashItem(entry).then(async () => {
          await loadContacts();
          onTrashChanged();
        });
      },
    });
  };

  const handleCardFile = async (file: File | null | undefined) => {
    if (!file) return;
    try {
      const text = await file.text();
      setCardInput(text);
      const parsed = parseContactShareInput(text);
      if (parsed) {
        onNotify(`Loaded contact card for ${parsed.handle}. Review and save.`, 'ok');
      } else {
        onNotify('File does not contain a valid Afno contact card.', 'warn');
      }
    } catch {
      onNotify('Could not read the selected contact file.', 'err');
    }
  };

  const handleAddFromCard = async () => {
    const parsed = parseContactShareInput(cardInput);
    if (!parsed) {
      onNotify('Paste a valid #connect= invite link, contact card JSON, or drop a .nwcard.json file.', 'err');
      return;
    }
    const existing = contacts.find((c) => c.handle === parsed.handle);
    if (existing) {
      if (existing.fingerprint !== parsed.fingerprint) {
        await db.contacts.update(existing.id, {
          pendingKeyChange: {
            newSigningPublicJwk: parsed.signingPublicJwk,
            newExchangePublicJwk: parsed.exchangePublicJwk,
            newFingerprint: parsed.fingerprint,
            detectedAt: Date.now(),
            messagePreview: 'Imported updated contact card with mismatched safety number.',
          },
          trustLevel: 'changed',
          verified: false,
        });
        setSelectedId(existing.id);
        setShowAddModal(false);
        setCardInput('');
        await loadContacts();
        onNotify(`Key change detected for ${existing.handle}! Review safety number.`, 'warn');
        return;
      }
      setSelectedId(existing.id);
      setShowAddModal(false);
      setCardInput('');
      onNotify(`${existing.handle} is already saved with a matching key.`, 'neutral');
      return;
    }

    const record: ContactRecord = {
      id: `cnt_${randomId(6)}`,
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
      vaultId: getActiveVaultId(),
    };
    await db.contacts.put(record);
    setCardInput('');
    setShowAddModal(false);
    setSelectedId(record.id);
    await loadContacts();
    onNotify(`Saved verified contact ${record.handle}.`, 'ok');
  };

  const handleAddManual = async () => {
    const raw = manualHandle.trim().toLowerCase();
    if (!raw) {
      onNotify('Enter a handle (e.g. jordan@afno.me).', 'warn');
      return;
    }
    const normalized = raw.startsWith('@') ? raw : `@${raw}`;
    if (contacts.some((c) => c.handle === normalized)) {
      onNotify('A contact with this handle already exists.', 'warn');
      return;
    }
    const tags = manualTags
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    const record: ContactRecord = {
      id: `cnt_${randomId(6)}`,
      handle: normalized,
      displayName: manualName.trim() || normalized.split('@')[1] || normalized,
      signingPublicJwk: {},
      exchangePublicJwk: {},
      keySuite: 'ed25519-x25519',
      fingerprint: 'PENDING CARD',
      verified: false,
      trustLevel: 'unverified',
      notes: manualNotes.trim(),
      tags,
      pinned: false,
      previousFingerprints: [],
      addedAt: Date.now(),
      vaultId: getActiveVaultId(),
    };
    await db.contacts.put(record);
    setManualHandle('');
    setManualName('');
    setManualTags('');
    setManualNotes('');
    setShowAddModal(false);
    setSelectedId(record.id);
    await loadContacts();
    onNotify(`Saved contact draft ${record.handle}. Add their public card to enable E2EE.`, 'ok');
  };

  const handleDirectoryLookup = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!lookupInput.trim() || lookupBusy) return;
    setLookupBusy(true);
    setLookupResult(null);
    setLookupMsg('');
    try {
      const res = await lookupPersonByUsername(lookupInput, prefs.byoServer, prefs.defaultDomain);
      if (res.found && res.person) {
        setLookupResult(res.person);
      } else {
        setLookupMsg(res.message || 'No discoverable identity found for that exact username.');
      }
    } finally {
      setLookupBusy(false);
    }
  };

  const handleAddFromDirectory = async () => {
    if (!lookupResult) return;
    const normalizedHandle = lookupResult.handle.startsWith('@')
      ? lookupResult.handle
      : `@${lookupResult.handle}`;
    const existing = contacts.find((c) => c.handle.toLowerCase() === normalizedHandle.toLowerCase());
    if (existing) {
      setSelectedId(existing.id);
      setShowAddModal(false);
      onNotify(`${existing.handle} is already in your contacts.`, 'neutral');
      return;
    }
    const record: ContactRecord = {
      id: `cnt_${randomId(6)}`,
      handle: normalizedHandle,
      displayName: lookupResult.displayName || lookupResult.handle.split('@')[0],
      signingPublicJwk: lookupResult.signingPublicJwk,
      exchangePublicJwk: lookupResult.exchangePublicJwk ?? {},
      keySuite: lookupResult.keySuite,
      fingerprint: lookupResult.fingerprint,
      verified: false,
      trustLevel: 'unverified',
      notes: `Added via ${lookupResult.source} exact-match lookup. Verify safety number out-of-band.`,
      tags: [lookupResult.source],
      pinned: false,
      previousFingerprints: [],
      addedAt: Date.now(),
      vaultId: getActiveVaultId(),
    };
    await db.contacts.put(record);
    setLookupInput('');
    setLookupResult(null);
    setLookupMsg('');
    setShowAddModal(false);
    setSelectedId(record.id);
    setMobileShowList(false);
    await loadContacts();
    onNotify(`Added ${record.handle}. Compare safety numbers out-of-band to verify.`, 'ok');
  };

  const handleCopyContactInviteLink = async (c: ContactRecord) => {
    if (!c.signingPublicJwk?.x || !c.exchangePublicJwk?.x) {
      onNotify('No public key card stored for this contact yet.', 'warn');
      return;
    }
    const card: VaultPublicCard = {
      app: 'nWokspace-card',
      version: 2,
      handle: c.handle,
      keySuite: c.keySuite,
      signingPublicJwk: c.signingPublicJwk,
      exchangePublicJwk: c.exchangePublicJwk,
      fingerprint: c.fingerprint,
      createdAt: c.addedAt,
    };
    const link = buildContactInviteUrl(card);
    await copySensitiveText(
      link,
      prefs.clipboardClearSeconds ?? 30,
      () => onNotify('Clipboard cleared automatically for security.', 'neutral')
    );
    onNotify(`Copied invite link for ${c.handle}.`, 'ok');
  };

  const handleCopyContactCard = async (c: ContactRecord) => {
    if (!c.signingPublicJwk?.x || !c.exchangePublicJwk?.x) {
      onNotify('No public key card stored for this contact yet.', 'warn');
      return;
    }
    const card: VaultPublicCard = {
      app: 'nWokspace-card',
      version: 2,
      handle: c.handle,
      keySuite: c.keySuite,
      signingPublicJwk: c.signingPublicJwk,
      exchangePublicJwk: c.exchangePublicJwk,
      fingerprint: c.fingerprint,
      createdAt: c.addedAt,
    };
    await copySensitiveText(
      JSON.stringify(card),
      prefs.clipboardClearSeconds ?? 30,
      () => onNotify('Clipboard cleared automatically for security.', 'neutral')
    );
    setCopiedCard(true);
    onNotify(`Copied contact card for ${c.handle}.`, 'ok');
    window.setTimeout(() => setCopiedCard(false), 2000);
  };

  const handleExportBook = () => {
    downloadTextFile(
      `afno-contacts-${new Date().toISOString().slice(0, 10)}.json`,
      JSON.stringify({ app: 'nWokspace-contacts', version: 2, exportedAt: Date.now(), contacts }, null, 2),
      'application/json'
    );
    onNotify(`Exported ${contacts.length} contact(s).`, 'ok');
  };

  const startResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const initial = listWidth;
    let latest = initial;
    const onMove = (ev: MouseEvent) => {
      latest = Math.max(240, Math.min(420, initial + ev.clientX - startX));
      setListWidth(latest);
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      onUpdatePrefs?.({ listPaneWidth: latest });
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const trustMeta = (c: ContactRecord): { text: string; color: string; variant: StatusMarkVariant } => {
    if (c.pendingKeyChange || c.trustLevel === 'changed') {
      return { text: 'Key changed', color: 'var(--semantic-warn)', variant: 'changed' };
    }
    if (c.trustLevel === 'verified' || c.verified) {
      return { text: 'Verified', color: 'var(--semantic-ok)', variant: 'verified' };
    }
    return { text: 'Unverified', color: 'var(--text-faint)', variant: 'unverified' };
  };

  const filterOptions: { value: ContactFilter; label: React.ReactNode }[] = [
    { value: 'all', label: 'All' },
    { value: 'pinned', label: 'Pinned' },
    { value: 'verified', label: 'Verified' },
    {
      value: 'alerts',
      label: alertCount > 0 ? `Alerts ${alertCount}` : 'Alerts',
    },
  ];

  return (
    <div className="flex h-full w-full overflow-hidden">
      {/* Resizable Directory List Pane */}
      <section
        className={`${
          mobileShowList ? 'nw-mobile-slide-back flex' : 'hidden'
        } md:flex h-full w-full md:w-[var(--list-w)] shrink-0 flex-col border-r`}
        style={{
          ['--list-w' as string]: `${listWidth}px`,
          borderColor: 'var(--border-hairline)',
          backgroundColor: 'var(--bg-rail)',
        }}
      >
        <div
          className="flex flex-col gap-2.5 border-b p-2.5"
          style={{ borderColor: 'var(--border-hairline)' }}
        >
          <div className="flex items-center gap-1.5">
            <div className="relative flex-1">
              <Search
                className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2"
                strokeWidth={1.5}
                style={{ color: 'var(--text-faint)' }}
              />
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search contacts or tags…"
                className="h-[30px] pl-8 text-xs"
              />
            </div>
            <IconButton
              variant="primary"
              size="sm"
              onClick={() => setShowAddModal(true)}
              title="Add contact"
              aria-label="Add contact"
            >
              <UserPlus className="h-3.5 w-3.5" strokeWidth={1.5} />
            </IconButton>
          </div>

          <SegmentedControl
            fullWidth
            ariaLabel="Filter contacts"
            value={filter}
            onChange={setFilter}
            options={filterOptions}
          />

          {uniqueTags.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {uniqueTags.map((tag) => {
                const active = activeTag === tag;
                return (
                  <button
                    key={tag}
                    type="button"
                    onClick={() => setActiveTag((cur) => (cur === tag ? null : tag))}
                    className="rounded-[4px] border px-1.5 py-0.5 text-[10.5px] transition-colors"
                    style={{
                      borderColor: active ? 'var(--accent)' : 'var(--border-hairline)',
                      backgroundColor: active ? 'var(--accent-subtle)' : 'transparent',
                      color: active ? 'var(--accent)' : 'var(--text-muted)',
                    }}
                  >
                    #{tag}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div className="flex-1 overflow-y-auto">
          {filteredContacts.length === 0 ? (
            <EmptyState
              icon={<UserPlus className="h-4 w-4" strokeWidth={1.5} />}
              title="No contacts found"
              description="Save peer contact cards or add handles manually with tags and private notes."
              className="py-12"
              action={
                <Button variant="primary" size="sm" onClick={() => setShowAddModal(true)}>
                  <Plus className="h-3.5 w-3.5" strokeWidth={1.5} />
                  Add Contact
                </Button>
              }
            />
          ) : (
            filteredContacts.map((c) => {
              const active = c.id === selectedId;
              const status = trustMeta(c);
              return (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => {
                    setSelectedId(c.id);
                    setMobileShowList(false);
                  }}
                  className="flex w-full flex-col justify-center border-b px-3 py-2 text-left transition-colors"
                  style={{
                    minHeight: 'var(--row-height)',
                    borderColor: 'var(--border-hairline)',
                    backgroundColor: active ? 'var(--bg-active)' : 'transparent',
                    boxShadow: active ? 'inset 0 1px 0 var(--sheen-top)' : undefined,
                  }}
                >
                  <div className="flex w-full items-center justify-between gap-2">
                    <span
                      className="flex min-w-0 items-center gap-1.5 text-[12.5px] font-medium"
                      style={{ color: 'var(--text-primary)' }}
                    >
                      {c.pinned && (
                        <Pin
                          className="h-3 w-3 shrink-0"
                          strokeWidth={1.5}
                          style={{ color: 'var(--accent)' }}
                        />
                      )}
                      <span className="truncate">{c.displayName || c.handle}</span>
                    </span>
                    <span
                      className="inline-flex shrink-0 items-center gap-1 text-[11px]"
                      style={{ color: status.color }}
                      title={status.text}
                    >
                      <StatusMark variant={status.variant} size={12} />
                    </span>
                  </div>
                  <div className="mt-0.5 flex w-full items-center justify-between gap-2">
                    <span
                      className="font-mono-tabular truncate text-[11px]"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      {c.handle}
                    </span>
                    {c.tags && c.tags.length > 0 && (
                      <span
                        className="truncate text-[11px]"
                        style={{ color: 'var(--text-faint)' }}
                      >
                        #{c.tags[0]}
                      </span>
                    )}
                  </div>
                </button>
              );
            })
          )}
        </div>

        <div
          className="flex items-center gap-1.5 border-t p-2"
          style={{ borderColor: 'var(--border-hairline)' }}
        >
          <Button
            variant="secondary"
            size="sm"
            fullWidth
            onClick={() => setShowShareModal(true)}
            className="flex-1"
          >
            <Share2 className="h-3 w-3" strokeWidth={1.5} />
            Share Card
          </Button>
          <Button
            variant="secondary"
            size="sm"
            fullWidth
            disabled={contacts.length === 0}
            onClick={handleExportBook}
            className="flex-1"
          >
            <Download className="h-3 w-3" strokeWidth={1.5} />
            Export
          </Button>
        </div>
      </section>

      <div
        onMouseDown={startResize}
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize contacts list"
        className="hidden md:block w-px shrink-0 cursor-col-resize transition-colors hover:w-[3px] hover:bg-[var(--border-strong)]"
      />

      {/* Main Contact Detail Workspace */}
      <section
        className={`${
          mobileShowList ? 'hidden' : 'nw-mobile-slide-in block'
        } md:block min-w-0 flex-1 overflow-y-auto p-4 sm:p-8`}
        style={{ backgroundColor: 'var(--bg-canvas)' }}
      >
        {!activeContact ? (
          <EmptyState
            icon={<UserPlus className="h-4 w-4" strokeWidth={1.5} />}
            title="Saved Contacts Directory"
            description="Store verified @username@domain peers locally, organize them with tags and notes, and get automatic safety-number alerts if a contact's signing key changes."
            className="h-full"
          />
        ) : (
          <div className="mx-auto max-w-2xl space-y-7 nw-animate-in">
            {/* Key-Change Security Banner */}
            {activeContact.pendingKeyChange && (
              <SurfaceCard
                padding="sm"
                style={{
                  borderColor: 'var(--semantic-warn)',
                  backgroundColor: 'var(--semantic-warn-subtle)',
                }}
              >
                <div className="flex items-start gap-2.5">
                  <StatusMark variant="changed" size={16} className="mt-0.5" />
                  <div className="min-w-0 flex-1">
                    <p className="text-[12.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                      Safety number changed
                    </p>
                    <p className="mt-1 text-xs leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                      A new signing key was detected for{' '}
                      <span className="font-mono-tabular">{activeContact.handle}</span>. Verify out-of-band before trusting.
                    </p>
                    <dl
                      className="mt-3 grid grid-cols-1 gap-3 border-t pt-3 text-[11.5px] sm:grid-cols-2"
                      style={{ borderColor: 'var(--border-hairline)' }}
                    >
                      <div>
                        <dt style={{ color: 'var(--text-muted)' }}>Pinned safety number</dt>
                        <dd className="font-mono-tabular mt-0.5 font-medium" style={{ color: 'var(--text-primary)' }}>
                          {activeContact.fingerprint}
                        </dd>
                      </div>
                      <div>
                        <dt style={{ color: 'var(--text-muted)' }}>New safety number</dt>
                        <dd className="font-mono-tabular mt-0.5 font-medium" style={{ color: 'var(--semantic-warn)' }}>
                          {activeContact.pendingKeyChange.newFingerprint}
                        </dd>
                      </div>
                    </dl>
                    <div className="mt-3.5 flex flex-wrap gap-2">
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => void handleKeepKeyBlocked(activeContact)}
                      >
                        Keep Blocked
                      </Button>
                      <Button
                        variant="accent"
                        size="sm"
                        onClick={() => void handleTrustNewKey(activeContact)}
                      >
                        Trust New Key
                      </Button>
                    </div>
                  </div>
                </div>
              </SurfaceCard>
            )}

            {/* Header & One-Click Actions */}
            <div
              className="flex flex-wrap items-start justify-between gap-4 border-b pb-5"
              style={{ borderColor: 'var(--border-hairline)' }}
            >
              <div className="flex min-w-0 items-start gap-2.5">
                <IconButton
                  size="sm"
                  className="md:hidden mt-0.5 shrink-0"
                  onClick={() => setMobileShowList(true)}
                  aria-label="Back to contacts"
                  title="Back to contacts"
                >
                  <ArrowLeft className="h-4 w-4" strokeWidth={1.5} />
                </IconButton>
                <div className="min-w-0">
                <h2
                  className="truncate text-[19px] font-semibold tracking-[-0.022em]"
                  style={{ color: 'var(--text-primary)' }}
                >
                  {activeContact.displayName || activeContact.handle}
                </h2>
                <MetaLine
                  mono
                  className="mt-1"
                  items={[
                    activeContact.handle,
                    <span
                      key="trust"
                      className="inline-flex items-center gap-1"
                      style={{ color: trustMeta(activeContact).color }}
                    >
                      <StatusMark variant={trustMeta(activeContact).variant} size={12} />
                      {trustMeta(activeContact).text}
                    </span>,
                  ]}
                />
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant={activeContact.pinned ? 'secondary' : 'ghost'}
                  size="sm"
                  onClick={() => void handleTogglePin(activeContact)}
                  style={activeContact.pinned ? { color: 'var(--accent)', borderColor: 'var(--border-strong)' } : undefined}
                >
                  <Pin className="h-3.5 w-3.5" strokeWidth={1.5} />
                  {activeContact.pinned ? 'Pinned' : 'Pin'}
                </Button>
                <Button
                  variant="danger"
                  size="sm"
                  onClick={() => void handleDeleteContact(activeContact)}
                >
                  <Trash2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                  Remove
                </Button>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              <Button variant="primary" size="md" onClick={() => onMessagePeer(activeContact.handle)}>
                <MessageSquare className="h-3.5 w-3.5" strokeWidth={1.5} />
                Message
              </Button>
              <Button variant="secondary" size="md" onClick={onOpenDocs}>
                <FileText className="h-3.5 w-3.5" strokeWidth={1.5} />
                Docs
              </Button>
              <Button variant="secondary" size="md" onClick={onOpenDrive}>
                <HardDrive className="h-3.5 w-3.5" strokeWidth={1.5} />
                Send File
              </Button>
              <Button
                variant="secondary"
                size="md"
                onClick={() => void handleCopyContactCard(activeContact)}
              >
                {copiedCard ? (
                  <Check className="h-3.5 w-3.5" strokeWidth={1.5} />
                ) : (
                  <Copy className="h-3.5 w-3.5" strokeWidth={1.5} />
                )}
                {copiedCard ? 'Copied' : 'Copy Card'}
              </Button>
            </div>

            {/* Editable Metadata */}
            <div className="space-y-4">
              <FieldLabel label="Display name">
                <Input
                  value={editDisplayName}
                  onChange={(e) => setEditDisplayName(e.target.value)}
                />
              </FieldLabel>

              <FieldLabel label="Tags" hint="comma-separated">
                <Input
                  value={editTags}
                  onChange={(e) => setEditTags(e.target.value)}
                  placeholder="team, engineering, family"
                />
              </FieldLabel>

              <FieldLabel label="Private local notes" hint="stored in IndexedDB">
                <Textarea
                  rows={4}
                  value={editNotes}
                  onChange={(e) => setEditNotes(e.target.value)}
                  placeholder="Only saved on this device."
                  className="resize-none"
                />
              </FieldLabel>

              <div className="flex justify-end pt-1">
                <Button variant="primary" size="md" onClick={() => void handleSaveDetails()}>
                  Save Changes
                </Button>
              </div>
            </div>

            {sharedDocs.length > 0 && (
              <div className="border-t pt-5" style={{ borderColor: 'var(--border-hairline)' }}>
                <p className="text-[12px] font-medium" style={{ color: 'var(--text-primary)' }}>
                  Shared collaborative docs ({sharedDocs.length})
                </p>
                <div className="mt-2.5 divide-y rounded-[6px] border" style={{ borderColor: 'var(--border-hairline)' }}>
                  {sharedDocs.map((doc) => (
                    <button
                      key={doc.id}
                      type="button"
                      onClick={() => (onOpenDocById ? onOpenDocById(doc.id) : onOpenDocs())}
                      className="flex w-full items-center justify-between gap-2 px-3 py-2.5 text-left text-xs transition-colors hover:bg-[var(--bg-hover)]"
                      style={{ borderColor: 'var(--border-hairline)' }}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <FileText className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} style={{ color: 'var(--text-faint)' }} />
                        <span className="truncate font-medium" style={{ color: 'var(--text-primary)' }}>
                          {doc.title || 'Untitled Document'}
                        </span>
                      </span>
                      <span className="font-mono-tabular shrink-0 text-[10.5px]" style={{ color: 'var(--text-faint)' }}>
                        {formatRelativeTime(doc.updatedAt)}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </section>

      {/* Adaptive Right Safety Number & QR Inspector */}
      {activeContact && (
        <AdaptiveInspector
          open={Boolean(prefs.inspectorOpen)}
          onClose={() => onUpdatePrefs?.({ inspectorOpen: false })}
          title="Key Verification"
          widthClass="w-[268px]"
        >
          <div className="p-4">
            <p className="hidden lg:block text-[12px] font-semibold tracking-[-0.01em]" style={{ color: 'var(--text-primary)' }}>
              Key Verification
            </p>
            <div
              className="mt-1 lg:mt-2.5 flex items-center gap-1.5 text-xs font-medium"
              style={{ color: trustMeta(activeContact).color }}
            >
              <StatusMark variant={trustMeta(activeContact).variant} size={13} />
              <span>{trustMeta(activeContact).text}</span>
            </div>

            <dl
              className="mt-4 space-y-3 border-t pt-4 text-xs"
              style={{ borderColor: 'var(--border-hairline)' }}
            >
              <div>
                <dt className="text-[11px]" style={{ color: 'var(--text-faint)' }}>
                  Safety number
                </dt>
                <dd
                  className="font-mono-tabular mt-0.5 break-all text-[11.5px] font-medium"
                  style={{ color: 'var(--text-primary)' }}
                >
                  {activeContact.fingerprint}
                </dd>
              </div>
              <div>
                <dt className="text-[11px]" style={{ color: 'var(--text-faint)' }}>
                  Cipher suite
                </dt>
                <dd className="font-mono-tabular mt-0.5 text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                  {activeContact.keySuite}
                </dd>
              </div>
              <div>
                <dt className="text-[11px]" style={{ color: 'var(--text-faint)' }}>
                  Added
                </dt>
                <dd className="font-mono-tabular mt-0.5 text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                  {formatRelativeTime(activeContact.addedAt)}
                </dd>
              </div>
              {activeContact.previousFingerprints && activeContact.previousFingerprints.length > 0 && (
                <div>
                  <dt className="text-[11px]" style={{ color: 'var(--text-faint)' }}>
                    Previous keys
                  </dt>
                  <dd className="mt-1 space-y-1">
                    {activeContact.previousFingerprints.map((fp) => (
                      <p
                        key={fp}
                        className="font-mono-tabular text-[11px]"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        {fp}
                      </p>
                    ))}
                  </dd>
                </div>
              )}
            </dl>

            {qrDataUrl && (
              <div className="mt-5 border-t pt-4" style={{ borderColor: 'var(--border-hairline)' }}>
                <p className="mb-2.5 text-[11px] font-medium" style={{ color: 'var(--text-muted)' }}>
                  Public card QR
                </p>
                <div className="inline-flex rounded-[6px] border bg-white p-1.5" style={{ borderColor: 'var(--border-hairline)' }}>
                  <img
                    src={qrDataUrl}
                    alt={`Public key QR for ${activeContact.handle}`}
                    className="h-36 w-36 rounded-[4px]"
                  />
                </div>
                <Button
                  variant="secondary"
                  size="sm"
                  fullWidth
                  className="mt-3"
                  onClick={() => void handleCopyContactInviteLink(activeContact)}
                >
                  <Link2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                  Copy Invite Link
                </Button>
              </div>
            )}
          </div>
        </AdaptiveInspector>
      )}

      {/* Add Contact Modal */}
      <ModalFrame
        open={showAddModal}
        onClose={() => setShowAddModal(false)}
        ariaLabel="Add contact"
        maxWidthClass="max-w-md"
      >
        <div className="p-5">
          <div className="flex items-center justify-between">
            <h3 className="text-[14px] font-semibold tracking-[-0.014em]">Add Contact</h3>
            <IconButton
              size="xs"
              onClick={() => setShowAddModal(false)}
              aria-label="Close modal"
            >
              <X className="h-3.5 w-3.5" strokeWidth={1.5} />
            </IconButton>
          </div>

          <SegmentedControl
            fullWidth
            className="mt-3.5"
            ariaLabel="Contact entry mode"
            value={addMode}
            onChange={setAddMode}
            options={[
              { value: 'lookup', label: 'Username' },
              { value: 'card', label: 'Card / Link' },
              { value: 'manual', label: 'Manual' },
            ]}
          />

          {addMode === 'lookup' ? (
            <div className="mt-4 space-y-3">
              <p className="text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                Exact-match privacy lookup across this directory, WebFinger (<span className="font-mono-tabular">.well-known/webfinger</span>), and NIP-05.
              </p>
              <form onSubmit={(e) => void handleDirectoryLookup(e)} className="flex gap-2">
                <Input
                  mono
                  value={lookupInput}
                  onChange={(e) => setLookupInput(e.target.value)}
                  placeholder="alice@afno.me"
                  className="flex-1"
                />
                <Button type="submit" variant="primary" size="md" disabled={lookupBusy || !lookupInput.trim()}>
                  {lookupBusy ? 'Checking…' : 'Lookup'}
                </Button>
              </form>
              {lookupResult && (
                <div
                  className="rounded-[6px] border px-3 py-2.5 text-xs space-y-1"
                  style={{ borderColor: 'var(--semantic-ok)', backgroundColor: 'var(--bg-rail)' }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono-tabular font-semibold" style={{ color: 'var(--text-primary)' }}>
                      {lookupResult.handle}
                    </span>
                    <span className="font-mono-tabular text-[10.5px]" style={{ color: 'var(--semantic-ok)' }}>
                      {lookupResult.source}
                    </span>
                  </div>
                  <p className="font-mono-tabular text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                    {lookupResult.fingerprint}
                  </p>
                  <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    {lookupResult.keySuite} · Verify safety number out-of-band after adding.
                  </p>
                </div>
              )}
              {lookupMsg && (
                <p className="text-[11.5px] leading-relaxed" style={{ color: 'var(--semantic-warn)' }}>
                  {lookupMsg}
                </p>
              )}
              <div className="flex justify-end gap-2 pt-1">
                <Button variant="ghost" size="sm" onClick={() => setShowAddModal(false)}>
                  Cancel
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={!lookupResult}
                  onClick={() => void handleAddFromDirectory()}
                >
                  Add Contact
                </Button>
              </div>
            </div>
          ) : addMode === 'card' ? (
            <div className="mt-4 space-y-3">
              <p className="text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                Paste an invite link (<span className="font-mono-tabular">#connect=…</span>), paste a JSON card, or drop a <span className="font-mono-tabular">.nwcard.json</span> file.
              </p>
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setCardDragOver(true);
                }}
                onDragLeave={() => setCardDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setCardDragOver(false);
                  void handleCardFile(e.dataTransfer.files?.[0]);
                }}
                className="flex items-center justify-between gap-2 rounded-[6px] border border-dashed px-3 py-2 text-xs transition-colors"
                style={{
                  borderColor: cardDragOver ? 'var(--accent)' : 'var(--border-hairline)',
                  backgroundColor: cardDragOver ? 'var(--accent-subtle)' : 'var(--bg-rail)',
                }}
              >
                <span style={{ color: 'var(--text-muted)' }}>Drop .nwcard.json file here</span>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => cardFileInputRef.current?.click()}
                >
                  <Upload className="h-3 w-3" strokeWidth={1.5} />
                  Browse
                </Button>
                <input
                  ref={cardFileInputRef}
                  type="file"
                  accept=".json,.nwcard.json,application/json"
                  className="hidden"
                  onChange={(e) => {
                    void handleCardFile(e.target.files?.[0]);
                    e.target.value = '';
                  }}
                />
              </div>
              <Textarea
                mono
                rows={4}
                value={cardInput}
                onChange={(e) => setCardInput(e.target.value)}
                placeholder="https://…/#connect=… or {&quot;app&quot;:&quot;nWokspace-card&quot;,…}"
                className="resize-none"
              />
              {parsedCardPreview ? (
                <div
                  className="rounded-[6px] border px-3 py-2.5 text-xs"
                  style={{
                    borderColor: 'var(--semantic-ok)',
                    backgroundColor: 'var(--bg-rail)',
                  }}
                >
                  <div className="flex items-center gap-1.5 font-medium" style={{ color: 'var(--semantic-ok)' }}>
                    <StatusMark variant="verified" size={12} />
                    <span>Valid public card detected</span>
                  </div>
                  <p className="font-mono-tabular mt-1.5 text-[12px]" style={{ color: 'var(--text-primary)' }}>
                    {parsedCardPreview.handle}
                  </p>
                  <p className="font-mono-tabular mt-0.5 text-[10.5px]" style={{ color: 'var(--text-faint)' }}>
                    {parsedCardPreview.keySuite} · {parsedCardPreview.fingerprint}
                  </p>
                </div>
              ) : (
                cardInput.trim().length > 0 && (
                  <p className="text-[11px]" style={{ color: 'var(--semantic-warn)' }}>
                    Could not parse an invite link or contact card from this input.
                  </p>
                )
              )}
              <div className="flex justify-end gap-2 pt-1">
                <Button variant="ghost" size="sm" onClick={() => setShowAddModal(false)}>
                  Cancel
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={!parsedCardPreview}
                  onClick={() => void handleAddFromCard()}
                >
                  Verify & Save
                </Button>
              </div>
            </div>
          ) : (
            <div className="mt-4 space-y-3">
              <FieldLabel label="Handle">
                <Input
                  mono
                  value={manualHandle}
                  onChange={(e) => setManualHandle(e.target.value)}
                  placeholder="jordan@afno.me"
                />
              </FieldLabel>
              <FieldLabel label="Display name">
                <Input
                  value={manualName}
                  onChange={(e) => setManualName(e.target.value)}
                  placeholder="Jordan"
                />
              </FieldLabel>
              <FieldLabel label="Tags" hint="comma-separated">
                <Input
                  value={manualTags}
                  onChange={(e) => setManualTags(e.target.value)}
                  placeholder="work, security"
                />
              </FieldLabel>
              <FieldLabel label="Notes">
                <Textarea
                  rows={2}
                  value={manualNotes}
                  onChange={(e) => setManualNotes(e.target.value)}
                  className="resize-none"
                />
              </FieldLabel>
              <div className="flex justify-end gap-2 pt-1">
                <Button variant="ghost" size="sm" onClick={() => setShowAddModal(false)}>
                  Cancel
                </Button>
                <Button variant="primary" size="sm" onClick={() => void handleAddManual()}>
                  Save Contact
                </Button>
              </div>
            </div>
          )}
        </div>
      </ModalFrame>

      <ShareMyCardModal
        open={showShareModal}
        onClose={() => setShowShareModal(false)}
        vault={vault}
        clipboardClearSeconds={prefs.clipboardClearSeconds ?? 30}
        onStartClaimVault={onStartClaimVault}
        onNotify={(msg, tone) => onNotify(msg, tone)}
      />
    </div>
  );
};
