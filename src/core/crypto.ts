/**
 * @file crypto.ts
 * @description Production Web Crypto engine for nWokspace.
 *
 * Security invariants:
 * - Identity private keys are generated with `extractable: false` so scripts
 *   cannot dump raw private key bytes via exportKey() or wrapKey().
 * - Prefers Ed25519 + X25519 natively; transparently falls back to ECDSA + ECDH
 *   P-256 on older browser engines lacking Curve25519 support.
 * - Uses HKDF-SHA256 for domain-separated key derivation (never reuses keys
 *   across inbox envelopes, doc epochs, drive files, or vault backups).
 * - Binds Additional Authenticated Data (AAD) on every AES-256-GCM operation to
 *   prevent context-swap, replay, and cross-room substitution attacks.
 */

import type {
  DeviceLinkPayload,
  EncryptedBackupSnapshot,
  EncryptedDocSnapshot,
  KdfAlgorithm,
  KeySuite,
  SealedEnvelope,
  VaultPublicCard,
  VaultRecord,
} from './types';
import { zeroizeBytes } from './sessionDek';

export const OWASP_PBKDF2_ITERATIONS = 600_000;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function bytesToB64(bytes: Uint8Array | ArrayBuffer): string {
  const view = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes;
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < view.length; i += chunkSize) {
    const slice = view.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function b64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export interface WrappedContentKey {
  wrappedFileKeyB64: string;
  wrappedFileKeyIvB64: string;
  fileKeyWrapVersion: 1;
}

/** Wraps a file content key under the unlocked vault DEK with node-bound AAD. */
export async function wrapDriveFileKey(
  fileKeyB64: string,
  nodeId: string,
  dek: CryptoKey
): Promise<WrappedContentKey> {
  const rawKey = b64ToBytes(fileKeyB64);
  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
  try {
    const wrapped = await crypto.subtle.encrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: encoder.encode(`nwokspace-drive-file-key-v1|${nodeId}`),
      },
      dek,
      rawKey
    );
    return {
      wrappedFileKeyB64: bytesToB64(wrapped),
      wrappedFileKeyIvB64: bytesToB64(iv),
      fileKeyWrapVersion: 1,
    };
  } finally {
    zeroizeBytes(rawKey);
  }
}

/** Unwraps a Drive content key only into short-lived bytes for the file worker. */
export async function unwrapDriveFileKey(
  wrappedFileKeyB64: string,
  wrappedFileKeyIvB64: string,
  nodeId: string,
  dek: CryptoKey
): Promise<string> {
  const rawKey = new Uint8Array(
    await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: b64ToBytes(wrappedFileKeyIvB64),
        additionalData: encoder.encode(`nwokspace-drive-file-key-v1|${nodeId}`),
      },
      dek,
      b64ToBytes(wrappedFileKeyB64)
    )
  );
  try {
    return bytesToB64(rawKey);
  } finally {
    zeroizeBytes(rawKey);
  }
}

export interface EncryptedDocSyncFrame {
  version: 1;
  docId: string;
  roomId: string;
  epoch: number;
  kind: 'sync' | 'awareness';
  ivB64: string;
  ciphertextB64: string;
}

export async function importDocEpochKey(epochKeyB64: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    b64ToBytes(epochKeyB64),
    { name: 'AES-GCM' },
    false,
    ['encrypt', 'decrypt']
  );
}

/** Encrypts Yjs sync/awareness bytes under the doc epoch, binding routing metadata as AAD. */
export async function encryptDocSyncFrame(
  data: Uint8Array<ArrayBuffer>,
  key: CryptoKey,
  docId: string,
  roomId: string,
  epoch: number,
  kind: EncryptedDocSyncFrame['kind']
): Promise<EncryptedDocSyncFrame> {
  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
  const aad = encoder.encode(`nwokspace-doc-frame-v1|${docId}|${roomId}|${epoch}|${kind}`);
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aad },
    key,
    data
  );
  return {
    version: 1,
    docId,
    roomId,
    epoch,
    kind,
    ivB64: bytesToB64(iv),
    ciphertextB64: bytesToB64(ciphertext),
  };
}

export async function decryptDocSyncFrame(
  frame: EncryptedDocSyncFrame,
  key: CryptoKey,
  docId: string,
  roomId: string,
  epoch: number,
  kind: EncryptedDocSyncFrame['kind']
): Promise<Uint8Array<ArrayBuffer>> {
  if (
    frame.version !== 1 ||
    frame.docId !== docId ||
    frame.roomId !== roomId ||
    frame.epoch !== epoch ||
    frame.kind !== kind
  ) {
    throw new Error('Document frame is not for the active room epoch.');
  }
  const aad = encoder.encode(`nwokspace-doc-frame-v1|${docId}|${roomId}|${epoch}|${kind}`);
  return new Uint8Array(
    await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: b64ToBytes(frame.ivB64), additionalData: aad },
      key,
      b64ToBytes(frame.ciphertextB64)
    )
  );
}

