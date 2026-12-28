/**
 * @file docLock.ts
 * @description Per-document passphrase encryption & in-memory unlock cache.
 * Encrypts document HTML + preview text with AES-256-GCM using a key derived
 * via OWASP PBKDF2-SHA256 (600,000 iterations). Unlocked plaintext is held
 * strictly in memory and wiped on re-lock or vault lock.
 */

import {
  OWASP_PBKDF2_ITERATIONS,
  b64ToBytes,
  bytesToB64,
  sha256Hex,
} from './crypto';
import type { DocLockMeta } from './types';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** In-memory cache of currently unlocked doc HTML (never persisted to disk). */
const unlockedHtmlCache = new Map<string, string>();

export function getUnlockedDocHtml(docId: string): string | undefined {
  return unlockedHtmlCache.get(docId);
}

export function clearUnlockedDoc(docId: string): void {
  unlockedHtmlCache.delete(docId);
}

export function clearAllUnlockedDocs(): void {
  unlockedHtmlCache.clear();
}

async function derivePassphraseKey(
  passphrase: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations: number
): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey(
    'raw',
    encoder.encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function lockDocContent(
  docId: string,
  html: string,
  passphrase: string
): Promise<DocLockMeta> {
  if (passphrase.trim().length < 4) {
    throw new Error('Passphrase must be at least 4 characters.');
  }
  const salt = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(16)));
  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
  const key = await derivePassphraseKey(passphrase, salt, OWASP_PBKDF2_ITERATIONS);
  const aad = encoder.encode(`nwokspace-doc-lock-v1|${docId}`);
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aad },
    key,
    encoder.encode(html)
  );
  const verifierHash = await sha256Hex(`${bytesToB64(salt)}|${passphrase}`);
  unlockedHtmlCache.delete(docId);
  return {
    saltB64: bytesToB64(salt),
    ivB64: bytesToB64(iv),
    iterations: OWASP_PBKDF2_ITERATIONS,
    verifierHash,
    ciphertextB64: bytesToB64(ciphertext),
    lockedAt: Date.now(),
  };
}

export async function unlockDocContent(
  docId: string,
  lockMeta: DocLockMeta,
  passphrase: string
): Promise<string> {
  const salt = b64ToBytes(lockMeta.saltB64);
  const iv = b64ToBytes(lockMeta.ivB64);
  const ciphertext = b64ToBytes(lockMeta.ciphertextB64);
  const key = await derivePassphraseKey(passphrase, salt, lockMeta.iterations);
  const aad = encoder.encode(`nwokspace-doc-lock-v1|${docId}`);
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv, additionalData: aad },
    key,
    ciphertext
  );
  const html = decoder.decode(plaintext);
  unlockedHtmlCache.set(docId, html);
  return html;
}
