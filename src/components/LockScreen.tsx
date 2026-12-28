import React, { useState } from 'react';
import { Briefcase, ChevronRight, Fingerprint, KeyRound, Plus, Unlock, User } from 'lucide-react';
import {
  OWASP_PBKDF2_ITERATIONS,
  createWrappedSessionDek,
  derivePinVerifier,
  randomB64,
  safeEqual,
  unwrapSessionDek,
  verifyWebAuthnPRF,
} from '../core/crypto';
import { db, formatRelativeTime } from '../core/db';
import { formatCleanHandle } from '../core/hybridIdentity';
import { setSessionDek, zeroizeBytes } from '../core/sessionDek';
import type { KdfAlgorithm, VaultRecord } from '../core/types';
import {
  deriveKeyBytesWithFallback,
  hashPinArgon2idOffThread,
  verifyPinArgon2idOffThread,
} from '../core/workerClient';
import { BrandMark, KeySuiteMark, StatusMark } from './ui/marks';
import { Button, Input, MetaLine, SurfaceCard } from './ui/primitives';

interface LockScreenProps {
  vault: VaultRecord;
  vaults: VaultRecord[];
  onSelectVault: (vaultId: string) => void;
  onAddVault: () => void;
  onUnlock: (updatedVault: VaultRecord) => void;
}

function ProfileIcon({ type }: { type?: VaultRecord['profileType'] }) {
  if (type === 'work') return <Briefcase className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} />;
  if (type === 'custom') return <KeyRound className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} />;
  return <User className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} />;
}

