/**
 * @file secureDrafts.ts
 * @description Keeps message and quick-capture drafts out of plaintext localStorage.
 * Drafts live in runtime memory while editing and are optionally encrypted with
 * the active in-memory AES-256-GCM session DEK. Legacy plaintext localStorage keys
 * are purged on startup, on lock, and when drafts are cleared.
 */

import { b64ToBytes, bytesToB64 } from './crypto';
import { getSessionDek } from './sessionDek';

const LEGACY_PLAINTEXT_KEYS = [
  'nw-doc-html-index-v1',
  'nw-quick-capture-v1',
  'nw-quick-capture-draft-v1',
  'nw-recent-items-v1',
];

const LEGACY_PLAINTEXT_PREFIXES = [
  'nw-draft-',
];

const ENCRYPTED_DRAFT_PREFIX = 'afno-edraft-';

const memoryDrafts = new Map<string, string>();
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * Purges any legacy plaintext document indexes or message drafts from localStorage.
 * Safe to invoke on boot, on vault lock, and on vault switch.
 */
export function purgeLegacyPlaintextStorage(): number {
  if (typeof window === 'undefined' || !window.localStorage) return 0;
  let removed = 0;
  try {
    const keysToRemove: string[] = [];
    for (let i = 0; i < window.localStorage.length; i++) {
      const k = window.localStorage.key(i);
      if (!k) continue;
      if (
        LEGACY_PLAINTEXT_KEYS.includes(k) ||
        LEGACY_PLAINTEXT_PREFIXES.some((prefix) => k.startsWith(prefix))
      ) {
        keysToRemove.push(k);
      }
    }
    for (const k of keysToRemove) {
      window.localStorage.removeItem(k);
      removed += 1;
    }
  } catch {
    // Ignore storage access errors in restricted iframes
  }
  return removed;
}

/**
 * Scans localStorage for any plaintext sensitive draft or doc-index keys.
 * Used by the automated security self-test in Settings.
 */
export function findPlaintextLeakKeys(): string[] {
  if (typeof window === 'undefined' || !window.localStorage) return [];
  const leaked: string[] = [];
  try {
    for (let i = 0; i < window.localStorage.length; i++) {
      const k = window.localStorage.key(i);
      if (!k) continue;
      if (
        LEGACY_PLAINTEXT_KEYS.includes(k) ||
        LEGACY_PLAINTEXT_PREFIXES.some((prefix) => k.startsWith(prefix))
      ) {
        leaked.push(k);
      }
    }
  } catch {
    return [];
  }
  return leaked;
}

export function clearMemoryDrafts(): void {
  memoryDrafts.clear();
}

export async function saveSecureDraft<T>(scopeKey: string, payload: T): Promise<void> {
  const json = JSON.stringify(payload);
  memoryDrafts.set(scopeKey, json);
  const dek = getSessionDek();
  if (!dek || typeof window === 'undefined' || !window.sessionStorage) return;
  try {
    const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
    const aad = encoder.encode(`afno-draft-v1|${scopeKey}`);
    const ct = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: aad },
      dek,
      encoder.encode(json)
    );
    window.sessionStorage.setItem(
      `${ENCRYPTED_DRAFT_PREFIX}${scopeKey}`,
      JSON.stringify({ iv: bytesToB64(iv), ct: bytesToB64(ct) })
    );
  } catch {
    // Fall back silently to runtime memory only
  }
}

export async function loadSecureDraft<T>(scopeKey: string): Promise<T | null> {
  const inMem = memoryDrafts.get(scopeKey);
  if (inMem) {
    try {
      return JSON.parse(inMem) as T;
    } catch {
      memoryDrafts.delete(scopeKey);
    }
  }
  const dek = getSessionDek();
  if (!dek || typeof window === 'undefined' || !window.sessionStorage) return null;
  try {
    const raw = window.sessionStorage.getItem(`${ENCRYPTED_DRAFT_PREFIX}${scopeKey}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { iv: string; ct: string };
    const aad = encoder.encode(`afno-draft-v1|${scopeKey}`);
    const pt = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: b64ToBytes(parsed.iv), additionalData: aad },
      dek,
      b64ToBytes(parsed.ct)
    );
    const json = decoder.decode(pt);
    memoryDrafts.set(scopeKey, json);
    return JSON.parse(json) as T;
  } catch {
    return null;
  }
}

export function removeSecureDraft(scopeKey: string): void {
  memoryDrafts.delete(scopeKey);
  if (typeof window === 'undefined' || !window.sessionStorage) return;
  try {
    window.sessionStorage.removeItem(`${ENCRYPTED_DRAFT_PREFIX}${scopeKey}`);
  } catch {
    // Ignore storage access errors
  }
}

export function wipeAllEncryptedSessionDrafts(): void {
  memoryDrafts.clear();
  if (typeof window === 'undefined' || !window.sessionStorage) return;
  try {
    const keys: string[] = [];
    for (let i = 0; i < window.sessionStorage.length; i++) {
      const k = window.sessionStorage.key(i);
      if (k && (k.startsWith(ENCRYPTED_DRAFT_PREFIX) || k.startsWith('nw-doc-seed-'))) {
        keys.push(k);
      }
    }
    for (const k of keys) window.sessionStorage.removeItem(k);
  } catch {
    // Ignore
  }
}
