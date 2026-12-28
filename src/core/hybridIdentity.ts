/**
 * @file hybridIdentity.ts
 * @description Afno Hybrid Identity & Namespace Engine:
 *  - Tiered namespace model: `local.afno.me` (offline local), `afno.me` (claimed platform),
 *    and verified custom user domains (`yourdomain.com`).
 *  - Normalizes display handles (removes redundant leading '@' double-prefix).
 *  - Enforces composite (canonical_handle, domain) dot-collision & reservation rules.
 *  - Protects reserved system/brand addresses on platform domain (afno.me) while
 *    allowing shop/business owners to claim hello@, admin@, orders@ on their own BYOD domain.
 *  - Server-backed handle availability check, signed PoW claim, and DNS verifier clients.
 *  - Derives mutual ECDH/fingerprint Safety Codes for two-contact verification.
 */

import type { DnsRecordStatus, IdentityTier } from './types';

export const PLATFORM_DOMAIN = 'afno.me';
export const LOCAL_DOMAIN = 'local.afno.me';
export const GUEST_DEMO_HANDLE = `demo@${LOCAL_DOMAIN}`;

export const RESERVED_EXACT = new Set([
  // RFC & Mail infrastructure
  'postmaster',
  'abuse',
  'hostmaster',
  'webmaster',
  'mailerdaemon',
  'noreply',
  'noreplymail',
  'donotreply',
  'bounce',
  'bounces',
  // Brand & app core
  'admin',
  'administrator',
  'root',
  'sysadmin',
  'support',
  'help',
  'security',
  'billing',
  'hello',
  'info',
  'contact',
  'team',
  'staff',
  'afno',
  'aafai',
  'demo',
  'official',
  'verified',
  // Infrastructure endpoints
  'mail',
  'smtp',
  'imap',
  'pop',
  'relay',
  'drive',
  'docs',
  'photos',
  'mcp',
  'api',
  'cdn',
  'www',
  'ftp',
  'dns',
  'ssh',
  // Nostr root identifier
  '_',
]);

export interface ParsedHandleResult {
  ok: boolean;
  display: string;
  canonical: string;
  domain: string;
  tier: IdentityTier;
  tag: string;
  reason?: string;
  isShortVip?: boolean;
}

export function inferIdentityTier(domain: string | undefined): IdentityTier {
  const clean = (domain || '').trim().toLowerCase();
  if (!clean || clean === LOCAL_DOMAIN || clean.endsWith('.local') || clean === 'nwokspace.local') {
    return 'local';
  }
  if (clean === PLATFORM_DOMAIN) return 'platform';
  return 'custom';
}

export function getDomainForTier(tier: IdentityTier, customDomain = ''): string {
  if (tier === 'local') return LOCAL_DOMAIN;
  if (tier === 'platform') return PLATFORM_DOMAIN;
  return customDomain.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
}

/** Strips redundant leading '@' so "@demo@afno.me" renders cleanly as "demo@afno.me". */
export function formatCleanHandle(raw: string): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) return '';
  if (trimmed.includes('@')) {
    const cleaned = trimmed.replace(/^@+/, '');
    const parts = cleaned.split('@').filter(Boolean);
    if (parts.length >= 2) {
      return `${parts[0].toLowerCase()}@${parts.slice(1).join('@').toLowerCase()}`;
    }
    return cleaned.toLowerCase();
  }
  return trimmed.toLowerCase();
}

export function isValidDomainName(raw: string): boolean {
  const domain = raw.trim().toLowerCase();
  if (!domain || domain.length > 253) return false;
  if (domain === 'localhost' || domain.endsWith('.localhost')) return false;
  return /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/.test(domain);
}

/**
 * Validates a username/handle under composite (canonical_handle, domain) rules.
 * - Platform domain (`afno.me`): blocks reserved words & unlinked 1-3 char handles.
 * - Local domain (`local.afno.me`): relaxed rules for offline workspaces (allows `demo`).
 * - User-owned custom domains: allow `hello@`, `admin@`, `orders@`, etc.
 */
