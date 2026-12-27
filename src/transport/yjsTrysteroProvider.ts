/**
 * @file yjsTrysteroProvider.ts
 * @description Custom Yjs v13.6 + y-protocols/sync + y-protocols/awareness +
 * Dexie CRDT persistence bridge over Trystero WebRTC rooms.
 *
 * Resource & stability discipline:
 * - Bounded LRU cache keeps at most MAX_LIVE_DOCS (5) Y.Doc instances in RAM.
 * - Evicting an inactive document runs full teardown so memory stays flat.
 * - Prevents infinite sync loops via explicit transaction origin guarding.
 */

import * as Y from 'yjs';
import { DexieYjsPersistence } from '../core/dexieYjsPersistence';
import {
  applyAwarenessUpdate,
  Awareness,
  encodeAwarenessUpdate,
  removeAwarenessStates,
} from 'y-protocols/awareness';
import {
  messageYjsSyncStep1,
  readSyncMessage,
  writeSyncStep1,
  writeUpdate,
} from 'y-protocols/sync';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import { closeP2PRoom, openP2PRoom, type TrysteroRuntimeConfig } from './trysteroService';
import {
  decryptDocSyncFrame,
  encryptDocSyncFrame,
  importDocEpochKey,
  type EncryptedDocSyncFrame,
} from '../core/crypto';

const MAX_LIVE_DOCS = 5;
const SYNC_ORIGIN = Symbol('nw-trystero-remote-sync');

export interface AwarenessPeerState {
  clientId: number;
  handle: string;
  color: string;
  lastActive: number;
}

export class YjsTrysteroSession {
  public readonly docId: string;
  public readonly roomId: string;
  public readonly epoch: number;
  public readonly doc: Y.Doc;
  public readonly persistence: DexieYjsPersistence;
  public readonly awareness: Awareness;
  public lastAccessedAt: number;
  public updateCount = 0;

  private roomCleanup: (() => void) | null = null;
  private awarenessListeners = new Set<(peers: AwarenessPeerState[]) => void>();
  private syncListeners = new Set<(synced: boolean) => void>();
  private peerCountListeners = new Set<(count: number) => void>();
  private localSynced = false;
  private peerCount = 0;
  private heartbeatTimer: number | null = null;
  private readonly epochKeyPromise: Promise<CryptoKey>;
  private readonly epochKeyB64: string;

  constructor(
    docId: string,
    roomId: string,
    epoch: number,
    epochKeyB64: string,
    transportConfig: TrysteroRuntimeConfig,
    localUser: { handle: string; color: string }
  ) {
    this.docId = docId;
    this.roomId = roomId;
    this.epoch = epoch;
    this.epochKeyB64 = epochKeyB64;
    this.epochKeyPromise = importDocEpochKey(epochKeyB64);
    this.lastAccessedAt = Date.now();
    this.doc = new Y.Doc({ gc: true });
    this.persistence = new DexieYjsPersistence(docId, this.doc);
    this.awareness = new Awareness(this.doc);

    this.awareness.setLocalStateField('user', {
      handle: localUser.handle,
      color: localUser.color,
      lastActive: Date.now(),
    });

    this.persistence.onSynced(() => {
      this.localSynced = true;
      for (const cb of this.syncListeners) cb(true);
    });

    this.connectTransport(transportConfig);
  }

