import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import QRCode from 'qrcode';
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  CheckCheck,
  Copy,
  Download,
  FileText,
  Lock,
  Paperclip,
  Plus,
  RefreshCw,
  RotateCw,
  Search,
  Share2,
  Send,
  Star,
  Trash2,
  Upload,
  UserPlus,
  X,
} from 'lucide-react';
import {
  deleteBlindEnvelope,
  pullBlindEnvelopes,
  pushBlindEnvelope,
} from '../../core/byoServer';
import {
  computeFingerprint,
  createVaultPublicCard,
  parsePublicCard,
  randomId,
  sealSenderEnvelope,
  unsealSenderEnvelope,
  verifyVaultPublicCard,
} from '../../core/crypto';
import { copySensitiveText } from '../../core/clipboard';
import { db, formatBytes, formatRelativeTime, recordAndCheckReplayNonce } from '../../core/db';
import { safeDbQuery, useMountedRef } from '../../core/safeAsync';
import { readDecryptedDriveFile } from '../../core/nativeApis';
import { recordRecentItem } from '../../core/recentItems';
import { downloadTextFile } from '../../core/selfHost';
import {
  moveMessageToTrash,
  moveThreadToTrash,
  restoreTrashItem,
} from '../../core/trash';
import type {
  ContactRecord,
  DriveNode,
  HarnessPrefs,
  InboxMessage,
  MessageAttachmentRef,
  SealedEnvelope,
  VaultPublicCard,
  VaultRecord,
} from '../../core/types';
import { closeP2PRoom, openP2PRoom } from '../../transport/trysteroService';
import { SealMark, StatusMark } from '../../components/ui/marks';
import {
  Button,
  EmptyState,
  IconButton,
  Input,
  MetaLine,
  ModalFrame,
  SegmentedControl,
  Shortcut,
  Textarea,
} from '../../components/ui/primitives';

interface InboxModuleProps {
  vault: VaultRecord | null;
  prefs: HarnessPrefs;
  initialPeerHandle?: string | null;
  onConsumeInitialPeer?: () => void;
  composeSignal?: number;
  onUpdatePrefs?: (patch: Partial<HarnessPrefs>) => void;
  onStartClaimVault: () => void;
  onUnreadChange: (count: number) => void;
  onTrashChanged: () => void;
  onBreadcrumbChange: (label: string) => void;
  onNotify: (
    msg: string,
    tone?: 'neutral' | 'ok' | 'warn' | 'err',
    action?: { label: string; onAction: () => void }
  ) => void;
}

async function parseValidatedPeerCard(raw: string): Promise<VaultPublicCard | null> {
  const clean = raw.trim();
  if (!clean || clean.length > 16_384) return null;
  const parsed = parsePublicCard(clean);
  if (
    !parsed ||
    parsed.version !== 3 ||
    parsed.handle.length > 160 ||
    (parsed.keySuite !== 'ed25519-x25519' && parsed.keySuite !== 'ecdsa-ecdh-p256')
  ) {
    return null;
  }
  const signing = parsed.signingPublicJwk;
  const exchange = parsed.exchangePublicJwk;
  if (
    typeof signing.x !== 'string' ||
    typeof exchange.x !== 'string' ||
    (parsed.keySuite === 'ed25519-x25519' &&
      (signing.kty !== 'OKP' || signing.crv !== 'Ed25519' || exchange.kty !== 'OKP' || exchange.crv !== 'X25519')) ||
    (parsed.keySuite === 'ecdsa-ecdh-p256' &&
      (signing.kty !== 'EC' || signing.crv !== 'P-256' || exchange.kty !== 'EC' || exchange.crv !== 'P-256'))
  ) {
    return null;
  }
  const recomputed = await computeFingerprint(signing);
  const normalize = (value: string) => value.replace(/\s+/g, '').toUpperCase();
  return normalize(recomputed) === normalize(parsed.fingerprint) &&
    await verifyVaultPublicCard(parsed)
    ? parsed
    : null;
}