export function bytesToHex(bytes: Uint8Array | ArrayBuffer): string {
  const view = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes;
  return Array.from(view, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function randomId(byteLength = 12): string {
  const buf = new Uint8Array(byteLength);
  crypto.getRandomValues(buf);
  return bytesToHex(buf);
}

export function randomB64(byteLength = 32): string {
  const buf = new Uint8Array(byteLength);
  crypto.getRandomValues(buf);
  return bytesToB64(buf);
}

export async function sha256Hex(input: string | ArrayBuffer | Uint8Array): Promise<string> {
  const data =
    typeof input === 'string'
      ? encoder.encode(input)
      : input instanceof Uint8Array
        ? new Uint8Array(input)
        : new Uint8Array(input);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return bytesToHex(digest);
}

export async function sha256B64(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(input));
  return bytesToB64(digest);
}

/** Formats a SHA-256 digest into a human-verifiable fingerprint (XXXX XXXX XXXX XXXX). */
export async function computeFingerprint(jwk: JsonWebKey): Promise<string> {
  const canonical = JSON.stringify({
    kty: jwk.kty,
    crv: jwk.crv,
    x: jwk.x,
    y: jwk.y,
  });
  const hex = (await sha256Hex(canonical)).toUpperCase().slice(0, 16);
  return hex.match(/.{1,4}/g)?.join(' ') ?? hex;
}

/**
 * Generates non-extractable Ed25519 (signing) + X25519 (key agreement) keypairs.
 * Falls back to ECDSA P-256 + ECDH P-256 when Curve25519 is unavailable.
 */
export async function generateIdentityKeySuite(): Promise<{
  keySuite: KeySuite;
  signingKeyPair: CryptoKeyPair;
  exchangeKeyPair: CryptoKeyPair;
  signingPublicJwk: JsonWebKey;
  exchangePublicJwk: JsonWebKey;
  fingerprint: string;
}> {
  let keySuite: KeySuite = 'ed25519-x25519';
  let signingKeyPair: CryptoKeyPair;
  let exchangeKeyPair: CryptoKeyPair;

  try {
    signingKeyPair = (await crypto.subtle.generateKey(
      { name: 'Ed25519' },
      false,
      ['sign', 'verify']
    )) as CryptoKeyPair;
    exchangeKeyPair = (await crypto.subtle.generateKey(
      { name: 'X25519' },
      false,
      ['deriveKey', 'deriveBits']
    )) as CryptoKeyPair;
  } catch {
    keySuite = 'ecdsa-ecdh-p256';
    signingKeyPair = (await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['sign', 'verify']
    )) as CryptoKeyPair;
    exchangeKeyPair = (await crypto.subtle.generateKey(
      { name: 'ECDH', namedCurve: 'P-256' },
      false,
      ['deriveKey', 'deriveBits']
    )) as CryptoKeyPair;
  }

  const signingPublicJwk = await crypto.subtle.exportKey('jwk', signingKeyPair.publicKey);
  const exchangePublicJwk = await crypto.subtle.exportKey('jwk', exchangeKeyPair.publicKey);
  const fingerprint = await computeFingerprint(signingPublicJwk);

  return {
    keySuite,
    signingKeyPair,
    exchangeKeyPair,
    signingPublicJwk,
    exchangePublicJwk,
    fingerprint,
  };
}

/** Constant-time string comparison for verifiers. */
export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Derives a salted PBKDF2-SHA256 verifier for vault unlock PIN (never stores plaintext PIN).
 * Uses OWASP 600,000 iterations by default, accepting an override for legacy V2 vaults.
 */
export async function derivePinVerifier(
  pin: string,
  saltB64?: string,
  iterations = OWASP_PBKDF2_ITERATIONS
): Promise<{
  saltB64: string;
  verifierB64: string;
  iterations: number;
}> {
  const salt = saltB64 ? b64ToBytes(saltB64) : crypto.getRandomValues(new Uint8Array(new ArrayBuffer(16)));
  const baseKey = await crypto.subtle.importKey('raw', encoder.encode(pin), 'PBKDF2', false, [
    'deriveBits',
  ]);
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt,
      iterations,
      hash: 'SHA-256',
    },
    baseKey,
    256
  );
  return {
    saltB64: bytesToB64(salt),
    verifierB64: bytesToB64(bits),
    iterations,
  };
}

/**
 * Generates a fresh random 256-bit Data Encryption Key (DEK) and wraps it with
 * a master wrapping key derived from Argon2id or PBKDF2-600k. The raw DEK is
 * zeroized immediately after wrapping.
 */
