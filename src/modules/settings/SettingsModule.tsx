import React, { useEffect, useState } from 'react';
import { Copy, Download, Server } from 'lucide-react';
import { ExternalBridgeGuide } from '../../components/ExternalBridgeGuide';
import { StatusMark } from '../../components/ui/marks';
import {
  Button,
  FieldLabel,
  Input,
  SectionCard,
  SegmentedControl,
  SettingRow,
  Textarea,
} from '../../components/ui/primitives';
import {
  generateByoServerSpecMarkdown,
  testServerHealth,
  validateServerUrl,
} from '../../core/byoServer';
import {
  generateCloudflareD1Schema,
  generateCloudflareWorker,
  generatePortableHtmlBackup,
  generateWranglerToml,
} from '../../core/edgeBlueprint';
import {
  downloadTextFile,
  generateCaddyfile,
  generateDockerCompose,
  generateDockerfile,
  generateSelfHostEnvExample,
  generateSetupScript,
} from '../../core/selfHost';
import type {
  AccentPreset,
  DensityMode,
  FontScale,
  HarnessPrefs,
  RelayStrategy,
  ThemeMode,
} from '../../core/types';
import { DesignSystemSpecimen } from './DesignSystemSpecimen';
import { HealthCheckTab } from './HealthCheckTab';

interface SettingsModuleProps {
  prefs: HarnessPrefs;
  vaultHandle?: string;
  onUpdatePrefs: (patch: Partial<HarnessPrefs>) => void;
  onBreadcrumbChange: (label: string) => void;
  onNotify: (msg: string, tone?: 'neutral' | 'ok' | 'warn' | 'err') => void;
}

const ACCENTS: { id: AccentPreset; label: string; swatch: string }[] = [
  { id: 'indigo', label: 'Indigo', swatch: '#6E77E5' },
  { id: 'slate', label: 'Slate', swatch: '#71717A' },
  { id: 'pine', label: 'Pine', swatch: '#42B37E' },
  { id: 'cobalt', label: 'Cobalt', swatch: '#5692F5' },
  { id: 'copper', label: 'Copper', swatch: '#E08D42' },
];

