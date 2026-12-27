/**
 * @file trysteroService.ts
 * @description Unified Trystero v0.27 serverless P2P signaling manager.
 * Supports switching live between @trystero-p2p/nostr (default) and
 * @trystero-p2p/mqtt with AES-256-GCM encrypted handshakes, optional custom
 * relay URLs, and TURN fallback configuration.
 */

import {
  getRelaySockets as getNostrRelaySockets,
  joinRoom as joinNostrRoom,
  type Room,
} from 'trystero';
import {
  getRelaySockets as getMqttRelaySockets,
  joinRoom as joinMqttRoom,
} from '@trystero-p2p/mqtt';
import type { RelayStrategy } from '../core/types';

export const APP_ID = 'nwokspace-self-custody-v2';

export interface TrysteroRuntimeConfig {
  strategy: RelayStrategy;
  customRelays?: string[];
  turnUrls?: string[];
}

export interface RoomTelemetry {
  strategy: RelayStrategy;
  activeRooms: number;
  connectedPeers: number;
  openRelays: number;
}

const activeRooms = new Map<string, { room: Room; peers: Set<string>; strategy: RelayStrategy }>();
const telemetryListeners = new Set<(t: RoomTelemetry) => void>();

let currentStrategy: RelayStrategy = 'nostr';

export function getActiveStrategy(): RelayStrategy {
  return currentStrategy;
}

export function setActiveStrategy(strategy: RelayStrategy): void {
  currentStrategy = strategy;
  emitTelemetry();
}

export function getTelemetry(): RoomTelemetry {
  const peerUnion = new Set<string>();
  for (const entry of activeRooms.values()) {
    for (const p of entry.peers) peerUnion.add(p);
  }
  let openRelays = 0;
  try {
    const sockets =
      currentStrategy === 'nostr' ? getNostrRelaySockets() : getMqttRelaySockets();
    openRelays = Object.values(sockets).filter(
      (ws) => ws && ws.readyState === WebSocket.OPEN
    ).length;
  } catch {
    openRelays = 0;
  }
  return {
    strategy: currentStrategy,
    activeRooms: activeRooms.size,
    connectedPeers: peerUnion.size,
    openRelays,
  };
}

export function subscribeTelemetry(listener: (t: RoomTelemetry) => void): () => void {
  telemetryListeners.add(listener);
  listener(getTelemetry());
  const timer = window.setInterval(() => listener(getTelemetry()), 3000);
  return () => {
    telemetryListeners.delete(listener);
    window.clearInterval(timer);
  };
}

function emitTelemetry(): void {
  const snapshot = getTelemetry();
  for (const listener of telemetryListeners) listener(snapshot);
}

/**
 * Opens or reuses an isolated Trystero WebRTC room using the selected
 * serverless strategy (Nostr default or MQTT).
 */
export function openP2PRoom(roomId: string, config: TrysteroRuntimeConfig): Room {
  const existing = activeRooms.get(roomId);
  if (existing && existing.strategy === config.strategy) {
    return existing.room;
  }
  if (existing) {
    try {
      existing.room.leave();
    } catch {
      // Safe cleanup
    }
    activeRooms.delete(roomId);
  }

  currentStrategy = config.strategy;

  const rtcConfig: RTCConfiguration | undefined =
    config.turnUrls && config.turnUrls.length > 0
      ? {
          iceServers: [
            { urls: 'stun:stun.l.google.com:19302' },
            ...config.turnUrls.map((url) => ({ urls: url })),
          ],
        }
      : undefined;

  const baseConfig = {
    appId: APP_ID,
    ...(config.customRelays && config.customRelays.length > 0
      ? { relayConfig: { urls: config.customRelays } }
      : {}),
    ...(rtcConfig ? { rtcConfig } : {}),
  };

  const room =
    config.strategy === 'mqtt'
      ? joinMqttRoom(baseConfig, roomId)
      : joinNostrRoom(baseConfig, roomId);

  const peers = new Set<string>();
  activeRooms.set(roomId, { room, peers, strategy: config.strategy });

  room.onPeerJoin(({ peerId }) => {
    peers.add(peerId);
    emitTelemetry();
  });

  room.onPeerLeave(({ peerId }) => {
    peers.delete(peerId);
    emitTelemetry();
  });

  emitTelemetry();
  return room;
}

export function closeP2PRoom(roomId: string): void {
  const entry = activeRooms.get(roomId);
  if (!entry) return;
  try {
    entry.room.leave();
  } catch {
    // Safe teardown
  }
  activeRooms.delete(roomId);
  emitTelemetry();
}

export function leaveAllRooms(): void {
  for (const [, entry] of activeRooms) {
    try {
      entry.room.leave();
    } catch {
      // Ignore cleanup errors
    }
  }
  activeRooms.clear();
  emitTelemetry();
}

export type { Room };
