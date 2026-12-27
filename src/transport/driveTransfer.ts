/**
 * @file driveTransfer.ts
 * @description Chunked WebRTC P2P file transfer engine for nWokspace Drive.
 * Slices files into 64KB chunks (never blowing RAM on 50MB+ transfers),
 * includes SHA-256 integrity verification, AbortController cancellation,
 * and paced backpressure yielding for stable browser DataChannels.
 */

import { sha256OffThread } from '../core/workerClient';
import { randomId } from '../core/crypto';
import { openP2PRoom, type TrysteroRuntimeConfig } from './trysteroService';

export const CHUNK_SIZE = 64 * 1024; // 64KB optimal SCTP framing size
/** Whole-buffer receive is still used by the Drive API, so reject larger files before allocation. */
export const MAX_TRANSFER_BYTES = 64 * 1024 * 1024;
const RECEIVE_IDLE_TIMEOUT_MS = 3 * 60 * 1000;
const MAX_ACTIVE_INCOMING = 1;

export interface TransferMeta {
  transferId: string;
  fileName: string;
  mimeType: string;
  totalBytes: number;
  chunkCount: number;
  sha256: string;
}

export interface IncomingFileResult {
  meta: TransferMeta;
  buffer: ArrayBuffer;
  verified: boolean;
  peerId: string;
}

export interface ChunkPacket {
  transferId: string;
  index: number;
  data: Uint8Array;
}

function isSafeFileName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 255 &&
    value.trim() === value &&
    value !== '.' &&
    value !== '..' &&
    !/[\\/\u0000-\u001f\u007f]/.test(value)
  );
}

function isSafeMimeType(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 127 &&
    /^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/.test(value)
  );
}

function isValidTransferMeta(value: unknown): value is TransferMeta {
  if (!value || typeof value !== 'object') return false;
  const meta = value as Partial<TransferMeta>;
  if (
    typeof meta.transferId !== 'string' ||
    !/^[a-zA-Z0-9_-]{1,80}$/.test(meta.transferId) ||
    !isSafeFileName(meta.fileName) ||
    !isSafeMimeType(meta.mimeType) ||
    !Number.isSafeInteger(meta.totalBytes) ||
    (meta.totalBytes as number) < 0 ||
    (meta.totalBytes as number) > MAX_TRANSFER_BYTES ||
    !Number.isSafeInteger(meta.chunkCount) ||
    (meta.chunkCount as number) < 1 ||
    typeof meta.sha256 !== 'string' ||
    !/^[a-fA-F0-9]{64}$/.test(meta.sha256)
  ) {
    return false;
  }

  const expectedChunks = Math.max(1, Math.ceil((meta.totalBytes as number) / CHUNK_SIZE));
  return meta.chunkCount === expectedChunks;
}

function toFrameBytes(raw: unknown): Uint8Array | null {
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  return null;
}

export interface DriveP2PChannel {
  roomId: string;
  peers: () => string[];
  sendFile: (
    fileName: string,
    mimeType: string,
    buffer: ArrayBuffer,
    onProgress: (sentBytes: number, totalBytes: number, speedBps: number) => void,
    signal?: AbortSignal,
    targetPeerId?: string
  ) => Promise<TransferMeta>;
  destroy: () => void;
}

