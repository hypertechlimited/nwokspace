/**
 * @file AuthenticatorQuickCopyStrip.tsx
 * @description Compact mobile-friendly 2FA Quick-Copy widget for Home and Afno Wallet.
 *
 * Security invariants:
 * - Reads only active Self/Work vault scope via filterByVault().
 * - Never exposes or computes codes when a claimed Vault is locked (checks hasSessionDek()).
 * - Purges all decrypted secrets and live OTP codes immediately on 'afno:vault-locked'.
 */

import React, { useCallback, useEffect, useState } from 'react';
import { Check, Copy, KeyRound, Lock, RefreshCw, ShieldCheck } from 'lucide-react';
import { copySensitiveText } from '../core/clipboard';
import { db } from '../core/db';
import { safeDbQuery, useMountedRef } from '../core/safeAsync';
import { hasSessionDek } from '../core/sessionDek';
import type { VaultItemRecord, VaultRecord } from '../core/types';
import {
  decryptVaultSecret,
  formatOtpCode,
  generateHotpCode,
  generateTotpCode,
  type VaultSecretPayload,
} from '../core/vaultAutofill';
import { filterByVault } from '../core/vaultScope';
import { Button } from './ui/primitives';

interface QuickOtpEntry {
  id: string;
  title: string;
  subtitle?: string;
  type: 'totp' | 'hotp';
  code: string;
  remainingSec?: number;
  period?: number;
  counter?: number;
}

interface AuthenticatorQuickCopyStripProps {
  vault?: VaultRecord | null;
  clearSeconds?: number;
  compact?: boolean;
  onOpenAuthenticator?: () => void;
  onNotify: (msg: string, tone?: 'neutral' | 'ok' | 'warn' | 'err') => void;
}

