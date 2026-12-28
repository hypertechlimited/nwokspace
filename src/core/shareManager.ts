/**
 * @file shareManager.ts
 * @description Manages cryptographic #fragment share capabilities with roles,
 * expiry windows, and local + server revocation tracking.
 */

import { recordActivity } from './activityLog';
import { registerRemoteShare, revokeRemoteShare } from './byoServer';
import { randomId } from './crypto';
import { db } from './db';
import type { ByoServerConfig, ShareCapabilityRecord, ShareRole } from './types';
import { filterByVault, getActiveVaultId } from './vaultScope';

export type ShareTtlOption = 'none' | '1h' | '24h' | '7d';

export function computeExpiryTimestamp(ttl: ShareTtlOption, now = Date.now()): number | undefined {
  if (ttl === '1h') return now + 3_600_000;
  if (ttl === '24h') return now + 86_400_000;
  if (ttl === '7d') return now + 7 * 86_400_000;
  return undefined;
}

export function isShareCurrentlyValid(
  share: Pick<ShareCapabilityRecord, 'revoked' | 'expiresAt'>,
  now = Date.now()
): boolean {
  if (share.revoked) return false;
  if (share.expiresAt && share.expiresAt <= now) return false;
  return true;
}

export async function createShareCapability(params: {
  resourceKind: 'doc' | 'drive' | 'sheet';
  resourceId: string;
  resourceTitle: string;
  role: ShareRole;
  ttl: ShareTtlOption;
  url: string;
  ivB64?: string;
  ciphertextB64?: string;
  name?: string;
  mimeType?: string;
  size?: number;
  byoServer?: ByoServerConfig;
  actorHandle?: string;
}): Promise<ShareCapabilityRecord> {
  const now = Date.now();
  const id = `shr-${randomId(6)}`;
  const expiresAt = computeExpiryTimestamp(params.ttl, now);
  const record: ShareCapabilityRecord = {
    id,
    resourceKind: params.resourceKind,
    resourceId: params.resourceId,
    resourceTitle: params.resourceTitle,
    role: params.role,
    url: params.url,
    revoked: false,
    expiresAt,
    createdAt: now,
    vaultId: getActiveVaultId(),
  };

  await db.shareCapabilities.put(record);

  if (
    params.byoServer?.enabled &&
    params.byoServer.baseUrl &&
    params.ivB64 &&
    params.ciphertextB64
  ) {
    try {
      await registerRemoteShare(params.byoServer, {
        id,
        resourceKind: params.resourceKind,
        resourceId: params.resourceId,
        role: params.role,
        expiresAt,
        ivB64: params.ivB64,
        ciphertextB64: params.ciphertextB64,
        name: params.name,
        mimeType: params.mimeType,
        size: params.size,
      });
    } catch {
      // Offline local capability record still created safely
    }
  }

  await recordActivity({
    actorHandle: params.actorHandle,
    action: 'share:create',
    targetKind: params.resourceKind,
    targetTitle: params.resourceTitle,
    detail: `Role: ${params.role}${expiresAt ? ` · Expires ${new Date(expiresAt).toLocaleString()}` : ''}`,
  });

  return record;
}

export async function listSharesForResource(resourceId: string): Promise<ShareCapabilityRecord[]> {
  const all = filterByVault(
    await db.shareCapabilities.orderBy('createdAt').reverse().toArray()
  );
  return all.filter((s) => s.resourceId === resourceId);
}

export async function revokeShareCapability(
  shareId: string,
  byoServer?: ByoServerConfig,
  actorHandle?: string
): Promise<void> {
  const existing = await db.shareCapabilities.get(shareId);
  await db.shareCapabilities.update(shareId, { revoked: true });
  if (byoServer?.enabled && byoServer.baseUrl) {
    try {
      await revokeRemoteShare(byoServer, shareId);
    } catch {
      // Continue cleanly offline
    }
  }
  await recordActivity({
    actorHandle,
    action: 'share:revoke',
    targetKind: existing?.resourceKind ?? 'drive',
    targetTitle: existing?.resourceTitle ?? shareId,
    detail: `Revoked capability ${shareId}`,
  });
}
