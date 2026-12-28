/**
 * @file deviceSync.ts
 * @description Ephemeral QR-code device pairing and encrypted Contacts + Docs sync.
 * Generates a short-lived roomId + 256-bit AES-GCM session secret encoded inside
 * a #pair= URL fragment. Zero identity private keys are ever transmitted.
 */

import { b64ToBytes, bytesToB64, randomB64, randomId } from './crypto';
import { db } from './db';
import type {
  CalendarEventRecord,
  ContactRecord,
  CustomDomainRecord,
  DocRecord,
  IdentityAliasRecord,
} from './types';
import { belongsToVault, filterByVault, withVaultScope } from './vaultScope';

export interface PairingTicket {
  app: 'nWokspace-sync' | 'afno-sync';
  version: 1 | 2;
  roomId: string;
  keyB64: string;
  hostLabel: string;
  expiresAt: number;
}

export interface SyncBundlePayload {
  version?: 1 | 2;
  contacts: ContactRecord[];
  docs: DocRecord[];
  calendarEvents?: CalendarEventRecord[];
  aliases?: IdentityAliasRecord[];
  customDomains?: CustomDomainRecord[];
  exportedAt: number;
}

export interface SyncMergePreview {
  contactsNew: number;
  contactsSkipped: number;
  docsNew: number;
  docsUpdated: number;
  docsSkipped: number;
  eventsNew: number;
  eventsUpdated: number;
  aliasesNew: number;
  domainsNew: number;
}

export interface EncryptedSyncEnvelope {
  ivB64: string;
  ciphertextB64: string;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function createPairingTicket(hostLabel: string): PairingTicket {
  return {
    app: 'nWokspace-sync',
    version: 2,
    roomId: `nw-pair-${randomId(8)}`,
    keyB64: randomB64(32),
    hostLabel: hostLabel || 'Primary Device',
    expiresAt: Date.now() + 10 * 60_000, // 10 minutes
  };
}

export function encodePairingLink(ticket: PairingTicket): string {
  const bytes = encoder.encode(JSON.stringify(ticket));
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  const b64u = btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const origin =
    typeof window !== 'undefined'
      ? `${window.location.origin}${window.location.pathname}`
      : 'https://afno.me/';
  return `${origin}#pair=${b64u}`;
}

export function parsePairingInput(input: string): PairingTicket | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  try {
    let jsonStr = trimmed;
    if (!trimmed.startsWith('{')) {
      const m = trimmed.match(/#pair=([A-Za-z0-9\-_]+)/);
      const token = m ? m[1] : trimmed;
      const norm = token.replace(/-/g, '+').replace(/_/g, '/');
      const padded = norm + '='.repeat((4 - (norm.length % 4)) % 4);
      const bin = atob(padded);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      jsonStr = decoder.decode(bytes);
    }
    const parsed = JSON.parse(jsonStr) as Partial<PairingTicket>;
    if (
      (parsed.app !== 'nWokspace-sync' && parsed.app !== 'afno-sync') ||
      (parsed.version !== 1 && parsed.version !== 2) ||
      typeof parsed.roomId !== 'string' ||
      typeof parsed.keyB64 !== 'string' ||
      typeof parsed.expiresAt !== 'number'
    ) {
      return null;
    }
    if (parsed.expiresAt <= Date.now()) return null;
    return parsed as PairingTicket;
  } catch {
    return null;
  }
}

async function importSessionKey(keyB64: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    b64ToBytes(keyB64),
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function encryptSyncBundle(
  bundle: SyncBundlePayload,
  keyB64: string,
  roomId: string
): Promise<EncryptedSyncEnvelope> {
  const key = await importSessionKey(keyB64);
  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
  const aad = encoder.encode(`nw-sync-v1|${roomId}`);
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aad },
    key,
    encoder.encode(JSON.stringify(bundle))
  );
  return { ivB64: bytesToB64(iv), ciphertextB64: bytesToB64(ciphertext) };
}

export async function decryptSyncBundle(
  env: EncryptedSyncEnvelope,
  keyB64: string,
  roomId: string
): Promise<SyncBundlePayload> {
  const key = await importSessionKey(keyB64);
  const aad = encoder.encode(`nw-sync-v1|${roomId}`);
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: b64ToBytes(env.ivB64), additionalData: aad },
    key,
    b64ToBytes(env.ciphertextB64)
  );
  return JSON.parse(decoder.decode(plain)) as SyncBundlePayload;
}

