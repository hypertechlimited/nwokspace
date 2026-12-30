import React, { useCallback, useEffect, useState } from 'react';
import {
  ArrowUpRight,
  Check,
  Copy,
  Globe,
  Plus,
  RefreshCw,
  Shield,
  Trash2,
} from 'lucide-react';
import { db, formatRelativeTime } from '../../core/db';
import { toSafeErrorMessage } from '../../core/safeError';
import { filterByVault, getActiveVaultId } from '../../core/vaultScope';
import { randomId } from '../../core/crypto';
import {
  LOCAL_DOMAIN,
  PLATFORM_DOMAIN,
  checkHandleAvailability,
  claimServerHandle,
  formatCleanHandle,
  generateDisposableAlias,
  inferIdentityTier,
  isValidDomainName,
  parseAndValidateHandle,
  verifyCustomDomainOnServer,
  type HandleCheckResult,
} from '../../core/hybridIdentity';
import { bytesToB64 } from '../../core/crypto';
import { toggleHandleDiscoverability } from '../../core/directoryLookup';
import { solvePowOffThread } from '../../core/workerClient';
import type {
  CustomDomainRecord,
  DnsRecordStatus,
  HarnessPrefs,
  IdentityAliasRecord,
  VaultRecord,
} from '../../core/types';
import {
  Button,
  FieldLabel,
  IconButton,
  Input,
  MetaLine,
  SurfaceCard,
} from '../../components/ui/primitives';

interface HybridIdentityPanelProps {
  vault: VaultRecord | null;
  defaultDomain: string;
  powDifficulty?: number;
  byoServer?: HarnessPrefs['byoServer'];
  onVaultUpdated?: (vault: VaultRecord) => void;
  onNotify: (msg: string, tone?: 'neutral' | 'ok' | 'warn' | 'err') => void;
}

const DNS_STATUS_META: Record<DnsRecordStatus, { label: string; color: string }> = {
  verified: { label: 'Verified', color: 'var(--semantic-ok)' },
  missing: { label: 'Missing', color: 'var(--semantic-warn)' },
  mismatch: { label: 'Mismatch', color: 'var(--semantic-err)' },
  timeout: { label: 'Timeout', color: 'var(--semantic-warn)' },
  unchecked: { label: 'Unchecked', color: 'var(--text-faint)' },
};

