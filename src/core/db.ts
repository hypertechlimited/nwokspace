/**
 * @file db.ts
 * @description Dexie.js v4.4 local-first IndexedDB database for nWokspace.
 * Handles structured metadata, indexes, Harness preferences (defaulting to
 * Light #FFFFFF + Comfortable 44px + Nostr), and persistent storage helpers.
 * Raw large binary files are routed to OPFS when supported, with driveBlobs
 * acting as a seamless IndexedDB fallback.
 */

import Dexie, { type Table } from 'dexie';
import type {
  ClipboardEntryRecord,
  ContactRecord,
  DeviceSubkey,
  DocRecord,
  DocUpdateRecord,
  DriveBlobFallback,
  DriveNode,
  HarnessPrefs,
  InboxMessage,
  LinkedFolderRecord,
  SeenNonceRecord,
  TrashRecord,
  VaultRecord,
} from './types';

export const DEFAULT_HARNESS_PREFS: HarnessPrefs = {
  id: 'default',
  theme: 'dark',
  accent: 'indigo',
  density: 'comfortable',
  fontScale: 13,
  railCollapsed: false,
  inspectorOpen: true,
  listPaneWidth: 296,
  autoLockMinutes: 15,
  relayStrategy: 'nostr',
  customRelays: [],
  turnUrls: [],
  powDifficulty: 3, // Leading hex zeros for crisp responsive anti-squatting PoW
  defaultDomain: 'nwokspace.local',
  byoServer: {
    enabled: false,
    baseUrl: '',
    apiToken: '',
    autoPullDropbox: false,
  },
  driveViewMode: 'list',
  clipboardClearSeconds: 30,
  typewriterMode: false,
  notificationsEnabled: false,
  clipboardHistoryLimit: 40,
  updatedAt: Date.now(),
};

export class NWokspaceDB extends Dexie {
  prefs!: Table<HarnessPrefs, string>;
  vault!: Table<VaultRecord, string>;
  devices!: Table<DeviceSubkey, string>;
  contacts!: Table<ContactRecord, string>;
  messages!: Table<InboxMessage, string>;
  seenNonces!: Table<SeenNonceRecord, string>;
  docs!: Table<DocRecord, string>;
  docUpdates!: Table<DocUpdateRecord, number>;
  driveNodes!: Table<DriveNode, string>;
  driveBlobs!: Table<DriveBlobFallback, string>;
  trash!: Table<TrashRecord, string>;
  linkedFolders!: Table<LinkedFolderRecord, string>;
  clipboardHistory!: Table<ClipboardEntryRecord, string>;

