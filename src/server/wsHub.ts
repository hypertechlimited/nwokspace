/**
 * @file wsHub.ts
 * @description Authenticated WebSocket hub for encrypted CRDT room relay,
 * WebRTC Talk signaling, live vault delta notifications, and instant remote
 * device / share revocation broadcasts.
 */

import crypto from 'node:crypto';
import type http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import {
  isAuthEnforced,
  principalCanAccessVault,
  resolvePresentedPrincipal,
  type AuthConfig,
  type AuthPrincipal,
} from './auth';
import { RETENTION_LIMITS } from './contract';
import { sanitizeSegment } from './security';

const MAX_ROOM_PEERS = RETENTION_LIMITS.maxRoomPeers;
const MAX_ROOMS_PER_SOCKET = RETENTION_LIMITS.maxRoomsPerSocket;
const WS_AUTH_TIMEOUT_MS = RETENTION_LIMITS.wsAuthTimeoutMs;
const WS_RATE_WINDOW_MS = RETENTION_LIMITS.wsRateWindowMs;
const WS_RATE_MAX_MSGS = RETENTION_LIMITS.wsRateMaxMsgs;

interface WsRoomPeer {
  ws: WebSocket;
  peerId: string;
  handle: string;
}

export class AfnoWsHub {
  private readonly wss: WebSocketServer;
  private readonly rooms = new Map<string, Map<string, WsRoomPeer>>();
  private readonly vaultSubscribers = new Map<string, Set<WebSocket>>();

  constructor(server: http.Server, private readonly authCfg: AuthConfig) {
    this.wss = new WebSocketServer({
      server,
      path: '/v1/ws',
      maxPayload: RETENTION_LIMITS.wsMaxPayloadBytes,
    });
    this.wss.on('connection', (ws) => this.handleConnection(ws));
  }

  public broadcastVaultEvent(vaultId: string, event: Record<string, unknown>): void {
    const subs = this.vaultSubscribers.get(vaultId);
    if (!subs || subs.size === 0) return;
    const frame = JSON.stringify({ ...event, vaultId, ts: Date.now() });
    for (const sock of subs) {
      if (sock.readyState === WebSocket.OPEN) {
        sock.send(frame);
      }
    }
  }

