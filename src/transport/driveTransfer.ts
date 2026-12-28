/**
 * @file driveTransfer.ts
 * @description Chunked WebRTC P2P file transfer engine for nWokspace Drive.
 * Slices files into 64KB chunks (never blowing RAM on 50MB+ transfers),
 * includes SHA-256 integrity verification, AbortController cancellation,
 * and paced backpressure yielding for stable browser DataChannels.
 */

import { sha256OffThread } from '../core/workerClient';
import { openP2PRoom, type TrysteroRuntimeConfig } from './trysteroService';

export const CHUNK_SIZE = 64 * 1024; // 64KB optimal SCTP framing size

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
    chunks: (Uint8Array | undefined)[];
    receivedBytes: number;
    receivedCount: number;
  }

  const incoming = new Map<string, ReceiveBuffer>();
  // Track active incoming transfer per peer so raw binary chunks avoid JSON wrapping overhead
  const activeMetaByPeer = new Map<string, string>();

  const updatePeers = () => {
    callbacks.onPeersChange(Object.keys(room.getPeers()));
  };

  const unsubJoin = room.onPeerJoin(updatePeers);
  const unsubLeave = room.onPeerLeave(updatePeers);
  updatePeers();

  const unsubMeta = metaAction.onMessage((meta, { peerId }) => {
    incoming.set(meta.transferId, {
      meta,
      peerId,
      chunks: new Array(meta.chunkCount),
      receivedBytes: 0,
      receivedCount: 0,
    });
    activeMetaByPeer.set(peerId, meta.transferId);
    callbacks.onReceiveProgress(meta, 0, peerId);
  });

  const unsubChunk = chunkAction.onMessage((raw, { peerId }) => {
    const transferId = activeMetaByPeer.get(peerId);
    if (!transferId) return;
    const entry = incoming.get(transferId);
    if (!entry) return;

    const frame = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    if (frame.byteLength < 4) return;
    const view = new DataView(frame.buffer, frame.byteOffset, 4);
    const index = view.getUint32(0, true);
    const payload = frame.slice(4);

    if (index < entry.chunks.length && !entry.chunks[index]) {
      entry.chunks[index] = payload;
      entry.receivedBytes += payload.byteLength;
      entry.receivedCount += 1;
      callbacks.onReceiveProgress(entry.meta, entry.receivedBytes, peerId);
    }
  });

  const unsubDone = doneAction.onMessage(async ({ transferId }) => {
    const entry = incoming.get(transferId);
    if (!entry) return;
    incoming.delete(transferId);

    try {
      const assembled = new Uint8Array(entry.meta.totalBytes);
      let offset = 0;
      for (const chunk of entry.chunks) {
        if (!chunk) {
          throw new Error(`Incomplete transfer for ${entry.meta.fileName}`);
        }
        assembled.set(chunk, offset);
        offset += chunk.byteLength;
      }
      const buffer = assembled.buffer;
      const actualHash = await sha256OffThread(buffer);
      callbacks.onReceiveComplete({
        meta: entry.meta,
        buffer,
        verified: actualHash === entry.meta.sha256,
        peerId: entry.peerId,
      });
    } catch (err) {
      callbacks.onError(err instanceof Error ? err.message : 'Failed to verify incoming file.');
    }
  });

  return {
    roomId,
    peers: () => Object.keys(room.getPeers()),
    async sendFile(fileName, mimeType, buffer, onProgress, signal, targetPeerId) {
      const sha256 = await sha256OffThread(buffer);
      const chunkCount = Math.max(1, Math.ceil(buffer.byteLength / CHUNK_SIZE));
      const transferId = `tx-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const meta: TransferMeta = {
        transferId,
        fileName,
        mimeType,
        totalBytes: buffer.byteLength,
        chunkCount,
        sha256,
      };

      const startedAt = performance.now();
      const sendOpts = targetPeerId ? { target: targetPeerId } : undefined;
      await metaAction.send(meta, sendOpts);

      const bytes = new Uint8Array(buffer);
      let sentBytes = 0;

      for (let i = 0; i < chunkCount; i++) {
        if (signal?.aborted) {
          throw new Error('Transfer cancelled.');
        }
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
    },
    destroy() {
      unsubJoin();
      unsubLeave();
      unsubMeta();
      unsubChunk();
      unsubDone();
      incoming.clear();
      activeMetaByPeer.clear();
    },
  };
}
