/**
 * @description Core TypeScript contracts for Afno Workspace.
 * Covers cryptographic identities, multi-vault profiles, device subkeys,
 * sealed-sender envelopes, collaborative Yjs CRDT docs, OPFS/IDB Drive nodes, and preferences.
 */

export type WorkspaceModule =
  | 'home'
  | 'inbox'
  | 'calendar'
  | 'docs'
  | 'sheets'
  | 'boards'
  | 'talk'
  | 'drive'
  | 'photos'
  | 'capture'
  | 'wallet'
  | 'activity'
  | 'harness'
  | 'trash'
  | 'contacts'
  | 'vault'
  | 'settings';
export type TrashItemType = 'doc' | 'drive' | 'message' | 'contact' | 'sheet' | 'board' | 'photo';
export type WorkspaceMode = 'self' | 'work';
export type IdentityTier = 'local' | 'platform' | 'custom';
export type DnsRecordStatus = 'verified' | 'missing' | 'mismatch' | 'timeout' | 'unchecked';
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
  lastDeltaSeq?: number;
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
  /** Seconds after tab moves to background before auto-locking (0 = disabled). */
  lockOnHiddenSeconds?: number;
  /** Currently selected vault profile ID when multiple identities exist. */
  activeVaultId?: string;
  /** Isolated workspace mode under the active identity ('self' or 'work'). */
  activeMode?: WorkspaceMode;
  /** Custom display labels for Self and Work modes. */
  modeLabels?: {
    self?: string;
    work?: string;
  };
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
  readReceiptsEnabled?: boolean;
  ollamaUrl?: string;
  ollamaModel?: string;
  /** IDs of enabled plugins (built-in optional plugins like Afno Harness start off by default). */
  enabledPlugins?: string[];
  /** Validated declarative JSON manifests registered by the user (zero arbitrary code execution). */
  customPluginManifests?: PluginManifest[];
  /** Custom user-defined Mail labels for filtering and organization. */
  mailLabels?: string[];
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
  vaultId?: string;
}

export type VaultProfileType = 'personal' | 'work' | 'custom';

export interface VaultRecord {
  id: string; // 'primary' for migrated legacy vault, or unique 'vault-<id>'
  label?: string; // e.g. 'Personal', 'Work', 'Studio'
  profileType?: VaultProfileType;
  lastUsedAt?: number;
  handle: string; // e.g. alex@afno.me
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
  /** Role separation: business/shop owners remain 'user', never platform_admin. */
  role?: 'user' | 'platform_admin';
  /** Optional primary readable brand handle linked alongside short VIP handles. */
  primaryBrandHandle?: string;
  /** Namespace tier: offline local.afno.me, claimed afno.me, or verified custom domain. */
  identityTier?: IdentityTier;
  /** Timestamp when handle claim was verified by the server registry. */
  claimedAt?: number;
  /** Opt-in flag controlling whether exact-match /v1/handles/resolve returns public JWKs. */
  discoverable?: boolean;
  createdAt: number;
}

export interface PendingKeyChange {
  newSigningPublicJwk: JsonWebKey;
  newExchangePublicJwk?: JsonWebKey;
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
  verified: boolean;
  trustLevel?: ContactTrustLevel;
  notes?: string;
  tags?: string[];
  pinned?: boolean;
  previousFingerprints?: string[];
  pendingKeyChange?: PendingKeyChange;
  lastSeenAt?: number;
  addedAt: number;
  vaultId?: string;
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
  kind?: 'drive' | 'doc';
  docId?: string;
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
  expiresInSeconds?: number;
  expiresAt?: number;
  /** Honest transport labeling: true client-side E2EE vs Zero-Access sealed SMTP. */
  protocol?: 'nostr' | 'smtp';
  /** Anti-spam triage bucket for Inbox filtering. */
  inboxBucket?: 'primary' | 'requests' | 'junk';
  /** Auto-extracted +tag label (e.g. 'bills' from nkp+bills@afno.me). */
  autoTag?: string;
  /** User-assigned custom Mail labels. */
  labels?: string[];
  vaultId?: string;
}

export interface SeenNonceRecord {
  nonce: string;
  seenAt: number;
}

export type ShareRole = 'view' | 'comment' | 'edit';

export interface DocCollaborator {
  handle: string;
  fingerprint: string;
  role: 'owner' | 'editor' | 'commenter' | 'viewer';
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

export interface DocLockMeta {
  saltB64: string;
  ivB64: string;
  iterations: number;
  verifierHash: string;
  ciphertextB64: string;
  lockedAt: number;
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
  lockMeta?: DocLockMeta;
  vaultId?: string;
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
  fileKeyB64?: string;
  storageBackend?: StorageBackend;
  chunkCount?: number;
  createdAt: number;
  updatedAt: number;
  sharedWith?: string[];
  pinned?: boolean;
  vaultId?: string;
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
  app: 'nWokspace' | 'Afno';
  version: 2 | 3 | 4;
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
    docUpdates?: number;
    blobs?: number;
    blobBytes?: number;
    sheets?: number;
    boards?: number;
    comments?: number;
    shareLinks?: number;
    photos?: number;
    albums?: number;
  };
}

