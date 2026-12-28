/**
 * @file vaultScope.ts
 * @description Active vault + isolated Self/Work mode scope for Afno Workspace.
 * A single cryptographic identity vault (`baseVaultId`) seamlessly owns two
 * strictly partitioned workspace scopes:
 *  - 'self' -> `<baseVaultId>` (backward compatible with all existing records)
 *  - 'work' -> `<baseVaultId>:work`
 * All workspace stores (Mail, Docs, Sheets, Boards, Drive, Photos, Calendar,
 * Contacts, Trash, Aliases, Custom Domains, Clipboard, Linked Folders, Devices)
 * partition strictly by this composed scope ID.
 */

import type { WorkspaceMode } from './types';

export const DEFAULT_VAULT_ID = 'primary';
export const DEFAULT_WORKSPACE_MODE: WorkspaceMode = 'self';

let currentBaseVaultId: string = DEFAULT_VAULT_ID;
let currentMode: WorkspaceMode = DEFAULT_WORKSPACE_MODE;

export function composeScopeId(
  baseVaultId: string,
  mode: WorkspaceMode = DEFAULT_WORKSPACE_MODE
): string {
  const clean = baseVaultId && baseVaultId.trim() ? baseVaultId.trim() : DEFAULT_VAULT_ID;
  const base = clean.endsWith(':work') ? clean.slice(0, -5) : clean;
  return mode === 'work' ? `${base}:work` : base;
}

export function getActiveBaseVaultId(): string {
  return currentBaseVaultId || DEFAULT_VAULT_ID;
}

export function setActiveBaseVaultId(vaultId: string | null | undefined): void {
  const raw = vaultId && vaultId.trim() ? vaultId.trim() : DEFAULT_VAULT_ID;
  currentBaseVaultId = raw.endsWith(':work') ? raw.slice(0, -5) : raw;
}

export function getActiveMode(): WorkspaceMode {
  return currentMode;
}

export function setActiveMode(mode: WorkspaceMode | null | undefined): void {
  currentMode = mode === 'work' ? 'work' : 'self';
}

/** Returns the composed scope ID (`<base>` for Self, `<base>:work` for Work). */
export function getActiveVaultId(): string {
  return composeScopeId(currentBaseVaultId, currentMode);
}

/** Backward-compatible setter; accepts either a base vault ID or a composed scope ID. */
export function setActiveVaultId(vaultId: string | null | undefined): void {
  const raw = vaultId && vaultId.trim() ? vaultId.trim() : DEFAULT_VAULT_ID;
  if (raw.endsWith(':work')) {
    currentBaseVaultId = raw.slice(0, -5) || DEFAULT_VAULT_ID;
    currentMode = 'work';
  } else {
    currentBaseVaultId = raw;
  }
}

/** True if a stored record belongs to either Self or Work mode of `baseVaultId`. */
export function isScopeOfBaseVault(recordVaultId: string | undefined, baseVaultId: string): boolean {
  const owner = recordVaultId && recordVaultId.trim() ? recordVaultId.trim() : DEFAULT_VAULT_ID;
  const cleanBase = baseVaultId && baseVaultId.trim() ? baseVaultId.trim() : DEFAULT_VAULT_ID;
  return owner === cleanBase || owner === `${cleanBase}:work`;
}

/** Returns true when a stored record belongs to the currently active vault + mode scope. */
export function belongsToVault(
  record: { vaultId?: string } | null | undefined,
  vaultId: string = getActiveVaultId()
): boolean {
  if (!record) return false;
  const owner = record.vaultId && record.vaultId.trim() ? record.vaultId : DEFAULT_VAULT_ID;
  return owner === vaultId;
}

/** Stamps a record with the active vault + mode scope before persisting to Dexie. */
export function withVaultScope<T extends { vaultId?: string }>(
  record: T,
  vaultId: string = getActiveVaultId()
): T {
  return {
    ...record,
    vaultId: record.vaultId && record.vaultId.trim() ? record.vaultId : vaultId,
  };
}

/** Filters an array of records down to the active vault + mode scope. */
export function filterByVault<T extends { vaultId?: string }>(
  items: T[],
  vaultId: string = getActiveVaultId()
): T[] {
  return items.filter((item) => belongsToVault(item, vaultId));
}
