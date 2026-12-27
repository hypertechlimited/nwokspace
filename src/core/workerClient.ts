/**
 * @file workerClient.ts
 * @description Typed RPC client around crypto.worker.ts using zero-copy
 * Transferable ArrayBuffers, with automatic main-thread fallback if Web
 * Workers are blocked by strict runtime sandboxes.
 * Includes Argon2id (hash-wasm) and PBKDF2-SHA256 (600,000 iterations) calls.
 */

import { b64ToBytes, decryptFileBuffer, encryptFileBuffer, sha256Hex } from './crypto';
import type { KdfAlgorithm } from './types';

export interface PowResult {
  nonce: number;
  hash: string;
  elapsedMs: number;
}

export interface PowProgress {
  nonce: number;
  hash: string;
  elapsedMs: number;
}

let workerInstance: Worker | null = null;
let workerFailed = false;
let nextRequestId = 1;

interface PendingCall {
  resolve: (val: unknown) => void;
  reject: (err: Error) => void;
  onProgress?: (progress: PowProgress) => void;
}

const pending = new Map<number, PendingCall>();

function getWorker(): Worker | null {
  if (workerFailed) return null;
  if (workerInstance) return workerInstance;
  try {
    const worker = new Worker(new URL('./crypto.worker.ts', import.meta.url), {
      type: 'module',
    });
    worker.onmessage = (event: MessageEvent) => {
      const { id, type, result, error, nonce, hash, elapsedMs } = event.data;
      const entry = pending.get(id);
      if (!entry) return;
      if (type === 'powProgress') {
        entry.onProgress?.({ nonce, hash, elapsedMs });
        return;
      }
      pending.delete(id);
      if (type === 'error') {
        entry.reject(new Error(error ?? 'Worker error'));
      } else {
        entry.resolve(result);
      }
    };
    worker.onerror = () => {
      workerFailed = true;
      worker.terminate();
      workerInstance = null;
      for (const [, entry] of pending) {
        entry.reject(new Error('Web Worker terminated unexpectedly'));
      }
      pending.clear();
    };
    workerInstance = worker;
    return worker;
  } catch {
    workerFailed = true;
    return null;
  }
}

/** Hashes a vault PIN using Argon2id (PHC encoded string) in the Web Worker. */
export async function hashPinArgon2idOffThread(
  password: string,
  saltB64: string
): Promise<string | null> {
  const worker = getWorker();
  if (!worker) return null;
  try {
    const id = nextRequestId++;
    return await new Promise<string>((resolve, reject) => {
      pending.set(id, { resolve: (v) => resolve(v as string), reject });
      worker.postMessage({ id, type: 'argon2Hash', password, saltB64 });
    });
  } catch {
    return null;
  }
}

/** Verifies a vault PIN against an Argon2id PHC string off-thread. */
export async function verifyPinArgon2idOffThread(
  password: string,
  phcHash: string
): Promise<boolean> {
  const worker = getWorker();
  if (worker) {
    try {
      const id = nextRequestId++;
      return await new Promise<boolean>((resolve, reject) => {
        pending.set(id, { resolve: (v) => resolve(v as boolean), reject });
        worker.postMessage({ id, type: 'argon2Verify', password, phcHash });
      });
    } catch {
      // Dynamic fallback if worker unavailable
    }
  }
  try {
    const { argon2Verify } = await import('hash-wasm');
    return await argon2Verify({ password, hash: phcHash });
  } catch {
    return false;
  }
}

/**
 * Derives a 256-bit key using Argon2id (default) with automatic fallback to
 * OWASP PBKDF2-SHA256 (600,000 iterations) when WASM is unavailable.
 */
