import React, { useMemo, useState } from 'react';
import {
  Blocks,
  Check,
  Copy,
  Plus,
  ShieldCheck,
  Trash2,
  X,
  Zap,
} from 'lucide-react';
import {
  BUILTIN_PLUGINS,
  CAPABILITY_LABELS,
  PLUGIN_SDK_BLUEPRINTS,
  SAMPLE_PLUGIN_MANIFEST_JSON,
  isPluginEnabled,
  validatePluginManifest,
  type PluginCapability,
} from '../core/pluginSdk';
import type { PluginManifest, WorkspaceModule } from '../core/types';
import {
  Button,
  EmptyState,
  IconButton,
  ModalFrame,
  SegmentedControl,
  Textarea,
} from './ui/primitives';

interface PluginsMarketplaceModalProps {
  open: boolean;
  onClose: () => void;
  enabledPlugins: string[];
  customManifests: PluginManifest[];
  onTogglePlugin: (pluginId: string, enable: boolean) => void;
  onAddCustomManifest: (manifest: PluginManifest) => void;
  onRemoveCustomManifest: (pluginId: string) => void;
  onOpenModule: (mod: WorkspaceModule) => void;
  onNotify: (msg: string, tone?: 'neutral' | 'ok' | 'warn' | 'err') => void;
}

type MarketplaceTab = 'all' | 'enabled' | 'sdk';