export interface VaultPublicCard {
  app: 'nWokspace-card';
  version: 2;
  handle: string;
  keySuite: KeySuite;
  signingPublicJwk: JsonWebKey;
  exchangePublicJwk: JsonWebKey;
  fingerprint: string;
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
  vaultId?: string;
}

export interface LinkedFolderRecord {
  id: string;
  label: string;
  /** Structured-cloned FileSystemDirectoryHandle (supported in Chromium browsers). */
  handle: FileSystemDirectoryHandle;
  createdAt: number;
  lastAccessedAt: number;
  permissionHint?: PermissionState;
  vaultId?: string;
}

export interface ClipboardEntryRecord {
  id: string;
  text: string;
  source: 'manual' | 'clipboard' | 'gps' | 'capture';
  pinned: boolean;
  createdAt: number;
  vaultId?: string;
}

export type CaptureTab = 'camera' | 'voice' | 'location' | 'utilities';

export type AliasKind = 'disposable' | 'short_vip' | 'linked';

export interface IdentityAliasRecord {
  id: string;
  aliasHandle: string;
  canonicalAlias: string;
  domain: string;
  kind: AliasKind;
  label: string;
  active: boolean;
  blockedCount: number;
  createdAt: number;
  vaultId?: string;
}

export interface CustomDomainRecord {
  id: string;
  domain: string;
  verified: boolean;
  verifyToken: string;
  primaryHandle: string;
  dnsConfirmed: {
    txt: boolean;
    cname: boolean;
    mx: boolean;
    wellKnown?: boolean;
  };
  verifyStatus?: {
    txt: DnsRecordStatus;
    cname: DnsRecordStatus;
    mx: DnsRecordStatus;
    wellKnown?: DnsRecordStatus;
  };
  serverVerifiedAt?: number;
  lastVerifyMessage?: string;
  createdAt: number;
  vaultId?: string;
}

export type CalendarRecurrence = 'none' | 'daily' | 'weekly' | 'monthly' | 'yearly';

export interface CalendarEventRecord {
  id: string;
  title: string;
  date: string; // YYYY-MM-DD
  startTime: string; // HH:mm
  endTime?: string; // HH:mm
  allDay?: boolean;
  location?: string;
  notes?: string;
  reminderMinutes?: number;
  recurrence?: CalendarRecurrence;
  recurrenceUntil?: string; // YYYY-MM-DD
  createdAt: number;
  updatedAt: number;
  vaultId?: string;
}

export interface PluginCommandSpec {
  id: string;
  label: string;
  shortcut?: string[];
}

export interface PluginWidgetSlotSpec {
  title: string;
  htmlContent: string;
  heightPx?: number;
}

export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  author: string;
  description: string;
  kind: 'module' | 'extension' | 'blueprint';
  moduleId?: WorkspaceModule;
  capabilities: string[];
  commands: PluginCommandSpec[];
  widgetSlot?: PluginWidgetSlotSpec;
  builtIn: boolean;
}

export type HarnessTier = 1 | 2 | 3;

export interface HarnessRunRecord {
  id: string;
  skill: string;
  tier: HarnessTier;
  status: 'completed' | 'denied' | 'failed' | 'offline';
  summary: string;
  details?: string;
  createdAt: number;
  vaultId?: string;
}

export interface SheetRecord {
  id: string;
  title: string;
  roomId: string;
  rowCount: number;
  colCount: number;
  cells: Record<string, string>;
  colWidths?: Record<number, number>;
  pinned?: boolean;
  createdAt: number;
  updatedAt: number;
  vaultId?: string;
}

export type BoardCardPriority = 'low' | 'medium' | 'high';

export interface BoardColumnRecord {
  id: string;
  title: string;
  order: number;
}

export interface BoardCardRecord {
  id: string;
  columnId: string;
  title: string;
  description?: string;
  priority: BoardCardPriority;
  dueDate?: string;
  linkedDocId?: string;
  assigneeHandle?: string;
  order: number;
  createdAt: number;
  updatedAt: number;
}

export interface BoardRecord {
  id: string;
  title: string;
  columns: BoardColumnRecord[];
  cards: BoardCardRecord[];
  pinned?: boolean;
  createdAt: number;
  updatedAt: number;
  vaultId?: string;
}

export interface DocCommentRecord {
  id: string;
  resourceKind: 'doc' | 'sheet';
  resourceId: string;
  authorHandle: string;
  authorFingerprint: string;
  body: string;
  anchorLabel?: string;
  resolved: boolean;
  createdAt: number;
  vaultId?: string;
}

export interface ShareCapabilityRecord {
  id: string;
  resourceKind: 'doc' | 'drive' | 'sheet';
  resourceId: string;
  resourceTitle: string;
  role: ShareRole;
  url: string;
  revoked: boolean;
  expiresAt?: number;
  createdAt: number;
  vaultId?: string;
}