  public broadcastGlobalEvent(event: Record<string, unknown>): void {
    const frame = JSON.stringify({ ...event, ts: Date.now() });
    for (const client of this.wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(frame);
      }
    }
  }

  public close(): void {
    try {
      this.wss.close();
    } catch {
      // Ignore close error
    }
  }

  private broadcastRoomPeers(roomId: string): void {
    const room = this.rooms.get(roomId);
    if (!room) return;
    const peers = Array.from(room.values()).map((p) => ({
      peerId: p.peerId,
      handle: p.handle,
    }));
    const frame = JSON.stringify({ type: 'peers', roomId, peers });
    for (const member of room.values()) {
      if (member.ws.readyState === WebSocket.OPEN) {
        member.ws.send(frame);
      }
    }
  }

  private handleConnection(ws: WebSocket): void {
    const joinedRooms = new Map<string, string>();
    const subscribedVaults = new Set<string>();
    const authRequired = isAuthEnforced(this.authCfg);
    let authenticated = !authRequired;
    let principal: AuthPrincipal | null = authenticated
      ? {
          id: this.authCfg.localOnly ? 'local-only' : 'dev-open',
          kind: 'local-only',
          label: 'Local Unauthenticated',
          scopes: ['*'],
          vaultIds: ['*'],
        }
      : null;
    let msgWindowStart = Date.now();
    let msgWindowCount = 0;

    const authTimer = authRequired
      ? setTimeout(() => {
          if (!authenticated) {
            ws.close(4401, 'Authentication required');
          }
        }, WS_AUTH_TIMEOUT_MS)
      : null;

    const leaveRoom = (roomId: string) => {
      const peerId = joinedRooms.get(roomId);
      if (!peerId) return;
      joinedRooms.delete(roomId);
      const room = this.rooms.get(roomId);
      if (room) {
        const entry = room.get(peerId);
        if (entry?.ws === ws) {
          room.delete(peerId);
        }
        if (room.size === 0) {
          this.rooms.delete(roomId);
        } else {
          this.broadcastRoomPeers(roomId);
        }
      }
    };

    const unsubVault = (vaultId: string) => {
      subscribedVaults.delete(vaultId);
      const set = this.vaultSubscribers.get(vaultId);
      if (set) {
        set.delete(ws);
        if (set.size === 0) this.vaultSubscribers.delete(vaultId);
      }
    };

    ws.on('message', (raw) => {
      const now = Date.now();
      if (now - msgWindowStart > WS_RATE_WINDOW_MS) {
        msgWindowStart = now;
        msgWindowCount = 0;
      }
      msgWindowCount += 1;
      if (msgWindowCount > WS_RATE_MAX_MSGS) {
        ws.close(4429, 'Rate limit exceeded');
        return;
      }

      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      } catch {
        return;
      }

      const type = msg.type;
      if (type === 'auth') {
        if (!isAuthEnforced(this.authCfg)) {
          authenticated = true;
          principal = {
            id: this.authCfg.localOnly ? 'local-only' : 'dev-open',
            kind: 'local-only',
            label: 'Local Unauthenticated',
            scopes: ['*'],
            vaultIds: ['*'],
          };
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'auth-ok' }));
          }
          return;
        }
        const presented = typeof msg.token === 'string' ? msg.token.trim() : '';
        const resolved = presented ? resolvePresentedPrincipal(this.authCfg, presented) : null;
        if (resolved) {
          authenticated = true;
          principal = resolved;
          if (authTimer) clearTimeout(authTimer);
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'auth-ok' }));
          }
        } else {
          ws.close(4403, 'Invalid sync token');
        }
        return;
      }

      if (type === 'ping') {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'pong', ts: now }));
        }
        return;
      }

      if (!authenticated) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'error', error: 'Authenticate before sending messages.' }));
        }
        return;
      }

      if (type === 'vault:subscribe') {
        const vaultId = sanitizeSegment(msg.vaultId);
        if (!vaultId) return;
        if (!principal || !principalCanAccessVault(principal, vaultId)) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'error', error: 'Forbidden: token cannot subscribe to this vault.' }));
          }
          return;
        }
        if (principal.deviceId) {
          const dev = this.authCfg.store.listDevices(vaultId).find((d) => d.deviceId === principal?.deviceId);
          if (dev?.status === 'revoked') {
            ws.close(4403, 'Device revoked');
            return;
          }
        }
        let set = this.vaultSubscribers.get(vaultId);
        if (!set) {
          set = new Set();
          this.vaultSubscribers.set(vaultId, set);
        }
        set.add(ws);
        subscribedVaults.add(vaultId);
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'vault:subscribed', vaultId }));
        }
        return;
      }

      if (type === 'vault:unsubscribe') {
        const vaultId = sanitizeSegment(msg.vaultId);
        if (vaultId) unsubVault(vaultId);
        return;
      }

      const roomId = sanitizeSegment(msg.roomId);
      if (!roomId) return;

      if (type === 'join') {
        if (!joinedRooms.has(roomId) && joinedRooms.size >= MAX_ROOMS_PER_SOCKET) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'error', error: 'Room limit reached for connection.' }));
          }
          return;
        }
        let room = this.rooms.get(roomId);
        if (!room) {
          room = new Map();
          this.rooms.set(roomId, room);
        }
        if (!joinedRooms.has(roomId) && room.size >= MAX_ROOM_PEERS) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'error', error: 'Room is full.' }));
          }
          return;
        }

        const requestedPeerId = sanitizeSegment(msg.peerId);
        const existingSlot = requestedPeerId ? room.get(requestedPeerId) : undefined;
        const peerId =
          requestedPeerId && (!existingSlot || existingSlot.ws === ws)
            ? requestedPeerId
            : `peer-${crypto.randomBytes(6).toString('hex')}`;
        const handle = typeof msg.handle === 'string' ? msg.handle.trim().slice(0, 80) : 'Anonymous';

        room.set(peerId, { ws, peerId, handle });
        joinedRooms.set(roomId, peerId);
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'joined', roomId, peerId }));
        }
        this.broadcastRoomPeers(roomId);
        return;
      }

      if (type === 'leave') {
        leaveRoom(roomId);
        return;
      }

      if (type === 'relay' || type === 'talk-signal') {
        const senderPeerId = joinedRooms.get(roomId);
        const room = this.rooms.get(roomId);
        if (!senderPeerId || !room) return;
        const targetPeerId = sanitizeSegment(msg.targetPeerId);
        const outbound = JSON.stringify({
          type,
          roomId,
          fromPeerId: senderPeerId,
          channel: typeof msg.channel === 'string' ? msg.channel.slice(0, 40) : undefined,
          payload: msg.payload,
          signal: msg.signal,
        });

        if (targetPeerId) {
          const dest = room.get(targetPeerId);
          if (dest && dest.ws.readyState === WebSocket.OPEN) {
            dest.ws.send(outbound);
          }
          return;
        }

        for (const [pid, member] of room) {
          if (pid !== senderPeerId && member.ws.readyState === WebSocket.OPEN) {
            member.ws.send(outbound);
          }
        }
      }
    });

    ws.on('close', () => {
      if (authTimer) clearTimeout(authTimer);
      for (const roomId of Array.from(joinedRooms.keys())) {
        leaveRoom(roomId);
      }
      for (const vaultId of Array.from(subscribedVaults)) {
        unsubVault(vaultId);
      }
    });
  }
}