export const InboxModule: React.FC<InboxModuleProps> = ({
  vault,
  prefs,
  initialPeerHandle,
  onConsumeInitialPeer,
  composeSignal,
  onUpdatePrefs,
  onStartClaimVault,
  onUnreadChange,
  onTrashChanged,
  onBreadcrumbChange,
  onNotify,
}) => {
  const [contacts, setContacts] = useState<ContactRecord[]>([]);
  const [messages, setMessages] = useState<InboxMessage[]>([]);
  const [selectedPeerHandle, setSelectedPeerHandle] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [filterMode, setFilterMode] = useState<'all' | 'queued' | 'starred' | 'verified'>('all');
  const [draftBody, setDraftBody] = useState('');
  const [draftSubject, setDraftSubject] = useState('');
  const [draftAttachments, setDraftAttachments] = useState<MessageAttachmentRef[]>([]);
  const [draftSavedHint, setDraftSavedHint] = useState(false);
  const [roomConnectedPeers, setRoomConnectedPeers] = useState<string[]>([]);
  const [listWidth, setListWidth] = useState(prefs.listPaneWidth || 296);
  const [mobileShowList, setMobileShowList] = useState(true);

  // In-thread search
  const [threadSearchOpen, setThreadSearchOpen] = useState(false);
  const [threadSearch, setThreadSearch] = useState('');

  // Modals
  const [showAddContact, setShowAddContact] = useState(false);
  const [showMyCardModal, setShowMyCardModal] = useState(false);
  const [myCardJson, setMyCardJson] = useState('');
  const [myCardQrUrl, setMyCardQrUrl] = useState('');
  const [cardInput, setCardInput] = useState('');
  const [showImportEnvelope, setShowImportEnvelope] = useState(false);
  const [envelopeInput, setEnvelopeInput] = useState('');
  const [showAttachModal, setShowAttachModal] = useState(false);
  const [driveFiles, setDriveFiles] = useState<DriveNode[]>([]);
  const [syncingDropbox, setSyncingDropbox] = useState(false);

  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const draftLoadedPeerRef = useRef<string | null>(null);
  const byoEnabled = Boolean(prefs.byoServer?.enabled && prefs.byoServer?.baseUrl);

  const sendEnvelopeRef = useRef<((env: SealedEnvelope) => Promise<void>) | null>(null);

  const mountedRef = useMountedRef();
  const loadData = useCallback(async () => {
    const [allContacts, allMsgs] = await Promise.all([
      safeDbQuery(() => db.contacts.orderBy('addedAt').reverse().toArray(), [], 'inbox.contacts'),
      safeDbQuery(() => db.messages.orderBy('timestamp').toArray(), [], 'inbox.messages'),
    ]);
    if (!mountedRef.current) return;
    setContacts(allContacts);
    setMessages(allMsgs);
    const unread = allMsgs.filter((m) => m.direction === 'in' && !m.readAt).length;
    onUnreadChange(unread);
    if (!selectedPeerHandle && allContacts.length > 0) {
      setSelectedPeerHandle(allContacts[0].handle);
    }
  }, [onUnreadChange, selectedPeerHandle, mountedRef]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  // Honor cross-module handoff (e.g., Contacts -> Message)
  useEffect(() => {
    if (initialPeerHandle) {
      setSelectedPeerHandle(initialPeerHandle);
      setMobileShowList(false);
      onConsumeInitialPeer?.();
    }
  }, [initialPeerHandle, onConsumeInitialPeer]);

  // Honor Command Palette "Compose" signal
  useEffect(() => {
    if (!composeSignal || composeSignal <= 0) return;
    if (selectedPeerHandle) {
      setMobileShowList(false);
      window.setTimeout(() => composerRef.current?.focus(), 40);
    } else if (contacts.length > 0) {
      setSelectedPeerHandle(contacts[0].handle);
      setMobileShowList(false);
      window.setTimeout(() => composerRef.current?.focus(), 40);
    } else {
      setShowAddContact(true);
    }
  }, [composeSignal]); // eslint-disable-line react-hooks/exhaustive-deps

  // Load saved local draft whenever active peer changes
  useEffect(() => {
    if (!selectedPeerHandle) {
      draftLoadedPeerRef.current = null;
      setDraftBody('');
      setDraftSubject('');
      setDraftAttachments([]);
      setDraftSavedHint(false);
      return;
    }
    draftLoadedPeerRef.current = selectedPeerHandle;
    setThreadSearch('');
    setThreadSearchOpen(false);
    try {
      const raw = window.localStorage.getItem(`nw-draft-${selectedPeerHandle}`);
      if (raw) {
        const parsed = JSON.parse(raw) as { subject?: string; body?: string };
        setDraftSubject(parsed.subject ?? '');
        setDraftBody(parsed.body ?? '');
        setDraftSavedHint(Boolean(parsed.subject?.trim() || parsed.body?.trim()));
      } else {
        setDraftSubject('');
        setDraftBody('');
        setDraftSavedHint(false);
      }
    } catch {
      setDraftSubject('');
      setDraftBody('');
      setDraftSavedHint(false);
    }
    setDraftAttachments([]);
  }, [selectedPeerHandle]);

  // Persist local draft per peer
  useEffect(() => {
    if (!selectedPeerHandle || draftLoadedPeerRef.current !== selectedPeerHandle) return;
    const key = `nw-draft-${selectedPeerHandle}`;
    if (!draftSubject.trim() && !draftBody.trim()) {
      window.localStorage.removeItem(key);
      setDraftSavedHint(false);
      return;
    }
    const timer = window.setTimeout(() => {
      try {
        window.localStorage.setItem(key, JSON.stringify({ subject: draftSubject, body: draftBody }));
        setDraftSavedHint(true);
      } catch {
        // Ignore storage quota issues
      }
    }, 250);
    return () => window.clearTimeout(timer);
  }, [selectedPeerHandle, draftSubject, draftBody]);

  const flagKeyChangeIfNeeded = useCallback(
    async (
      senderHandle: string,
      senderFingerprint: string,
      senderSigningJwk: JsonWebKey,
      messagePreview?: string
    ): Promise<boolean> => {
      const existing = await db.contacts.where('handle').equals(senderHandle).first();
      if (!existing) return false;
      if (!existing.fingerprint || existing.fingerprint === 'PENDING CARD') return false;
      if (existing.fingerprint === senderFingerprint) return false;
      await db.contacts.update(existing.id, {
        pendingKeyChange: {
          newSigningPublicJwk: senderSigningJwk,
          newFingerprint: senderFingerprint,
          detectedAt: Date.now(),
          messagePreview: messagePreview?.slice(0, 100),
        },
        trustLevel: 'changed',
        verified: false,
      });
      return true;
    },
    []
  );

  // Connect sealed-sender P2P inbox room when vault exists
  useEffect(() => {
    if (!vault) return;
    const roomId = `nw-inbox-${vault.fingerprint.replace(/\s+/g, '').toLowerCase()}`;
    let room;
    try {
      room = openP2PRoom(roomId, {
        strategy: prefs.relayStrategy,
        customRelays: prefs.customRelays,
        turnUrls: prefs.turnUrls,
      });
    } catch {
      return;
    }

    const envAction = room.makeAction<SealedEnvelope>('sealed-env');
    sendEnvelopeRef.current = async (env) => {
      await envAction.send(env);
    };

    const refreshPeers = () => setRoomConnectedPeers(Object.keys(room.getPeers()));
    const unsubJoin = room.onPeerJoin(() => {
      refreshPeers();
      // Retry any queued outbound sealed envelopes when peer connects
      void (async () => {
        const queued = await db.messages.where('status').equals('queued').toArray();
        for (const q of queued) {
          if (q.envelopeJson && sendEnvelopeRef.current) {
            try {
              const parsed = JSON.parse(q.envelopeJson) as SealedEnvelope;
              await sendEnvelopeRef.current(parsed);
              await db.messages.update(q.id, { status: 'sent' });
            } catch {
              // Keep queued until next reconnect
            }
          }
        }
        await loadData();
      })();
    });
    const unsubLeave = room.onPeerLeave(refreshPeers);
    refreshPeers();

    const unsubMsg = envAction.onMessage(async (env) => {
      try {
        const replayed = await recordAndCheckReplayNonce(env.nonce);
        if (replayed) {
          onNotify('Rejected replayed envelope nonce.', 'warn');
          return;
        }
        const { payload, signatureVerified } = await unsealSenderEnvelope(
          env,
          vault.exchangeKeyPair.privateKey,
          vault.keySuite
        );

        if (payload.type === 'receipt') {
          await db.messages.update(payload.messageId, {
            status: 'read',
            readAt: payload.timestamp,
          });
          await loadData();
          return;
        }

        const keyChanged = await flagKeyChangeIfNeeded(
          payload.senderHandle,
          payload.senderFingerprint,
          payload.senderSigningJwk,
          payload.body
        );

        const msg: InboxMessage = {
          id: payload.messageId,
          threadId: payload.threadId,
          peerHandle: payload.senderHandle,
          senderHandle: payload.senderHandle,
          recipientHandle: vault.handle,
          direction: 'in',
          subject: payload.subject,
          body: payload.body,
          timestamp: payload.timestamp,
          status: 'delivered',
          signatureVerified: keyChanged ? false : signatureVerified,
          envelopeJson: JSON.stringify(env),
          envelopeNonce: payload.nonce,
        };
        await db.messages.put(msg);
        await loadData();
        onNotify(
          keyChanged
            ? `Safety number changed for ${payload.senderHandle}! Review before trusting.`
            : `Encrypted message from ${payload.senderHandle}`,
          keyChanged ? 'warn' : 'ok'
        );
      } catch {
        // Envelope not addressed to this vault keypair
      }
    });

    return () => {
      unsubJoin();
      unsubLeave();
      unsubMsg();
      sendEnvelopeRef.current = null;
      closeP2PRoom(roomId);
    };
  }, [vault, prefs.relayStrategy, prefs.customRelays, prefs.turnUrls, loadData, onNotify, flagKeyChangeIfNeeded]);

  const threads = useMemo(() => {
    const map = new Map<
      string,
      {
        peerHandle: string;
        displayName: string;
        lastMessage?: InboxMessage;
        unread: number;
        queued: number;
        starred: number;
        verified: boolean;
      }
    >();

    for (const c of contacts) {
      map.set(c.handle, {
        peerHandle: c.handle,
        displayName: c.displayName || c.handle,
        unread: 0,
        queued: 0,
        starred: 0,
        verified: c.verified,
      });
    }

    for (const m of messages) {
      const existing = map.get(m.peerHandle) ?? {
        peerHandle: m.peerHandle,
        displayName: m.peerHandle,
        unread: 0,
        queued: 0,
        starred: 0,
        verified: m.signatureVerified,
      };
      if (!existing.lastMessage || m.timestamp > existing.lastMessage.timestamp) {
        existing.lastMessage = m;
      }
      if (m.direction === 'in' && !m.readAt) existing.unread += 1;
      if (m.status === 'queued') existing.queued += 1;
      if (m.starred) existing.starred += 1;
      map.set(m.peerHandle, existing);
    }

    const q = search.trim().toLowerCase();
    return Array.from(map.values())
      .filter((t) => {
        if (filterMode === 'queued' && t.queued === 0) return false;
        if (filterMode === 'starred' && t.starred === 0) return false;
        if (filterMode === 'verified' && !t.verified) return false;
        if (!q) return true;
        return (
          t.peerHandle.toLowerCase().includes(q) ||
          (t.lastMessage?.body.toLowerCase().includes(q) ?? false) ||
          (t.lastMessage?.subject?.toLowerCase().includes(q) ?? false)
        );
      })
      .sort((a, b) => (b.lastMessage?.timestamp ?? 0) - (a.lastMessage?.timestamp ?? 0));
  }, [contacts, messages, search, filterMode]);

  const activeThreadMessages = useMemo(() => {
    if (!selectedPeerHandle) return [];
    return messages.filter((m) => m.peerHandle === selectedPeerHandle);
  }, [messages, selectedPeerHandle]);

  const visibleThreadMessages = useMemo(() => {
    const q = threadSearch.trim().toLowerCase();
    if (!q) return activeThreadMessages;
    return activeThreadMessages.filter(
      (m) =>
        m.body.toLowerCase().includes(q) ||
        (m.subject?.toLowerCase().includes(q) ?? false) ||
        (m.attachments?.some((a) => a.name.toLowerCase().includes(q)) ?? false)
    );
  }, [activeThreadMessages, threadSearch]);

  const activeContact = contacts.find((c) => c.handle === selectedPeerHandle) ?? null;

  useEffect(() => {
    onBreadcrumbChange(selectedPeerHandle ?? 'Threads');
    if (selectedPeerHandle) {
      recordRecentItem({
        id: selectedPeerHandle,
        kind: 'thread',
        module: 'inbox',
        label: activeContact?.displayName || selectedPeerHandle,
        subtitle: selectedPeerHandle,
      });
    }
  }, [selectedPeerHandle, activeContact?.displayName, onBreadcrumbChange]);

  // Mark incoming messages as read when viewed
  useEffect(() => {
    if (!selectedPeerHandle) return;
    const unread = messages.filter(
      (m) => m.peerHandle === selectedPeerHandle && m.direction === 'in' && !m.readAt
    );
    if (unread.length === 0) return;
    void (async () => {
      const now = Date.now();
      await Promise.all(
        unread.map((m) => db.messages.update(m.id, { readAt: now, status: 'read' }))
      );
      await loadData();
    })();
  }, [selectedPeerHandle, messages, loadData]);

  const handleCopyMyCard = async () => {
    if (!vault) {
      onStartClaimVault();
      return;
    }
    const card = await createVaultPublicCard(vault);
    const json = JSON.stringify(card);
    setMyCardJson(json);
    try {
      setMyCardQrUrl(await QRCode.toDataURL(json, {
        margin: 1,
        width: 240,
        color: { dark: '#111318', light: '#FFFFFF' },
      }));
    } catch {
      setMyCardQrUrl('');
    }
    setShowMyCardModal(true);
  };

  const handleCopyMyCardJson = async () => {
    if (!myCardJson) return;
    try {
      await copySensitiveText(
        myCardJson,
        prefs.clipboardClearSeconds ?? 30,
        () => onNotify('Clipboard cleared automatically for security.', 'neutral')
      );
      onNotify('Signed v3 public card copied. Ask the recipient to compare the safety number.', 'ok');
    } catch {
      onNotify('Could not copy the card. Select and copy the card text manually.', 'warn');
    }
  };

  const handleShareMyCardJson = async () => {
    if (!myCardJson) return;
    if (typeof navigator.share !== 'function') {
      await handleCopyMyCardJson();
      return;
    }
    try {
      await navigator.share({ title: 'nWokspace public contact card', text: myCardJson });
      onNotify('Public contact card shared.', 'ok');
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      await handleCopyMyCardJson();
    }
  };

  const handlePastePeerCardFromClipboard = async () => {
    try {
      if (!navigator.clipboard?.readText) throw new Error('Clipboard reading is unavailable.');
      const text = await navigator.clipboard.readText();
      if (!text.trim()) throw new Error('Clipboard is empty.');
      setCardInput(text);
      onNotify('Card pasted. Check the handle before adding.', 'ok');
    } catch {
      onNotify('Clipboard access was unavailable. Paste the signed v3 card into the field.', 'neutral');
    }
  };

  // Keyboard J/K navigation across threads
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
      if (threads.length === 0) return;
      const k = e.key.toLowerCase();
      if (k !== 'j' && k !== 'k') return;
      e.preventDefault();
      const idx = threads.findIndex((th) => th.peerHandle === selectedPeerHandle);
      const nextIdx =
        k === 'j'
          ? Math.min(idx < 0 ? 0 : idx + 1, threads.length - 1)
          : Math.max(idx <= 0 ? 0 : idx - 1, 0);
      setSelectedPeerHandle(threads[nextIdx].peerHandle);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [threads, selectedPeerHandle]);

  const handleToggleStar = async (msg: InboxMessage) => {
    const nextStarred = !msg.starred;
    await db.messages.update(msg.id, { starred: nextStarred });
    await loadData();
  };

  const handleRetrySend = async (msg: InboxMessage) => {
    if (!msg.envelopeJson) return;
    if (msg.attachments?.length) {
      onNotify('This queued message has local-only file references. Remove them and create a new message before sending.', 'warn');
      return;
    }
    let sent = false;
    try {
      const env = JSON.parse(msg.envelopeJson) as SealedEnvelope;
      if (roomConnectedPeers.length > 0 && sendEnvelopeRef.current) {
        await sendEnvelopeRef.current(env);
        sent = true;
      } else if (byoEnabled && prefs.byoServer) {
        const peerContact = contacts.find((c) => c.handle === msg.peerHandle);
        if (peerContact?.fingerprint) {
          sent = await pushBlindEnvelope(prefs.byoServer, peerContact.fingerprint, env);
        }
      }
    } catch {
      sent = false;
    }
    if (sent) {
      await db.messages.update(msg.id, { status: 'sent' });
      await loadData();
      onNotify('Queued encrypted message sent.', 'ok');
    } else {
      onNotify('Peer still offline — connect P2P or configure a BYO blind dropbox.', 'warn');
    }
  };

  const handleAddContact = async () => {
    const parsed = await parseValidatedPeerCard(cardInput);
    if (!parsed) {
      onNotify('Invalid or unsigned card. Ask the sender to share a fresh signed v3 card.', 'err');
      return;
    }
    const existing = await db.contacts.where('handle').equals(parsed.handle).first();
    if (existing) {
      if (existing.fingerprint !== parsed.fingerprint && existing.fingerprint !== 'PENDING CARD') {
        await db.contacts.update(existing.id, {
          pendingKeyChange: {
            newSigningPublicJwk: parsed.signingPublicJwk,
            newExchangePublicJwk: parsed.exchangePublicJwk,
            newKeySuite: parsed.keySuite,
            newKeyBindingSignatureB64: parsed.keyBindingSignatureB64,
            newFingerprint: parsed.fingerprint,
            detectedAt: Date.now(),
            messagePreview: 'Imported contact card has a different safety number.',
          },
          trustLevel: 'changed',
          verified: false,
        });
        setCardInput('');
        setShowAddContact(false);
        setSelectedPeerHandle(existing.handle);
        await loadData();
        onNotify(`Key change detected for ${existing.handle}! Verify safety number.`, 'warn');
        return;
      }
      if (existing.fingerprint === 'PENDING CARD') {
        await db.contacts.update(existing.id, {
          signingPublicJwk: parsed.signingPublicJwk,
          exchangePublicJwk: parsed.exchangePublicJwk,
          keySuite: parsed.keySuite,
          keyBindingSignatureB64: parsed.keyBindingSignatureB64,
          fingerprint: parsed.fingerprint,
          verified: false,
          trustLevel: 'unverified',
        });
        setCardInput('');
        setShowAddContact(false);
        setSelectedPeerHandle(existing.handle);
        await loadData();
        onNotify(`Added a key for ${existing.handle}. Compare its safety number before trusting.`, 'neutral');
        return;
      }
      await db.contacts.update(existing.id, {
        signingPublicJwk: parsed.signingPublicJwk,
        exchangePublicJwk: parsed.exchangePublicJwk,
        keySuite: parsed.keySuite,
        keyBindingSignatureB64: parsed.keyBindingSignatureB64,
        fingerprint: parsed.fingerprint,
        verified: existing.verified && existing.trustLevel === 'verified',
        trustLevel:
          existing.verified && existing.trustLevel === 'verified' ? 'verified' : 'unverified',
      });
      setCardInput('');
      setShowAddContact(false);
      setSelectedPeerHandle(existing.handle);
      await loadData();
      onNotify(
        existing.verified && existing.trustLevel === 'verified'
          ? `Updated verified contact ${existing.handle}.`
          : `Card matches ${existing.handle}. The contact is still unverified until you compare the safety number.`,
        existing.verified && existing.trustLevel === 'verified' ? 'ok' : 'neutral'
      );
      return;
    }

    const record: ContactRecord = {
      id: `cnt_${randomId(6)}`,
      handle: parsed.handle,
      displayName: parsed.handle.split('@')[1] || parsed.handle,
      signingPublicJwk: parsed.signingPublicJwk,
      exchangePublicJwk: parsed.exchangePublicJwk,
      keySuite: parsed.keySuite,
      keyBindingSignatureB64: parsed.keyBindingSignatureB64,
      fingerprint: parsed.fingerprint,
      verified: false,
      trustLevel: 'unverified',
      notes: '',
      tags: [],
      pinned: false,
      previousFingerprints: [],
      addedAt: Date.now(),
    };
    await db.contacts.put(record);
    setCardInput('');
    setShowAddContact(false);
    setSelectedPeerHandle(record.handle);
    await loadData();
    onNotify(`Added ${record.handle} as unverified. Compare the safety number before trusting.`, 'neutral');
  };

  const handleTrustNewKey = async (contact: ContactRecord) => {
    if (!contact.pendingKeyChange) return;
    const pending = contact.pendingKeyChange;
    const card = {
      app: 'nWokspace-card' as const,
      version: 3 as const,
      handle: contact.handle,
      keySuite: pending.newKeySuite ?? contact.keySuite,
      signingPublicJwk: pending.newSigningPublicJwk,
      exchangePublicJwk: pending.newExchangePublicJwk ?? contact.exchangePublicJwk,
      fingerprint: pending.newFingerprint,
      keyBindingSignatureB64: pending.newKeyBindingSignatureB64 ?? '',
      createdAt: pending.detectedAt,
    };
    if (!(await verifyVaultPublicCard(card))) {
      onNotify('The new card signature or safety number is invalid. Keep this key blocked.', 'err');
      return;
    }
    const prevList = Array.from(
      new Set([...(contact.previousFingerprints ?? []), contact.fingerprint])
    );
    await db.contacts.update(contact.id, {
      signingPublicJwk: pending.newSigningPublicJwk,
      exchangePublicJwk: pending.newExchangePublicJwk ?? contact.exchangePublicJwk,
      keySuite: pending.newKeySuite ?? contact.keySuite,
      keyBindingSignatureB64: pending.newKeyBindingSignatureB64,
      fingerprint: pending.newFingerprint,
      previousFingerprints: prevList,
      pendingKeyChange: undefined,
      verified: true,
      trustLevel: 'verified',
    });
    await loadData();
    onNotify(`Trusted updated signing key for ${contact.handle}.`, 'ok');
  };

  const handleKeepKeyBlocked = async (contact: ContactRecord) => {
    await db.contacts.update(contact.id, {
      trustLevel: 'changed',
      verified: false,
    });
    await loadData();
    onNotify(`Kept previous key pinned for ${contact.handle}.`, 'warn');
  };

  const handleConfirmContactIdentity = async (contact: ContactRecord) => {
    if (
      contact.pendingKeyChange ||
      contact.trustLevel === 'changed' ||
      contact.fingerprint === 'PENDING CARD'
    ) return;
    if (!contact.keyBindingSignatureB64) {
      onNotify('Import the contact’s signed v3 card before confirming this safety number.', 'warn');
      return;
    }
    const actualFingerprint = await computeFingerprint(contact.signingPublicJwk);
    if (
      actualFingerprint.replace(/\s+/g, '').toUpperCase() !==
      contact.fingerprint.replace(/\s+/g, '').toUpperCase()
      || !(await verifyVaultPublicCard({
        app: 'nWokspace-card', version: 3, handle: contact.handle, keySuite: contact.keySuite,
        signingPublicJwk: contact.signingPublicJwk, exchangePublicJwk: contact.exchangePublicJwk,
        fingerprint: contact.fingerprint, keyBindingSignatureB64: contact.keyBindingSignatureB64,
        createdAt: contact.addedAt,
      }))
    ) {
      onNotify('This safety number does not match the saved signing key. Keep this contact unverified.', 'err');
      return;
    }
    await db.contacts.update(contact.id, { verified: true, trustLevel: 'verified' });
    await loadData();
    onNotify(`Verified ${contact.handle} after safety-number confirmation.`, 'ok');
  };

  const handleSendMessage = async () => {
    if (!vault) {
      onStartClaimVault();
      return;
    }
    if (!activeContact || !draftBody.trim()) return;
    if (draftAttachments.length > 0) {
      onNotify('Drive file references are local-only and are not delivered yet. Remove them before sending.', 'warn');
      return;
    }
    if (
      activeContact.pendingKeyChange ||
      !activeContact.verified ||
      activeContact.trustLevel !== 'verified' ||
      !activeContact.keyBindingSignatureB64
    ) {
      onNotify('Confirm this contact’s safety number before sending an encrypted message.', 'warn');
      return;
    }
    const contactCardValid = await verifyVaultPublicCard({
      app: 'nWokspace-card',
      version: 3,
      handle: activeContact.handle,
      keySuite: activeContact.keySuite,
      signingPublicJwk: activeContact.signingPublicJwk,
      exchangePublicJwk: activeContact.exchangePublicJwk,
      fingerprint: activeContact.fingerprint,
      keyBindingSignatureB64: activeContact.keyBindingSignatureB64,
      createdAt: activeContact.addedAt,
    });
    if (!contactCardValid) {
      await db.contacts.update(activeContact.id, { verified: false, trustLevel: 'unverified' });
      await loadData();
      onNotify('This saved contact card failed its signature check. Import a fresh signed v3 card before sending.', 'err');
      return;
    }

    try {
      const { envelope, messageId, nonce, timestamp } = await sealSenderEnvelope({
        senderHandle: vault.handle,
        senderFingerprint: vault.fingerprint,
        senderSigningPrivateKey: vault.signingKeyPair.privateKey,
        senderSigningPublicJwk: vault.signingPublicJwk,
        senderKeySuite: vault.keySuite,
        recipientHandle: activeContact.handle,
        recipientExchangePublicJwk: activeContact.exchangePublicJwk,
        recipientKeySuite: activeContact.keySuite,
        threadId: activeContact.handle,
        subject: draftSubject.trim() || undefined,
        body: draftBody.trim(),
      });

      const envelopeJson = JSON.stringify(envelope);
      let status: InboxMessage['status'] = 'queued';

      // Open recipient mailbox room briefly to attempt direct P2P delivery
      if (roomConnectedPeers.length > 0 && sendEnvelopeRef.current) {
        try {
          await sendEnvelopeRef.current(envelope);
          status = 'sent';
        } catch {
          status = 'queued';
        }
      } else {
        // Attempt direct send via recipient's deterministic room
        try {
          const recipientRoomId = `nw-inbox-${activeContact.fingerprint
            .replace(/\s+/g, '')
            .toLowerCase()}`;
          const recipientRoom = openP2PRoom(recipientRoomId, {
            strategy: prefs.relayStrategy,
            customRelays: prefs.customRelays,
            turnUrls: prefs.turnUrls,
          });
          const recipientAction = recipientRoom.makeAction<SealedEnvelope>('sealed-env');
          if (Object.keys(recipientRoom.getPeers()).length > 0) {
            await recipientAction.send(envelope);
            status = 'sent';
          }
        } catch {
          status = 'queued';
        }
      }

      // Optional zero-knowledge BYO Server blind dropbox fallback when peer is offline
      if (status === 'queued' && byoEnabled && prefs.byoServer) {
        try {
          const pushed = await pushBlindEnvelope(
            prefs.byoServer,
            activeContact.fingerprint,
            envelope
          );
          if (pushed) status = 'sent';
        } catch {
          // Keep queued locally if server unreachable
        }
      }

      const msg: InboxMessage = {
        id: messageId,
        threadId: activeContact.handle,
        peerHandle: activeContact.handle,
        senderHandle: vault.handle,
        recipientHandle: activeContact.handle,
        direction: 'out',
        subject: draftSubject.trim() || undefined,
        body: draftBody.trim(),
        attachments: draftAttachments.length > 0 ? draftAttachments : undefined,
        timestamp,
        status,
        signatureVerified: true,
        envelopeJson,
        envelopeNonce: nonce,
      };

      await db.messages.put(msg);
      try {
        window.localStorage.removeItem(`nw-draft-${activeContact.handle}`);
      } catch {
        // Ignore
      }
      setDraftBody('');
      setDraftSubject('');
      setDraftAttachments([]);
      setDraftSavedHint(false);
      await loadData();
      onNotify(
        status === 'sent'
          ? 'Encrypted sealed-sender envelope sent.'
          : 'Peer offline — queued locally. Export envelope or connect a BYO server dropbox.',
        status === 'sent' ? 'ok' : 'neutral'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to encrypt message.', 'err');
    }
  };

  const handleSyncDropbox = useCallback(
    async (silent = false) => {
      if (!vault || !prefs.byoServer?.enabled || !prefs.byoServer.baseUrl) return;
      setSyncingDropbox(true);
      let imported = 0;
      try {
        const items = await pullBlindEnvelopes(prefs.byoServer, vault.fingerprint);
        for (const item of items) {
          const replayed = await recordAndCheckReplayNonce(item.envelope.nonce);
          if (replayed) {
            await deleteBlindEnvelope(prefs.byoServer, vault.fingerprint, item.id);
            continue;
          }
          try {
            const { payload, signatureVerified } = await unsealSenderEnvelope(
              item.envelope,
              vault.exchangeKeyPair.privateKey,
              vault.keySuite
            );
            const keyChanged = await flagKeyChangeIfNeeded(
              payload.senderHandle,
              payload.senderFingerprint,
              payload.senderSigningJwk,
              payload.body
            );
            await db.messages.put({
              id: payload.messageId,
              threadId: payload.threadId,
              peerHandle: payload.senderHandle,
              senderHandle: payload.senderHandle,
              recipientHandle: vault.handle,
              direction: 'in',
              subject: payload.subject,
              body: payload.body,
              timestamp: payload.timestamp,
              status: 'delivered',
              signatureVerified: keyChanged ? false : signatureVerified,
              envelopeJson: JSON.stringify(item.envelope),
              envelopeNonce: payload.nonce,
            });
            await deleteBlindEnvelope(prefs.byoServer, vault.fingerprint, item.id);
            imported += 1;
          } catch {
            // Leave undecryptable blob untouched
          }
        }
        await loadData();
        if (!silent || imported > 0) {
          onNotify(
            imported > 0
              ? `Synced ${imported} encrypted message${imported === 1 ? '' : 's'} from your dropbox.`
              : 'Blind dropbox is up to date.',
            imported > 0 ? 'ok' : 'neutral'
          );
        }
      } catch (err) {
        if (!silent) {
          onNotify(err instanceof Error ? err.message : 'Dropbox sync failed.', 'err');
        }
      } finally {
        setSyncingDropbox(false);
      }
    },
    [vault, prefs.byoServer, flagKeyChangeIfNeeded, loadData, onNotify]
  );

  // Optional auto-pull from BYO blind dropbox on mount when enabled
  useEffect(() => {
    if (vault && prefs.byoServer?.enabled && prefs.byoServer?.autoPullDropbox && prefs.byoServer?.baseUrl) {
      void handleSyncDropbox(true);
    }
  }, [vault, prefs.byoServer?.enabled, prefs.byoServer?.autoPullDropbox, prefs.byoServer?.baseUrl, handleSyncDropbox]);

  const handleTrashMessage = async (msg: InboxMessage) => {
    const entry = await moveMessageToTrash(msg);
    await loadData();
    onTrashChanged();
    onNotify('Moved message to Trash (30 days).', 'neutral', {
      label: 'Undo',
      onAction: () => {
        void restoreTrashItem(entry).then(async () => {
          await loadData();
          onTrashChanged();
        });
      },
    });
  };

  const handleTrashThread = async () => {
    if (!selectedPeerHandle || activeThreadMessages.length === 0) return;
    const entry = await moveThreadToTrash(selectedPeerHandle, activeThreadMessages);
    if (!entry) return;
    await loadData();
    onTrashChanged();
    onNotify(`Moved thread with ${selectedPeerHandle} to Trash (30 days).`, 'neutral', {
      label: 'Undo',
      onAction: () => {
        void restoreTrashItem(entry).then(async () => {
          await loadData();
          onTrashChanged();
        });
      },
    });
  };

  const handleImportEnvelope = async () => {
    if (!vault) {
      onStartClaimVault();
      return;
    }
    try {
      const env = JSON.parse(envelopeInput.trim()) as SealedEnvelope;
      if ((env.version !== 2 && env.version !== 3) || !env.ciphertextB64) {
        throw new Error('Invalid sealed envelope format.');
      }
      const replayed = await recordAndCheckReplayNonce(env.nonce);
      if (replayed) {
        onNotify('This envelope nonce was already imported (replay blocked).', 'warn');
        return;
      }
      const { payload, signatureVerified } = await unsealSenderEnvelope(
        env,
        vault.exchangeKeyPair.privateKey,
        vault.keySuite
      );
      const keyChanged = await flagKeyChangeIfNeeded(
        payload.senderHandle,
        payload.senderFingerprint,
        payload.senderSigningJwk,
        payload.body
      );
      await db.messages.put({
        id: payload.messageId,
        threadId: payload.senderHandle,
        peerHandle: payload.senderHandle,
        senderHandle: payload.senderHandle,
        recipientHandle: vault.handle,
        direction: 'in',
        subject: payload.subject,
        body: payload.body,
        timestamp: payload.timestamp,
        status: 'delivered',
        signatureVerified: keyChanged ? false : signatureVerified,
        envelopeJson: JSON.stringify(env),
        envelopeNonce: payload.nonce,
      });
      setEnvelopeInput('');
      setShowImportEnvelope(false);
      setSelectedPeerHandle(payload.senderHandle);
      await loadData();
      onNotify(
        keyChanged
          ? `Safety number changed for ${payload.senderHandle}! Verify before trusting.`
          : signatureVerified
            ? `Decrypted verified v${env.version} envelope from ${payload.senderHandle}.`
            : `Decrypted envelope from ${payload.senderHandle} (signature unverified).`,
        keyChanged || !signatureVerified ? 'warn' : 'ok'
      );
    } catch {
      onNotify('Could not unseal envelope with this vault keypair.', 'err');
    }
  };

  const handleOpenAttachModal = async () => {
    const nodes = await db.driveNodes.toArray();
    const files = nodes
      .filter((n) => n.type === 'file')
      .sort((a, b) => b.updatedAt - a.updatedAt);
    setDriveFiles(files);
    setShowAttachModal(true);
  };

  const handleToggleAttach = (node: DriveNode) => {
    setDraftAttachments((prev) => {
      if (prev.some((a) => a.nodeId === node.id)) {
        return prev.filter((a) => a.nodeId !== node.id);
      }
      return [
        ...prev,
        {
          nodeId: node.id,
          name: node.name,
          size: node.size,
          mimeType: node.mimeType,
          sha256: node.sha256,
        },
      ];
    });
  };

  const handleDownloadAttachment = async (att: MessageAttachmentRef) => {
    try {
      const node = await db.driveNodes.get(att.nodeId);
      if (!node || node.type !== 'file') {
        onNotify('Referenced Drive file is no longer available locally.', 'warn');
        return;
      }
      const plaintext = await readDecryptedDriveFile(node);
      const blob = new Blob([plaintext], { type: node.mimeType || 'application/octet-stream' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = node.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      onNotify(`Decrypted & downloaded ${node.name}.`, 'ok');
    } catch {
      onNotify('Failed to decrypt attached Drive file.', 'err');
    }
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

  return (
    <div className="flex h-full w-full overflow-hidden">
      {/* Resizable Thread List Pane */}
      <section
        className={`${mobileShowList ? 'flex' : 'hidden'} md:flex h-full w-full md:w-[var(--list-w)] shrink-0 flex-col border-r`}
        style={{
          ['--list-w' as string]: `${listWidth}px`,
          borderColor: 'var(--border-hairline)',
          backgroundColor: 'var(--bg-rail)',
        }}
      >
        <div
          className="flex flex-col gap-2.5 border-b p-3"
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
                placeholder="Search threads…"
                className="h-[30px] pl-8 text-xs"
              />
            </div>
            <IconButton
              variant="secondary"
              size="sm"
              onClick={() => setShowAddContact(true)}
              title="Add peer contact card"
              aria-label="Add peer contact"
            >
              <UserPlus className="h-3.5 w-3.5" strokeWidth={1.5} />
            </IconButton>
          </div>

          <SegmentedControl
            fullWidth
            ariaLabel="Filter inbox threads"
            value={filterMode}
            onChange={setFilterMode}
            options={[
              { value: 'all', label: 'All' },
              { value: 'queued', label: 'Queued' },
              { value: 'starred', label: 'Starred' },
              { value: 'verified', label: 'Verified' },
            ]}
          />
        </div>

        <div className="flex-1 overflow-y-auto p-1.5 space-y-0.5">
          {threads.length === 0 ? (
            <EmptyState
              icon={<SealMark size={15} />}
              title="No conversations yet"
              description="Share your public contact card or add a peer card to start encrypted threads."
              className="py-10"
              action={
                <div className="flex flex-col gap-2 w-full">
                  <Button variant="primary" size="sm" fullWidth onClick={() => setShowAddContact(true)}>
                    <Plus className="h-3.5 w-3.5" strokeWidth={1.5} />
                    Add Peer Card
                  </Button>
                  <Button variant="secondary" size="sm" fullWidth onClick={() => void handleCopyMyCard()}>
                    <Share2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                    Share My Card
                  </Button>
                </div>
              }
            />
          ) : (
            threads.map((t) => {
              const active = t.peerHandle === selectedPeerHandle;
              return (
                <button
                  key={t.peerHandle}
                  type="button"
                  onClick={() => {
                    setSelectedPeerHandle(t.peerHandle);
                    setMobileShowList(false);
                  }}
                  className="flex w-full flex-col justify-center rounded-[6px] px-2.5 py-2 text-left transition-colors"
                  style={{
                    minHeight: 'var(--row-height)',
                    backgroundColor: active ? 'var(--bg-active)' : 'transparent',
                    boxShadow: active ? 'inset 0 1px 0 var(--sheen-top)' : 'none',
                  }}
                >
                  <div className="flex w-full items-center justify-between gap-2">
                    <span className="flex min-w-0 items-center gap-1.5">
                      <StatusMark
                        variant={t.verified ? 'verified' : 'unverified'}
                        size={12}
                      />
                      <span
                        className="font-mono-tabular truncate text-[12px] font-medium"
                        style={{ color: active ? 'var(--text-primary)' : 'var(--text-secondary)' }}
                      >
                        {t.peerHandle}
                      </span>
                    </span>
                    <span className="font-mono-tabular shrink-0 text-[10px]" style={{ color: 'var(--text-faint)' }}>
                      {t.lastMessage ? formatRelativeTime(t.lastMessage.timestamp) : 'New'}
                    </span>
                  </div>
                  <div className="mt-0.5 flex w-full items-center justify-between gap-2 pl-[18px]">
                    <span className="truncate text-[11px]" style={{ color: 'var(--text-faint)' }}>
                      {t.lastMessage?.body ?? 'No encrypted messages yet'}
                    </span>
                    {t.unread > 0 && (
                      <span className="font-mono-tabular text-[11px] font-semibold" style={{ color: 'var(--accent)' }}>
                        {t.unread}
                      </span>
                    )}
                    {t.unread === 0 && t.queued > 0 && (
                      <span className="font-mono-tabular text-[10.5px]" style={{ color: 'var(--semantic-warn)' }}>
                        queued
                      </span>
                    )}
                  </div>
                </button>
              );
            })
          )}
        </div>

        <div
          className="flex items-center gap-1.5 border-t p-2.5"
          style={{ borderColor: 'var(--border-hairline)' }}
        >
          <Button
            variant="secondary"
            size="xs"
            className="flex-1"
            onClick={() => void handleCopyMyCard()}
          >
            <Share2 className="h-3 w-3" strokeWidth={1.5} />
            Share Card
          </Button>
          <Button
            variant="secondary"
            size="xs"
            className="flex-1"
            onClick={() => setShowImportEnvelope(true)}
          >
            <Upload className="h-3 w-3" strokeWidth={1.5} />
            Import Env
          </Button>
          {byoEnabled && vault && (
            <IconButton
              variant="secondary"
              size="xs"
              disabled={syncingDropbox}
              onClick={() => void handleSyncDropbox(false)}
              title="Pull encrypted messages from your BYO Server blind dropbox"
              aria-label="Sync blind dropbox"
            >
              <RefreshCw className={`h-3 w-3 ${syncingDropbox ? 'animate-spin' : ''}`} strokeWidth={1.5} />
            </IconButton>
          )}
        </div>
      </section>

      {/* Hairline Resize Handle */}
      <div
        onMouseDown={startResize}
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize thread list"
        className="hidden md:block w-px shrink-0 cursor-col-resize transition-colors hover:bg-[var(--accent)]"
        style={{ backgroundColor: 'transparent' }}
      />

      {/* Main Conversation Viewport */}
      <section
        className={`${mobileShowList ? 'hidden' : 'flex'} md:flex min-w-0 flex-1 flex-col`}
        style={{ backgroundColor: 'var(--bg-canvas)' }}
      >
        {!selectedPeerHandle ? (
          <div className="flex h-full items-center justify-center">
            <EmptyState
              icon={<Lock className="h-4 w-4" strokeWidth={1.5} />}
              title="Sealed-sender encrypted inbox"
              description="Every message uses a fresh ephemeral X25519/ECDH keypair, HKDF-SHA256 derivation, and AES-256-GCM with AAD."
            />
          </div>
        ) : (
          <>
            <div
              className="flex items-center justify-between gap-3 border-b px-4 py-3 sm:px-5"
              style={{ borderColor: 'var(--border-hairline)' }}
            >
              <div className="flex min-w-0 items-center gap-2.5">
                <IconButton
                  size="sm"
                  className="md:hidden shrink-0"
                  onClick={() => setMobileShowList(true)}
                  aria-label="Back to threads"
                  title="Back to threads"
                >
                  <ArrowLeft className="h-4 w-4" strokeWidth={1.5} />
                </IconButton>
                <div className="min-w-0">
                  <p className="font-mono-tabular truncate text-[13px] font-medium">
                    {selectedPeerHandle}
                  </p>
                  <MetaLine
                    mono
                    className="mt-0.5"
                    items={[
                      activeContact?.fingerprint ? activeContact.fingerprint.slice(0, 18) + '…' : 'Unverified peer',
                      roomConnectedPeers.length > 0
                        ? `${roomConnectedPeers.length} live P2P`
                        : 'Async outbox',
                    ]}
                  />
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <span
                  className="hidden sm:inline-flex items-center gap-1.5 text-[11.5px] font-medium whitespace-nowrap"
                  style={{
                    color: activeContact?.pendingKeyChange
                      ? 'var(--semantic-warn)'
                      : activeContact?.verified
                        ? 'var(--semantic-ok)'
                        : 'var(--text-muted)',
                  }}
                >
                  {activeContact?.pendingKeyChange ? (
                    <StatusMark variant="changed" size={13} />
                  ) : activeContact?.verified ? (
                    <StatusMark variant="verified" size={13} />
                  ) : (
                    <SealMark size={13} />
                  )}
                  {activeContact?.pendingKeyChange
                    ? 'Key changed'
                    : activeContact?.verified
                      ? 'E2EE verified'
                      : 'Sealed'}
                </span>
                <IconButton
                  size="xs"
                  active={threadSearchOpen}
                  onClick={() => {
                    setThreadSearchOpen((v) => !v);
                    if (threadSearchOpen) setThreadSearch('');
                  }}
                  title="Search in thread"
                  aria-label="Search in thread"
                >
                  <Search className="h-3.5 w-3.5" strokeWidth={1.5} />
                </IconButton>
                {activeThreadMessages.length > 0 && (
                  <IconButton
                    size="xs"
                    onClick={() => void handleTrashThread()}
                    title="Move thread to Trash (30 days)"
                    aria-label="Move thread to Trash"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    <Trash2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                  </IconButton>
                )}
              </div>
            </div>

            {threadSearchOpen && (
              <div
                className="flex items-center gap-2 border-b px-4 py-2 sm:px-5"
                style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-rail)' }}
              >
                <Search className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} style={{ color: 'var(--text-faint)' }} />
                <input
                  autoFocus
                  value={threadSearch}
                  onChange={(e) => setThreadSearch(e.target.value)}
                  placeholder="Filter messages or attachments in this thread…"
                  className="min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:text-[var(--text-faint)]"
                  style={{ color: 'var(--text-primary)' }}
                />
                {threadSearch.trim() && (
                  <span className="font-mono-tabular shrink-0 text-[11px]" style={{ color: 'var(--text-faint)' }}>
                    {visibleThreadMessages.length} match{visibleThreadMessages.length === 1 ? '' : 'es'}
                  </span>
                )}
                <IconButton
                  size="xs"
                  onClick={() => {
                    setThreadSearch('');
                    setThreadSearchOpen(false);
                  }}
                  aria-label="Close thread search"
                >
                  <X className="h-3.5 w-3.5" strokeWidth={1.5} />
                </IconButton>
              </div>
            )}

            {activeContact?.pendingKeyChange && (
              <div
                className="border-b px-5 py-3"
                style={{
                  borderColor: 'var(--border-hairline)',
                  backgroundColor: 'var(--semantic-warn-subtle)',
                }}
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex min-w-0 items-start gap-2.5">
                    <AlertTriangle
                      className="mt-0.5 h-4 w-4 shrink-0"
                      strokeWidth={1.5}
                      style={{ color: 'var(--semantic-warn)' }}
                    />
                    <div className="text-xs">
                      <p className="font-medium" style={{ color: 'var(--text-primary)' }}>
                        Safety number changed for {activeContact.handle}
                      </p>
                      <p className="font-mono-tabular mt-0.5 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                        Old: {activeContact.fingerprint} · New:{' '}
                        <span style={{ color: 'var(--semantic-warn)' }}>
                          {activeContact.pendingKeyChange.newFingerprint}
                        </span>
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <Button
                      variant="secondary"
                      size="xs"
                      onClick={() => void handleKeepKeyBlocked(activeContact)}
                    >
                      Keep Blocked
                    </Button>
                    <Button
                      variant="primary"
                      size="xs"
                      onClick={() => void handleTrustNewKey(activeContact)}
                    >
                      Trust New Key
                    </Button>
                  </div>
                </div>
              </div>
            )}

            {activeContact &&
              !activeContact.pendingKeyChange &&
              activeContact.trustLevel !== 'changed' &&
              (!activeContact.verified || activeContact.trustLevel !== 'verified') && (
                <div
                  className="border-b px-5 py-3"
                  style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--semantic-warn-subtle)' }}
                >
                  {activeContact.fingerprint === 'PENDING CARD' ? (
                    <p className="text-xs leading-relaxed" style={{ color: 'var(--text-primary)' }}>
                      This is a contact draft without a public key. Add their card before sending encrypted messages.
                    </p>
                  ) : (
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="min-w-0 text-xs">
                        <p className="font-medium" style={{ color: 'var(--text-primary)' }}>
                          Safety number needs confirmation
                        </p>
                        <p className="mt-1 leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                          Compare this number with {activeContact.handle} through a trusted second channel before messaging.
                        </p>
                        <p className="font-mono-tabular mt-1.5 break-all text-[11px]" style={{ color: 'var(--text-primary)' }}>
                          {activeContact.fingerprint}
                        </p>
                      </div>
                      <Button
                        variant="secondary"
                        size="xs"
                        onClick={() => void handleConfirmContactIdentity(activeContact)}
                      >
                        I checked this number
                      </Button>
                    </div>
                  )}
                </div>
              )}

            <div className="flex-1 space-y-3 overflow-y-auto px-4 py-5 sm:px-6">
              {visibleThreadMessages.length === 0 ? (
                <p className="py-16 text-center text-xs" style={{ color: 'var(--text-faint)' }}>
                  {threadSearch.trim()
                    ? 'No messages match your search query.'
                    : 'No messages exchanged yet. Send an encrypted note below.'}
                </p>
              ) : (
                visibleThreadMessages.map((msg) => (
                  <article
                    key={msg.id}
                    className={`max-w-[540px] rounded-[6px] p-4 ${
                      msg.direction === 'out' ? 'nw-card-subtle ml-auto' : 'nw-card mr-auto'
                    }`}
                  >
                    {msg.subject && (
                      <p className="mb-1.5 text-[13px] font-medium" style={{ color: 'var(--text-primary)' }}>
                        {msg.subject}
                      </p>
                    )}
                    <p
                      className="whitespace-pre-wrap text-[13px] leading-[1.58]"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      {msg.body}
                    </p>
                    {msg.attachments && msg.attachments.length > 0 && (
                      <div className="mt-2.5 flex flex-wrap gap-1.5">
                        {msg.attachments.map((att) => (
                          <button
                            key={att.nodeId}
                            type="button"
                            onClick={() => void handleDownloadAttachment(att)}
                            title={`Decrypt & download ${att.name}`}
                            className="inline-flex max-w-full items-center gap-1.5 rounded-[6px] border px-2 py-1 text-[11px] transition-colors hover:border-[var(--border-strong)]"
                            style={{
                              borderColor: 'var(--border-hairline)',
                              backgroundColor: 'var(--bg-canvas)',
                              color: 'var(--text-secondary)',
                            }}
                          >
                            <FileText className="h-3 w-3 shrink-0" strokeWidth={1.5} style={{ color: 'var(--text-faint)' }} />
                            <span className="truncate max-w-[180px]">{att.name}</span>
                            <span className="font-mono-tabular shrink-0" style={{ color: 'var(--text-faint)' }}>
                              {formatBytes(att.size)}
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                    <div
                      className="mt-3 flex items-center justify-between gap-4 border-t pt-2.5 text-[11px]"
                      style={{
                        borderColor: 'var(--border-hairline)',
                        color: 'var(--text-faint)',
                      }}
                    >
                      <span className="inline-flex items-center gap-1.5 font-mono-tabular">
                        <StatusMark
                          variant={msg.signatureVerified ? 'verified' : 'unverified'}
                          size={11}
                        />
                        <span>{formatRelativeTime(msg.timestamp)}</span>
                        <span>·</span>
                        <span>{msg.signatureVerified ? 'sig ok' : 'unverified'}</span>
                      </span>
                      <span className="inline-flex items-center gap-2.5">
                        <button
                          type="button"
                          onClick={() => void handleToggleStar(msg)}
                          title={msg.starred ? 'Unstar message' : 'Star message'}
                          aria-label={msg.starred ? 'Unstar message' : 'Star message'}
                          className={`transition-opacity ${
                            msg.starred ? 'opacity-100' : 'opacity-50 hover:opacity-100'
                          }`}
                          style={msg.starred ? { color: 'var(--semantic-warn)' } : undefined}
                        >
                          <Star
                            className="h-3 w-3"
                            strokeWidth={1.5}
                            fill={msg.starred ? 'currentColor' : 'none'}
                          />
                        </button>
                        {msg.direction === 'out' && msg.status === 'queued' && msg.envelopeJson && (
                          <button
                            type="button"
                            onClick={() => void handleRetrySend(msg)}
                            title="Retry sending queued encrypted message"
                            className="inline-flex items-center gap-1 transition-colors hover:text-[var(--text-primary)]"
                            style={{ color: 'var(--semantic-warn)' }}
                          >
                            <RotateCw className="h-3 w-3" strokeWidth={1.5} />
                            Retry
                          </button>
                        )}
                        {msg.envelopeJson && (
                          <button
                            type="button"
                            onClick={() =>
                              downloadTextFile(
                                `envelope-${msg.id.slice(0, 8)}.json`,
                                msg.envelopeJson!,
                                'application/json'
                              )
                            }
                            title="Export encrypted sealed-sender envelope"
                            className="inline-flex items-center gap-1 transition-colors hover:text-[var(--text-primary)]"
                          >
                            <Download className="h-3 w-3" strokeWidth={1.5} />
                            Envelope
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => void handleTrashMessage(msg)}
                          title="Move message to Trash (30 days)"
                          aria-label="Move message to Trash"
                          className="opacity-60 transition-opacity hover:opacity-100"
                        >
                          <Trash2 className="h-3 w-3" strokeWidth={1.5} />
                        </button>
                        {msg.direction === 'out' && (
                          <span className="inline-flex items-center gap-1 font-mono-tabular">
                            {msg.status === 'read' ? (
                              <CheckCheck className="h-3 w-3" strokeWidth={1.5} style={{ color: 'var(--semantic-ok)' }} />
                            ) : (
                              <Check className="h-3 w-3" strokeWidth={1.5} />
                            )}
                            {msg.status}
                          </span>
                        )}
                      </span>
                    </div>
                  </article>
                ))
              )}
            </div>

            <div
              className="border-t p-4"
              style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-rail)' }}
            >
              {!vault ? (
                <div className="flex items-center justify-between gap-3 text-xs">
                  <span style={{ color: 'var(--text-muted)' }}>
                    Claim a vault handle to sign and encrypt outbound messages.
                  </span>
                  <Button variant="primary" size="sm" onClick={onStartClaimVault}>
                    Create Vault
                  </Button>
                </div>
              ) : (
                <div className="space-y-2.5">
                  <input
                    value={draftSubject}
                    onChange={(e) => setDraftSubject(e.target.value)}
                    placeholder="Subject (optional, encrypted inside envelope)"
                    className="w-full bg-transparent px-1 text-[12.5px] font-medium outline-none placeholder:text-[var(--text-faint)]"
                    style={{ color: 'var(--text-primary)' }}
                  />
                  {draftAttachments.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {draftAttachments.map((att) => (
                        <span
                          key={att.nodeId}
                          className="inline-flex items-center gap-1.5 rounded-[6px] border px-2 py-1 text-[11px]"
                          style={{
                            borderColor: 'var(--border-hairline)',
                            backgroundColor: 'var(--bg-subtle)',
                            color: 'var(--text-secondary)',
                          }}
                        >
                          <FileText className="h-3 w-3 shrink-0" strokeWidth={1.5} style={{ color: 'var(--text-faint)' }} />
                          <span className="truncate max-w-[160px]">{att.name}</span>
                          <button
                            type="button"
                            onClick={() =>
                              setDraftAttachments((prev) => prev.filter((item) => item.nodeId !== att.nodeId))
                            }
                            aria-label={`Remove ${att.name}`}
                            className="opacity-65 hover:opacity-100"
                          >
                            <X className="h-3 w-3" strokeWidth={1.5} />
                          </button>
                        </span>
                      ))}
                    </div>
                  )}
                  {draftAttachments.length > 0 && (
                    <p className="text-[11px]" style={{ color: 'var(--semantic-warn)' }}>
                      File references stay on this device and cannot be sent yet. Remove them to send the message.
                    </p>
                  )}
                  <Textarea
                    ref={composerRef}
                    rows={2}
                    value={draftBody}
                    onChange={(e) => setDraftBody(e.target.value)}
                    onKeyDown={(e) => {
                      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                        void handleSendMessage();
                      }
                    }}
                    placeholder="Write an encrypted message…"
                    className="resize-none"
                  />
                  <div className="flex items-center justify-between gap-3">
                    <span className="inline-flex items-center gap-2 text-[11px]" style={{ color: 'var(--text-faint)' }}>
                      <SealMark size={12} />
                      <span>Sealed-Sender v3</span>
                      {draftSavedHint && (
                        <span style={{ color: 'var(--text-muted)' }}>· Draft saved</span>
                      )}
                      <span className="hidden sm:inline-flex items-center gap-1.5 ml-1">
                        <Shortcut keys={['⌘', '↵']} />
                        <span>to send</span>
                      </span>
                    </span>
                    <div className="flex items-center gap-1.5">
                      <IconButton
                        size="sm"
                        onClick={() => void handleOpenAttachModal()}
                        title="Add local Drive file reference"
                        aria-label="Add local Drive file reference"
                      >
                        <Paperclip className="h-3.5 w-3.5" strokeWidth={1.5} />
                      </IconButton>
                      <Button
                        variant="accent"
                        size="sm"
                        disabled={
                          !draftBody.trim() ||
                          !activeContact ||
                          !activeContact.verified ||
                          activeContact.trustLevel !== 'verified' ||
                          !activeContact.keyBindingSignatureB64 ||
                          draftAttachments.length > 0 ||
                          Boolean(activeContact.pendingKeyChange)
                        }
                        onClick={() => void handleSendMessage()}
                      >
                        <Send className="h-3.5 w-3.5" strokeWidth={1.5} />
                        Send
                      </Button>
                    </div>
                  </div>
                </div>
              )}
            </div>
          </>
        )}
      </section>

      {/* Right Inspector */}
      {prefs.inspectorOpen && activeContact && (
        <aside
          className="hidden h-full w-[280px] shrink-0 overflow-y-auto border-l p-4 lg:block"
          style={{
            borderColor: 'var(--border-hairline)',
            backgroundColor: 'var(--bg-rail)',
          }}
        >
          <p className="text-[12px] font-medium" style={{ color: 'var(--text-primary)' }}>
            Cryptographic details
          </p>
          <dl className="mt-4 divide-y text-xs" style={{ borderColor: 'var(--border-hairline)' }}>
            <div className="py-2.5 first:pt-0">
              <dt style={{ color: 'var(--text-faint)' }}>Peer handle</dt>
              <dd className="font-mono-tabular mt-0.5 break-all">{activeContact.handle}</dd>
            </div>
            <div className="py-2.5">
              <dt style={{ color: 'var(--text-faint)' }}>Signing fingerprint</dt>
              <dd className="font-mono-tabular mt-0.5 break-all text-[11px]">{activeContact.fingerprint}</dd>
            </div>
            <div className="py-2.5">
              <dt style={{ color: 'var(--text-faint)' }}>Cipher suite</dt>
              <dd className="font-mono-tabular mt-0.5">{activeContact.keySuite}</dd>
            </div>
            <div className="py-2.5">
              <dt style={{ color: 'var(--text-faint)' }}>Envelope format</dt>
              <dd className="mt-0.5 leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                Sealed-Sender v3 · Ephemeral ECDH · HKDF-SHA256 · AES-256-GCM · CSPRNG padding
              </dd>
            </div>
            <div className="py-2.5">
              <dt style={{ color: 'var(--text-faint)' }}>Last padding bucket</dt>
              <dd className="font-mono-tabular mt-0.5">
                {(() => {
                  const lastWithEnv = [...activeThreadMessages].reverse().find((m) => m.envelopeJson);
                  if (!lastWithEnv?.envelopeJson) return 'No envelopes yet';
                  try {
                    const parsed = JSON.parse(lastWithEnv.envelopeJson) as SealedEnvelope;
                    return parsed.bucketBytes ? `${parsed.bucketBytes} bytes (v${parsed.version})` : `Unpadded (v${parsed.version})`;
                  } catch {
                    return '—';
                  }
                })()}
              </dd>
            </div>
            <div className="py-2.5">
              <dt style={{ color: 'var(--text-faint)' }}>Replay guard</dt>
              <dd className="mt-0.5 leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                16-byte CSPRNG nonce tracked in bounded local registry
              </dd>
            </div>
          </dl>
        </aside>
      )}

      {/* Share Signed Public Card Modal */}
      <ModalFrame
        open={showMyCardModal}
        onClose={() => setShowMyCardModal(false)}
        ariaLabel="Share your public contact card"
        maxWidthClass="max-w-sm"
      >
        <div className="p-5">
          <div className="flex items-center justify-between gap-3">
            <div>
              <h3 className="text-[14px] font-semibold tracking-[-0.014em]">Share your contact card</h3>
              <p className="mt-1 font-mono-tabular text-[11px]" style={{ color: 'var(--text-muted)' }}>
                {vault?.handle}
              </p>
            </div>
            <IconButton size="xs" onClick={() => setShowMyCardModal(false)} aria-label="Close share card">
              <X className="h-3.5 w-3.5" strokeWidth={1.5} />
            </IconButton>
          </div>
          <p className="mt-3 text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
            Share this signed v3 card by QR, your device share menu, or copy and paste. Ask the other person to compare the safety number before trusting it.
          </p>
          {myCardQrUrl ? (
            <div className="mt-4 flex justify-center rounded-md border bg-white p-3" style={{ borderColor: 'var(--border-hairline)' }}>
              <img src={myCardQrUrl} alt={`Signed contact card QR for ${vault?.handle ?? 'your account'}`} className="h-52 w-52" />
            </div>
          ) : (
            <div className="mt-4 rounded-md border p-4 text-xs" style={{ borderColor: 'var(--border-hairline)', color: 'var(--text-muted)' }}>
              QR could not be created. Use copy or device share instead.
            </div>
          )}
          <div className="mt-4 flex flex-wrap justify-end gap-2">
            {typeof navigator !== 'undefined' && typeof navigator.share === 'function' && (
              <Button variant="secondary" size="sm" onClick={() => void handleShareMyCardJson()}>
                <Share2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                Share…
              </Button>
            )}
            <Button variant="primary" size="sm" onClick={() => void handleCopyMyCardJson()}>
              <Copy className="h-3.5 w-3.5" strokeWidth={1.5} />
              Copy card
            </Button>
          </div>
        </div>
      </ModalFrame>

      {/* Add Peer Contact Modal */}
      <ModalFrame
        open={showAddContact}
        onClose={() => setShowAddContact(false)}
        ariaLabel="Add peer contact card"
        maxWidthClass="max-w-md"
      >
        <div className="p-5">
          <div className="flex items-center justify-between">
            <h3 className="text-[13.5px] font-semibold">Add peer contact card</h3>
            <IconButton size="xs" onClick={() => setShowAddContact(false)} aria-label="Close">
              <X className="h-4 w-4" strokeWidth={1.5} />
            </IconButton>
          </div>
          <p className="mt-1.5 text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
            Paste a signed v3 card from another nWokspace device. New cards stay unverified until you compare the safety number out of band.
          </p>
          <Textarea
            rows={5}
            mono
            value={cardInput}
            onChange={(e) => setCardInput(e.target.value)}
            placeholder='{"app":"nWokspace-card","version":3,"handle":"@jordan@nwokspace.local",...}'
            className="mt-4"
          />
          <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
            <Button variant="secondary" size="sm" onClick={() => void handlePastePeerCardFromClipboard()}>
              <Copy className="h-3.5 w-3.5" strokeWidth={1.5} />
              Paste from clipboard
            </Button>
            <div className="flex gap-2">
              <Button variant="ghost" size="sm" onClick={() => setShowAddContact(false)}>
                Cancel
              </Button>
              <Button variant="primary" size="sm" onClick={() => void handleAddContact()}>
                Add as Unverified
              </Button>
            </div>
          </div>
        </div>
      </ModalFrame>

      {/* Import Sealed Envelope Modal */}
      <ModalFrame
        open={showImportEnvelope}
        onClose={() => setShowImportEnvelope(false)}
        ariaLabel="Import sealed envelope"
        maxWidthClass="max-w-md"
      >
        <div className="p-5">
          <div className="flex items-center justify-between">
            <h3 className="text-[13.5px] font-semibold">Import sealed envelope</h3>
            <IconButton size="xs" onClick={() => setShowImportEnvelope(false)} aria-label="Close">
              <X className="h-4 w-4" strokeWidth={1.5} />
            </IconButton>
          </div>
          <p className="mt-1.5 text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
            Paste an exported offline envelope JSON to unseal and verify it locally with your non-extractable private key.
          </p>
          <Textarea
            rows={5}
            mono
            value={envelopeInput}
            onChange={(e) => setEnvelopeInput(e.target.value)}
            placeholder='{"version":2,"envelopeId":"...","ciphertextB64":"..."}'
            className="mt-4"
          />
          <div className="mt-5 flex justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => setShowImportEnvelope(false)}>
              Cancel
            </Button>
            <Button variant="primary" size="sm" onClick={() => void handleImportEnvelope()}>
              Unseal & Verify
            </Button>
          </div>
        </div>
      </ModalFrame>
      {/* Attach from Drive Modal */}
      <ModalFrame
        open={showAttachModal}
        onClose={() => setShowAttachModal(false)}
        ariaLabel="Reference a file from Drive"
        maxWidthClass="max-w-md"
      >
        <div className="p-5">
          <div className="flex items-center justify-between">
            <h3 className="text-[13.5px] font-semibold">Reference a local Drive file</h3>
            <IconButton size="xs" onClick={() => setShowAttachModal(false)} aria-label="Close">
              <X className="h-4 w-4" strokeWidth={1.5} />
            </IconButton>
          </div>
          <p className="mt-1 text-xs" style={{ color: 'var(--text-muted)' }}>
            These are local references only. The files are not delivered to the recipient yet.
          </p>
          <div className="mt-3 max-h-64 space-y-1 overflow-y-auto">
            {driveFiles.length === 0 ? (
              <p className="py-8 text-center text-xs" style={{ color: 'var(--text-faint)' }}>
                No files in Drive yet. Upload files in Drive first.
              </p>
            ) : (
              driveFiles.map((file) => {
                const selected = draftAttachments.some((a) => a.nodeId === file.id);
                return (
                  <button
                    key={file.id}
                    type="button"
                    onClick={() => handleToggleAttach(file)}
                    className="flex w-full items-center justify-between gap-2.5 rounded-[6px] border px-3 py-2 text-left text-xs transition-colors"
                    style={{
                      borderColor: selected ? 'var(--accent)' : 'var(--border-hairline)',
                      backgroundColor: selected ? 'var(--bg-active)' : 'transparent',
                    }}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <FileText className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} style={{ color: 'var(--text-faint)' }} />
                      <span className="truncate" style={{ color: 'var(--text-primary)' }}>
                        {file.name}
                      </span>
                    </span>
                    <span className="font-mono-tabular shrink-0 text-[11px]" style={{ color: 'var(--text-faint)' }}>
                      {selected ? 'Attached' : formatBytes(file.size)}
                    </span>
                  </button>
                );
              })
            )}
          </div>
          <div className="mt-4 flex justify-end">
            <Button variant="primary" size="sm" onClick={() => setShowAttachModal(false)}>
              Done{draftAttachments.length > 0 ? ` (${draftAttachments.length})` : ''}
            </Button>
          </div>
        </div>
      </ModalFrame>
    </div>
  );
};