export const PluginsMarketplaceModal: React.FC<PluginsMarketplaceModalProps> = ({
  open,
  onClose,
  enabledPlugins,
  customManifests,
  onTogglePlugin,
  onAddCustomManifest,
  onRemoveCustomManifest,
  onOpenModule,
  onNotify,
}) => {
  const [tab, setTab] = useState<MarketplaceTab>('all');
  const [showImport, setShowImport] = useState(false);
  const [manifestJson, setManifestJson] = useState('');
  const [manifestError, setManifestError] = useState<string | null>(null);

  const installedList = useMemo(
    () => [...BUILTIN_PLUGINS, ...customManifests],
    [customManifests]
  );

  const visiblePlugins = useMemo(() => {
    if (tab === 'enabled') {
      return installedList.filter((p) => isPluginEnabled(p.id, enabledPlugins));
    }
    if (tab === 'sdk') {
      return PLUGIN_SDK_BLUEPRINTS;
    }
    return [...installedList, ...PLUGIN_SDK_BLUEPRINTS];
  }, [tab, installedList, enabledPlugins]);

  const handleRegisterManifest = () => {
    const res = validatePluginManifest(manifestJson);
    if (!res.ok || !res.manifest) {
      setManifestError(res.error ?? 'Invalid plugin manifest.');
      return;
    }
    if (installedList.some((p) => p.id === res.manifest!.id)) {
      setManifestError(`Plugin "${res.manifest.id}" is already registered.`);
      return;
    }
    onAddCustomManifest(res.manifest);
    setManifestJson('');
    setManifestError(null);
    setShowImport(false);
    setTab('all');
    onNotify(`Registered manifest "${res.manifest.name}" (disabled until reviewed).`, 'ok');
  };

  return (
    <ModalFrame
      open={open}
      onClose={onClose}
      ariaLabel="Afno Plugins Marketplace"
      maxWidthClass="max-w-2xl"
    >
      <div className="flex max-h-[84vh] flex-col">
        <div
          className="flex items-center justify-between gap-3 border-b px-5 py-3.5"
          style={{ borderColor: 'var(--border-hairline)' }}
        >
          <div className="flex items-center gap-2.5">
            <Blocks className="h-4 w-4" strokeWidth={1.5} style={{ color: 'var(--accent)' }} />
            <div>
              <h2 className="text-[14px] font-semibold tracking-[-0.015em]">
                Plugins Marketplace
              </h2>
              <p className="text-[11.5px]" style={{ color: 'var(--text-faint)' }}>
                Optional modules and declarative SDK extensions · zero untrusted code execution
              </p>
            </div>
          </div>
          <IconButton size="xs" onClick={onClose} aria-label="Close plugins marketplace">
            <X className="h-4 w-4" strokeWidth={1.5} />
          </IconButton>
        </div>

        <div
          className="flex flex-wrap items-center justify-between gap-2 border-b px-5 py-2.5"
          style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-rail)' }}
        >
          <SegmentedControl<MarketplaceTab>
            ariaLabel="Filter plugins"
            value={tab}
            onChange={(next) => {
              setTab(next);
              setShowImport(false);
            }}
            options={[
              { value: 'all', label: `All (${installedList.length + PLUGIN_SDK_BLUEPRINTS.length})` },
              {
                value: 'enabled',
                label: `Enabled (${installedList.filter((p) => isPluginEnabled(p.id, enabledPlugins)).length})`,
              },
              { value: 'sdk', label: 'SDK Blueprints' },
            ]}
          />
          <Button
            variant="secondary"
            size="xs"
            onClick={() => {
              setShowImport((v) => !v);
              setManifestError(null);
            }}
          >
            <Plus className="h-3 w-3" strokeWidth={1.5} />
            Import Manifest
          </Button>
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          {showImport && (
            <div
              className="nw-card-subtle rounded-[6px] border p-4 space-y-3"
              style={{ borderColor: 'var(--border-hairline)' }}
            >
              <div className="flex items-center justify-between gap-2">
                <p className="text-[12.5px] font-medium">Register declarative plugin manifest</p>
                <div className="flex items-center gap-1.5">
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => {
                      setManifestJson(SAMPLE_PLUGIN_MANIFEST_JSON);
                      setManifestError(null);
                    }}
                  >
                    Load Sample
                  </Button>
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => {
                      void navigator.clipboard.writeText(SAMPLE_PLUGIN_MANIFEST_JSON);
                      onNotify('Copied sample plugin SDK manifest.', 'ok');
                    }}
                  >
                    <Copy className="h-3 w-3" strokeWidth={1.5} />
                    Copy Spec
                  </Button>
                </div>
              </div>
              <Textarea
                rows={7}
                mono
                value={manifestJson}
                onChange={(e) => {
                  setManifestJson(e.target.value);
                  setManifestError(null);
                }}
                placeholder='{"id":"community.my-plugin","name":"My Plugin","version":"1.0.0","capabilities":["docs:read"],"commands":[...]}'
              />
              {manifestError && (
                <p className="text-[11.5px]" style={{ color: 'var(--semantic-err)' }}>
                  {manifestError}
                </p>
              )}
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px]" style={{ color: 'var(--text-faint)' }}>
                  Validated strictly as JSON metadata — plugins cannot read Vault private keys.
                </span>
                <div className="flex items-center gap-2">
                  <Button variant="ghost" size="xs" onClick={() => setShowImport(false)}>
                    Cancel
                  </Button>
                  <Button variant="primary" size="xs" onClick={handleRegisterManifest}>
                    Validate &amp; Register
                  </Button>
                </div>
              </div>
            </div>
          )}

          {visiblePlugins.length === 0 ? (
            <EmptyState
              icon={<Blocks className="h-5 w-5" strokeWidth={1.5} />}
              title="No plugins enabled yet"
              description="Built-in optional modules like Afno Harness start disabled to keep your workspace lean."
              action={
                <Button variant="secondary" size="sm" onClick={() => setTab('all')}>
                  Browse All Plugins
                </Button>
              }
            />
          ) : (
            <div className="divide-y rounded-[6px] border" style={{ borderColor: 'var(--border-hairline)' }}>
              {visiblePlugins.map((plugin) => {
                const isBlueprint = plugin.kind === 'blueprint';
                const enabled = !isBlueprint && isPluginEnabled(plugin.id, enabledPlugins);
                const capText = plugin.capabilities
                  .map((c) => CAPABILITY_LABELS[c as PluginCapability] ?? c)
                  .join(' · ');

                return (
                  <div
                    key={plugin.id}
                    className="flex flex-col gap-3 p-4 sm:flex-row sm:items-start sm:justify-between"
                    style={{ borderColor: 'var(--border-hairline)' }}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        {plugin.id === 'afno.harness' ? (
                          <Zap className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} style={{ color: 'var(--accent)' }} />
                        ) : (
                          <ShieldCheck
                            className="h-3.5 w-3.5 shrink-0"
                            strokeWidth={1.5}
                            style={{ color: isBlueprint ? 'var(--text-faint)' : 'var(--text-muted)' }}
                          />
                        )}
                        <h3 className="text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                          {plugin.name}
                        </h3>
                        <span className="font-mono-tabular text-[11px]" style={{ color: 'var(--text-faint)' }}>
                          v{plugin.version} · {plugin.author}
                        </span>
                      </div>
                      <p className="mt-1 text-[12px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                        {plugin.description}
                      </p>
                      <p className="mt-2 text-[11px]" style={{ color: 'var(--text-faint)' }}>
                        Scopes: {capText || 'None declared'}
                      </p>
                      {plugin.widgetSlot && (
                        <p className="font-mono-tabular mt-1 text-[10.5px]" style={{ color: 'var(--accent)' }}>
                          Home widget slot: {plugin.widgetSlot.title} (sandboxed iframe)
                        </p>
                      )}
                      {plugin.commands.length > 0 && (
                        <p className="font-mono-tabular mt-1 text-[10.5px]" style={{ color: 'var(--text-faint)' }}>
                          Commands: {plugin.commands.map((c) => c.label).join(' · ')}
                        </p>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5 sm:flex-col sm:items-end">
                      {isBlueprint ? (
                        <Button
                          variant="ghost"
                          size="xs"
                          onClick={() => {
                            void navigator.clipboard.writeText(JSON.stringify(plugin, null, 2));
                            onNotify(`Copied ${plugin.name} manifest spec.`, 'ok');
                          }}
                        >
                          <Copy className="h-3 w-3" strokeWidth={1.5} />
                          Copy JSON
                        </Button>
                      ) : (
                        <>
                          <Button
                            variant={enabled ? 'secondary' : 'primary'}
                            size="xs"
                            onClick={() => onTogglePlugin(plugin.id, !enabled)}
                          >
                            {enabled && <Check className="h-3 w-3" strokeWidth={1.5} />}
                            {enabled ? 'Disable' : 'Enable'}
                          </Button>
                          {enabled && plugin.moduleId && (
                            <Button
                              variant="ghost"
                              size="xs"
                              onClick={() => {
                                onOpenModule(plugin.moduleId!);
                                onClose();
                              }}
                            >
                              Open
                            </Button>
                          )}
                          {!plugin.builtIn && (
                            <IconButton
                              size="xs"
                              aria-label={`Remove ${plugin.name}`}
                              title="Remove custom plugin manifest"
                              onClick={() => onRemoveCustomManifest(plugin.id)}
                            >
                              <Trash2 className="h-3 w-3" strokeWidth={1.5} />
                            </IconButton>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div
          className="flex items-center justify-between border-t px-5 py-3 text-[11px]"
          style={{
            borderColor: 'var(--border-hairline)',
            backgroundColor: 'var(--bg-rail)',
            color: 'var(--text-faint)',
          }}
        >
          <span>Afno Plugin SDK v1 · capability-gated manifests</span>
          <Button variant="ghost" size="xs" onClick={onClose}>
            Done
          </Button>
        </div>
      </div>
    </ModalFrame>
  );
};