export const LockScreen: React.FC<LockScreenProps> = ({
  vault,
  vaults,
  onSelectVault,
  onAddVault,
  onUnlock,
}) => {
  const [pin, setPin] = useState('');
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState('');

  const hasMultiple = vaults.length > 1;
  const hasPasskey = Boolean(
    vault.webauthnCredentialIdB64 && vault.webauthnSaltB64 && vault.webauthnVerifierB64
  );

  const handlePinUnlock = async () => {
    setError('');
    if (!pin) return;
    setChecking(true);
    try {
      let verified = false;
      let needsUpgrade = false;

      if (vault.kdfAlgo === 'argon2id' && vault.argon2Phc) {
        verified = await verifyPinArgon2idOffThread(pin, vault.argon2Phc);
      } else if (vault.pinVerifierB64) {
        const modern = await derivePinVerifier(pin, vault.pinSaltB64, OWASP_PBKDF2_ITERATIONS);
        if (safeEqual(modern.verifierB64, vault.pinVerifierB64)) {
          verified = true;
        } else {
          // Backward compatibility for legacy V2 vaults (120,000 iterations)
          const legacy = await derivePinVerifier(pin, vault.pinSaltB64, 120_000);
          if (safeEqual(legacy.verifierB64, vault.pinVerifierB64)) {
            verified = true;
            needsUpgrade = true;
          }
        }
      }

      if (!verified) {
        setError('Incorrect PIN. Please try again.');
        return;
      }

      let updatedVault: VaultRecord = {
        ...vault,
        lastUsedAt: Date.now(),
      };

      // Unwrap existing session DEK into RAM closure
      if (vault.wrappedDekB64 && vault.wrappedDekIvB64 && vault.wrappedDekSaltB64) {
        const wrapRes = await deriveKeyBytesWithFallback(
          pin,
          vault.wrappedDekSaltB64,
          vault.kdfAlgo ?? 'pbkdf2',
          OWASP_PBKDF2_ITERATIONS
        );
        try {
          const dekKey = await unwrapSessionDek(
            wrapRes.keyBytes,
            vault.wrappedDekB64,
            vault.wrappedDekIvB64
          );
          setSessionDek(dekKey, vault.fingerprint);
        } catch {
          needsUpgrade = true;
        } finally {
          zeroizeBytes(new Uint8Array(wrapRes.keyBytes));
        }
      } else {
        needsUpgrade = true;
      }

      // Upgrade legacy vaults to Argon2id + wrapped session DEK
      if (needsUpgrade) {
        const newPinSalt = randomB64(16);
        const newArgon2Phc = await hashPinArgon2idOffThread(pin, newPinSalt);
        const nextAlgo: KdfAlgorithm = newArgon2Phc ? 'argon2id' : 'pbkdf2';
        let nextVerifier = '';
        if (!newArgon2Phc) {
          const v = await derivePinVerifier(pin, newPinSalt, OWASP_PBKDF2_ITERATIONS);
          nextVerifier = v.verifierB64;
        }
        const newDekSalt = randomB64(16);
        const wrapRes = await deriveKeyBytesWithFallback(
          pin,
          newDekSalt,
          nextAlgo,
          OWASP_PBKDF2_ITERATIONS
        );
        try {
          const { dekKey, wrappedDekB64, wrappedDekIvB64 } = await createWrappedSessionDek(
            wrapRes.keyBytes
          );
          setSessionDek(dekKey, vault.fingerprint);
          updatedVault = {
            ...updatedVault,
            pinSaltB64: newPinSalt,
            pinVerifierB64: nextVerifier,
            kdfAlgo: wrapRes.algo,
            argon2Phc: newArgon2Phc ?? undefined,
            wrappedDekB64,
            wrappedDekIvB64,
            wrappedDekSaltB64: newDekSalt,
          };
        } finally {
          zeroizeBytes(new Uint8Array(wrapRes.keyBytes));
        }
      }

      await db.vault.put(updatedVault);
      setPin('');
      onUnlock(updatedVault);
    } catch {
      setError('Unable to verify PIN in this browser context.');
    } finally {
      setChecking(false);
    }
  };

  const handlePasskeyUnlock = async () => {
    if (!vault.webauthnCredentialIdB64 || !vault.webauthnSaltB64 || !vault.webauthnVerifierB64) {
      return;
    }
    setError('');
    setChecking(true);
    try {
      const ok = await verifyWebAuthnPRF({
        credentialIdB64: vault.webauthnCredentialIdB64,
        saltB64: vault.webauthnSaltB64,
        verifierB64: vault.webauthnVerifierB64,
      });
      if (ok) {
        const updated: VaultRecord = { ...vault, lastUsedAt: Date.now() };
        await db.vault.put(updated);
        onUnlock(updated);
      } else {
        setError('Passkey verification did not succeed. Use your PIN instead.');
      }
    } finally {
      setChecking(false);
    }
  };

  return (
    <div
      className="nw-entry-stage flex min-h-[100dvh] w-full items-center justify-center p-4 sm:p-6"
      style={{ color: 'var(--text-primary)' }}
    >
      <div
        className={`w-full nw-animate-in ${hasMultiple ? 'max-w-[700px]' : 'max-w-[380px]'}`}
      >
        <div className="mb-6 flex items-center justify-center gap-2">
          <BrandMark size={18} style={{ color: 'var(--text-secondary)' }} />
          <span
            className="text-[13.5px] font-semibold tracking-[-0.018em]"
            style={{ color: 'var(--text-primary)' }}
          >
            Afno Workspace
          </span>
        </div>

        <SurfaceCard padding="none" className="overflow-hidden">
          <div className={hasMultiple ? 'grid grid-cols-1 md:grid-cols-[260px_minmax(0,1fr)]' : ''}>
            {hasMultiple && (
              <div
                className="border-b md:border-r md:border-b-0"
                style={{
                  borderColor: 'var(--border-hairline)',
                  backgroundColor: 'var(--bg-rail)',
                }}
              >
                <div
                  className="flex items-center justify-between border-b px-4 py-3"
                  style={{ borderColor: 'var(--border-hairline)' }}
                >
                  <span className="text-[11.5px] font-medium" style={{ color: 'var(--text-muted)' }}>
                    Local Vaults ({vaults.length})
                  </span>
                  <button
                    type="button"
                    onClick={onAddVault}
                    className="inline-flex items-center gap-1 text-[11px] font-medium whitespace-nowrap transition-opacity hover:opacity-80"
                    style={{ color: 'var(--accent)' }}
                  >
                    <Plus className="h-3 w-3" strokeWidth={1.5} />
                    Add
                  </button>
                </div>
                <div className="divide-y" style={{ borderColor: 'var(--border-hairline)' }}>
                  {vaults.map((v) => {
                    const active = v.id === vault.id;
                    return (
                      <button
                        key={v.id}
                        type="button"
                        onClick={() => {
                          setError('');
                          setPin('');
                          onSelectVault(v.id);
                        }}
                        className="flex w-full items-center justify-between gap-2.5 px-4 py-3 text-left transition-colors"
                        style={{
                          backgroundColor: active ? 'var(--bg-active)' : 'transparent',
                          borderColor: 'var(--border-hairline)',
                        }}
                      >
                        <div className="flex min-w-0 items-center gap-2.5">
                          <span
                            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[6px] border"
                            style={{
                              borderColor: active ? 'var(--accent)' : 'var(--border-hairline)',
                              color: active ? 'var(--accent)' : 'var(--text-muted)',
                            }}
                          >
                            <ProfileIcon type={v.profileType} />
                          </span>
                          <div className="min-w-0">
                            <p
                              className="truncate text-[12.5px] font-medium"
                              style={{ color: 'var(--text-primary)' }}
                            >
                              {v.label || 'Personal'}
                            </p>
                            <p
                              className="font-mono-tabular truncate text-[11px]"
                              style={{ color: 'var(--text-faint)' }}
                            >
                              {formatCleanHandle(v.handle)}
                            </p>
                          </div>
                        </div>
                        {active && (
                          <ChevronRight
                            className="h-3.5 w-3.5 shrink-0"
                            strokeWidth={1.5}
                            style={{ color: 'var(--text-faint)' }}
                          />
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="p-6 sm:p-7">
              <div className="flex items-center justify-between gap-3">
                <span
                  className="inline-flex items-center gap-2 text-xs font-medium"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  <StatusMark variant="locked" size={14} style={{ color: 'var(--accent)' }} />
                  {vault.label || 'Personal'} vault locked
                </span>
                <span
                  className="font-mono-tabular inline-flex items-center gap-1.5 text-[11px] whitespace-nowrap"
                  style={{ color: 'var(--text-faint)' }}
                >
                  <KeySuiteMark size={12} />
                  {vault.keySuite === 'ed25519-x25519' ? 'Ed25519' : 'P-256'}
                </span>
              </div>

              <div className="mt-5 border-t pt-4" style={{ borderColor: 'var(--border-hairline)' }}>
                <p
                  className="font-mono-tabular truncate text-[13.5px] font-medium"
                  style={{ color: 'var(--text-primary)' }}
                >
                  {formatCleanHandle(vault.handle)}
                </p>
                <MetaLine
                  mono
                  className="mt-1"
                  items={[
                    vault.fingerprint.slice(0, 18) + (vault.fingerprint.length > 18 ? '…' : ''),
                    vault.lastUsedAt ? formatRelativeTime(vault.lastUsedAt) : 'Local',
                  ]}
                />
              </div>

              <form
                className="mt-5 space-y-3"
                onSubmit={(e) => {
                  e.preventDefault();
                  void handlePinUnlock();
                }}
              >
                <Input
                  type="password"
                  mono
                  value={pin}
                  onChange={(e) => setPin(e.target.value)}
                  placeholder="Enter vault PIN"
                  autoFocus
                />

                {error && (
                  <p className="flex items-center gap-2 text-xs" style={{ color: 'var(--semantic-err)' }}>
                    <StatusMark variant="error" size={13} />
                    {error}
                  </p>
                )}

                <Button type="submit" variant="primary" fullWidth disabled={checking || !pin}>
                  <Unlock className="h-3.5 w-3.5" strokeWidth={1.5} />
                  {checking ? 'Verifying…' : 'Unlock Vault'}
                </Button>

                {hasPasskey && (
                  <Button
                    variant="secondary"
                    fullWidth
                    disabled={checking}
                    onClick={() => void handlePasskeyUnlock()}
                  >
                    <Fingerprint className="h-3.5 w-3.5" strokeWidth={1.5} />
                    Unlock with Passkey
                  </Button>
                )}
              </form>

              {!hasMultiple && (
                <div
                  className="mt-5 flex justify-center border-t pt-3.5"
                  style={{ borderColor: 'var(--border-hairline)' }}
                >
                  <button
                    type="button"
                    onClick={onAddVault}
                    className="inline-flex items-center gap-1.5 text-[11.5px] font-medium transition-opacity hover:opacity-80"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    <Plus className="h-3.5 w-3.5" strokeWidth={1.5} />
                    Add another vault (Work / Personal)
                  </button>
                </div>
              )}
            </div>
          </div>
        </SurfaceCard>
      </div>
    </div>
  );
};
