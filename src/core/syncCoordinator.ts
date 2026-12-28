/**
 * @file syncCoordinator.ts
 * @description Live automatic background delta sync coordinator with WebSocket
 * wake-up notifications, baseSeq conflict queueing, and instant remote device
 * revocation listeners.
 */

import {
  deriveBackupVaultId,
  validateServerUrl,
  type RemoteDeltaConflict,
} from './byoServer';
import { db } from './db';
import { getSessionDek } from './sessionDek';
import { decryptSyncRecord, runEncryptedWorkspaceSync, type DeltaEntityKind } from './syncEngine';
import type { ByoServerConfig, VaultRecord } from './types';
import { getActiveVaultId, withVaultScope } from './vaultScope';

export interface SyncConflictItem {
  id: string;
  entityId: string;
  kind: DeltaEntityKind;
  title: string;
  localUpdatedAt: number;
  remoteUpdatedAt: number;
  remoteDeviceId: string;
  localPreview: string;
  remotePreview: string;
  localRecord: Record<string, unknown>;
  remoteRecord: Record<string, unknown>;
  serverSeq: number;
}

export type SyncStateKind = 'idle' | 'syncing' | 'offline' | 'conflict' | 'error';

export interface SyncCoordinatorSnapshot {
  state: SyncStateKind;
  lastSyncedAt: number | null;
  lastError: string | null;
  conflicts: SyncConflictItem[];
  wsConnected: boolean;
}

type Listener = (snap: SyncCoordinatorSnapshot) => void;

function buildPreview(kind: DeltaEntityKind, record: Record<string, unknown>): { title: string; preview: string } {
  const title =
    typeof record.title === 'string' && record.title.trim()
      ? record.title
      : typeof record.name === 'string' && record.name.trim()
      ? record.name
      : `${kind} (${String(record.id || '').slice(0, 8)})`;
  let preview = '';
  if (typeof record.body === 'string') preview = record.body.slice(0, 220);
  else if (typeof record.markdown === 'string') preview = record.markdown.slice(0, 220);
  else if (typeof record.description === 'string') preview = record.description.slice(0, 220);
  else if (Array.isArray(record.columns)) preview = `${record.columns.length} columns`;
  else if (typeof record.email === 'string') preview = record.email;
  else if (typeof record.handle === 'string') preview = record.handle;
  else preview = JSON.stringify(record).slice(0, 180);
  return { title, preview };
}

class SyncCoordinator {
  private ws: WebSocket | null = null;
  private pollTimer: number | null = null;
  private syncInFlight = false;
  private currentConfig: ByoServerConfig | null = null;
  private currentVault: VaultRecord | null = null;
  private currentDeviceId = 'primary-browser';
  private onDeviceRevokedCb: ((deviceId: string) => void) | null = null;
  private listeners = new Set<Listener>();

  private snapshot: SyncCoordinatorSnapshot = {
    state: 'idle',
    lastSyncedAt: null,
    lastError: null,
    conflicts: [],
    wsConnected: false,
  };

