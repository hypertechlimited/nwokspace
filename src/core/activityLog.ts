/**
 * @file activityLog.ts
 * @description Local-first encrypted workspace audit & activity trail scoped per vault.
 */

import { randomId } from './crypto';
import { db } from './db';
import type { ActivityAuditRecord } from './types';
import { filterByVault, getActiveVaultId } from './vaultScope';

const MAX_ACTIVITY_PER_VAULT = 400;

export async function recordActivity(input: {
  actorHandle?: string;
  action: string;
  targetKind: string;
  targetTitle: string;
  detail?: string;
}): Promise<ActivityAuditRecord> {
  const vaultId = getActiveVaultId();
  const entry: ActivityAuditRecord = {
    id: `act-${randomId(8)}`,
    actorHandle: input.actorHandle || 'local-vault',
    action: input.action,
    targetKind: input.targetKind,
    targetTitle: input.targetTitle,
    detail: input.detail,
    timestamp: Date.now(),
    vaultId,
  };
  await db.activityLogs.put(entry);

  try {
    const allForVault = filterByVault(
      await db.activityLogs.orderBy('timestamp').reverse().toArray(),
      vaultId
    );
    if (allForVault.length > MAX_ACTIVITY_PER_VAULT) {
      const staleIds = allForVault.slice(MAX_ACTIVITY_PER_VAULT).map((r) => r.id);
      if (staleIds.length > 0) {
        await db.activityLogs.bulkDelete(staleIds);
      }
    }
  } catch {
    // Non-fatal pruning error
  }

  return entry;
}
