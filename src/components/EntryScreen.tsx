import React, { useEffect, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Copy,
  Fingerprint,
  KeyRound,
  ShieldCheck,
  Upload,
} from 'lucide-react';
import { generateRecoveryPhrase } from '../core/bip39';
import {
  OWASP_PBKDF2_ITERATIONS,
  checkWebAuthnPRFSupport,
  createWrappedSessionDek,
  derivePinVerifier,
  generateDeviceSubkey,
  generateIdentityKeySuite,
  hashRecoveryPhrase,
  randomB64,
  registerWebAuthnPRF,
} from '../core/crypto';
import { copyWithAutoClear } from '../core/crossTabLock';
import { db, requestPersistentStorage } from '../core/db';
import { setSessionDek, zeroizeBytes } from '../core/sessionDek';
import {
  deriveKeyBytesWithFallback,
  hashPinArgon2idOffThread,
  solvePowOffThread,
  type PowProgress,
} from '../core/workerClient';
import type {
  DeviceSubkey,
  KdfAlgorithm,
  VaultRecord,
} from '../core/types';
import { BrandMark, StatusMark } from './ui/marks';
import { Button, FieldLabel, Input, MetaLine, SurfaceCard } from './ui/primitives';

interface EntryScreenProps {
  defaultDomain: string;
  powDifficulty: number;
  initialMode?: 'welcome' | 'create' | 'restore';
  onVaultCreated: (vault: VaultRecord) => void;
  onExploreWorkspace: () => void;
  onNotify: (msg: string, tone?: 'neutral' | 'ok' | 'warn' | 'err') => void;
}

