/**
 * @file recentItems.ts
 * @description Vault-scoped runtime-only recent items tracker for the Command Palette.
 * Never persists document titles, contact handles, or thread previews to plaintext
 * localStorage; automatically wiped whenever the vault locks or switches.
 */

import type { WorkspaceModule } from './types';
import { getActiveVaultId } from './vaultScope';

export interface RecentItemEntry {
  id: string;
  kind: 'doc' | 'drive' | 'contact' | 'thread';
  module: WorkspaceModule;
  label: string;
  subtitle?: string;
  visitedAt: number;
}

const LEGACY_STORAGE_KEY = 'nw-recent-items-v1';
const MAX_ITEMS = 8;

const recentsByVault = new Map<string, RecentItemEntry[]>();

function purgeLegacyLocalStorageEntry(): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.removeItem(LEGACY_STORAGE_KEY);
  } catch {
    // Ignore storage access errors in restricted iframes
  }
}

export function getRecentItems(vaultId = getActiveVaultId()): RecentItemEntry[] {
  purgeLegacyLocalStorageEntry();
  return [...(recentsByVault.get(vaultId) ?? [])];
}

export function recordRecentItem(
  entry: Omit<RecentItemEntry, 'visitedAt'>,
  vaultId = getActiveVaultId()
): void {
  purgeLegacyLocalStorageEntry();
  const existing = (recentsByVault.get(vaultId) ?? []).filter(
    (item) => !(item.kind === entry.kind && item.id === entry.id)
  );
  const next: RecentItemEntry[] = [
    { ...entry, visitedAt: Date.now() },
    ...existing,
  ].slice(0, MAX_ITEMS);
  recentsByVault.set(vaultId, next);
}

export function clearRecentItems(vaultId?: string): void {
  purgeLegacyLocalStorageEntry();
  if (vaultId) {
    recentsByVault.delete(vaultId);
  } else {
    recentsByVault.clear();
  }
}
