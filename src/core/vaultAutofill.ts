/**
 * @file vaultAutofill.ts
 * @description Client-side encrypted Vault Autofill engine for Afno Workspace.
 *
 * Security invariants:
 * - Secret payloads (passwords, TOTP seeds, card numbers, CVVs, PINs, identities,
 *   notes, custom fields) are encrypted client-side with AES-256-GCM using the
 *   in-memory session DEK before writing to IndexedDB.
 * - TOTP (RFC 6238) runs purely via Web Crypto HMAC — zero external libraries.
 * - Password health audit runs 100% locally in memory with zero network leakage.
 */

import { OWASP_PBKDF2_ITERATIONS, bytesToB64, b64ToBytes, randomId } from './crypto';
import { getSessionDek } from './sessionDek';
import type { VaultItemKind, VaultItemRecord } from './types';

export type OtpAlgorithm = 'SHA-1' | 'SHA-256' | 'SHA-512';
export type OtpType = 'totp' | 'hotp';

export interface VaultCustomField {
  label: string;
  value: string;
  hidden?: boolean;
}

export interface VaultSecretPayload {
  // Login fields
  username?: string;
  password?: string;
  totpSecret?: string;
  // Standalone or Login Authenticator OTP options
  otpType?: OtpType;
  otpIssuer?: string;
  otpAccount?: string;
  otpAlgorithm?: OtpAlgorithm;
  otpDigits?: 6 | 7 | 8;
  otpPeriod?: number;
  otpCounter?: number;
  // Card fields
  cardholderName?: string;
  cardNumber?: string;
  expMonth?: string;
  expYear?: string;
  cvv?: string;
  brand?: string;
  // Identity fields
  fullName?: string;
  email?: string;
  phone?: string;
  address?: string;
  company?: string;
  // Shared
  notes?: string;
  customFields?: VaultCustomField[];
}

export interface DecryptedVaultItem {
  record: VaultItemRecord;
  secret: VaultSecretPayload;
}

export interface PasswordHealthIssue {
  itemId: string;
  title: string;
  kind: 'weak' | 'reused' | 'missing_totp' | 'stale';
  detail: string;
}

export interface PasswordHealthReport {
  totalLogins: number;
  withTotp: number;
  weakCount: number;
  reusedCount: number;
  staleCount: number;
  missingTotpCount: number;
  issues: PasswordHealthIssue[];
}

// ---------- Fallback ephemeral key when running in guest local preview ----------
let guestKeyPromise: Promise<CryptoKey> | null = null;

async function resolveVaultCryptoKey(): Promise<{ key: CryptoKey; isGuest: boolean }> {
  const dek = getSessionDek();
  if (dek) return { key: dek, isGuest: false };
  // Never store plaintext secrets even in guest preview; keep ephemeral in-memory key for the session
  if (!guestKeyPromise) {
    guestKeyPromise = crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
      'encrypt',
      'decrypt',
    ]);
  }
  return { key: await guestKeyPromise, isGuest: true };
}

export async function encryptVaultSecret(
  secret: VaultSecretPayload
): Promise<{ encryptedPayloadB64: string; ivB64: string; isGuest: boolean }> {
  const { key, isGuest } = await resolveVaultCryptoKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = new TextEncoder().encode(JSON.stringify(secret));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain);
  return {
    encryptedPayloadB64: bytesToB64(new Uint8Array(ct)),
    ivB64: bytesToB64(iv),
    isGuest,
  };
}

export async function decryptVaultSecret(
  encryptedPayloadB64: string,
  ivB64: string
): Promise<VaultSecretPayload> {
  const { key } = await resolveVaultCryptoKey();
  const iv = b64ToBytes(ivB64);
  const ct = b64ToBytes(encryptedPayloadB64);
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: new Uint8Array(iv) },
    key,
    new Uint8Array(ct)
  );
  return JSON.parse(new TextDecoder().decode(plain)) as VaultSecretPayload;
}

export function normalizeOriginHost(input: string): string {
  const trimmed = input.trim().toLowerCase();
  if (!trimmed) return '';
  try {
    const url = trimmed.includes('://') ? new URL(trimmed) : new URL(`https://${trimmed}`);
    return url.hostname.replace(/^www\./, '');
  } catch {
    return trimmed.replace(/^www\./, '').split('/')[0] || '';
  }
}

