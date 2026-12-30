/**
 * @file moduleRegistry.ts
 * @description Single source of truth for module maturity tiers and verification
 * status. All 17 modules remain visible in the workspace shell; Beta and Lab
 * modules display honest, low-contrast badges and appear in Settings -> Health Check.
 */

import type { WorkspaceModule } from './types';

export type ModuleTier = 'core' | 'beta' | 'lab';

export interface ModuleMaturityEntry {
  id: WorkspaceModule;
  label: string;
  tier: ModuleTier;
  e2eCovered: boolean;
  localPersistence: 'verified' | 'partial' | 'experimental';
  notes: string;
}

export const MODULE_MATURITY: Record<WorkspaceModule, ModuleMaturityEntry> = {
  home: {
    id: 'home',
    label: 'Home',
    tier: 'core',
    e2eCovered: true,
    localPersistence: 'verified',
    notes: 'Overview dashboard, quick actions, authenticator strip, and safe Harness gating.',
  },
  docs: {
    id: 'docs',
    label: 'Docs',
    tier: 'core',
    e2eCovered: true,
    localPersistence: 'verified',
    notes: 'Local-first CRDT docs (Yjs + Dexie) with markdown export and encryption.',
  },
  drive: {
    id: 'drive',
    label: 'Drive',
    tier: 'core',
    e2eCovered: true,
    localPersistence: 'verified',
    notes: 'Encrypted blob storage, mounted folders, and share-link capability model.',
  },
  vault: {
    id: 'vault',
    label: 'Vault',
    tier: 'core',
    e2eCovered: true,
    localPersistence: 'verified',
    notes: 'BIP-39 / WebAuthn-PRF identity vault, autofill, and authenticator TOTP.',
  },
  settings: {
    id: 'settings',
    label: 'Settings',
    tier: 'core',
    e2eCovered: true,
    localPersistence: 'verified',
    notes: 'Appearance, backups, BYO server, plugins, and workspace Health Check.',
  },
  inbox: {
    id: 'inbox',
    label: 'Mail',
    tier: 'beta',
    e2eCovered: false,
    localPersistence: 'partial',
    notes: 'Encrypted sealed-sender inbox; full E2E golden-path suite scheduled for Phase 1.',
  },
  calendar: {
    id: 'calendar',
    label: 'Calendar',
    tier: 'beta',
    e2eCovered: false,
    localPersistence: 'partial',
    notes: 'Local recurrence engine; cross-device sync E2E pending.',
  },
  contacts: {
    id: 'contacts',
    label: 'Contacts',
    tier: 'beta',
    e2eCovered: false,
    localPersistence: 'partial',
    notes: 'WebFinger / NIP-05 lookup and contact sharing; key-rotation E2E pending.',
  },
  capture: {
    id: 'capture',
    label: 'Capture',
    tier: 'beta',
    e2eCovered: false,
    localPersistence: 'partial',
    notes: 'Camera/voice/location capture; cross-browser permission fallback E2E pending.',
  },
  activity: {
    id: 'activity',
    label: 'Activity',
    tier: 'beta',
    e2eCovered: false,
    localPersistence: 'partial',
    notes: 'Local audit ledger for workspace and plugin events.',
  },
  trash: {
    id: 'trash',
    label: 'Trash',
    tier: 'beta',
    e2eCovered: false,
    localPersistence: 'partial',
    notes: 'Soft-delete recovery queue across workspace items.',
  },
  harness: {
    id: 'harness',
    label: 'Harness',
    tier: 'beta',
    e2eCovered: false,
    localPersistence: 'partial',
    notes: 'Opt-in local automation & MCP recipes with human approval gates.',
  },
  sheets: {
    id: 'sheets',
    label: 'Sheets',
    tier: 'lab',
    e2eCovered: false,
    localPersistence: 'experimental',
    notes: 'Local formula spreadsheet; hardened incrementally toward Beta.',
  },
  boards: {
    id: 'boards',
    label: 'Boards',
    tier: 'lab',
    e2eCovered: false,
    localPersistence: 'experimental',
    notes: 'Kanban boards; hardened incrementally toward Beta.',
  },
  talk: {
    id: 'talk',
    label: 'Talk',
    tier: 'lab',
    e2eCovered: false,
    localPersistence: 'experimental',
    notes: 'P2P calls/chat via WebRTC + optional Coturn TURN relay.',
  },
  photos: {
    id: 'photos',
    label: 'Photos',
    tier: 'lab',
    e2eCovered: false,
    localPersistence: 'experimental',
    notes: 'Encrypted media library, EXIF parsing, and offline deduplication.',
  },
  wallet: {
    id: 'wallet',
    label: 'Wallet',
    tier: 'lab',
    e2eCovered: false,
    localPersistence: 'experimental',
    notes: 'Encrypted passes, barcodes, and bill reminders.',
  },
};

export const MODULE_MATURITY_LIST: readonly ModuleMaturityEntry[] = Object.values(MODULE_MATURITY);

export const TIER_LABELS: Record<ModuleTier, string> = {
  core: 'Core',
  beta: 'Beta',
  lab: 'Lab',
};
