/**
 * @file sessionDek.ts
 * @description Runtime-only in-memory Data Encryption Key (DEK) closure.
 *
 * Security design (inspired by Bitwarden / Proton memory hygiene):
 * - The unwrapped 256-bit AES-GCM DEK exists exclusively inside this JS module
 *   closure while the vault is unlocked—never written to localStorage,
 *   sessionStorage, or IndexedDB in plaintext.
 * - Locking the vault, idle timeout, or a BroadcastChannel cross-tab lock
 *   immediately clears the CryptoKey reference and overwrites transient raw
 *   buffers with zeros (zeroize).
 */

let activeSessionDek: CryptoKey | null = null;
let activeDekFingerprint: string | null = null;

/** Stores the unwrapped non-extractable session DEK in memory. */
export function setSessionDek(key: CryptoKey, fingerprint?: string): void {
  activeSessionDek = key;
  activeDekFingerprint = fingerprint ?? null;
}

export function getSessionDek(): CryptoKey | null {
  return activeSessionDek;
}

export function hasSessionDek(): boolean {
  return activeSessionDek !== null;
}

export function getSessionDekFingerprint(): string | null {
  return activeDekFingerprint;
}

/** Immediately drops the session DEK reference from runtime memory. */
export function wipeSessionDek(): void {
  activeSessionDek = null;
  activeDekFingerprint = null;
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent('afno:vault-locked'));
  }
}

/** Best-effort zeroization of transient Uint8Array secret buffers. */
export function zeroizeBytes(buf: Uint8Array | null | undefined): void {
  if (!buf) return;
  try {
    buf.fill(0);
  } catch {
    // Ignore detached buffers
  }
}
