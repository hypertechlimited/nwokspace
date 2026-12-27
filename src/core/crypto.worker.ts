/**
 * @file crypto.worker.ts
 * @description Dedicated Web Worker offloading CPU/memory-intensive crypto
 * tasks from the main UI thread so 60/120fps interactions never stutter:
 *  - Argon2id (hash-wasm, OWASP 19 MiB / t=2 / p=1) hash, verify & key derivation
 *  - PBKDF2-SHA256 (600,000 iterations) fallback derivation
 *  - SHA-256 Proof-of-Work anti-squatting solver (live progress reporting)
 *  - AES-256-GCM encryption/decryption with AAD & zero-copy Transferables
 *  - SHA-256 integrity hashing on large Drive file buffers
 */

import { argon2id, argon2Verify } from 'hash-wasm';

const encoder = new TextEncoder();

function bytesToHex(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function bytesToB64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function b64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

type WorkerRequest =
  | { id: number; type: 'solvePow'; handle: string; difficulty: number; maxIterations?: number }
  | { id: number; type: 'sha256'; buffer: ArrayBuffer }
  | { id: number; type: 'argon2Hash'; password: string; saltB64: string }
  | { id: number; type: 'argon2Verify'; password: string; phcHash: string }
  | { id: number; type: 'argon2Key'; password: string; saltB64: string; memorySize?: number; iterations?: number }
  | { id: number; type: 'pbkdf2Key'; password: string; saltB64: string; iterations: number }
  | { id: number; type: 'encryptFile'; buffer: ArrayBuffer; nodeId: string; fileName: string }
  | {
      id: number;
      type: 'decryptFile';
      buffer: ArrayBuffer;
      ivB64: string;
      fileKeyB64: string;
      nodeId: string;
      fileName: string;
    };

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;

  try {
    if (msg.type === 'argon2Hash') {
      const salt = b64ToBytes(msg.saltB64);
      const phc = await argon2id({
        password: msg.password,
        salt,
        parallelism: 1,
        iterations: 2,
        memorySize: 19456, // 19 MiB (OWASP baseline)
        hashLength: 32,
        outputType: 'encoded',
      });
      self.postMessage({ id: msg.id, type: 'result', result: phc });
      return;
    }

    if (msg.type === 'argon2Verify') {
      const valid = await argon2Verify({
        password: msg.password,
        hash: msg.phcHash,
      });
      self.postMessage({ id: msg.id, type: 'result', result: valid });
      return;
    }

    if (msg.type === 'argon2Key') {
      const salt = b64ToBytes(msg.saltB64);
      const keyBytes = await argon2id({
        password: msg.password,
        salt,
        parallelism: 1,
        iterations: msg.iterations ?? 2,
        memorySize: msg.memorySize ?? 19456,
        hashLength: 32,
        outputType: 'binary',
      });
      const copy = keyBytes.slice().buffer;
      self.postMessage({ id: msg.id, type: 'result', result: copy }, { transfer: [copy] });
      return;
    }

    if (msg.type === 'pbkdf2Key') {
      const salt = b64ToBytes(msg.saltB64);
      const baseKey = await crypto.subtle.importKey('raw', encoder.encode(msg.password), 'PBKDF2', false, [
        'deriveBits',
      ]);
      const bits = await crypto.subtle.deriveBits(
        { name: 'PBKDF2', salt, iterations: msg.iterations, hash: 'SHA-256' },
        baseKey,
        256
      );
      self.postMessage({ id: msg.id, type: 'result', result: bits }, { transfer: [bits] });
      return;
    }

    if (msg.type === 'solvePow') {
      const targetPrefix = '0'.repeat(Math.max(1, Math.min(5, msg.difficulty)));
      const maxIter = msg.maxIterations ?? 400_000;
      const startedAt = performance.now();

      for (let nonce = 0; nonce < maxIter; nonce++) {
        const candidate = `${msg.handle}|nwokspace-v2|${nonce}`;
        const digest = await crypto.subtle.digest('SHA-256', encoder.encode(candidate));
        const hash = bytesToHex(digest);

        if (nonce > 0 && nonce % 800 === 0) {
          self.postMessage({
            id: msg.id,
            type: 'powProgress',
            nonce,
            hash,
            elapsedMs: Math.round(performance.now() - startedAt),
          });
        }

        if (hash.startsWith(targetPrefix)) {
          self.postMessage({
            id: msg.id,
            type: 'result',
            result: {
              nonce,
              hash,
              elapsedMs: Math.round(performance.now() - startedAt),
            },
          });
          return;
        }
      }
      throw new Error('PoW exceeded maximum iterations without finding a valid hash.');
    }

    if (msg.type === 'sha256') {
      const digest = await crypto.subtle.digest('SHA-256', msg.buffer);
      self.postMessage({ id: msg.id, type: 'result', result: bytesToHex(digest) });
      return;
    }

    if (msg.type === 'encryptFile') {
      const shaDigest = await crypto.subtle.digest('SHA-256', msg.buffer);
      const sha256 = bytesToHex(shaDigest);
      const rawKey = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(32)));
      const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
      const aad = encoder.encode(`nwokspace-drive-v2|${msg.nodeId}|${msg.fileName}`);
      const key = await crypto.subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, false, [
        'encrypt',
      ]);
      const ciphertext = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: aad },
        key,
        msg.buffer
      );
      self.postMessage(
        {
          id: msg.id,
          type: 'result',
          result: {
            ciphertext,
            ivB64: bytesToB64(iv),
            fileKeyB64: bytesToB64(rawKey),
            sha256,
          },
        },
        { transfer: [ciphertext] }
      );
      return;
    }

    if (msg.type === 'decryptFile') {
      const rawKey = b64ToBytes(msg.fileKeyB64);
      const iv = b64ToBytes(msg.ivB64);
      const aad = encoder.encode(`nwokspace-drive-v2|${msg.nodeId}|${msg.fileName}`);
      const key = await crypto.subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, false, [
        'decrypt',
      ]);
      const plaintext = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv, additionalData: aad },
        key,
        msg.buffer
      );
      self.postMessage(
        { id: msg.id, type: 'result', result: plaintext },
        { transfer: [plaintext] }
      );
    }
  } catch (err) {
    self.postMessage({
      id: msg.id,
      type: 'error',
      error: err instanceof Error ? err.message : 'Worker cryptographic failure',
    });
  }
};
