import React, { useEffect, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Copy,
  Fingerprint,
  KeyRound,
  Lock,
  ShieldCheck,
  Upload,
} from 'lucide-react';
import { generateRecoveryPhrase, isValidRecoveryPhrase, normalizePhrase } from '../core/bip39';
import {
  OWASP_PBKDF2_ITERATIONS,
  checkWebAuthnPRFSupport,
  createWrappedSessionDek,
  decryptSnapshot,
  derivePinVerifier,
  generateDeviceSubkey,
  generateIdentityKeySuite,
  hashRecoveryPhrase,
  randomB64,
  registerWebAuthnPRF,
} from '../core/crypto';
import {
  decryptBackupArchive,
  restoreFullBackupPayload,
} from '../core/backupArchive';
import { copyWithAutoClear } from '../core/crossTabLock';
import { db, requestPersistentStorage } from '../core/db';
import {
  LOCAL_DOMAIN,
  PLATFORM_DOMAIN,
  checkHandleAvailability,
  claimServerHandle,
  getDomainForTier,
  isValidDomainName,
  parseAndValidateHandle,
  type HandleCheckResult,
} from '../core/hybridIdentity';
import { setSessionDek, zeroizeBytes } from '../core/sessionDek';
import {
  deriveKeyBytesWithFallback,
  hashPinArgon2idOffThread,
  solvePowOffThread,
  type PowProgress,
} from '../core/workerClient';
import type {
  DeviceSubkey,
  EncryptedBackupSnapshot,
  IdentityTier,
  KdfAlgorithm,
  VaultProfileType,
  VaultRecord,
} from '../core/types';
import { BrandMark, StatusMark } from './ui/marks';
import { Button, FieldLabel, Input, MetaLine, SegmentedControl, SurfaceCard, Textarea } from './ui/primitives';

interface EntryScreenProps {
  defaultDomain: string;
  powDifficulty: number;
  initialMode?: 'welcome' | 'create' | 'restore';
  existingVaultCount?: number;
  onCancelToLock?: () => void;
  onVaultCreated: (vault: VaultRecord) => void;
  onExploreWorkspace: () => void;
  onNotify: (msg: string, tone?: 'neutral' | 'ok' | 'warn' | 'err') => void;
}