export const HybridIdentityPanel: React.FC<HybridIdentityPanelProps> = ({
  vault,
  defaultDomain,
  powDifficulty = 4,
  byoServer,
  onVaultUpdated,
  onNotify,
}) => {
  const activeDomain = vault?.domain || defaultDomain || PLATFORM_DOMAIN;
  const currentTier = vault?.identityTier ?? inferIdentityTier(vault?.domain);
  const cleanPrimary = vault?.handle ? formatCleanHandle(vault.handle) : `demo@${LOCAL_DOMAIN}`;

  const [aliases, setAliases] = useState<IdentityAliasRecord[]>([]);
  const [domains, setDomains] = useState<CustomDomainRecord[]>([]);

  // Upgrade local handle -> server-claimed afno.me
  const [upgradeUser, setUpgradeUser] = useState(
    vault?.username && vault.username !== 'demo' ? vault.username : ''
  );
  const [upgradeCheck, setUpgradeCheck] = useState<HandleCheckResult | null>(null);
  const [checkingUpgrade, setCheckingUpgrade] = useState(false);
  const [claimingUpgrade, setClaimingUpgrade] = useState(false);
  const [upgradeError, setUpgradeError] = useState('');

  // Live Handle Tester
  const [testInput, setTestInput] = useState('kiran.thapa+bills');
  const [testDomain, setTestDomain] = useState(PLATFORM_DOMAIN);
  const testResult = parseAndValidateHandle(testInput, testDomain, { allowDemo: false });

  // Create Alias form
  const [aliasPrefix, setAliasPrefix] = useState('');
  const [aliasLabel, setAliasLabel] = useState('');
  const [aliasKind, setAliasKind] = useState<'disposable' | 'short_vip' | 'linked'>('disposable');
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // Add BYOD Custom Domain form
  const [newDomainInput, setNewDomainInput] = useState('');
  const [newDomainError, setNewDomainError] = useState('');
  const [verifyingDomainId, setVerifyingDomainId] = useState<string | null>(null);
  const [togglingDiscoverable, setTogglingDiscoverable] = useState(false);

  const serverBaseUrl = byoServer?.enabled ? byoServer.baseUrl : undefined;
  const serverToken = byoServer?.enabled ? byoServer.apiToken : undefined;

  const refresh = useCallback(async () => {
    const [aliasRows, domainRows] = await Promise.all([
      db.aliases.orderBy('createdAt').reverse().toArray(),
      db.customDomains.orderBy('createdAt').reverse().toArray(),
    ]);
    setAliases(filterByVault(aliasRows));
    setDomains(filterByVault(domainRows));
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    const trimmed = upgradeUser.trim();
    if (!vault || !trimmed || currentTier !== 'local') {
      setUpgradeCheck(null);
      return;
    }
    const parsed = parseAndValidateHandle(trimmed, PLATFORM_DOMAIN, { allowDemo: false });
    if (!parsed.ok) {
      setUpgradeCheck({
        available: false,
        canonical: parsed.canonical,
        domain: parsed.domain,
        handle: `${parsed.display}@${parsed.domain}`,
        reason: parsed.reason,
      });
      return;
    }
    let cancelled = false;
    setCheckingUpgrade(true);
    const timer = window.setTimeout(() => {
      void checkHandleAvailability(parsed.display, PLATFORM_DOMAIN, {
        baseUrl: serverBaseUrl,
        apiToken: serverToken,
        fingerprint: vault.fingerprint,
      }).then((res) => {
        if (!cancelled) {
          setUpgradeCheck(res);
          setCheckingUpgrade(false);
        }
      });
    }, 300);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [upgradeUser, vault, currentTier, serverBaseUrl, serverToken]);

  const handleCopy = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      onNotify(`Copied ${text}`, 'ok');
      window.setTimeout(() => setCopiedId(null), 1800);
    } catch {
      onNotify('Clipboard unavailable — select and copy manually.', 'warn');
    }
  };

  const handleClaimUpgrade = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!vault) return;
    setUpgradeError('');
    const parsed = parseAndValidateHandle(upgradeUser, PLATFORM_DOMAIN, { allowDemo: false });
    if (!parsed.ok) {
      setUpgradeError(parsed.reason || 'Choose a valid handle for afno.me.');
      return;
    }
    setClaimingUpgrade(true);
    try {
      const fullHandle = `${parsed.display}@${PLATFORM_DOMAIN}`;
      const availability = await checkHandleAvailability(parsed.display, PLATFORM_DOMAIN, {
        baseUrl: serverBaseUrl,
        apiToken: serverToken,
        fingerprint: vault.fingerprint,
      });
      setUpgradeCheck(availability);
      if (!availability.available && !availability.claimedBySameKey) {
        setUpgradeError(availability.reason || 'That handle is already claimed.');
        return;
      }

      const pow = await solvePowOffThread(fullHandle, powDifficulty);
      const claim = await claimServerHandle({
        username: parsed.display,
        domain: PLATFORM_DOMAIN,
        keySuite: vault.keySuite,
        signingPrivateKey: vault.signingKeyPair.privateKey,
        signingPublicJwk: vault.signingPublicJwk,
        fingerprint: vault.fingerprint,
        powNonce: pow.nonce,
        powHash: pow.hash,
        powDifficulty,
        baseUrl: serverBaseUrl,
        apiToken: serverToken,
      });

      if (!claim.ok) {
        setUpgradeError(claim.error || 'Server rejected handle claim.');
        return;
      }

      const updated: VaultRecord = {
        ...vault,
        handle: fullHandle,
        username: parsed.display,
        domain: PLATFORM_DOMAIN,
        powNonce: pow.nonce,
        powHash: pow.hash,
        powDifficulty,
        identityTier: 'platform',
        claimedAt: claim.claimedAt ?? Date.now(),
      };
      await db.vault.put(updated);
      onVaultUpdated?.(updated);
      onNotify(`Upgraded identity to ${fullHandle}. Your vault data stays intact.`, 'ok');
    } catch (err) {
      setUpgradeError(toSafeErrorMessage(err, 'Could not complete handle upgrade.', 'identity.upgrade'));
    } finally {
      setClaimingUpgrade(false);
    }
  };

  const handleUseVerifiedDomainAsPrimary = async (dom: CustomDomainRecord) => {
    if (!vault || !dom.verified) return;
    const localPart = (vault.username && vault.username !== 'demo' ? vault.username : 'hello').toLowerCase();
    const newHandle = `${localPart}@${dom.domain}`;
    const updated: VaultRecord = {
      ...vault,
      handle: newHandle,
      username: localPart,
      domain: dom.domain,
      identityTier: 'custom',
      claimedAt: dom.serverVerifiedAt ?? Date.now(),
    };
    await db.vault.put(updated);
    onVaultUpdated?.(updated);
    onNotify(`Primary handle switched to ${newHandle}.`, 'ok');
  };

  const handleToggleDiscoverable = async () => {
    if (!vault || togglingDiscoverable || currentTier === 'local') return;
    const next = !vault.discoverable;
    setTogglingDiscoverable(true);
    try {
      const cleanHandle = formatCleanHandle(vault.handle);
      const timestamp = Date.now();
      const canonicalMsg = [
        'afno-discoverability-v1',
        cleanHandle,
        vault.domain || PLATFORM_DOMAIN,
        vault.fingerprint.trim().toUpperCase(),
        next ? '1' : '0',
        String(timestamp),
      ].join('|');
      const encoded = new TextEncoder().encode(canonicalMsg);
      const sigBuf =
        vault.keySuite === 'ed25519-x25519'
          ? await crypto.subtle.sign({ name: 'Ed25519' }, vault.signingKeyPair.privateKey, encoded)
          : await crypto.subtle.sign(
              { name: 'ECDSA', hash: 'SHA-256' },
              vault.signingKeyPair.privateKey,
              encoded
            );
      const res = await toggleHandleDiscoverability({
        handle: cleanHandle,
        domain: vault.domain || PLATFORM_DOMAIN,
        fingerprint: vault.fingerprint,
        discoverable: next,
        signingPublicJwk: vault.signingPublicJwk,
        exchangePublicJwk: vault.exchangePublicJwk,
        signatureB64: bytesToB64(new Uint8Array(sigBuf)),
        timestamp,
        keySuite: vault.keySuite,
        byoServer,
      });
      if (!res.ok) {
        onNotify(res.error || 'Claim your handle on the server before changing discoverability.', 'warn');
        return;
      }
      const updated: VaultRecord = { ...vault, discoverable: next };
      await db.vault.put(updated);
      onVaultUpdated?.(updated);
      onNotify(
        next
          ? 'Exact-match username lookup enabled for this handle.'
          : 'Handle hidden from public username lookup.',
        'ok'
      );
    } catch (err) {
      onNotify(toSafeErrorMessage(err, 'Could not update discoverability.', 'identity.discoverability'), 'err');
    } finally {
      setTogglingDiscoverable(false);
    }
  };

  const handleCreateAlias = async (e: React.FormEvent) => {
    e.preventDefault();
    const domain = activeDomain === LOCAL_DOMAIN ? PLATFORM_DOMAIN : activeDomain;
    const rawHandle =
      aliasKind === 'disposable'
        ? generateDisposableAlias(aliasPrefix || 'shop')
        : aliasPrefix.trim();

    const parsed = parseAndValidateHandle(rawHandle, domain, {
      allowShortVip: aliasKind === 'short_vip',
    });
    if (!parsed.ok) {
      onNotify(parsed.reason || 'Invalid alias handle.', 'warn');
      return;
    }

    const collision = aliases.find(
      (a) => a.canonicalAlias === parsed.canonical && a.domain === parsed.domain
    );
    if (collision) {
      onNotify(`Canonical handle "${parsed.canonical}" is already locked on ${parsed.domain}.`, 'warn');
      return;
    }

    const rec: IdentityAliasRecord = {
      id: `alias-${randomId(8)}`,
      aliasHandle: parsed.display,
      canonicalAlias: parsed.canonical,
      domain: parsed.domain,
      kind: aliasKind,
      label: aliasLabel.trim() || (aliasKind === 'disposable' ? 'Anti-spam alias' : 'Linked handle'),
      active: true,
      blockedCount: 0,
      createdAt: Date.now(),
      vaultId: getActiveVaultId(),
    };
    await db.aliases.put(rec);
    setAliasPrefix('');
    setAliasLabel('');
    await refresh();
    onNotify(`Created ${rec.aliasHandle}@${rec.domain}`, 'ok');
  };

  const handleToggleAlias = async (alias: IdentityAliasRecord) => {
    const nextActive = !alias.active;
    await db.aliases.update(alias.id, { active: nextActive });
    await refresh();
    onNotify(
      nextActive
        ? `Re-enabled ${alias.aliasHandle}@${alias.domain}`
        : `Killed ${alias.aliasHandle}@${alias.domain} — future mail returns 550 Rejected`,
      nextActive ? 'ok' : 'neutral'
    );
  };

  const handleDeleteAlias = async (alias: IdentityAliasRecord) => {
    await db.aliases.delete(alias.id);
    await refresh();
    onNotify(`Removed alias ${alias.aliasHandle}@${alias.domain}`, 'neutral');
  };

  const handleAddDomain = async (e: React.FormEvent) => {
    e.preventDefault();
    setNewDomainError('');
    const d = newDomainInput.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    if (!isValidDomainName(d)) {
      setNewDomainError('Enter a valid domain such as naumakirana.com or shop.com.np.');
      return;
    }
    if (d === PLATFORM_DOMAIN || d === LOCAL_DOMAIN) {
      setNewDomainError(`${d} is a system domain and cannot be added as a custom domain.`);
      return;
    }
    if (domains.some((item) => item.domain === d)) {
      setNewDomainError(`${d} is already added.`);
      return;
    }
    const rec: CustomDomainRecord = {
      id: `dom-${randomId(8)}`,
      domain: d,
      verified: false,
      verifyToken: `afno-verify=${randomId(10)}`,
      primaryHandle: `hello@${d}`,
      dnsConfirmed: { txt: false, cname: false, mx: false, wellKnown: false },
      verifyStatus: { txt: 'unchecked', cname: 'unchecked', mx: 'unchecked', wellKnown: 'unchecked' },
      createdAt: Date.now(),
      vaultId: getActiveVaultId(),
    };
    await db.customDomains.put(rec);
    setNewDomainInput('');
    await refresh();
    onNotify(`Added ${d} — publish DNS records and click Verify DNS Now.`, 'ok');
  };

  const handleVerifyDomain = async (dom: CustomDomainRecord) => {
    setVerifyingDomainId(dom.id);
    try {
      const res = await verifyCustomDomainOnServer({
        domain: dom.domain,
        verifyToken: dom.verifyToken,
        expectedTarget: PLATFORM_DOMAIN,
        baseUrl: serverBaseUrl,
        apiToken: serverToken,
      });
      await db.customDomains.update(dom.id, {
        verified: res.verified,
        verifyStatus: res.records,
        dnsConfirmed: {
          txt: res.records.txt === 'verified',
          cname: res.records.cname === 'verified',
          mx: res.records.mx === 'verified',
          wellKnown: res.records.wellKnown === 'verified',
        },
        serverVerifiedAt: res.checkedAt,
        lastVerifyMessage: res.message,
      });
      await refresh();
      onNotify(
        res.verified ? `${dom.domain} verified via server DNS.` : res.message,
        res.verified ? 'ok' : res.ok ? 'warn' : 'err'
      );
    } finally {
      setVerifyingDomainId(null);
    }
  };

  const handleDeleteDomain = async (dom: CustomDomainRecord) => {
    await db.customDomains.delete(dom.id);
    await refresh();
    onNotify(`Removed custom domain ${dom.domain}`, 'neutral');
  };

  const tierLabel =
    currentTier === 'local'
      ? `Local offline (${LOCAL_DOMAIN})`
      : currentTier === 'platform'
        ? vault?.claimedAt
          ? 'Claimed on afno.me'
          : 'Unclaimed afno.me (local)'
        : 'Custom domain';

  return (
    <div className="space-y-6">
      {/* Role & Primary Identity Summary */}
      <SurfaceCard className="p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <p className="text-[11px] font-medium" style={{ color: 'var(--text-faint)' }}>
              Primary account scope
            </p>
            <p className="font-mono-tabular mt-1 text-[14px] font-semibold">
              {cleanPrimary}
            </p>
            <MetaLine
              className="mt-1"
              items={[
                tierLabel,
                vault?.role === 'platform_admin' ? 'Platform operator' : 'Workspace owner (user)',
                'Composite (canonical_handle, domain) uniqueness',
              ]}
            />
          </div>
          <div className="flex items-center gap-1.5 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
            <Shield className="h-3.5 w-3.5" strokeWidth={1.5} style={{ color: 'var(--accent)' }} />
            <span>Role isolated from short handles</span>
          </div>
        </div>
        <p className="mt-3 text-[12px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
          Offline workspaces stay private under <span className="font-mono-tabular">{LOCAL_DOMAIN}</span>. Claim a global handle on{' '}
          <span className="font-mono-tabular">{PLATFORM_DOMAIN}</span> or verify your own domain (e.g.{' '}
          <span className="font-mono-tabular">hello@naumakirana.com</span>) anytime without losing local data.
        </p>
        {vault && currentTier !== 'local' && (
          <div
            className="mt-3.5 flex flex-wrap items-center justify-between gap-3 border-t pt-3"
            style={{ borderColor: 'var(--border-hairline)' }}
          >
            <div className="min-w-0">
              <p className="text-[12px] font-medium" style={{ color: 'var(--text-primary)' }}>
                Directory discoverability
              </p>
              <p className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                Opt-in exact-match lookup only (WebFinger &amp; NIP-05). Never listed in bulk.
              </p>
            </div>
            <Button
              size="sm"
              variant={vault.discoverable ? 'accent' : 'secondary'}
              disabled={togglingDiscoverable}
              onClick={() => void handleToggleDiscoverable()}
            >
              {togglingDiscoverable
                ? 'Saving…'
                : vault.discoverable
                  ? 'Discoverable'
                  : 'Private (Off)'}
            </Button>
          </div>
        )}
      </SurfaceCard>

      {/* Upgrade Local Handle -> Server-Backed afno.me */}
      {vault && currentTier === 'local' && (
        <SurfaceCard className="p-4">
          <div className="mb-3">
            <h3 className="flex items-center gap-2 text-[13.5px] font-semibold tracking-[-0.015em]">
              <ArrowUpRight className="h-4 w-4" strokeWidth={1.5} style={{ color: 'var(--accent)' }} />
              <span>Upgrade local handle to {PLATFORM_DOMAIN}</span>
            </h3>
            <p className="mt-0.5 text-[12px]" style={{ color: 'var(--text-muted)' }}>
              Keep your existing keypair, Self & Work vaults, and encrypted files while claiming a unique server-verified handle.
            </p>
          </div>
          <form onSubmit={(e) => void handleClaimUpgrade(e)} className="flex flex-wrap items-end gap-2.5">
            <div className="min-w-0 w-full sm:min-w-[220px] sm:flex-1">
              <FieldLabel label={`Desired handle (@${PLATFORM_DOMAIN})`}>
                <Input
                  mono
                  value={upgradeUser}
                  onChange={(e) => setUpgradeUser(e.target.value)}
                  placeholder="yourname"
                />
              </FieldLabel>
            </div>
            <Button
              type="submit"
              variant="accent"
              size="md"
              className="h-[34px]"
              disabled={claimingUpgrade || checkingUpgrade || !upgradeUser.trim()}
            >
              {claimingUpgrade ? 'Claiming…' : `Claim @${PLATFORM_DOMAIN}`}
            </Button>
          </form>
          {upgradeCheck && (
            <p
              className="mt-2 text-[11.5px]"
              style={{
                color: upgradeCheck.available
                  ? upgradeCheck.offlineFallback
                    ? 'var(--text-muted)'
                    : 'var(--semantic-ok)'
                  : 'var(--semantic-warn)',
              }}
            >
              {checkingUpgrade
                ? 'Checking registry…'
                : upgradeCheck.available
                  ? upgradeCheck.offlineFallback
                    ? 'Looks valid locally — connect to the server to finalize claim.'
                    : `${upgradeCheck.handle} is available to claim.`
                  : upgradeCheck.reason || `${upgradeCheck.handle} is unavailable.`}
            </p>
          )}
          {upgradeError && (
            <p className="mt-1.5 text-[11.5px]" style={{ color: 'var(--semantic-err)' }}>
              {upgradeError}
            </p>
          )}
        </SurfaceCard>
      )}

      {/* Live Hybrid Handle & Dot Logic Tester */}
      <SurfaceCard className="p-4">
        <div className="mb-3">
          <h3 className="text-[13.5px] font-semibold tracking-[-0.015em]">
            Hybrid handle and dot-collision tester
          </h3>
          <p className="mt-0.5 text-[12px]" style={{ color: 'var(--text-muted)' }}>
            Test dot stripping, reserved words, short handle rules, and plus-tag extraction live.
          </p>
        </div>

        <div className="grid gap-3 sm:grid-cols-[1fr_200px]">
          <FieldLabel label="Handle input">
            <Input
              mono
              value={testInput}
              onChange={(e) => setTestInput(e.target.value)}
              placeholder="kiran.thapa+bills, a.d.m.i.n, nkp"
            />
          </FieldLabel>
          <FieldLabel label="Target domain">
            <Input
              mono
              value={testDomain}
              onChange={(e) => setTestDomain(e.target.value)}
              placeholder={PLATFORM_DOMAIN}
            />
          </FieldLabel>
        </div>

        <div
          className="mt-3 rounded-[6px] border px-3 py-2.5 text-[12px]"
          style={{
            borderColor: testResult.ok ? 'var(--border-strong)' : 'var(--semantic-warn)',
            backgroundColor: 'var(--bg-rail)',
          }}
        >
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span
              className="font-medium"
              style={{ color: testResult.ok ? 'var(--semantic-ok)' : 'var(--semantic-warn)' }}
            >
              {testResult.ok ? 'Available' : 'Blocked'}
            </span>
            <span aria-hidden="true" style={{ color: 'var(--text-faint)' }}>·</span>
            <span className="font-mono-tabular">
              {testResult.display || '—'}@{testResult.domain}
            </span>
            <span aria-hidden="true" style={{ color: 'var(--text-faint)' }}>·</span>
            <span style={{ color: 'var(--text-muted)' }}>
              Canonical lock:{' '}
              <span className="font-mono-tabular" style={{ color: 'var(--text-primary)' }}>
                {testResult.canonical || '—'}
              </span>
            </span>
            {testResult.tag && (
              <>
                <span aria-hidden="true" style={{ color: 'var(--text-faint)' }}>·</span>
                <span className="font-mono-tabular" style={{ color: 'var(--accent)' }}>
                  +{testResult.tag}
                </span>
              </>
            )}
          </div>
          {!testResult.ok && testResult.reason && (
            <p className="mt-1.5 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
              {testResult.reason}
            </p>
          )}
        </div>
      </SurfaceCard>

      {/* Disposable Kill-Switch & Linked Short Handles */}
      <SurfaceCard className="p-4">
        <div className="mb-3">
          <h3 className="text-[13.5px] font-semibold tracking-[-0.015em]">
            Aliases and short handles
          </h3>
          <p className="mt-0.5 text-[12px]" style={{ color: 'var(--text-muted)' }}>
            Create one-click kill-switch aliases for untrusted signups or link a verified short business handle.
          </p>
        </div>

        <form onSubmit={(e) => void handleCreateAlias(e)} className="grid gap-2.5 sm:grid-cols-[140px_1fr_1fr_auto] sm:items-end">
          <FieldLabel label="Type">
            <select
              value={aliasKind}
              onChange={(e) => setAliasKind(e.target.value as 'disposable' | 'short_vip' | 'linked')}
              className="h-[34px] w-full rounded-[6px] border px-2.5 text-[12.5px]"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                borderColor: 'var(--border-hairline)',
                color: 'var(--text-primary)',
              }}
            >
              <option value="disposable">Disposable</option>
              <option value="short_vip">Short VIP (2–3)</option>
              <option value="linked">Linked handle</option>
            </select>
          </FieldLabel>
          <FieldLabel label={aliasKind === 'disposable' ? 'Prefix' : 'Handle'}>
            <Input
              mono
              value={aliasPrefix}
              onChange={(e) => setAliasPrefix(e.target.value)}
              placeholder={aliasKind === 'disposable' ? 'amazon' : aliasKind === 'short_vip' ? 'nkp' : 'namunakiranapasal'}
            />
          </FieldLabel>
          <FieldLabel label="Note / source">
            <Input
              value={aliasLabel}
              onChange={(e) => setAliasLabel(e.target.value)}
              placeholder="e.g. Shopping receipts"
            />
          </FieldLabel>
          <Button type="submit" variant="primary" size="md" className="h-[34px]">
            <Plus className="h-3.5 w-3.5" strokeWidth={1.5} />
            Add
          </Button>
        </form>

        <div className="mt-4 divide-y border-t" style={{ borderColor: 'var(--border-hairline)' }}>
          {aliases.length === 0 ? (
            <p className="py-5 text-center text-[12px]" style={{ color: 'var(--text-muted)' }}>
              No aliases yet. Create a disposable alias above to isolate signups from spam.
            </p>
          ) : (
            aliases.map((alias) => {
              const full = `${alias.aliasHandle}@${alias.domain}`;
              return (
                <div
                  key={alias.id}
                  className="flex flex-wrap items-center justify-between gap-2 py-2.5"
                  style={{ borderColor: 'var(--border-hairline)' }}
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`font-mono-tabular text-[12.5px] font-medium ${
                          alias.active ? '' : 'line-through opacity-60'
                        }`}
                      >
                        {full}
                      </span>
                      <span className="text-[11px]" style={{ color: alias.active ? 'var(--semantic-ok)' : 'var(--semantic-warn)' }}>
                        {alias.active ? 'Active' : 'Killed'}
                      </span>
                    </div>
                    <MetaLine
                      className="mt-0.5"
                      items={[
                        alias.kind === 'short_vip'
                          ? 'Short VIP'
                          : alias.kind === 'linked'
                            ? 'Linked'
                            : 'Disposable',
                        alias.label,
                        `Canonical: ${alias.canonicalAlias}`,
                      ]}
                    />
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Button
                      size="xs"
                      variant="secondary"
                      onClick={() => void handleToggleAlias(alias)}
                    >
                      {alias.active ? 'Kill' : 'Restore'}
                    </Button>
                    <IconButton
                      size="xs"
                      aria-label={`Copy ${full}`}
                      onClick={() => void handleCopy(alias.id, full)}
                    >
                      {copiedId === alias.id ? (
                        <Check className="h-3.5 w-3.5" strokeWidth={1.5} />
                      ) : (
                        <Copy className="h-3.5 w-3.5" strokeWidth={1.5} />
                      )}
                    </IconButton>
                    <IconButton
                      size="xs"
                      aria-label={`Delete ${full}`}
                      onClick={() => void handleDeleteAlias(alias)}
                    >
                      <Trash2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                    </IconButton>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </SurfaceCard>

      {/* Bring Your Own Domain (BYOD) with real DNS verifier */}
      <SurfaceCard className="p-4">
        <div className="mb-3">
          <h3 className="flex items-center gap-2 text-[13.5px] font-semibold tracking-[-0.015em]">
            <Globe className="h-4 w-4" strokeWidth={1.5} style={{ color: 'var(--text-muted)' }} />
            <span>Custom domains</span>
          </h3>
          <p className="mt-0.5 text-[12px]" style={{ color: 'var(--text-muted)' }}>
            Verify your own domain via live DNS TXT, CNAME, MX, or HTTPS <span className="font-mono-tabular">.well-known</span> lookup.
          </p>
        </div>

        <form onSubmit={(e) => void handleAddDomain(e)} className="flex flex-wrap items-end gap-2.5">
          <div className="min-w-0 w-full sm:min-w-[220px] sm:flex-1">
            <FieldLabel label="Domain hostname">
              <Input
                mono
                value={newDomainInput}
                onChange={(e) => setNewDomainInput(e.target.value)}
                placeholder="naumakirana.com"
              />
            </FieldLabel>
          </div>
          <Button type="submit" variant="primary" size="md" className="h-[34px]">
            Add domain
          </Button>
        </form>
        {newDomainError && (
          <p className="mt-2 text-[11.5px]" style={{ color: 'var(--semantic-warn)' }}>
            {newDomainError}
          </p>
        )}

        <div className="mt-4 space-y-3">
          {domains.map((dom) => {
            const st: {
              txt: DnsRecordStatus;
              cname: DnsRecordStatus;
              mx: DnsRecordStatus;
              wellKnown: DnsRecordStatus;
            } = {
              txt: dom.verifyStatus?.txt ?? (dom.dnsConfirmed.txt ? 'verified' : 'unchecked'),
              cname: dom.verifyStatus?.cname ?? (dom.dnsConfirmed.cname ? 'verified' : 'unchecked'),
              mx: dom.verifyStatus?.mx ?? (dom.dnsConfirmed.mx ? 'verified' : 'unchecked'),
              wellKnown: dom.verifyStatus?.wellKnown ?? (dom.dnsConfirmed.wellKnown ? 'verified' : 'unchecked'),
            };
            const isVerifying = verifyingDomainId === dom.id;
            return (
              <div
                key={dom.id}
                className="rounded-[6px] border p-3.5"
                style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-rail)' }}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <span className="font-mono-tabular text-[13px] font-semibold">{dom.domain}</span>
                    <span className="mx-2" style={{ color: 'var(--text-faint)' }}>·</span>
                    <span
                      className="text-[11.5px] font-medium"
                      style={{ color: dom.verified ? 'var(--semantic-ok)' : 'var(--semantic-warn)' }}
                    >
                      {dom.verified ? 'Verified' : 'DNS pending'}
                    </span>
                    {dom.serverVerifiedAt && (
                      <span className="ml-2 font-mono-tabular text-[11px]" style={{ color: 'var(--text-faint)' }}>
                        Checked {formatRelativeTime(dom.serverVerifiedAt)}
                      </span>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {dom.verified && vault && vault.domain !== dom.domain && (
                      <Button
                        size="xs"
                        variant="secondary"
                        onClick={() => void handleUseVerifiedDomainAsPrimary(dom)}
                      >
                        Set as primary
                      </Button>
                    )}
                    <Button
                      size="xs"
                      variant="primary"
                      disabled={isVerifying}
                      onClick={() => void handleVerifyDomain(dom)}
                    >
                      <RefreshCw className={`h-3 w-3 ${isVerifying ? 'animate-spin' : ''}`} strokeWidth={1.5} />
                      {isVerifying ? 'Checking…' : 'Verify DNS Now'}
                    </Button>
                    <IconButton
                      size="xs"
                      aria-label={`Remove ${dom.domain}`}
                      onClick={() => void handleDeleteDomain(dom)}
                    >
                      <Trash2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                    </IconButton>
                  </div>
                </div>

                {dom.lastVerifyMessage && (
                  <p className="mt-2 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                    {dom.lastVerifyMessage}
                  </p>
                )}

                <div className="mt-3 overflow-x-auto">
                  <table className="w-full text-left text-[11.5px]">
                    <thead>
                      <tr className="border-b" style={{ borderColor: 'var(--border-hairline)', color: 'var(--text-faint)' }}>
                        <th className="py-1.5 pr-3 font-medium">Type</th>
                        <th className="py-1.5 pr-3 font-medium">Host / Path</th>
                        <th className="py-1.5 pr-3 font-medium">Expected Value</th>
                        <th className="py-1.5 text-right font-medium">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y font-mono-tabular" style={{ borderColor: 'var(--border-hairline)' }}>
                      <tr>
                        <td className="py-2 pr-3">TXT</td>
                        <td className="py-2 pr-3">_afno-verify</td>
                        <td className="py-2 pr-3">{dom.verifyToken}</td>
                        <td className="py-2 text-right" style={{ color: DNS_STATUS_META[st.txt].color }}>
                          {DNS_STATUS_META[st.txt].label}
                        </td>
                      </tr>
                      <tr>
                        <td className="py-2 pr-3">CNAME</td>
                        <td className="py-2 pr-3">drive</td>
                        <td className="py-2 pr-3">custom.{PLATFORM_DOMAIN}</td>
                        <td className="py-2 text-right" style={{ color: DNS_STATUS_META[st.cname].color }}>
                          {DNS_STATUS_META[st.cname].label}
                        </td>
                      </tr>
                      <tr>
                        <td className="py-2 pr-3">MX</td>
                        <td className="py-2 pr-3">@</td>
                        <td className="py-2 pr-3">mail.{PLATFORM_DOMAIN}</td>
                        <td className="py-2 text-right" style={{ color: DNS_STATUS_META[st.mx].color }}>
                          {DNS_STATUS_META[st.mx].label}
                        </td>
                      </tr>
                      <tr>
                        <td className="py-2 pr-3">HTTPS</td>
                        <td className="py-2 pr-3">/.well-known/afno-identity</td>
                        <td className="py-2 pr-3">{dom.verifyToken}</td>
                        <td className="py-2 text-right" style={{ color: DNS_STATUS_META[st.wellKnown ?? 'unchecked'].color }}>
                          {DNS_STATUS_META[st.wellKnown ?? 'unchecked'].label}
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
                <p className="mt-2 text-[11px]" style={{ color: 'var(--text-faint)' }}>
                  Passkeys remain anchored to {PLATFORM_DOMAIN} for stable cross-subdomain biometric unlocking.
                </p>
              </div>
            );
          })}
        </div>
      </SurfaceCard>
    </div>
  );
};