export function maskCardNumber(raw?: string): string {
  const digits = (raw || '').replace(/\D/g, '');
  if (digits.length < 4) return '••••';
  return `•••• ${digits.slice(-4)}`;
}

// ---------- RFC 4226 HOTP & RFC 6238 TOTP (Base32 + Web Crypto HMAC) ----------
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function cleanBase32Secret(input: string): string {
  return input
    .toUpperCase()
    .replace(/[\s\-=]/g, '');
}

export function isValidBase32Secret(input: string): boolean {
  const cleaned = cleanBase32Secret(input);
  if (cleaned.length < 8) return false;
  for (let i = 0; i < cleaned.length; i++) {
    if (BASE32_ALPHABET.indexOf(cleaned[i]) === -1) return false;
  }
  return decodeBase32(cleaned).length > 0;
}

export function decodeBase32(input: string): Uint8Array {
  const clean = cleanBase32Secret(input);
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (let i = 0; i < clean.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(clean[i]);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

export interface ParsedOtpAuth {
  type: OtpType;
  issuer: string;
  account: string;
  secret: string;
  algorithm: OtpAlgorithm;
  digits: 6 | 7 | 8;
  period: number;
  counter: number;
  isUri: boolean;
}

export function parseOtpAuthUri(raw: string): ParsedOtpAuth {
  const trimmed = raw.trim();
  if (/^otpauth:\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      const otpHost = u.hostname.toLowerCase();
      const type: OtpType = otpHost === 'hotp' ? 'hotp' : 'totp';
      const algRaw = (u.searchParams.get('algorithm') || 'SHA1').toUpperCase();
      const algorithm: OtpAlgorithm =
        algRaw === 'SHA256' || algRaw === 'SHA-256'
          ? 'SHA-256'
          : algRaw === 'SHA512' || algRaw === 'SHA-512'
            ? 'SHA-512'
            : 'SHA-1';

      const rawLabel = decodeURIComponent(u.pathname.replace(/^\/+/, ''));
      let labelIssuer = '';
      let account = rawLabel;
      const colonIdx = rawLabel.indexOf(':');
      if (colonIdx >= 0) {
        labelIssuer = rawLabel.slice(0, colonIdx).trim();
        account = rawLabel.slice(colonIdx + 1).trim();
      }
      const paramIssuer = (u.searchParams.get('issuer') || '').trim();
      const rawDigits = Number(u.searchParams.get('digits')) || 6;
      const digits: 6 | 7 | 8 = rawDigits === 8 ? 8 : rawDigits === 7 ? 7 : 6;
      const period = Math.min(120, Math.max(15, Number(u.searchParams.get('period')) || 30));
      const rawCounter = Number(u.searchParams.get('counter'));
      const counter = Number.isFinite(rawCounter) && rawCounter >= 0 ? Math.floor(rawCounter) : 0;

      return {
        type,
        issuer: paramIssuer || labelIssuer,
        account,
        secret: cleanBase32Secret(u.searchParams.get('secret') || ''),
        algorithm,
        digits,
        period,
        counter,
        isUri: true,
      };
    } catch {
      // Malformed URL falls through to raw Base32 sanitization
    }
  }
  return {
    type: 'totp',
    issuer: '',
    account: '',
    secret: cleanBase32Secret(trimmed),
    algorithm: 'SHA-1',
    digits: 6,
    period: 30,
    counter: 0,
    isUri: false,
  };
}

export function buildOtpAuthUri(opts: {
  type?: OtpType;
  issuer: string;
  account?: string;
  secret: string;
  algorithm?: OtpAlgorithm;
  digits?: 6 | 7 | 8;
  period?: number;
  counter?: number;
}): string {
  const type: OtpType = opts.type === 'hotp' ? 'hotp' : 'totp';
  const issuer = opts.issuer.trim() || 'Afno Account';
  const account = (opts.account || '').trim();
  const label = account ? `${issuer}:${account}` : issuer;
  const algMap: Record<OtpAlgorithm, string> = {
    'SHA-1': 'SHA1',
    'SHA-256': 'SHA256',
    'SHA-512': 'SHA512',
  };
  const algorithm = opts.algorithm || 'SHA-1';
  const digits = opts.digits === 8 || opts.digits === 7 ? opts.digits : 6;
  const params = new URLSearchParams({
    secret: cleanBase32Secret(opts.secret),
    issuer,
    algorithm: algMap[algorithm],
    digits: String(digits),
  });
  if (type === 'hotp') {
    params.set('counter', String(Math.max(0, Math.floor(opts.counter ?? 0))));
  } else {
    params.set('period', String(Math.min(120, Math.max(15, Math.floor(opts.period ?? 30)))));
  }
  return `otpauth://${type}/${encodeURIComponent(label)}?${params.toString()}`;
}

export function formatOtpCode(code: string): string {
  if (code.length === 8) return `${code.slice(0, 4)} ${code.slice(4)}`;
  if (code.length === 7) return `${code.slice(0, 3)} ${code.slice(3)}`;
  if (code.length === 6) return `${code.slice(0, 3)} ${code.slice(3)}`;
  return code;
}

async function computeHmacOtpCode(
  keyBytes: Uint8Array,
  counter: number,
  algorithm: OtpAlgorithm,
  digits: number
): Promise<string> {
  const msg = new Uint8Array(8);
  let c = Math.max(0, Math.floor(counter));
  for (let i = 7; i >= 0; i--) {
    msg[i] = c & 0xff;
    c = Math.floor(c / 256);
  }
  const key = await crypto.subtle.importKey(
    'raw',
    new Uint8Array(keyBytes),
    { name: 'HMAC', hash: algorithm },
    false,
    ['sign']
  );
  const hmac = new Uint8Array(await crypto.subtle.sign('HMAC', key, msg));
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binCode =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  const mod = 10 ** digits;
  return String(binCode % mod).padStart(digits, '0');
}

export async function generateHotpCode(
  secretOrUri: string,
  counter: number = 0,
  opts?: { algorithm?: OtpAlgorithm; digits?: 6 | 7 | 8 }
): Promise<{ code: string; counter: number; algorithm: OtpAlgorithm; digits: 6 | 7 | 8 }> {
  const parsed = parseOtpAuthUri(secretOrUri);
  const keyBytes = decodeBase32(parsed.secret);
  if (keyBytes.length === 0) {
    throw new Error('Invalid HOTP Base32 secret.');
  }
  const algorithm = (!parsed.isUri && opts?.algorithm) || parsed.algorithm;
  const digits = (!parsed.isUri && opts?.digits) || parsed.digits;
  const safeCounter = Number.isFinite(counter) && counter >= 0 ? Math.floor(counter) : parsed.counter;
  const code = await computeHmacOtpCode(keyBytes, safeCounter, algorithm, digits);
  return { code, counter: safeCounter, algorithm, digits };
}

export async function generateTotpCode(
  secretOrUri: string,
  nowMs: number = Date.now(),
  opts?: { algorithm?: OtpAlgorithm; digits?: 6 | 7 | 8; period?: number }
): Promise<{
  code: string;
  remainingSec: number;
  period: number;
  algorithm: OtpAlgorithm;
  digits: 6 | 7 | 8;
}> {
  const parsed = parseOtpAuthUri(secretOrUri);
  const keyBytes = decodeBase32(parsed.secret);
  if (keyBytes.length === 0) {
    throw new Error('Invalid TOTP Base32 secret.');
  }
  const algorithm = (!parsed.isUri && opts?.algorithm) || parsed.algorithm;
  const digits = (!parsed.isUri && opts?.digits) || parsed.digits;
  const period = Math.min(120, Math.max(15, (!parsed.isUri && opts?.period) || parsed.period));
  const epochSec = Math.floor(nowMs / 1000);
  const counter = Math.floor(epochSec / period);
  const remainingSec = period - (epochSec % period);
  const code = await computeHmacOtpCode(keyBytes, counter, algorithm, digits);
  return { code, remainingSec, period, algorithm, digits };
}

// ---------- Encrypted Authenticator Migration Bundle (AES-256-GCM) ----------
export interface AuthenticatorExportEntry {
  title: string;
  issuer: string;
  account: string;
  type: OtpType;
  secret: string;
  algorithm: OtpAlgorithm;
  digits: 6 | 7 | 8;
  period: number;
  counter: number;
  favorite?: boolean;
}

export interface EncryptedAuthenticatorBundle {
  app: 'afno-authenticator';
  version: 1;
  kdf: 'PBKDF2-SHA256';
  iterations: number;
  saltB64: string;
  ivB64: string;
  ciphertextB64: string;
  exportedAt: number;
  count: number;
}

const MIGRATION_AAD = new TextEncoder().encode('afno-authenticator-migration-v1');

async function deriveMigrationAesKey(
  passphrase: string,
  salt: Uint8Array,
  iterations: number,
  usage: 'encrypt' | 'decrypt'
): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: new Uint8Array(salt),
      iterations,
      hash: 'SHA-256',
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    [usage]
  );
}