  public subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    listener(this.snapshot);
    return () => this.listeners.delete(listener);
  }

  public getSnapshot(): SyncCoordinatorSnapshot {
    return this.snapshot;
  }

  private emit(patch: Partial<SyncCoordinatorSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const l of this.listeners) l(this.snapshot);
  }

  public start(
    config: ByoServerConfig | undefined,
    vault: VaultRecord | null,
    deviceId: string,
    onDeviceRevoked?: (deviceId: string) => void
  ): void {
    this.stop();
    this.currentConfig = config ?? null;
    this.currentVault = vault;
    this.currentDeviceId = deviceId || 'primary-browser';
    this.onDeviceRevokedCb = onDeviceRevoked ?? null;

    if (!config?.enabled || !config.baseUrl.trim() || !vault) {
      this.emit({ state: 'idle', wsConnected: false });
      return;
    }

    const check = validateServerUrl(config.baseUrl);
    if (!check.valid) {
      this.emit({ state: 'error', lastError: check.error ?? 'Invalid sync URL' });
      return;
    }

    void this.connectWs(check.normalized, config, vault);

    // Fallback background sync pulse every 45 seconds when online
    this.pollTimer = window.setInterval(() => {
      if (navigator.onLine && getSessionDek()) {
        void this.triggerSync();
      } else if (!navigator.onLine) {
        this.emit({ state: 'offline' });
      }
    }, 45_000);
  }

  public stop(): void {
    if (this.pollTimer !== null) {
      window.clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // Ignore close errors
      }
      this.ws = null;
    }
    this.emit({ wsConnected: false });
  }

  private async connectWs(normalizedUrl: string, config: ByoServerConfig, vault: VaultRecord): Promise<void> {
    try {
      const wsBase = normalizedUrl.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
      const vaultHash = await deriveBackupVaultId(vault.fingerprint);
      const ws = new WebSocket(`${wsBase}/v1/ws`);
      this.ws = ws;

      ws.addEventListener('open', () => {
        if (config.apiToken?.trim()) {
          ws.send(JSON.stringify({ type: 'auth', token: config.apiToken.trim() }));
        } else {
          ws.send(JSON.stringify({ type: 'vault:subscribe', vaultId: vaultHash }));
        }
        this.emit({ wsConnected: true });
      });

      ws.addEventListener('message', (evt) => {
        try {
          const msg = JSON.parse(String(evt.data)) as {
            type?: string;
            deviceId?: string;
            deviceIds?: string[];
          };
          if (msg.type === 'auth-ok') {
            ws.send(JSON.stringify({ type: 'vault:subscribe', vaultId: vaultHash }));
            return;
          }
          if (msg.type === 'device:revoked' && msg.deviceId) {
            this.onDeviceRevokedCb?.(msg.deviceId);
            return;
          }
          if (msg.type === 'sync:updated') {
            const onlySelf =
              Array.isArray(msg.deviceIds) &&
              msg.deviceIds.length === 1 &&
              msg.deviceIds[0] === this.currentDeviceId;
            if (!onlySelf && getSessionDek()) {
              void this.triggerSync();
            }
          }
        } catch {
          // Ignore malformed frame
        }
      });

      ws.addEventListener('close', () => {
        if (this.ws === ws) this.ws = null;
        this.emit({ wsConnected: false });
      });
    } catch {
      this.emit({ wsConnected: false });
    }
  }

  public async triggerSync(): Promise<void> {
    if (this.syncInFlight || !this.currentConfig?.enabled || !this.currentVault) return;
    if (!getSessionDek()) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      this.emit({ state: 'offline' });
      return;
    }

    this.syncInFlight = true;
    this.emit({ state: 'syncing', lastError: null });
    try {
      await runEncryptedWorkspaceSync(this.currentConfig, this.currentVault, this.currentDeviceId);
      const hasConflicts = this.snapshot.conflicts.length > 0;
      this.emit({
        state: hasConflicts ? 'conflict' : 'idle',
        lastSyncedAt: Date.now(),
        lastError: null,
      });
    } catch (err) {
      this.emit({
        state: 'error',
        lastError: err instanceof Error ? err.message : 'Sync failed.',
      });
    } finally {
      this.syncInFlight = false;
    }
  }

  public async enqueueRemoteConflicts(
    rawConflicts: RemoteDeltaConflict[],
    localLookup: (kind: DeltaEntityKind, id: string) => Promise<Record<string, unknown> | undefined>
  ): Promise<void> {
    const dek = getSessionDek();
    if (!dek || rawConflicts.length === 0) return;
    const added: SyncConflictItem[] = [];
    for (const c of rawConflicts) {
      try {
        const decoded = await decryptSyncRecord(dek, c.serverDelta);
        const localRec = (await localLookup(decoded.kind, c.id)) || {};
        const localP = buildPreview(decoded.kind, localRec);
        const remoteP = buildPreview(decoded.kind, decoded.record as Record<string, unknown>);
        added.push({
          id: `${decoded.kind}:${c.id}:${c.serverSeq}`,
          entityId: c.id,
          kind: decoded.kind,
          title: localP.title || remoteP.title,
          localUpdatedAt: typeof localRec.updatedAt === 'number' ? localRec.updatedAt : Date.now(),
          remoteUpdatedAt: c.serverUpdatedAt,
          remoteDeviceId: c.serverDeviceId,
          localPreview: localP.preview,
          remotePreview: remoteP.preview,
          localRecord: localRec,
          remoteRecord: decoded.record as Record<string, unknown>,
          serverSeq: c.serverSeq,
        });
      } catch {
        // Ignore undecryptable conflict
      }
    }
    if (added.length > 0) {
      const merged = [...this.snapshot.conflicts];
      for (const a of added) {
        if (!merged.some((m) => m.entityId === a.entityId && m.kind === a.kind)) {
          merged.push(a);
        }
      }
      this.emit({ conflicts: merged, state: 'conflict' });
    }
  }

  public async resolveConflict(
    conflictId: string,
    choice: 'mine' | 'remote' | 'both'
  ): Promise<void> {
    const target = this.snapshot.conflicts.find((c) => c.id === conflictId);
    if (!target) return;
    const vaultId = getActiveVaultId();
    const now = Date.now();

    const putRecord = async (kind: DeltaEntityKind, rec: Record<string, unknown>) => {
      const scoped = withVaultScope(rec as { vaultId?: string }, vaultId);
      if (kind === 'doc') await db.docs.put(scoped as never);
      else if (kind === 'sheet') await db.sheets.put(scoped as never);
      else if (kind === 'board') await db.boards.put(scoped as never);
      else if (kind === 'calendar') await db.calendarEvents.put(scoped as never);
      else if (kind === 'contact') await db.contacts.put(scoped as never);
      else if (kind === 'driveNode') await db.driveNodes.put(scoped as never);
    };

    if (choice === 'mine') {
      await putRecord(target.kind, { ...target.localRecord, updatedAt: now });
    } else if (choice === 'remote') {
      await putRecord(target.kind, { ...target.remoteRecord, updatedAt: now });
    } else {
      const copyId = `${target.entityId}-copy-${Math.random().toString(36).slice(2, 6)}`;
      const copyTitle = `${target.title} (Remote Copy)`;
      await putRecord(target.kind, {
        ...target.remoteRecord,
        id: copyId,
        title: target.remoteRecord.title ? copyTitle : undefined,
        name: target.remoteRecord.name ? copyTitle : undefined,
        updatedAt: now,
      });
    }

    const next = this.snapshot.conflicts.filter((c) => c.id !== conflictId);
    this.emit({
      conflicts: next,
      state: next.length > 0 ? 'conflict' : 'idle',
    });
  }
}

export const syncCoordinator = new SyncCoordinator();