export async function createWrappedSessionDek(
  wrappingKeyBytes: ArrayBuffer,
  contextLabel = 'nwokspace-dek-v3'
): Promise<{
  dekKey: CryptoKey;
  wrappedDekB64: string;
  wrappedDekIvB64: string;
}> {
  const rawDek = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(32)));
  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
  const wrapKey = await crypto.subtle.importKey(
    'raw',
    wrappingKeyBytes,
    { name: 'AES-GCM' },
    false,
    ['encrypt']
  );
  const wrapped = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(contextLabel) },
    wrapKey,
    rawDek
  );
  const dekKey = await crypto.subtle.importKey('raw', rawDek, { name: 'AES-GCM' }, false, [
    'encrypt',
    'decrypt',
  ]);
  zeroizeBytes(rawDek);
  return {
    dekKey,
    wrappedDekB64: bytesToB64(wrapped),
    wrappedDekIvB64: bytesToB64(iv),
  };
}

/** Unwraps the runtime session DEK strictly into a non-extractable CryptoKey in memory. */
export async function unwrapSessionDek(
  wrappingKeyBytes: ArrayBuffer,
  wrappedDekB64: string,
  wrappedDekIvB64: string,
  contextLabel = 'nwokspace-dek-v3'
): Promise<CryptoKey> {
  const wrapKey = await crypto.subtle.importKey(
    'raw',
    wrappingKeyBytes,
    { name: 'AES-GCM' },
    false,
    ['decrypt']
  );
  const rawDek = new Uint8Array(
    await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: b64ToBytes(wrappedDekIvB64),
        additionalData: encoder.encode(contextLabel),
      },
      wrapKey,
      b64ToBytes(wrappedDekB64)
    )
  );
  const dekKey = await crypto.subtle.importKey('raw', rawDek, { name: 'AES-GCM' }, false, [
    'encrypt',
    'decrypt',
  ]);
  zeroizeBytes(rawDek);
  return dekKey;
}

/** Signal-style bucket padding: 512B, 1024B, 2048B, 4096B, then 2048B increments. */
function pickPaddingBucket(length: number): number {
  if (length <= 512) return 512;
  if (length <= 1024) return 1024;
  if (length <= 2048) return 2048;
  if (length <= 4096) return 4096;
  return Math.ceil(length / 2048) * 2048;
}

function padPayloadBytes(raw: Uint8Array): { padded: Uint8Array<ArrayBuffer>; bucketBytes: number } {
  const needed = raw.byteLength + 4; // 4-byte uint32 length prefix
  const bucketBytes = pickPaddingBucket(needed);
  const out = new Uint8Array(new ArrayBuffer(bucketBytes));
  crypto.getRandomValues(out); // CSPRNG padding eliminates recognizable zero runs
  new DataView(out.buffer).setUint32(0, raw.byteLength, true);
  out.set(raw, 4);
  return { padded: out, bucketBytes };
}

function unpadPayloadBytes(padded: ArrayBuffer): Uint8Array {
  if (padded.byteLength < 4) throw new Error('Invalid padded envelope payload.');
  const view = new DataView(padded);
  const realLen = view.getUint32(0, true);
  if (realLen < 0 || realLen + 4 > padded.byteLength) {
    throw new Error('Corrupted envelope padding header.');
  }
  return new Uint8Array(padded, 4, realLen);
}

/** Generates a salted hash of the 12-word recovery phrase for offline verification. */
export async function hashRecoveryPhrase(words: string[]): Promise<string> {
  const normalized = words.map((w) => w.trim().toLowerCase()).join(' ');
  return sha256B64(`nwokspace-recovery-v2:${normalized}`);
}

/** HKDF-SHA256 domain-separated key derivation. */
export async function hkdfDeriveAesKey(
  sharedSecret: ArrayBuffer,
  salt: Uint8Array<ArrayBuffer>,
  infoLabel: string
): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey('raw', sharedSecret, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt,
      info: encoder.encode(`nwokspace:v2:${infoLabel}`),
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

/** Imports a peer's public signing key for Ed25519/ECDSA signature verification. */
async function importVerifyKey(jwk: JsonWebKey, keySuite: KeySuite): Promise<CryptoKey> {
  if (keySuite === 'ed25519-x25519') {
    return crypto.subtle.importKey('jwk', jwk, { name: 'Ed25519' }, true, ['verify']);
  }
  return crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'verify',
  ]);
}

async function importExchangePublicKey(jwk: JsonWebKey, keySuite: KeySuite): Promise<CryptoKey> {
  if (keySuite === 'ed25519-x25519') {
    return crypto.subtle.importKey('jwk', jwk, { name: 'X25519' }, true, []);
  }
  return crypto.subtle.importKey('jwk', jwk, { name: 'ECDH', namedCurve: 'P-256' }, true, []);
}

