/**
 * @file db.ts
 * @description Dexie.js local-first IndexedDB database for Afno Workspace.
 * Handles structured metadata, multi-vault indexes, preferences, and storage helpers.
 * Raw large binary files are routed to OPFS when supported, with driveBlobs
 * acting as an IndexedDB fallback.
 */

import Dexie, { type Table } from 'dexie';
import type {
  ActivityAuditRecord,
  BoardRecord,
  CalendarEventRecord,
  ClipboardEntryRecord,
  ContactRecord,
  CustomDomainRecord,
  DeviceSubkey,
  DocCommentRecord,
  DocRecord,
  DocUpdateRecord,
  DriveBlobFallback,
  DriveNode,
  HarnessPrefs,
  HarnessRunRecord,
  IdentityAliasRecord,
  InboxMessage,
  LinkedFolderRecord,
  McpServerRecord,
  PhotoAlbumRecord,
  PhotoMetaRecord,
  SeenNonceRecord,
  ShareCapabilityRecord,
  SheetRecord,
  TrashRecord,
  VaultItemRecord,
  VaultRecord,
  WalletPassRecord,
  WalletReceiptRecord,
} from './types';
import {
  DEFAULT_VAULT_ID,
  filterByVault,
  getActiveVaultId,
  isScopeOfBaseVault,
} from './vaultScope';