  private connectTransport(config: TrysteroRuntimeConfig): void {
    try {
      const room = openP2PRoom(this.roomId, config);
      const syncAction = room.makeAction<EncryptedDocSyncFrame>('yjs-sync-v1');
      const awarenessAction = room.makeAction<EncryptedDocSyncFrame>('yjs-awr-v1');

      const sendEncrypted = async (
        action: typeof syncAction,
        data: Uint8Array,
        kind: EncryptedDocSyncFrame['kind'],
        target?: string
      ) => {
        const stableData = new Uint8Array(new ArrayBuffer(data.byteLength));
        stableData.set(data);
        const key = await this.epochKeyPromise;
        const frame = await encryptDocSyncFrame(
          stableData,
          key,
          this.docId,
          this.roomId,
          this.epoch,
          kind
        );
        await action.send(frame, target ? { target } : undefined);
      };

      const onDocUpdate = (update: Uint8Array, origin: unknown) => {
        this.updateCount += 1;
        if (origin === SYNC_ORIGIN) return;
        try {
          const encoder = encoding.createEncoder();
          writeUpdate(encoder, update);
          void sendEncrypted(syncAction, encoding.toUint8Array(encoder), 'sync');
        } catch {
          // Ignore send failures when peers are offline
        }
      };

      this.doc.on('update', onDocUpdate);

      const unsubSyncMsg = syncAction.onMessage(async (raw, { peerId }) => {
        try {
          const key = await this.epochKeyPromise;
          const data = await decryptDocSyncFrame(
            raw,
            key,
            this.docId,
            this.roomId,
            this.epoch,
            'sync'
          );
          const decoder = decoding.createDecoder(data);
          const encoder = encoding.createEncoder();
          readSyncMessage(decoder, encoder, this.doc, SYNC_ORIGIN);
          if (encoding.length(encoder) > 0) {
            await sendEncrypted(syncAction, encoding.toUint8Array(encoder), 'sync', peerId);
          }
        } catch {
          // Drop malformed sync frames safely
        }
      });

      const onAwarenessUpdate = (
        { added, updated, removed }: { added: number[]; updated: number[]; removed: number[] },
        origin: unknown
      ) => {
        this.emitAwareness();
        if (origin === SYNC_ORIGIN) return;
        const changed = added.concat(updated).concat(removed);
        if (changed.length === 0) return;
        try {
          const packet = encodeAwarenessUpdate(this.awareness, changed);
          void sendEncrypted(awarenessAction, packet, 'awareness');
        } catch {
          // Safe fallback when offline
        }
      };

      this.awareness.on('update', onAwarenessUpdate);

      const unsubAwrMsg = awarenessAction.onMessage(async (raw) => {
        try {
          const key = await this.epochKeyPromise;
          const data = await decryptDocSyncFrame(
            raw,
            key,
            this.docId,
            this.roomId,
            this.epoch,
            'awareness'
          );
          applyAwarenessUpdate(this.awareness, data, SYNC_ORIGIN);
        } catch {
          // Ignore malformed awareness updates
        }
      });

      const unsubPeerJoin = room.onPeerJoin(({ peerId }) => {
        this.peerCount = Object.keys(room.getPeers()).length;
        for (const cb of this.peerCountListeners) cb(this.peerCount);

        // Send initial Sync Step 1 + local awareness state
        try {
          const encoder = encoding.createEncoder();
          encoding.writeVarUint(encoder, messageYjsSyncStep1);
          writeSyncStep1(encoder, this.doc);
          void sendEncrypted(syncAction, encoding.toUint8Array(encoder), 'sync', peerId);

          const awr = encodeAwarenessUpdate(this.awareness, [this.doc.clientID]);
          void sendEncrypted(awarenessAction, awr, 'awareness', peerId);
        } catch {
          // Peer may disconnect mid-handshake
        }
      });

      const unsubPeerLeave = room.onPeerLeave(() => {
        this.peerCount = Object.keys(room.getPeers()).length;
        for (const cb of this.peerCountListeners) cb(this.peerCount);
        this.emitAwareness();
      });

      // Keep local awareness fresh every 15s while doc is open
      this.heartbeatTimer = window.setInterval(() => {
        const cur = this.awareness.getLocalState()?.user as
          | { handle: string; color: string }
          | undefined;
        if (cur) {
          this.awareness.setLocalStateField('user', { ...cur, lastActive: Date.now() });
        }
      }, 15_000);

      this.roomCleanup = () => {
        this.doc.off('update', onDocUpdate);
        this.awareness.off('update', onAwarenessUpdate);
        unsubSyncMsg();
        unsubAwrMsg();
        unsubPeerJoin();
        unsubPeerLeave();
        if (this.heartbeatTimer !== null) {
          window.clearInterval(this.heartbeatTimer);
          this.heartbeatTimer = null;
        }
        try {
          removeAwarenessStates(this.awareness, [this.doc.clientID], 'local-destroy');
        } catch {
          // Safe cleanup
        }
        closeP2PRoom(this.roomId);
      };
    } catch {
      // Offline / relay-blocked fallback: local persistence still runs perfectly
      this.roomCleanup = null;
    }
  }