export async function exportEncryptedAuthenticatorBundle(
  entries: AuthenticatorExportEntry[],
  passphrase: string
): Promise<EncryptedAuthenticatorBundle> {
  if (passphrase.trim().length < 8) {
    throw new Error('Use a migration passphrase of at least 8 characters.');
  }
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveMigrationAesKey(passphrase, salt, OWASP_PBKDF2_ITERATIONS, 'encrypt');
  const plaintext = new TextEncoder().encode(JSON.stringify({ entries }));
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: MIGRATION_AAD },
    key,
    plaintext
  );
  return {
    app: 'afno-authenticator',
    version: 1,
    kdf: 'PBKDF2-SHA256',
    iterations: OWASP_PBKDF2_ITERATIONS,
    saltB64: bytesToB64(salt),
    ivB64: bytesToB64(iv),
    ciphertextB64: bytesToB64(new Uint8Array(ct)),
    exportedAt: Date.now(),
    count: entries.length,
  };
}

export async function importEncryptedAuthenticatorBundle(
  rawJson: string,
  passphrase: string
): Promise<AuthenticatorExportEntry[]> {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(rawJson) as Record<string, unknown>;
  } catch {
    throw new Error('Invalid migration JSON file.');
  }
  if (
    !parsed ||
    parsed.app !== 'afno-authenticator' ||
    parsed.version !== 1 ||
    typeof parsed.saltB64 !== 'string' ||
    typeof parsed.ivB64 !== 'string' ||
    typeof parsed.ciphertextB64 !== 'string'
  ) {
    throw new Error('Unsupported or corrupted Afno Authenticator migration bundle.');
  }
  const iterations = Math.min(2_000_000, Math.max(100_000, Number(parsed.iterations) || OWASP_PBKDF2_ITERATIONS));
  const salt = b64ToBytes(parsed.saltB64);
  const iv = b64ToBytes(parsed.ivB64);
  const ct = b64ToBytes(parsed.ciphertextB64);
  const key = await deriveMigrationAesKey(passphrase, salt, iterations, 'decrypt');
  const plainBuf = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: new Uint8Array(iv), additionalData: MIGRATION_AAD },
    key,
    new Uint8Array(ct)
  );
  const decoded = JSON.parse(new TextDecoder().decode(plainBuf)) as { entries?: unknown[] };
  if (!Array.isArray(decoded.entries)) {
    throw new Error('Decrypted migration bundle contains no token entries.');
  }
  const safeEntries: AuthenticatorExportEntry[] = [];
  for (const row of decoded.entries.slice(0, 500)) {
    if (!row || typeof row !== 'object') continue;
    const r = row as Record<string, unknown>;
    const secret = cleanBase32Secret(typeof r.secret === 'string' ? r.secret : '');
    if (!isValidBase32Secret(secret)) continue;
    const alg: OtpAlgorithm =
      r.algorithm === 'SHA-256' || r.algorithm === 'SHA-512' ? r.algorithm : 'SHA-1';
    const dNum = Number(r.digits);
    const digits: 6 | 7 | 8 = dNum === 8 ? 8 : dNum === 7 ? 7 : 6;
    safeEntries.push({
      title: typeof r.title === 'string' && r.title.trim() ? r.title.trim().slice(0, 120) : 'Authenticator',
      issuer: typeof r.issuer === 'string' ? r.issuer.trim().slice(0, 120) : '',
      account: typeof r.account === 'string' ? r.account.trim().slice(0, 160) : '',
      type: r.type === 'hotp' ? 'hotp' : 'totp',
      secret,
      algorithm: alg,
      digits,
      period: Math.min(120, Math.max(15, Number(r.period) || 30)),
      counter: Math.max(0, Math.floor(Number(r.counter) || 0)),
      favorite: Boolean(r.favorite),
    });
  }
  if (safeEntries.length === 0) {
    throw new Error('No valid Base32 tokens found in decrypted bundle.');
  }
  return safeEntries;
}