export function parseAndValidateHandle(
  rawInput: string,
  domain = PLATFORM_DOMAIN,
  options: { allowDemo?: boolean; allowShortVip?: boolean } = {}
): ParsedHandleResult {
  const cleanDomain = (domain || PLATFORM_DOMAIN).trim().toLowerCase().replace(/^@+/, '');
  const trimmed = (rawInput || '').trim().toLowerCase().replace(/^@+/, '');
  const localRaw = trimmed.includes('@') ? trimmed.split('@')[0] : trimmed;
  const effectiveDomain = trimmed.includes('@')
    ? trimmed.split('@').slice(1).join('@') || cleanDomain
    : cleanDomain;
  const tier = inferIdentityTier(effectiveDomain);

  const [base, ...tagParts] = localRaw.split('+');
  const tag = tagParts.join('+').trim();

  if (tier !== 'local' && !isValidDomainName(effectiveDomain)) {
    return {
      ok: false,
      display: base,
      canonical: base.replace(/[._-]/g, ''),
      domain: effectiveDomain,
      tier,
      tag,
      reason: 'Enter a valid domain name such as afno.me or yourdomain.com.',
    };
  }

  const validFormat =
    /^[a-z0-9](?:[a-z0-9]|([._-])(?!\1)){0,28}[a-z0-9]$/.test(base) ||
    /^[a-z0-9]$/.test(base);

  if (!validFormat) {
    return {
      ok: false,
      display: base,
      canonical: base.replace(/[._-]/g, ''),
      domain: effectiveDomain,
      tier,
      tag,
      reason: 'Use letters, numbers, and single dots, dashes, or underscores (no consecutive punctuation).',
    };
  }

  const canonical = base.replace(/[._-]/g, '');
  const isPlatform = tier === 'platform';
  const isDemoAllowed = Boolean(options.allowDemo && canonical === 'demo');

  if (isPlatform && !isDemoAllowed) {
    if (RESERVED_EXACT.has(canonical) || RESERVED_EXACT.has(base)) {
      return {
        ok: false,
        display: base,
        canonical,
        domain: effectiveDomain,
        tier,
        tag,
        reason: `Reserved system or brand handle ("${canonical}") on ${effectiveDomain}.`,
      };
    }
    if (/^(admin|afno|aafai|support|security)[._-]/.test(base)) {
      return {
        ok: false,
        display: base,
        canonical,
        domain: effectiveDomain,
        tier,
        tag,
        reason: `Protected brand/admin prefix on ${effectiveDomain}.`,
      };
    }
  }

  const isShortVip = canonical.length > 0 && canonical.length < 4;
  if (isPlatform && isShortVip && !isDemoAllowed && !options.allowShortVip) {
    return {
      ok: false,
      display: base,
      canonical,
      domain: effectiveDomain,
      tier,
      tag,
      isShortVip: true,
      reason: `Short 1–3 character handles (like "${canonical}@${effectiveDomain}") require linking to a verified brand handle.`,
    };
  }

  return {
    ok: true,
    display: base,
    canonical,
    domain: effectiveDomain,
    tier,
    tag,
    isShortVip,
  };
}

/** Extracts +tag label from an email/handle string (e.g., nkp+bills@afno.me → "bills"). */
export function extractPlusTag(address: string): string | undefined {
  const local = (address || '').trim().toLowerCase().replace(/^@+/, '').split('@')[0];
  const idx = local.indexOf('+');
  if (idx === -1) return undefined;
  const tag = local.slice(idx + 1).trim();
  return tag || undefined;
}

/** Generates a random anti-spam disposable alias like "shop.7x4q". */
export function generateDisposableAlias(prefix = 'site'): string {
  const safePrefix =
    prefix
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '')
      .slice(0, 14) || 'alias';
  const bytes = new Uint8Array(2);
  crypto.getRandomValues(bytes);
  const suffix = Array.from(bytes, (b) => b.toString(36).padStart(2, '0'))
    .join('')
    .slice(0, 4);
  return `${safePrefix}.${suffix}`;
}

/**
 * Derives a deterministic 8-group numeric Safety Code from two parties' public
 * fingerprints so contacts can compare out-of-band and rule out MITM key swaps.
 */
export async function deriveMutualSafetyCode(
  fpA: string,
  fpB: string
): Promise<string> {
  const normA = (fpA || '').replace(/\s+/g, '').toLowerCase();
  const normB = (fpB || '').replace(/\s+/g, '').toLowerCase();
  const pair = [normA, normB].sort().join('|afno-safety-v1|');
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(pair));
  const bytes = new Uint8Array(buf);
  const groups: string[] = [];
  for (let i = 0; i < 8; i++) {
    groups.push(String(((bytes[i * 2] << 8) | bytes[i * 2 + 1]) % 10000).padStart(4, '0'));
  }
  return groups.join(' ');
}

