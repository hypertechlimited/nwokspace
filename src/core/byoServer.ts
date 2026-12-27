/**
 * @file byoServer.ts
 * @description Zero-knowledge Bring-Your-Own-Server (BYO) HTTP API adapter.
 *
 * Security invariants:
 * - Optional and disabled by default; nWokspace works 100% serverless without it.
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
      service: typeof data.service === 'string' ? data.service : 'nWokspace-compatible API',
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
    parsed.app !== 'nWokspace' ||
    (parsed.version !== 2 && parsed.version !== 3) ||
    typeof parsed.ciphertextB64 !== 'string' ||
    typeof parsed.saltB64 !== 'string' ||
    typeof parsed.ivB64 !== 'string'
  ) {
    throw new Error('Server returned an invalid encrypted backup format.');
  }
  return parsed as EncryptedBackupSnapshot;
}

export function generateByoServerSpecMarkdown(): string {
  return `# nWokspace Zero-Knowledge BYO Server API (v1)

Your server only ever receives opaque ciphertext and SHA-256 routing tags.
Enable CORS for your nWokspace origin (allowing GET, POST, PUT, DELETE, Authorization, Content-Type).

1. Health Check
   GET /v1/health
   -> 200 OK { "service": "my-nwokspace-api", "version": "1.0" }

2. Blind Encrypted Dropbox (Offline Messages)
   POST   /v1/dropbox/:recipientTag        Body: { id, envelope, createdAt }  -> 201 Created
   GET    /v1/dropbox/:recipientTag        -> 200 OK { "items": [{ id, envelope, storedAt }] }
   DELETE /v1/dropbox/:recipientTag/:id    -> 204 No Content

3. Encrypted Vault Snapshot Backup
   PUT    /v1/backups/:vaultId             Body: EncryptedBackupSnapshot (JSON) -> 200 OK
   GET    /v1/backups/:vaultId             -> 200 OK EncryptedBackupSnapshot (JSON)

Auth (optional): Validate "Authorization: Bearer <apiToken>" on all endpoints.
Storage TTL recommendation: Auto-expire dropbox items after 14-30 days once unread.
`;
}
