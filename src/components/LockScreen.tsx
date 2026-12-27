import React, { useState } from 'react';
import { Fingerprint, Unlock } from 'lucide-react';
import {
  OWASP_PBKDF2_ITERATIONS,
  createWrappedSessionDek,
  derivePinVerifier,
  randomB64,
  safeEqual,
  unwrapSessionDek,
  verifyWebAuthnPRF,
} from '../core/crypto';
import { db } from '../core/db';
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
  onUnlock: (updatedVault?: VaultRecord) => void;
  onContinueWithoutVault?: () => void;
}

export const LockScreen: React.FC<LockScreenProps> = ({ vault, onUnlock }) => {
  const [pin, setPin] = useState('');
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState('');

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
          // Seamless backward compatibility for legacy V2 vaults (120,000 iterations)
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

      let updatedVault: VaultRecord | undefined;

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

      // Transparently upgrade legacy vaults to Argon2id + wrapped session DEK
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
            ...vault,
            pinSaltB64: newPinSalt,
            pinVerifierB64: nextVerifier,
            kdfAlgo: wrapRes.algo,
            argon2Phc: newArgon2Phc ?? undefined,
            wrappedDekB64,
            wrappedDekIvB64,
            wrappedDekSaltB64: newDekSalt,
          };
          await db.vault.put(updatedVault);
        } finally {
          zeroizeBytes(new Uint8Array(wrapRes.keyBytes));
        }
      }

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
        onUnlock();
      } else {
        setError('Passkey verification did not succeed. Use your PIN instead.');
      }
    } finally {
      setChecking(false);
    }
  };

  return (
    <div
      className="nw-entry-stage flex min-h-screen w-full items-center justify-center p-6"
      style={{ color: 'var(--text-primary)' }}
    >
      <div className="w-full max-w-[368px] nw-animate-in">
        <div className="mb-6 flex items-center justify-center gap-2">
          <BrandMark size={18} style={{ color: 'var(--text-secondary)' }} />
          <span className="text-[13.5px] font-semibold tracking-[-0.018em]" style={{ color: 'var(--text-primary)' }}>
            nWokspace
          </span>
        </div>

        <SurfaceCard padding="md" className="p-6 sm:p-7">
          <div className="flex items-center justify-between">
            <span className="inline-flex items-center gap-2 text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
              <StatusMark variant="locked" size={14} style={{ color: 'var(--accent)' }} />
              Vault locked
            </span>
            <span
              className="font-mono-tabular inline-flex items-center gap-1.5 text-[11px]"
              style={{ color: 'var(--text-faint)' }}
            >
              <KeySuiteMark size={12} />
              {vault.keySuite === 'ed25519-x25519' ? 'Ed25519' : 'P-256'}
            </span>
          </div>

          <div className="mt-5 border-t pt-4" style={{ borderColor: 'var(--border-hairline)' }}>
            <p className="font-mono-tabular text-[13.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
              {vault.handle}
            </p>
            <MetaLine
              mono
              className="mt-1"
              items={[vault.fingerprint.slice(0, 22) + (vault.fingerprint.length > 22 ? '…' : '')]}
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

            <Button
              type="submit"
              variant="primary"
              fullWidth
              disabled={checking || !pin}
            >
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
        </SurfaceCard>
      </div>
    </div>
  );
};