/** Canonical message signed by the vault identity key when claiming a server handle. */
export function buildHandleClaimMessage(params: {
  handle: string;
  domain: string;
  fingerprint: string;
  powNonce: number;
  powHash: string;
  timestamp: number;
}): string {
  return [
    'afno-handle-claim-v1',
    params.handle.trim().toLowerCase(),
    params.domain.trim().toLowerCase(),
    params.fingerprint.trim().toUpperCase(),
    String(params.powNonce),
    params.powHash.trim().toLowerCase(),
    String(params.timestamp),
  ].join('|');
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

export interface HandleCheckResult {
  available: boolean;
  canonical: string;
  domain: string;
  handle: string;
  reason?: string;
  claimedBySameKey?: boolean;
  offlineFallback?: boolean;
}

function resolveApiBase(configuredBaseUrl?: string): string {
  const trimmed = (configuredBaseUrl || '').trim().replace(/\/+$/, '');
  if (trimmed) return trimmed;
  if (typeof window !== 'undefined' && window.location?.origin) {
    return window.location.origin;
  }
  return '';
}

function buildAuthHeaders(apiToken?: string, isJson = false): HeadersInit {
  const h: Record<string, string> = { Accept: 'application/json' };
  if (isJson) h['Content-Type'] = 'application/json';
  if (apiToken?.trim()) h.Authorization = `Bearer ${apiToken.trim()}`;
  return h;
}

/** Queries the server handle registry for live availability and dot-collision checks. */
export async function checkHandleAvailability(
  rawHandle: string,
  domain: string,
  options?: { baseUrl?: string; apiToken?: string; fingerprint?: string }
): Promise<HandleCheckResult> {
  const local = parseAndValidateHandle(rawHandle, domain);
  if (!local.ok) {
    return {
      available: false,
      canonical: local.canonical,
      domain: local.domain,
      handle: `${local.display}@${local.domain}`,
      reason: local.reason,
    };
  }
  if (local.tier === 'local') {
    return {
      available: true,
      canonical: local.canonical,
      domain: local.domain,
      handle: `${local.display}@${local.domain}`,
    };
  }

  const base = resolveApiBase(options?.baseUrl);
  if (!base) {
    return {
      available: true,
      canonical: local.canonical,
      domain: local.domain,
      handle: `${local.display}@${local.domain}`,
      offlineFallback: true,
    };
  }

  try {
    const qs = new URLSearchParams({
      handle: local.display,
      domain: local.domain,
      ...(options?.fingerprint ? { fingerprint: options.fingerprint } : {}),
    });
    const res = await fetch(`${base}/v1/handles/check?${qs.toString()}`, {
      method: 'GET',
      headers: buildAuthHeaders(options?.apiToken),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const data = (await res.json()) as Partial<HandleCheckResult>;
    return {
      available: Boolean(data.available),
      canonical: data.canonical || local.canonical,
      domain: data.domain || local.domain,
      handle: data.handle || `${local.display}@${local.domain}`,
      reason: data.reason,
      claimedBySameKey: Boolean(data.claimedBySameKey),
    };
  } catch {
    return {
      available: true,
      canonical: local.canonical,
      domain: local.domain,
      handle: `${local.display}@${local.domain}`,
      offlineFallback: true,
      reason: 'Could not reach handle registry — validated locally.',
    };
  }
}

export interface HandleClaimResponse {
  ok: boolean;
  claimedAt?: number;
  handle?: string;
  canonical?: string;
  error?: string;
}

/** Signs and submits a PoW-backed handle claim to the server registry. */
export async function claimServerHandle(params: {
  username: string;
  domain: string;
  keySuite: 'ed25519-x25519' | 'ecdsa-ecdh-p256';
  signingPrivateKey: CryptoKey;
  signingPublicJwk: JsonWebKey;
  fingerprint: string;
  powNonce: number;
  powHash: string;
  powDifficulty: number;
  baseUrl?: string;
  apiToken?: string;
}): Promise<HandleClaimResponse> {
  const fullHandle = `${params.username.trim().toLowerCase()}@${params.domain.trim().toLowerCase()}`;
  const timestamp = Date.now();
  const message = buildHandleClaimMessage({
    handle: fullHandle,
    domain: params.domain,
    fingerprint: params.fingerprint,
    powNonce: params.powNonce,
    powHash: params.powHash,
    timestamp,
  });
  const encoded = new TextEncoder().encode(message);

  let sigBuf: ArrayBuffer;
  if (params.keySuite === 'ed25519-x25519') {
    sigBuf = await crypto.subtle.sign({ name: 'Ed25519' }, params.signingPrivateKey, encoded);
  } else {
    sigBuf = await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      params.signingPrivateKey,
      encoded
    );
  }
  const signatureB64 = bytesToBase64(new Uint8Array(sigBuf));

  const base = resolveApiBase(params.baseUrl);
  if (!base) return { ok: false, error: 'No server URL available.' };

  const res = await fetch(`${base}/v1/handles/claim`, {
    method: 'POST',
    headers: buildAuthHeaders(params.apiToken, true),
    body: JSON.stringify({
      handle: params.username.trim().toLowerCase(),
      domain: params.domain.trim().toLowerCase(),
      keySuite: params.keySuite,
      signingPublicJwk: params.signingPublicJwk,
      fingerprint: params.fingerprint,
      powNonce: params.powNonce,
      powHash: params.powHash,
      powDifficulty: params.powDifficulty,
      timestamp,
      signatureB64,
    }),
  });
  const data = (await res.json().catch(() => ({}))) as HandleClaimResponse;
  if (!res.ok) {
    return { ok: false, error: data.error || `Handle claim failed (HTTP ${res.status}).` };
  }
  return {
    ok: true,
    claimedAt: data.claimedAt ?? timestamp,
    handle: data.handle ?? fullHandle,
    canonical: data.canonical,
  };
}

export interface DomainVerifyResponse {
  ok: boolean;
  verified: boolean;
  domain: string;
  checkedAt: number;
  message: string;
  records: {
    txt: DnsRecordStatus;
    cname: DnsRecordStatus;
    mx: DnsRecordStatus;
    wellKnown: DnsRecordStatus;
  };
  details?: {
    txtFound?: string[];
    cnameFound?: string[];
    mxFound?: string[];
  };
  error?: string;
}

/** Runs real server-side DNS TXT/CNAME/MX + .well-known ownership verification. */
export async function verifyCustomDomainOnServer(params: {
  domain: string;
  verifyToken: string;
  expectedTarget?: string;
  baseUrl?: string;
  apiToken?: string;
}): Promise<DomainVerifyResponse> {
  const base = resolveApiBase(params.baseUrl);
  if (!base) {
    return {
      ok: false,
      verified: false,
      domain: params.domain,
      checkedAt: Date.now(),
      message: 'No server URL available for DNS lookup.',
      records: { txt: 'unchecked', cname: 'unchecked', mx: 'unchecked', wellKnown: 'unchecked' },
      error: 'No server URL available.',
    };
  }
  try {
    const res = await fetch(`${base}/v1/domains/verify`, {
      method: 'POST',
      headers: buildAuthHeaders(params.apiToken, true),
      body: JSON.stringify({
        domain: params.domain,
        verifyToken: params.verifyToken,
        expectedTarget: params.expectedTarget || PLATFORM_DOMAIN,
      }),
    });
    const data = (await res.json().catch(() => ({}))) as Partial<DomainVerifyResponse>;
    if (!res.ok) {
      return {
        ok: false,
        verified: false,
        domain: params.domain,
        checkedAt: Date.now(),
        message: data.error || `Verification failed (HTTP ${res.status}).`,
        records: data.records || {
          txt: 'unchecked',
          cname: 'unchecked',
          mx: 'unchecked',
          wellKnown: 'unchecked',
        },
        error: data.error,
      };
    }
    return {
      ok: true,
      verified: Boolean(data.verified),
      domain: data.domain || params.domain,
      checkedAt: data.checkedAt || Date.now(),
      message: data.message || (data.verified ? 'Domain ownership verified.' : 'DNS records pending.'),
      records: data.records || {
        txt: 'missing',
        cname: 'missing',
        mx: 'missing',
        wellKnown: 'missing',
      },
      details: data.details,
    };
  } catch {
    return {
      ok: false,
      verified: false,
      domain: params.domain,
      checkedAt: Date.now(),
      message: 'Could not reach verification server.',
      records: { txt: 'unchecked', cname: 'unchecked', mx: 'unchecked', wellKnown: 'unchecked' },
      error: 'Network error.',
    };
  }
}