export const DEFAULT_HARNESS_PREFS: HarnessPrefs = {
  id: 'default',
  theme: 'dark',
  accent: 'indigo',
  density: 'comfortable',
  fontScale: 13,
  railCollapsed: false,
  inspectorOpen: typeof window !== 'undefined' ? window.innerWidth >= 1024 : true,
  listPaneWidth: 296,
  autoLockMinutes: 15,
  lockOnHiddenSeconds: 300,
  relayStrategy: 'nostr',
  customRelays: [],
  turnUrls: [],
  powDifficulty: 3, // Leading hex zeros for crisp responsive anti-squatting PoW
  defaultDomain: 'afno.me',
  activeMode: 'self',
  modeLabels: { self: 'Self', work: 'Work' },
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
  ollamaUrl: 'http://localhost:11434',
  ollamaModel: 'llama3.2',
  enabledPlugins: [],
  customPluginManifests: [],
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
  calendarEvents!: Table<CalendarEventRecord, string>;
  aliases!: Table<IdentityAliasRecord, string>;
  customDomains!: Table<CustomDomainRecord, string>;
  harnessRuns!: Table<HarnessRunRecord, string>;
  sheets!: Table<SheetRecord, string>;
  boards!: Table<BoardRecord, string>;
  docComments!: Table<DocCommentRecord, string>;
  shareCapabilities!: Table<ShareCapabilityRecord, string>;
  activityLogs!: Table<ActivityAuditRecord, string>;
  photoMeta!: Table<PhotoMetaRecord, string>;
  photoAlbums!: Table<PhotoAlbumRecord, string>;
  vaultItems!: Table<VaultItemRecord, string>;
  walletPasses!: Table<WalletPassRecord, string>;
  walletReceipts!: Table<WalletReceiptRecord, string>;
  mcpServers!: Table<McpServerRecord, string>;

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

    // Version 6: Afno refinement modules (Calendar, Aliases, BYOD Domains, SQL Sandbox, Harness)
    this.version(6).stores({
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
      calendarEvents: 'id, date, updatedAt',
      aliases: 'id, canonicalAlias, domain, active, createdAt',
      customDomains: 'id, domain, verified, createdAt',
      sqlTables: 'name, updatedAt',
      pinnedSqlWidgets: 'id, createdAt',
      harnessRuns: 'id, tier, status, createdAt',
    });

    // Version 7: SQL Studio removed (legacy object stores dropped cleanly via null)
    this.version(7).stores({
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
      calendarEvents: 'id, date, updatedAt',
      aliases: 'id, canonicalAlias, domain, active, createdAt',
      customDomains: 'id, domain, verified, createdAt',
      sqlTables: null,
      pinnedSqlWidgets: null,
      harnessRuns: 'id, tier, status, createdAt',
    });

    // Version 8: Multi-vault profile support (Personal, Work, Custom)
    this.version(8)
      .stores({
        prefs: 'id',
        vault: 'id, handle, lastUsedAt',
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
        calendarEvents: 'id, date, updatedAt',
        aliases: 'id, canonicalAlias, domain, active, createdAt',
        customDomains: 'id, domain, verified, createdAt',
        harnessRuns: 'id, tier, status, createdAt',
      })
      .upgrade(async (tx) => {
        const vaults = tx.table<VaultRecord, string>('vault');
        await vaults.toCollection().modify((v) => {
          if (!v.label) v.label = 'Personal';
          if (!v.profileType) v.profileType = 'personal';
          if (!v.lastUsedAt) v.lastUsedAt = v.createdAt || Date.now();
        });
      });

    // Version 9: Full per-vault data isolation (vaultId indexes + backfill legacy records)
    this.version(9)
      .stores({
        prefs: 'id',
        vault: 'id, handle, lastUsedAt',
        devices: 'id, createdAt, revokedAt',
        contacts: 'id, vaultId, handle, fingerprint, pinned, trustLevel, addedAt',
        messages: 'id, vaultId, threadId, peerHandle, timestamp, status',
        seenNonces: 'nonce, seenAt',
        docs: 'id, vaultId, roomId, updatedAt',
        docUpdates: '++id, docId, createdAt',
        driveNodes: 'id, vaultId, parentId, type, name, updatedAt',
        driveBlobs: 'nodeId',
        trash: 'id, vaultId, itemType, deletedAt, expiresAt',
        linkedFolders: 'id, label, lastAccessedAt',
        clipboardHistory: 'id, pinned, createdAt',
        calendarEvents: 'id, vaultId, date, updatedAt',
        aliases: 'id, vaultId, canonicalAlias, domain, active, createdAt',
        customDomains: 'id, vaultId, domain, verified, createdAt',
        harnessRuns: 'id, vaultId, tier, status, createdAt',
      })
      .upgrade(async (tx) => {
        const vaults = await tx.table<VaultRecord, string>('vault').toArray();
        vaults.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
        const defaultId = vaults[0]?.id || DEFAULT_VAULT_ID;
        const scopedTables = [
          'contacts',
          'messages',
          'docs',
          'driveNodes',
          'trash',
          'calendarEvents',
          'aliases',
          'customDomains',
          'harnessRuns',
        ];
        for (const name of scopedTables) {
          await tx
            .table(name)
            .toCollection()
            .modify((row: { vaultId?: string }) => {
              if (!row.vaultId) row.vaultId = defaultId;
            });
        }
      });

    // Version 10: Afno Sheets, Boards, Inline Comments, Share Capabilities & Activity Feed
    this.version(10).stores({
      prefs: 'id',
      vault: 'id, handle, lastUsedAt',
      devices: 'id, createdAt, revokedAt',
      contacts: 'id, vaultId, handle, fingerprint, pinned, trustLevel, addedAt',
      messages: 'id, vaultId, threadId, peerHandle, timestamp, status',
      seenNonces: 'nonce, seenAt',
      docs: 'id, vaultId, roomId, updatedAt',
      docUpdates: '++id, docId, createdAt',
      driveNodes: 'id, vaultId, parentId, type, name, updatedAt',
      driveBlobs: 'nodeId',
      trash: 'id, vaultId, itemType, deletedAt, expiresAt',
      linkedFolders: 'id, label, lastAccessedAt',
      clipboardHistory: 'id, pinned, createdAt',
      calendarEvents: 'id, vaultId, date, updatedAt',
      aliases: 'id, vaultId, canonicalAlias, domain, active, createdAt',
      customDomains: 'id, vaultId, domain, verified, createdAt',
      harnessRuns: 'id, vaultId, tier, status, createdAt',
      sheets: 'id, vaultId, roomId, updatedAt',
      boards: 'id, vaultId, updatedAt',
      docComments: 'id, vaultId, resourceId, resolved, createdAt',
      shareCapabilities: 'id, vaultId, resourceId, revoked, createdAt',
      activityLogs: 'id, vaultId, action, timestamp',
    });

    // Version 11: Afno Photos & Memories + full Self/Work scoping on devices, linkedFolders, clipboardHistory
    this.version(11)
      .stores({
        prefs: 'id',
        vault: 'id, handle, lastUsedAt',
        devices: 'id, vaultId, createdAt, revokedAt',
        contacts: 'id, vaultId, handle, fingerprint, pinned, trustLevel, addedAt',
        messages: 'id, vaultId, threadId, peerHandle, timestamp, status',
        seenNonces: 'nonce, seenAt',
        docs: 'id, vaultId, roomId, updatedAt',
        docUpdates: '++id, docId, createdAt',
        driveNodes: 'id, vaultId, parentId, type, name, updatedAt',
        driveBlobs: 'nodeId',
        trash: 'id, vaultId, itemType, deletedAt, expiresAt',
        linkedFolders: 'id, vaultId, label, lastAccessedAt',
        clipboardHistory: 'id, vaultId, pinned, createdAt',
        calendarEvents: 'id, vaultId, date, updatedAt',
        aliases: 'id, vaultId, canonicalAlias, domain, active, createdAt',
        customDomains: 'id, vaultId, domain, verified, createdAt',
        harnessRuns: 'id, vaultId, tier, status, createdAt',
        sheets: 'id, vaultId, roomId, updatedAt',
        boards: 'id, vaultId, updatedAt',
        docComments: 'id, vaultId, resourceId, resolved, createdAt',
        shareCapabilities: 'id, vaultId, resourceId, revoked, createdAt',
        activityLogs: 'id, vaultId, action, timestamp',
        photoMeta: 'driveNodeId, vaultId, dateTaken, mediaKind, favorite, updatedAt',
        photoAlbums: 'id, vaultId, title, updatedAt',
      })
      .upgrade(async (tx) => {
        const vaults = await tx.table<VaultRecord, string>('vault').toArray();
        vaults.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
        const defaultId = vaults[0]?.id || DEFAULT_VAULT_ID;
        for (const name of ['devices', 'linkedFolders', 'clipboardHistory']) {
          await tx
            .table(name)
            .toCollection()
            .modify((row: { vaultId?: string }) => {
              if (!row.vaultId) row.vaultId = defaultId;
            });
        }
      });

    // Version 12: Vault Autofill, Afno Wallet (Passes & Receipts), and MCP External Tool Connectors
    this.version(12).stores({
      prefs: 'id',
      vault: 'id, handle, lastUsedAt',
      devices: 'id, vaultId, createdAt, revokedAt',
      contacts: 'id, vaultId, handle, fingerprint, pinned, trustLevel, addedAt',
      messages: 'id, vaultId, threadId, peerHandle, timestamp, status',
      seenNonces: 'nonce, seenAt',
      docs: 'id, vaultId, roomId, updatedAt',
      docUpdates: '++id, docId, createdAt',
      driveNodes: 'id, vaultId, parentId, type, name, updatedAt',
      driveBlobs: 'nodeId',
      trash: 'id, vaultId, itemType, deletedAt, expiresAt',
      linkedFolders: 'id, vaultId, label, lastAccessedAt',
      clipboardHistory: 'id, vaultId, pinned, createdAt',
      calendarEvents: 'id, vaultId, date, updatedAt',
      aliases: 'id, vaultId, canonicalAlias, domain, active, createdAt',
      customDomains: 'id, vaultId, domain, verified, createdAt',
      harnessRuns: 'id, vaultId, tier, status, createdAt',
      sheets: 'id, vaultId, roomId, updatedAt',
      boards: 'id, vaultId, updatedAt',
      docComments: 'id, vaultId, resourceId, resolved, createdAt',
      shareCapabilities: 'id, vaultId, resourceId, revoked, createdAt',
      activityLogs: 'id, vaultId, action, timestamp',
      photoMeta: 'driveNodeId, vaultId, dateTaken, mediaKind, favorite, updatedAt',
      photoAlbums: 'id, vaultId, title, updatedAt',
      vaultItems: 'id, vaultId, kind, favorite, updatedAt',
      walletPasses: 'id, vaultId, category, pinned, updatedAt',
      walletReceipts: 'id, vaultId, date, nextDueDate, recurringCycle',
      mcpServers: 'id, vaultId, enabled, updatedAt',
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

/** Seeds clean initial workspace artifacts scoped to the active vault. */
export async function ensureStarterWorkspaceData(vaultId?: string): Promise<void> {
  const scopeId = vaultId || getActiveVaultId();
  const [allDocs, allFolders] = await Promise.all([
    db.docs.toArray(),
    db.driveNodes.toArray(),
  ]);
  const docCount = filterByVault(allDocs, scopeId).length;
  const folderCount = filterByVault(allFolders, scopeId).length;
  const now = Date.now();

  if (docCount === 0) {
    const suffix = scopeId === DEFAULT_VAULT_ID ? '' : `-${scopeId}`;
    const welcomeDoc: DocRecord = {
      id: `doc-welcome${suffix}`,
      vaultId: scopeId,
      title: 'Welcome to Afno',
      roomId: `afno-doc-welcome-${scopeId}`,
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
      previewText: 'Local-first Afno Workspace (afno.me) with Identity Vault, encrypted Mail, Calendar, Docs, Drive, and optional Plugins.',
    };
    await db.docs.put(welcomeDoc);
  }

  if (folderCount === 0) {
    const suffix = scopeId === DEFAULT_VAULT_ID ? '' : `-${scopeId}`;
    await db.driveNodes.bulkPut([
      {
        id: `folder-vault${suffix}`,
        vaultId: scopeId,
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
        id: `folder-shared${suffix}`,
        vaultId: scopeId,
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

/** Permanently deletes a vault profile and ALL data across both its Self and Work modes. */
export async function deleteVaultAndData(vaultId: string): Promise<void> {
  await db.transaction(
    'rw',
    [
      db.vault,
      db.devices,
      db.contacts,
      db.messages,
      db.docs,
      db.docUpdates,
      db.driveNodes,
      db.driveBlobs,
      db.trash,
      db.linkedFolders,
      db.clipboardHistory,
      db.calendarEvents,
      db.aliases,
      db.customDomains,
      db.harnessRuns,
      db.sheets,
      db.boards,
      db.docComments,
      db.shareCapabilities,
      db.activityLogs,
      db.photoMeta,
      db.photoAlbums,
      db.vaultItems,
      db.walletPasses,
      db.walletReceipts,
      db.mcpServers,
    ],
    async () => {
      const inVault = (row: { vaultId?: string }) => isScopeOfBaseVault(row.vaultId, vaultId);

      const docs = (await db.docs.toArray()).filter(inVault);
      const docIds = docs.map((d) => d.id);
      for (const id of docIds) {
        await db.docUpdates.where('docId').equals(id).delete();
      }
      if (docIds.length) await db.docs.bulkDelete(docIds);

      const nodes = (await db.driveNodes.toArray()).filter(inVault);
      const nodeIds = nodes.map((n) => n.id);
      if (nodeIds.length) {
        await db.driveBlobs.bulkDelete(nodeIds);
        await db.driveNodes.bulkDelete(nodeIds);
      }

      const photos = (await db.photoMeta.toArray()).filter(inVault);
      if (photos.length) await db.photoMeta.bulkDelete(photos.map((x) => x.driveNodeId));

      const albums = (await db.photoAlbums.toArray()).filter(inVault);
      if (albums.length) await db.photoAlbums.bulkDelete(albums.map((x) => x.id));

      const devices = (await db.devices.toArray()).filter(inVault);
      if (devices.length) await db.devices.bulkDelete(devices.map((x) => x.id));

      const folders = (await db.linkedFolders.toArray()).filter(inVault);
      if (folders.length) await db.linkedFolders.bulkDelete(folders.map((x) => x.id));

      const clips = (await db.clipboardHistory.toArray()).filter(inVault);
      if (clips.length) await db.clipboardHistory.bulkDelete(clips.map((x) => x.id));

      const contacts = (await db.contacts.toArray()).filter(inVault);
      if (contacts.length) await db.contacts.bulkDelete(contacts.map((x) => x.id));

      const messages = (await db.messages.toArray()).filter(inVault);
      if (messages.length) await db.messages.bulkDelete(messages.map((x) => x.id));

      const trashItems = (await db.trash.toArray()).filter(inVault);
      if (trashItems.length) await db.trash.bulkDelete(trashItems.map((x) => x.id));

      const events = (await db.calendarEvents.toArray()).filter(inVault);
      if (events.length) await db.calendarEvents.bulkDelete(events.map((x) => x.id));

      const aliases = (await db.aliases.toArray()).filter(inVault);
      if (aliases.length) await db.aliases.bulkDelete(aliases.map((x) => x.id));

      const domains = (await db.customDomains.toArray()).filter(inVault);
      if (domains.length) await db.customDomains.bulkDelete(domains.map((x) => x.id));

      const runs = (await db.harnessRuns.toArray()).filter(inVault);
      if (runs.length) await db.harnessRuns.bulkDelete(runs.map((x) => x.id));

      const sheets = (await db.sheets.toArray()).filter(inVault);
      if (sheets.length) await db.sheets.bulkDelete(sheets.map((x) => x.id));

      const boards = (await db.boards.toArray()).filter(inVault);
      if (boards.length) await db.boards.bulkDelete(boards.map((x) => x.id));

      const comments = (await db.docComments.toArray()).filter(inVault);
      if (comments.length) await db.docComments.bulkDelete(comments.map((x) => x.id));

      const shares = (await db.shareCapabilities.toArray()).filter(inVault);
      if (shares.length) await db.shareCapabilities.bulkDelete(shares.map((x) => x.id));

      const logs = (await db.activityLogs.toArray()).filter(inVault);
      if (logs.length) await db.activityLogs.bulkDelete(logs.map((x) => x.id));

      const vItems = (await db.vaultItems.toArray()).filter(inVault);
      if (vItems.length) await db.vaultItems.bulkDelete(vItems.map((x) => x.id));

      const passes = (await db.walletPasses.toArray()).filter(inVault);
      if (passes.length) await db.walletPasses.bulkDelete(passes.map((x) => x.id));

      const receipts = (await db.walletReceipts.toArray()).filter(inVault);
      if (receipts.length) await db.walletReceipts.bulkDelete(receipts.map((x) => x.id));

      const mcp = (await db.mcpServers.toArray()).filter(inVault);
      if (mcp.length) await db.mcpServers.bulkDelete(mcp.map((x) => x.id));

      await db.vault.delete(vaultId);
    }
  );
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

/** Records a message nonce and prunes old entries beyond a bounded cap (2,000). */
export async function recordAndCheckReplayNonce(nonce: string): Promise<boolean> {
  const existing = await db.seenNonces.get(nonce);
  if (existing) return true; // Replay detected!
  await db.seenNonces.put({ nonce, seenAt: Date.now() });
  const total = await db.seenNonces.count();
  if (total > 2000) {
    const oldest = await db.seenNonces.orderBy('seenAt').limit(total - 1800).primaryKeys();
    await db.seenNonces.bulkDelete(oldest);
  }
  return false;
}
