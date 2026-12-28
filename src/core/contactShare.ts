/**
 * @file contactShare.ts
 * @description Effortless contact sharing & parsing helpers:
 *  - Encodes public-only VaultPublicCard into URL-safe #connect=<base64url> invite links
 *  - Parses pasted invite URLs, raw JSON cards, or #connect fragments safely
 *  - Zero private key material is ever serialized
 */

import { parsePublicCard } from './crypto';
import type { VaultPublicCard, VaultRecord } from './types';

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(b64u: string): Uint8Array {
  const normalized = b64u.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function buildVaultPublicCard(vault: VaultRecord): VaultPublicCard {
  return {
    app: 'nWokspace-card',
    version: 2,
    handle: vault.handle,
    keySuite: vault.keySuite,
    signingPublicJwk: vault.signingPublicJwk,
    exchangePublicJwk: vault.exchangePublicJwk,
    fingerprint: vault.fingerprint,
    createdAt: vault.createdAt,
  };
}

export function buildContactInviteUrl(card: VaultPublicCard): string {
  const encoded = bytesToBase64Url(new TextEncoder().encode(JSON.stringify(card)));
  const origin =
    typeof window !== 'undefined'
      ? `${window.location.origin}${window.location.pathname}`
      : 'https://nwokspace.local/';
  return `${origin}#connect=${encoded}`;
}

/**
 * Accepts a full invite URL, a `#connect=...` fragment, a raw base64url token,
 * or a plain JSON `VaultPublicCard`.
 */
export function parseContactShareInput(input: string): VaultPublicCard | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  // Try raw JSON card first
  if (trimmed.startsWith('{')) {
    return parsePublicCard(trimmed);
  }

  // Extract #connect=<payload> from full URL or fragment
  const match = trimmed.match(/#connect=([A-Za-z0-9\-_]+)/);
  const token = match ? match[1] : /^[A-Za-z0-9\-_]{60,}$/.test(trimmed) ? trimmed : null;
  if (!token) return null;

  try {
    const json = new TextDecoder().decode(base64UrlToBytes(token));
    return parsePublicCard(json);
  } catch {
    return null;
  }
}

export function extractInviteCardFromLocationHash(): VaultPublicCard | null {
  if (typeof window === 'undefined') return null;
  const hash = window.location.hash;
  if (!hash || !hash.includes('connect=')) return null;
  return parseContactShareInput(hash);
}

export function clearInviteHashFromLocation(): void {
  if (typeof window === 'undefined') return;
  try {
    window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
  } catch {
    // Ignore history API restrictions in nested frames
  }
}
