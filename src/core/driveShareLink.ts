/**
 * @file driveShareLink.ts
 * @description Creates and decrypts zero-knowledge encrypted Drive share links
 * where the AES-256-GCM key lives strictly inside the URL #fragment so servers
 * and HTTP logs never see the decryption key.
 */

export interface EncryptedShareEnvelope {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  ivB64: string;
  ciphertextB64: string;
  url: string;
  keyHex: string;
}

function bytesToB64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function b64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const buf = new ArrayBuffer(bin.length);
  const out = new Uint8Array(buf);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export async function createEncryptedShareLink(
  nodeId: string,
  name: string,
  mimeType: string,
  size: number,
  contentBytes: ArrayBuffer,
  domain = 'afno.me'
): Promise<EncryptedShareEnvelope> {
  const key = await crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    true,
    ['encrypt', 'decrypt']
  );
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipherBuf = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    contentBytes
  );
  const rawKey = new Uint8Array(await crypto.subtle.exportKey('raw', key));
  const keyHex = Array.from(rawKey, (b) => b.toString(16).padStart(2, '0')).join('');
  const cleanDomain = (domain || 'afno.me').trim().toLowerCase().replace(/^@+/, '');

  return {
    id: nodeId,
    name,
    mimeType,
    size,
    ivB64: bytesToB64(iv),
    ciphertextB64: bytesToB64(new Uint8Array(cipherBuf)),
    keyHex,
    url: `https://${cleanDomain}/share.html?id=${encodeURIComponent(nodeId)}#${keyHex}`,
  };
}

export async function decryptShareEnvelopeWithFragment(
  ivB64: string,
  ciphertextB64: string,
  urlOrKeyHex: string
): Promise<ArrayBuffer> {
  const keyHex = urlOrKeyHex.includes('#')
    ? urlOrKeyHex.split('#')[1].trim()
    : urlOrKeyHex.trim();
  const matched = keyHex.match(/.{2}/g);
  if (!matched || matched.length !== 32) {
    throw new Error('Invalid #fragment decryption key.');
  }
  const keyBuf = new ArrayBuffer(32);
  const keyBytes = new Uint8Array(keyBuf);
  matched.forEach((h, i) => {
    keyBytes[i] = parseInt(h, 16);
  });
  const key = await crypto.subtle.importKey('raw', keyBuf, 'AES-GCM', false, ['decrypt']);
  return crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: b64ToBytes(ivB64) },
    key,
    b64ToBytes(ciphertextB64)
  );
}
