/**
 * @file types.ts
 * @description Core TypeScript contracts for nWokspace Self-Custody Workspace.
 * Covers cryptographic identities, device subkeys, sealed-sender envelopes,
 * collaborative Yjs CRDT docs, OPFS/IDB Drive nodes, and Harness preferences.
 */

export type WorkspaceModule =
  | 'home'
  | 'inbox'
  | 'contacts'
  | 'docs'
  | 'drive'
  | 'capture'
  | 'trash'
  | 'vault'
  | 'settings';
export type TrashItemType = 'doc' | 'drive' | 'message' | 'contact';
export type ThemeMode = 'light' | 'dark' | 'oled';
export type AccentPreset = 'indigo' | 'slate' | 'pine' | 'cobalt' | 'copper';
export type DensityMode = 'comfortable' | 'compact';
export type FontScale = 12 | 13 | 14;
export type RelayStrategy = 'nostr' | 'mqtt';
export type KeySuite = 'ed25519-x25519' | 'ecdsa-ecdh-p256';
export type KdfAlgorithm = 'argon2id' | 'pbkdf2';
export type ContactTrustLevel = 'verified' | 'unverified' | 'changed';

export interface ByoServerConfig {
  enabled: boolean;
  baseUrl: string;
  apiToken: string;
  autoPullDropbox: boolean;
  lastHealthOkAt?: number;
  lastBackupSyncAt?: number;
}

export interface HarnessPrefs {
  id: 'default';
  theme: ThemeMode;
  accent: AccentPreset;
  density: DensityMode;
  fontScale: FontScale;
  railCollapsed: boolean;
  inspectorOpen: boolean;
  listPaneWidth: number;
  autoLockMinutes: number;
  relayStrategy: RelayStrategy;
  customRelays: string[];
  turnUrls: string[];
  powDifficulty: number;
  defaultDomain: string;
  byoServer?: ByoServerConfig;
  driveViewMode?: 'list' | 'grid';
  clipboardClearSeconds?: number;
  typewriterMode?: boolean;
  notificationsEnabled?: boolean;
  clipboardHistoryLimit?: number;
  updatedAt: number;
}

export interface DeviceSubkey {
  id: string;
  label: string;
  publicKeyB64: string;
  fingerprint: string;
  createdAt: number;
  lastActiveAt: number;
  revokedAt?: number;
  isCurrent: boolean;
}

export interface VaultRecord {
  id: 'primary';
  handle: string; // e.g. @alex@nwokspace.local
  username: string;
  domain: string;
  keySuite: KeySuite;
  /** Non-extractable Web Crypto signing keypair (structured-cloned in IndexedDB). */
  signingKeyPair: CryptoKeyPair;
  /** Non-extractable Web Crypto key-agreement keypair (structured-cloned in IndexedDB). */
  exchangeKeyPair: CryptoKeyPair;
  signingPublicJwk: JsonWebKey;
  exchangePublicJwk: JsonWebKey;
  fingerprint: string;
  powNonce: number;
  powHash: string;
  powDifficulty: number;
  pinSaltB64: string;
  pinVerifierB64: string;
  /** KDF engine used for PIN & wrapped DEK (Argon2id default, PBKDF2-600k fallback). */
  kdfAlgo?: KdfAlgorithm;
  argon2Phc?: string;
  /** Encrypted session DEK wrapped with the PIN/passkey master key. */
  wrappedDekB64?: string;
  wrappedDekIvB64?: string;
  wrappedDekSaltB64?: string;
  mnemonicHashB64: string;
  /** Optional WebAuthn PRF credential metadata for hardware/passkey unlock. */
  webauthnCredentialIdB64?: string;
  webauthnSaltB64?: string;
  webauthnVerifierB64?: string;
  createdAt: number;
}

export interface PendingKeyChange {
  newSigningPublicJwk: JsonWebKey;
  newExchangePublicJwk?: JsonWebKey;
  newKeySuite?: KeySuite;
  newKeyBindingSignatureB64?: string;
  newFingerprint: string;
  detectedAt: number;
  messagePreview?: string;
}

export interface ContactRecord {
  id: string;
  handle: string;
  displayName: string;
  signingPublicJwk: JsonWebKey;
  exchangePublicJwk: JsonWebKey;
  keySuite: KeySuite;
  fingerprint: string;
  /** Proof that the signing identity authenticated this exchange key. */
  keyBindingSignatureB64?: string;
  verified: boolean;
  trustLevel?: ContactTrustLevel;
  notes?: string;
  tags?: string[];
  pinned?: boolean;
  previousFingerprints?: string[];
  pendingKeyChange?: PendingKeyChange;
  lastSeenAt?: number;
  addedAt: number;
}

/**
 * Zero-knowledge sealed-sender envelope transmitted over WebRTC or exported
 * for asynchronous offline delivery. Version 3 adds Signal-style CSPRNG
 * bucket padding inside the ciphertext to prevent message-length analysis.
 */
export interface SealedEnvelope {
  version: 2 | 3;
  envelopeId: string;
  nonce: string;
  ephemeralPublicJwk: JsonWebKey;
  keySuite: KeySuite;
  ivB64: string;
  ciphertextB64: string;
  /** Additional authenticated data binding envelope context (base64). */
  aadB64: string;
  /** Quantized ciphertext bucket size in bytes (v3 padded envelopes). */
  bucketBytes?: number;
  createdAt: number;
}

export interface MessageAttachmentRef {
  nodeId: string;
  name: string;
  size: number;
  mimeType: string;
  sha256?: string;
}