async function signBytes(
  privateKey: CryptoKey,
  keySuite: KeySuite,
  payload: Uint8Array<ArrayBuffer>
): Promise<string> {
  const sig =
    keySuite === 'ed25519-x25519'
      ? await crypto.subtle.sign({ name: 'Ed25519' }, privateKey, payload)
      : await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, payload);
  return bytesToB64(sig);
}

async function verifyBytes(
  publicKey: CryptoKey,
  keySuite: KeySuite,
  payload: Uint8Array<ArrayBuffer>,
  signatureB64: string
): Promise<boolean> {
  const sig = b64ToBytes(signatureB64);
  if (keySuite === 'ed25519-x25519') {
    return crypto.subtle.verify({ name: 'Ed25519' }, publicKey, sig, payload);
  }
  return crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, publicKey, sig, payload);
}

function canonicalPublicJwk(jwk: JsonWebKey): Record<string, string | undefined> {
  return { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y };
}

function publicCardBindingBytes(card: Pick<
  VaultPublicCard,
  'handle' | 'keySuite' | 'signingPublicJwk' | 'exchangePublicJwk' | 'fingerprint'
>): Uint8Array<ArrayBuffer> {
  return encoder.encode(
    `nWokspace-public-card-v3|${JSON.stringify({
      handle: card.handle,
      keySuite: card.keySuite,
      signingPublicJwk: canonicalPublicJwk(card.signingPublicJwk),
      exchangePublicJwk: canonicalPublicJwk(card.exchangePublicJwk),
      fingerprint: card.fingerprint,
    })}`
  );
}

/** Creates a public card that cryptographically binds the exchange key to the signing identity. */
export async function createVaultPublicCard(vault: VaultRecord): Promise<VaultPublicCard> {
  const unsigned = {
    app: 'nWokspace-card' as const,
    version: 3 as const,
    handle: vault.handle,
    keySuite: vault.keySuite,
    signingPublicJwk: vault.signingPublicJwk,
    exchangePublicJwk: vault.exchangePublicJwk,
    fingerprint: vault.fingerprint,
    createdAt: vault.createdAt,
  };
  const keyBindingSignatureB64 = await signBytes(
    vault.signingKeyPair.privateKey,
    vault.keySuite,
    publicCardBindingBytes(unsigned)
  );
  return { ...unsigned, keyBindingSignatureB64 };
}

/** Verifies both the visible signing fingerprint and the signed exchange-key binding. */
export async function verifyVaultPublicCard(card: VaultPublicCard): Promise<boolean> {
  try {
    if (card.app !== 'nWokspace-card' || card.version !== 3 || !card.keyBindingSignatureB64) {
      return false;
    }
    const privateJwkFields = ['d', 'k', 'p', 'q', 'dp', 'dq', 'qi', 'oth'];
    const hasPrivateFields = (jwk: JsonWebKey) =>
      privateJwkFields.some((field) => Object.prototype.hasOwnProperty.call(jwk, field));
    if (
      hasPrivateFields(card.signingPublicJwk) ||
      hasPrivateFields(card.exchangePublicJwk) ||
      (card.keySuite !== 'ed25519-x25519' && card.keySuite !== 'ecdsa-ecdh-p256') ||
      typeof card.signingPublicJwk.x !== 'string' ||
      typeof card.exchangePublicJwk.x !== 'string' ||
      (card.keySuite === 'ed25519-x25519' &&
        (card.signingPublicJwk.kty !== 'OKP' || card.signingPublicJwk.crv !== 'Ed25519' ||
          card.exchangePublicJwk.kty !== 'OKP' || card.exchangePublicJwk.crv !== 'X25519')) ||
      (card.keySuite === 'ecdsa-ecdh-p256' &&
        (card.signingPublicJwk.kty !== 'EC' || card.signingPublicJwk.crv !== 'P-256' ||
          typeof card.signingPublicJwk.y !== 'string' || card.exchangePublicJwk.kty !== 'EC' ||
          card.exchangePublicJwk.crv !== 'P-256' || typeof card.exchangePublicJwk.y !== 'string'))
    ) {
      return false;
    }
    const fingerprint = await computeFingerprint(card.signingPublicJwk);
    if (!safeEqual(fingerprint.replace(/\s+/g, '').toUpperCase(), card.fingerprint.replace(/\s+/g, '').toUpperCase())) {
      return false;
    }
    const verifyKey = await importVerifyKey(card.signingPublicJwk, card.keySuite);
    return verifyBytes(
      verifyKey,
      card.keySuite,
      publicCardBindingBytes(card),
      card.keyBindingSignatureB64
    );
  } catch {
    return false;
  }
}

