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
  RefreshCw,
  ShieldCheck,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { DevicePairModal } from '../../components/DevicePairModal';
import { HybridIdentityPanel } from './HybridIdentityPanel';
import { VaultAutofillPanel, type AutofillTab } from './VaultAutofillPanel';
import { VaultProfilesPanel } from './VaultProfilesPanel';
import { BrandMark, KeySuiteMark, StatusMark } from '../../components/ui/marks';
import { toSafeErrorMessage } from '../../core/safeError';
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
  buildFullEncryptedBackup,
  decryptBackupArchive,
  restoreFullBackupPayload,
  type BackupProgressInfo,
} from '../../core/backupArchive';
import {
  fetchEncryptedBackup,
  uploadEncryptedBackup,
} from '../../core/byoServer';
import { copySensitiveText } from '../../core/clipboard';
import {
  OWASP_PBKDF2_ITERATIONS,
  buildDeviceLinkPayload,
  checkWebAuthnPRFSupport,
  createWrappedSessionDek,
  derivePinVerifier,
  generateDeviceSubkey,
  randomB64,
  registerWebAuthnPRF,
  safeEqual,
} from '../../core/crypto';
import {
  db,
  formatBytes,
  formatRelativeTime,
  getStorageStatus,
  requestPersistentStorage,
} from '../../core/db';
import { formatCleanHandle } from '../../core/hybridIdentity';
import { safeDbQuery, useMountedRef } from '../../core/safeAsync';
import { downloadTextFile } from '../../core/selfHost';
import { hasSessionDek, setSessionDek, zeroizeBytes } from '../../core/sessionDek';
import { runEncryptedWorkspaceSync } from '../../core/syncEngine';
import { filterByVault, getActiveVaultId } from '../../core/vaultScope';
import {
  deriveKeyBytesWithFallback,
  hashPinArgon2idOffThread,
  verifyPinArgon2idOffThread,
} from '../../core/workerClient';
import type {
  DeviceSubkey,
  EncryptedBackupSnapshot,
  HarnessPrefs,
  KdfAlgorithm,
  VaultPublicCard,
  VaultRecord,
} from '../../core/types';

interface VaultModuleProps {
  vault: VaultRecord | null;
  vaults?: VaultRecord[];
  prefs: HarnessPrefs;
  openRestoreSignal?: number;
  openAuthenticatorSignal?: number;
  onUpdatePrefs: (patch: Partial<HarnessPrefs>) => void;
  onVaultUpdated: (vault: VaultRecord) => void;
  onSwitchVault?: (vaultId: string) => void;
  onVaultDeleted?: (deletedId: string) => Promise<void> | void;
  onLockVault: () => void;
  onStartClaimVault: () => void;
  onBreadcrumbChange: (label: string) => void;
  onNotify: (msg: string, tone?: 'neutral' | 'ok' | 'warn' | 'err') => void;
}

