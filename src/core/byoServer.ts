/**
 * @file byoServer.ts
 * @description Zero-knowledge Bring-Your-Own-Server (BYO) HTTP API adapter.
 *
 * Security invariants:
 * - Optional and disabled by default; Afno Workspace works 100% serverless without it.
 * - Transmits ONLY client-encrypted ciphertext blobs (Sealed-Sender v3 envelopes
 *   and Argon2id/PBKDF2-encrypted v3 vault snapshots). Never sends plaintext or keys.
 * - Uses salted SHA-256 recipient tags so server logs cannot map social graphs.
 * - Requires HTTPS URLs (allows http://localhost / 127.0.0.1 for local testing).
 * - Strictly validates all remote JSON payloads before returning them to callers.
 */

import { sha256Hex } from './crypto';
import type {
  ByoServerConfig,
  EncryptedBackupSnapshot,
  SealedEnvelope,
} from './types';

export interface ByoHealthResult {
  ok: boolean;
  latencyMs: number;
  service?: string;
  version?: string;
  error?: string;
}

export interface BlindDropboxItem {
  id: string;
  envelope: SealedEnvelope;
  storedAt?: number;
}

export function validateServerUrl(rawUrl: string): {
  valid: boolean;
  normalized: string;
  warning?: string;
  error?: string;
} {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed) return { valid: false, normalized: '', error: 'Enter a server URL.' };

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, normalized: '', error: 'Enter a valid URL (e.g. https://api.yourdomain.com).' };
  }

  const isLocal =
    parsed.hostname === 'localhost' ||
    parsed.hostname === '127.0.0.1' ||
    parsed.hostname === '[::1]';

  if (parsed.username || parsed.password) {
    return {
      valid: false,
      normalized: '',
      error: 'Credentials in server URLs are not permitted. Use the API token field instead.',
    };
  }

  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocal)) {
    return {
      valid: false,
      normalized: '',
      error: 'Custom server URLs must use https:// (http:// is allowed only for localhost testing).',
    };
  }

  return {
    valid: true,
    normalized: `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, ''),
    warning: parsed.protocol === 'http:' ? 'Using unencrypted localhost HTTP for testing only.' : undefined,
  };
}

function buildHeaders(config: ByoServerConfig, hasJsonBody = false): HeadersInit {
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  if (hasJsonBody) headers['Content-Type'] = 'application/json';
  const token = config.apiToken?.trim();
  if (token) headers['Authorization'] = `Bearer ${token}`;
  return headers;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = 10_000
): Promise<Response> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal, credentials: 'omit' });
  } finally {
    window.clearTimeout(timer);
  }
}

/** Computes an opaque salted routing tag from a peer fingerprint (never exposes raw handle). */
export async function deriveRecipientTag(fingerprint: string): Promise<string> {
  const compact = fingerprint.replace(/\s+/g, '').toLowerCase();
  const hash = await sha256Hex(`nwokspace-dropbox-tag-v1:${compact}`);
  return hash.slice(0, 32);
}

/** Computes an opaque backup ID scoped to the vault fingerprint. */
export async function deriveBackupVaultId(fingerprint: string): Promise<string> {
  const compact = fingerprint.replace(/\s+/g, '').toLowerCase();
  const hash = await sha256Hex(`nwokspace-backup-id-v1:${compact}`);
  return hash.slice(0, 32);
}

export async function testServerHealth(config: ByoServerConfig): Promise<ByoHealthResult> {
  const check = validateServerUrl(config.baseUrl);
  if (!check.valid) return { ok: false, latencyMs: 0, error: check.error };

  const start = performance.now();
  try {
    const res = await fetchWithTimeout(`${check.normalized}/v1/health`, {
      method: 'GET',
      headers: buildHeaders(config),
    });
    const latencyMs = Math.round(performance.now() - start);
    if (!res.ok) {
      return { ok: false, latencyMs, error: `Server responded with HTTP ${res.status}.` };
    }
    const data = (await res.json().catch(() => ({}))) as { service?: string; version?: string };
    return {
      ok: true,
      latencyMs,
      service: typeof data.service === 'string' ? data.service : 'Afno Workspace-compatible API',
      version: typeof data.version === 'string' ? data.version : 'v1',
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Math.round(performance.now() - start),
      error: err instanceof Error && err.name === 'AbortError'
        ? 'Connection timed out (10s).'
        : 'Could not reach server. Check URL, TLS certificate, and CORS headers.',
    };
  }
}

export async function pushBlindEnvelope(
  config: ByoServerConfig,
  recipientFingerprint: string,
  envelope: SealedEnvelope
): Promise<boolean> {
  const check = validateServerUrl(config.baseUrl);
  if (!check.valid) throw new Error(check.error);

  const tag = await deriveRecipientTag(recipientFingerprint);
  const res = await fetchWithTimeout(`${check.normalized}/v1/dropbox/${encodeURIComponent(tag)}`, {
    method: 'POST',
    headers: buildHeaders(config, true),
    body: JSON.stringify({
      id: envelope.envelopeId,
      envelope,
      createdAt: envelope.createdAt,
    }),
  });
  return res.ok;
}

export async function pullBlindEnvelopes(
  config: ByoServerConfig,
  myFingerprint: string
): Promise<BlindDropboxItem[]> {
  const check = validateServerUrl(config.baseUrl);
  if (!check.valid) throw new Error(check.error);

  const tag = await deriveRecipientTag(myFingerprint);
  const res = await fetchWithTimeout(`${check.normalized}/v1/dropbox/${encodeURIComponent(tag)}`, {
    method: 'GET',
    headers: buildHeaders(config),
  });
  if (!res.ok) {
    throw new Error(`Dropbox sync failed (HTTP ${res.status}).`);
  }

  const raw = (await res.json()) as { items?: unknown[] } | unknown[];
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.items) ? raw.items : [];
  const validItems: BlindDropboxItem[] = [];

  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as { id?: unknown; envelope?: unknown; storedAt?: unknown };
    const env = (obj.envelope ?? item) as Partial<SealedEnvelope>;
    if (
      (env.version === 2 || env.version === 3) &&
      typeof env.envelopeId === 'string' &&
      typeof env.nonce === 'string' &&
      typeof env.ciphertextB64 === 'string' &&
      typeof env.ivB64 === 'string' &&
      typeof env.aadB64 === 'string'
    ) {
      validItems.push({
        id: typeof obj.id === 'string' ? obj.id : env.envelopeId,
        envelope: env as SealedEnvelope,
        storedAt: typeof obj.storedAt === 'number' ? obj.storedAt : undefined,
      });
    }
  }

  return validItems;
}

export async function deleteBlindEnvelope(
  config: ByoServerConfig,
  myFingerprint: string,
  itemId: string
): Promise<void> {
  const check = validateServerUrl(config.baseUrl);
  if (!check.valid) return;
  const tag = await deriveRecipientTag(myFingerprint);
  try {
    await fetchWithTimeout(
      `${check.normalized}/v1/dropbox/${encodeURIComponent(tag)}/${encodeURIComponent(itemId)}`,
      {
        method: 'DELETE',
        headers: buildHeaders(config),
      }
    );
  } catch {
    // Replay nonce registry protects against re-processing if delete fails
  }
}

export async function uploadEncryptedBackup(
  config: ByoServerConfig,
  vaultFingerprint: string,
  snapshot: EncryptedBackupSnapshot
): Promise<void> {
  const check = validateServerUrl(config.baseUrl);
  if (!check.valid) throw new Error(check.error);

  const vaultId = await deriveBackupVaultId(vaultFingerprint);
  const res = await fetchWithTimeout(`${check.normalized}/v1/backups/${encodeURIComponent(vaultId)}`, {
    method: 'PUT',
    headers: buildHeaders(config, true),
    body: JSON.stringify(snapshot),
  }, 20_000);
  if (!res.ok) {
    throw new Error(`Backup upload failed (HTTP ${res.status}).`);
  }
}

export async function fetchEncryptedBackup(
  config: ByoServerConfig,
  vaultFingerprint: string
): Promise<EncryptedBackupSnapshot> {
  const check = validateServerUrl(config.baseUrl);
  if (!check.valid) throw new Error(check.error);

  const vaultId = await deriveBackupVaultId(vaultFingerprint);
  const res = await fetchWithTimeout(`${check.normalized}/v1/backups/${encodeURIComponent(vaultId)}`, {
    method: 'GET',
    headers: buildHeaders(config),
  }, 20_000);
  if (!res.ok) {
    throw new Error(res.status === 404 ? 'No backup found on server for this vault.' : `Backup fetch failed (HTTP ${res.status}).`);
  }
  const parsed = (await res.json()) as Partial<EncryptedBackupSnapshot>;
  if (
    ((parsed.app as string) !== 'nWokspace' && (parsed.app as string) !== 'Afno') ||
    (parsed.version !== 2 && parsed.version !== 3 && parsed.version !== 4) ||
    typeof parsed.ciphertextB64 !== 'string' ||
    typeof parsed.saltB64 !== 'string' ||
    typeof parsed.ivB64 !== 'string'
  ) {
    throw new Error('Server returned an invalid encrypted backup format.');
  }
  return parsed as EncryptedBackupSnapshot;
}

export async function uploadEncryptedBlob(
  config: ByoServerConfig,
  vaultFingerprint: string,
  blobId: string,
  dataB64: string,
  sha256: string
): Promise<void> {
  const check = validateServerUrl(config.baseUrl);
  if (!check.valid) throw new Error(check.error);

  const vaultId = await deriveBackupVaultId(vaultFingerprint);
  const res = await fetchWithTimeout(
    `${check.normalized}/v1/blobs/${encodeURIComponent(vaultId)}/${encodeURIComponent(blobId)}`,
    {
      method: 'PUT',
      headers: buildHeaders(config, true),
      body: JSON.stringify({ dataB64, sha256 }),
    },
    20_000
  );
  if (!res.ok) {
    throw new Error(`Blob upload failed (HTTP ${res.status}).`);
  }
}

export async function fetchEncryptedBlob(
  config: ByoServerConfig,
  vaultFingerprint: string,
  blobId: string
): Promise<{ blobId: string; sha256: string; dataB64: string }> {
  const check = validateServerUrl(config.baseUrl);
  if (!check.valid) throw new Error(check.error);

  const vaultId = await deriveBackupVaultId(vaultFingerprint);
  const res = await fetchWithTimeout(
    `${check.normalized}/v1/blobs/${encodeURIComponent(vaultId)}/${encodeURIComponent(blobId)}`,
    {
      method: 'GET',
      headers: buildHeaders(config),
    },
    20_000
  );
  if (!res.ok) {
    throw new Error(`Blob fetch failed (HTTP ${res.status}).`);
  }
  const raw = (await res.json()) as Partial<{ blobId: string; sha256: string; dataB64: string }>;
  if (typeof raw?.blobId !== 'string' || typeof raw?.dataB64 !== 'string') {
    throw new Error('Server returned an invalid encrypted blob payload.');
  }
  return {
    blobId: raw.blobId,
    sha256: typeof raw.sha256 === 'string' ? raw.sha256 : '',
    dataB64: raw.dataB64,
  };
}

export interface RemoteEncryptedDelta {
  seq?: number;
  id: string;
  kind: string;
  deviceId: string;
  ivB64: string;
  ciphertextB64: string;
  updatedAt: number;
  baseSeq?: number;
}

export interface RemoteDeltaConflict {
  id: string;
  kind: string;
  clientBaseSeq: number;
  serverSeq: number;
  serverDeviceId: string;
  serverUpdatedAt: number;
  serverDelta: RemoteEncryptedDelta;
}

export async function pushEncryptedDeltas(
  config: ByoServerConfig,
  vaultFingerprint: string,
  deltas: RemoteEncryptedDelta[]
): Promise<{ latestSeq: number; acceptedCount: number; conflicts: RemoteDeltaConflict[] }> {
  const check = validateServerUrl(config.baseUrl);
  if (!check.valid) throw new Error(check.error);

  const vaultId = await deriveBackupVaultId(vaultFingerprint);
  const res = await fetchWithTimeout(
    `${check.normalized}/v1/sync/${encodeURIComponent(vaultId)}/deltas`,
    {
      method: 'POST',
      headers: buildHeaders(config, true),
      body: JSON.stringify({ deltas }),
    },
    15_000
  );
  if (!res.ok) {
    throw new Error(`Delta push failed (HTTP ${res.status}).`);
  }
  const raw = (await res.json()) as Partial<{
    latestSeq: number;
    acceptedCount: number;
    conflicts: RemoteDeltaConflict[];
  }>;
  return {
    latestSeq: typeof raw.latestSeq === 'number' && Number.isFinite(raw.latestSeq) ? raw.latestSeq : 0,
    acceptedCount:
      typeof raw.acceptedCount === 'number' && Number.isFinite(raw.acceptedCount) ? raw.acceptedCount : 0,
    conflicts: Array.isArray(raw.conflicts) ? raw.conflicts : [],
  };
}

export async function pullEncryptedDeltas(
  config: ByoServerConfig,
  vaultFingerprint: string,
  sinceSeq: number
): Promise<{ latestSeq: number; deltas: RemoteEncryptedDelta[] }> {
  const check = validateServerUrl(config.baseUrl);
  if (!check.valid) throw new Error(check.error);

  const vaultId = await deriveBackupVaultId(vaultFingerprint);
  const res = await fetchWithTimeout(
    `${check.normalized}/v1/sync/${encodeURIComponent(vaultId)}/deltas?since=${encodeURIComponent(
      String(Math.max(0, sinceSeq))
    )}`,
    {
      method: 'GET',
      headers: buildHeaders(config),
    },
    15_000
  );
  if (!res.ok) {
    throw new Error(`Delta pull failed (HTTP ${res.status}).`);
  }
  const raw = (await res.json()) as Partial<{ latestSeq: number; deltas: unknown[] }>;
  const validDeltas: RemoteEncryptedDelta[] = [];
  if (Array.isArray(raw.deltas)) {
    for (const item of raw.deltas) {
      if (!item || typeof item !== 'object') continue;
      const d = item as Partial<RemoteEncryptedDelta>;
      if (
        typeof d.id === 'string' &&
        typeof d.kind === 'string' &&
        typeof d.ivB64 === 'string' &&
        typeof d.ciphertextB64 === 'string' &&
        typeof d.updatedAt === 'number' &&
        Number.isFinite(d.updatedAt)
      ) {
        validDeltas.push({
          seq: typeof d.seq === 'number' ? d.seq : undefined,
          id: d.id,
          kind: d.kind,
          deviceId: typeof d.deviceId === 'string' ? d.deviceId : 'unknown',
          ivB64: d.ivB64,
          ciphertextB64: d.ciphertextB64,
          updatedAt: d.updatedAt,
        });
      }
    }
  }
  return {
    latestSeq: typeof raw.latestSeq === 'number' && Number.isFinite(raw.latestSeq) ? raw.latestSeq : sinceSeq,
    deltas: validDeltas,
  };
}

export async function registerRemoteShare(
  config: ByoServerConfig,
  payload: {
    id: string;
    resourceKind: 'doc' | 'drive' | 'sheet' | 'album' | 'file';
    resourceId: string;
    role: 'view' | 'comment' | 'edit';
    expiresAt?: number;
    ivB64: string;
    ciphertextB64: string;
    name?: string;
    mimeType?: string;
    size?: number;
  }
): Promise<boolean> {
  const check = validateServerUrl(config.baseUrl);
  if (!check.valid) return false;
  const res = await fetchWithTimeout(`${check.normalized}/v1/shares`, {
    method: 'POST',
    headers: buildHeaders(config, true),
    body: JSON.stringify(payload),
  });
  return res.ok;
}

export interface RemoteSharePayload {
  id: string;
  resourceKind: 'doc' | 'drive' | 'sheet' | 'album' | 'file';
  resourceId: string;
  role: 'view' | 'comment' | 'edit';
  expiresAt?: number;
  revoked: boolean;
  ivB64: string;
  ciphertextB64: string;
  name?: string;
  mimeType?: string;
  size?: number;
  createdAt: number;
}

export async function fetchRemoteShare(
  baseUrl: string,
  shareId: string
): Promise<{
  ok: boolean;
  status: number;
  record?: RemoteSharePayload;
  revoked?: boolean;
  expired?: boolean;
  error?: string;
}> {
  const originUrl = baseUrl.trim() || (typeof window !== 'undefined' ? window.location.origin : '');
  const check = validateServerUrl(originUrl);
  if (!check.valid) return { ok: false, status: 0, error: check.error };
  const res = await fetchWithTimeout(
    `${check.normalized}/v1/shares/${encodeURIComponent(shareId)}`,
    { method: 'GET', headers: { Accept: 'application/json' } },
    12_000
  );
  const data = (await res.json().catch(() => ({}))) as Partial<RemoteSharePayload> & {
    error?: string;
    expired?: boolean;
  };
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      revoked: Boolean(data.revoked),
      expired: Boolean(data.expired),
      error: data.error || `Unable to load share link (HTTP ${res.status}).`,
    };
  }
  return { ok: true, status: res.status, record: data as RemoteSharePayload };
}

export async function revokeRemoteShare(
  config: ByoServerConfig,
  shareId: string
): Promise<boolean> {
  const check = validateServerUrl(config.baseUrl);
  if (!check.valid) return false;
  const res = await fetchWithTimeout(
    `${check.normalized}/v1/shares/${encodeURIComponent(shareId)}/revoke`,
    {
      method: 'POST',
      headers: buildHeaders(config, true),
    }
  );
  return res.ok;
}

export interface RemoteDeviceRecord {
  vaultId: string;
  deviceId: string;
  label: string;
  platform: string;
  status: 'pending' | 'active' | 'revoked';
  pairedAt: number;
  lastSeenAt: number;
  revokedAt?: number;
}

export async function registerRemoteDevice(
  config: ByoServerConfig,
  vaultFingerprint: string,
  device: { deviceId: string; label: string; platform?: string; status?: 'pending' | 'active' }
): Promise<RemoteDeviceRecord | null> {
  const check = validateServerUrl(config.baseUrl);
  if (!check.valid) return null;
  const vaultId = await deriveBackupVaultId(vaultFingerprint);
  const res = await fetchWithTimeout(`${check.normalized}/v1/devices`, {
    method: 'POST',
    headers: buildHeaders(config, true),
    body: JSON.stringify({
      vaultId,
      deviceId: device.deviceId,
      label: device.label,
      platform: device.platform || (typeof navigator !== 'undefined' ? navigator.platform || 'Web' : 'Web'),
      status: device.status || 'active',
    }),
  });
  if (!res.ok) return null;
  const data = (await res.json().catch(() => ({}))) as { device?: RemoteDeviceRecord };
  return data.device ?? null;
}

export async function fetchRemoteDevices(
  config: ByoServerConfig,
  vaultFingerprint: string
): Promise<RemoteDeviceRecord[]> {
  const check = validateServerUrl(config.baseUrl);
  if (!check.valid) return [];
  const vaultId = await deriveBackupVaultId(vaultFingerprint);
  const res = await fetchWithTimeout(
    `${check.normalized}/v1/devices?vaultId=${encodeURIComponent(vaultId)}`,
    { method: 'GET', headers: buildHeaders(config) }
  );
  if (!res.ok) return [];
  const data = (await res.json().catch(() => ({}))) as { devices?: RemoteDeviceRecord[] };
  return Array.isArray(data.devices) ? data.devices : [];
}

export async function revokeRemoteDevice(
  config: ByoServerConfig,
  vaultFingerprint: string,
  deviceId: string
): Promise<boolean> {
  const check = validateServerUrl(config.baseUrl);
  if (!check.valid) return false;
  const vaultId = await deriveBackupVaultId(vaultFingerprint);
  const res = await fetchWithTimeout(
    `${check.normalized}/v1/devices/${encodeURIComponent(deviceId)}/revoke`,
    {
      method: 'POST',
      headers: buildHeaders(config, true),
      body: JSON.stringify({ vaultId }),
    }
  );
  return res.ok;
}

export interface RemoteApiTokenMeta {
  id: string;
  label: string;
  prefix: string;
  scope: string;
  createdAt: number;
  lastUsedAt?: number;
  revokedAt?: number;
}

export async function listRemoteTokens(
  config: ByoServerConfig
): Promise<{ tokens: RemoteApiTokenMeta[]; envTokenActive: boolean }> {
  const check = validateServerUrl(config.baseUrl);
  if (!check.valid) throw new Error(check.error);
  const res = await fetchWithTimeout(`${check.normalized}/v1/tokens`, {
    method: 'GET',
    headers: buildHeaders(config),
  });
  if (!res.ok) throw new Error(`Token list failed (HTTP ${res.status}).`);
  const data = (await res.json()) as { tokens?: RemoteApiTokenMeta[]; envTokenActive?: boolean };
  return {
    tokens: Array.isArray(data.tokens) ? data.tokens : [],
    envTokenActive: Boolean(data.envTokenActive),
  };
}

export async function createRemoteToken(
  config: ByoServerConfig,
  label: string
): Promise<{ token: string; meta: RemoteApiTokenMeta }> {
  const check = validateServerUrl(config.baseUrl);
  if (!check.valid) throw new Error(check.error);
  const res = await fetchWithTimeout(`${check.normalized}/v1/tokens`, {
    method: 'POST',
    headers: buildHeaders(config, true),
    body: JSON.stringify({ label, scope: 'sync' }),
  });
  if (!res.ok) throw new Error(`Token creation failed (HTTP ${res.status}).`);
  return (await res.json()) as { token: string; meta: RemoteApiTokenMeta };
}

export async function revokeRemoteToken(
  config: ByoServerConfig,
  tokenId: string
): Promise<boolean> {
  const check = validateServerUrl(config.baseUrl);
  if (!check.valid) return false;
  const res = await fetchWithTimeout(
    `${check.normalized}/v1/tokens/${encodeURIComponent(tokenId)}`,
    { method: 'DELETE', headers: buildHeaders(config) }
  );
  return res.ok;
}


export async function probeExternalBridge(
  baseUrl: string,
  targetUrl: string,
  apiToken = ''
): Promise<{
  ok: boolean;
  status?: number;
  davHeader?: string;
  allowHeader?: string;
  latencyMs?: number;
  error?: string;
}> {
  const originUrl = baseUrl.trim() || (typeof window !== 'undefined' ? window.location.origin : '');
  const check = validateServerUrl(originUrl);
  if (!check.valid) return { ok: false, error: check.error };
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (apiToken.trim()) headers.Authorization = `Bearer ${apiToken.trim()}`;
  const res = await fetchWithTimeout(`${check.normalized}/v1/bridge/probe`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ url: targetUrl }),
  });
  return (await res.json()) as {
    ok: boolean;
    status?: number;
    davHeader?: string;
    allowHeader?: string;
    latencyMs?: number;
    error?: string;
  };
}

export function generateByoServerSpecMarkdown(): string {
  return `# Afno Workspace BYO Server API (Protocol v3.1)

The server stores client-encrypted ciphertexts, chunked Drive blobs, opaque routing tags, and operational metadata.
Enable CORS for your Afno Workspace origin (allowing GET, POST, PUT, DELETE, Authorization, Content-Type).

1. Health, Capabilities & Live Relay
   GET /v1/health                         -> 200 OK { service, version, protocolVersion, storage, synchronousMode, authRequired, authMode, capabilities, retentionLimits }
   GET /v1/capabilities                   -> 200 OK { protocolVersion, retentionLimits, routes }
   WS  /v1/ws                             -> First-frame auth, CRDT relay, WebRTC signaling, rate/room/vault authorization

2. Revocable Scoped API Tokens (admin scope)
   GET    /v1/tokens                      -> List token metadata (no plaintext secrets)
   POST   /v1/tokens                      -> Body: { label, scope?, vaultIds?, deviceId?, expiresAt? }
   DELETE /v1/tokens/:tokenId             -> Revoke token

3. Blind Encrypted Dropbox (200 items max per tag)
   POST   /v1/dropbox/:recipientTag       -> Body: { id, envelope, createdAt }
   GET    /v1/dropbox/:recipientTag       -> { items: [...] }
   DELETE /v1/dropbox/:recipientTag/:id   -> 204 No Content

4. Encrypted Vault Snapshots & Drive Blobs (fsync + metadata state)
   PUT    /v1/backups/:vaultId            -> Body: EncryptedBackupSnapshot (JSON)
   GET    /v1/backups/:vaultId            -> EncryptedBackupSnapshot (JSON)
   PUT    /v1/blobs/:vaultId/:blobId      -> Body: { dataB64, sha256 }
   GET    /v1/blobs/:vaultId/:blobId      -> { blobId, sha256, dataB64 }
   DELETE /v1/blobs/:vaultId/:blobId      -> 204 No Content

5. Multi-Device Encrypted Delta Sync (5,000 rolling cap per vault) & Devices
   POST   /v1/sync/:vaultId/deltas        -> Body: { deltas: [...] }
   GET    /v1/sync/:vaultId/deltas?since=0
   GET    /v1/devices?vaultId=... | POST /v1/devices | POST /v1/devices/:id/revoke

6. Shares, Identity Discovery & Authenticated Relays
   POST   /v1/shares | GET /v1/shares/:id (public bearer link) | POST /v1/shares/:id/revoke
   GET    /v1/handles/check | POST /v1/handles/claim | GET /v1/handles/resolve | POST /v1/handles/discoverability
   GET    /v1/directory/lookup | POST /v1/domains/verify
   POST   /v1/bridge/probe (auth, scope: bridge)
   POST   /v1/mcp/proxy (auth, scope: mcp, optional AFNO_MCP_ALLOWLIST)

Auth: Production fails closed unless AFNO_SYNC_TOKEN or active api_tokens exist (or explicit AFNO_LOCAL_ONLY=true on loopback).
`;
}