export interface InnerMessagePayload {
  type: 'message' | 'receipt';
  messageId: string;
  threadId: string;
  senderHandle: string;
  senderFingerprint: string;
  senderSigningJwk: JsonWebKey;
  recipientHandle: string;
  subject?: string;
  body: string;
  timestamp: number;
  nonce: string;
  signatureB64: string;
}

/**
 * Seals an inbox message inside a zero-knowledge sealed-sender envelope:
 * - Fresh ephemeral keypair per message (forward secrecy for sender metadata)
 * - HKDF-SHA256 domain-separated AES-256-GCM key
 * - AAD binds envelopeId + nonce + timestamp to prevent context swap/replay
 * - Sender's Ed25519/ECDSA signature sits strictly INSIDE the encrypted payload
 */
export async function sealSenderEnvelope(params: {
  senderHandle: string;
  senderFingerprint: string;
  senderSigningPrivateKey: CryptoKey;
  senderSigningPublicJwk: JsonWebKey;
  senderKeySuite: KeySuite;
  recipientHandle: string;
  recipientExchangePublicJwk: JsonWebKey;
  recipientKeySuite: KeySuite;
  threadId: string;
  subject?: string;
  body: string;
  messageId?: string;
  type?: 'message' | 'receipt';
}): Promise<{ envelope: SealedEnvelope; messageId: string; nonce: string; timestamp: number }> {
  const messageId = params.messageId ?? randomId(12);
  const envelopeId = randomId(12);
  const nonce = randomId(16);
  const timestamp = Date.now();

  const signedContent = encoder.encode(
    JSON.stringify({
      type: params.type ?? 'message',
      messageId,
      threadId: params.threadId,
      senderHandle: params.senderHandle,
      recipientHandle: params.recipientHandle,
      subject: params.subject ?? '',
      body: params.body,
      timestamp,
      nonce,
    })
  );

  const signatureB64 = await signBytes(
    params.senderSigningPrivateKey,
    params.senderKeySuite,
    new Uint8Array(signedContent)
  );

  const inner: InnerMessagePayload = {
    type: params.type ?? 'message',
    messageId,
    threadId: params.threadId,
    senderHandle: params.senderHandle,
    senderFingerprint: params.senderFingerprint,
    senderSigningJwk: params.senderSigningPublicJwk,
    recipientHandle: params.recipientHandle,
    subject: params.subject,
    body: params.body,
    timestamp,
    nonce,
    signatureB64,
  };

  // Generate ephemeral key-agreement key matching recipient suite
  const ephPair =
    params.recipientKeySuite === 'ed25519-x25519'
      ? ((await crypto.subtle.generateKey({ name: 'X25519' }, true, [
          'deriveBits',
        ])) as CryptoKeyPair)
      : ((await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
          'deriveBits',
        ])) as CryptoKeyPair);

  const recipientPub = await importExchangePublicKey(
    params.recipientExchangePublicJwk,
    params.recipientKeySuite
  );

  const sharedBits = await crypto.subtle.deriveBits(
    { name: params.recipientKeySuite === 'ed25519-x25519' ? 'X25519' : 'ECDH', public: recipientPub },
    ephPair.privateKey,
    256
  );

  const aadBytes = new Uint8Array(
    encoder.encode(`nwokspace-sealed-v2|${envelopeId}|${nonce}|${timestamp}`)
  );
  const saltBytes = new Uint8Array(await crypto.subtle.digest('SHA-256', aadBytes));
  const aesKey = await hkdfDeriveAesKey(sharedBits, saltBytes, 'sealed-sender-inbox');

  const innerBytes = encoder.encode(JSON.stringify(inner));
  const { padded, bucketBytes } = padPayloadBytes(innerBytes);

  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aadBytes },
    aesKey,
    padded
  );

  const ephemeralPublicJwk = await crypto.subtle.exportKey('jwk', ephPair.publicKey);

  return {
    messageId,
    nonce,
    timestamp,
    envelope: {
      version: 3,
      envelopeId,
      nonce,
      ephemeralPublicJwk,
      keySuite: params.recipientKeySuite,
      ivB64: bytesToB64(iv),
      ciphertextB64: bytesToB64(ciphertext),
      aadB64: bytesToB64(aadBytes),
      bucketBytes,
      createdAt: timestamp,
    },
  };
}

/**
 * Unseals and verifies a received sealed-sender envelope (supports both v3
 * Signal-padded envelopes and legacy v2 unpadded envelopes).
 */
