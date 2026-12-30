/**
 * @file directoryLookup.ts
 * @description Privacy-preserving exact-match username lookup client.
 * Queries:
 *  1. Configured Afno sync server exact-match directory (/v1/handles/resolve)
 *  2. Remote WebFinger (RFC 7033) & NIP-05 (/.well-known/nostr.json) via SSRF-hardened proxy (/v1/directory/lookup)
 */

import type { ByoServerConfig, KeySuite } from './types';

export interface ResolvedDirectoryPerson {
  handle: string;
  canonical: string;
  domain: string;
  displayName?: string;
  fingerprint: string;
  keySuite: KeySuite;
  signingPublicJwk: JsonWebKey;
  exchangePublicJwk?: JsonWebKey;
  source: 'local-directory' | 'webfinger' | 'nip05';
  verifiedDomain?: boolean;
}

export interface DirectoryLookupResponse {
  found: boolean;
  person?: ResolvedDirectoryPerson;
  message?: string;
}

export function normalizeLookupHandle(raw: string, defaultDomain = 'afno.me'): string {
  const clean = raw.trim().replace(/^@/, '').toLowerCase();
  if (!clean) return '';
  if (clean.includes('@')) return clean;
  return `${clean}@${defaultDomain}`;
}

const ALLOWED_DIRECTORY_SOURCES = new Set(['local-directory', 'webfinger', 'nip05']);

export function validateResolvedPerson(
  requestedHandle: string,
  candidate: unknown
): { ok: boolean; person?: ResolvedDirectoryPerson; reason?: string } {
  if (!candidate || typeof candidate !== 'object') {
    return { ok: false, reason: 'Invalid directory response payload.' };
  }
  const c = candidate as Record<string, unknown>;
  const signingPublicJwk = c.signingPublicJwk as Record<string, unknown> | undefined;
  if (!signingPublicJwk || typeof signingPublicJwk.kty !== 'string' || !signingPublicJwk.kty) {
    return { ok: false, reason: 'Directory record is missing a valid signing public key.' };
  }
  const fingerprint = typeof c.fingerprint === 'string' ? c.fingerprint.trim() : '';
  if (fingerprint.length < 8) {
    return { ok: false, reason: 'Directory record is missing a valid key fingerprint.' };
  }
  const source = typeof c.source === 'string' ? c.source : '';
  if (!ALLOWED_DIRECTORY_SOURCES.has(source)) {
    return { ok: false, reason: 'Directory record returned an unrecognized source.' };
  }
  const expected = normalizeLookupHandle(requestedHandle);
  const returned = normalizeLookupHandle(
    typeof c.handle === 'string' ? c.handle : typeof c.canonical === 'string' ? c.canonical : ''
  );
  if (!expected || !returned || expected !== returned) {
    return { ok: false, reason: 'Directory record handle did not match the requested username.' };
  }
  return { ok: true, person: candidate as ResolvedDirectoryPerson };
}

export async function lookupPersonByUsername(
  rawHandle: string,
  byoServer?: ByoServerConfig,
  defaultDomain = 'afno.me'
): Promise<DirectoryLookupResponse> {
  const handle = normalizeLookupHandle(rawHandle, defaultDomain);
  if (!handle || !handle.includes('@')) {
    return { found: false, message: 'Enter a valid username like alice@afno.me.' };
  }

  const base = byoServer?.enabled && byoServer.baseUrl?.trim()
    ? byoServer.baseUrl.trim().replace(/\/+$/, '')
    : '';

  const url = `${base}/v1/directory/lookup?handle=${encodeURIComponent(handle)}`;
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    if (res.status === 404) {
      return {
        found: false,
        message: 'No discoverable public key found for this exact username. Ask them to enable discovery or share an invite card.',
      };
    }
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      return { found: false, message: err.error || `Lookup failed (${res.status}).` };
    }
    const data = (await res.json()) as {
      found?: boolean;
      person?: ResolvedDirectoryPerson;
      message?: string;
    };
    if (data.found && data.person) {
      const checked = validateResolvedPerson(handle, data.person);
      if (!checked.ok || !checked.person) {
        return {
          found: false,
          message: checked.reason || 'Directory response failed client-side verification.',
        };
      }
      return { found: true, person: checked.person };
    }
    return {
      found: false,
      message: data.message || 'Username is not publicly discoverable.',
    };
  } catch {
    return {
      found: false,
      message: 'Could not reach directory lookup service. Check connection or paste an invite card.',
    };
  }
}

export async function toggleHandleDiscoverability(params: {
  handle: string;
  domain: string;
  fingerprint: string;
  discoverable: boolean;
  signingPublicJwk: JsonWebKey;
  exchangePublicJwk: JsonWebKey;
  signatureB64: string;
  timestamp: number;
  keySuite: KeySuite;
  byoServer?: ByoServerConfig;
}): Promise<{ ok: boolean; error?: string }> {
  const base = params.byoServer?.enabled && params.byoServer.baseUrl?.trim()
    ? params.byoServer.baseUrl.trim().replace(/\/+$/, '')
    : '';
  try {
    const res = await fetch(`${base}/v1/handles/discoverability`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      return { ok: false, error: body.error || `Request failed (${res.status}).` };
    }
    return { ok: true };
  } catch {
    return { ok: false, error: 'Could not reach directory service. Check connection and try again.' };
  }
}