export function createDriveP2PChannel(
  roomId: string,
  config: TrysteroRuntimeConfig,
  callbacks: {
    onPeersChange: (peers: string[]) => void;
    onReceiveProgress: (meta: TransferMeta, receivedBytes: number, peerId: string) => void;
    onReceiveComplete: (result: IncomingFileResult) => void;
    onError: (message: string) => void;
  }
): DriveP2PChannel {
  const room = openP2PRoom(roomId, config);
  const metaAction = room.makeAction<TransferMeta>('drv-meta');
  const chunkAction = room.makeAction<Uint8Array>('drv-chunk');
  const doneAction = room.makeAction<{ transferId: string }>('drv-done');

  interface ReceiveBuffer {
    meta: TransferMeta;
    peerId: string;
    buffer: Uint8Array;
    receivedChunks: Uint8Array;
    receivedBytes: number;
    receivedCount: number;
    timeoutId: number;
    completing: boolean;
  }

  const incoming = new Map<string, ReceiveBuffer>();
  let outgoingActive = false;
  // Track active incoming transfer per peer so raw binary chunks avoid JSON wrapping overhead
  const activeMetaByPeer = new Map<string, string>();

  const removeIncoming = (transferId: string): ReceiveBuffer | undefined => {
    const entry = incoming.get(transferId);
    if (!entry) return undefined;
    window.clearTimeout(entry.timeoutId);
    incoming.delete(transferId);
    if (activeMetaByPeer.get(entry.peerId) === transferId) {
      activeMetaByPeer.delete(entry.peerId);
    }
    return entry;
  };

  const failIncoming = (transferId: string, message: string) => {
    if (removeIncoming(transferId)) callbacks.onError(message);
  };

  const armIdleTimeout = (entry: ReceiveBuffer) => {
    window.clearTimeout(entry.timeoutId);
    entry.timeoutId = window.setTimeout(() => {
      failIncoming(entry.meta.transferId, `Transfer timed out: ${entry.meta.fileName}`);
    }, RECEIVE_IDLE_TIMEOUT_MS);
  };

  const updatePeers = () => {
    callbacks.onPeersChange(Object.keys(room.getPeers()));
  };

  const unsubJoin = room.onPeerJoin(updatePeers);
  const unsubLeave = room.onPeerLeave(({ peerId }) => {
    updatePeers();
    const transferId = activeMetaByPeer.get(peerId);
    if (transferId) failIncoming(transferId, 'The sender disconnected before the transfer completed.');
  });
  updatePeers();

  const unsubMeta = metaAction.onMessage((rawMeta, { peerId }) => {
    if (!isValidTransferMeta(rawMeta)) {
      callbacks.onError('Rejected invalid or oversized file transfer metadata.');
      return;
    }
    if (incoming.has(rawMeta.transferId)) {
      callbacks.onError('Rejected a duplicate file transfer ID.');
      return;
    }
    if (activeMetaByPeer.has(peerId)) {
      callbacks.onError('This peer already has an active file transfer.');
      return;
    }
    if (incoming.size >= MAX_ACTIVE_INCOMING) {
      callbacks.onError('Another file transfer is already active. Try again after it finishes.');
      return;
    }

    // The total byte limit and exact chunk count have been checked before either allocation.
    const entry: ReceiveBuffer = {
      meta: rawMeta,
      peerId,
      buffer: new Uint8Array(rawMeta.totalBytes),
      receivedChunks: new Uint8Array(rawMeta.chunkCount),
      receivedBytes: 0,
      receivedCount: 0,
      timeoutId: 0,
      completing: false,
    };
    incoming.set(rawMeta.transferId, entry);
    activeMetaByPeer.set(peerId, rawMeta.transferId);
    armIdleTimeout(entry);
    callbacks.onReceiveProgress(rawMeta, 0, peerId);
  });

  const unsubChunk = chunkAction.onMessage((raw, { peerId }) => {
    const transferId = activeMetaByPeer.get(peerId);
    if (!transferId) return;
    const entry = incoming.get(transferId);
    if (!entry) return;

    const frame = toFrameBytes(raw);
    if (!frame || frame.byteLength < 4 || frame.byteLength > CHUNK_SIZE + 4) {
      failIncoming(transferId, 'Rejected an invalid file transfer chunk.');
      return;
    }
    const view = new DataView(frame.buffer, frame.byteOffset, 4);
    const index = view.getUint32(0, true);
    if (index >= entry.meta.chunkCount) {
      failIncoming(transferId, 'Rejected a file transfer chunk with an invalid index.');
      return;
    }

    const offset = index * CHUNK_SIZE;
    const expectedBytes = Math.max(0, Math.min(CHUNK_SIZE, entry.meta.totalBytes - offset));
    const payloadBytes = frame.byteLength - 4;
    if (payloadBytes !== expectedBytes) {
      failIncoming(transferId, 'Rejected a file transfer chunk with an invalid size.');
      return;
    }
    if (entry.receivedChunks[index]) return;

    entry.buffer.set(frame.subarray(4), offset);
    entry.receivedChunks[index] = 1;
    entry.receivedBytes += payloadBytes;
    entry.receivedCount += 1;
    armIdleTimeout(entry);
    callbacks.onReceiveProgress(entry.meta, entry.receivedBytes, peerId);
  });

  const unsubDone = doneAction.onMessage(async (rawDone, { peerId }) => {
    if (!rawDone || typeof rawDone.transferId !== 'string') return;
    const { transferId } = rawDone;
    const entry = incoming.get(transferId);
    if (!entry || entry.peerId !== peerId || entry.completing) return;

    try {
      if (
        entry.receivedCount !== entry.meta.chunkCount ||
        entry.receivedBytes !== entry.meta.totalBytes
      ) {
        failIncoming(transferId, `Incomplete transfer for ${entry.meta.fileName}`);
        return;
      }
      entry.completing = true;
      window.clearTimeout(entry.timeoutId);
      const buffer = new ArrayBuffer(entry.buffer.byteLength);
      new Uint8Array(buffer).set(entry.buffer);
      const actualHash = await sha256OffThread(buffer);
      if (actualHash.toLowerCase() !== entry.meta.sha256.toLowerCase()) {
        failIncoming(transferId, `Integrity verification failed for ${entry.meta.fileName}.`);
        return;
      }
      callbacks.onReceiveComplete({ meta: entry.meta, buffer, verified: true, peerId: entry.peerId });
      removeIncoming(transferId);
    } catch (err) {
      removeIncoming(transferId);
      callbacks.onError(err instanceof Error ? err.message : 'Failed to verify incoming file.');
    }
  });

  return {
    roomId,
    peers: () => Object.keys(room.getPeers()),
    async sendFile(fileName, mimeType, buffer, onProgress, signal, targetPeerId) {
      if (outgoingActive) throw new Error('A file transfer is already active in this Drive room.');
      outgoingActive = true;
      try {
        if (signal?.aborted) {
          throw new Error('Transfer cancelled.');
        }
        if (!isSafeFileName(fileName)) throw new Error('File name is not valid for transfer.');
        if (!isSafeMimeType(mimeType)) throw new Error('File MIME type is not valid for transfer.');
        if (buffer.byteLength > MAX_TRANSFER_BYTES) {
          throw new Error(`Files must be ${Math.floor(MAX_TRANSFER_BYTES / (1024 * 1024))} MB or smaller.`);
        }
        const sha256 = await sha256OffThread(buffer);
        const chunkCount = Math.max(1, Math.ceil(buffer.byteLength / CHUNK_SIZE));
        const transferId = `tx-${randomId(16)}`;
        const meta: TransferMeta = {
          transferId,
          fileName,
          mimeType,
          totalBytes: buffer.byteLength,
          chunkCount,
          sha256,
        };
        if (!isValidTransferMeta(meta)) throw new Error('Could not prepare valid file transfer metadata.');

        const startedAt = performance.now();
        const sendOpts = targetPeerId ? { target: targetPeerId } : undefined;
        await metaAction.send(meta, sendOpts);

        const bytes = new Uint8Array(buffer);
        let sentBytes = 0;

        for (let i = 0; i < chunkCount; i++) {
          if (signal?.aborted) throw new Error('Transfer cancelled.');
          const start = i * CHUNK_SIZE;
          const end = Math.min(buffer.byteLength, start + CHUNK_SIZE);
          const slice = bytes.subarray(start, end);

          // Prepend 4-byte uint32 little-endian chunk index header
          const frame = new Uint8Array(4 + slice.byteLength);
          new DataView(frame.buffer).setUint32(0, i, true);
          frame.set(slice, 4);

          await chunkAction.send(frame, sendOpts);
          sentBytes += slice.byteLength;

          const elapsedSec = Math.max((performance.now() - startedAt) / 1000, 0.05);
          onProgress(sentBytes, buffer.byteLength, sentBytes / elapsedSec);

          // Cooperative yield every 8 chunks (512KB) to prevent SCTP queue bloat
          if (i % 8 === 7) {
            await new Promise((resolve) => setTimeout(resolve, 6));
          }
        }

        await doneAction.send({ transferId }, sendOpts);
        return meta;
      } finally {
        outgoingActive = false;
      }
    },
    destroy() {
      unsubJoin();
      unsubLeave();
      unsubMeta();
      unsubChunk();
      unsubDone();
      for (const entry of incoming.values()) window.clearTimeout(entry.timeoutId);
      incoming.clear();
      activeMetaByPeer.clear();
    },
  };
}