export async function unsealSenderEnvelope(
  envelope: SealedEnvelope,
  recipientExchangePrivateKey: CryptoKey,
  expectedSuite: KeySuite
): Promise<{ payload: InnerMessagePayload; signatureVerified: boolean }> {
  const ephPub = await importExchangePublicKey(envelope.ephemeralPublicJwk, envelope.keySuite);
  const sharedBits = await crypto.subtle.deriveBits(
    { name: envelope.keySuite === 'ed25519-x25519' ? 'X25519' : 'ECDH', public: ephPub },
    recipientExchangePrivateKey,
    256
  );
  const aadBytes = b64ToBytes(envelope.aadB64);
  const saltBytes = new Uint8Array(await crypto.subtle.digest('SHA-256', aadBytes));
  const aesKey = await hkdfDeriveAesKey(sharedBits, saltBytes, 'sealed-sender-inbox');

  const plaintext = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: b64ToBytes(envelope.ivB64),
      additionalData: aadBytes,
    },
    aesKey,
    b64ToBytes(envelope.ciphertextB64)
  );

  const rawJson =
    envelope.version === 3 ? unpadPayloadBytes(plaintext) : new Uint8Array(plaintext);
  const payload = JSON.parse(decoder.decode(rawJson)) as InnerMessagePayload;

  let signatureVerified = false;
  try {
    const senderSuite: KeySuite =
      payload.senderSigningJwk.crv === 'Ed25519' ? 'ed25519-x25519' : expectedSuite === 'ed25519-x25519' ? 'ecdsa-ecdh-p256' : expectedSuite;
    const verifyKey = await importVerifyKey(payload.senderSigningJwk, senderSuite);
    const signedContent = encoder.encode(
      JSON.stringify({
        type: payload.type,
        messageId: payload.messageId,
        threadId: payload.threadId,
        senderHandle: payload.senderHandle,
        recipientHandle: payload.recipientHandle,
        subject: payload.subject ?? '',
        body: payload.body,
        timestamp: payload.timestamp,
        nonce: payload.nonce,
      })
    );
    signatureVerified = await verifyBytes(
      verifyKey,
      senderSuite,
      new Uint8Array(signedContent),
      payload.signatureB64
    );
  } catch {
    signatureVerified = false;
  }

  return { payload, signatureVerified };
}

/** Generates a random 256-bit AES-GCM epoch key (base64) for collaborative doc re-keying. */
export function generateEpochKeyB64(): string {
  return randomB64(32);
}

/** Encrypts a Drive file buffer with AES-256-GCM + AAD binding nodeId & filename. */
export async function encryptFileBuffer(
  data: ArrayBuffer,
  nodeId: string,
  fileName: string
): Promise<{ ciphertext: ArrayBuffer; ivB64: string; fileKeyB64: string; sha256: string }> {
  const rawKey = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(32)));
  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
  const aad = encoder.encode(`nwokspace-drive-v2|${nodeId}|${fileName}`);
  const key = await crypto.subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, false, ['encrypt']);
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aad },
    key,
    data
  );
  const sha256 = await sha256Hex(data);
  return {
    ciphertext,
    ivB64: bytesToB64(iv),
    fileKeyB64: bytesToB64(rawKey),
    sha256,
  };
}

/** Decrypts a Drive file buffer with AES-256-GCM + AAD verification. */
export async function decryptFileBuffer(
  ciphertext: ArrayBuffer,
  ivB64: string,
  fileKeyB64: string,
  nodeId: string,
  fileName: string
): Promise<ArrayBuffer> {
  const rawKey = b64ToBytes(fileKeyB64);
  const iv = b64ToBytes(ivB64);
  const aad = encoder.encode(`nwokspace-drive-v2|${nodeId}|${fileName}`);
  const key = await crypto.subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, false, ['decrypt']);
  return crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, ciphertext);
}

/** Encrypts a complete vault snapshot JSON with a user passphrase (supports pre-derived Argon2id or PBKDF2-600k keys). */
export async function encryptSnapshot(
  payload: unknown,
  passphrase: string,
  stats: EncryptedBackupSnapshot['stats'],
  keyMaterial?: { saltB64: string; keyBytes: ArrayBuffer; kdfAlgo: KdfAlgorithm }
): Promise<EncryptedBackupSnapshot> {
  const iterations = OWASP_PBKDF2_ITERATIONS;
  const salt = keyMaterial
    ? b64ToBytes(keyMaterial.saltB64)
    : crypto.getRandomValues(new Uint8Array(new ArrayBuffer(16)));
  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));

  let aesKey: CryptoKey;
  let kdfAlgo: KdfAlgorithm = 'pbkdf2';

  if (keyMaterial) {
    kdfAlgo = keyMaterial.kdfAlgo;
    aesKey = await crypto.subtle.importKey('raw', keyMaterial.keyBytes, { name: 'AES-GCM' }, false, [
      'encrypt',
    ]);
  } else {
    const baseKey = await crypto.subtle.importKey('raw', encoder.encode(passphrase), 'PBKDF2', false, [
      'deriveKey',
    ]);
    aesKey = await crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt']
    );
  }

  const aad = encoder.encode(`nwokspace-backup-v3|${kdfAlgo}|${iterations}`);
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aad },
    aesKey,
    encoder.encode(JSON.stringify(payload))
  );
  return {
    app: 'nWokspace',
    version: 3,
    kdfAlgo,
    exportedAt: Date.now(),
    saltB64: bytesToB64(salt),
    ivB64: bytesToB64(iv),
    iterations,
    ciphertextB64: bytesToB64(ciphertext),
    stats,
  };
}