export interface ActivityAuditRecord {
  id: string;
  actorHandle: string;
  action: string;
  targetKind: string;
  targetTitle: string;
  detail?: string;
  timestamp: number;
  vaultId?: string;
}

export interface PhotoMetaRecord {
  /** Matches the underlying DriveNode.id — zero blob duplication. */
  driveNodeId: string;
  name: string;
  mimeType: string;
  mediaKind: 'image' | 'video';
  size: number;
  dateTaken: number;
  width?: number;
  height?: number;
  cameraMake?: string;
  cameraModel?: string;
  gpsLat?: number;
  gpsLon?: number;
  favorite: boolean;
  hidden?: boolean;
  albumIds: string[];
  captureSource: 'drive' | 'capture' | 'upload';
  exifStripped?: boolean;
  thumbIvB64?: string;
  thumbKeyB64?: string;
  thumbBackend?: StorageBackend;
  thumbReady: boolean;
  updatedAt: number;
  vaultId?: string;
}

export interface PhotoAlbumRecord {
  id: string;
  title: string;
  description?: string;
  coverNodeId?: string;
  kind: 'manual' | 'shared';
  shareUrl?: string;
  expiresAt?: number;
  createdAt: number;
  updatedAt: number;
  vaultId?: string;
}

export type VaultItemKind = 'login' | 'card' | 'identity' | 'secure_note' | 'totp';

export interface VaultItemRecord {
  id: string;
  kind: VaultItemKind;
  title: string;
  /** Non-secret hint for fast search & card display (e.g., email username or masked last 4). */
  subtitle?: string;
  /** Origins/URLs matched for autofill (normalized hostnames). */
  origins?: string[];
  /** Indicates whether a TOTP 2FA secret is stored inside the encrypted payload. */
  hasTotp?: boolean;
  favorite?: boolean;
  /** Client-side AES-256-GCM encrypted JSON payload (passwords, PAN, CVV, TOTP secret, notes, custom fields). */
  encryptedPayloadB64: string;
  ivB64: string;
  lastUsedAt?: number;
  passwordChangedAt?: number;
  createdAt: number;
  updatedAt: number;
  vaultId?: string;
}

export type WalletPassCategory =
  | 'payment_card'
  | 'boarding_pass'
  | 'event_ticket'
  | 'loyalty'
  | 'transit'
  | 'membership'
  | 'payment_link';

export type WalletBarcodeFormat = 'none' | 'qr' | 'code128' | 'pdf417' | 'aztec';

export type WalletCardTheme =
  | 'obsidian'
  | 'indigo'
  | 'emerald'
  | 'slate'
  | 'copper'
  | 'cobalt';

export interface WalletPassRecord {
  id: string;
  category: WalletPassCategory;
  issuer: string;
  title: string;
  holderName?: string;
  visualTheme: WalletCardTheme;
  /** Last 4 digits only — full PAN/CVV stay strictly encrypted inside Vault items. */
  maskedLast4?: string;
  expiryLabel?: string;
  /** Optional link to VaultItemRecord (kind: 'card') for gated reveal. */
  linkedVaultCardId?: string;
  barcodeFormat: WalletBarcodeFormat;
  barcodeValue?: string;
  /** Structured pass fields (gate, seat, member tier, payment URI, balance label, etc.). */
  metadata: Record<string, string>;
  expiresAt?: number;
  pinned?: boolean;
  createdAt: number;
  updatedAt: number;
  vaultId?: string;
}

export interface WalletReceiptRecord {
  id: string;
  merchant: string;
  amount: number;
  currency: string;
  date: string; // YYYY-MM-DD
  category: string;
  notes?: string;
  linkedPassId?: string;
  linkedDriveNodeId?: string;
  recurringCycle: 'none' | 'monthly' | 'yearly';
  nextDueDate?: string; // YYYY-MM-DD
  createdAt: number;
  updatedAt: number;
  vaultId?: string;
}

export type McpToolRisk = 'read' | 'write' | 'destructive';
export type McpToolPolicy = 'deny' | 'ask' | 'allow_read';

export interface McpToolSchema {
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  riskLevel: McpToolRisk;
  /** Optional SHA-256 hex digest of normalized tool definition (rug-pull drift detection). */
  schemaSha256?: string;
  /** True when a previously pinned tool schema changed during re-sync. */
  schemaChanged?: boolean;
}

export interface McpServerRecord {
  id: string;
  name: string;
  endpointUrl: string;
  transport: 'http' | 'sse';
  allowLocalhost: boolean;
  /** Optional Bearer token encrypted client-side with session DEK (base64). */
  encryptedAuthTokenB64?: string;
  authTokenIvB64?: string;
  enabled: boolean;
  discoveredTools: McpToolSchema[];
  toolPolicies: Record<string, McpToolPolicy>;
  lastSyncedAt?: number;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
  vaultId?: string;
}

export interface ToastMessage {
  id: string;
  message: string;
  tone?: 'neutral' | 'ok' | 'warn' | 'err';
  actionLabel?: string;
  onAction?: () => void;
}