export async function collectLocalSyncBundle(): Promise<SyncBundlePayload> {
  const [contacts, docs, calendarEvents, aliases, customDomains] = await Promise.all([
    db.contacts.toArray(),
    db.docs.toArray(),
    db.calendarEvents.toArray(),
    db.aliases.toArray(),
    db.customDomains.toArray(),
  ]);
  return {
    version: 2,
    contacts: filterByVault(contacts),
    docs: filterByVault(docs),
    calendarEvents: filterByVault(calendarEvents),
    aliases: filterByVault(aliases),
    customDomains: filterByVault(customDomains),
    exportedAt: Date.now(),
  };
}

/**
 * Computes a dry-run diff preview so users can verify incoming records before writing.
 */
export async function previewSyncBundleMerge(bundle: SyncBundlePayload): Promise<SyncMergePreview> {
  let contactsNew = 0;
  let contactsSkipped = 0;
  let docsNew = 0;
  let docsUpdated = 0;
  let docsSkipped = 0;
  let eventsNew = 0;
  let eventsUpdated = 0;
  let aliasesNew = 0;
  let domainsNew = 0;

  for (const incoming of bundle.contacts ?? []) {
    const existing = await db.contacts.where('handle').equals(incoming.handle).first();
    if (!existing) contactsNew += 1;
    else contactsSkipped += 1;
  }

  for (const incoming of bundle.docs ?? []) {
    const existing = await db.docs.get(incoming.id);
    if (!existing) docsNew += 1;
    else if (incoming.updatedAt > existing.updatedAt) docsUpdated += 1;
    else docsSkipped += 1;
  }

  for (const incoming of bundle.calendarEvents ?? []) {
    const existing = await db.calendarEvents.get(incoming.id);
    if (!existing) eventsNew += 1;
    else if (incoming.updatedAt > existing.updatedAt) eventsUpdated += 1;
  }

  for (const incoming of bundle.aliases ?? []) {
    const existing = await db.aliases.get(incoming.id);
    if (!existing) aliasesNew += 1;
  }

  for (const incoming of bundle.customDomains ?? []) {
    const existing = await db.customDomains.get(incoming.id);
    if (!existing) domainsNew += 1;
  }

  return {
    contactsNew,
    contactsSkipped,
    docsNew,
    docsUpdated,
    docsSkipped,
    eventsNew,
    eventsUpdated,
    aliasesNew,
    domainsNew,
  };
}

/**
 * Merges incoming Contacts, Docs, Calendar events, aliases, and custom domains non-destructively
 * (keeps newer `updatedAt` for Docs/Events and never overwrites an existing contact's pinned key).
 */
export async function mergeSyncBundle(bundle: SyncBundlePayload): Promise<{
  contactsAdded: number;
  docsMerged: number;
  eventsMerged: number;
  aliasesAdded: number;
  domainsAdded: number;
}> {
  let contactsAdded = 0;
  let docsMerged = 0;
  let eventsMerged = 0;
  let aliasesAdded = 0;
  let domainsAdded = 0;

  const existingContacts = filterByVault(await db.contacts.toArray());
  for (const incoming of bundle.contacts ?? []) {
    const existing = existingContacts.find((c) => c.handle === incoming.handle);
    if (!existing) {
      await db.contacts.put(withVaultScope(incoming));
      contactsAdded += 1;
    }
  }

  for (const incoming of bundle.docs ?? []) {
    const existing = await db.docs.get(incoming.id);
    if (!existing || (belongsToVault(existing) && incoming.updatedAt > existing.updatedAt)) {
      await db.docs.put(withVaultScope(incoming));
      docsMerged += 1;
    }
  }

  for (const incoming of bundle.calendarEvents ?? []) {
    const existing = await db.calendarEvents.get(incoming.id);
    if (!existing || (belongsToVault(existing) && incoming.updatedAt > existing.updatedAt)) {
      await db.calendarEvents.put(withVaultScope(incoming));
      eventsMerged += 1;
    }
  }

  for (const incoming of bundle.aliases ?? []) {
    const existing = await db.aliases.get(incoming.id);
    if (!existing) {
      await db.aliases.put(withVaultScope(incoming));
      aliasesAdded += 1;
    }
  }

  for (const incoming of bundle.customDomains ?? []) {
    const existing = await db.customDomains.get(incoming.id);
    if (!existing) {
      await db.customDomains.put(withVaultScope(incoming));
      domainsAdded += 1;
    }
  }

  return { contactsAdded, docsMerged, eventsMerged, aliasesAdded, domainsAdded };
}