// ---------- CSPRNG Password & Passphrase Generator ----------
const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const LOWER = 'abcdefghijkmnopqrstuvwxyz';
const DIGITS = '23456789';
const SYMBOLS = '!@#$%^&*-_=+?';

const PASSPHRASE_WORDS = [
  'amber', 'anchor', 'aspen', 'atlas', 'basalt', 'beacon', 'birch', 'boulder',
  'breeze', 'bridge', 'canyon', 'cedar', 'cinder', 'clover', 'cobalt', 'compass',
  'copper', 'coral', 'crater', 'cypress', 'delta', 'drift', 'ember', 'falcon',
  'fjord', 'flint', 'forest', 'fossil', 'frost', 'garnet', 'glacier', 'granite',
  'harbor', 'hazel', 'horizon', 'ivory', 'jasper', 'juniper', 'lantern', 'larch',
  'laurel', 'linen', 'lotus', 'marble', 'meadow', 'mesa', 'mistral', 'moss',
  'nebula', 'north', 'obsidian', 'ochre', 'olive', 'onyx', 'orchid', 'osprey',
  'pebble', 'pine', 'plover', 'prism', 'quartz', 'raven', 'ridge', 'ripple',
  'river', 'saffron', 'sage', 'sand', 'sierra', 'slate', 'spruce', 'stone',
  'summit', 'timber', 'topaz', 'tundra', 'umber', 'valley', 'velvet', 'willow',
];