export const EntryScreen: React.FC<EntryScreenProps> = ({
  defaultDomain,
  powDifficulty,
  initialMode = 'welcome',
  existingVaultCount = 0,
  onCancelToLock,
  onVaultCreated,
  onExploreWorkspace,
  onNotify,
}) => {
  const [mode, setMode] = useState<'welcome' | 'create' | 'restore'>(initialMode);
  const [step, setStep] = useState<1 | 2 | 3>(1);

  // Create vault state
  const [profileType, setProfileType] = useState<VaultProfileType>(
    existingVaultCount > 0 ? 'work' : 'personal'
  );
  const [profileLabel, setProfileLabel] = useState(
    existingVaultCount > 0 ? 'Work' : 'Personal'
  );
  const [username, setUsername] = useState('');
  const [identityTier, setIdentityTier] = useState<IdentityTier>('platform');
  const [customDomain, setCustomDomain] = useState('');
  const [domain, setDomain] = useState(defaultDomain || PLATFORM_DOMAIN);
  const [handleCheck, setHandleCheck] = useState<HandleCheckResult | null>(null);
  const [checkingHandle, setCheckingHandle] = useState(false);
  const [pin, setPin] = useState('');
  const [pinConfirm, setPinConfirm] = useState('');
  const [phrase, setPhrase] = useState<string[]>([]);
  const [copiedPhrase, setCopiedPhrase] = useState(false);
  const [confirmedPhrase, setConfirmedPhrase] = useState(false);
  const [enablePasskey, setEnablePasskey] = useState(false);
  const [prfSupported, setPrfSupported] = useState(false);
  const [working, setWorking] = useState(false);
  const [powProgress, setPowProgress] = useState<PowProgress | null>(null);
  const [error, setError] = useState('');

  // Restore snapshot state
  const [restorePassphrase, setRestorePassphrase] = useState('');
  const [restorePhraseInput, setRestorePhraseInput] = useState('');
  const [restoreFile, setRestoreFile] = useState<File | null>(null);

  useEffect(() => {
    void checkWebAuthnPRFSupport().then(setPrfSupported);
  }, []);

  const effectiveDomain = getDomainForTier(identityTier, customDomain || domain);
  const parsedHandle = parseAndValidateHandle(username, effectiveDomain, {
    allowDemo: identityTier === 'local',
  });
  const sanitizedUser = parsedHandle.display;
  const sanitizedDomain = parsedHandle.domain || PLATFORM_DOMAIN;
  const fullHandle = sanitizedUser ? `${sanitizedUser}@${sanitizedDomain}` : '';

  useEffect(() => {
    if (mode !== 'create' || step !== 1 || !username.trim()) {
      setHandleCheck(null);
      return;
    }
    if (!parsedHandle.ok) {
      setHandleCheck({
        available: false,
        canonical: parsedHandle.canonical,
        domain: parsedHandle.domain,
        handle: fullHandle,
        reason: parsedHandle.reason,
      });
      return;
    }
    let cancelled = false;
    setCheckingHandle(true);
    const timer = window.setTimeout(() => {
      void checkHandleAvailability(parsedHandle.display, effectiveDomain).then((res) => {
        if (!cancelled) {
          setHandleCheck(res);
          setCheckingHandle(false);
        }
      });
    }, 280);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [mode, step, username, effectiveDomain, parsedHandle.ok, parsedHandle.display, parsedHandle.canonical, parsedHandle.domain, parsedHandle.reason, fullHandle]);

  const startCreateFlow = () => {
    setError('');
    setPhrase(generateRecoveryPhrase());
    setStep(1);
    setMode('create');
  };

  const handleNextFromIdentity = async () => {
    setError('');
    if (identityTier === 'custom' && !isValidDomainName(effectiveDomain)) {
      setError('Enter a valid custom domain (e.g. yourbrand.com).');
      return;
    }
    const validation = parseAndValidateHandle(username, effectiveDomain, {
      allowDemo: identityTier === 'local',
    });
    if (!validation.ok) {
      setError(validation.reason || 'Choose a valid handle.');
      return;
    }
    if (identityTier === 'platform') {
      const check = await checkHandleAvailability(validation.display, effectiveDomain);
      setHandleCheck(check);
      if (!check.available && !check.offlineFallback) {
        setError(check.reason || 'That handle is already claimed.');
        return;
      }
    }
    setDomain(effectiveDomain);
    setStep(2);
  };

  const handleCopyPhrase = async () => {
    const ok = await copyWithAutoClear(phrase.join(' '), 45_000);
    if (ok) {
      setCopiedPhrase(true);
      onNotify('Recovery phrase copied. Clipboard will auto-clear in 45s.', 'ok');
      window.setTimeout(() => setCopiedPhrase(false), 3000);
    }
  };

  const handleFinalizeVault = async () => {
    setError('');
    if (pin.length < 4) {
      setError('Set an unlock PIN with at least 4 digits or characters.');
      return;
    }
    if (pin !== pinConfirm) {
      setError('PIN entries do not match.');
      return;
    }

    setWorking(true);
    setPowProgress(null);

    try {
      const pow = await solvePowOffThread(fullHandle, powDifficulty, (p) => setPowProgress(p));
      const keyData = await generateIdentityKeySuite();
      const pinSaltB64 = randomB64(16);
      const argon2Phc = await hashPinArgon2idOffThread(pin, pinSaltB64);

      let kdfAlgo: KdfAlgorithm = 'argon2id';
      let pinVerifierB64 = '';
      if (!argon2Phc) {
        kdfAlgo = 'pbkdf2';
        const fallback = await derivePinVerifier(pin, pinSaltB64, OWASP_PBKDF2_ITERATIONS);
        pinVerifierB64 = fallback.verifierB64;
      }

      const wrappedDekSaltB64 = randomB64(16);
      const wrapKeyRes = await deriveKeyBytesWithFallback(
        pin,
        wrappedDekSaltB64,
        kdfAlgo,
        OWASP_PBKDF2_ITERATIONS
      );
      const { dekKey, wrappedDekB64, wrappedDekIvB64 } = await createWrappedSessionDek(
        wrapKeyRes.keyBytes
      );
      zeroizeBytes(new Uint8Array(wrapKeyRes.keyBytes));
      setSessionDek(dekKey, keyData.fingerprint);

      const mnemonicHashB64 = await hashRecoveryPhrase(phrase);

      let webauthn: { credentialIdB64: string; saltB64: string; verifierB64: string } | null = null;
      if (enablePasskey && prfSupported) {
        webauthn = await registerWebAuthnPRF(fullHandle);
      }

      const vaultId =
        existingVaultCount === 0
          ? 'primary'
          : `vault-${Date.now().toString(36)}-${crypto.getRandomValues(new Uint8Array(3)).reduce((a, b) => a + b.toString(16).padStart(2, '0'), '')}`;

      const cleanLabel =
        profileLabel.trim() ||
        (profileType === 'work' ? 'Work' : profileType === 'custom' ? 'Vault' : 'Personal');

      let claimedAt: number | undefined;
      if (identityTier === 'platform') {
        try {
          const claimRes = await claimServerHandle({
            username: sanitizedUser,
            domain: sanitizedDomain,
            keySuite: keyData.keySuite,
            signingPrivateKey: keyData.signingKeyPair.privateKey,
            signingPublicJwk: keyData.signingPublicJwk,
            fingerprint: keyData.fingerprint,
            powNonce: pow.nonce,
            powHash: pow.hash,
            powDifficulty,
          });
          if (claimRes.ok) {
            claimedAt = claimRes.claimedAt;
          } else if (claimRes.error && /already claimed/i.test(claimRes.error)) {
            throw new Error(claimRes.error);
          }
        } catch (claimErr) {
          if (claimErr instanceof Error && /already claimed/i.test(claimErr.message)) {
            throw claimErr;
          }
          // Offline or unreachable registry — vault still creates locally and can claim later
        }
      }

      const vault: VaultRecord = {
        id: vaultId,
        label: cleanLabel,
        profileType,
        lastUsedAt: Date.now(),
        handle: fullHandle,
        username: sanitizedUser,
        domain: sanitizedDomain,
        identityTier,
        claimedAt,
        keySuite: keyData.keySuite,
        signingKeyPair: keyData.signingKeyPair,
        exchangeKeyPair: keyData.exchangeKeyPair,
        signingPublicJwk: keyData.signingPublicJwk,
        exchangePublicJwk: keyData.exchangePublicJwk,
        fingerprint: keyData.fingerprint,
        powNonce: pow.nonce,
        powHash: pow.hash,
        powDifficulty,
        pinSaltB64,
        pinVerifierB64,
        kdfAlgo: wrapKeyRes.algo,
        argon2Phc: argon2Phc ?? undefined,
        wrappedDekB64,
        wrappedDekIvB64,
        wrappedDekSaltB64,
        mnemonicHashB64,
        webauthnCredentialIdB64: webauthn?.credentialIdB64,
        webauthnSaltB64: webauthn?.saltB64,
        webauthnVerifierB64: webauthn?.verifierB64,
        createdAt: Date.now(),
      };

      const devKey = await generateDeviceSubkey('Primary Browser');
      const currentDevice: DeviceSubkey = {
        id: devKey.subkeyId,
        label: 'Primary Browser',
        publicKeyB64: devKey.publicKeyB64,
        fingerprint: devKey.fingerprint,
        createdAt: Date.now(),
        lastActiveAt: Date.now(),
        isCurrent: true,
        vaultId,
      };

      await db.transaction('rw', [db.vault, db.devices], async () => {
        await db.vault.put(vault);
        await db.devices.put(currentDevice);
      });

      await requestPersistentStorage();
      onNotify(
        claimedAt
          ? `Vault ${fullHandle} claimed & created (${pow.elapsedMs}ms PoW).`
          : `Vault ${fullHandle} created locally (${pow.elapsedMs}ms PoW).`,
        'ok'
      );
      onVaultCreated(vault);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create vault.');
    } finally {
      setWorking(false);
    }
  };

  const handleRestoreSnapshot = async () => {
    setError('');
    if (!restoreFile) {
      setError('Select an encrypted Afno backup JSON file.');
      return;
    }
    if (!restorePassphrase) {
      setError('Enter the backup passphrase.');
      return;
    }
    const words = normalizePhrase(restorePhraseInput);
    if (words.length > 0 && !isValidRecoveryPhrase(words)) {
      setError('Optional recovery phrase must contain 12 valid words.');
      return;
    }

    setWorking(true);
    try {
      const text = await restoreFile.text();
      const snapshot = JSON.parse(text) as EncryptedBackupSnapshot;
      const decrypted = await decryptBackupArchive(snapshot, restorePassphrase);
      const summary = await restoreFullBackupPayload(decrypted);

      onNotify(
        `Restored backup (${summary.docs} docs, ${summary.blobs} Drive blobs, ${summary.sheets} sheets, ${summary.boards} boards). Set a new PIN to lock this device.`,
        'ok'
      );
      setUsername(decrypted.username || 'restored');
      setDomain(decrypted.domain || defaultDomain || PLATFORM_DOMAIN);
      if (decrypted.domain === LOCAL_DOMAIN) setIdentityTier('local');
      else if (!decrypted.domain || decrypted.domain === PLATFORM_DOMAIN) setIdentityTier('platform');
      else {
        setIdentityTier('custom');
        setCustomDomain(decrypted.domain);
      }
      setPhrase(words.length === 12 ? words : generateRecoveryPhrase());
      setMode('create');
      setStep(3);
    } catch {
      setError('Could not decrypt snapshot. Verify passphrase and file integrity.');
    } finally {
      setWorking(false);
    }
  };

  return (
    <div
      className="nw-entry-stage flex min-h-[100dvh] w-full items-center justify-center px-4 py-8 sm:px-6 sm:py-10"
      style={{ color: 'var(--text-primary)' }}
    >
      <div className="w-full max-w-[660px] nw-animate-in">
        {mode === 'welcome' && (
          <SurfaceCard padding="lg" className="p-8 sm:p-11">
            <div className="flex items-center justify-between gap-4">
              <div className="flex items-center gap-2.5">
                <BrandMark size={20} style={{ color: 'var(--text-primary)' }} />
                <span className="text-[14px] font-semibold tracking-[-0.02em] whitespace-nowrap">
                  Afno Workspace
                </span>
              </div>
              <MetaLine items={['Local-first', 'No email signup', 'Offline ready']} mono />
            </div>

            <h1
              className="mt-10 max-w-xl font-semibold leading-[1.12] tracking-[-0.03em]"
              style={{
                fontSize: 'clamp(1.75rem, 3.3vw, 2.35rem)',
                color: 'var(--text-primary)',
                textWrap: 'balance',
              }}
            >
              Mail, docs, calendar, and drive stored on your own device.
            </h1>
            <p
              className="mt-4 max-w-lg text-[14px] leading-[1.6]"
              style={{ color: 'var(--text-muted)' }}
            >
              Create a Personal or Work vault backed by non-extractable browser keys, or open the workspace right away and set up a vault later.
            </p>

            <div className="mt-8 flex flex-wrap items-center gap-2.5">
              <Button variant="primary" size="lg" onClick={startCreateFlow}>
                <KeyRound className="h-3.5 w-3.5" strokeWidth={1.5} />
                Create Vault
              </Button>
              <Button variant="secondary" size="lg" onClick={onExploreWorkspace}>
                Open Workspace
                <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.5} />
              </Button>
              <Button
                variant="ghost"
                size="lg"
                onClick={() => {
                  setError('');
                  setMode('restore');
                }}
              >
                <Upload className="h-3.5 w-3.5" strokeWidth={1.5} />
                Restore Backup
              </Button>
              {onCancelToLock && (
                <Button variant="ghost" size="lg" onClick={onCancelToLock}>
                  Back to Vaults
                </Button>
              )}
            </div>

            <div
              className="mt-11 grid grid-cols-1 gap-6 border-t pt-7 sm:grid-cols-3"
              style={{ borderColor: 'var(--border-hairline)' }}
            >
              <div>
                <p className="text-[12.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
                  Afno Mail
                </p>
                <p className="mt-1.5 text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                  Encrypted inbox with safety codes, Requests filtering, and direct peer transfer.
                </p>
              </div>
              <div>
                <p className="text-[12.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
                  Afno Docs
                </p>
                <p className="mt-1.5 text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                  Local-first editor with wiki-links, tasks, locked notes, and cross-module graph.
                </p>
              </div>
              <div>
                <p className="text-[12.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
                  Afno Drive
                </p>
                <p className="mt-1.5 text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                  Private file storage with encrypted #key links and optional local folder sync.
                </p>
              </div>
            </div>
          </SurfaceCard>
        )}

        {mode === 'create' && (
          <SurfaceCard padding="none" className="overflow-hidden">
            <div
              className="flex items-center justify-between border-b px-6 py-4"
              style={{ borderColor: 'var(--border-hairline)' }}
            >
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  if (step === 1) {
                    if (onCancelToLock && initialMode === 'create') onCancelToLock();
                    else setMode('welcome');
                  } else {
                    setStep((s) => (s - 1) as 1 | 2);
                  }
                }}
                className="-ml-2"
              >
                <ArrowLeft className="h-3.5 w-3.5" strokeWidth={1.5} />
                Back
              </Button>

              <div className="flex items-center gap-2">
                {([1, 2, 3] as const).map((s) => (
                  <span
                    key={s}
                    className="h-[3px] w-7 rounded-full transition-colors"
                    style={{
                      backgroundColor:
                        s < step
                          ? 'var(--accent)'
                          : s === step
                          ? 'var(--text-primary)'
                          : 'var(--border-strong)',
                    }}
                  />
                ))}
                <span className="font-mono-tabular ml-1.5 text-[11px]" style={{ color: 'var(--text-faint)' }}>
                  {step}/3
                </span>
              </div>
            </div>

            <div className="p-6 sm:p-8">
              {step === 1 && (
                <div>
                  <h2 className="text-[18px] font-semibold tracking-[-0.02em]">
                    {existingVaultCount > 0 ? 'Add vault profile' : 'Create your Afno Vault'}
                  </h2>
                  <p className="mt-1.5 text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                    One cryptographic identity automatically unlocks isolated Self and Work modes. Start offline on <span className="font-mono-tabular">{LOCAL_DOMAIN}</span>, claim <span className="font-mono-tabular">{PLATFORM_DOMAIN}</span>, or bring your own domain.
                  </p>

                  <div className="mt-5">
                    <FieldLabel label="Namespace tier">
                      <SegmentedControl<IdentityTier>
                        fullWidth
                        ariaLabel="Namespace tier"
                        value={identityTier}
                        onChange={(tier) => {
                          setIdentityTier(tier);
                          setError('');
                          if (tier === 'local') setDomain(LOCAL_DOMAIN);
                          else if (tier === 'platform') setDomain(PLATFORM_DOMAIN);
                        }}
                        options={[
                          { value: 'platform', label: 'afno.me (Default)' },
                          { value: 'local', label: 'local.afno.me' },
                          { value: 'custom', label: 'Custom Domain' },
                        ]}
                      />
                    </FieldLabel>
                  </div>

                  <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <FieldLabel label="Username">
                      <Input
                        type="text"
                        mono
                        value={username}
                        onChange={(e) => setUsername(e.target.value)}
                        placeholder={identityTier === 'local' ? 'demo' : 'alex'}
                        autoFocus
                      />
                    </FieldLabel>
                    <FieldLabel
                      label={identityTier === 'custom' ? 'Your domain' : 'Assigned domain'}
                      hint={identityTier === 'custom' ? 'Verify DNS in Vault' : 'Upgrade anytime'}
                    >
                      {identityTier === 'custom' ? (
                        <Input
                          type="text"
                          mono
                          value={customDomain}
                          onChange={(e) => setCustomDomain(e.target.value)}
                          placeholder="yourdomain.com"
                        />
                      ) : (
                        <Input type="text" mono readOnly value={effectiveDomain} />
                      )}
                    </FieldLabel>
                  </div>

                  <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <FieldLabel label="Default identity label">
                      <Input
                        type="text"
                        value={profileLabel}
                        onChange={(e) => setProfileLabel(e.target.value)}
                        placeholder="e.g. Primary, Alex, Studio"
                      />
                    </FieldLabel>
                    <FieldLabel label="Extra vault type">
                      <SegmentedControl<VaultProfileType>
                        fullWidth
                        ariaLabel="Vault profile type"
                        value={profileType}
                        onChange={(val) => {
                          setProfileType(val);
                          if (val === 'personal') setProfileLabel('Personal');
                          else if (val === 'work') setProfileLabel('Work');
                        }}
                        options={[
                          { value: 'personal', label: 'Personal' },
                          { value: 'work', label: 'Work' },
                          { value: 'custom', label: 'Custom' },
                        ]}
                      />
                    </FieldLabel>
                  </div>

                  {fullHandle && (
                    <div
                      className="mt-5 flex flex-wrap items-center justify-between gap-2 border-t pt-4 text-xs"
                      style={{ borderColor: 'var(--border-hairline)', color: 'var(--text-muted)' }}
                    >
                      <div className="flex items-center gap-2">
                        <StatusMark
                          variant={
                            checkingHandle
                              ? 'syncing'
                              : handleCheck && !handleCheck.available
                                ? 'error'
                                : 'verified'
                          }
                          size={14}
                          style={{ color: 'var(--accent)' }}
                        />
                        <span className="font-mono-tabular font-medium" style={{ color: 'var(--text-primary)' }}>
                          {fullHandle}
                        </span>
                      </div>
                      <span
                        className="text-[11px]"
                        style={{
                          color: checkingHandle
                            ? 'var(--text-faint)'
                            : handleCheck && !handleCheck.available
                              ? 'var(--semantic-err)'
                              : 'var(--semantic-ok)',
                        }}
                      >
                        {checkingHandle
                          ? 'Checking registry…'
                          : handleCheck?.reason
                            ? handleCheck.reason
                            : identityTier === 'local'
                              ? 'Local-only (upgradeable anytime)'
                              : identityTier === 'custom'
                                ? 'Ready · verify DNS inside Vault'
                                : 'Available on registry'}
                      </span>
                    </div>
                  )}

                  {error && (
                    <p className="mt-4 flex items-center gap-2 text-xs" style={{ color: 'var(--semantic-err)' }}>
                      <StatusMark variant="error" size={13} />
                      {error}
                    </p>
                  )}

                  <div className="mt-8 flex items-center justify-end gap-2.5">
                    <Button variant="ghost" onClick={onExploreWorkspace}>
                      Skip for now
                    </Button>
                    <Button variant="primary" onClick={() => void handleNextFromIdentity()}>
                      Continue
                      <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.5} />
                    </Button>
                  </div>
                </div>
              )}

              {step === 2 && (
                <div>
                  <h2 className="text-[18px] font-semibold tracking-[-0.02em]">
                    Save your 12-word recovery phrase
                  </h2>
                  <p className="mt-1.5 text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                    Store this phrase offline. Only its cryptographic hash is kept in IndexedDB—no server holds a copy.
                  </p>

                  <div
                    className="mt-6 grid grid-cols-3 gap-x-4 gap-y-3 border-y py-5 sm:grid-cols-4"
                    style={{ borderColor: 'var(--border-hairline)' }}
                  >
                    {phrase.map((word, idx) => (
                      <div key={`${word}-${idx}`} className="flex items-baseline gap-2 text-[12.5px]">
                        <span className="font-mono-tabular text-[10.5px]" style={{ color: 'var(--text-faint)' }}>
                          {String(idx + 1).padStart(2, '0')}
                        </span>
                        <span className="font-mono-tabular font-medium" style={{ color: 'var(--text-primary)' }}>
                          {word}
                        </span>
                      </div>
                    ))}
                  </div>

                  <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
                    <Button variant="secondary" size="sm" onClick={() => void handleCopyPhrase()}>
                      {copiedPhrase ? (
                        <Check className="h-3.5 w-3.5" strokeWidth={1.5} />
                      ) : (
                        <Copy className="h-3.5 w-3.5" strokeWidth={1.5} />
                      )}
                      {copiedPhrase ? 'Copied · clears in 45s' : 'Copy phrase'}
                    </Button>

                    <label
                      className="flex cursor-pointer items-center gap-2 text-xs select-none"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      <input
                        type="checkbox"
                        checked={confirmedPhrase}
                        onChange={(e) => setConfirmedPhrase(e.target.checked)}
                        className="h-3.5 w-3.5 rounded"
                      />
                      I have saved these 12 words safely
                    </label>
                  </div>

                  <div className="mt-8 flex items-center justify-end">
                    <Button
                      variant="primary"
                      disabled={!confirmedPhrase}
                      onClick={() => setStep(3)}
                    >
                      Set Unlock PIN
                      <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.5} />
                    </Button>
                  </div>
                </div>
              )}

              {step === 3 && (
                <div>
                  <h2 className="text-[18px] font-semibold tracking-[-0.02em]">Set your vault lock PIN</h2>
                  <p className="mt-1.5 text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                    Your PIN is never saved directly. We derive a memory-hard Argon2id verifier (19 MiB, t=2) off-thread, with automatic PBKDF2-SHA256 fallback, to wrap an in-memory session key.
                  </p>

                  <div className="mt-6 grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <FieldLabel label="PIN or passcode" hint="4+ chars">
                      <Input
                        type="password"
                        mono
                        value={pin}
                        onChange={(e) => setPin(e.target.value)}
                        placeholder="••••••"
                        autoFocus
                      />
                    </FieldLabel>
                    <FieldLabel label="Confirm PIN">
                      <Input
                        type="password"
                        mono
                        value={pinConfirm}
                        onChange={(e) => setPinConfirm(e.target.value)}
                        placeholder="Repeat PIN"
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !working) void handleFinalizeVault();
                        }}
                      />
                    </FieldLabel>
                  </div>

                  {prfSupported && (
                    <label
                      className="mt-5 flex cursor-pointer items-center gap-3 border-t pt-4 text-xs select-none"
                      style={{ borderColor: 'var(--border-hairline)', color: 'var(--text-secondary)' }}
                    >
                      <input
                        type="checkbox"
                        checked={enablePasskey}
                        onChange={(e) => setEnablePasskey(e.target.checked)}
                        className="h-3.5 w-3.5 rounded"
                      />
                      <Fingerprint className="h-4 w-4 shrink-0" strokeWidth={1.5} style={{ color: 'var(--accent)' }} />
                      <span>Bind a hardware passkey (WebAuthn PRF) for one-tap unlock</span>
                    </label>
                  )}

                  {working && (
                    <div
                      className="mt-5 flex items-start gap-2.5 border-t pt-4 text-xs"
                      style={{ borderColor: 'var(--border-hairline)' }}
                    >
                      <StatusMark variant="syncing" size={14} className="mt-0.5" />
                      <div>
                        <p className="font-medium" style={{ color: 'var(--text-primary)' }}>
                          Solving Proof-of-Work & generating non-extractable keys…
                        </p>
                        {powProgress && (
                          <p className="font-mono-tabular mt-1 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                            Nonce #{powProgress.nonce} · {powProgress.hash.slice(0, 18)}… · {powProgress.elapsedMs}ms
                          </p>
                        )}
                      </div>
                    </div>
                  )}

                  {error && (
                    <p className="mt-4 flex items-center gap-2 text-xs" style={{ color: 'var(--semantic-err)' }}>
                      <StatusMark variant="error" size={13} />
                      {error}
                    </p>
                  )}

                  <div className="mt-8 flex items-center justify-end">
                    <Button
                      variant="accent"
                      size="md"
                      disabled={working}
                      onClick={() => void handleFinalizeVault()}
                    >
                      <ShieldCheck className="h-3.5 w-3.5" strokeWidth={1.5} />
                      {working ? 'Generating Vault…' : 'Create & Unlock Vault'}
                    </Button>
                  </div>
                </div>
              )}
            </div>
          </SurfaceCard>
        )}

        {mode === 'restore' && (
          <SurfaceCard padding="none" className="overflow-hidden">
            <div
              className="flex items-center justify-between border-b px-6 py-4"
              style={{ borderColor: 'var(--border-hairline)' }}
            >
              <Button variant="ghost" size="sm" onClick={() => setMode('welcome')} className="-ml-2">
                <ArrowLeft className="h-3.5 w-3.5" strokeWidth={1.5} />
                Back
              </Button>
              <span className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
                Restore encrypted snapshot
              </span>
            </div>

            <div className="space-y-4 p-6 sm:p-8">
              <FieldLabel label="Backup file (.json)">
                <input
                  type="file"
                  accept="application/json,.json"
                  onChange={(e) => setRestoreFile(e.target.files?.[0] ?? null)}
                  className="nw-input block w-full cursor-pointer px-3 py-2 text-xs file:mr-3 file:rounded-[4px] file:border-0 file:bg-transparent file:text-xs file:font-medium"
                />
              </FieldLabel>

              <FieldLabel label="Backup passphrase">
                <Input
                  type="password"
                  value={restorePassphrase}
                  onChange={(e) => setRestorePassphrase(e.target.value)}
                  placeholder="Passphrase used during export"
                />
              </FieldLabel>

              <FieldLabel label="12-word recovery phrase" hint="Optional">
                <Textarea
                  rows={2}
                  mono
                  value={restorePhraseInput}
                  onChange={(e) => setRestorePhraseInput(e.target.value)}
                  placeholder="word1 word2 word3 …"
                />
              </FieldLabel>

              {error && (
                <p className="flex items-center gap-2 text-xs" style={{ color: 'var(--semantic-err)' }}>
                  <StatusMark variant="error" size={13} />
                  {error}
                </p>
              )}

              <div className="flex justify-end pt-3">
                <Button
                  variant="accent"
                  disabled={working}
                  onClick={() => void handleRestoreSnapshot()}
                >
                  <Lock className="h-3.5 w-3.5" strokeWidth={1.5} />
                  {working ? 'Decrypting…' : 'Decrypt & Restore'}
                </Button>
              </div>
            </div>
          </SurfaceCard>
        )}
      </div>
    </div>
  );
};