  private emitAwareness(): void {
    const peers: AwarenessPeerState[] = [];
    const now = Date.now();
    this.awareness.getStates().forEach((state, clientId) => {
      const user = state?.user as { handle?: string; color?: string; lastActive?: number } | undefined;
      if (!user?.handle) return;
      if (clientId !== this.doc.clientID && user.lastActive && now - user.lastActive > 45_000) {
        return;
      }
      peers.push({
        clientId,
        handle: user.handle,
        color: user.color ?? '#3730A3',
        lastActive: user.lastActive ?? now,
      });
    });
    for (const cb of this.awarenessListeners) cb(peers);
  }

  public onAwareness(cb: (peers: AwarenessPeerState[]) => void): () => void {
    this.awarenessListeners.add(cb);
    this.emitAwareness();
    return () => this.awarenessListeners.delete(cb);
  }

  public onLocalSynced(cb: (synced: boolean) => void): () => void {
    this.syncListeners.add(cb);
    cb(this.localSynced);
    return () => this.syncListeners.delete(cb);
  }

  public onPeerCount(cb: (count: number) => void): () => void {
    this.peerCountListeners.add(cb);
    cb(this.peerCount);
    return () => this.peerCountListeners.delete(cb);
  }

  public updateLocalUser(handle: string, color: string): void {
    this.awareness.setLocalStateField('user', { handle, color, lastActive: Date.now() });
  }

  public usesEpochKey(epoch: number, epochKeyB64: string): boolean {
    return this.epoch === epoch && this.epochKeyB64 === epochKeyB64;
  }

  /** Atomically compacts persisted Dexie CRDT deltas into a single Yjs snapshot. */
  public async compactSnapshot(): Promise<{ beforeBytes: number; afterBytes: number }> {
    const result = await this.persistence.compact();
    this.updateCount = 0;
    return result;
  }

  /** Exports the full current Yjs document state as a compact binary update. */
  public exportSnapshotBytes(): Uint8Array {
    return Y.encodeStateAsUpdate(this.doc);
  }

  public estimateBytes(): number {
    return Y.encodeStateAsUpdate(this.doc).byteLength;
  }

  public destroy(): void {
    this.roomCleanup?.();
    this.roomCleanup = null;
    this.awareness.destroy();
    void this.persistence.destroy();
    this.doc.destroy();
    this.awarenessListeners.clear();
    this.syncListeners.clear();
    this.peerCountListeners.clear();
  }
}

/** Bounded LRU Cache for live Y.Doc sessions (caps RAM usage at MAX_LIVE_DOCS). */
const docCache = new Map<string, YjsTrysteroSession>();

export function acquireDocSession(
  docId: string,
  roomId: string,
  epoch: number,
  epochKeyB64: string,
  transportConfig: TrysteroRuntimeConfig,
  localUser: { handle: string; color: string }
): YjsTrysteroSession {
  const existing = docCache.get(docId);
  if (existing) {
    if (existing.roomId === roomId && existing.usesEpochKey(epoch, epochKeyB64)) {
      existing.lastAccessedAt = Date.now();
      existing.updateLocalUser(localUser.handle, localUser.color);
      return existing;
    }
    existing.destroy();
    docCache.delete(docId);
  }

  // Evict least-recently-used document when RAM budget reached
  if (docCache.size >= MAX_LIVE_DOCS) {
    let oldestKey: string | null = null;
    let oldestTime = Infinity;
    for (const [key, session] of docCache) {
      if (session.lastAccessedAt < oldestTime) {
        oldestTime = session.lastAccessedAt;
        oldestKey = key;
      }
    }
    if (oldestKey) {
      const evicted = docCache.get(oldestKey);
      evicted?.destroy();
      docCache.delete(oldestKey);
    }
  }

  const created = new YjsTrysteroSession(
    docId,
    roomId,
    epoch,
    epochKeyB64,
    transportConfig,
    localUser
  );
  docCache.set(docId, created);
  return created;
}

export function releaseAllDocSessions(): void {
  for (const [, session] of docCache) {
    session.destroy();
  }
  docCache.clear();
}

export function getLiveDocCacheCount(): number {
  return docCache.size;
}