/** Decrypts a passphrase-protected vault snapshot JSON (v3 Argon2id/PBKDF2 or legacy v2). */
export async function decryptSnapshot<T>(
  snapshot: EncryptedBackupSnapshot,
  passphrase: string,
  derivedKeyBytes?: ArrayBuffer
): Promise<T> {
  if (snapshot.app !== 'nWokspace' || (snapshot.version !== 2 && snapshot.version !== 3)) {
    throw new Error('Unrecognized backup snapshot format.');
  }
  const salt = b64ToBytes(snapshot.saltB64);
  const iv = b64ToBytes(snapshot.ivB64);
  let aesKey: CryptoKey;

  if (derivedKeyBytes) {
    aesKey = await crypto.subtle.importKey('raw', derivedKeyBytes, { name: 'AES-GCM' }, false, [
      'decrypt',
    ]);
  } else {
    const baseKey = await crypto.subtle.importKey('raw', encoder.encode(passphrase), 'PBKDF2', false, [
      'deriveKey',
    ]);
    aesKey = await crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt, iterations: snapshot.iterations, hash: 'SHA-256' },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['decrypt']
    );
  }

  const aad =
    snapshot.version === 3
      ? encoder.encode(`nwokspace-backup-v3|${snapshot.kdfAlgo ?? 'pbkdf2'}|${snapshot.iterations}`)
      : encoder.encode(`nwokspace-backup-v2|${snapshot.iterations}`);

  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv, additionalData: aad },
    aesKey,
    b64ToBytes(snapshot.ciphertextB64)
  );
  return JSON.parse(decoder.decode(plaintext)) as T;
}

/** Encrypts a compacted Yjs Doc snapshot for secure offline backup or sharing. */
export async function encryptDocSnapshot(params: {
  title: string;
  roomId: string;
  epoch: number;
  yjsUpdate: Uint8Array;
  saltB64: string;
  keyBytes: ArrayBuffer;
  kdfAlgo: KdfAlgorithm;
}): Promise<EncryptedDocSnapshot> {
  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
  const aesKey = await crypto.subtle.importKey('raw', params.keyBytes, { name: 'AES-GCM' }, false, [
    'encrypt',
  ]);
  const aad = encoder.encode(`nwokspace-doc-v3|${params.roomId}|${params.epoch}`);
  const payloadBytes = new Uint8Array(params.yjsUpdate);
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aad },
    aesKey,
    payloadBytes
  );
  return {
    app: 'nWokspace-doc',
    version: 3,
    title: params.title,
    roomId: params.roomId,
    epoch: params.epoch,
    kdfAlgo: params.kdfAlgo,
    saltB64: params.saltB64,
    ivB64: bytesToB64(iv),
    iterations: OWASP_PBKDF2_ITERATIONS,
    ciphertextB64: bytesToB64(ciphertext),
    exportedAt: Date.now(),
  };
}

/** Decrypts an encrypted `.nwdoc.json` Yjs snapshot. */
export async function decryptDocSnapshot(
  snapshot: EncryptedDocSnapshot,
  keyBytes: ArrayBuffer
): Promise<Uint8Array> {
  if (snapshot.app !== 'nWokspace-doc' || snapshot.version !== 3) {
    throw new Error('Unrecognized encrypted document snapshot.');
  }
  const aesKey = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, [
    'decrypt',
  ]);
  const aad = encoder.encode(`nwokspace-doc-v3|${snapshot.roomId}|${snapshot.epoch}`);
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: b64ToBytes(snapshot.ivB64), additionalData: aad },
    aesKey,
    b64ToBytes(snapshot.ciphertextB64)
  );
  return new Uint8Array(plain);
}

/** Generates a revocable device subkey pair descriptor for QR device linking. */
export async function generateDeviceSubkey(label: string): Promise<{
  subkeyId: string;
  publicKeyB64: string;
  fingerprint: string;
}> {
  const pair = (await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign', 'verify']
  )) as CryptoKeyPair;
  const rawPub = await crypto.subtle.exportKey('raw', pair.publicKey);
  const publicKeyB64 = bytesToB64(rawPub);
  const hex = (await sha256Hex(`${label}:${publicKeyB64}`)).toUpperCase().slice(0, 16);
  const fingerprint = hex.match(/.{1,4}/g)?.join(' ') ?? hex;
  return {
    subkeyId: `dev_${randomId(6)}`,
    publicKeyB64,
    fingerprint,
  };
}