function secureRandomInt(max: number): number {
  const arr = new Uint32Array(1);
  const limit = Math.floor(0xffffffff / max) * max;
  let val = 0;
  do {
    crypto.getRandomValues(arr);
    val = arr[0];
  } while (val >= limit);
  return val % max;
}

export function generateStrongPassword(options: {
  mode: 'random' | 'passphrase';
  length: number;
  upper?: boolean;
  lower?: boolean;
  digits?: boolean;
  symbols?: boolean;
}): { value: string; entropyBits: number } {
  if (options.mode === 'passphrase') {
    const count = Math.min(10, Math.max(3, options.length));
    const words: string[] = [];
    for (let i = 0; i < count; i++) {
      words.push(PASSPHRASE_WORDS[secureRandomInt(PASSPHRASE_WORDS.length)]);
    }
    const num = secureRandomInt(90) + 10;
    return {
      value: `${words.join('-')}-${num}`,
      entropyBits: Math.round(count * Math.log2(PASSPHRASE_WORDS.length) + Math.log2(90)),
    };
  }

  let alphabet = '';
  if (options.upper !== false) alphabet += UPPER;
  if (options.lower !== false) alphabet += LOWER;
  if (options.digits !== false) alphabet += DIGITS;
  if (options.symbols !== false) alphabet += SYMBOLS;
  if (!alphabet) alphabet = LOWER + DIGITS;

  const len = Math.min(64, Math.max(8, options.length));
  const chars: string[] = [];
  for (let i = 0; i < len; i++) {
    chars.push(alphabet[secureRandomInt(alphabet.length)]);
  }
  return {
    value: chars.join(''),
    entropyBits: Math.round(len * Math.log2(alphabet.length)),
  };
}

export function estimatePasswordStrength(password: string): {
  label: 'Weak' | 'Fair' | 'Strong' | 'Very strong';
  entropyBits: number;
} {
  if (!password) return { label: 'Weak', entropyBits: 0 };
  let pool = 0;
  if (/[a-z]/.test(password)) pool += 26;
  if (/[A-Z]/.test(password)) pool += 26;
  if (/\d/.test(password)) pool += 10;
  if (/[^a-zA-Z0-9]/.test(password)) pool += 32;
  const entropyBits = Math.round(password.length * Math.log2(Math.max(pool, 1)));
  if (password.length < 10 || entropyBits < 45) return { label: 'Weak', entropyBits };
  if (entropyBits < 65) return { label: 'Fair', entropyBits };
  if (entropyBits < 90) return { label: 'Strong', entropyBits };
  return { label: 'Very strong', entropyBits };
}