export const EntryScreen: React.FC<EntryScreenProps> = ({
  defaultDomain,
  powDifficulty,
  initialMode = 'welcome',
  onVaultCreated,
  onExploreWorkspace,
  onNotify,
}) => {
  const [mode, setMode] = useState<'welcome' | 'create' | 'restore'>(initialMode);
  const [step, setStep] = useState<1 | 2 | 3>(1);

  // Create vault state
  const [username, setUsername] = useState('');
  const [domain, setDomain] = useState(defaultDomain || 'nwokspace.local');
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

  useEffect(() => {
    void checkWebAuthnPRFSupport().then(setPrfSupported);
  }, []);

  const sanitizedUser = username.trim().toLowerCase().replace(/[^a-z0-9._-]/g, '');
  const sanitizedDomain = domain.trim().toLowerCase().replace(/[^a-z0-9.-]/g, '') || 'nwokspace.local';
  const fullHandle = sanitizedUser ? `@${sanitizedUser}@${sanitizedDomain}` : '';

  const startCreateFlow = () => {
    setError('');
    setPhrase(generateRecoveryPhrase());
    setStep(1);
    setMode('create');
  };

  const handleNextFromIdentity = () => {
    setError('');
    if (sanitizedUser.length < 2) {
      setError('Choose a handle with at least 2 alphanumeric characters.');
      return;
    }
    if (!sanitizedDomain.includes('.')) {
      setError('Enter a valid namespace domain (e.g. nwokspace.local).');
      return;
    }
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

      const vault: VaultRecord = {
        id: 'primary',
        handle: fullHandle,
        username: sanitizedUser,
        domain: sanitizedDomain,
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
      };

      await db.transaction('rw', [db.vault, db.devices], async () => {
        await db.vault.put(vault);
        await db.devices.put(currentDevice);
      });

      await requestPersistentStorage();
      onNotify(`Vault ${fullHandle} created (${pow.elapsedMs}ms PoW).`, 'ok');
      onVaultCreated(vault);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create vault.');
    } finally {
      setWorking(false);
    }
  };

  return (
    <div
      className="nw-entry-stage flex min-h-screen w-full items-center justify-center px-5 py-10"
      style={{ color: 'var(--text-primary)' }}
    >
      <div className="w-full max-w-[660px] nw-animate-in">
        {mode === 'welcome' && (
          <SurfaceCard padding="lg" className="p-8 sm:p-11">
            <div className="flex items-center justify-between gap-4">
              <div className="flex items-center gap-2.5">
                <BrandMark size={20} style={{ color: 'var(--text-primary)' }} />
                <span className="text-[14px] font-semibold tracking-[-0.02em] whitespace-nowrap">
                  nWokspace
                </span>
              </div>
              <MetaLine items={['Local-first', 'Zero email', 'P2P']} mono />
            </div>

            <h1
              className="mt-10 max-w-xl font-semibold leading-[1.12] tracking-[-0.03em]"
              style={{
                fontSize: 'clamp(1.75rem, 3.3vw, 2.35rem)',
                color: 'var(--text-primary)',
                textWrap: 'balance',
              }}
            >
              Encrypted inbox, calm docs, and drive—owned on your device.
            </h1>
            <p
              className="mt-4 max-w-lg text-[14px] leading-[1.6]"
              style={{ color: 'var(--text-muted)' }}
            >
              Claim a cryptographic{' '}
              <span className="font-mono-tabular" style={{ color: 'var(--text-secondary)' }}>
                @username@domain
              </span>{' '}
              vault backed by non-extractable browser keys, or enter the workspace immediately and claim your identity later.
            </p>

            <div className="mt-8 flex flex-wrap items-center gap-2.5">
              <Button variant="primary" size="lg" onClick={startCreateFlow}>
                <KeyRound className="h-3.5 w-3.5" strokeWidth={1.5} />
                Create Identity Vault
              </Button>
              <Button variant="secondary" size="lg" onClick={onExploreWorkspace}>
                Enter Workspace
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
            </div>

            <div
              className="mt-11 grid grid-cols-1 gap-6 border-t pt-7 sm:grid-cols-3"
              style={{ borderColor: 'var(--border-hairline)' }}
            >
              <div>
                <p className="text-[12.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
                  Non-extractable keys
                </p>
                <p className="mt-1.5 text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                  Ed25519/X25519 keypairs stay inside IndexedDB and cannot be read out as raw bytes.
                </p>
              </div>
              <div>
                <p className="text-[12.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
                  Direct P2P sync
                </p>
                <p className="mt-1.5 text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                  Encrypted WebRTC channels over serverless Nostr or MQTT relays with signed handshakes.
                </p>
              </div>
              <div>
                <p className="text-[12.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
                  Offline-first storage
                </p>
                <p className="mt-1.5 text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                  Inbox envelopes and Docs network updates are encrypted. Drive files use AES-GCM with keys wrapped by an unlocked vault. Local message rows and Docs edit history remain readable to this browser profile.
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
                onClick={() => (step === 1 ? setMode('welcome') : setStep((s) => (s - 1) as 1 | 2))}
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
                  <h2 className="text-[18px] font-semibold tracking-[-0.02em]">Claim your handle</h2>
                  <p className="mt-1.5 text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                    No email required. A brief SHA-256 Proof-of-Work guard runs in a background worker when generating your vault.
                  </p>

                  <div className="mt-6 grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <FieldLabel label="Username">
                      <Input
                        type="text"
                        mono
                        value={username}
                        onChange={(e) => setUsername(e.target.value)}
                        placeholder="alex"
                        autoFocus
                      />
                    </FieldLabel>
                    <FieldLabel label="Namespace domain">
                      <Input
                        type="text"
                        mono
                        value={domain}
                        onChange={(e) => setDomain(e.target.value)}
                        placeholder="nwokspace.local"
                      />
                    </FieldLabel>
                  </div>

                  {fullHandle && (
                    <div
                      className="mt-5 flex items-center gap-2.5 border-t pt-4 text-xs"
                      style={{ borderColor: 'var(--border-hairline)', color: 'var(--text-muted)' }}
                    >
                      <StatusMark variant="verified" size={14} style={{ color: 'var(--accent)' }} />
                      <span>Identity handle</span>
                      <span className="font-mono-tabular font-medium" style={{ color: 'var(--text-primary)' }}>
                        {fullHandle}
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
                    <Button variant="primary" onClick={handleNextFromIdentity}>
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
                Restore a workspace snapshot
              </span>
            </div>

            <div className="p-6 sm:p-8">
              <h2 className="text-[18px] font-semibold tracking-[-0.02em]">
                Open a vault before restoring
              </h2>
              <p className="mt-2 max-w-xl text-sm leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                If you already have a vault, unlock it and open <span className="font-medium" style={{ color: 'var(--text-primary)' }}>Vault → Restore Snapshot</span>. If this device needs a new vault, create one below, then restore your workspace content from that same Vault screen. Restore needs an unlocked vault to secure Drive file keys for this device.
              </p>
              <div
                className="mt-5 rounded-md border px-4 py-3 text-xs leading-relaxed"
                style={{
                  borderColor: 'var(--border-hairline)',
                  color: 'var(--text-secondary)',
                  backgroundColor: 'var(--bg-surface)',
                }}
              >
                Backups do not include account identity keys or mounted-folder permissions. Creating a vault here makes a new identity; peers will see a key change even if you reuse the same handle.
              </div>
              <div className="mt-7 flex justify-end">
                <Button variant="accent" onClick={startCreateFlow}>
                  <KeyRound className="h-3.5 w-3.5" strokeWidth={1.5} />
                  Create a Vault
                </Button>
              </div>
            </div>
          </SurfaceCard>
        )}
      </div>
    </div>
  );
};