export interface InboxMessage {
  id: string;
  threadId: string;
  peerHandle: string;
  senderHandle: string;
  recipientHandle: string;
  direction: 'in' | 'out';
  subject?: string;
  body: string;
  attachments?: MessageAttachmentRef[];
  timestamp: number;
  status: 'draft' | 'queued' | 'sent' | 'delivered' | 'read';
  signatureVerified: boolean;
  envelopeJson?: string;
  envelopeNonce: string;
  readAt?: number;
  starred?: boolean;
}

export interface SeenNonceRecord {
  nonce: string;
  seenAt: number;
}

export interface DocCollaborator {
  handle: string;
  fingerprint: string;
  role: 'owner' | 'editor';
  addedAt: number;
  lastSyncedAt?: number;
}

export interface DocVersionSnapshot {
  id: string;
  label: string;
  createdAt: number;
  html: string;
  previewText: string;
  wordCount: number;
}

export interface DocRecord {
  id: string;
  title: string;
  roomId: string;
  epoch: number;
  /** Base64-encoded current symmetric doc key (rotated when collaborator removed). */
  epochKeyB64: string;
  collaborators: DocCollaborator[];
  createdAt: number;
  updatedAt: number;
  lastCompactedAt?: number;
  rawBytesEstimate: number;
  compactedBytesEstimate: number;
  updateCountSinceCompact: number;
  previewText: string;
  pinned?: boolean;
  snapshots?: DocVersionSnapshot[];
}

export type StorageBackend = 'opfs' | 'idb';

export interface DriveNode {
  id: string;
  parentId: string | null;
  type: 'folder' | 'file';
  name: string;
  mimeType: string;
  size: number;
  sha256: string;
  ivB64?: string;
  /** Legacy raw key, present only for files created before the vault-key wrap migration. */
  fileKeyB64?: string;
  wrappedFileKeyB64?: string;
  wrappedFileKeyIvB64?: string;
  fileKeyWrapVersion?: 1;
  storageBackend?: StorageBackend;
  chunkCount?: number;
  createdAt: number;
  updatedAt: number;
  sharedWith?: string[];
  pinned?: boolean;
}

export interface DriveBlobFallback {
  nodeId: string;
  data: ArrayBuffer;
  storedAt: number;
}

export interface ActiveTransfer {
  id: string;
  nodeId?: string;
  fileName: string;
  peerId: string;
  direction: 'send' | 'receive';
  totalBytes: number;
  transferredBytes: number;
  status: 'active' | 'paused' | 'completed' | 'failed' | 'cancelled';
  speedBps: number;
  startedAt: number;
  error?: string;
}

export interface DocUpdateRecord {
  id?: number;
  docId: string;
  update: Uint8Array;
  createdAt: number;
}

export interface EncryptedDocSnapshot {
  app: 'nWokspace-doc';
  version: 3;
  title: string;
  roomId: string;
  epoch: number;
  kdfAlgo: KdfAlgorithm;
  argon2Phc?: string;
  saltB64: string;
  ivB64: string;
  iterations: number;
  ciphertextB64: string;
  exportedAt: number;
}

export interface EncryptedBackupSnapshot {
  app: 'nWokspace';
  version: 2 | 3;
  kdfAlgo?: KdfAlgorithm;
  exportedAt: number;
  saltB64: string;
  ivB64: string;
  iterations: number;
  ciphertextB64: string;
  stats: {
    contacts: number;
    messages: number;
    docs: number;
    driveNodes: number;
    devices: number;
  };
}

export interface VaultPublicCard {
  app: 'nWokspace-card';
  version: 3;
  handle: string;
  keySuite: KeySuite;
  signingPublicJwk: JsonWebKey;
  exchangePublicJwk: JsonWebKey;
  fingerprint: string;
  keyBindingSignatureB64: string;
  createdAt: number;
}

export interface DeviceLinkPayload {
  app: 'nWokspace-link';
  version: 2;
  handle: string;
  deviceLabel: string;
  subkeyId: string;
  publicKeyB64: string;
  fingerprint: string;
  roomId: string;
  issuedAt: number;
  expiresAt: number;
}

export interface TrashRecord {
  id: string;
  itemType: TrashItemType;
  originalId: string;
  title: string;
  subtitle?: string;
  sizeBytes: number;
  /** Serialized record payload (or array of DriveNode records for folder subtrees). */
  payloadJson: string;
  deletedAt: number;
  expiresAt: number;
}

export interface LinkedFolderRecord {
  id: string;
  label: string;
  /** Structured-cloned FileSystemDirectoryHandle (supported in Chromium browsers). */
  handle: FileSystemDirectoryHandle;
  createdAt: number;
  lastAccessedAt: number;
  permissionHint?: PermissionState;
  backgroundSyncEnabled?: boolean;
  /** Per-file checkpoints used to detect edits on either side without scanning unchanged bytes. */
  syncManifest?: Record<string, LinkedFolderSyncEntry>;
}

export interface LinkedFolderSyncEntry {
  nodeId: string;
  localHash: string;
  driveHash: string;
  localSize: number;
  localModifiedAt: number;
  lastSyncedAt: number;
}

export interface ClipboardEntryRecord {
  id: string;
  text: string;
  source: 'manual' | 'clipboard' | 'gps' | 'capture';
  pinned: boolean;
  createdAt: number;
}

export type CaptureTab = 'camera' | 'voice' | 'location' | 'utilities';

export interface ToastMessage {
  id: string;
  message: string;
  tone?: 'neutral' | 'ok' | 'warn' | 'err';
  actionLabel?: string;
  onAction?: () => void;
}