export async function deriveKeyBytesWithFallback(
  password: string,
  saltB64: string,
  preferredAlgo: KdfAlgorithm = 'argon2id',
  pbkdf2Iterations = 600_000
): Promise<{ keyBytes: ArrayBuffer; algo: KdfAlgorithm }> {
  const worker = getWorker();

  if (preferredAlgo === 'argon2id' && worker) {
    try {
      const id = nextRequestId++;
      const keyBytes = await new Promise<ArrayBuffer>((resolve, reject) => {
        pending.set(id, { resolve: (v) => resolve(v as ArrayBuffer), reject });
        worker.postMessage({ id, type: 'argon2Key', password, saltB64 });
      });
      return { keyBytes, algo: 'argon2id' };
    } catch {
      // Fall through cleanly to PBKDF2-600k
    }
  }

  if (worker) {
    try {
      const id = nextRequestId++;
      const keyBytes = await new Promise<ArrayBuffer>((resolve, reject) => {
        pending.set(id, { resolve: (v) => resolve(v as ArrayBuffer), reject });
        worker.postMessage({
          id,
          type: 'pbkdf2Key',
          password,
          saltB64,
          iterations: pbkdf2Iterations,
        });
      });
      return { keyBytes, algo: 'pbkdf2' };
    } catch {
      // Fall through to main-thread SubtleCrypto
    }
  }

  const baseKey = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const keyBytes = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: b64ToBytes(saltB64),
      iterations: pbkdf2Iterations,
      hash: 'SHA-256',
    },
    baseKey,
    256
  );
  return { keyBytes, algo: 'pbkdf2' };
}

export async function solvePowOffThread(
  handle: string,
  difficulty: number,
  onProgress?: (p: PowProgress) => void
): Promise<PowResult> {
  const worker = getWorker();
  if (worker) {
    return new Promise<PowResult>((resolve, reject) => {
      const id = nextRequestId++;
      pending.set(id, {
        resolve: (val) => resolve(val as PowResult),
        reject,
        onProgress,
      });
      worker.postMessage({ id, type: 'solvePow', handle, difficulty });
    });
  }

  const prefix = '0'.repeat(Math.max(1, Math.min(5, difficulty)));
  const startedAt = performance.now();
  for (let nonce = 0; nonce < 400_000; nonce++) {
    const hash = await sha256Hex(`${handle}|nwokspace-v2|${nonce}`);
    if (nonce > 0 && nonce % 250 === 0) {
      onProgress?.({ nonce, hash, elapsedMs: Math.round(performance.now() - startedAt) });
      await new Promise((r) => setTimeout(r, 0));
    }
    if (hash.startsWith(prefix)) {
      return { nonce, hash, elapsedMs: Math.round(performance.now() - startedAt) };
    }
  }
  throw new Error('PoW exceeded maximum iterations.');
}

export async function encryptFileOffThread(
  buffer: ArrayBuffer,
  nodeId: string,
  fileName: string
): Promise<{ ciphertext: ArrayBuffer; ivB64: string; fileKeyB64: string; sha256: string }> {
  const worker = getWorker();
  if (worker) {
    try {
      const id = nextRequestId++;
      return await new Promise((resolve, reject) => {
        pending.set(id, {
          resolve: (val) =>
            resolve(
              val as { ciphertext: ArrayBuffer; ivB64: string; fileKeyB64: string; sha256: string }
            ),
          reject,
        });
        worker.postMessage({ id, type: 'encryptFile', buffer, nodeId, fileName }, [buffer]);
      });
    } catch {
      return encryptFileBuffer(buffer, nodeId, fileName);
    }
  }
  return encryptFileBuffer(buffer, nodeId, fileName);
}

export async function decryptFileOffThread(
  buffer: ArrayBuffer,
  ivB64: string,
  fileKeyB64: string,
  nodeId: string,
  fileName: string
): Promise<ArrayBuffer> {
  const worker = getWorker();
  if (worker) {
    try {
      const id = nextRequestId++;
      return await new Promise((resolve, reject) => {
        pending.set(id, {
          resolve: (val) => resolve(val as ArrayBuffer),
          reject,
        });
        worker.postMessage(
          { id, type: 'decryptFile', buffer, ivB64, fileKeyB64, nodeId, fileName },
          [buffer]
        );
      });
    } catch {
      return decryptFileBuffer(buffer, ivB64, fileKeyB64, nodeId, fileName);
    }
  }
  return decryptFileBuffer(buffer, ivB64, fileKeyB64, nodeId, fileName);
}

export async function sha256OffThread(buffer: ArrayBuffer): Promise<string> {
  const worker = getWorker();
  if (worker) {
    try {
      const copy = buffer.slice(0);
      const id = nextRequestId++;
      return await new Promise((resolve, reject) => {
        pending.set(id, {
          resolve: (val) => resolve(val as string),
          reject,
        });
        worker.postMessage({ id, type: 'sha256', buffer: copy }, [copy]);
      });
    } catch {
      return sha256Hex(buffer);
    }
  }
  return sha256Hex(buffer);
}
