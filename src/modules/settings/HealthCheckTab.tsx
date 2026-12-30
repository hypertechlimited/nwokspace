import React, { useCallback, useEffect, useState } from 'react';
import { Copy, Play, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react';
import { StatusMark } from '../../components/ui/marks';
import { Button, SectionCard, SettingRow } from '../../components/ui/primitives';
import { formatBytes, formatRelativeTime, requestPersistentStorage } from '../../core/db';
import {
  probeWebRtcIce,
  runCryptoSelfTests,
  type CryptoTestResult,
  type IceProbeReport,
} from '../../core/diagnostics';
import {
  probeNativeCapabilities,
  type NativeCapabilityItem,
} from '../../core/nativeApis';
import { MODULE_MATURITY_LIST, TIER_LABELS } from '../../core/moduleRegistry';
import {
  clearDiagnostics,
  pruneStaleNonces,
  runWorkspaceHealthCheck,
  useMountedRef,
  type WorkspaceHealthReport,
} from '../../core/safeAsync';
import type { HarnessPrefs } from '../../core/types';

interface HealthCheckTabProps {
  prefs: HarnessPrefs;
  onNotify: (msg: string, tone?: 'neutral' | 'ok' | 'warn' | 'err') => void;
}

export const HealthCheckTab: React.FC<HealthCheckTabProps> = ({ prefs, onNotify }) => {
  const mountedRef = useMountedRef();
  const [report, setReport] = useState<WorkspaceHealthReport | null>(null);
  const [capabilities, setCapabilities] = useState<NativeCapabilityItem[]>([]);
  const [cryptoTests, setCryptoTests] = useState<CryptoTestResult[] | null>(null);
  const [iceProbe, setIceProbe] = useState<IceProbeReport | null>(null);
  const [running, setRunning] = useState(false);
  const [runningCrypto, setRunningCrypto] = useState(false);
  const [runningIce, setRunningIce] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const runScan = useCallback(async () => {
    setRunning(true);
    try {
      const [rep, caps] = await Promise.all([
        runWorkspaceHealthCheck(),
        probeNativeCapabilities(),
      ]);
      if (!mountedRef.current) return;
      setReport(rep);
      setCapabilities(caps);
    } finally {
      if (mountedRef.current) setRunning(false);
    }
  }, [mountedRef]);

  useEffect(() => {
    void runScan();
  }, [runScan]);

  const handleRequestPersist = async () => {
    setBusyAction('persist');
    try {
      const res = await requestPersistentStorage();
      await runScan();
      onNotify(
        res.persisted
          ? 'Persistent storage protection is active.'
          : 'Browser kept best-effort storage in this context.',
        res.persisted ? 'ok' : 'warn'
      );
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handlePruneNonces = async () => {
    setBusyAction('prune');
    try {
      const deleted = await pruneStaleNonces(14);
      await runScan();
      onNotify(
        deleted > 0
          ? `Pruned ${deleted} expired replay nonce${deleted === 1 ? '' : 's'}.`
          : 'No expired replay nonces found.',
        'neutral'
      );
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  return (
    <div className="space-y-6 nw-animate-in">
      {/* Core Runtime & Storage Checks */}
      <SectionCard
        title="Local Workspace Diagnostics"
        description={
          report
            ? `Last checked ${formatRelativeTime(report.checkedAt)} · ${report.dbName} schema v${report.schemaVersion}`
            : 'Inspecting IndexedDB, Web Crypto, storage quotas, and native browser APIs…'
        }
      >
        <SettingRow label="IndexedDB engine" description={report?.dbName ?? 'nwokspace_v2'}>
          <span
            className="inline-flex items-center gap-1.5 font-mono-tabular text-xs font-medium"
            style={{ color: report?.dbOpen ? 'var(--semantic-ok)' : 'var(--semantic-warn)' }}
          >
            <StatusMark variant={report?.dbOpen ? 'verified' : 'queued'} size={13} />
            {report ? (report.dbOpen ? `Open · v${report.schemaVersion}` : 'Closed') : 'Checking…'}
          </span>
        </SettingRow>

        <SettingRow label="Web Crypto & Secure Context">
          <span
            className="inline-flex items-center gap-1.5 font-mono-tabular text-xs font-medium"
            style={{
              color:
                report?.cryptoAvailable && report?.secureContext
                  ? 'var(--semantic-ok)'
                  : 'var(--semantic-warn)',
            }}
          >
            <StatusMark
              variant={report?.cryptoAvailable && report?.secureContext ? 'verified' : 'queued'}
              size={13}
            />
            {report
              ? `${report.cryptoAvailable ? 'SubtleCrypto OK' : 'Unavailable'} · ${
                  report.secureContext ? 'HTTPS' : 'Insecure'
                }`
              : 'Checking…'}
          </span>
        </SettingRow>

        <SettingRow
          label="Storage quota & OPFS"
          description={
            report?.storage.persisted
              ? 'Protected against automatic browser eviction.'
              : 'Best-effort browser storage.'
          }
        >
          <span className="font-mono-tabular text-xs" style={{ color: 'var(--text-secondary)' }}>
            {report
              ? `${formatBytes(report.storage.usageBytes)} / ${formatBytes(report.storage.quotaBytes)} · ${
                  report.storage.opfsAvailable ? 'OPFS' : 'IDB'
                }`
              : 'Checking…'}
          </span>
        </SettingRow>

        <div className="flex flex-wrap items-center justify-end gap-2 px-5 py-3.5">
          <Button
            variant="ghost"
            size="xs"
            onClick={() => {
              const summary = {
                generatedAt: new Date().toISOString(),
                dbOpen: report?.dbOpen,
                schemaVersion: report?.schemaVersion,
                storage: report?.storage,
                relayStrategy: prefs.relayStrategy,
                cryptoTests: cryptoTests?.map((t) => ({ id: t.id, passed: t.passed, durationMs: t.durationMs })),
                iceProbe,
              };
              void navigator.clipboard.writeText(JSON.stringify(summary, null, 2));
              onNotify('Copied zero-secret diagnostic report.', 'ok');
            }}
          >
            <Copy className="h-3.5 w-3.5" strokeWidth={1.5} />
            Copy Report
          </Button>
          <Button
            variant="secondary"
            size="xs"
            disabled={busyAction === 'prune'}
            onClick={() => void handlePruneNonces()}
          >
            Prune Old Nonces{report ? ` (${report.staleNonceCount})` : ''}
          </Button>
          <Button
            variant="secondary"
            size="xs"
            disabled={busyAction === 'persist'}
            onClick={() => void handleRequestPersist()}
          >
            <ShieldCheck className="h-3.5 w-3.5" strokeWidth={1.5} />
            Request Persistence
          </Button>
          <Button
            variant="primary"
            size="xs"
            disabled={running}
            onClick={() => void runScan()}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${running ? 'animate-spin' : ''}`} strokeWidth={1.5} />
            {running ? 'Scanning…' : 'Run Diagnostic Scan'}
          </Button>
        </div>
      </SectionCard>

      {/* Automated Security & Cryptographic Self-Test Suite */}
      <SectionCard
        title="Security & Crypto Self-Test"
        description="Runs live checks for keypairs, AES-256-GCM AAD rejection, Sealed-Sender v3, SHA-256 worker parity, CSPRNG entropy, HTML XSS sanitizer, plaintext localStorage leaks, CSP enforcement, and multi-vault isolation."
      >
        {cryptoTests && (
          <div className="divide-y" style={{ borderColor: 'var(--border-hairline)' }}>
            {cryptoTests.map((t) => (
              <SettingRow key={t.id} label={t.label} description={t.detail}>
                <span
                  className="inline-flex items-center gap-1.5 font-mono-tabular text-xs font-medium whitespace-nowrap"
                  style={{ color: t.passed ? 'var(--semantic-ok)' : 'var(--semantic-err)' }}
                >
                  <StatusMark variant={t.passed ? 'verified' : 'changed'} size={13} />
                  {t.passed ? `PASS · ${t.durationMs}ms` : 'FAIL'}
                </span>
              </SettingRow>
            ))}
          </div>
        )}
        <div className="flex justify-end px-5 py-3">
          <Button
            variant="secondary"
            size="xs"
            disabled={runningCrypto}
            onClick={() => {
              setRunningCrypto(true);
              void runCryptoSelfTests()
                .then((res) => {
                  if (!mountedRef.current) return;
                  setCryptoTests(res);
                  const allOk = res.every((r) => r.passed);
                  onNotify(
                    allOk
                      ? `All ${res.length} security & crypto checks passed.`
                      : 'One or more security checks failed.',
                    allOk ? 'ok' : 'err'
                  );
                })
                .finally(() => {
                  if (mountedRef.current) setRunningCrypto(false);
                });
            }}
          >
            <Play className="h-3 w-3" strokeWidth={1.5} />
            {runningCrypto ? 'Running…' : 'Run Security & Crypto Audit'}
          </Button>
        </div>
      </SectionCard>

      {/* P2P Room & WebRTC ICE Diagnostics */}
      <SectionCard
        title="P2P Room & WebRTC Diagnostics"
        description={`Active signaling strategy: ${prefs.relayStrategy.toUpperCase()} · Probes STUN/TURN ICE candidate gathering and latency.`}
      >
        {iceProbe && (
          <div>
            <SettingRow label="ICE NAT traversal" description={iceProbe.summary}>
              <span
                className="inline-flex items-center gap-1.5 font-mono-tabular text-xs font-medium"
                style={{
                  color:
                    iceProbe.status === 'ok'
                      ? 'var(--semantic-ok)'
                      : iceProbe.status === 'warn'
                        ? 'var(--semantic-warn)'
                        : 'var(--semantic-err)',
                }}
              >
                <StatusMark variant={iceProbe.status === 'ok' ? 'verified' : 'queued'} size={13} />
                {iceProbe.candidatesFound} candidates · {iceProbe.gatherLatencyMs}ms
              </span>
            </SettingRow>
            <SettingRow label="Configured servers">
              <span className="font-mono-tabular text-xs" style={{ color: 'var(--text-secondary)' }}>
                {iceProbe.stunConfigured} STUN · {iceProbe.turnConfigured} TURN
              </span>
            </SettingRow>
          </div>
        )}
        <div className="flex justify-end px-5 py-3">
          <Button
            variant="secondary"
            size="xs"
            disabled={runningIce}
            onClick={() => {
              setRunningIce(true);
              void probeWebRtcIce(prefs)
                .then((res) => {
                  if (!mountedRef.current) return;
                  setIceProbe(res);
                  onNotify(res.summary, res.status === 'ok' ? 'ok' : res.status === 'warn' ? 'warn' : 'err');
                })
                .finally(() => {
                  if (mountedRef.current) setRunningIce(false);
                });
            }}
          >
            <Play className="h-3 w-3" strokeWidth={1.5} />
            {runningIce ? 'Probing ICE…' : 'Probe WebRTC ICE'}
          </Button>
        </div>
      </SectionCard>

      {/* Native Browser API Matrix */}
      <SectionCard
        title="Native Browser API Capabilities"
        description="Live read-only availability and permission status for hardware and direct disk integrations."
      >
        {capabilities.length === 0 ? (
          <div className="px-5 py-4 text-xs" style={{ color: 'var(--text-faint)' }}>
            Probing browser capabilities…
          </div>
        ) : (
          capabilities.map((cap) => (
            <SettingRow key={cap.id} label={cap.label} description={cap.detail}>
              <span
                className="inline-flex items-center gap-1.5 font-mono-tabular text-xs font-medium"
                style={{ color: cap.supported ? 'var(--semantic-ok)' : 'var(--semantic-warn)' }}
              >
                <StatusMark variant={cap.supported ? 'verified' : 'queued'} size={13} />
                {cap.permissionState
                  ? `${cap.supported ? 'Ready' : 'No'} · ${cap.permissionState}`
                  : cap.supported
                    ? 'Available'
                    : 'Fallback'}
              </span>
            </SettingRow>
          ))
        )}
      </SectionCard>

      {/* Dexie Table Row Counts */}
      {report && (
        <SectionCard
          title="Database Tables"
          description="Row counts and query verification across every local IndexedDB store."
        >
          <div className="grid grid-cols-2 divide-y sm:grid-cols-3 sm:divide-x" style={{ borderColor: 'var(--border-hairline)' }}>
            {report.tables.map((t) => (
              <div
                key={t.name}
                className="flex items-center justify-between gap-2 px-4 py-2.5 text-xs"
                style={{ borderColor: 'var(--border-hairline)' }}
              >
                <span className="truncate font-mono-tabular" style={{ color: t.ok ? 'var(--text-secondary)' : 'var(--semantic-err)' }}>
                  {t.name}
                </span>
                <span
                  className="font-mono-tabular shrink-0 font-medium"
                  style={{ color: t.ok ? 'var(--text-primary)' : 'var(--semantic-err)' }}
                >
                  {t.ok ? t.count : 'ERR'}
                </span>
              </div>
            ))}
          </div>
        </SectionCard>
      )}

      {/* Module Maturity & Verification Matrix */}
      <SectionCard
        title="Module Maturity & Verification Status"
        description="Honest quality tiers for all 17 workspace modules. Beta and Lab modules remain visible for exploration and are hardened incrementally toward Core E2E verification."
      >
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr
                className="border-b text-[11px] font-medium"
                style={{ borderColor: 'var(--border-hairline)', color: 'var(--text-faint)' }}
              >
                <th className="px-5 py-2.5">Module</th>
                <th className="px-3 py-2.5">Tier</th>
                <th className="px-3 py-2.5">E2E</th>
                <th className="px-3 py-2.5">Local Storage</th>
                <th className="px-5 py-2.5">Notes</th>
              </tr>
            </thead>
            <tbody className="divide-y" style={{ borderColor: 'var(--border-hairline)' }}>
              {MODULE_MATURITY_LIST.map((mod) => (
                <tr key={mod.id} style={{ borderColor: 'var(--border-hairline)' }}>
                  <td className="whitespace-nowrap px-5 py-2.5 font-medium" style={{ color: 'var(--text-primary)' }}>
                    {mod.label}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2.5">
                    <span
                      className="font-mono-tabular rounded-[4px] border px-1.5 py-0.5 text-[10px] uppercase tracking-[0.04em]"
                      style={{
                        borderColor:
                          mod.tier === 'core' ? 'var(--semantic-ok)' : 'var(--border-hairline)',
                        color:
                          mod.tier === 'core' ? 'var(--semantic-ok)' : 'var(--text-muted)',
                      }}
                    >
                      {TIER_LABELS[mod.tier]}
                    </span>
                  </td>
                  <td
                    className="whitespace-nowrap px-3 py-2.5 font-mono-tabular text-[11px]"
                    style={{
                      color: mod.e2eCovered ? 'var(--semantic-ok)' : 'var(--text-faint)',
                    }}
                  >
                    {mod.e2eCovered ? 'Verified' : 'Pending'}
                  </td>
                  <td
                    className="whitespace-nowrap px-3 py-2.5 font-mono-tabular text-[11px] capitalize"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    {mod.localPersistence}
                  </td>
                  <td className="px-5 py-2.5" style={{ color: 'var(--text-muted)' }}>
                    {mod.notes}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </SectionCard>

      {/* Recent Captured Runtime Errors */}
      <SectionCard
        title="Captured Runtime Errors"
        description="Lightweight in-memory log of caught Dexie or Native API exceptions during this session."
      >
        {!report || report.runtimeErrors.length === 0 ? (
          <div className="px-5 py-4 text-xs" style={{ color: 'var(--text-muted)' }}>
            No caught runtime errors in this session.
          </div>
        ) : (
          <div>
            <div className="divide-y" style={{ borderColor: 'var(--border-hairline)' }}>
              {report.runtimeErrors.map((ev) => (
                <div
                  key={ev.id}
                  className="flex items-start justify-between gap-3 px-5 py-2.5 text-xs"
                  style={{ borderColor: 'var(--border-hairline)' }}
                >
                  <div className="min-w-0">
                    <p className="font-mono-tabular font-medium" style={{ color: 'var(--semantic-err)' }}>
                      {ev.scope}
                    </p>
                    <p className="mt-0.5 break-words" style={{ color: 'var(--text-secondary)' }}>
                      {ev.message}
                    </p>
                  </div>
                  <span className="font-mono-tabular shrink-0 text-[11px]" style={{ color: 'var(--text-faint)' }}>
                    {formatRelativeTime(ev.timestamp)}
                  </span>
                </div>
              ))}
            </div>
            <div className="flex justify-end px-5 py-3">
              <Button
                variant="ghost"
                size="xs"
                onClick={() => {
                  clearDiagnostics();
                  void runScan();
                }}
              >
                <Trash2 className="h-3 w-3" strokeWidth={1.5} />
                Clear Log
              </Button>
            </div>
          </div>
        )}
      </SectionCard>
    </div>
  );
};