  constructor() {
    super('nwokspace_v2');
    this.version(1).stores({
      prefs: 'id',
      vault: 'id, handle',
      devices: 'id, createdAt, revokedAt',
      contacts: 'id, handle, fingerprint',
      messages: 'id, threadId, peerHandle, timestamp, status',
      seenNonces: 'nonce, seenAt',
      docs: 'id, roomId, updatedAt',
      driveNodes: 'id, parentId, type, name, updatedAt',
      driveBlobs: 'nodeId',
    });

    // Version 2: lean Dexie CRDT persistence + Contacts directory indexes (non-destructive)
    this.version(2)
      .stores({
        prefs: 'id',
        vault: 'id, handle',
        devices: 'id, createdAt, revokedAt',
        contacts: 'id, handle, fingerprint, pinned, trustLevel',
        messages: 'id, threadId, peerHandle, timestamp, status',
        seenNonces: 'nonce, seenAt',
        docs: 'id, roomId, updatedAt',
        docUpdates: '++id, docId, createdAt',
        driveNodes: 'id, parentId, type, name, updatedAt',
        driveBlobs: 'nodeId',
      })
      .upgrade(async (tx) => {
        await tx
          .table('contacts')
          .toCollection()
          .modify((c: ContactRecord) => {
            if (!c.trustLevel) {
              c.trustLevel = c.verified ? 'verified' : 'unverified';
            }
            if (typeof c.pinned !== 'boolean') c.pinned = false;
            if (!Array.isArray(c.tags)) c.tags = [];
            if (!Array.isArray(c.previousFingerprints)) c.previousFingerprints = [];
          });
      });

    // Version 3: index addedAt on contacts for ordered Inbox loading
    this.version(3).stores({
      prefs: 'id',
      vault: 'id, handle',
      devices: 'id, createdAt, revokedAt',
      contacts: 'id, handle, fingerprint, pinned, trustLevel, addedAt',
      messages: 'id, threadId, peerHandle, timestamp, status',
      seenNonces: 'nonce, seenAt',
      docs: 'id, roomId, updatedAt',
      docUpdates: '++id, docId, createdAt',
      driveNodes: 'id, parentId, type, name, updatedAt',
      driveBlobs: 'nodeId',
    });

    // Version 4: 30-day recoverable Trash store (non-destructive)
    this.version(4).stores({
      prefs: 'id',
      vault: 'id, handle',
      devices: 'id, createdAt, revokedAt',
      contacts: 'id, handle, fingerprint, pinned, trustLevel, addedAt',
      messages: 'id, threadId, peerHandle, timestamp, status',
      seenNonces: 'nonce, seenAt',
      docs: 'id, roomId, updatedAt',
      docUpdates: '++id, docId, createdAt',
      driveNodes: 'id, parentId, type, name, updatedAt',
      driveBlobs: 'nodeId',
      trash: 'id, itemType, deletedAt, expiresAt',
    });

    // Version 5: Mounted local disk folders (File System Access handles) & clipboard history
    this.version(5).stores({
      prefs: 'id',
      vault: 'id, handle',
      devices: 'id, createdAt, revokedAt',
      contacts: 'id, handle, fingerprint, pinned, trustLevel, addedAt',
      messages: 'id, threadId, peerHandle, timestamp, status',
      seenNonces: 'nonce, seenAt',
      docs: 'id, roomId, updatedAt',
      docUpdates: '++id, docId, createdAt',
      driveNodes: 'id, parentId, type, name, updatedAt',
      driveBlobs: 'nodeId',
      trash: 'id, itemType, deletedAt, expiresAt',
      linkedFolders: 'id, label, lastAccessedAt',
      clipboardHistory: 'id, pinned, createdAt',
    });

    // Version 6: card imports are not identity verification without an
    // out-of-band safety-number check. Downgrade legacy auto-trusted cards;
    // explicitly trusted key rotations retain their previous fingerprint trail.
    this.version(6)
      .stores({
        prefs: 'id',
        vault: 'id, handle',
        devices: 'id, createdAt, revokedAt',
        contacts: 'id, handle, fingerprint, pinned, trustLevel, addedAt',
        messages: 'id, threadId, peerHandle, timestamp, status',
        seenNonces: 'nonce, seenAt',
        docs: 'id, roomId, updatedAt',
        docUpdates: '++id, docId, createdAt',
        driveNodes: 'id, parentId, type, name, updatedAt',
        driveBlobs: 'nodeId',
        trash: 'id, itemType, deletedAt, expiresAt',
        linkedFolders: 'id, label, lastAccessedAt',
        clipboardHistory: 'id, pinned, createdAt',
      })
      .upgrade(async (tx) => {
        await tx
          .table('contacts')
          .toCollection()
          .modify((contact: ContactRecord) => {
            const hasPriorTrustedKey = (contact.previousFingerprints?.length ?? 0) > 0;
            if (
              contact.verified &&
              !contact.pendingKeyChange &&
              !hasPriorTrustedKey &&
              contact.fingerprint !== 'PENDING CARD'
            ) {
              contact.verified = false;
              contact.trustLevel = 'unverified';
            } else if (!contact.trustLevel) {
              contact.trustLevel = contact.verified ? 'verified' : 'unverified';
            }
          });
      });

    // Version 7: a v3 signed card binds the exchange key to the signing identity.
    // Legacy trusted cards lack this binding and must be re-imported before sends.
    this.version(7)
      .stores({
        prefs: 'id',
        vault: 'id, handle',
        devices: 'id, createdAt, revokedAt',
        contacts: 'id, handle, fingerprint, pinned, trustLevel, addedAt',
        messages: 'id, threadId, peerHandle, timestamp, status',
        seenNonces: 'nonce, seenAt',
        docs: 'id, roomId, updatedAt',
        docUpdates: '++id, docId, createdAt',
        driveNodes: 'id, parentId, type, name, updatedAt',
        driveBlobs: 'nodeId',
        trash: 'id, itemType, deletedAt, expiresAt',
        linkedFolders: 'id, label, lastAccessedAt',
        clipboardHistory: 'id, pinned, createdAt',
      })
      .upgrade(async (tx) => {
        await tx
          .table('contacts')
          .toCollection()
          .modify((contact: ContactRecord) => {
            if (!contact.keyBindingSignatureB64) {
              contact.verified = false;
              contact.trustLevel = contact.pendingKeyChange ? 'changed' : 'unverified';
            }
          });
      });
  }
}

export const db = new NWokspaceDB();