// ---------- Offline Password Health Audit ----------
export function computePasswordHealthAudit(
  items: DecryptedVaultItem[],
  nowMs: number = Date.now()
): PasswordHealthReport {
  const logins = items.filter((i) => i.record.kind === 'login');
  const pwCounts = new Map<string, number>();
  for (const item of logins) {
    const pw = item.secret.password || '';
    if (!pw) continue;
    pwCounts.set(pw, (pwCounts.get(pw) || 0) + 1);
  }

  const issues: PasswordHealthIssue[] = [];
  let weakCount = 0;
  let reusedCount = 0;
  let staleCount = 0;
  let missingTotpCount = 0;
  let withTotp = 0;
  const staleCutoff = nowMs - 180 * 86_400_000;

  for (const item of logins) {
    const pw = item.secret.password || '';
    const strength = estimatePasswordStrength(pw);
    if (strength.label === 'Weak') {
      weakCount++;
      issues.push({
        itemId: item.record.id,
        title: item.record.title,
        kind: 'weak',
        detail: pw ? `Low entropy (${strength.entropyBits} bits)` : 'Empty password',
      });
    }
    if (pw && (pwCounts.get(pw) || 0) > 1) {
      reusedCount++;
      issues.push({
        itemId: item.record.id,
        title: item.record.title,
        kind: 'reused',
        detail: `Shared across ${pwCounts.get(pw)} logins`,
      });
    }
    if (item.secret.totpSecret?.trim()) {
      withTotp++;
    } else {
      missingTotpCount++;
      issues.push({
        itemId: item.record.id,
        title: item.record.title,
        kind: 'missing_totp',
        detail: 'No 2FA TOTP seed configured',
      });
    }
    const changed = item.record.passwordChangedAt ?? item.record.createdAt;
    if (changed < staleCutoff) {
      staleCount++;
      issues.push({
        itemId: item.record.id,
        title: item.record.title,
        kind: 'stale',
        detail: 'Older than 180 days',
      });
    }
  }

  return {
    totalLogins: logins.length,
    withTotp,
    weakCount,
    reusedCount,
    staleCount,
    missingTotpCount,
    issues,
  };
}

// ---------- Bitwarden JSON & Standard CSV Importer ----------
export interface ParsedImportItem {
  kind: VaultItemKind;
  title: string;
  subtitle?: string;
  origins: string[];
  secret: VaultSecretPayload;
}

function parseCsvLine(line: string): string[] {
  const result: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      result.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  result.push(cur);
  return result;
}