export const VaultModule: React.FC<VaultModuleProps> = ({
  vault,
  vaults = [],
  prefs,
  openRestoreSignal,
  openAuthenticatorSignal,
  onUpdatePrefs,
  onVaultUpdated,
  onSwitchVault,
  onVaultDeleted,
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
  const [backupProgress, setBackupProgress] = useState<BackupProgressInfo | null>(null);
  const [syncingDeltas, setSyncingDeltas] = useState(false);
  const [showRestoreModal, setShowRestoreModal] = useState(false);
  const [showPairSyncModal, setShowPairSyncModal] = useState(false);
  const [restoreFile, setRestoreFile] = useState<File | null>(null);
  const [restoreSnapshot, setRestoreSnapshot] = useState<EncryptedBackupSnapshot | null>(null);
  const [restorePassphrase, setRestorePassphrase] = useState('');
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [verifyReport, setVerifyReport] = useState<{
    ok: boolean;
    summary: string;
  } | null>(null);
  const [showPinModal, setShowPinModal] = useState(false);
  const [currentPin, setCurrentPin] = useState('');
  const [newPin, setNewPin] = useState('');
  const [confirmPin, setConfirmPin] = useState('');
  const [pinError, setPinError] = useState('');
  const [changingPin, setChangingPin] = useState(false);
  const [showRecoverySheet, setShowRecoverySheet] = useState(false);
  const [sheetQrUrl, setSheetQrUrl] = useState('');
  const [vaultTab, setVaultTab] = useState<'security' | 'autofill' | 'identity' | 'profiles'>('security');
  const [autofillInitialTab, setAutofillInitialTab] = useState<AutofillTab>('login');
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
    setDevices(filterByVault(allDevices));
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

  useEffect(() => {
    if (openAuthenticatorSignal && openAuthenticatorSignal > 0) {
      setVaultTab('autofill');
      setAutofillInitialTab('authenticator');
    }
  }, [openAuthenticatorSignal]);

  const handleCopyCard = async () => {
    if (!vault) return;
    const card: VaultPublicCard = {
      app: 'nWokspace-card',
      version: 2,
      handle: vault.handle,
      keySuite: vault.keySuite,
      signingPublicJwk: vault.signingPublicJwk,
      exchangePublicJwk: vault.exchangePublicJwk,
      fingerprint: vault.fingerprint,
      createdAt: vault.createdAt,
    };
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
    const card: VaultPublicCard = {
      app: 'nWokspace-card',
      version: 2,
      handle: vault.handle,
      keySuite: vault.keySuite,
      signingPublicJwk: vault.signingPublicJwk,
      exchangePublicJwk: vault.exchangePublicJwk,
      fingerprint: vault.fingerprint,
      createdAt: vault.createdAt,
    };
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
      vaultId: getActiveVaultId(),
      label,
      publicKeyB64: sub.publicKeyB64,
      fingerprint: sub.fingerprint,
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
      isCurrent: false,
    });
    if (prefs.byoServer?.enabled && vault?.fingerprint) {
      const { registerRemoteDevice } = await import('../../core/byoServer');
      void registerRemoteDevice(prefs.byoServer, vault.fingerprint, {
        deviceId: sub.subkeyId,
        label,
        status: 'pending',
      });
    }
    await loadVaultMeta();
    onNotify(`Created revocable device subkey for ${label}.`, 'ok');
  };

  const handleRevokeDevice = async (deviceId: string) => {
    await db.devices.update(deviceId, { revokedAt: Date.now() });
    if (prefs.byoServer?.enabled && vault?.fingerprint) {
      const { revokeRemoteDevice } = await import('../../core/byoServer');
      const ok = await revokeRemoteDevice(prefs.byoServer, vault.fingerprint, deviceId);
      await loadVaultMeta();
      onNotify(
        ok
          ? 'Device subkey revoked locally and broadcast to sync server.'
          : 'Device subkey revoked locally (sync server unreachable).',
        ok ? 'ok' : 'warn'
      );
      return;
    }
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
    if (backupPassphrase.length < 6) {
      onNotify('Use a backup passphrase with at least 6 characters.', 'warn');
      return;
    }
    setExporting(true);
    setBackupProgress(null);
    try {
      const snapshot = await buildFullEncryptedBackup(vault, backupPassphrase, setBackupProgress);
      downloadTextFile(
        `afno-backup-v4-${new Date().toISOString().slice(0, 10)}.json`,
        JSON.stringify(snapshot, null, 2),
        'application/json'
      );
      setBackupPassphrase('');
      const blobs = snapshot.stats.blobs ?? 0;
      const updates = snapshot.stats.docUpdates ?? 0;
      onNotify(
        `Encrypted v4 snapshot exported (${blobs} Drive blobs, ${updates} CRDT logs, ${snapshot.kdfAlgo === 'argon2id' ? 'Argon2id' : 'PBKDF2 600k'}).`,
        'ok'
      );
    } catch {
      onNotify('Failed to generate full encrypted snapshot.', 'err');
    } finally {
      setExporting(false);
      setBackupProgress(null);
    }
  };

  const handleUploadBackupToServer = async () => {
    if (!vault || !prefs.byoServer?.enabled || !prefs.byoServer.baseUrl) return;
    if (backupPassphrase.length < 6) {
      onNotify('Enter a passphrase (6+ chars) to encrypt before uploading.', 'warn');
      return;
    }
    setExporting(true);
    setBackupProgress(null);
    try {
      const snapshot = await buildFullEncryptedBackup(vault, backupPassphrase, setBackupProgress);
      await uploadEncryptedBackup(prefs.byoServer, vault.fingerprint, snapshot);
      onUpdatePrefs({
        byoServer: { ...prefs.byoServer, lastBackupSyncAt: Date.now() },
      });
      setBackupPassphrase('');
      onNotify('Full encrypted vault archive uploaded to your sync server.', 'ok');
    } catch (err) {
      onNotify(toSafeErrorMessage(err, 'Server backup upload failed.', 'vault.backupUpload'), 'err');
    } finally {
      setExporting(false);
      setBackupProgress(null);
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
      const decrypted = await decryptBackupArchive(snapshot, backupPassphrase);
      const summary = await restoreFullBackupPayload(decrypted);
      setBackupPassphrase('');
      await loadVaultMeta();
      onNotify(
        `Restored archive from server (${summary.docs} docs, ${summary.blobs} blobs, ${summary.sheets} sheets, ${summary.boards} boards).`,
        'ok'
      );
    } catch (err) {
      onNotify(toSafeErrorMessage(err, 'Could not fetch/decrypt server backup.', 'vault.backupFetch'), 'err');
    } finally {
      setExporting(false);
    }
  };

  const handleSyncDeltasNow = async () => {
    if (!vault || !prefs.byoServer?.enabled || !prefs.byoServer.baseUrl) return;
    setSyncingDeltas(true);
    try {
      const res = await runEncryptedWorkspaceSync(prefs.byoServer, vault, vault.handle);
      onUpdatePrefs({
        byoServer: {
          ...prefs.byoServer,
          lastBackupSyncAt: Date.now(),
          lastDeltaSeq: res.latestSeq,
        },
      });
      onNotify(
        `Synced: pushed ${res.pushedDeltas} (${res.blobsUploaded} blobs), pulled ${res.pulledDeltas} (${res.blobsDownloaded} blobs).`,
        'ok'
      );
    } catch (err) {
      onNotify(toSafeErrorMessage(err, 'Incremental delta sync failed.', 'vault.deltaSync'), 'err');
    } finally {
      setSyncingDeltas(false);
    }
  };

  const resetRestoreModal = () => {
    setShowRestoreModal(false);
    setRestoreFile(null);
    setRestoreSnapshot(null);
    setRestorePassphrase('');
    setRestoreError(null);
    setVerifyReport(null);
  };

  const handleSelectRestoreFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0] ?? null;
    setRestoreError(null);
    setVerifyReport(null);
    setRestoreFile(file);
    setRestoreSnapshot(null);
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as Partial<EncryptedBackupSnapshot>;
      if (
        (parsed.app !== 'nWokspace' && parsed.app !== 'Afno') ||
        (parsed.version !== 2 && parsed.version !== 3 && parsed.version !== 4) ||
        !parsed.ciphertextB64 ||
        !parsed.saltB64 ||
        !parsed.ivB64 ||
        !parsed.iterations
      ) {
        setRestoreError('This file is not a valid Afno encrypted backup snapshot.');
        return;
      }
      setRestoreSnapshot(parsed as EncryptedBackupSnapshot);
    } catch {
      setRestoreError('Could not read JSON file. Choose an exported Afno backup.');
    }
  };

  const handleVerifyBackupIntegrity = async () => {
    if (!restoreSnapshot) {
      setRestoreError('Choose a valid encrypted backup .json file first.');
      return;
    }
    if (!restorePassphrase) {
      setRestoreError('Enter the passphrase to verify decryption and integrity.');
      return;
    }
    setVerifying(true);
    setRestoreError(null);
    setVerifyReport(null);
    try {
      const decrypted = await decryptBackupArchive(restoreSnapshot, restorePassphrase);
      const counts = [
        `${decrypted.contacts?.length ?? 0} contacts`,
        `${decrypted.messages?.length ?? 0} msgs`,
        `${decrypted.docs?.length ?? 0} docs`,
        `${decrypted.docUpdates?.length ?? 0} CRDT logs`,
        `${decrypted.driveNodes?.length ?? 0} drive`,
        `${decrypted.driveBlobs?.length ?? 0} blobs`,
        decrypted.sheets?.length ? `${decrypted.sheets.length} sheets` : null,
        decrypted.boards?.length ? `${decrypted.boards.length} boards` : null,
        decrypted.calendarEvents?.length ? `${decrypted.calendarEvents.length} events` : null,
        decrypted.photos?.length ? `${decrypted.photos.length} photos` : null,
        decrypted.albums?.length ? `${decrypted.albums.length} albums` : null,
      ]
        .filter(Boolean)
        .join(' · ');

      const statsMismatch =
        (decrypted.contacts?.length ?? 0) !== restoreSnapshot.stats.contacts ||
        (decrypted.messages?.length ?? 0) !== restoreSnapshot.stats.messages ||
        (decrypted.docs?.length ?? 0) !== restoreSnapshot.stats.docs ||
        (decrypted.driveNodes?.length ?? 0) !== restoreSnapshot.stats.driveNodes;

      if (statsMismatch) {
        setVerifyReport({
          ok: false,
          summary: `Decrypted, but header stats do not match payload (${counts}).`,
        });
      } else {
        setVerifyReport({
          ok: true,
          summary: `AES-256-GCM tag verified in memory (no data written). ${counts}`,
        });
      }
    } catch {
      setVerifyReport({
        ok: false,
        summary: 'Verification failed: wrong passphrase or tampered ciphertext.',
      });
    } finally {
      setVerifying(false);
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
      const decrypted = await decryptBackupArchive(restoreSnapshot, restorePassphrase);
      const restored = await restoreFullBackupPayload(decrypted);

      const summary = [
        restored.contacts ? `${restored.contacts} contacts` : null,
        restored.messages ? `${restored.messages} messages` : null,
        restored.docs ? `${restored.docs} docs` : null,
        restored.blobs ? `${restored.blobs} blobs` : null,
        restored.sheets ? `${restored.sheets} sheets` : null,
        restored.boards ? `${restored.boards} boards` : null,
        restored.calendarEvents ? `${restored.calendarEvents} events` : null,
        restored.photos ? `${restored.photos} photos` : null,
        restored.albums ? `${restored.albums} albums` : null,
      ]
        .filter(Boolean)
        .join(', ');

      resetRestoreModal();
      await loadVaultMeta();
      onNotify(
        summary ? `Restored encrypted archive (${summary}).` : 'Encrypted backup restored locally.',
        'ok'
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
          title="No Afno Vault yet"
          description="Create a Personal or Work vault to generate non-extractable Ed25519/X25519 keys, encrypted mail, QR device links, and PIN lock protection."
          action={
            <Button variant="accent" size="md" onClick={onStartClaimVault}>
              <KeyRound className="h-3.5 w-3.5" strokeWidth={1.5} />
              Create Vault
            </Button>
          }
        />
      </div>
    );
  }

  return (
    <div className="h-full w-full overflow-y-auto px-3.5 py-5 sm:p-6 lg:p-8">
      <div className="mx-auto max-w-4xl space-y-6 nw-animate-in">
        {/* Page Header */}
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 className="text-[19px] font-semibold tracking-[-0.024em]" style={{ color: 'var(--text-primary)' }}>
              Afno Vault
            </h2>
            <p className="mt-1 text-xs" style={{ color: 'var(--text-muted)' }}>
              Cryptographic keys, encrypted autofill, TOTP 2FA, handles, domains, and backups.
            </p>
          </div>
          <div className="nw-scroll-x max-w-full overflow-x-auto pb-0.5">
            <SegmentedControl<'security' | 'autofill' | 'identity' | 'profiles'>
              value={vaultTab}
              onChange={setVaultTab}
              options={[
                { value: 'security', label: 'Keys & Backups' },
                { value: 'autofill', label: 'Autofill & 2FA' },
                { value: 'identity', label: 'Handles & Domains' },
                { value: 'profiles', label: 'Profiles' },
              ]}
            />
          </div>
        </div>

        {vaultTab === 'autofill' ? (
          <VaultAutofillPanel
            vault={vault}
            initialTab={autofillInitialTab}
            clearSeconds={prefs.clipboardClearSeconds ?? 30}
            onNotify={onNotify}
          />
        ) : vaultTab === 'profiles' ? (
          <VaultProfilesPanel
            activeVault={vault}
            vaults={vaults}
            onSwitchVault={onSwitchVault}
            onAddVault={onStartClaimVault}
            onVaultUpdated={onVaultUpdated}
            onVaultDeleted={onVaultDeleted}
            onExportBackup={() => setVaultTab('security')}
            onNotify={onNotify}
          />
        ) : vaultTab === 'identity' ? (
          <HybridIdentityPanel
            vault={vault}
            defaultDomain={prefs.defaultDomain}
            powDifficulty={prefs.powDifficulty}
            byoServer={prefs.byoServer}
            onVaultUpdated={onVaultUpdated}
            onNotify={onNotify}
          />
        ) : (
        <>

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
                  {formatCleanHandle(vault.handle)}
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
              className="min-w-0 w-full sm:min-w-[200px] sm:flex-1"
            />
            <Button variant="primary" size="md" onClick={() => void handleGenerateDeviceQR()}>
              <Plus className="h-3.5 w-3.5" strokeWidth={1.5} />
              Generate QR Link
            </Button>
            <Button variant="secondary" size="md" onClick={() => setShowPairSyncModal(true)}>
              <QrCode className="h-3.5 w-3.5" strokeWidth={1.5} />
              Sync Devices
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

        {/* Encrypted Full-Vault Archive & Delta Sync */}
        <SectionCard
          title="Encrypted Vault Archive & Sync"
          description="Exports contacts, mail, CRDT document histories, Drive binary blobs, Sheets, Boards, and Calendar events encrypted with AES-256-GCM."
        >
          <div className="px-5 py-4">
            <div className="flex flex-wrap items-center gap-2">
              <Input
                type="password"
                value={backupPassphrase}
                onChange={(e) => setBackupPassphrase(e.target.value)}
                placeholder="Backup passphrase (6+ chars)"
                className="min-w-0 w-full sm:min-w-[200px] sm:flex-1"
              />
              <Button
                variant="accent"
                size="md"
                disabled={exporting}
                onClick={() => void handleExportSnapshot()}
              >
                <Download className="h-3.5 w-3.5" strokeWidth={1.5} />
                {exporting ? 'Packing…' : 'Export Full Archive'}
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
                Verify / Restore .json
              </Button>
            </div>
            {backupProgress && (
              <p className="font-mono-tabular mt-2.5 text-[11px]" style={{ color: 'var(--accent)' }}>
                {backupProgress.stage} ({backupProgress.completed}/{backupProgress.total})
              </p>
            )}
            {prefs.byoServer?.enabled && prefs.byoServer.baseUrl && (
              <div
                className="mt-3.5 flex flex-wrap items-center gap-2 border-t pt-3.5"
                style={{ borderColor: 'var(--border-hairline)' }}
              >
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={exporting || syncingDeltas}
                  onClick={() => void handleUploadBackupToServer()}
                >
                  <Upload className="h-3.5 w-3.5" strokeWidth={1.5} />
                  Upload Archive
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={exporting || syncingDeltas}
                  onClick={() => void handleFetchBackupFromServer()}
                >
                  <Download className="h-3.5 w-3.5" strokeWidth={1.5} />
                  Restore from Server
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={exporting || syncingDeltas}
                  onClick={() => void handleSyncDeltasNow()}
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${syncingDeltas ? 'animate-spin' : ''}`} strokeWidth={1.5} />
                  {syncingDeltas ? 'Syncing…' : 'Sync Deltas Now'}
                </Button>
                {prefs.byoServer.lastBackupSyncAt && (
                  <span className="font-mono-tabular ml-auto text-[11px]" style={{ color: 'var(--text-faint)' }}>
                    Seq #{prefs.byoServer.lastDeltaSeq ?? 0} · {formatRelativeTime(prefs.byoServer.lastBackupSyncAt)}
                  </span>
                )}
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
        </>
        )}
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
                Decrypt an exported Afno Workspace `.json` snapshot locally and merge records into IndexedDB.
              </p>
            </div>
            <IconButton size="xs" onClick={resetRestoreModal} aria-label="Close restore modal">
              <X className="h-3.5 w-3.5" strokeWidth={1.5} />
            </IconButton>
          </div>

          <div className="mt-4 space-y-4">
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
                  {restoreFile ? restoreFile.name : 'Choose afno-backup-*.json…'}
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
                  <dt style={{ color: 'var(--text-faint)' }}>Records in archive</dt>
                  <dd className="font-mono-tabular mt-0.5" style={{ color: 'var(--text-primary)' }}>
                    {restoreSnapshot.stats.contacts} contacts · {restoreSnapshot.stats.messages} msgs ·{' '}
                    {restoreSnapshot.stats.docs} docs · {restoreSnapshot.stats.driveNodes} drive
                    {typeof restoreSnapshot.stats.blobs === 'number'
                      ? ` · ${restoreSnapshot.stats.blobs} blobs`
                      : ''}
                    {typeof restoreSnapshot.stats.sheets === 'number' && restoreSnapshot.stats.sheets > 0
                      ? ` · ${restoreSnapshot.stats.sheets} sheets`
                      : ''}
                    {typeof restoreSnapshot.stats.boards === 'number' && restoreSnapshot.stats.boards > 0
                      ? ` · ${restoreSnapshot.stats.boards} boards`
                      : ''}
                    {typeof restoreSnapshot.stats.photos === 'number' && restoreSnapshot.stats.photos > 0
                      ? ` · ${restoreSnapshot.stats.photos} photos`
                      : ''}
                    {typeof restoreSnapshot.stats.albums === 'number' && restoreSnapshot.stats.albums > 0
                      ? ` · ${restoreSnapshot.stats.albums} albums`
                      : ''}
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

            {verifyReport && (
              <div
                className="rounded-[6px] border px-3 py-2 text-xs leading-relaxed"
                style={{
                  borderColor: verifyReport.ok ? 'var(--semantic-ok)' : 'var(--semantic-err)',
                  backgroundColor: 'var(--bg-rail)',
                  color: verifyReport.ok ? 'var(--semantic-ok)' : 'var(--semantic-err)',
                }}
              >
                {verifyReport.summary}
              </div>
            )}

            {restoreError && (
              <p className="text-xs leading-relaxed" style={{ color: 'var(--semantic-err)' }}>
                {restoreError}
              </p>
            )}

            <div className="flex flex-wrap justify-end gap-2 pt-1">
              <Button variant="ghost" size="sm" onClick={resetRestoreModal}>
                Cancel
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={!restoreSnapshot || !restorePassphrase || verifying || restoring}
                onClick={() => void handleVerifyBackupIntegrity()}
              >
                <ShieldCheck className="h-3.5 w-3.5" strokeWidth={1.5} />
                {verifying ? 'Verifying…' : 'Verify Integrity'}
              </Button>
              <Button
                variant="accent"
                size="sm"
                disabled={!restoreSnapshot || !restorePassphrase || restoring || verifying}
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
                  Afno Workspace Identity Record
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

      <DevicePairModal
        open={showPairSyncModal}
        onClose={() => setShowPairSyncModal(false)}
        prefs={prefs}
        hostLabel={vault?.handle ? formatCleanHandle(vault.handle) : 'Primary Device'}
        onSynced={() => void loadVaultMeta()}
        onNotify={onNotify}
      />
    </div>
  );
};
