/**
 * @file safeAsync.ts
 * @description React mount-safety hooks, error-resilient Dexie query wrappers,
 * and live local workspace diagnostic runner for the Settings Health Check tab.
 */

import { useCallback, useEffect, useRef } from 'react';
import { db, getStorageStatus } from './db';

export interface DiagnosticEvent {
  id: string;
  scope: string;
  message: string;
  timestamp: number;
}

const MAX_EVENTS = 25;
const diagnosticEvents: DiagnosticEvent[] = [];

export function recordDiagnostic(scope: string, error: unknown): void {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : 'Unexpected runtime error';
  diagnosticEvents.unshift({
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    scope,
    message,
    timestamp: Date.now(),
  });
  if (diagnosticEvents.length > MAX_EVENTS) {
    diagnosticEvents.length = MAX_EVENTS;
  }
}

export function getRecentDiagnostics(): DiagnosticEvent[] {
  return [...diagnosticEvents];
}

export function clearDiagnostics(): void {
  diagnosticEvents.length = 0;
}

/** Wraps a Dexie or async read/write call so exceptions are captured cleanly instead of causing unhandled rejections. */
export async function safeDbQuery<T>(
  operation: () => Promise<T>,
  fallback: T,
  scope = 'dexie'
): Promise<T> {
  try {
    return await operation();
  } catch (err) {
    recordDiagnostic(scope, err);
    return fallback;
  }
}

/** Tracks whether the hosting React component is still mounted before updating state after awaits. */
export function useMountedRef(): React.MutableRefObject<boolean> {
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  return mountedRef;
}

/** Returns a stable function identity that always invokes the latest closure without re-triggering effects. */
export function useStableCallback<T extends (...args: never[]) => unknown>(fn: T): T {
  const fnRef = useRef<T>(fn);
  fnRef.current = fn;
  return useCallback(((...args: Parameters<T>) => fnRef.current(...args)) as T, []);
}

export interface TableHealthRow {
  name: string;
  count: number;
  ok: boolean;
  error?: string;
}

export interface WorkspaceHealthReport {
  checkedAt: number;
  dbOpen: boolean;
  dbName: string;
  schemaVersion: number;
  tables: TableHealthRow[];
  storage: {
    persisted: boolean;
    usageBytes: number;
    quotaBytes: number;
    opfsAvailable: boolean;
  };
  cryptoAvailable: boolean;
  secureContext: boolean;
  staleNonceCount: number;
  runtimeErrors: DiagnosticEvent[];
}

export async function runWorkspaceHealthCheck(): Promise<WorkspaceHealthReport> {
  const storage = await getStorageStatus();
  let dbOpen = false;
  try {
    if (!db.isOpen()) {
      await db.open();
    }
    dbOpen = db.isOpen();
  } catch (err) {
    recordDiagnostic('db.open', err);
  }

  const tableEntries: Array<[string, () => Promise<number>]> = [
    ['prefs', () => db.prefs.count()],
    ['vault', () => db.vault.count()],
    ['devices', () => db.devices.count()],
    ['contacts', () => db.contacts.count()],
    ['messages', () => db.messages.count()],
    ['seenNonces', () => db.seenNonces.count()],
    ['docs', () => db.docs.count()],
    ['docUpdates', () => db.docUpdates.count()],
    ['driveNodes', () => db.driveNodes.count()],
    ['driveBlobs', () => db.driveBlobs.count()],
    ['trash', () => db.trash.count()],
    ['linkedFolders', () => db.linkedFolders.count()],
    ['clipboardHistory', () => db.clipboardHistory.count()],
  ];

  const tables: TableHealthRow[] = await Promise.all(
    tableEntries.map(async ([name, getCount]) => {
      try {
        const count = await getCount();
        return { name, count, ok: true };
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Query failed';
        recordDiagnostic(`table:${name}`, err);
        return { name, count: 0, ok: false, error: message };
      }
    })
  );

  const cutoff = Date.now() - 14 * 86_400_000;
  const staleNonceCount = await safeDbQuery(
    () => db.seenNonces.where('seenAt').belowOrEqual(cutoff).count(),
    0,
    'nonces.stale'
  );

  const cryptoAvailable = Boolean(
    typeof window !== 'undefined' && window.crypto && window.crypto.subtle
  );
  const secureContext = typeof window !== 'undefined' ? Boolean(window.isSecureContext) : false;

  return {
    checkedAt: Date.now(),
    dbOpen,
    dbName: db.name,
    schemaVersion: db.verno,
    tables,
    storage,
    cryptoAvailable,
    secureContext,
    staleNonceCount,
    runtimeErrors: getRecentDiagnostics(),
  };
}

export async function pruneStaleNonces(days = 14): Promise<number> {
  const cutoff = Date.now() - days * 86_400_000;
  return safeDbQuery(
    async () => {
      const keys = await db.seenNonces.where('seenAt').belowOrEqual(cutoff).primaryKeys();
      if (keys.length > 0) {
        await db.seenNonces.bulkDelete(keys);
      }
      return keys.length;
    },
    0,
    'nonces.prune'
  );
}