export function parseAutofillImport(rawText: string): {
  format: 'bitwarden-json' | 'csv' | 'unknown';
  items: ParsedImportItem[];
  error?: string;
} {
  const trimmed = rawText.trim();
  if (!trimmed) return { format: 'unknown', items: [], error: 'File is empty.' };

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as { items?: Array<Record<string, unknown>> };
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed.items) ? parsed.items : [];
      const items: ParsedImportItem[] = [];
      for (const row of list.slice(0, 1000)) {
        const bwType = Number(row.type || 1);
        const name = typeof row.name === 'string' && row.name.trim() ? row.name.trim() : 'Imported item';
        const notes = typeof row.notes === 'string' ? row.notes : undefined;

        if (bwType === 1 && row.login && typeof row.login === 'object') {
          const login = row.login as Record<string, unknown>;
          const uris = Array.isArray(login.uris)
            ? login.uris
                .map((u) => normalizeOriginHost(String((u as Record<string, unknown>)?.uri || '')))
                .filter(Boolean)
            : [];
          const username = typeof login.username === 'string' ? login.username : '';
          items.push({
            kind: 'login',
            title: name,
            subtitle: username || uris[0] || undefined,
            origins: uris,
            secret: {
              username,
              password: typeof login.password === 'string' ? login.password : '',
              totpSecret: typeof login.totp === 'string' ? login.totp : undefined,
              notes,
            },
          });
        } else if (bwType === 3 && row.card && typeof row.card === 'object') {
          const card = row.card as Record<string, unknown>;
          const num = typeof card.number === 'string' ? card.number : '';
          items.push({
            kind: 'card',
            title: name,
            subtitle: maskCardNumber(num),
            origins: [],
            secret: {
              cardholderName: typeof card.cardholderName === 'string' ? card.cardholderName : '',
              cardNumber: num,
              expMonth: typeof card.expMonth === 'string' ? card.expMonth : '',
              expYear: typeof card.expYear === 'string' ? card.expYear : '',
              cvv: typeof card.code === 'string' ? card.code : '',
              brand: typeof card.brand === 'string' ? card.brand : '',
              notes,
            },
          });
        } else if (bwType === 4 && row.identity && typeof row.identity === 'object') {
          const id = row.identity as Record<string, unknown>;
          const fullName = [id.firstName, id.middleName, id.lastName].filter(Boolean).join(' ');
          items.push({
            kind: 'identity',
            title: name,
            subtitle: (typeof id.email === 'string' && id.email) || fullName || undefined,
            origins: [],
            secret: {
              fullName,
              email: typeof id.email === 'string' ? id.email : '',
              phone: typeof id.phone === 'string' ? id.phone : '',
              company: typeof id.company === 'string' ? id.company : '',
              address: [id.address1, id.city, id.state, id.postalCode, id.country]
                .filter(Boolean)
                .join(', '),
              notes,
            },
          });
        } else {
          items.push({
            kind: 'secure_note',
            title: name,
            origins: [],
            secret: { notes },
          });
        }
      }
      return { format: 'bitwarden-json', items };
    } catch {
      return { format: 'unknown', items: [], error: 'Malformed JSON import file.' };
    }
  }

  // Standard Chrome / 1Password / Bitwarden CSV
  const lines = trimmed.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) {
    return { format: 'unknown', items: [], error: 'CSV must include a header row and at least one entry.' };
  }
  const headers = parseCsvLine(lines[0]).map((h) => h.trim().toLowerCase());
  const col = (...names: string[]) => headers.findIndex((h) => names.some((n) => h === n || h.includes(n)));

  const iName = col('name', 'title');
  const iUrl = col('url', 'login_uri', 'website', 'origin');
  const iUser = col('username', 'login_username', 'user', 'email');
  const iPass = col('password', 'login_password', 'pass');
  const iTotp = col('totp', 'otp', 'login_totp');
  const iNotes = col('notes', 'note');

  if (iUser === -1 && iPass === -1 && iUrl === -1) {
    return { format: 'unknown', items: [], error: 'Unrecognized CSV headers. Expected url, username, password.' };
  }

  const items: ParsedImportItem[] = [];
  for (const line of lines.slice(1, 1001)) {
    const cells = parseCsvLine(line);
    const urlVal = iUrl >= 0 ? cells[iUrl] || '' : '';
    const host = normalizeOriginHost(urlVal);
    const userVal = iUser >= 0 ? cells[iUser] || '' : '';
    const passVal = iPass >= 0 ? cells[iPass] || '' : '';
    const titleVal = (iName >= 0 ? cells[iName] : '') || host || userVal || 'Imported login';
    items.push({
      kind: 'login',
      title: titleVal.trim(),
      subtitle: userVal || host || undefined,
      origins: host ? [host] : [],
      secret: {
        username: userVal,
        password: passVal,
        totpSecret: iTotp >= 0 && cells[iTotp] ? cells[iTotp].trim() : undefined,
        notes: iNotes >= 0 && cells[iNotes] ? cells[iNotes] : undefined,
      },
    });
  }
  return { format: 'csv', items };
}

export function createVaultItemId(): string {
  return `vlt_${randomId(8)}`;
}

export const BROWSER_EXTENSION_BRIDGE_SPEC = {
  protocol: 'afno-autofill-bridge-v1',
  transport: 'native-messaging-or-localhost-loopback',
  encryption: 'ephemeral-x25519-aes-256-gcm',
  originMatching: 'eTLD+1 strict hostname verification (blocks subdomain & phishing lookalikes)',
  memoryPolicy: 'Unlocked DEK never leaves RAM; cleared immediately on lock or tab hide',
  supportedActions: [
    'vault.matchOrigin',
    'vault.getTotpCode',
    'vault.proposeSaveLogin',
    'vault.lock',
  ],
  conditionalPasskeySupport: 'WebAuthn navigator.credentials conditional UI bridge ready',
};