export const SettingsModule: React.FC<SettingsModuleProps> = ({
  prefs,
  vaultHandle,
  onUpdatePrefs,
  onBreadcrumbChange,
  onNotify,
}) => {
  const [activeTab, setActiveTab] = useState<'preferences' | 'design' | 'health'>('preferences');
  const [relayText, setRelayText] = useState(prefs.customRelays.join('\n'));
  const [turnText, setTurnText] = useState(prefs.turnUrls.join('\n'));
  const [selfHostDomain, setSelfHostDomain] = useState('workspace.example.com');

  // Optional BYO Zero-Knowledge Server API
  const [byoEnabled, setByoEnabled] = useState(Boolean(prefs.byoServer?.enabled));
  const [byoUrl, setByoUrl] = useState(prefs.byoServer?.baseUrl ?? '');
  const [byoToken, setByoToken] = useState(prefs.byoServer?.apiToken ?? '');
  const [byoAutoPull, setByoAutoPull] = useState(Boolean(prefs.byoServer?.autoPullDropbox));
  const [testingByo, setTestingByo] = useState(false);
  const [byoStatus, setByoStatus] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    const label =
      activeTab === 'design'
        ? 'Design System'
        : activeTab === 'health'
          ? 'Health Check'
          : 'Workspace Harness';
    onBreadcrumbChange(label);
  }, [activeTab, onBreadcrumbChange]);

  const handleSaveByoServer = () => {
    if (byoEnabled && byoUrl.trim()) {
      const check = validateServerUrl(byoUrl);
      if (!check.valid) {
        setByoStatus({ ok: false, text: check.error || 'Invalid URL.' });
        return;
      }
      onUpdatePrefs({
        byoServer: {
          enabled: true,
          baseUrl: check.normalized,
          apiToken: byoToken.trim(),
          autoPullDropbox: byoAutoPull,
          lastHealthOkAt: prefs.byoServer?.lastHealthOkAt,
          lastBackupSyncAt: prefs.byoServer?.lastBackupSyncAt,
        },
      });
      setByoStatus({ ok: true, text: check.warning ?? 'Saved BYO Server configuration locally.' });
      onNotify('Saved custom zero-knowledge server settings.', 'ok');
      return;
    }
    onUpdatePrefs({
      byoServer: {
        enabled: false,
        baseUrl: byoUrl.trim(),
        apiToken: byoToken.trim(),
        autoPullDropbox: byoAutoPull,
      },
    });
    setByoStatus(null);
    onNotify('Custom Server API disabled — running pure serverless P2P.', 'neutral');
  };

  const handleTestByoConnection = async () => {
    setTestingByo(true);
    setByoStatus(null);
    try {
      const res = await testServerHealth({
        enabled: true,
        baseUrl: byoUrl,
        apiToken: byoToken,
        autoPullDropbox: byoAutoPull,
      });
      if (res.ok) {
        setByoStatus({
          ok: true,
          text: `Connected (${res.latencyMs}ms) · ${res.service} ${res.version}`,
        });
        const check = validateServerUrl(byoUrl);
        if (check.valid) {
          onUpdatePrefs({
            byoServer: {
              enabled: byoEnabled,
              baseUrl: check.normalized,
              apiToken: byoToken.trim(),
              autoPullDropbox: byoAutoPull,
              lastHealthOkAt: Date.now(),
              lastBackupSyncAt: prefs.byoServer?.lastBackupSyncAt,
            },
          });
        }
      } else {
        setByoStatus({ ok: false, text: res.error || 'Health check failed.' });
      }
    } finally {
      setTestingByo(false);
    }
  };

  const handleSaveNetwork = () => {
    const customRelays = relayText
      .split('\n')
      .map((s) => s.trim())
      .filter((s) => s.startsWith('wss://') || s.startsWith('ws://'));
    const turnUrls = turnText
      .split('\n')
      .map((s) => s.trim())
      .filter((s) => s.startsWith('turn:') || s.startsWith('turns:'));
    onUpdatePrefs({ customRelays, turnUrls });
    onNotify('Updated relay & TURN settings in Dexie.', 'ok');
  };

  return (
    <div className="h-full w-full overflow-y-auto p-6 sm:p-8">
      <div className="mx-auto max-w-3xl space-y-6 nw-animate-in">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <h2 className="text-[19px] font-semibold tracking-[-0.024em]" style={{ color: 'var(--text-primary)' }}>
              {activeTab === 'design'
                ? 'Design System'
                : activeTab === 'health'
                  ? 'Health Check'
                  : 'Settings'}
            </h2>
            <p className="mt-1 text-xs" style={{ color: 'var(--text-muted)' }}>
              {activeTab === 'design'
                ? 'Live tokens, optical type, tactile controls, and custom 1.5px geometric marks.'
                : activeTab === 'health'
                  ? 'Live database diagnostics, storage quotas, native API readiness, and caught runtime errors.'
                  : 'Interface and transport preferences persist locally in IndexedDB with zero tracking.'}
            </p>
          </div>
          <SegmentedControl<'preferences' | 'design' | 'health'>
            ariaLabel="Settings view"
            value={activeTab}
            onChange={setActiveTab}
            options={[
              { value: 'preferences', label: 'Preferences' },
              { value: 'design', label: 'Design System' },
              { value: 'health', label: 'Health Check' },
            ]}
          />
        </div>

        {activeTab === 'design' ? (
          <DesignSystemSpecimen
            theme={prefs.theme}
            accent={prefs.accent}
            onThemeChange={(theme) => onUpdatePrefs({ theme })}
          />
        ) : activeTab === 'health' ? (
          <HealthCheckTab prefs={prefs} onNotify={onNotify} />
        ) : (
          <div className="space-y-6 nw-animate-in">
            {/* Appearance */}
            <SectionCard
              title="Appearance & Rhythm"
              description="Obsidian dark default with full Alabaster light and true OLED parity."
            >
              <SettingRow label="Color theme" description="Switch surface luminance ladder instantly.">
                <SegmentedControl
                  ariaLabel="Color theme"
                  value={prefs.theme}
                  onChange={(theme: ThemeMode) => onUpdatePrefs({ theme })}
                  options={[
                    { value: 'light', label: 'Light' },
                    { value: 'dark', label: 'Dark' },
                    { value: 'oled', label: 'OLED' },
                  ]}
                />
              </SettingRow>

              <SettingRow label="Row density" description="Controls minimum height for list and directory rows.">
                <SegmentedControl
                  ariaLabel="Row density"
                  value={prefs.density}
                  onChange={(density: DensityMode) => onUpdatePrefs({ density })}
                  options={[
                    { value: 'comfortable', label: 'Comfortable · 44px' },
                    { value: 'compact', label: 'Compact · 32px' },
                  ]}
                />
              </SettingRow>

              <SettingRow label="UI font scale" description="Base interface size across rails, menus, and metadata.">
                <SegmentedControl
                  ariaLabel="UI font scale"
                  value={prefs.fontScale}
                  onChange={(fontScale: FontScale) => onUpdatePrefs({ fontScale })}
                  options={[
                    { value: 12, label: <span className="font-mono-tabular">12px</span> },
                    { value: 13, label: <span className="font-mono-tabular">13px</span> },
                    { value: 14, label: <span className="font-mono-tabular">14px</span> },
                  ]}
                />
              </SettingRow>

              <div className="px-5 py-4">
                <p className="text-[13px] font-medium" style={{ color: 'var(--text-primary)' }}>
                  Accent signal
                </p>
                <p className="mt-0.5 text-xs" style={{ color: 'var(--text-muted)' }}>
                  Used sparingly for focus rings, active marks, unread counts, and cryptographic commits.
                </p>
                <div className="mt-3 flex flex-wrap gap-2">
                  {ACCENTS.map((a) => {
                    const active = prefs.accent === a.id;
                    return (
                      <Button
                        key={a.id}
                        variant={active ? 'secondary' : 'ghost'}
                        size="sm"
                        onClick={() => onUpdatePrefs({ accent: a.id })}
                        style={
                          active
                            ? {
                                borderColor: 'var(--border-strong)',
                                backgroundColor: 'var(--accent-subtle)',
                                color: 'var(--text-primary)',
                              }
                            : undefined
                        }
                      >
                        <span
                          className="h-2.5 w-2.5 rounded-[3px]"
                          style={{ backgroundColor: a.swatch }}
                        />
                        {a.label}
                      </Button>
                    );
                  })}
                </div>
              </div>
            </SectionCard>

            {/* Serverless Signaling & Relay Config */}
            <SectionCard
              title="P2P Signaling Strategy"
              description="Switch live between Trystero serverless Nostr relays and MQTT brokers."
              headerRight={
                <SegmentedControl
                  ariaLabel="Signaling strategy"
                  value={prefs.relayStrategy}
                  onChange={(s: RelayStrategy) => {
                    onUpdatePrefs({ relayStrategy: s });
                    onNotify(`Switched signaling strategy to ${s.toUpperCase()}.`, 'ok');
                  }}
                  options={[
                    { value: 'nostr', label: <span className="font-mono-tabular uppercase">Nostr</span> },
                    { value: 'mqtt', label: <span className="font-mono-tabular uppercase">MQTT</span> },
                  ]}
                />
              }
            >
              <div className="grid grid-cols-1 gap-4 px-5 py-4 sm:grid-cols-2">
                <FieldLabel label="Custom relay URLs" hint="one wss:// per line">
                  <Textarea
                    mono
                    rows={3}
                    value={relayText}
                    onChange={(e) => setRelayText(e.target.value)}
                    placeholder="Leave blank for default public relays"
                  />
                </FieldLabel>
                <FieldLabel label="TURN fallback URLs" hint="optional">
                  <Textarea
                    mono
                    rows={3}
                    value={turnText}
                    onChange={(e) => setTurnText(e.target.value)}
                    placeholder="turns:turn.yourdomain.com:5349"
                  />
                </FieldLabel>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5">
                <div className="flex flex-wrap items-center gap-4">
                  <label className="flex items-center gap-2 text-xs">
                    <span style={{ color: 'var(--text-secondary)' }}>Idle lock</span>
                    <select
                      value={prefs.autoLockMinutes}
                      onChange={(e) => onUpdatePrefs({ autoLockMinutes: Number(e.target.value) })}
                      className="nw-input h-[30px] px-2.5 text-xs"
                    >
                      <option value={5}>5 min</option>
                      <option value={15}>15 min</option>
                      <option value={30}>30 min</option>
                      <option value={0}>Off</option>
                    </select>
                  </label>
                  <label className="flex items-center gap-2 text-xs">
                    <span style={{ color: 'var(--text-secondary)' }}>Lock when hidden</span>
                    <select
                      value={prefs.lockOnHiddenSeconds ?? 300}
                      onChange={(e) => onUpdatePrefs({ lockOnHiddenSeconds: Number(e.target.value) })}
                      className="nw-input h-[30px] px-2.5 text-xs"
                    >
                      <option value={1}>Immediately</option>
                      <option value={60}>1 min</option>
                      <option value={300}>5 min</option>
                      <option value={0}>Off</option>
                    </select>
                  </label>
                </div>

                <Button variant="primary" size="sm" onClick={handleSaveNetwork}>
                  Save Transport Settings
                </Button>
              </div>
            </SectionCard>

            {/* Optional Custom Server API */}
            <SectionCard
              title="Custom Server API"
              description="Optional encrypted-relay HTTPS endpoint for offline envelope dropbox and backup sync."
              headerRight={
                <label className="flex shrink-0 cursor-pointer items-center gap-2 text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
                  <input
                    type="checkbox"
                    checked={byoEnabled}
                    onChange={(e) => setByoEnabled(e.target.checked)}
                  />
                  Enable
                </label>
              }
            >
              <div className="space-y-4 px-5 py-4">
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <FieldLabel label="Server base URL" hint="HTTPS">
                    <Input
                      mono
                      value={byoUrl}
                      onChange={(e) => setByoUrl(e.target.value)}
                      placeholder="https://api.yourdomain.com"
                    />
                  </FieldLabel>
                  <FieldLabel label="Bearer API token" hint="local only">
                    <Input
                      mono
                      type="password"
                      value={byoToken}
                      onChange={(e) => setByoToken(e.target.value)}
                      placeholder="Optional secret token"
                    />
                  </FieldLabel>
                </div>

                <label className="flex cursor-pointer items-center gap-2 text-xs" style={{ color: 'var(--text-secondary)' }}>
                  <input
                    type="checkbox"
                    checked={byoAutoPull}
                    onChange={(e) => setByoAutoPull(e.target.checked)}
                  />
                  Automatically check blind dropbox when opening Inbox
                </label>

                {byoStatus && (
                  <p
                    className="flex items-center gap-1.5 text-xs"
                    style={{ color: byoStatus.ok ? 'var(--semantic-ok)' : 'var(--semantic-err)' }}
                  >
                    <StatusMark variant={byoStatus.ok ? 'connected' : 'error'} size={13} />
                    <span>{byoStatus.text}</span>
                  </p>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-3.5">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    void navigator.clipboard.writeText(generateByoServerSpecMarkdown());
                    onNotify('Copied BYO Server API v1 contract to clipboard.', 'ok');
                  }}
                >
                  <Copy className="h-3.5 w-3.5" strokeWidth={1.5} />
                  Copy API Spec
                </Button>
                <div className="flex items-center gap-2">
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={testingByo || !byoUrl.trim()}
                    onClick={() => void handleTestByoConnection()}
                  >
                    <Server className="h-3.5 w-3.5" strokeWidth={1.5} />
                    {testingByo ? 'Testing…' : 'Test Connection'}
                  </Button>
                  <Button variant="primary" size="sm" onClick={handleSaveByoServer}>
                    Save Server API
                  </Button>
                </div>
              </div>
            </SectionCard>

            {/* Self-Hosting Bundle Export */}
            <SectionCard
              title="Self-Hosting Deployment Bundle (SQLite + Docker)"
              description="Export the automated Docker Compose stack for the zero-knowledge Express + SQLite (WAL) + Bearer Token Auth backend with Caddy TLS and optional Coturn TURN relay."
            >
              <div className="flex flex-wrap items-center gap-2 px-4 py-3.5 sm:px-5 sm:py-4">
                <Input
                  mono
                  value={selfHostDomain}
                  onChange={(e) => setSelfHostDomain(e.target.value)}
                  placeholder="sync.example.com"
                  className="min-w-0 w-full sm:min-w-[200px] sm:flex-1"
                />
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => {
                    downloadTextFile(
                      'setup.sh',
                      generateSetupScript(selfHostDomain || 'sync.example.com'),
                      'text/x-shellscript'
                    );
                    onNotify('Downloaded automated setup.sh', 'ok');
                  }}
                >
                  <Download className="h-3.5 w-3.5" strokeWidth={1.5} />
                  setup.sh
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    downloadTextFile(
                      'docker-compose.yml',
                      generateDockerCompose(selfHostDomain || 'sync.example.com'),
                      'text/yaml'
                    );
                    onNotify('Downloaded docker-compose.yml (Express + SQLite + Caddy + Coturn)', 'ok');
                  }}
                >
                  <Download className="h-3.5 w-3.5" strokeWidth={1.5} />
                  docker-compose.yml
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    downloadTextFile('Dockerfile', generateDockerfile(), 'text/plain');
                    onNotify('Downloaded hardened non-root Dockerfile', 'ok');
                  }}
                >
                  <Download className="h-3.5 w-3.5" strokeWidth={1.5} />
                  Dockerfile
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    downloadTextFile(
                      'Caddyfile',
                      generateCaddyfile(selfHostDomain || 'sync.example.com'),
                      'text/plain'
                    );
                    onNotify('Downloaded Caddyfile with strict TLS headers', 'ok');
                  }}
                >
                  <Download className="h-3.5 w-3.5" strokeWidth={1.5} />
                  Caddyfile
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    downloadTextFile(
                      '.env.example',
                      generateSelfHostEnvExample(selfHostDomain || 'sync.example.com'),
                      'text/plain'
                    );
                    onNotify('Downloaded .env.example template', 'ok');
                  }}
                >
                  <Download className="h-3.5 w-3.5" strokeWidth={1.5} />
                  .env.example
                </Button>
              </div>
              <div
                className="border-t px-5 py-3 text-[11.5px] leading-relaxed"
                style={{ borderColor: 'var(--border-hairline)', color: 'var(--text-muted)' }}
              >
                Full runnable bundle (<span className="font-mono-tabular">server.mjs</span>, <span className="font-mono-tabular">docker-compose.yml</span>, <span className="font-mono-tabular">setup.sh</span>, <span className="font-mono-tabular">README.md</span>) is ready in <span className="font-mono-tabular">/self-host</span>. Run <span className="font-mono-tabular">./setup.sh {selfHostDomain || 'sync.example.com'}</span> on any Docker host to generate fresh 256-bit tokens and start SQLite WAL storage.
              </div>
            </SectionCard>

            {/* Portable HTML & Cloudflare Edge Blueprint */}
            <SectionCard
              title="Portable Backup & Cloudflare Edge Blueprint"
              description="Export a standalone offline .html viewer (zero private keys leaked) or download a ready-to-deploy Cloudflare Worker + D1 schema for afno.me."
            >
              <div className="flex flex-wrap items-center gap-2 px-5 py-4">
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => {
                    void generatePortableHtmlBackup(vaultHandle ?? `demo@${prefs.defaultDomain || 'afno.me'}`).then(
                      (html) => {
                        downloadTextFile('afno-portable-backup.html', html, 'text/html');
                        onNotify('Downloaded afno-portable-backup.html (offline viewer, no private keys).', 'ok');
                      }
                    );
                  }}
                >
                  <Download className="h-3.5 w-3.5" strokeWidth={1.5} />
                  Portable Backup (.html)
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    const dom = selfHostDomain || prefs.defaultDomain || 'afno.me';
                    downloadTextFile('worker.js', generateCloudflareWorker(dom, `wss://relay.${dom}`), 'application/javascript');
                    onNotify('Downloaded Cloudflare worker.js', 'ok');
                  }}
                >
                  <Download className="h-3.5 w-3.5" strokeWidth={1.5} />
                  worker.js
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    downloadTextFile('schema.sql', generateCloudflareD1Schema(), 'text/sql');
                    onNotify('Downloaded D1 composite schema.sql', 'ok');
                  }}
                >
                  <Download className="h-3.5 w-3.5" strokeWidth={1.5} />
                  schema.sql
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    const dom = selfHostDomain || prefs.defaultDomain || 'afno.me';
                    downloadTextFile('wrangler.toml', generateWranglerToml(dom), 'text/plain');
                    onNotify('Downloaded wrangler.toml', 'ok');
                  }}
                >
                  <Download className="h-3.5 w-3.5" strokeWidth={1.5} />
                  wrangler.toml
                </Button>
              </div>
            </SectionCard>

            {/* External Email / Calendar Bridge Guide */}
            <SectionCard
              title="External Bridges (IMAP / SMTP / CalDAV)"
              description="Actionable setup guides for connecting standard mail and calendar servers alongside Afno without storing passwords in your browser."
            >
              <div className="px-5 py-4">
                <ExternalBridgeGuide onNotify={onNotify} />
              </div>
            </SectionCard>

            {/* Read-only Security Profile */}
            <SectionCard title="Security Profile">
              <SettingRow label="Key derivation">
                <span className="font-mono-tabular text-xs" style={{ color: 'var(--text-secondary)' }}>
                  Argon2id (19 MiB, t=2) · PBKDF2-SHA256 (600k)
                </span>
              </SettingRow>
              <SettingRow label="Message privacy">
                <span className="font-mono-tabular text-xs" style={{ color: 'var(--text-secondary)' }}>
                  Sealed-Sender v3 · CSPRNG padding
                </span>
              </SettingRow>
              <SettingRow label="Session memory hygiene">
                <span className="font-mono-tabular text-xs" style={{ color: 'var(--text-secondary)' }}>
                  Non-extractable keys · RAM DEK wiped on lock
                </span>
              </SettingRow>
              <SettingRow label="Local CRDT persistence">
                <span className="font-mono-tabular text-xs" style={{ color: 'var(--text-secondary)' }}>
                  Dexie v2 delta log + encrypted .nwdoc.json
                </span>
              </SettingRow>
            </SectionCard>
          </div>
        )}
      </div>
    </div>
  );
};