export function buildDeviceLinkPayload(params: {
  handle: string;
  deviceLabel: string;
  subkeyId: string;
  publicKeyB64: string;
  fingerprint: string;
}): DeviceLinkPayload {
  const now = Date.now();
  return {
    app: 'nWokspace-link',
    version: 2,
    handle: params.handle,
    deviceLabel: params.deviceLabel,
    subkeyId: params.subkeyId,
    publicKeyB64: params.publicKeyB64,
    fingerprint: params.fingerprint,
    roomId: `nw-link-${randomId(8)}`,
    issuedAt: now,
    expiresAt: now + 10 * 60 * 1000,
  };
}

export function parsePublicCard(raw: string): VaultPublicCard | null {
  try {
    const parsed = JSON.parse(raw) as Partial<VaultPublicCard>;
    if (
      parsed.app !== 'nWokspace-card' ||
      parsed.version !== 3 ||
      typeof parsed.handle !== 'string' ||
      !parsed.signingPublicJwk ||
      !parsed.exchangePublicJwk ||
      typeof parsed.fingerprint !== 'string' ||
      typeof parsed.keyBindingSignatureB64 !== 'string'
    ) {
      return null;
    }
    return parsed as VaultPublicCard;
  } catch {
    return null;
  }
}

/** Detects whether the current browser + platform supports WebAuthn PRF unlock. */
export async function checkWebAuthnPRFSupport(): Promise<boolean> {
  try {
    if (typeof window === 'undefined' || !window.PublicKeyCredential) return false;
    const pkc = window.PublicKeyCredential as unknown as {
      getClientCapabilities?: (type: string) => Promise<{ extensions?: string[] }>;
    };
    if (typeof pkc.getClientCapabilities === 'function') {
      const caps = await pkc.getClientCapabilities('public-key');
      return Array.isArray(caps.extensions) && caps.extensions.includes('prf');
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Registers an optional WebAuthn PRF passkey bound to the local vault.
 * Returns null gracefully if cancelled or unsupported in the current sandbox.
 */
export async function registerWebAuthnPRF(handle: string): Promise<{
  credentialIdB64: string;
  saltB64: string;
  verifierB64: string;
} | null> {
  try {
    const challenge = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(32)));
    const salt = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(32)));
    const userId = encoder.encode(handle);
    const cred = (await navigator.credentials.create({
      publicKey: {
        challenge,
        rp: { name: 'nWokspace', id: window.location.hostname },
        user: { id: userId, name: handle, displayName: handle },
        pubKeyCredParams: [
          { type: 'public-key', alg: -7 },
          { type: 'public-key', alg: -257 },
        ],
        authenticatorSelection: { userVerification: 'preferred' },
        extensions: { prf: { eval: { first: salt } } } as AuthenticationExtensionsClientInputs,
      },
    })) as PublicKeyCredential | null;

    if (!cred) return null;
    const extResults = cred.getClientExtensionResults() as {
      prf?: { enabled?: boolean; results?: { first?: ArrayBuffer } };
    };
    const prfFirst = extResults.prf?.results?.first;
    if (!prfFirst) return null;
    const verifier = await sha256Hex(prfFirst);
    return {
      credentialIdB64: bytesToB64(cred.rawId),
      saltB64: bytesToB64(salt),
      verifierB64: verifier,
    };
  } catch {
    return null;
  }
}

/** Attempts passkey PRF unlock against the stored credential verifier. */
export async function verifyWebAuthnPRF(params: {
  credentialIdB64: string;
  saltB64: string;
  verifierB64: string;
}): Promise<boolean> {
  try {
    const challenge = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(32)));
    const salt = b64ToBytes(params.saltB64);
    const credId = b64ToBytes(params.credentialIdB64);
    const assertion = (await navigator.credentials.get({
      publicKey: {
        challenge,
        allowCredentials: [{ id: credId, type: 'public-key' }],
        userVerification: 'preferred',
        extensions: { prf: { eval: { first: salt } } } as AuthenticationExtensionsClientInputs,
      },
    })) as PublicKeyCredential | null;

    if (!assertion) return false;
    const extResults = assertion.getClientExtensionResults() as {
      prf?: { results?: { first?: ArrayBuffer } };
    };
    const prfFirst = extResults.prf?.results?.first;
    if (!prfFirst) return false;
    const candidate = await sha256Hex(prfFirst);
    return safeEqual(candidate, params.verifierB64);
  } catch {
    return false;
  }
}
