import React, { useCallback, useEffect, useState } from 'react';
import QRCode from 'qrcode';
import {
  Check,
  Copy,
  Download,
  FileJson,
  Fingerprint,
  KeyRound,
  Lock,
  Plus,
  Printer,
  QrCode,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { BrandMark, KeySuiteMark, StatusMark } from '../../components/ui/marks';
import {
  Button,
  EmptyState,
  FieldLabel,
  IconButton,
  Input,
  MetaLine,
  ModalFrame,
  SectionCard,
  SegmentedControl,
  SettingRow,
} from '../../components/ui/primitives';
import {
  fetchEncryptedBackup,
  uploadEncryptedBackup,
} from '../../core/byoServer';
import { copySensitiveText } from '../../core/clipboard';
import {
  OWASP_PBKDF2_ITERATIONS,
  b64ToBytes,
  buildDeviceLinkPayload,
  bytesToB64,
  checkWebAuthnPRFSupport,
  createVaultPublicCard,
  createWrappedSessionDek,
  decryptSnapshot,
  derivePinVerifier,
  encryptSnapshot,
  generateDeviceSubkey,
  randomB64,
  registerWebAuthnPRF,
  safeEqual,
  sha256Hex,
  unwrapDriveFileKey,
  verifyVaultPublicCard,
  wrapDriveFileKey,
} from '../../core/crypto';
import { deleteEncryptedBlob, readEncryptedBlob, writeEncryptedBlob } from '../../core/opfsStorage';
import {
  db,
  formatBytes,
  formatRelativeTime,
  getStorageStatus,
  requestPersistentStorage,
} from '../../core/db';
import { safeDbQuery, useMountedRef } from '../../core/safeAsync';
import { downloadTextFile } from '../../core/selfHost';
import { getSessionDek, hasSessionDek, setSessionDek, zeroizeBytes } from '../../core/sessionDek';
import {
  deriveKeyBytesWithFallback,
  hashPinArgon2idOffThread,
  verifyPinArgon2idOffThread,
} from '../../core/workerClient';
import type {
  ContactRecord,
  DeviceSubkey,
  DocRecord,
  DocUpdateRecord,
  DriveNode,
  EncryptedBackupSnapshot,
  HarnessPrefs,
  InboxMessage,
  KdfAlgorithm,
  VaultPublicCard,
  VaultRecord,
  TrashRecord,
} from '../../core/types';

interface SnapshotDriveBlob {
  nodeId: string;
  ciphertextB64: string;
  ciphertextSha256: string;
}

interface SnapshotDocUpdate {
  docId: string;
  createdAt: number;
  updateB64: string;
}

interface SnapshotDriveFileKey {
  nodeId: string;
  rawFileKeyB64: string;
}

interface FullBackupPayload {
  handle: string;
  username: string;
  domain: string;
  contacts: ContactRecord[];
  messages: InboxMessage[];
  docs: DocRecord[];
  driveNodes: DriveNode[];
  devices: DeviceSubkey[];
  trash: TrashRecord[];
  driveBlobs: SnapshotDriveBlob[];
  driveFileKeys: SnapshotDriveFileKey[];
  docUpdates: SnapshotDocUpdate[];
  manifest: {
    contentVersion: 1;
    createdAt: number;
    driveBlobCount: number;
    driveFileKeyCount: number;
    docUpdateCount: number;
    missingDriveBlobNodeIds: string[];
    missingDriveKeyNodeIds: string[];
    includesTrash: true;
    linkedFolderHandlesIncluded: false;
    identityKeysIncluded: false;
    complete: boolean;
  };
}

function getDriveFilesFromTrash(trash: TrashRecord[]): DriveNode[] {
  const files: DriveNode[] = [];
  for (const record of trash) {
    if (record.itemType !== 'drive') continue;
    try {
      const payload: unknown = JSON.parse(record.payloadJson);
      const nodes = Array.isArray(payload) ? payload : [payload];
      for (const candidate of nodes) {
        if (
          candidate &&
          typeof candidate === 'object' &&
          (candidate as DriveNode).type === 'file' &&
          typeof (candidate as DriveNode).id === 'string'
        ) {
          files.push(candidate as DriveNode);
        }
      }
    } catch {
      // Preserve the trash record and mark any unavailable blob through the backup manifest.
    }
  }
  return files;
}

async function collectFullBackupPayload(vault: VaultRecord | null): Promise<FullBackupPayload> {
  const [contacts, messages, docs, driveNodes, devices, trash, docUpdateRows] = await Promise.all([
    db.contacts.toArray(),
    db.messages.toArray(),
    db.docs.toArray(),
    db.driveNodes.toArray(),
    db.devices.toArray(),
    db.trash.toArray(),
    db.docUpdates.toArray(),
  ]);
  const fileNodes = new Map<string, DriveNode>();
  for (const node of [...driveNodes, ...getDriveFilesFromTrash(trash)]) {
    if (node.type === 'file') fileNodes.set(node.id, node);
  }

  const driveBlobs: SnapshotDriveBlob[] = [];
  const missingDriveBlobNodeIds: string[] = [];
  const driveFileKeys: SnapshotDriveFileKey[] = [];
  const missingDriveKeyNodeIds: string[] = [];
  const dek = getSessionDek();
  for (const node of fileNodes.values()) {
    const ciphertext = await readEncryptedBlob(node.id, node.storageBackend);
    if (!ciphertext) {
      missingDriveBlobNodeIds.push(node.id);
    } else {
      driveBlobs.push({
        nodeId: node.id,
        ciphertextB64: bytesToB64(ciphertext),
        ciphertextSha256: await sha256Hex(ciphertext),
      });
    }

    try {
      const rawFileKeyB64 = node.fileKeyB64 ??
        (dek && node.wrappedFileKeyB64 && node.wrappedFileKeyIvB64 && node.fileKeyWrapVersion === 1
          ? await unwrapDriveFileKey(node.wrappedFileKeyB64, node.wrappedFileKeyIvB64, node.id, dek)
          : undefined);
      if (rawFileKeyB64) driveFileKeys.push({ nodeId: node.id, rawFileKeyB64 });
      else missingDriveKeyNodeIds.push(node.id);
    } catch {
      missingDriveKeyNodeIds.push(node.id);
    }
  }

  const docUpdates: SnapshotDocUpdate[] = docUpdateRows.map((row) => ({
    docId: row.docId,
    createdAt: row.createdAt,
    updateB64: bytesToB64(row.update),
  }));
  const createdAt = Date.now();
  return {
    handle: vault?.handle ?? 'local',
    username: vault?.username ?? 'local',
    domain: vault?.domain ?? 'nwokspace.local',
    contacts,
    messages,
    docs,
    driveNodes,
    devices,
    trash,
    driveBlobs,
    driveFileKeys,
    docUpdates,
    manifest: {
      contentVersion: 1,
      createdAt,
      driveBlobCount: driveBlobs.length,
      driveFileKeyCount: driveFileKeys.length,
      docUpdateCount: docUpdates.length,
      missingDriveBlobNodeIds,
      missingDriveKeyNodeIds,
      includesTrash: true,
      linkedFolderHandlesIncluded: false,
      identityKeysIncluded: false,
      complete: missingDriveBlobNodeIds.length === 0 && missingDriveKeyNodeIds.length === 0,
    },
  };
}

async function rebindDriveNode(
  node: DriveNode,
  rawFileKeyByNodeId: Map<string, string>,
  dek: CryptoKey | null,
  backendByNodeId: Map<string, DriveNode['storageBackend']>
): Promise<DriveNode> {
  const backend = backendByNodeId.get(node.id);
  const rawFileKeyB64 = rawFileKeyByNodeId.get(node.id) ?? node.fileKeyB64;
  if (!rawFileKeyB64) return backend ? { ...node, storageBackend: backend } : node;
  const {
    fileKeyB64: _legacyFileKey,
    wrappedFileKeyB64: _oldWrappedKey,
    wrappedFileKeyIvB64: _oldWrappedIv,
    fileKeyWrapVersion: _oldWrapVersion,
    ...baseNode
  } = node;
  const withBackend = backend ? { ...baseNode, storageBackend: backend } : baseNode;
  if (node.type !== 'file') return withBackend;
  if (!dek) throw new Error('Unlock the destination vault before restoring Drive file keys.');
  return { ...withBackend, ...(await wrapDriveFileKey(rawFileKeyB64, node.id, dek)) };
}

async function rewriteTrashDriveNodes(
  trash: TrashRecord[],
  rawFileKeyByNodeId: Map<string, string>,
  dek: CryptoKey | null,
  backendByNodeId: Map<string, DriveNode['storageBackend']>
): Promise<TrashRecord[]> {
  return Promise.all(trash.map(async (record) => {
    if (record.itemType !== 'drive') return record;
    let payload: unknown;
    try {
      payload = JSON.parse(record.payloadJson);
    } catch {
      return record;
    }
    const rewriteNode = async (candidate: unknown) => {
      if (!candidate || typeof candidate !== 'object') return candidate;
      return rebindDriveNode(candidate as DriveNode, rawFileKeyByNodeId, dek, backendByNodeId);
    };
    const rewritten = Array.isArray(payload)
      ? await Promise.all(payload.map(rewriteNode))
      : await rewriteNode(payload);
    return { ...record, payloadJson: JSON.stringify(rewritten) };
  }));
}

async function restoreFullBackupPayload(payload: Partial<FullBackupPayload>): Promise<{
  complete: boolean;
  contacts: number;
  messages: number;
  docs: number;
  driveNodes: number;
  driveBlobs: number;
  driveFileKeys: number;
  docUpdates: number;
  trash: number;
}> {
  const contacts = Array.isArray(payload.contacts) ? payload.contacts : [];
  const restoredContacts = await Promise.all(contacts.map(async (contact) => {
    if (!contact.keyBindingSignatureB64) {
      return {
        ...contact,
        verified: false,
        trustLevel: contact.pendingKeyChange ? 'changed' as const : 'unverified' as const,
      };
    }
    const validBinding = await verifyVaultPublicCard({
      app: 'nWokspace-card',
      version: 3,
      handle: contact.handle,
      keySuite: contact.keySuite,
      signingPublicJwk: contact.signingPublicJwk,
      exchangePublicJwk: contact.exchangePublicJwk,
      fingerprint: contact.fingerprint,
      keyBindingSignatureB64: contact.keyBindingSignatureB64,
      createdAt: contact.addedAt,
    });
    return validBinding
      ? contact
      : {
          ...contact,
          verified: false,
          trustLevel: contact.pendingKeyChange ? 'changed' as const : 'unverified' as const,
        };
  }));
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  const docs = Array.isArray(payload.docs) ? payload.docs : [];
  const driveNodes = Array.isArray(payload.driveNodes) ? payload.driveNodes : [];
  const devices = Array.isArray(payload.devices) ? payload.devices : [];
  const trash = Array.isArray(payload.trash) ? payload.trash : [];
  const blobRows = Array.isArray(payload.driveBlobs) ? payload.driveBlobs : [];
  const fileKeyRows = Array.isArray(payload.driveFileKeys) ? payload.driveFileKeys : [];
  const updateRows = Array.isArray(payload.docUpdates) ? payload.docUpdates : [];
  const knownFileNodeIds = new Set(
    [...driveNodes, ...getDriveFilesFromTrash(trash)]
      .filter((node) => node.type === 'file')
      .map((node) => node.id)
  );
  const rawFileKeyByNodeId = new Map<string, string>();
  for (const row of fileKeyRows) {
    if (!row || typeof row.nodeId !== 'string' || typeof row.rawFileKeyB64 !== 'string') {
      throw new Error('Backup contains invalid Drive key metadata.');
    }
    if (!knownFileNodeIds.has(row.nodeId)) throw new Error('Backup contains a key for an unknown Drive file.');
    if (rawFileKeyByNodeId.has(row.nodeId)) throw new Error('Backup contains duplicate Drive file keys.');
    rawFileKeyByNodeId.set(row.nodeId, row.rawFileKeyB64);
  }
  for (const node of driveNodes) {
    if (node.type === 'file' && node.fileKeyB64 && !rawFileKeyByNodeId.has(node.id)) {
      rawFileKeyByNodeId.set(node.id, node.fileKeyB64);
    }
  }
  const dek = getSessionDek();
  const hasAnyFileKey = rawFileKeyByNodeId.size > 0;
  if (hasAnyFileKey && !dek) {
    throw new Error('Unlock a vault before restoring protected Drive file keys.');
  }
  const backendByNodeId = new Map<string, DriveNode['storageBackend']>();
  const previousBlobs = new Map<string, ArrayBuffer | null>();
  const writtenBlobIds: string[] = [];

  try {
    for (const row of blobRows) {
      if (
        !row ||
        typeof row.nodeId !== 'string' ||
        typeof row.ciphertextB64 !== 'string' ||
        typeof row.ciphertextSha256 !== 'string'
      ) {
        throw new Error('Backup contains invalid Drive blob metadata.');
      }
      if (!knownFileNodeIds.has(row.nodeId)) throw new Error('Backup contains a blob for an unknown Drive file.');
      if (writtenBlobIds.includes(row.nodeId)) throw new Error('Backup contains duplicate Drive blobs.');
      const currentNode = await db.driveNodes.get(row.nodeId);
      previousBlobs.set(
        row.nodeId,
        await readEncryptedBlob(row.nodeId, currentNode?.storageBackend)
      );
      const ciphertext = b64ToBytes(row.ciphertextB64);
      if ((await sha256Hex(ciphertext)) !== row.ciphertextSha256) {
        throw new Error(`Drive ciphertext integrity check failed for ${row.nodeId}.`);
      }
      const backend = await writeEncryptedBlob(row.nodeId, ciphertext.buffer);
      backendByNodeId.set(row.nodeId, backend);
      writtenBlobIds.push(row.nodeId);
    }

    const restoredNodes = await Promise.all(
      driveNodes.map((node) => rebindDriveNode(node, rawFileKeyByNodeId, dek, backendByNodeId))
    );
    const restoredTrash = await rewriteTrashDriveNodes(
      trash,
      rawFileKeyByNodeId,
      dek,
      backendByNodeId
    );

    await db.transaction(
      'rw',
      [db.contacts, db.messages, db.docs, db.driveNodes, db.devices, db.trash, db.docUpdates],
      async () => {
        if (restoredContacts.length) await db.contacts.bulkPut(restoredContacts);
        if (messages.length) await db.messages.bulkPut(messages);
        if (docs.length) await db.docs.bulkPut(docs);
        if (restoredNodes.length) await db.driveNodes.bulkPut(restoredNodes);
        if (devices.length) await db.devices.bulkPut(devices);
        if (restoredTrash.length) await db.trash.bulkPut(restoredTrash);

        const existingUpdates = await db.docUpdates.toArray();
        const updateKey = (docId: string, bytes: Uint8Array) => `${docId}:${bytesToB64(bytes)}`;
        const knownUpdates = new Set(
          existingUpdates.map((row) => updateKey(row.docId, row.update))
        );
        const missingUpdates: Omit<DocUpdateRecord, 'id'>[] = [];
        for (const row of updateRows) {
          if (!row || typeof row.docId !== 'string' || typeof row.updateB64 !== 'string') {
            throw new Error('Backup contains invalid document update metadata.');
          }
          const update = b64ToBytes(row.updateB64);
          const key = updateKey(row.docId, update);
          if (knownUpdates.has(key)) continue;
          knownUpdates.add(key);
          missingUpdates.push({ docId: row.docId, createdAt: row.createdAt, update });
        }
        if (missingUpdates.length) await db.docUpdates.bulkAdd(missingUpdates);
      }
    );

    const missingBlobIds = Array.isArray(payload.manifest?.missingDriveBlobNodeIds)
      ? payload.manifest.missingDriveBlobNodeIds
      : [];
    const missingKeyIds = Array.isArray(payload.manifest?.missingDriveKeyNodeIds)
      ? payload.manifest.missingDriveKeyNodeIds
      : [];
    return {
      complete:
        Boolean(payload.manifest?.complete) &&
        missingBlobIds.length === 0 &&
        missingKeyIds.length === 0,
      contacts: contacts.length,
      messages: messages.length,
      docs: docs.length,
      driveNodes: driveNodes.length,
      driveBlobs: blobRows.length,
      driveFileKeys: rawFileKeyByNodeId.size,
      docUpdates: updateRows.length,
      trash: trash.length,
    };
  } catch (err) {
    for (const nodeId of writtenBlobIds.reverse()) {
      try {
        const previous = previousBlobs.get(nodeId);
        const backend = backendByNodeId.get(nodeId);
        if (previous) await writeEncryptedBlob(nodeId, previous);
        else await deleteEncryptedBlob(nodeId, backend);
      } catch {
        // Preserve the original failure; startup health checks can report an orphaned blob.
      }
    }
    throw err;
  }
}

interface VaultModuleProps {
  vault: VaultRecord | null;
  prefs: HarnessPrefs;
  openRestoreSignal?: number;
  onUpdatePrefs: (patch: Partial<HarnessPrefs>) => void;
  onVaultUpdated: (vault: VaultRecord) => void;
  onLockVault: () => void;
  onStartClaimVault: () => void;
  onBreadcrumbChange: (label: string) => void;
  onNotify: (msg: string, tone?: 'neutral' | 'ok' | 'warn' | 'err') => void;
}

export const VaultModule: React.FC<VaultModuleProps> = ({
  vault,
  prefs,
  openRestoreSignal,
  onUpdatePrefs,
  onVaultUpdated,
  onLockVault,
  onStartClaimVault,
  onBreadcrumbChange,
  onNotify,
}) => {
  const [devices, setDevices] = useState<DeviceSubkey[]>([]);
  const [qrDataUrl, setQrDataUrl] = useState<string>('');
  const [qrLabel, setQrLabel] = useState('Secondary Phone');
  const [qrPayloadText, setQrPayloadText] = useState('');
  const [copiedCard, setCopiedCard] = useState(false);
  const [backupPassphrase, setBackupPassphrase] = useState('');
  const [exporting, setExporting] = useState(false);
  const [showRestoreModal, setShowRestoreModal] = useState(false);
  const [restoreFile, setRestoreFile] = useState<File | null>(null);
  const [restoreSnapshot, setRestoreSnapshot] = useState<EncryptedBackupSnapshot | null>(null);
  const [restorePassphrase, setRestorePassphrase] = useState('');
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [showPinModal, setShowPinModal] = useState(false);
  const [currentPin, setCurrentPin] = useState('');
  const [newPin, setNewPin] = useState('');
  const [confirmPin, setConfirmPin] = useState('');
  const [pinError, setPinError] = useState('');
  const [changingPin, setChangingPin] = useState(false);
  const [showRecoverySheet, setShowRecoverySheet] = useState(false);
  const [sheetQrUrl, setSheetQrUrl] = useState('');
  const [prfSupported, setPrfSupported] = useState(false);
  const [storage, setStorage] = useState({
    persisted: false,
    usageBytes: 0,
    quotaBytes: 0,
    opfsAvailable: false,
  });

  const mountedRef = useMountedRef();
  const loadVaultMeta = useCallback(async () => {
    const [allDevices, st, prf] = await Promise.all([
      safeDbQuery(() => db.devices.orderBy('createdAt').reverse().toArray(), [], 'vault.devices'),
      getStorageStatus(),
      checkWebAuthnPRFSupport(),
    ]);
    if (!mountedRef.current) return;
    setDevices(allDevices);
    setStorage(st);
    setPrfSupported(prf);
  }, [mountedRef]);

  useEffect(() => {
    onBreadcrumbChange(vault?.handle ?? 'No Vault');
    void loadVaultMeta();
  }, [vault?.handle, onBreadcrumbChange, loadVaultMeta]);

  useEffect(() => {
    if (openRestoreSignal && openRestoreSignal > 0) {
      setRestoreError(null);
      setShowRestoreModal(true);
    }
  }, [openRestoreSignal]);

  const handleCopyCard = async () => {
    if (!vault) return;
    const card = await createVaultPublicCard(vault);
    await copySensitiveText(
      JSON.stringify(card),
      prefs.clipboardClearSeconds ?? 30,
      () => onNotify('Clipboard cleared automatically for security.', 'neutral')
    );
    setCopiedCard(true);
    const secs = prefs.clipboardClearSeconds ?? 30;
    onNotify(
      secs > 0
        ? `Public contact card copied (auto-clears in ${secs}s).`
        : 'Public contact card copied. Share it with peers for encrypted Inbox.',
      'ok'
    );
    window.setTimeout(() => setCopiedCard(false), 2500);
  };

  const handleOpenRecoverySheet = async () => {
    if (!vault) return;
    const card = await createVaultPublicCard(vault);
    try {
      const url = await QRCode.toDataURL(JSON.stringify(card), {
        margin: 1,
        width: 180,
        color: { dark: '#111318', light: '#FFFFFF' },
      });
      setSheetQrUrl(url);
    } catch {
      setSheetQrUrl('');
    }
    setShowRecoverySheet(true);
  };

  const handleChangePin = async () => {
    if (!vault) return;
    setPinError('');
    if (!currentPin) {
      setPinError('Enter your current PIN.');
      return;
    }
    if (newPin.length < 4) {
      setPinError('New PIN must be at least 4 characters.');
      return;
    }
    if (newPin !== confirmPin) {
      setPinError('New PIN and confirmation do not match.');
      return;
    }
    setChangingPin(true);
    try {
      let verified = false;
      if (vault.kdfAlgo === 'argon2id' && vault.argon2Phc) {
        verified = await verifyPinArgon2idOffThread(currentPin, vault.argon2Phc);
      } else if (vault.pinVerifierB64) {
        const modern = await derivePinVerifier(currentPin, vault.pinSaltB64, OWASP_PBKDF2_ITERATIONS);
        if (safeEqual(modern.verifierB64, vault.pinVerifierB64)) {
          verified = true;
        } else {
          const legacy = await derivePinVerifier(currentPin, vault.pinSaltB64, 120_000);
          verified = safeEqual(legacy.verifierB64, vault.pinVerifierB64);
        }
      }
      if (!verified) {
        setPinError('Current PIN is incorrect.');
        return;
      }

      const newPinSalt = randomB64(16);
      const newArgon2Phc = await hashPinArgon2idOffThread(newPin, newPinSalt);
      const nextAlgo: KdfAlgorithm = newArgon2Phc ? 'argon2id' : 'pbkdf2';
      let nextVerifier = '';
      if (!newArgon2Phc) {
        const v = await derivePinVerifier(newPin, newPinSalt, OWASP_PBKDF2_ITERATIONS);
        nextVerifier = v.verifierB64;
      }

      const newDekSalt = randomB64(16);
      const wrapRes = await deriveKeyBytesWithFallback(
        newPin,
        newDekSalt,
        nextAlgo,
        OWASP_PBKDF2_ITERATIONS
      );
      try {
        const { dekKey, wrappedDekB64, wrappedDekIvB64 } = await createWrappedSessionDek(
          wrapRes.keyBytes
        );
        setSessionDek(dekKey, vault.fingerprint);
        const updated: VaultRecord = {
          ...vault,
          pinSaltB64: newPinSalt,
          pinVerifierB64: nextVerifier,
          kdfAlgo: wrapRes.algo,
          argon2Phc: newArgon2Phc ?? undefined,
          wrappedDekB64,
          wrappedDekIvB64,
          wrappedDekSaltB64: newDekSalt,
        };
        await db.vault.put(updated);
        onVaultUpdated(updated);
      } finally {
        zeroizeBytes(new Uint8Array(wrapRes.keyBytes));
      }

      setCurrentPin('');
      setNewPin('');
      setConfirmPin('');
      setShowPinModal(false);
      onNotify('Vault PIN updated and session DEK re-wrapped.', 'ok');
    } catch {
      setPinError('Could not update PIN in this browser context.');
    } finally {
      setChangingPin(false);
    }
  };

  const handleGenerateDeviceQR = async () => {
    if (!vault) return;
    const label = qrLabel.trim() || 'Linked Device';
    const sub = await generateDeviceSubkey(label);
    const payload = buildDeviceLinkPayload({
      handle: vault.handle,
      deviceLabel: label,
      subkeyId: sub.subkeyId,
      publicKeyB64: sub.publicKeyB64,
      fingerprint: sub.fingerprint,
    });
    const encoded = JSON.stringify(payload);
    const url = await QRCode.toDataURL(encoded, {
      margin: 1,
      width: 200,
      color: { dark: '#111318', light: '#FFFFFF' },
    });
    setQrDataUrl(url);
    setQrPayloadText(encoded);

    await db.devices.put({
      id: sub.subkeyId,
      label,
      publicKeyB64: sub.publicKeyB64,
      fingerprint: sub.fingerprint,
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
      isCurrent: false,
    });
    await loadVaultMeta();
    onNotify(`Created revocable device subkey for ${label}.`, 'ok');
  };

  const handleRevokeDevice = async (deviceId: string) => {
    await db.devices.update(deviceId, { revokedAt: Date.now() });
    await loadVaultMeta();
    onNotify('Device subkey revoked.', 'neutral');
  };

  const handleRequestPersist = async () => {
    const res = await requestPersistentStorage();
    setStorage((prev) => ({
      ...prev,
      persisted: res.persisted,
      usageBytes: res.usageBytes,
      quotaBytes: res.quotaBytes,
    }));
    onNotify(
      res.persisted
        ? 'Persistent storage granted — browser eviction guard active.'
        : 'Browser declined persistence (common inside private windows or iframes).',
      res.persisted ? 'ok' : 'warn'
    );
  };

  const handleEnablePasskey = async () => {
    if (!vault) return;
    const res = await registerWebAuthnPRF(vault.handle);
    if (!res) {
      onNotify('Passkey PRF enrollment was cancelled or unsupported here.', 'warn');
      return;
    }
    const updated: VaultRecord = {
      ...vault,
      webauthnCredentialIdB64: res.credentialIdB64,
      webauthnSaltB64: res.saltB64,
      webauthnVerifierB64: res.verifierB64,
    };
    await db.vault.put(updated);
    onVaultUpdated(updated);
    onNotify('WebAuthn PRF passkey linked to your local vault.', 'ok');
  };

  const handleExportSnapshot = async () => {
    if (backupPassphrase.length < 12) {
      onNotify('Use a backup passphrase with at least 12 characters.', 'warn');
      return;
    }
    setExporting(true);
    try {
      const { snapshot, manifest } = await buildCurrentSnapshot();
      downloadTextFile(
        `nwokspace-backup${manifest.complete ? '' : '-incomplete'}-${new Date().toISOString().slice(0, 10)}.json`,
        JSON.stringify(snapshot, null, 2),
        'application/json'
      );
      setBackupPassphrase('');
      onNotify(
        manifest.complete
          ? `Workspace data snapshot exported · ${manifest.driveBlobCount} Drive blobs · ${manifest.driveFileKeyCount} file keys · ${manifest.docUpdateCount} document updates. Account identity keys need separate recovery.`
          : `Partial workspace snapshot exported. ${manifest.missingDriveBlobNodeIds.length} Drive blobs and ${manifest.missingDriveKeyNodeIds.length} file keys were unavailable.`,
        manifest.complete ? 'ok' : 'warn'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to generate encrypted snapshot.', 'err');
    } finally {
      setExporting(false);
    }
  };

  const buildCurrentSnapshot = async (): Promise<{
    snapshot: EncryptedBackupSnapshot;
    manifest: FullBackupPayload['manifest'];
  }> => {
    const payload = await collectFullBackupPayload(vault);
    const saltB64 = randomB64(16);
    const keyRes = await deriveKeyBytesWithFallback(
      backupPassphrase,
      saltB64,
      'argon2id',
      OWASP_PBKDF2_ITERATIONS
    );
    try {
      const snapshot = await encryptSnapshot(
        payload,
        backupPassphrase,
        {
          contacts: payload.contacts.length,
          messages: payload.messages.length,
          docs: payload.docs.length,
          driveNodes: payload.driveNodes.length,
          devices: payload.devices.length,
        },
        { saltB64, keyBytes: keyRes.keyBytes, kdfAlgo: keyRes.algo }
      );
      return { snapshot, manifest: payload.manifest };
    } finally {
      zeroizeBytes(new Uint8Array(keyRes.keyBytes));
    }
  };

  const handleUploadBackupToServer = async () => {
    if (!vault || !prefs.byoServer?.enabled || !prefs.byoServer.baseUrl) return;
    if (backupPassphrase.length < 12) {
      onNotify('Enter a passphrase with at least 12 characters before uploading.', 'warn');
      return;
    }
    setExporting(true);
    try {
      const { snapshot, manifest } = await buildCurrentSnapshot();
      if (!manifest.complete) {
        onNotify(
          `Server backup stopped: ${manifest.missingDriveBlobNodeIds.length} Drive blobs and ${manifest.missingDriveKeyNodeIds.length} file keys are unavailable. Export a partial local snapshot or repair storage first.`,
          'err'
        );
        return;
      }
      await uploadEncryptedBackup(prefs.byoServer, vault.fingerprint, snapshot);
      onUpdatePrefs({
        byoServer: { ...prefs.byoServer, lastBackupSyncAt: Date.now() },
      });
      setBackupPassphrase('');
      onNotify('Encrypted snapshot uploaded to your BYO server.', 'ok');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Server backup upload failed.', 'err');
    } finally {
      setExporting(false);
    }
  };

  const handleFetchBackupFromServer = async () => {
    if (!vault || !prefs.byoServer?.enabled || !prefs.byoServer.baseUrl) return;
    if (!backupPassphrase) {
      onNotify('Enter your backup passphrase to decrypt the remote snapshot.', 'warn');
      return;
    }
    setExporting(true);
    try {
      const snapshot = await fetchEncryptedBackup(prefs.byoServer, vault.fingerprint);
      const keyRes = await deriveKeyBytesWithFallback(
        backupPassphrase,
        snapshot.saltB64,
        snapshot.kdfAlgo ?? 'pbkdf2',
        snapshot.iterations
      );
      let decrypted: Partial<FullBackupPayload>;
      try {
        decrypted = await decryptSnapshot<Partial<FullBackupPayload>>(
          snapshot,
          backupPassphrase,
          keyRes.keyBytes
        );
      } finally {
        zeroizeBytes(new Uint8Array(keyRes.keyBytes));
      }
      const result = await restoreFullBackupPayload(decrypted);
      setBackupPassphrase('');
      await loadVaultMeta();
      onNotify(
        result.complete
          ? `Workspace data restored · ${result.driveBlobs} Drive blobs · ${result.driveFileKeys} file keys · ${result.docUpdates} document updates. Account identity keys were not included.`
          : 'Backup restored with incomplete content or legacy metadata-only records. Review Drive and Docs before deleting the source backup.',
        result.complete ? 'ok' : 'warn'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Could not fetch/decrypt server backup.', 'err');
    } finally {
      setExporting(false);
    }
  };

  const resetRestoreModal = () => {
    setShowRestoreModal(false);
    setRestoreFile(null);
    setRestoreSnapshot(null);
    setRestorePassphrase('');
    setRestoreError(null);
  };

  const handleSelectRestoreFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0] ?? null;
    setRestoreError(null);
    setRestoreFile(file);
    setRestoreSnapshot(null);
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as Partial<EncryptedBackupSnapshot>;
      if (
        parsed.app !== 'nWokspace' ||
        (parsed.version !== 2 && parsed.version !== 3) ||
        !parsed.ciphertextB64 ||
        !parsed.saltB64 ||
        !parsed.ivB64 ||
        !parsed.iterations
      ) {
        setRestoreError('This file is not a valid nWokspace encrypted backup snapshot.');
        return;
      }
      setRestoreSnapshot(parsed as EncryptedBackupSnapshot);
    } catch {
      setRestoreError('Could not read JSON file. Choose an exported nWokspace backup.');
    }
  };

  const handleRestoreLocalBackup = async () => {
    if (!restoreSnapshot) {
      setRestoreError('Choose a valid encrypted backup .json file first.');
      return;
    }
    if (!restorePassphrase) {
      setRestoreError('Enter the passphrase used when creating this snapshot.');
      return;
    }
    setRestoring(true);
    setRestoreError(null);
    try {
      const keyRes = await deriveKeyBytesWithFallback(
        restorePassphrase,
        restoreSnapshot.saltB64,
        restoreSnapshot.kdfAlgo ?? 'pbkdf2',
        restoreSnapshot.iterations
      );
      let decrypted: Partial<FullBackupPayload>;
      try {
        decrypted = await decryptSnapshot<Partial<FullBackupPayload>>(
          restoreSnapshot,
          restorePassphrase,
          keyRes.keyBytes
        );
      } finally {
        zeroizeBytes(new Uint8Array(keyRes.keyBytes));
      }
      const result = await restoreFullBackupPayload(decrypted);

      resetRestoreModal();
      await loadVaultMeta();
      onNotify(
        result.complete
          ? `Workspace data restored · ${result.driveBlobs} Drive blobs · ${result.driveFileKeys} file keys · ${result.docUpdates} document updates. Account identity keys were not included.`
          : 'Backup restored with incomplete content or legacy metadata-only records. Review Drive and Docs before deleting the source backup.',
        result.complete ? 'ok' : 'warn'
      );
    } catch {
      setRestoreError('Decryption failed. Verify your backup passphrase and file integrity.');
    } finally {
      setRestoring(false);
    }
  };

  if (!vault) {
    return (
      <div className="flex h-full w-full items-center justify-center p-8">
        <EmptyState
          icon={<KeySuiteMark size={18} style={{ color: 'var(--text-primary)' }} />}
          title="No Identity Vault yet"
          description="Claim an @username@domain vault to generate non-extractable Ed25519/X25519 keys, sealed-sender messaging, QR device links, and PIN lock protection."
          action={
            <Button variant="accent" size="md" onClick={onStartClaimVault}>
              <KeyRound className="h-3.5 w-3.5" strokeWidth={1.5} />
              Create Identity Vault
            </Button>
          }
        />
      </div>
    );
  }

  return (
    <div className="h-full w-full overflow-y-auto p-6 sm:p-8">
      <div className="mx-auto max-w-3xl space-y-6 nw-animate-in">
        {/* Page Header */}
        <div>
          <h2 className="text-[19px] font-semibold tracking-[-0.024em]" style={{ color: 'var(--text-primary)' }}>
            Identity Vault
          </h2>
          <p className="mt-1 text-xs" style={{ color: 'var(--text-muted)' }}>
            Cryptographic keys, linked devices, encrypted snapshots, and browser eviction protection.
          </p>
        </div>

        {/* Cryptographic Identity Summary */}
        <SectionCard
          title="Cryptographic Identity"
          description="Non-extractable Web Crypto keypairs bound strictly to this device."
          headerRight={
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="secondary" size="sm" onClick={() => void handleOpenRecoverySheet()}>
                <Printer className="h-3.5 w-3.5" strokeWidth={1.5} />
                Recovery Sheet
              </Button>
              <Button variant="secondary" size="sm" onClick={() => void handleCopyCard()}>
                {copiedCard ? (
                  <Check className="h-3.5 w-3.5" strokeWidth={1.5} />
                ) : (
                  <Copy className="h-3.5 w-3.5" strokeWidth={1.5} />
                )}
                {copiedCard ? 'Copied Card' : 'Copy Contact Card'}
              </Button>
              <Button variant="primary" size="sm" onClick={onLockVault}>
                <Lock className="h-3.5 w-3.5" strokeWidth={1.5} />
                Lock Now
              </Button>
            </div>
          }
        >
          <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-4">
            <div className="flex min-w-0 items-center gap-3">
              <div
                className="nw-card-subtle flex h-9 w-9 shrink-0 items-center justify-center"
                style={{ color: 'var(--text-primary)' }}
              >
                <BrandMark size={18} />
              </div>
              <div className="min-w-0">
                <p className="font-mono-tabular truncate text-[14px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                  {vault.handle}
                </p>
                <MetaLine
                  mono
                  className="mt-0.5"
                  items={[vault.fingerprint, vault.keySuite]}
                />
              </div>
            </div>
            <span className="inline-flex items-center gap-1.5 text-xs font-medium" style={{ color: 'var(--semantic-ok)' }}>
              <StatusMark variant="verified" size={13} />
              Unlocked
            </span>
          </div>

          <dl className="grid grid-cols-1 gap-x-6 gap-y-4 px-5 py-4 text-xs sm:grid-cols-3">
            <div>
              <dt className="text-[11px]" style={{ color: 'var(--text-faint)' }}>
                PoW anti-squatting proof
              </dt>
              <dd className="font-mono-tabular mt-1 truncate" style={{ color: 'var(--text-secondary)' }}>
                Nonce #{vault.powNonce} · {vault.powHash.slice(0, 12)}…
              </dd>
            </div>
            <div>
              <dt className="text-[11px]" style={{ color: 'var(--text-faint)' }}>
                Private key isolation
              </dt>
              <dd className="mt-1 inline-flex items-center gap-1.5 font-medium" style={{ color: 'var(--semantic-ok)' }}>
                <StatusMark variant="verified" size={12} />
                <span className="font-mono-tabular">extractable: false</span>
              </dd>
            </div>
            <div>
              <dt className="text-[11px]" style={{ color: 'var(--text-faint)' }}>
                WebAuthn PRF passkey
              </dt>
              <dd className="mt-1">
                {vault.webauthnCredentialIdB64 ? (
                  <span className="inline-flex items-center gap-1.5 font-medium" style={{ color: 'var(--semantic-ok)' }}>
                    <Fingerprint className="h-3.5 w-3.5" strokeWidth={1.5} />
                    Enrolled
                  </span>
                ) : prfSupported ? (
                  <button
                    type="button"
                    onClick={() => void handleEnablePasskey()}
                    className="text-xs font-medium underline underline-offset-2"
                    style={{ color: 'var(--accent)' }}
                  >
                    Enroll hardware passkey
                  </button>
                ) : (
                  <span style={{ color: 'var(--text-muted)' }}>PIN unlock active</span>
                )}
              </dd>
            </div>
            <div>
              <dt className="text-[11px]" style={{ color: 'var(--text-faint)' }}>
                Key derivation (KDF)
              </dt>
              <dd className="font-mono-tabular mt-1" style={{ color: 'var(--text-secondary)' }}>
                {vault.kdfAlgo === 'argon2id'
                  ? 'Argon2id · 19 MiB · t=2'
                  : 'PBKDF2-SHA256 · 600k'}
              </dd>
            </div>
            <div>
              <dt className="text-[11px]" style={{ color: 'var(--text-faint)' }}>
                Session DEK state
              </dt>
              <dd
                className="font-mono-tabular mt-1 font-medium"
                style={{ color: hasSessionDek() ? 'var(--semantic-ok)' : 'var(--text-muted)' }}
              >
                {hasSessionDek() ? 'Unwrapped in RAM' : 'Locked / Cleared'}
              </dd>
            </div>
            <div>
              <dt className="text-[11px]" style={{ color: 'var(--text-faint)' }}>
                Envelope privacy
              </dt>
              <dd className="font-mono-tabular mt-1" style={{ color: 'var(--text-secondary)' }}>
                Sealed-Sender v3 (padded)
              </dd>
            </div>
          </dl>
        </SectionCard>

        {/* Linked Devices & Revocable Subkeys */}
        <SectionCard
          title="Linked Devices & Subkeys"
          description="Pair secondary phones or laptops with revocable subkeys without typing recovery phrases."
        >
          <div className="flex flex-wrap items-center gap-2 px-5 py-4">
            <Input
              value={qrLabel}
              onChange={(e) => setQrLabel(e.target.value)}
              placeholder="Device label (e.g. Work Laptop)"
              className="min-w-[200px] flex-1"
            />
            <Button variant="primary" size="md" onClick={() => void handleGenerateDeviceQR()}>
              <Plus className="h-3.5 w-3.5" strokeWidth={1.5} />
              Generate QR Link
            </Button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-[minmax(0,1fr)_224px]">
            <div className="divide-y md:border-r" style={{ borderColor: 'var(--border-hairline)' }}>
              {devices.length === 0 ? (
                <div className="px-5 py-6 text-xs" style={{ color: 'var(--text-muted)' }}>
                  No linked subkeys recorded yet.
                </div>
              ) : (
                devices.map((dev) => (
                  <div
                    key={dev.id}
                    className="flex items-center justify-between gap-3 px-5 py-3 text-xs"
                    style={{ borderColor: 'var(--border-hairline)' }}
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <StatusMark
                        variant={dev.revokedAt ? 'error' : dev.isCurrent ? 'connected' : 'verified'}
                        size={13}
                      />
                      <div className="min-w-0">
                        <p className="truncate font-medium" style={{ color: 'var(--text-primary)' }}>
                          {dev.label}
                          {dev.isCurrent && (
                            <span className="ml-2 text-[11px] font-normal" style={{ color: 'var(--accent)' }}>
                              this device
                            </span>
                          )}
                          {dev.revokedAt && (
                            <span className="ml-2 text-[11px] font-normal" style={{ color: 'var(--semantic-err)' }}>
                              revoked
                            </span>
                          )}
                        </p>
                        <MetaLine
                          mono
                          className="mt-0.5"
                          items={[dev.fingerprint, formatRelativeTime(dev.createdAt)]}
                        />
                      </div>
                    </div>
                    {!dev.isCurrent && !dev.revokedAt && (
                      <Button
                        variant="danger"
                        size="xs"
                        onClick={() => void handleRevokeDevice(dev.id)}
                      >
                        <Trash2 className="h-3 w-3" strokeWidth={1.5} />
                        Revoke
                      </Button>
                    )}
                  </div>
                ))
              )}
            </div>

            <div className="flex flex-col items-center justify-center p-5 text-center">
              {qrDataUrl ? (
                <>
                  <div className="inline-flex rounded-[6px] border bg-white p-1.5" style={{ borderColor: 'var(--border-hairline)' }}>
                    <img
                      src={qrDataUrl}
                      alt="Encrypted device linking QR code"
                      className="h-36 w-36 rounded-[4px]"
                    />
                  </div>
                  <Button
                    variant="ghost"
                    size="xs"
                    className="mt-2.5"
                    onClick={() => {
                      void copySensitiveText(
                        qrPayloadText,
                        prefs.clipboardClearSeconds ?? 30,
                        () => onNotify('Clipboard cleared automatically for security.', 'neutral')
                      );
                      onNotify('Pairing payload copied.', 'ok');
                    }}
                  >
                    <Copy className="h-3 w-3" strokeWidth={1.5} />
                    Copy pairing JSON
                  </Button>
                </>
              ) : (
                <>
                  <QrCode className="h-8 w-8" strokeWidth={1.5} style={{ color: 'var(--text-faint)' }} />
                  <p className="mt-2.5 text-[11.5px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                    Generate a one-time QR link to authorize a new device subkey.
                  </p>
                </>
              )}
            </div>
          </div>
        </SectionCard>

        {/* Encrypted Snapshot Backup */}
        <SectionCard
          title="Encrypted Workspace Data Snapshot"
          description="Export contacts, messages, Docs metadata and saved CRDT updates, Drive ciphertext and file keys, devices, and Trash. Account identity keys and mounted-folder handles are not included."
        >
          <div className="px-5 py-4">
            <div className="flex flex-wrap items-center gap-2">
              <Input
                type="password"
                value={backupPassphrase}
                onChange={(e) => setBackupPassphrase(e.target.value)}
                placeholder="Backup passphrase (12+ chars)"
                className="min-w-[200px] flex-1"
              />
              <Button
                variant="accent"
                size="md"
                disabled={exporting}
                onClick={() => void handleExportSnapshot()}
              >
                <Download className="h-3.5 w-3.5" strokeWidth={1.5} />
                {exporting ? 'Working…' : 'Export Snapshot'}
              </Button>
              <Button
                variant="secondary"
                size="md"
                disabled={exporting}
                onClick={() => {
                  setRestoreError(null);
                  setShowRestoreModal(true);
                }}
              >
                <Upload className="h-3.5 w-3.5" strokeWidth={1.5} />
                Restore .json
              </Button>
            </div>
            {prefs.byoServer?.enabled && prefs.byoServer.baseUrl && (
              <div
                className="mt-3.5 flex flex-wrap gap-2 border-t pt-3.5"
                style={{ borderColor: 'var(--border-hairline)' }}
              >
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={exporting}
                  onClick={() => void handleUploadBackupToServer()}
                >
                  <Upload className="h-3.5 w-3.5" strokeWidth={1.5} />
                  Upload to Server
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={exporting}
                  onClick={() => void handleFetchBackupFromServer()}
                >
                  <Download className="h-3.5 w-3.5" strokeWidth={1.5} />
                  Fetch from Server
                </Button>
              </div>
            )}
          </div>
        </SectionCard>

        {/* Storage Eviction Protection */}
        <SectionCard
          title="Storage Eviction Protection"
          description="Ask the browser to protect IndexedDB and OPFS blobs from automatic cleanup."
        >
          <SettingRow
            label="Persistent storage"
            description={storage.persisted ? 'Eviction guard is active.' : 'Currently best-effort storage.'}
          >
            <span
              className="inline-flex items-center gap-1.5 font-mono-tabular text-xs font-medium"
              style={{ color: storage.persisted ? 'var(--semantic-ok)' : 'var(--semantic-warn)' }}
            >
              <StatusMark variant={storage.persisted ? 'verified' : 'queued'} size={13} />
              {storage.persisted ? 'Protected' : 'Best-effort'}
            </span>
          </SettingRow>
          <SettingRow label="Storage engine">
            <span className="font-mono-tabular text-xs" style={{ color: 'var(--text-secondary)' }}>
              {storage.opfsAvailable ? 'OPFS + IDB' : 'IndexedDB'}
            </span>
          </SettingRow>
          <SettingRow label="Used / Quota">
            <span className="font-mono-tabular text-xs" style={{ color: 'var(--text-secondary)' }}>
              {formatBytes(storage.usageBytes)} / {formatBytes(storage.quotaBytes)}
            </span>
          </SettingRow>
          <div className="flex justify-end px-5 py-3.5">
            <Button variant="secondary" size="sm" onClick={() => void handleRequestPersist()}>
              Request Persistence
            </Button>
          </div>
        </SectionCard>

        {/* Access & Clipboard Hygiene */}
        <SectionCard
          title="Vault Access & Clipboard Hygiene"
          description="Manage your unlock PIN and automatically wipe copied keys or contact cards from the clipboard."
        >
          <SettingRow
            label="Unlock PIN"
            description="Re-wrap the local session DEK with a fresh Argon2id or PBKDF2-600k master key."
          >
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                setPinError('');
                setCurrentPin('');
                setNewPin('');
                setConfirmPin('');
                setShowPinModal(true);
              }}
            >
              <KeyRound className="h-3.5 w-3.5" strokeWidth={1.5} />
              Change PIN
            </Button>
          </SettingRow>
          <SettingRow
            label="Auto-clear clipboard"
            description="Erase copied contact cards and pairing payloads after a short delay."
          >
            <SegmentedControl
              ariaLabel="Clipboard auto-clear timer"
              value={prefs.clipboardClearSeconds ?? 30}
              onChange={(val) => onUpdatePrefs({ clipboardClearSeconds: val })}
              options={[
                { value: 0, label: 'Off' },
                { value: 15, label: '15s' },
                { value: 30, label: '30s' },
                { value: 60, label: '60s' },
              ]}
            />
          </SettingRow>
        </SectionCard>
      </div>

      {/* Restore Local Encrypted Backup Modal */}
      <ModalFrame
        open={showRestoreModal}
        onClose={resetRestoreModal}
        ariaLabel="Restore local encrypted backup"
        maxWidthClass="max-w-md"
      >
        <div className="p-5">
          <div className="flex items-center justify-between gap-3">
            <div>
              <h3 className="text-[14px] font-semibold tracking-[-0.014em]" style={{ color: 'var(--text-primary)' }}>
                Restore Local Encrypted Backup
              </h3>
              <p className="mt-1 text-xs" style={{ color: 'var(--text-muted)' }}>
                Decrypt locally and merge records. Matching IDs are replaced; document updates are merged without duplicates. Mounted folder handles are not portable and must be linked again.
              </p>
            </div>
            <IconButton size="xs" onClick={resetRestoreModal} aria-label="Close restore modal">
              <X className="h-3.5 w-3.5" strokeWidth={1.5} />
            </IconButton>
          </div>

          <div className="mt-4 space-y-4">
            <p
              className="rounded-[6px] border px-3 py-2.5 text-[11px] leading-relaxed"
              style={{
                borderColor: 'var(--border-hairline)',
                backgroundColor: 'var(--bg-rail)',
                color: 'var(--text-muted)',
              }}
            >
              Matching record IDs are replaced; saved document updates merge without duplicates. Account identity keys and mounted folder handles are not in this snapshot. Keep the source backup until you confirm the restored files and documents open.
            </p>
            <FieldLabel label="Backup file (.json)">
              <label
                className="flex cursor-pointer items-center gap-2.5 rounded-[6px] border px-3 py-2.5 text-xs transition-colors hover:border-[var(--border-strong)]"
                style={{
                  borderColor: 'var(--border-hairline)',
                  backgroundColor: 'var(--bg-subtle)',
                  color: restoreFile ? 'var(--text-primary)' : 'var(--text-muted)',
                }}
              >
                <FileJson className="h-4 w-4 shrink-0" strokeWidth={1.5} style={{ color: 'var(--text-faint)' }} />
                <span className="min-w-0 flex-1 truncate font-mono-tabular">
                  {restoreFile ? restoreFile.name : 'Choose nwokspace-backup-*.json…'}
                </span>
                <input
                  type="file"
                  accept="application/json,.json"
                  className="hidden"
                  onChange={(e) => void handleSelectRestoreFile(e)}
                />
              </label>
            </FieldLabel>

            {restoreSnapshot && (
              <dl
                className="grid grid-cols-2 gap-x-4 gap-y-2 rounded-[6px] border px-3 py-2.5 text-[11px]"
                style={{
                  borderColor: 'var(--border-hairline)',
                  backgroundColor: 'var(--bg-rail)',
                }}
              >
                <div>
                  <dt style={{ color: 'var(--text-faint)' }}>Format & KDF</dt>
                  <dd className="font-mono-tabular mt-0.5" style={{ color: 'var(--text-secondary)' }}>
                    v{restoreSnapshot.version} · {restoreSnapshot.kdfAlgo === 'argon2id' ? 'Argon2id' : 'PBKDF2'}
                  </dd>
                </div>
                <div>
                  <dt style={{ color: 'var(--text-faint)' }}>Exported</dt>
                  <dd className="font-mono-tabular mt-0.5" style={{ color: 'var(--text-secondary)' }}>
                    {formatRelativeTime(restoreSnapshot.exportedAt)}
                  </dd>
                </div>
                <div className="col-span-2">
                  <dt style={{ color: 'var(--text-faint)' }}>Records in snapshot</dt>
                  <dd className="font-mono-tabular mt-0.5" style={{ color: 'var(--text-primary)' }}>
                    {restoreSnapshot.stats.contacts} contacts · {restoreSnapshot.stats.messages} msgs ·{' '}
                    {restoreSnapshot.stats.docs} docs · {restoreSnapshot.stats.driveNodes} drive
                  </dd>
                </div>
              </dl>
            )}

            <FieldLabel label="Backup passphrase">
              <Input
                type="password"
                value={restorePassphrase}
                onChange={(e) => setRestorePassphrase(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && restoreSnapshot && restorePassphrase && !restoring) {
                    void handleRestoreLocalBackup();
                  }
                }}
                placeholder="Enter passphrase used to encrypt snapshot"
              />
            </FieldLabel>

            {restoreError && (
              <p className="text-xs leading-relaxed" style={{ color: 'var(--semantic-err)' }}>
                {restoreError}
              </p>
            )}

            <div className="flex justify-end gap-2 pt-1">
              <Button variant="ghost" size="sm" onClick={resetRestoreModal}>
                Cancel
              </Button>
              <Button
                variant="accent"
                size="sm"
                disabled={!restoreSnapshot || !restorePassphrase || restoring}
                onClick={() => void handleRestoreLocalBackup()}
              >
                <Upload className="h-3.5 w-3.5" strokeWidth={1.5} />
                {restoring ? 'Decrypting…' : 'Decrypt & Restore'}
              </Button>
            </div>
          </div>
        </div>
      </ModalFrame>

      {/* Change PIN Modal */}
      <ModalFrame
        open={showPinModal}
        onClose={() => setShowPinModal(false)}
        ariaLabel="Change vault PIN"
        maxWidthClass="max-w-sm"
      >
        <div className="p-5">
          <div className="flex items-center justify-between">
            <h3 className="text-[14px] font-semibold tracking-[-0.014em]">Change Vault PIN</h3>
            <IconButton size="xs" onClick={() => setShowPinModal(false)} aria-label="Close">
              <X className="h-3.5 w-3.5" strokeWidth={1.5} />
            </IconButton>
          </div>
          <div className="mt-4 space-y-3">
            <FieldLabel label="Current PIN">
              <Input
                type="password"
                value={currentPin}
                onChange={(e) => setCurrentPin(e.target.value)}
                autoFocus
              />
            </FieldLabel>
            <FieldLabel label="New PIN (4+ chars)">
              <Input
                type="password"
                value={newPin}
                onChange={(e) => setNewPin(e.target.value)}
              />
            </FieldLabel>
            <FieldLabel label="Confirm new PIN">
              <Input
                type="password"
                value={confirmPin}
                onChange={(e) => setConfirmPin(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !changingPin) void handleChangePin();
                }}
              />
            </FieldLabel>
            {pinError && (
              <p className="text-xs" style={{ color: 'var(--semantic-err)' }}>
                {pinError}
              </p>
            )}
            <div className="flex justify-end gap-2 pt-1">
              <Button variant="ghost" size="sm" onClick={() => setShowPinModal(false)}>
                Cancel
              </Button>
              <Button
                variant="accent"
                size="sm"
                disabled={changingPin}
                onClick={() => void handleChangePin()}
              >
                {changingPin ? 'Updating…' : 'Update PIN'}
              </Button>
            </div>
          </div>
        </div>
      </ModalFrame>

      {/* Printable Recovery Sheet Modal */}
      <ModalFrame
        open={showRecoverySheet}
        onClose={() => setShowRecoverySheet(false)}
        ariaLabel="Printable recovery sheet"
        maxWidthClass="max-w-lg"
      >
        <div className="p-6">
          <div className="flex items-center justify-between gap-3">
            <div>
              <h3 className="text-[14px] font-semibold tracking-[-0.014em]">
                Offline Paper Recovery Sheet
              </h3>
              <p className="mt-0.5 text-xs" style={{ color: 'var(--text-muted)' }}>
                Print and fill in your 12-word recovery phrase by hand. Store offline.
              </p>
            </div>
            <IconButton size="xs" onClick={() => setShowRecoverySheet(false)} aria-label="Close">
              <X className="h-3.5 w-3.5" strokeWidth={1.5} />
            </IconButton>
          </div>

          <div
            className="mt-4 rounded-[6px] border bg-white p-5 text-[#111318]"
            style={{ borderColor: 'var(--border-hairline)' }}
          >
            <div className="flex items-start justify-between gap-4 border-b border-[#e5e7eb] pb-4">
              <div className="min-w-0">
                <p className="text-[11px] font-medium uppercase tracking-[0.06em] text-[#6b7280]">
                  nWokspace Identity Record
                </p>
                <p className="font-mono-tabular mt-1 text-[14px] font-semibold break-all">
                  {vault.handle}
                </p>
                <p className="font-mono-tabular mt-1 text-[11px] text-[#4b5563]">
                  Fingerprint: {vault.fingerprint}
                </p>
                <p className="font-mono-tabular mt-0.5 text-[11px] text-[#6b7280]">
                  Suite: {vault.keySuite} · Printed {new Date().toLocaleDateString()}
                </p>
              </div>
              {sheetQrUrl && (
                <img
                  src={sheetQrUrl}
                  alt="Public card QR code"
                  className="h-20 w-20 shrink-0 rounded border border-[#e5e7eb]"
                />
              )}
            </div>

            <p className="mt-4 text-[11px] font-medium text-[#4b5563]">
              Write your 12-word recovery phrase below (never type into untrusted sites):
            </p>
            <div className="mt-2.5 grid grid-cols-3 gap-x-4 gap-y-3 text-[11px]">
              {Array.from({ length: 12 }, (_, idx) => (
                <div key={idx} className="flex items-baseline gap-1.5 border-b border-[#9ca3af] pb-1">
                  <span className="font-mono-tabular text-[#6b7280]">
                    {String(idx + 1).padStart(2, '0')}.
                  </span>
                  <span className="flex-1">&nbsp;</span>
                </div>
              ))}
            </div>

            <p className="mt-5 text-[10px] text-[#6b7280]">
              Non-extractable private keys remain locked inside this device&apos;s browser storage. Pair this sheet with an encrypted .json snapshot backup.
            </p>
          </div>

          <div className="mt-4 flex justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => setShowRecoverySheet(false)}>
              Close
            </Button>
            <Button variant="primary" size="sm" onClick={() => window.print()}>
              <Printer className="h-3.5 w-3.5" strokeWidth={1.5} />
              Print Sheet
            </Button>
          </div>
        </div>
      </ModalFrame>
    </div>
  );
};