export const AuthenticatorQuickCopyStrip: React.FC<AuthenticatorQuickCopyStripProps> = ({
  vault,
  clearSeconds = 30,
  compact = false,
  onOpenAuthenticator,
  onNotify,
}) => {
  const mountedRef = useMountedRef();
  const [lockedOut, setLockedOut] = useState(false);
  const [records, setRecords] = useState<VaultItemRecord[]>([]);
  const [secrets, setSecrets] = useState<Record<string, VaultSecretPayload>>({});
  const [entries, setEntries] = useState<QuickOtpEntry[]>([]);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [tick, setTick] = useState(() => Date.now());

  const wipeMemory = useCallback(() => {
    setRecords([]);
    setSecrets({});
    setEntries([]);
    setCopiedId(null);
  }, []);

  const loadTokens = useCallback(async () => {
    if (vault && !hasSessionDek()) {
      setLockedOut(true);
      wipeMemory();
      return;
    }
    setLockedOut(false);
    const all = filterByVault(
      await safeDbQuery(() => db.vaultItems.orderBy('updatedAt').reverse().toArray(), [], 'quickOtp.load')
    );
    const otpRecs = all
      .filter((r) => r.kind === 'totp' || r.hasTotp)
      .sort((a, b) => Number(Boolean(b.favorite)) - Number(Boolean(a.favorite)) || b.updatedAt - a.updatedAt)
      .slice(0, 4);

    if (!mountedRef.current) return;
    const decMap: Record<string, VaultSecretPayload> = {};
    let decryptFailed = false;
    for (const r of otpRecs) {
      try {
        const s = await decryptVaultSecret(r.encryptedPayloadB64, r.ivB64);
        if (s.totpSecret) decMap[r.id] = s;
      } catch {
        decryptFailed = true;
      }
    }
    if (!mountedRef.current) return;
    if (otpRecs.length > 0 && Object.keys(decMap).length === 0 && decryptFailed) {
      setLockedOut(true);
      wipeMemory();
      return;
    }
    setRecords(otpRecs.filter((r) => Boolean(decMap[r.id])));
    setSecrets(decMap);
  }, [mountedRef, vault, wipeMemory]);

  useEffect(() => {
    void loadTokens();
  }, [loadTokens]);

  useEffect(() => {
    const onLock = () => {
      setLockedOut(true);
      wipeMemory();
    };
    window.addEventListener('afno:vault-locked', onLock);
    return () => window.removeEventListener('afno:vault-locked', onLock);
  }, [wipeMemory]);

  useEffect(() => {
    if (records.length === 0) return;
    const timer = window.setInterval(() => setTick(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [records.length]);

  useEffect(() => {
    if (records.length === 0) {
      setEntries([]);
      return;
    }
    let cancelled = false;
    void (async () => {
      const next: QuickOtpEntry[] = [];
      for (const rec of records) {
        const sec = secrets[rec.id];
        if (!sec?.totpSecret) continue;
        try {
          if (sec.otpType === 'hotp') {
            const hotp = await generateHotpCode(sec.totpSecret, sec.otpCounter ?? 0, {
              algorithm: sec.otpAlgorithm,
              digits: sec.otpDigits,
            });
            next.push({
              id: rec.id,
              title: rec.title,
              subtitle: sec.otpAccount || rec.subtitle,
              type: 'hotp',
              code: hotp.code,
              counter: hotp.counter,
            });
          } else {
            const totp = await generateTotpCode(sec.totpSecret, tick, {
              algorithm: sec.otpAlgorithm,
              digits: sec.otpDigits,
              period: sec.otpPeriod,
            });
            next.push({
              id: rec.id,
              title: rec.title,
              subtitle: sec.otpAccount || rec.subtitle,
              type: 'totp',
              code: totp.code,
              remainingSec: totp.remainingSec,
              period: totp.period,
            });
          }
        } catch {
          // Skip invalid secret
        }
      }
      if (!cancelled && mountedRef.current) setEntries(next);
    })();
    return () => {
      cancelled = true;
    };
  }, [records, secrets, tick, mountedRef]);

  if (!lockedOut && entries.length === 0) {
    return null;
  }

  if (lockedOut) {
    return (
      <section
        className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border px-3.5 py-2.5 text-xs"
        style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-rail)' }}
      >
        <span className="flex items-center gap-2" style={{ color: 'var(--text-muted)' }}>
          <Lock className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} style={{ color: 'var(--semantic-warn)' }} />
          <span>2FA Authenticator codes are sealed while Vault is locked.</span>
        </span>
        {onOpenAuthenticator && (
          <Button variant="secondary" size="xs" onClick={onOpenAuthenticator}>
            Open Vault
          </Button>
        )}
      </section>
    );
  }

  return (
    <section
      aria-label="Quick 2FA Authenticator codes"
      className="rounded-[8px] border"
      style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-rail)' }}
    >
      <div
        className="flex items-center justify-between border-b px-3.5 py-2"
        style={{ borderColor: 'var(--border-hairline)' }}
      >
        <span className="flex items-center gap-1.5 text-[12px] font-semibold" style={{ color: 'var(--text-primary)' }}>
          <ShieldCheck className="h-3.5 w-3.5" strokeWidth={1.5} style={{ color: 'var(--accent)' }} />
          Authenticator Quick Copy
        </span>
        {onOpenAuthenticator && (
          <button
            type="button"
            onClick={onOpenAuthenticator}
            className="text-[11.5px] font-medium hover:underline"
            style={{ color: 'var(--accent)' }}
          >
            All codes
          </button>
        )}
      </div>
      <div
        className={`grid gap-px ${
          compact ? 'grid-cols-1 sm:grid-cols-2' : 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-4'
        }`}
        style={{ backgroundColor: 'var(--border-hairline)' }}
      >
        {entries.map((entry) => {
          const isWarn = entry.type === 'totp' && (entry.remainingSec ?? 30) <= 6;
          const isCopied = copiedId === entry.id;
          return (
            <button
              key={entry.id}
              type="button"
              onClick={() => {
                void copySensitiveText(entry.code, clearSeconds).then(() => {
                  setCopiedId(entry.id);
                  onNotify(`Copied 2FA code for ${entry.title} (auto-clears in ${clearSeconds}s).`, 'ok');
                  window.setTimeout(() => {
                    if (mountedRef.current) setCopiedId((c) => (c === entry.id ? null : c));
                  }, 1500);
                });
              }}
              className="flex min-h-[54px] items-center justify-between gap-2.5 px-3.5 py-2.5 text-left transition-colors hover:bg-[var(--bg-hover)]"
              style={{ backgroundColor: 'var(--bg-canvas)' }}
              aria-label={`Copy 2FA code for ${entry.title}`}
            >
              <div className="min-w-0 flex-1">
                <p className="truncate text-[12px] font-medium" style={{ color: 'var(--text-primary)' }}>
                  {entry.title}
                </p>
                <p className="truncate text-[10.5px]" style={{ color: 'var(--text-faint)' }}>
                  {entry.subtitle || (entry.type === 'hotp' ? `HOTP #${entry.counter}` : 'TOTP')}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <div className="text-right">
                  <p
                    className="font-mono-tabular text-[15px] font-semibold tracking-[0.04em]"
                    style={{ color: isWarn ? 'var(--semantic-warn)' : 'var(--text-primary)' }}
                  >
                    {formatOtpCode(entry.code)}
                  </p>
                  <p
                    className="font-mono-tabular text-[10px]"
                    style={{ color: isWarn ? 'var(--semantic-warn)' : 'var(--text-faint)' }}
                  >
                    {entry.type === 'hotp' ? `#${entry.counter}` : `${entry.remainingSec}s`}
                  </p>
                </div>
                <span
                  className="flex h-7 w-7 items-center justify-center rounded-[6px] border"
                  style={{
                    borderColor: 'var(--border-hairline)',
                    backgroundColor: 'var(--bg-rail)',
                    color: isCopied ? 'var(--semantic-ok)' : 'var(--text-muted)',
                  }}
                >
                  {isCopied ? (
                    <Check className="h-3.5 w-3.5" strokeWidth={1.75} />
                  ) : entry.type === 'hotp' ? (
                    <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.5} />
                  ) : (
                    <Copy className="h-3.5 w-3.5" strokeWidth={1.5} />
                  )}
                </span>
              </div>
            </button>
          );
        })}
      </div>
    </section>
  );
};

export { KeyRound };
