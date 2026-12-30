import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Calendar,
  Camera,
  Check,
  CheckCheck,
  Clock,
  Columns3,
  Copy,
  Download,
  FileText,
  HardDrive,
  Lock,
  Mic,
  Paperclip,
  Plus,
  RefreshCw,
  RotateCw,
  Search,
  Send,
  ShieldCheck,
  Star,
  Trash2,
  Upload,
  UserPlus,
  X,
} from 'lucide-react';
import { ConvertMessageModal } from '../../components/inbox/ConvertMessageModal';
import { toSafeErrorMessage } from '../../core/safeError';
import {
  deleteBlindEnvelope,
  pullBlindEnvelopes,
  pushBlindEnvelope,
} from '../../core/byoServer';
import {
  parsePublicCard,
  randomId,
  sealSenderEnvelope,
  unsealSenderEnvelope,
} from '../../core/crypto';
import { copySensitiveText } from '../../core/clipboard';
import { db, formatBytes, formatRelativeTime, recordAndCheckReplayNonce } from '../../core/db';
import { filterByVault, getActiveVaultId } from '../../core/vaultScope';
import { MailBulkBar } from './MailBulkBar';
import { MailFilterBar, type MailFilterMode } from './MailFilterBar';
import {
  deriveMutualSafetyCode,
  extractPlusTag,
  formatCleanHandle,
} from '../../core/hybridIdentity';
import { safeDbQuery, useMountedRef } from '../../core/safeAsync';
import { readEncryptedBlob } from '../../core/opfsStorage';
import { recordRecentItem } from '../../core/recentItems';
import { loadSecureDraft, removeSecureDraft, saveSecureDraft } from '../../core/secureDrafts';
import { downloadTextFile } from '../../core/selfHost';
import {
  moveMessageToTrash,
  moveThreadToTrash,
  restoreTrashItem,
} from '../../core/trash';
import { decryptFileOffThread } from '../../core/workerClient';
import type {
  ContactRecord,
  DocRecord,
  DriveNode,
  HarnessPrefs,
  InboxMessage,
  MessageAttachmentRef,
  SealedEnvelope,
  VaultPublicCard,
  VaultRecord,
} from '../../core/types';
import { saveBlobToEncryptedDrive } from '../../core/nativeApis';
import { createDriveP2PChannel, type DriveP2PChannel } from '../../transport/driveTransfer';
import { closeP2PRoom, openP2PRoom } from '../../transport/trysteroService';
import { InlineCaptureModal } from '../../components/InlineCapturePopover';
import { SealMark, StatusMark } from '../../components/ui/marks';
import {
  AdaptiveInspector,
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

const MAX_ATTACHMENTS = 10;
const ENVELOPE_WARN_BYTES = 65_536;

interface InboxTransferItem {
  id: string;
  fileName: string;
  direction: 'send' | 'receive';
  transferred: number;
  total: number;
  speedBps: number;
  status: 'active' | 'done' | 'error';
  verified?: boolean;
  abort?: () => void;
}

const DISAPPEAR_OPTIONS: { value: number; label: string }[] = [
  { value: 0, label: 'Timer: Off' },
  { value: 300, label: '5m' },
  { value: 3600, label: '1h' },
  { value: 86400, label: '24h' },
  { value: 604800, label: '7d' },
];

function formatRemaining(expiresAt: number, now: number): string {
  const diffSec = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  if (diffSec < 60) return `${diffSec}s left`;
  if (diffSec < 3600) return `${Math.ceil(diffSec / 60)}m left`;
  if (diffSec < 86400) return `${Math.ceil(diffSec / 3600)}h left`;
  return `${Math.ceil(diffSec / 86400)}d left`;
}

interface InboxModuleProps {
  vault: VaultRecord | null;
  prefs: HarnessPrefs;
  initialPeerHandle?: string | null;
  onConsumeInitialPeer?: () => void;
  composeSignal?: number;
  onUpdatePrefs?: (patch: Partial<HarnessPrefs>) => void;
  onStartClaimVault: () => void;
  onOpenDoc?: (docId: string) => void;
  onUnreadChange: (count: number) => void;
  onTrashChanged: () => void;
  onBreadcrumbChange: (label: string) => void;
  onNotify: (
    msg: string,
    tone?: 'neutral' | 'ok' | 'warn' | 'err',
    action?: { label: string; onAction: () => void }
  ) => void;
}

export const InboxModule: React.FC<InboxModuleProps> = ({
  vault,
  prefs,
  initialPeerHandle,
  onConsumeInitialPeer,
  composeSignal,
  onUpdatePrefs,
  onStartClaimVault,
  onOpenDoc,
  onUnreadChange,
  onTrashChanged,
  onBreadcrumbChange,
  onNotify,
}) => {
  const [contacts, setContacts] = useState<ContactRecord[]>([]);
  const [messages, setMessages] = useState<InboxMessage[]>([]);
  const [selectedPeerHandle, setSelectedPeerHandle] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [inboxBucketFilter, setInboxBucketFilter] = useState<'primary' | 'requests'>('primary');
  const [filterMode, setFilterMode] = useState<MailFilterMode>('all');
  const [activeLabel, setActiveLabel] = useState<string | null>(null);
  const [selectedPeers, setSelectedPeers] = useState<string[]>([]);
  const mailLabels = useMemo(() => prefs.mailLabels ?? [], [prefs.mailLabels]);
  const [convertState, setConvertState] = useState<{
    open: boolean;
    mode: 'task' | 'event';
    message: InboxMessage | null;
  }>({ open: false, mode: 'task', message: null });
  const [safetyCodeOpen, setSafetyCodeOpen] = useState(false);
  const [safetyCode, setSafetyCode] = useState('');
  const [safetyCodeLoading, setSafetyCodeLoading] = useState(false);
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
  const [cardInput, setCardInput] = useState('');
  const [showImportEnvelope, setShowImportEnvelope] = useState(false);
  const [envelopeInput, setEnvelopeInput] = useState('');
  const [showAttachModal, setShowAttachModal] = useState(false);
  const [attachTab, setAttachTab] = useState<'drive' | 'docs'>('drive');
  const [driveFiles, setDriveFiles] = useState<DriveNode[]>([]);
  const [workspaceDocs, setWorkspaceDocs] = useState<DocRecord[]>([]);
  const [syncingDropbox, setSyncingDropbox] = useState(false);
  const [disappearSeconds, setDisappearSeconds] = useState(0);
  const [inlineCaptureMode, setInlineCaptureMode] = useState<'photo' | 'voice' | null>(null);
  const [transfers, setTransfers] = useState<InboxTransferItem[]>([]);
  const [p2pFilePeers, setP2pFilePeers] = useState<string[]>([]);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const driveChannelRef = useRef<DriveP2PChannel | null>(null);
  const sentReceiptsRef = useRef<Set<string>>(new Set());

  const draftEstimatedBytes = useMemo(() => {
    try {
      return new TextEncoder().encode(
        JSON.stringify({
          subject: draftSubject,
          body: draftBody,
          attachments: draftAttachments,
        })
      ).length;
    } catch {
      return draftBody.length;
    }
  }, [draftSubject, draftBody, draftAttachments]);

  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const draftLoadedPeerRef = useRef<string | null>(null);
  const byoEnabled = Boolean(prefs.byoServer?.enabled && prefs.byoServer?.baseUrl);

  const sendEnvelopeRef = useRef<((env: SealedEnvelope) => Promise<void>) | null>(null);

  const mountedRef = useMountedRef();
  const loadData = useCallback(async () => {
    const [rawContacts, rawMsgs] = await Promise.all([
      safeDbQuery(() => db.contacts.orderBy('addedAt').reverse().toArray(), [], 'inbox.contacts'),
      safeDbQuery(() => db.messages.orderBy('timestamp').toArray(), [], 'inbox.messages'),
    ]);
    const allContacts = filterByVault(rawContacts);
    const allMsgs = filterByVault(rawMsgs);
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

  // Periodically sweep expired disappearing messages
  useEffect(() => {
    const sweep = async () => {
      const now = Date.now();
      setNowTick(now);
      const expired = await safeDbQuery(
        () => db.messages.filter((m) => typeof m.expiresAt === 'number' && m.expiresAt <= now).toArray(),
        [],
        'inbox.expire.sweep'
      );
      if (expired.length > 0) {
        await db.messages.bulkDelete(expired.map((m) => m.id));
        if (mountedRef.current) await loadData();
      }
    };
    void sweep();
    const timer = window.setInterval(() => void sweep(), 30_000);
    return () => window.clearInterval(timer);
  }, [loadData, mountedRef]);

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
    const scopeKey = `mail-${selectedPeerHandle}`;
    let active = true;
    void loadSecureDraft<{ subject?: string; body?: string }>(scopeKey).then((parsed) => {
      if (!active) return;
      if (parsed) {
        setDraftSubject(parsed.subject ?? '');
        setDraftBody(parsed.body ?? '');
        setDraftSavedHint(Boolean(parsed.subject?.trim() || parsed.body?.trim()));
      } else {
        setDraftSubject('');
        setDraftBody('');
        setDraftSavedHint(false);
      }
    });
    setDraftAttachments([]);
    return () => {
      active = false;
    };
  }, [selectedPeerHandle]);

  // Persist draft in runtime memory + encrypted sessionStorage (zero plaintext localStorage)
  useEffect(() => {
    if (!selectedPeerHandle || draftLoadedPeerRef.current !== selectedPeerHandle) return;
    const scopeKey = `mail-${selectedPeerHandle}`;
    if (!draftSubject.trim() && !draftBody.trim()) {
      removeSecureDraft(scopeKey);
      setDraftSavedHint(false);
      return;
    }
    const timer = window.setTimeout(() => {
      void saveSecureDraft(scopeKey, { subject: draftSubject, body: draftBody });
      setDraftSavedHint(true);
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
          const targetId = payload.receiptForMessageId ?? payload.messageId;
          await db.messages.update(targetId, {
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

        const expiresIn =
          typeof payload.expiresInSeconds === 'number' && payload.expiresInSeconds > 0
            ? payload.expiresInSeconds
            : undefined;
        const msg: InboxMessage = {
          id: payload.messageId,
          threadId: payload.threadId,
          peerHandle: payload.senderHandle,
          senderHandle: payload.senderHandle,
          recipientHandle: vault.handle,
          direction: 'in',
          subject: payload.subject,
          body: payload.body,
          attachments: payload.attachments,
          timestamp: payload.timestamp,
          status: 'delivered',
          signatureVerified: keyChanged ? false : signatureVerified,
          envelopeJson: JSON.stringify(env),
          envelopeNonce: payload.nonce,
          expiresInSeconds: expiresIn,
          expiresAt: expiresIn ? payload.timestamp + expiresIn * 1000 : undefined,
          vaultId: getActiveVaultId(),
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

  const allThreads = useMemo(() => {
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
        knownContact: boolean;
        hasOutbound: boolean;
        bucket: 'primary' | 'requests';
        protocolLabel: string;
        autoTag?: string;
        hasAttachments: boolean;
        labels: string[];
      }
    >();

    for (const c of contacts) {
      map.set(c.handle, {
        peerHandle: c.handle,
        displayName: c.displayName || formatCleanHandle(c.handle),
        unread: 0,
        queued: 0,
        starred: 0,
        verified: c.verified,
        knownContact: true,
        hasOutbound: false,
        bucket: 'primary',
        protocolLabel: 'nostr · E2EE',
        hasAttachments: false,
        labels: [],
      });
    }

    for (const m of messages) {
      const existing = map.get(m.peerHandle) ?? {
        peerHandle: m.peerHandle,
        displayName: formatCleanHandle(m.peerHandle),
        unread: 0,
        queued: 0,
        starred: 0,
        verified: m.signatureVerified,
        knownContact: false,
        hasOutbound: false,
        bucket: 'primary' as const,
        protocolLabel: 'nostr · E2EE',
        hasAttachments: false,
        labels: [],
      };
      if (!existing.lastMessage || m.timestamp > existing.lastMessage.timestamp) {
        existing.lastMessage = m;
        existing.protocolLabel =
          m.protocol === 'smtp' ? 'smtp · Zero-Access' : 'nostr · E2EE';
        existing.autoTag =
          m.autoTag ?? (m.recipientHandle ? extractPlusTag(m.recipientHandle) : undefined);
      }
      if (m.direction === 'out') existing.hasOutbound = true;
      if (m.direction === 'in' && !m.readAt) existing.unread += 1;
      if (m.status === 'queued') existing.queued += 1;
      if (m.starred) existing.starred += 1;
      if (m.attachments && m.attachments.length > 0) existing.hasAttachments = true;
      if (m.labels?.length) {
        existing.labels = Array.from(new Set([...existing.labels, ...m.labels]));
      }
      map.set(m.peerHandle, existing);
    }

    return Array.from(map.values())
      .map((t) => {
        const msgBucket = t.lastMessage?.inboxBucket;
        const isRequest =
          msgBucket === 'requests' ||
          msgBucket === 'junk' ||
          (!t.knownContact && !t.hasOutbound && t.lastMessage?.direction === 'in');
        return {
          ...t,
          bucket: isRequest ? ('requests' as const) : ('primary' as const),
        };
      })
      .sort((a, b) => (b.lastMessage?.timestamp ?? 0) - (a.lastMessage?.timestamp ?? 0));
  }, [contacts, messages]);

  const primaryThreadCount = useMemo(
    () => allThreads.filter((t) => t.bucket === 'primary').length,
    [allThreads]
  );
  const requestThreadCount = useMemo(
    () => allThreads.filter((t) => t.bucket === 'requests').length,
    [allThreads]
  );

  const threads = useMemo(() => {
    const q = search.trim().toLowerCase();
    return allThreads.filter((t) => {
      if (t.bucket !== inboxBucketFilter) return false;
      if (filterMode === 'unread' && t.unread === 0) return false;
      if (filterMode === 'queued' && t.queued === 0) return false;
      if (filterMode === 'starred' && t.starred === 0) return false;
      if (filterMode === 'attachments' && !t.hasAttachments) return false;
      if (filterMode === 'verified' && !t.verified) return false;
      if (activeLabel && !t.labels.includes(activeLabel)) return false;
      if (!q) return true;
      return (
        formatCleanHandle(t.peerHandle).toLowerCase().includes(q) ||
        t.peerHandle.toLowerCase().includes(q) ||
        (t.autoTag?.toLowerCase().includes(q) ?? false) ||
        t.labels.some((l) => l.toLowerCase().includes(q)) ||
        (t.lastMessage?.body.toLowerCase().includes(q) ?? false) ||
        (t.lastMessage?.subject?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [allThreads, inboxBucketFilter, search, filterMode, activeLabel]);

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
    if (!safetyCodeOpen || !vault || !activeContact?.fingerprint || activeContact.fingerprint === 'PENDING CARD') {
      setSafetyCode('');
      setSafetyCodeLoading(false);
      return;
    }
    let cancelled = false;
    setSafetyCodeLoading(true);
    void deriveMutualSafetyCode(vault.fingerprint, activeContact.fingerprint)
      .then((code) => {
        if (!cancelled) {
          setSafetyCode(code);
          setSafetyCodeLoading(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setSafetyCode('');
          setSafetyCodeLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [safetyCodeOpen, vault, activeContact?.fingerprint]);

  const handleMarkContactVerified = async () => {
    if (!activeContact) return;
    await db.contacts.update(activeContact.id, {
      verified: true,
      trustLevel: 'verified',
      pendingKeyChange: undefined,
    });
    await loadData();
    setSafetyCodeOpen(false);
    onNotify(`Marked ${formatCleanHandle(activeContact.handle)} as verified.`, 'ok');
  };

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

  // Mark incoming messages as read & optionally emit signed read receipts
  useEffect(() => {
    if (!selectedPeerHandle) return;
    const unread = messages.filter(
      (m) => m.peerHandle === selectedPeerHandle && m.direction === 'in' && !m.readAt
    );
    if (unread.length === 0) return;
    const peer = contacts.find((c) => c.handle === selectedPeerHandle);
    void (async () => {
      const now = Date.now();
      await Promise.all(
        unread.map((m) => db.messages.update(m.id, { readAt: now, status: 'read' }))
      );
      if (
        vault &&
        prefs.readReceiptsEnabled !== false &&
        peer?.exchangePublicJwk?.x
      ) {
        for (const m of unread) {
          if (sentReceiptsRef.current.has(m.id)) continue;
          sentReceiptsRef.current.add(m.id);
          try {
            const { envelope } = await sealSenderEnvelope({
              type: 'receipt',
              receiptForMessageId: m.id,
              senderHandle: vault.handle,
              senderFingerprint: vault.fingerprint,
              senderSigningPrivateKey: vault.signingKeyPair.privateKey,
              senderSigningPublicJwk: vault.signingPublicJwk,
              senderKeySuite: vault.keySuite,
              recipientHandle: peer.handle,
              recipientExchangePublicJwk: peer.exchangePublicJwk,
              recipientKeySuite: peer.keySuite,
              threadId: peer.handle,
              body: '',
            });
            if (roomConnectedPeers.length > 0 && sendEnvelopeRef.current) {
              await sendEnvelopeRef.current(envelope);
            } else if (byoEnabled && prefs.byoServer) {
              await pushBlindEnvelope(prefs.byoServer, peer.fingerprint, envelope);
            }
          } catch {
            // Read receipt delivery is best-effort
          }
        }
      }
      await loadData();
    })();
  }, [
    selectedPeerHandle,
    messages,
    contacts,
    vault,
    prefs.readReceiptsEnabled,
    prefs.byoServer,
    byoEnabled,
    roomConnectedPeers.length,
    loadData,
  ]);

  // Open deterministic 64 KB WebRTC file-transfer room for the active peer pair
  useEffect(() => {
    const peerFp = activeContact?.fingerprint;
    if (!vault || !peerFp || peerFp === 'PENDING CARD') {
      driveChannelRef.current?.destroy();
      driveChannelRef.current = null;
      setP2pFilePeers([]);
      return;
    }
    const sorted = [vault.fingerprint, peerFp]
      .map((s) => s.replace(/\s+/g, '').toLowerCase())
      .sort()
      .join('-');
    const pairRoomId = `nw-drv-pair-${sorted}`;
    let channel: DriveP2PChannel | null = null;
    try {
      channel = createDriveP2PChannel(
        pairRoomId,
        {
          strategy: prefs.relayStrategy,
          customRelays: prefs.customRelays,
          turnUrls: prefs.turnUrls,
        },
        {
          onPeersChange: (peers) => setP2pFilePeers(peers),
          onReceiveProgress: (meta, receivedBytes) => {
            setTransfers((prev) => {
              const idx = prev.findIndex((t) => t.id === meta.transferId);
              const next: InboxTransferItem = {
                id: meta.transferId,
                fileName: meta.fileName,
                direction: 'receive',
                transferred: receivedBytes,
                total: meta.totalBytes,
                speedBps: 0,
                status: 'active',
              };
              if (idx === -1) return [next, ...prev.slice(0, 4)];
              const copy = [...prev];
              copy[idx] = { ...copy[idx], ...next };
              return copy;
            });
          },
          onReceiveComplete: (result) => {
            void (async () => {
              try {
                const blob = new Blob([result.buffer], {
                  type: result.meta.mimeType || 'application/octet-stream',
                });
                await saveBlobToEncryptedDrive(result.meta.fileName, result.meta.mimeType, blob);
                setTransfers((prev) =>
                  prev.map((t) =>
                    t.id === result.meta.transferId
                      ? {
                          ...t,
                          transferred: result.meta.totalBytes,
                          status: 'done',
                          verified: result.verified,
                        }
                      : t
                  )
                );
                onNotify(
                  result.verified
                    ? `Received & SHA-256 verified ${result.meta.fileName} into Drive.`
                    : `Received ${result.meta.fileName} (SHA-256 mismatch!).`,
                  result.verified ? 'ok' : 'warn'
                );
              } catch {
                onNotify(`Failed to store received file ${result.meta.fileName}.`, 'err');
              }
            })();
          },
          onError: (msg) => onNotify(msg, 'warn'),
        }
      );
      driveChannelRef.current = channel;
    } catch {
      driveChannelRef.current = null;
    }
    return () => {
      channel?.destroy();
      if (driveChannelRef.current === channel) {
        driveChannelRef.current = null;
      }
      setP2pFilePeers([]);
    };
  }, [vault, activeContact?.fingerprint, prefs.relayStrategy, prefs.customRelays, prefs.turnUrls, onNotify]);

  const handleCopyMyCard = async () => {
    if (!vault) {
      onStartClaimVault();
      return;
    }
    const card: VaultPublicCard = {
      app: 'nWokspace-card',
      version: 2,
      handle: vault.handle,
      keySuite: vault.keySuite,
      signingPublicJwk: vault.signingPublicJwk,
      exchangePublicJwk: vault.exchangePublicJwk,
      fingerprint: vault.fingerprint,
      createdAt: vault.createdAt,
    };
    await copySensitiveText(
      JSON.stringify(card),
      prefs.clipboardClearSeconds ?? 30,
      () => onNotify('Clipboard cleared automatically for security.', 'neutral')
    );
    const secs = prefs.clipboardClearSeconds ?? 30;
    onNotify(
      secs > 0
        ? `Public contact card copied (auto-clears in ${secs}s).`
        : 'Your public contact card was copied to clipboard.',
      'ok'
    );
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
    const parsed = parsePublicCard(cardInput.trim());
    if (!parsed) {
      onNotify('Invalid contact card JSON. Paste a valid Afno contact card.', 'err');
      return;
    }
    const existing = await db.contacts.where('handle').equals(parsed.handle).first();
    if (existing) {
      if (existing.fingerprint !== parsed.fingerprint && existing.fingerprint !== 'PENDING CARD') {
        await db.contacts.update(existing.id, {
          pendingKeyChange: {
            newSigningPublicJwk: parsed.signingPublicJwk,
            newExchangePublicJwk: parsed.exchangePublicJwk,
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
      await db.contacts.update(existing.id, {
        signingPublicJwk: parsed.signingPublicJwk,
        exchangePublicJwk: parsed.exchangePublicJwk,
        keySuite: parsed.keySuite,
        fingerprint: parsed.fingerprint,
        verified: true,
        trustLevel: 'verified',
      });
      setCardInput('');
      setShowAddContact(false);
      setSelectedPeerHandle(existing.handle);
      await loadData();
      onNotify(`Updated verified contact ${existing.handle}.`, 'ok');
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
    setShowAddContact(false);
    setSelectedPeerHandle(record.handle);
    await loadData();
    onNotify(`Added verified peer ${record.handle}.`, 'ok');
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

  const handleSendMessage = async () => {
    if (!vault) {
      onStartClaimVault();
      return;
    }
    if (!activeContact || !draftBody.trim()) return;

    try {
      const outgoingAttachments = draftAttachments.length > 0 ? draftAttachments : undefined;
      const timerSeconds = disappearSeconds > 0 ? disappearSeconds : undefined;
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
        attachments: outgoingAttachments,
        expiresInSeconds: timerSeconds,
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
        attachments: outgoingAttachments,
        timestamp,
        status,
        signatureVerified: true,
        envelopeJson,
        envelopeNonce: nonce,
        expiresInSeconds: timerSeconds,
        expiresAt: timerSeconds ? timestamp + timerSeconds * 1000 : undefined,
        vaultId: getActiveVaultId(),
      };

      await db.messages.put(msg);

      // Stream Drive file attachments over 64 KB WebRTC channel when peer is online
      if (outgoingAttachments && driveChannelRef.current && driveChannelRef.current.peers().length > 0) {
        for (const att of outgoingAttachments) {
          if (att.kind === 'doc') continue;
          void sendAttachmentOverP2P(att);
        }
      }
      removeSecureDraft(`mail-${activeContact.handle}`);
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
      onNotify(toSafeErrorMessage(err, 'Failed to encrypt message.', 'inbox.encrypt'), 'err');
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
              vaultId: getActiveVaultId(),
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
          onNotify(toSafeErrorMessage(err, 'Dropbox sync failed.', 'inbox.dropboxSync'), 'err');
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
        vaultId: getActiveVaultId(),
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
    const [nodes, docs] = await Promise.all([
      safeDbQuery(() => db.driveNodes.toArray(), [], 'inbox.attach.drive'),
      safeDbQuery(() => db.docs.orderBy('updatedAt').reverse().toArray(), [], 'inbox.attach.docs'),
    ]);
    const files = nodes
      .filter((n) => n.type === 'file')
      .sort((a, b) => b.updatedAt - a.updatedAt);
    setDriveFiles(files);
    setWorkspaceDocs(docs);
    setShowAttachModal(true);
  };

  const handleToggleAttach = (node: DriveNode) => {
    setDraftAttachments((prev) => {
      if (prev.some((a) => a.nodeId === node.id)) {
        return prev.filter((a) => a.nodeId !== node.id);
      }
      if (prev.length >= MAX_ATTACHMENTS) {
        onNotify(`Maximum ${MAX_ATTACHMENTS} attachments per message.`, 'warn');
        return prev;
      }
      return [
        ...prev,
        {
          nodeId: node.id,
          name: node.name,
          size: node.size,
          mimeType: node.mimeType,
          sha256: node.sha256,
          kind: 'drive',
        },
      ];
    });
  };

  const handleToggleAttachDoc = (doc: DocRecord) => {
    setDraftAttachments((prev) => {
      if (prev.some((a) => a.nodeId === doc.id)) {
        return prev.filter((a) => a.nodeId !== doc.id);
      }
      if (prev.length >= MAX_ATTACHMENTS) {
        onNotify(`Maximum ${MAX_ATTACHMENTS} attachments per message.`, 'warn');
        return prev;
      }
      return [
        ...prev,
        {
          nodeId: doc.id,
          docId: doc.id,
          name: doc.title || 'Untitled Document',
          size: doc.compactedBytesEstimate || doc.rawBytesEstimate || 0,
          mimeType: 'application/vnd.nwokspace.doc',
          kind: 'doc',
        },
      ];
    });
  };

  const sendAttachmentOverP2P = async (att: MessageAttachmentRef) => {
    const channel = driveChannelRef.current;
    if (!channel || channel.peers().length === 0) {
      onNotify('Peer is offline for direct WebRTC transfer. They must open this thread.', 'warn');
      return;
    }
    const txId = `tx-${randomId(6)}`;
    const controller = new AbortController();
    setTransfers((prev) => [
      {
        id: txId,
        fileName: att.name,
        direction: 'send',
        transferred: 0,
        total: att.size,
        speedBps: 0,
        status: 'active',
        abort: () => controller.abort(),
      },
      ...prev.slice(0, 4),
    ]);
    try {
      const node = await db.driveNodes.get(att.nodeId);
      if (!node || !node.ivB64 || !node.fileKeyB64) {
        throw new Error('Encrypted Drive file not found locally.');
      }
      const cipher = await readEncryptedBlob(node.id, node.storageBackend);
      if (!cipher) throw new Error('Encrypted blob missing from storage.');
      const plaintext = await decryptFileOffThread(
        cipher,
        node.ivB64,
        node.fileKeyB64,
        node.id,
        node.name
      );
      await channel.sendFile(
        node.name,
        node.mimeType,
        plaintext,
        (sentBytes, totalBytes, speedBps) => {
          setTransfers((prev) =>
            prev.map((t) =>
              t.id === txId
                ? { ...t, transferred: sentBytes, total: totalBytes, speedBps }
                : t
            )
          );
        },
        controller.signal
      );
      setTransfers((prev) =>
        prev.map((t) =>
          t.id === txId
            ? { ...t, transferred: t.total, status: 'done', verified: true, abort: undefined }
            : t
        )
      );
      onNotify(`Sent ${node.name} over WebRTC P2P.`, 'ok');
    } catch (err) {
      setTransfers((prev) =>
        prev.map((t) =>
          t.id === txId ? { ...t, status: 'error', abort: undefined } : t
        )
      );
      if (!controller.signal.aborted) {
        onNotify(toSafeErrorMessage(err, 'P2P transfer failed.', 'inbox.p2pTransfer'), 'err');
      }
    }
  };

  const handleOpenOrDownloadAttachment = async (att: MessageAttachmentRef) => {
    if (att.kind === 'doc') {
      const targetId = att.docId ?? att.nodeId;
      if (onOpenDoc) {
        onOpenDoc(targetId);
      } else {
        onNotify(`Open "${att.name}" in Docs to view it.`, 'neutral');
      }
      return;
    }
    await handleDownloadAttachment(att);
  };

  const handleDownloadAttachment = async (att: MessageAttachmentRef) => {
    try {
      const node = await db.driveNodes.get(att.nodeId);
      if (!node || !node.ivB64 || !node.fileKeyB64) {
        onNotify('Referenced Drive file is no longer available locally.', 'warn');
        return;
      }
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

          <MailFilterBar
            bucket={inboxBucketFilter}
            primaryCount={primaryThreadCount}
            requestCount={requestThreadCount}
            onBucketChange={setInboxBucketFilter}
            filterMode={filterMode}
            onFilterModeChange={setFilterMode}
            labels={mailLabels}
            activeLabel={activeLabel}
            onSelectLabel={setActiveLabel}
            onCreateLabel={(label) => {
              if (!mailLabels.includes(label)) {
                onUpdatePrefs?.({ mailLabels: [...mailLabels, label] });
                onNotify(`Created label "${label}".`, 'ok');
              }
            }}
            onDeleteLabel={(label) => {
              onUpdatePrefs?.({ mailLabels: mailLabels.filter((l) => l !== label) });
              if (activeLabel === label) setActiveLabel(null);
            }}
          />
        </div>

        <MailBulkBar
          selectedCount={selectedPeers.length}
          totalCount={threads.length}
          labels={mailLabels}
          onSelectAll={() => setSelectedPeers(threads.map((t) => t.peerHandle))}
          onClearSelection={() => setSelectedPeers([])}
          onBulkMarkRead={(read) => {
            void (async () => {
              const now = Date.now();
              const targets = messages.filter(
                (m) => selectedPeers.includes(m.peerHandle) && m.direction === 'in'
              );
              await Promise.all(
                targets.map((m) =>
                  db.messages.update(m.id, {
                    readAt: read ? now : undefined,
                    status: read ? 'read' : 'delivered',
                  })
                )
              );
              setSelectedPeers([]);
              await loadData();
              onNotify(
                `Marked ${selectedPeers.length} thread${selectedPeers.length === 1 ? '' : 's'} as ${read ? 'read' : 'unread'}.`,
                'ok'
              );
            })();
          }}
          onBulkStar={() => {
            void (async () => {
              const updates = selectedPeers
                .map((peer) => messages.filter((m) => m.peerHandle === peer).slice(-1)[0])
                .filter((m): m is InboxMessage => Boolean(m));
              await Promise.all(
                updates.map((m) => db.messages.update(m.id, { starred: !m.starred }))
              );
              setSelectedPeers([]);
              await loadData();
              onNotify(`Toggled star on ${updates.length} thread(s).`, 'ok');
            })();
          }}
          onBulkApplyLabel={(label) => {
            void (async () => {
              const targets = messages.filter((m) => selectedPeers.includes(m.peerHandle));
              await Promise.all(
                targets.map((m) => {
                  const next = Array.from(new Set([...(m.labels ?? []), label]));
                  return db.messages.update(m.id, { labels: next });
                })
              );
              setSelectedPeers([]);
              await loadData();
              onNotify(`Applied label "${label}" to selected threads.`, 'ok');
            })();
          }}
          onBulkTrash={() => {
            void (async () => {
              let moved = 0;
              for (const peer of selectedPeers) {
                const threadMsgs = messages.filter((m) => m.peerHandle === peer);
                if (threadMsgs.length > 0) {
                  await moveThreadToTrash(peer, threadMsgs);
                  moved += 1;
                }
              }
              setSelectedPeers([]);
              await loadData();
              onTrashChanged();
              onNotify(`Moved ${moved} thread${moved === 1 ? '' : 's'} to Trash.`, 'neutral');
            })();
          }}
        />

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
                    <Copy className="h-3.5 w-3.5" strokeWidth={1.5} />
                    Copy My Card
                  </Button>
                </div>
              }
            />
          ) : (
            threads.map((t) => {
              const active = t.peerHandle === selectedPeerHandle;
              const checked = selectedPeers.includes(t.peerHandle);
              return (
                <div
                  key={t.peerHandle}
                  className="group flex w-full items-start gap-1.5 rounded-[6px] px-2 py-2 transition-colors"
                  style={{
                    minHeight: 'var(--row-height)',
                    backgroundColor: active ? 'var(--bg-active)' : checked ? 'var(--accent-subtle)' : 'transparent',
                    boxShadow: active ? 'inset 0 1px 0 var(--sheen-top)' : 'none',
                  }}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    aria-label={`Select thread with ${formatCleanHandle(t.peerHandle)}`}
                    onChange={(e) => {
                      e.stopPropagation();
                      setSelectedPeers((prev) =>
                        prev.includes(t.peerHandle)
                          ? prev.filter((p) => p !== t.peerHandle)
                          : [...prev, t.peerHandle]
                      );
                    }}
                    className={`mt-1 h-4 w-4 shrink-0 cursor-pointer rounded-[3px] transition-opacity sm:h-3.5 sm:w-3.5 ${
                      checked || selectedPeers.length > 0 ? 'opacity-100' : 'opacity-70 sm:opacity-40 sm:group-hover:opacity-100'
                    }`}
                  />
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedPeerHandle(t.peerHandle);
                      setMobileShowList(false);
                    }}
                    className="flex min-w-0 flex-1 flex-col justify-center text-left"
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
                          {formatCleanHandle(t.peerHandle)}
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
                    <div
                      className="font-mono-tabular mt-0.5 flex flex-wrap items-center gap-1.5 pl-[18px] text-[10px]"
                      style={{ color: 'var(--text-faint)' }}
                    >
                      <span>{t.protocolLabel}</span>
                      {t.autoTag && (
                        <>
                          <span>·</span>
                          <span style={{ color: 'var(--accent)' }}>+{t.autoTag}</span>
                        </>
                      )}
                      {t.labels.map((label) => (
                        <span
                          key={label}
                          className="rounded-[3px] px-1 py-px text-[9.5px]"
                          style={{
                            backgroundColor: 'var(--bg-surface)',
                            color: 'var(--text-muted)',
                            border: '1px solid var(--border-hairline)',
                          }}
                        >
                          {label}
                        </span>
                      ))}
                    </div>
                  </button>
                </div>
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
            <Copy className="h-3 w-3" strokeWidth={1.5} />
            My Card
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
        className={`${
          mobileShowList ? 'hidden' : 'nw-mobile-slide-in flex'
        } md:flex min-w-0 flex-1 flex-col`}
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
              className="flex items-center justify-between gap-2 border-b px-3 py-2.5 sm:gap-3 sm:px-5 sm:py-3"
              style={{ borderColor: 'var(--border-hairline)' }}
            >
              <div className="flex min-w-0 items-center gap-1.5 sm:gap-2.5">
                <IconButton
                  size="sm"
                  className="min-w-[44px] md:hidden shrink-0"
                  onClick={() => setMobileShowList(true)}
                  aria-label="Back to threads"
                  title="Back to threads"
                >
                  <ArrowLeft className="h-4 w-4" strokeWidth={1.5} />
                </IconButton>
                <div className="min-w-0">
                  <p className="font-mono-tabular truncate text-[13px] font-medium">
                    {formatCleanHandle(selectedPeerHandle)}
                  </p>
                  <MetaLine
                    mono
                    className="mt-0.5"
                    items={[
                      activeContact?.fingerprint ? activeContact.fingerprint.slice(0, 18) + '…' : 'Unverified peer',
                      roomConnectedPeers.length > 0
                        ? `${roomConnectedPeers.length} live P2P`
                        : 'Async outbox',
                      (() => {
                        const lastMsg = activeThreadMessages[activeThreadMessages.length - 1];
                        return lastMsg?.protocol === 'smtp' ? 'smtp · Zero-Access' : 'nostr · E2EE';
                      })(),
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
                {vault && activeContact && activeContact.fingerprint && activeContact.fingerprint !== 'PENDING CARD' && (
                  <Button
                    variant="secondary"
                    size="xs"
                    onClick={() => setSafetyCodeOpen(true)}
                  >
                    <ShieldCheck className="h-3 w-3" strokeWidth={1.5} />
                    Safety Code
                  </Button>
                )}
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

            {transfers.length > 0 && (
              <div
                className="border-b px-4 py-2 space-y-1.5"
                style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-rail)' }}
              >
                {transfers.map((tx) => {
                  const pct = tx.total > 0 ? Math.min(100, Math.round((tx.transferred / tx.total) * 100)) : 0;
                  return (
                    <div key={tx.id} className="flex items-center gap-3 text-[11px]">
                      <HardDrive className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} style={{ color: 'var(--text-faint)' }} />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate font-medium" style={{ color: 'var(--text-primary)' }}>
                            {tx.direction === 'send' ? 'Sending' : 'Receiving'} {tx.fileName}
                          </span>
                          <span className="font-mono-tabular shrink-0" style={{ color: tx.status === 'error' ? 'var(--semantic-err)' : tx.status === 'done' ? 'var(--semantic-ok)' : 'var(--text-faint)' }}>
                            {tx.status === 'done' ? (
                              <span className="inline-flex items-center gap-1">
                                <ShieldCheck className="h-3 w-3" strokeWidth={1.5} />
                                {tx.verified ? 'SHA-256 ok' : 'Checksum mismatch'}
                              </span>
                            ) : tx.status === 'error' ? (
                              'Failed'
                            ) : (
                              `${pct}%${tx.speedBps > 0 ? ` · ${formatBytes(tx.speedBps)}/s` : ''}`
                            )}
                          </span>
                        </div>
                        <div className="mt-1 h-1 w-full overflow-hidden rounded-full" style={{ backgroundColor: 'var(--bg-subtle)' }}>
                          <div
                            className="h-full transition-all"
                            style={{
                              width: `${pct}%`,
                              backgroundColor: tx.status === 'error' ? 'var(--semantic-err)' : tx.status === 'done' ? 'var(--semantic-ok)' : 'var(--accent)',
                            }}
                          />
                        </div>
                      </div>
                      {tx.status === 'active' && tx.abort ? (
                        <IconButton size="xs" aria-label="Cancel transfer" onClick={tx.abort}>
                          <X className="h-3 w-3" strokeWidth={1.5} />
                        </IconButton>
                      ) : (
                        <IconButton
                          size="xs"
                          aria-label="Dismiss transfer"
                          onClick={() => setTransfers((prev) => prev.filter((item) => item.id !== tx.id))}
                        >
                          <X className="h-3 w-3" strokeWidth={1.5} />
                        </IconButton>
                      )}
                    </div>
                  );
                })}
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
                    className={`max-w-[90%] sm:max-w-[540px] rounded-[6px] p-3.5 sm:p-4 ${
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
                        {msg.attachments.map((att) => {
                          const isDoc = att.kind === 'doc';
                          return (
                            <button
                              key={att.nodeId}
                              type="button"
                              onClick={() => void handleOpenOrDownloadAttachment(att)}
                              title={isDoc ? `Open document "${att.name}"` : `Decrypt & download ${att.name}`}
                              className="inline-flex max-w-full items-center gap-1.5 rounded-[6px] border px-2 py-1 text-[11px] transition-colors hover:border-[var(--border-strong)]"
                              style={{
                                borderColor: 'var(--border-hairline)',
                                backgroundColor: 'var(--bg-canvas)',
                                color: 'var(--text-secondary)',
                              }}
                            >
                              {isDoc ? (
                                <FileText className="h-3 w-3 shrink-0" strokeWidth={1.5} style={{ color: 'var(--accent)' }} />
                              ) : (
                                <HardDrive className="h-3 w-3 shrink-0" strokeWidth={1.5} style={{ color: 'var(--text-faint)' }} />
                              )}
                              <span className="truncate max-w-[180px]">{att.name}</span>
                              <span className="font-mono-tabular shrink-0" style={{ color: 'var(--text-faint)' }}>
                                {isDoc ? 'Doc' : formatBytes(att.size)}
                              </span>
                            </button>
                          );
                        })}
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
                        {msg.expiresAt && (
                          <>
                            <span>·</span>
                            <span className="inline-flex items-center gap-1" style={{ color: 'var(--semantic-warn)' }}>
                              <Clock className="h-3 w-3" strokeWidth={1.5} />
                              {formatRemaining(msg.expiresAt, nowTick)}
                            </span>
                          </>
                        )}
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
                          onClick={() => setConvertState({ open: true, mode: 'task', message: msg })}
                          title="Create Board Task from message"
                          aria-label="Create Board Task"
                          className="inline-flex items-center gap-1 opacity-70 transition-opacity hover:opacity-100"
                        >
                          <Columns3 className="h-3 w-3" strokeWidth={1.5} />
                        </button>
                        <button
                          type="button"
                          onClick={() => setConvertState({ open: true, mode: 'event', message: msg })}
                          title="Schedule Calendar Event from message"
                          aria-label="Schedule Calendar Event"
                          className="inline-flex items-center gap-1 opacity-70 transition-opacity hover:opacity-100"
                        >
                          <Calendar className="h-3 w-3" strokeWidth={1.5} />
                        </button>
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
                          {att.kind === 'doc' ? (
                            <FileText className="h-3 w-3 shrink-0" strokeWidth={1.5} style={{ color: 'var(--accent)' }} />
                          ) : (
                            <HardDrive className="h-3 w-3 shrink-0" strokeWidth={1.5} style={{ color: 'var(--text-faint)' }} />
                          )}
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
                      {draftEstimatedBytes > ENVELOPE_WARN_BYTES && (
                        <span
                          className="font-mono-tabular inline-flex items-center gap-1"
                          style={{ color: 'var(--semantic-warn)' }}
                          title="Large envelopes may fail on some Nostr/MQTT relays"
                        >
                          <AlertTriangle className="h-3 w-3" strokeWidth={1.5} />
                          {formatBytes(draftEstimatedBytes)} (&gt;64 KB)
                        </span>
                      )}
                      <select
                        aria-label="Disappearing message timer"
                        value={disappearSeconds}
                        onChange={(e) => setDisappearSeconds(Number(e.target.value))}
                        className="h-[28px] rounded-[6px] border bg-transparent px-1.5 text-[11px] outline-none"
                        style={{
                          borderColor: disappearSeconds > 0 ? 'var(--semantic-warn)' : 'var(--border-hairline)',
                          color: disappearSeconds > 0 ? 'var(--semantic-warn)' : 'var(--text-muted)',
                        }}
                      >
                        {DISAPPEAR_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value} style={{ backgroundColor: 'var(--bg-canvas)' }}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                      <IconButton
                        size="sm"
                        onClick={() => setInlineCaptureMode('photo')}
                        title="Capture encrypted photo"
                        aria-label="Capture photo"
                      >
                        <Camera className="h-3.5 w-3.5" strokeWidth={1.5} />
                      </IconButton>
                      <IconButton
                        size="sm"
                        onClick={() => setInlineCaptureMode('voice')}
                        title="Record voice memo"
                        aria-label="Record voice memo"
                      >
                        <Mic className="h-3.5 w-3.5" strokeWidth={1.5} />
                      </IconButton>
                      <IconButton
                        size="sm"
                        onClick={() => void handleOpenAttachModal()}
                        title={`Attach Drive files or Docs (${draftAttachments.length}/${MAX_ATTACHMENTS})${p2pFilePeers.length > 0 ? ' · P2P live' : ''}`}
                        aria-label="Attach files or documents"
                      >
                        <Paperclip className="h-3.5 w-3.5" strokeWidth={1.5} />
                      </IconButton>
                      <Button
                        variant="accent"
                        size="sm"
                        disabled={!draftBody.trim() || !activeContact}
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

      {/* Right Inspector (Docked lg+ · Slide-over drawer <1024px) */}
      <AdaptiveInspector
        open={Boolean(prefs.inspectorOpen && activeContact)}
        onClose={() => onUpdatePrefs?.({ inspectorOpen: false })}
        title="Cryptographic details"
        widthClass="w-[280px]"
      >
        {activeContact && (
          <div className="p-4">
            <p className="text-[12px] font-medium" style={{ color: 'var(--text-primary)' }}>
              Cryptographic details
            </p>
            <dl className="mt-4 divide-y text-xs" style={{ borderColor: 'var(--border-hairline)' }}>
              <div className="py-2.5 first:pt-0">
                <dt style={{ color: 'var(--text-faint)' }}>Peer handle</dt>
                <dd className="font-mono-tabular mt-0.5 break-all">{formatCleanHandle(activeContact.handle)}</dd>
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
          </div>
        )}
      </AdaptiveInspector>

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
            Paste the JSON contact card copied from another Afno device&apos;s Identity Vault or Inbox.
          </p>
          <Textarea
            rows={5}
            mono
            value={cardInput}
            onChange={(e) => setCardInput(e.target.value)}
            placeholder='{"app":"nWokspace-card","version":2,"handle":"jordan@afno.me",...}'
            className="mt-4"
          />
          <div className="mt-5 flex justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => setShowAddContact(false)}>
              Cancel
            </Button>
            <Button variant="primary" size="sm" onClick={() => void handleAddContact()}>
              Verify & Add Peer
            </Button>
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
      {/* Attach Files & Docs Modal */}
      <ModalFrame
        open={showAttachModal}
        onClose={() => setShowAttachModal(false)}
        ariaLabel="Attach Drive files or documents"
        maxWidthClass="max-w-md"
      >
        <div className="p-5">
          <div className="flex items-center justify-between">
            <h3 className="text-[13.5px] font-semibold">Attach Files &amp; Docs</h3>
            <IconButton size="xs" onClick={() => setShowAttachModal(false)} aria-label="Close">
              <X className="h-4 w-4" strokeWidth={1.5} />
            </IconButton>
          </div>
          <p className="mt-1 text-xs" style={{ color: 'var(--text-muted)' }}>
            Up to {MAX_ATTACHMENTS} attachments per message · Linked by reference so relay envelopes stay lean (&lt;64 KB).
          </p>
          <SegmentedControl
            fullWidth
            className="mt-3"
            ariaLabel="Attachment source"
            value={attachTab}
            onChange={setAttachTab}
            options={[
              { value: 'drive', label: `Drive Files (${driveFiles.length})` },
              { value: 'docs', label: `Documents (${workspaceDocs.length})` },
            ]}
          />
          <div className="mt-3 max-h-64 space-y-1 overflow-y-auto">
            {attachTab === 'drive' ? (
              driveFiles.length === 0 ? (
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
                        <HardDrive className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} style={{ color: 'var(--text-faint)' }} />
                        <span className="truncate" style={{ color: 'var(--text-primary)' }}>
                          {file.name}
                        </span>
                      </span>
                      <span className="font-mono-tabular shrink-0 text-[11px]" style={{ color: selected ? 'var(--accent)' : 'var(--text-faint)' }}>
                        {selected ? 'Attached' : formatBytes(file.size)}
                      </span>
                    </button>
                  );
                })
              )
            ) : workspaceDocs.length === 0 ? (
              <p className="py-8 text-center text-xs" style={{ color: 'var(--text-faint)' }}>
                No documents yet. Create a document in Docs first.
              </p>
            ) : (
              workspaceDocs.map((doc) => {
                const selected = draftAttachments.some((a) => a.nodeId === doc.id);
                return (
                  <button
                    key={doc.id}
                    type="button"
                    onClick={() => handleToggleAttachDoc(doc)}
                    className="flex w-full items-center justify-between gap-2.5 rounded-[6px] border px-3 py-2 text-left text-xs transition-colors"
                    style={{
                      borderColor: selected ? 'var(--accent)' : 'var(--border-hairline)',
                      backgroundColor: selected ? 'var(--bg-active)' : 'transparent',
                    }}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <FileText className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} style={{ color: selected ? 'var(--accent)' : 'var(--text-faint)' }} />
                      <span className="truncate" style={{ color: 'var(--text-primary)' }}>
                        {doc.title || 'Untitled Document'}
                      </span>
                    </span>
                    <span className="font-mono-tabular shrink-0 text-[11px]" style={{ color: selected ? 'var(--accent)' : 'var(--text-faint)' }}>
                      {selected ? 'Attached' : formatRelativeTime(doc.updatedAt)}
                    </span>
                  </button>
                );
              })
            )}
          </div>
          <div className="mt-4 flex items-center justify-between gap-2">
            <span className="font-mono-tabular text-[11px]" style={{ color: 'var(--text-faint)' }}>
              {draftAttachments.length} / {MAX_ATTACHMENTS} attached
            </span>
            <Button variant="primary" size="sm" onClick={() => setShowAttachModal(false)}>
              Done{draftAttachments.length > 0 ? ` (${draftAttachments.length})` : ''}
            </Button>
          </div>
        </div>
      </ModalFrame>

      <InlineCaptureModal
        open={inlineCaptureMode !== null}
        mode={inlineCaptureMode ?? 'photo'}
        onClose={() => setInlineCaptureMode(null)}
        onCaptured={(node) => {
          handleToggleAttach(node);
        }}
        onNotify={(msg, tone) => onNotify(msg, tone)}
      />

      {/* Mutual Safety Code Verification Modal */}
      <ModalFrame
        open={safetyCodeOpen}
        onClose={() => setSafetyCodeOpen(false)}
        ariaLabel="Verify mutual safety code"
        maxWidthClass="max-w-md"
      >
        <div className="p-5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <ShieldCheck className="h-4 w-4" strokeWidth={1.5} style={{ color: 'var(--semantic-ok)' }} />
              <h3 className="text-[13.5px] font-semibold">Mutual Safety Code</h3>
            </div>
            <IconButton size="xs" onClick={() => setSafetyCodeOpen(false)} aria-label="Close">
              <X className="h-4 w-4" strokeWidth={1.5} />
            </IconButton>
          </div>
          <p className="mt-1.5 text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
            Compare these 32 digits with{' '}
            <span className="font-mono-tabular" style={{ color: 'var(--text-primary)' }}>
              {activeContact ? formatCleanHandle(activeContact.handle) : ''}
            </span>{' '}
            on another channel. Matching digits confirm no relay swapped your public keys.
          </p>
          <div
            className="nw-card-subtle mt-4 rounded-[6px] border p-4 text-center"
            style={{ borderColor: 'var(--border-hairline)' }}
          >
            {safetyCodeLoading ? (
              <p className="text-xs" style={{ color: 'var(--text-faint)' }}>
                Computing SHA-256 fingerprint pair…
              </p>
            ) : safetyCode ? (
              <p
                className="font-mono-tabular select-all text-[17px] font-medium leading-8 tracking-widest"
                style={{ color: 'var(--text-primary)' }}
              >
                {safetyCode}
              </p>
            ) : (
              <p className="text-xs" style={{ color: 'var(--text-faint)' }}>
                Both vaults need active key fingerprints to derive a safety code.
              </p>
            )}
          </div>
          {vault && activeContact && (
            <dl className="mt-3 space-y-1.5 text-[11px]" style={{ color: 'var(--text-faint)' }}>
              <div className="flex justify-between gap-3">
                <dt>You ({formatCleanHandle(vault.handle)})</dt>
                <dd className="font-mono-tabular truncate">{vault.fingerprint.slice(0, 18)}…</dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt>{formatCleanHandle(activeContact.handle)}</dt>
                <dd className="font-mono-tabular truncate">{activeContact.fingerprint.slice(0, 18)}…</dd>
              </div>
            </dl>
          )}
          <div className="mt-5 flex items-center justify-between gap-2">
            <Button
              variant="secondary"
              size="sm"
              disabled={!safetyCode}
              onClick={() => {
                if (!safetyCode) return;
                void navigator.clipboard.writeText(safetyCode);
                onNotify('Safety code copied.', 'ok');
              }}
            >
              <Copy className="h-3.5 w-3.5" strokeWidth={1.5} />
              Copy Digits
            </Button>
            <div className="flex items-center gap-2">
              <Button variant="ghost" size="sm" onClick={() => setSafetyCodeOpen(false)}>
                Close
              </Button>
              {activeContact && (
                <Button variant="primary" size="sm" onClick={() => void handleMarkContactVerified()}>
                  <Check className="h-3.5 w-3.5" strokeWidth={1.5} />
                  {activeContact.verified ? 'Verified' : 'Mark Verified'}
                </Button>
              )}
            </div>
          </div>
        </div>
      </ModalFrame>
      <ConvertMessageModal
        open={convertState.open}
        mode={convertState.mode}
        message={convertState.message}
        onClose={() => setConvertState((prev) => ({ ...prev, open: false }))}
        onConverted={(kind, title) => {
          onNotify(
            kind === 'task'
              ? `Created Board task "${title}".`
              : `Scheduled Calendar event "${title}".`,
            'ok'
          );
        }}
      />
    </div>
  );
};