/** Requests persistent browser storage so vaults are shielded from idle eviction. */
export async function requestPersistentStorage(): Promise<{
  persisted: boolean;
  usageBytes: number;
  quotaBytes: number;
}> {
  let persisted = false;
  let usageBytes = 0;
  let quotaBytes = 0;

  try {
    if (navigator.storage?.persisted) {
      persisted = await navigator.storage.persisted();
      if (!persisted && navigator.storage?.persist) {
        persisted = await navigator.storage.persist();
      }
    }
    if (navigator.storage?.estimate) {
      const est = await navigator.storage.estimate();
      usageBytes = est.usage ?? 0;
      quotaBytes = est.quota ?? 0;
    }
  } catch {
    // Storage API may be limited inside private browsing or nested iframes
  }

  return { persisted, usageBytes, quotaBytes };
}

export async function getStorageStatus(): Promise<{
  persisted: boolean;
  usageBytes: number;
  quotaBytes: number;
  opfsAvailable: boolean;
}> {
  let persisted = false;
  let usageBytes = 0;
  let quotaBytes = 0;
  let opfsAvailable = false;

  try {
    if (navigator.storage?.persisted) {
      persisted = await navigator.storage.persisted();
    }
    if (navigator.storage?.estimate) {
      const est = await navigator.storage.estimate();
      usageBytes = est.usage ?? 0;
      quotaBytes = est.quota ?? 0;
    }
    if (typeof navigator.storage?.getDirectory === 'function') {
      opfsAvailable = true;
    }
  } catch {
    // Safe fallback
  }

  return { persisted, usageBytes, quotaBytes, opfsAvailable };
}

/** Loads persisted Harness preferences or initializes defaults on first launch. */
export async function loadHarnessPrefs(): Promise<HarnessPrefs> {
  const existing = await db.prefs.get('default');
  if (existing) return existing;
  const fresh: HarnessPrefs = { ...DEFAULT_HARNESS_PREFS, updatedAt: Date.now() };
  await db.prefs.put(fresh);
  return fresh;
}

export async function saveHarnessPrefs(patch: Partial<HarnessPrefs>): Promise<HarnessPrefs> {
  const current = await loadHarnessPrefs();
  const next: HarnessPrefs = {
    ...current,
    ...patch,
    id: 'default',
    updatedAt: Date.now(),
  };
  await db.prefs.put(next);
  return next;
}

/** Seeds clean initial workspace artifacts when entering empty workspace first time. */
export async function ensureStarterWorkspaceData(): Promise<void> {
  const [docCount, folderCount] = await Promise.all([db.docs.count(), db.driveNodes.count()]);
  const now = Date.now();

  if (docCount === 0) {
    const welcomeDoc: DocRecord = {
      id: 'doc-welcome',
      title: 'Welcome to nWokspace',
      roomId: 'nw-doc-welcome-v2',
      epoch: 1,
      epochKeyB64: 'c2VlZC1lcG9jaC1rZXktbG9jYWwtdjItb25seQ==',
      collaborators: [
        {
          handle: 'Local Workspace',
          fingerprint: 'LOCAL DRAFT',
          role: 'owner',
          addedAt: now,
        },
      ],
      createdAt: now,
      updatedAt: now,
      rawBytesEstimate: 420,
      compactedBytesEstimate: 420,
      updateCountSinceCompact: 0,
      previewText: 'Local-first workspace backed by IndexedDB, Yjs CRDTs, and peer-to-peer transport.',
    };
    await db.docs.put(welcomeDoc);
  }

  if (folderCount === 0) {
    await db.driveNodes.bulkPut([
      {
        id: 'folder-vault',
        parentId: null,
        type: 'folder',
        name: 'Vault Backups',
        mimeType: 'inode/directory',
        size: 0,
        sha256: '',
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'folder-shared',
        parentId: null,
        type: 'folder',
        name: 'Shared Transfers',
        mimeType: 'inode/directory',
        size: 0,
        sha256: '',
        createdAt: now,
        updatedAt: now,
      },
    ]);
  }
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const idx = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const val = bytes / Math.pow(1024, idx);
  return `${val >= 100 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

export function formatRelativeTime(ts: number): string {
  const diff = Date.now() - ts;
  if (diff < 60_000) return 'Just now';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

/** Atomically records a message nonce and prunes the bounded replay registry. */
export async function recordAndCheckReplayNonce(nonce: string): Promise<boolean> {
  if (typeof nonce !== 'string' || nonce.length < 16 || nonce.length > 256) {
    throw new Error('Invalid replay nonce.');
  }
  return db.transaction('rw', db.seenNonces, async () => {
    const existing = await db.seenNonces.get(nonce);
    if (existing) return true;
    await db.seenNonces.add({ nonce, seenAt: Date.now() });
    const total = await db.seenNonces.count();
    if (total > 2000) {
      const oldest = await db.seenNonces.orderBy('seenAt').limit(total - 1800).primaryKeys();
      await db.seenNonces.bulkDelete(oldest);
    }
    return false;
  });
}
