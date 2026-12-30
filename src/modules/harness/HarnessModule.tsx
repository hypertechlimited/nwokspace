import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  FileText,
  Play,
  Plug,
  Plus,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Trash2,
  X,
  Zap,
} from 'lucide-react';
import { randomId } from '../../core/crypto';
import { db, formatRelativeTime } from '../../core/db';
import {
  BUILTIN_HARNESS_TOOLS,
  executeHarnessTool,
  runLocalOllamaPrompt,
  type HarnessApprovalRequest,
} from '../../core/harnessEngine';
import {
  HARNESS_RECIPES,
  applyToolSchemaPinning,
  defaultPolicyForRisk,
  discoverMcpTools,
  encryptMcpToken,
  invokeMcpTool,
} from '../../core/mcpClient';
import { filterByVault, getActiveVaultId } from '../../core/vaultScope';
import type {
  DocRecord,
  HarnessPrefs,
  HarnessRunRecord,
  McpServerRecord,
  McpToolPolicy,
  McpToolSchema,
} from '../../core/types';
import {
  Button,
  EmptyState,
  FieldLabel,
  IconButton,
  Input,
  MetaLine,
  ModalFrame,
  SegmentedControl,
  SurfaceCard,
  Textarea,
} from '../../components/ui/primitives';

interface HarnessModuleProps {
  prefs: HarnessPrefs;
  onUpdatePrefs: (patch: Partial<HarnessPrefs>) => void;
  onBreadcrumbChange: (label: string) => void;
  onOpenDoc: (docId: string) => void;
  onNotify: (msg: string, tone?: 'neutral' | 'ok' | 'warn' | 'err') => void;
}

type HarnessTab = 'discover' | 'mcp' | 'audit';

interface PendingMcpCall {
  server: McpServerRecord;
  tool: McpToolSchema;
  argsJson: string;
  args: Record<string, unknown>;
}

export const HarnessModule: React.FC<HarnessModuleProps> = ({
  prefs,
  onUpdatePrefs,
  onBreadcrumbChange,
  onOpenDoc,
  onNotify,
}) => {
  const [tab, setTab] = useState<HarnessTab>('discover');
  const [runs, setRuns] = useState<HarnessRunRecord[]>([]);
  const [skillDocs, setSkillDocs] = useState<DocRecord[]>([]);
  const [mcpServers, setMcpServers] = useState<McpServerRecord[]>([]);
  const [busyTool, setBusyTool] = useState<string | null>(null);
  const [approvalReq, setApprovalReq] = useState<HarnessApprovalRequest | null>(null);
  const approvalResolverRef = useRef<((ok: boolean) => void) | null>(null);

  // Local Ollama runner
  const [ollamaUrl, setOllamaUrl] = useState(prefs.ollamaUrl || 'http://localhost:11434');
  const [ollamaModel, setOllamaModel] = useState(prefs.ollamaModel || 'llama3.2');
  const [prompt, setPrompt] = useState('');
  const [callingOllama, setCallingOllama] = useState(false);

  // Add MCP connector modal
  const [showAddMcp, setShowAddMcp] = useState(false);
  const [mcpName, setMcpName] = useState('');
  const [mcpEndpoint, setMcpEndpoint] = useState('');
  const [mcpToken, setMcpToken] = useState('');
  const [mcpAllowLocal, setMcpAllowLocal] = useState(false);
  const [syncingServerId, setSyncingServerId] = useState<string | null>(null);

  // MCP tool run dialog + approval gate
  const [callDialog, setCallDialog] = useState<{ server: McpServerRecord; tool: McpToolSchema } | null>(null);
  const [callArgsInput, setCallArgsInput] = useState('{}');
  const [pendingMcpCall, setPendingMcpCall] = useState<PendingMcpCall | null>(null);
  const [runningMcpCall, setRunningMcpCall] = useState(false);
  const [lastMcpOutput, setLastMcpOutput] = useState<{ tool: string; text: string } | null>(null);

  const refresh = useCallback(async () => {
    const [allRuns, rawDocs, rawServers] = await Promise.all([
      db.harnessRuns.orderBy('createdAt').reverse().toArray(),
      db.docs.toArray(),
      db.mcpServers.orderBy('updatedAt').reverse().toArray(),
    ]);
    const docs = filterByVault(rawDocs);
    setRuns(filterByVault(allRuns));
    setMcpServers(filterByVault(rawServers));
    setSkillDocs(
      docs.filter(
        (d) =>
          !d.lockMeta &&
          /skill|workflow|review|digest|checklist/i.test(`${d.title} ${d.previewText}`)
      )
    );
  }, []);

  useEffect(() => {
    onBreadcrumbChange('MCP & Recipes');
    void refresh();
  }, [onBreadcrumbChange, refresh]);

  const requestApproval = (req: HarnessApprovalRequest): Promise<boolean> => {
    return new Promise((resolve) => {
      approvalResolverRef.current = resolve;
      setApprovalReq(req);
    });
  };

  const resolveApproval = (approved: boolean) => {
    const resolver = approvalResolverRef.current;
    approvalResolverRef.current = null;
    setApprovalReq(null);
    resolver?.(approved);
  };

  const handleRunTool = async (toolId: string) => {
    setBusyTool(toolId);
    try {
      const res = await executeHarnessTool(toolId, requestApproval);
      await refresh();
      if (res.ok) {
        onNotify(res.output || 'Harness tool completed.', 'ok');
      } else {
        onNotify(res.run.summary, res.run.status === 'denied' ? 'neutral' : 'warn');
      }
    } finally {
      setBusyTool(null);
    }
  };

  const handleOllamaSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!prompt.trim() || callingOllama) return;
    setCallingOllama(true);
    try {
      onUpdatePrefs({ ollamaUrl: ollamaUrl.trim(), ollamaModel: ollamaModel.trim() });
      const run = await runLocalOllamaPrompt(
        ollamaUrl.trim(),
        ollamaModel.trim(),
        prompt.trim(),
        requestApproval
      );
      if (run.status !== 'denied') {
        setPrompt('');
      }
      await refresh();
      onNotify(
        run.status === 'completed'
          ? 'Local Ollama run logged.'
          : run.status === 'denied'
            ? run.summary
            : 'Ollama endpoint unreachable — logged as offline.',
        run.status === 'completed' ? 'ok' : run.status === 'denied' ? 'neutral' : 'warn'
      );
    } finally {
      setCallingOllama(false);
    }
  };

  const handleAddMcpServer = async (e: React.FormEvent) => {
    e.preventDefault();
    const url = mcpEndpoint.trim();
    if (!mcpName.trim() || !url) {
      onNotify('Enter a connector name and MCP endpoint URL.', 'warn');
      return;
    }
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'https:' && !(mcpAllowLocal && parsed.protocol === 'http:')) {
        onNotify('Remote MCP endpoints must use https:// (enable localhost option for local HTTP).', 'warn');
        return;
      }
    } catch {
      onNotify('Enter a valid URL (e.g. https://mcp.example.com/mcp).', 'warn');
      return;
    }

    const encrypted = mcpToken.trim() ? await encryptMcpToken(mcpToken) : undefined;
    const now = Date.now();
    const record: McpServerRecord = {
      id: `mcp_${randomId(8)}`,
      name: mcpName.trim(),
      endpointUrl: url,
      transport: 'http',
      allowLocalhost: mcpAllowLocal,
      encryptedAuthTokenB64: encrypted?.encryptedAuthTokenB64,
      authTokenIvB64: encrypted?.authTokenIvB64,
      enabled: true,
      discoveredTools: [],
      toolPolicies: {},
      createdAt: now,
      updatedAt: now,
      vaultId: getActiveVaultId(),
    };
    await db.mcpServers.put(record);
    setMcpName('');
    setMcpEndpoint('');
    setMcpToken('');
    setMcpAllowLocal(false);
    setShowAddMcp(false);
    setTab('mcp');
    await refresh();
    onNotify(`Added MCP connector "${record.name}". Syncing tools…`, 'ok');
    void handleSyncMcpServer(record);
  };

  const handleSyncMcpServer = async (server: McpServerRecord) => {
    setSyncingServerId(server.id);
    try {
      const res = await discoverMcpTools(server, prefs.byoServer);
      const pinned = res.ok
        ? await applyToolSchemaPinning(server.discoveredTools, server.toolPolicies, res.tools)
        : null;
      await db.mcpServers.update(server.id, {
        discoveredTools: pinned ? pinned.tools : server.discoveredTools,
        toolPolicies: pinned ? pinned.policies : server.toolPolicies,
        lastSyncedAt: Date.now(),
        lastError: res.ok ? undefined : res.error,
        updatedAt: Date.now(),
      });
      await refresh();
      onNotify(
        res.ok
          ? pinned && pinned.driftedTools.length > 0
            ? `Schema drift detected on ${pinned.driftedTools.join(', ')} — approval reset to ask.`
            : `Discovered ${res.tools.length} tool(s) from ${server.name}.`
          : res.error || 'Could not reach MCP server.',
        pinned && pinned.driftedTools.length > 0 ? 'warn' : res.ok ? 'ok' : 'warn'
      );
    } finally {
      setSyncingServerId(null);
    }
  };

  const handleUpdatePolicy = async (server: McpServerRecord, toolName: string, policy: McpToolPolicy) => {
    await db.mcpServers.update(server.id, {
      toolPolicies: { ...server.toolPolicies, [toolName]: policy },
      updatedAt: Date.now(),
    });
    await refresh();
  };

  const handleDeleteMcpServer = async (server: McpServerRecord) => {
    await db.mcpServers.delete(server.id);
    await refresh();
    onNotify(`Removed MCP connector "${server.name}".`, 'neutral');
  };

  const executeMcpCall = async (server: McpServerRecord, tool: McpToolSchema, args: Record<string, unknown>) => {
    setRunningMcpCall(true);
    try {
      const res = await invokeMcpTool(server, tool.name, args, prefs.byoServer);
      const run: HarnessRunRecord = {
        id: `hr_${randomId(8)}`,
        skill: `${server.name}:${tool.name}`,
        tier: tool.riskLevel === 'destructive' ? 3 : tool.riskLevel === 'write' ? 2 : 1,
        status: res.ok ? 'completed' : 'failed',
        summary: res.ok ? res.output.slice(0, 220) : res.error || 'MCP call failed.',
        details: res.ok ? res.output : undefined,
        createdAt: Date.now(),
        vaultId: getActiveVaultId(),
      };
      await db.harnessRuns.put(run);
      await refresh();
      if (res.ok) {
        setLastMcpOutput({ tool: `${server.name} · ${tool.name}`, text: res.output });
        onNotify(`MCP tool "${tool.name}" finished.`, 'ok');
      } else {
        onNotify(res.error || 'MCP tool call failed.', 'warn');
      }
    } finally {
      setRunningMcpCall(false);
    }
  };

  const handleSubmitMcpArgs = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!callDialog) return;
    let parsedArgs: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(callArgsInput.trim() || '{}');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        onNotify('Arguments must be a JSON object.', 'warn');
        return;
      }
      parsedArgs = parsed as Record<string, unknown>;
    } catch {
      onNotify('Invalid JSON arguments.', 'warn');
      return;
    }

    const { server, tool } = callDialog;
    const policy = server.toolPolicies[tool.name] ?? 'ask';
    setCallDialog(null);

    if (policy === 'deny') {
      onNotify(`Tool "${tool.name}" is blocked by policy.`, 'warn');
      return;
    }
    if (policy === 'allow_read' && tool.riskLevel === 'read') {
      await executeMcpCall(server, tool, parsedArgs);
      return;
    }
    // Mandatory human approval gate
    setPendingMcpCall({
      server,
      tool,
      argsJson: JSON.stringify(parsedArgs, null, 2),
      args: parsedArgs,
    });
  };

  return (
    <div className="h-full w-full overflow-y-auto px-3.5 py-5 sm:p-6 lg:p-8">
      <div className="mx-auto max-w-5xl space-y-6 nw-animate-in">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 className="flex items-center gap-2 text-[19px] font-semibold tracking-[-0.024em]">
              <Zap className="h-4 w-4" strokeWidth={1.5} style={{ color: 'var(--accent)' }} />
              Plugins &amp; Agent Harness
            </h2>
            <p className="mt-1 text-xs" style={{ color: 'var(--text-muted)' }}>
              1-click workspace recipes, permission-gated MCP external tools, optional local Ollama, and an append-only audit log.
            </p>
          </div>
          <Button variant="primary" size="sm" onClick={() => setShowAddMcp(true)}>
            <Plus className="h-3.5 w-3.5" strokeWidth={1.5} />
            Connect MCP Server
          </Button>
        </div>

        <SegmentedControl<HarnessTab>
          ariaLabel="Harness sections"
          value={tab}
          onChange={setTab}
          options={[
            { value: 'discover', label: 'Discover & Recipes' },
            { value: 'mcp', label: `MCP Connectors (${mcpServers.length})` },
            { value: 'audit', label: `Audit & Results (${runs.length})` },
          ]}
        />

        {tab === 'discover' && (
          <div className="space-y-6">
            {/* 1-Click Recipes Grid */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {HARNESS_RECIPES.map((recipe) => (
                <SurfaceCard key={recipe.id} className="flex flex-col justify-between p-4 gap-3">
                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono-tabular text-[10.5px] uppercase tracking-[0.05em]" style={{ color: 'var(--accent)' }}>
                        {recipe.category}
                      </span>
                      <Sparkles className="h-3.5 w-3.5" strokeWidth={1.5} style={{ color: 'var(--text-faint)' }} />
                    </div>
                    <h3 className="mt-1.5 text-[13.5px] font-semibold">{recipe.title}</h3>
                    <p className="mt-1 text-[12px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                      {recipe.summary}
                    </p>
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    fullWidth
                    disabled={busyTool !== null}
                    onClick={() => {
                      if (recipe.builtinToolId) {
                        void handleRunTool(recipe.builtinToolId);
                      } else if (recipe.sampleMcp) {
                        setMcpName(recipe.sampleMcp.name);
                        setMcpEndpoint(recipe.sampleMcp.endpointUrl);
                        setMcpAllowLocal(recipe.sampleMcp.allowLocalhost);
                        setShowAddMcp(true);
                      }
                    }}
                  >
                    <Play className="h-3 w-3" strokeWidth={1.5} />
                    {recipe.sampleMcp ? 'Configure Connector' : busyTool === recipe.builtinToolId ? 'Running…' : 'Run Recipe'}
                  </Button>
                </SurfaceCard>
              ))}
            </div>

            {/* Built-in Tools */}
            <SurfaceCard className="overflow-hidden p-0">
              <div className="border-b px-4 py-2.5 text-[12px] font-medium" style={{ borderColor: 'var(--border-hairline)', color: 'var(--text-secondary)' }}>
                Built-in local workspace tools
              </div>
              <div className="divide-y" style={{ borderColor: 'var(--border-hairline)' }}>
                {BUILTIN_HARNESS_TOOLS.map((tool) => (
                  <div
                    key={tool.id}
                    className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                    style={{ borderColor: 'var(--border-hairline)' }}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="text-[13px] font-medium">{tool.label}</span>
                        <span className="font-mono-tabular text-[11px]" style={{ color: 'var(--text-faint)' }}>
                          Tier {tool.tier}
                        </span>
                      </div>
                      <p className="mt-0.5 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                        {tool.description}
                      </p>
                    </div>
                    <Button
                      size="sm"
                      variant={tool.tier === 3 ? 'secondary' : 'primary'}
                      disabled={busyTool !== null}
                      onClick={() => void handleRunTool(tool.id)}
                    >
                      <Play className="h-3 w-3" strokeWidth={1.5} />
                      {busyTool === tool.id ? 'Running…' : tool.tier === 3 ? 'Request' : 'Run'}
                    </Button>
                  </div>
                ))}
              </div>
            </SurfaceCard>

            {/* Optional Local Ollama Runner */}
            <SurfaceCard className="p-4">
              <h3 className="text-[13.5px] font-semibold">Optional local Ollama runner</h3>
              <p className="mt-0.5 text-[12px]" style={{ color: 'var(--text-muted)' }}>
                Connect directly from your browser to a local Ollama server. Zero workspace data leaves your device.
              </p>
              <form onSubmit={(e) => void handleOllamaSubmit(e)} className="mt-3 space-y-3">
                <div className="grid gap-2.5 sm:grid-cols-[1fr_180px]">
                  <FieldLabel label="Ollama endpoint">
                    <Input mono value={ollamaUrl} onChange={(e) => setOllamaUrl(e.target.value)} placeholder="http://localhost:11434" />
                  </FieldLabel>
                  <FieldLabel label="Model">
                    <Input mono value={ollamaModel} onChange={(e) => setOllamaModel(e.target.value)} placeholder="llama3.2" />
                  </FieldLabel>
                </div>
                <div className="flex flex-wrap gap-2">
                  <div className="min-w-0 w-full sm:min-w-[200px] sm:flex-1">
                    <Input value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="Enter a prompt for your local model…" />
                  </div>
                  <Button type="submit" variant="secondary" size="md" disabled={callingOllama || !prompt.trim()}>
                    {callingOllama ? 'Calling…' : 'Send to Local Model'}
                  </Button>
                </div>
              </form>
            </SurfaceCard>

            {skillDocs.length > 0 && (
              <SurfaceCard className="p-4">
                <h3 className="mb-2 text-[13px] font-semibold">Reusable skill notes from Docs</h3>
                <div className="divide-y" style={{ borderColor: 'var(--border-hairline)' }}>
                  {skillDocs.map((d) => (
                    <button
                      key={d.id}
                      type="button"
                      onClick={() => onOpenDoc(d.id)}
                      className="flex w-full items-center gap-2.5 py-2 text-left text-[12.5px] hover:opacity-80"
                      style={{ borderColor: 'var(--border-hairline)' }}
                    >
                      <FileText className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} style={{ color: 'var(--text-faint)' }} />
                      <span className="truncate font-medium">{d.title}</span>
                    </button>
                  ))}
                </div>
              </SurfaceCard>
            )}
          </div>
        )}

        {tab === 'mcp' && (
          <div className="space-y-4">
            {lastMcpOutput && (
              <SurfaceCard className="space-y-2 p-4">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono-tabular text-[11.5px] font-semibold" style={{ color: 'var(--accent)' }}>
                    Latest output · {lastMcpOutput.tool}
                  </span>
                  <IconButton size="xs" aria-label="Dismiss output" onClick={() => setLastMcpOutput(null)}>
                    <X className="h-3.5 w-3.5" strokeWidth={1.5} />
                  </IconButton>
                </div>
                <pre
                  className="font-mono-tabular max-h-56 overflow-auto whitespace-pre-wrap rounded-[6px] border p-3 text-[11.5px]"
                  style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-rail)', color: 'var(--text-primary)' }}
                >
                  {lastMcpOutput.text}
                </pre>
              </SurfaceCard>
            )}

            {mcpServers.length === 0 ? (
              <EmptyState
                icon={<Plug className="h-4 w-4" strokeWidth={1.5} />}
                title="No MCP connectors yet"
                description="Connect any remote HTTPS or local Streamable HTTP Model Context Protocol server. Every tool call runs behind per-tool consent gates."
                action={
                  <Button variant="primary" size="sm" onClick={() => setShowAddMcp(true)}>
                    <Plus className="h-3.5 w-3.5" strokeWidth={1.5} />
                    Add MCP Server
                  </Button>
                }
              />
            ) : (
              mcpServers.map((server) => (
                <SurfaceCard key={server.id} className="overflow-hidden p-0">
                  <div
                    className="flex flex-wrap items-center justify-between gap-3 border-b px-4 py-3"
                    style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-rail)' }}
                  >
                    <div className="min-w-0">
                      <p className="truncate text-[13.5px] font-semibold">{server.name}</p>
                      <MetaLine
                        mono
                        className="mt-0.5"
                        items={[
                          server.endpointUrl,
                          server.allowLocalhost ? 'localhost opt-in' : 'SSRF-guarded proxy',
                          server.lastSyncedAt ? `Synced ${formatRelativeTime(server.lastSyncedAt)}` : 'Not synced',
                        ]}
                      />
                    </div>
                    <div className="flex items-center gap-1.5">
                      <Button
                        size="xs"
                        variant="secondary"
                        disabled={syncingServerId === server.id}
                        onClick={() => void handleSyncMcpServer(server)}
                      >
                        <RefreshCw className={`h-3 w-3 ${syncingServerId === server.id ? 'animate-spin' : ''}`} strokeWidth={1.5} />
                        Discover Tools
                      </Button>
                      <IconButton size="xs" aria-label={`Delete ${server.name}`} onClick={() => void handleDeleteMcpServer(server)}>
                        <Trash2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                      </IconButton>
                    </div>
                  </div>
                  {server.lastError && (
                    <p className="border-b px-4 py-2 text-[11.5px]" style={{ borderColor: 'var(--border-hairline)', color: 'var(--semantic-warn)' }}>
                      {server.lastError}
                    </p>
                  )}
                  <div className="divide-y" style={{ borderColor: 'var(--border-hairline)' }}>
                    {server.discoveredTools.length === 0 ? (
                      <p className="px-4 py-5 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
                        No tools discovered yet. Click Discover Tools to call <span className="font-mono-tabular">tools/list</span>.
                      </p>
                    ) : (
                      server.discoveredTools.map((tool) => {
                        const policy = server.toolPolicies[tool.name] ?? 'ask';
                        return (
                          <div
                            key={tool.name}
                            className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs"
                            style={{ borderColor: 'var(--border-hairline)' }}
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="font-mono-tabular text-[12.5px] font-semibold">{tool.name}</span>
                                <span
                                  className="font-mono-tabular text-[10.5px]"
                                  style={{
                                    color:
                                      tool.riskLevel === 'destructive'
                                        ? 'var(--semantic-err)'
                                        : tool.riskLevel === 'write'
                                          ? 'var(--semantic-warn)'
                                          : 'var(--semantic-ok)',
                                  }}
                                >
                                  {tool.riskLevel}
                                </span>
                              </div>
                              {/* Rendered strictly as untrusted plain text */}
                              {tool.description && (
                                <p className="mt-0.5 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                                  {tool.description}
                                </p>
                              )}
                            </div>
                            <div className="flex items-center gap-2">
                              <select
                                aria-label={`Permission policy for ${tool.name}`}
                                value={policy}
                                onChange={(e) => void handleUpdatePolicy(server, tool.name, e.target.value as McpToolPolicy)}
                                className="h-[28px] rounded-[6px] border px-2 text-[11px]"
                                style={{
                                  backgroundColor: 'var(--bg-canvas)',
                                  borderColor: 'var(--border-hairline)',
                                  color: 'var(--text-primary)',
                                }}
                              >
                                <option value="ask">Ask every time</option>
                                {tool.riskLevel === 'read' && <option value="allow_read">Auto (read)</option>}
                                <option value="deny">Deny</option>
                              </select>
                              <Button
                                size="xs"
                                variant="primary"
                                disabled={policy === 'deny' || runningMcpCall}
                                onClick={() => {
                                  setCallArgsInput('{}');
                                  setCallDialog({ server, tool });
                                }}
                              >
                                <Play className="h-3 w-3" strokeWidth={1.5} />
                                Call
                              </Button>
                            </div>
                          </div>
                        );
                      })
                    )}
                  </div>
                </SurfaceCard>
              ))
            )}
          </div>
        )}

        {tab === 'audit' && (
          <SurfaceCard className="overflow-hidden p-0">
            <div className="flex items-center justify-between border-b px-4 py-2.5" style={{ borderColor: 'var(--border-hairline)' }}>
              <span className="text-[12px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                Append-only audit ledger
              </span>
              <span className="font-mono-tabular text-[11px]" style={{ color: 'var(--text-faint)' }}>
                {runs.length} entries
              </span>
            </div>
            <div className="divide-y" style={{ borderColor: 'var(--border-hairline)' }}>
              {runs.length === 0 ? (
                <p className="py-8 text-center text-[12px]" style={{ color: 'var(--text-muted)' }}>
                  No Harness or MCP tool runs recorded yet.
                </p>
              ) : (
                runs.map((r) => (
                  <div key={r.id} className="px-4 py-3" style={{ borderColor: 'var(--border-hairline)' }}>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-mono-tabular text-[12.5px] font-medium">{r.skill}</span>
                      <MetaLine
                        mono
                        items={[`Tier ${r.tier}`, r.status, formatRelativeTime(r.createdAt)]}
                      />
                    </div>
                    <p className="mt-1 whitespace-pre-wrap text-[12px]" style={{ color: 'var(--text-muted)' }}>
                      {r.summary}
                    </p>
                    {r.details && r.details.startsWith('doc:') && (
                      <button
                        type="button"
                        onClick={() => onOpenDoc(r.details!.slice(4))}
                        className="mt-1.5 text-[11.5px] font-medium underline-offset-2 hover:underline"
                        style={{ color: 'var(--accent)' }}
                      >
                        Open drafted Doc
                      </button>
                    )}
                  </div>
                ))
              )}
            </div>
          </SurfaceCard>
        )}
      </div>

      {/* Add MCP Server Modal */}
      <ModalFrame open={showAddMcp} onClose={() => setShowAddMcp(false)} ariaLabel="Connect MCP Server" maxWidthClass="max-w-md">
        <form onSubmit={(e) => void handleAddMcpServer(e)} className="space-y-3.5 p-5">
          <div className="flex items-center justify-between">
            <h3 className="text-[14px] font-semibold">Connect MCP Server</h3>
            <IconButton size="xs" onClick={() => setShowAddMcp(false)} aria-label="Close">
              <X className="h-3.5 w-3.5" strokeWidth={1.5} />
            </IconButton>
          </div>
          <FieldLabel label="Display name">
            <Input value={mcpName} onChange={(e) => setMcpName(e.target.value)} placeholder="e.g. GitHub Tools, Local Notes MCP" />
          </FieldLabel>
          <FieldLabel label="Endpoint URL">
            <Input mono value={mcpEndpoint} onChange={(e) => setMcpEndpoint(e.target.value)} placeholder="https://mcp.example.com/mcp" />
          </FieldLabel>
          <FieldLabel label="Bearer token (optional)" hint="encrypted in Vault DEK">
            <Input type="password" mono value={mcpToken} onChange={(e) => setMcpToken(e.target.value)} placeholder="Stored strictly encrypted locally" />
          </FieldLabel>
          <label className="flex items-center gap-2 text-xs" style={{ color: 'var(--text-secondary)' }}>
            <input
              type="checkbox"
              checked={mcpAllowLocal}
              onChange={(e) => setMcpAllowLocal(e.target.checked)}
            />
            Allow direct loopback connection (http://localhost / 127.0.0.1)
          </label>
          <div className="flex justify-end gap-2 pt-1">
            <Button variant="ghost" size="sm" onClick={() => setShowAddMcp(false)}>Cancel</Button>
            <Button type="submit" variant="primary" size="sm">Add &amp; Discover Tools</Button>
          </div>
        </form>
      </ModalFrame>

      {/* MCP Tool Arguments Modal */}
      <ModalFrame open={Boolean(callDialog)} onClose={() => setCallDialog(null)} ariaLabel="Run MCP tool" maxWidthClass="max-w-md">
        {callDialog && (
          <form onSubmit={(e) => void handleSubmitMcpArgs(e)} className="space-y-3.5 p-5">
            <div className="flex items-center justify-between">
              <h3 className="font-mono-tabular text-[13.5px] font-semibold">{callDialog.tool.name}</h3>
              <IconButton size="xs" onClick={() => setCallDialog(null)} aria-label="Close">
                <X className="h-3.5 w-3.5" strokeWidth={1.5} />
              </IconButton>
            </div>
            {callDialog.tool.description && (
              <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                {callDialog.tool.description}
              </p>
            )}
            <FieldLabel label="Arguments (JSON object)">
              <Textarea
                mono
                rows={4}
                value={callArgsInput}
                onChange={(e) => setCallArgsInput(e.target.value)}
                className="resize-none"
              />
            </FieldLabel>
            <div className="flex justify-end gap-2">
              <Button variant="ghost" size="sm" onClick={() => setCallDialog(null)}>Cancel</Button>
              <Button type="submit" variant="primary" size="sm">Continue to Approval</Button>
            </div>
          </form>
        )}
      </ModalFrame>

      {/* MCP Tool Human Approval Gate Modal */}
      <ModalFrame open={Boolean(pendingMcpCall)} onClose={() => setPendingMcpCall(null)} ariaLabel="Approve MCP tool call" maxWidthClass="max-w-md">
        {pendingMcpCall && (
          <div className="space-y-3.5 p-5">
            <div className="flex items-center gap-2 text-[14px] font-semibold">
              <ShieldAlert className="h-4 w-4" strokeWidth={1.5} style={{ color: 'var(--semantic-warn)' }} />
              <span>Approve external MCP tool call</span>
            </div>
            <p className="text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
              Connector <strong style={{ color: 'var(--text-primary)' }}>{pendingMcpCall.server.name}</strong> requests to run{' '}
              <span className="font-mono-tabular font-semibold" style={{ color: 'var(--text-primary)' }}>
                {pendingMcpCall.tool.name}
              </span>{' '}
              ({pendingMcpCall.tool.riskLevel}).
            </p>
            <pre
              className="font-mono-tabular max-h-40 overflow-auto rounded-[6px] border p-2.5 text-[11px]"
              style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-rail)' }}
            >
              {pendingMcpCall.argsJson}
            </pre>
            <div className="flex justify-end gap-2">
              <Button variant="ghost" size="sm" onClick={() => setPendingMcpCall(null)}>Deny</Button>
              <Button
                variant="primary"
                size="sm"
                onClick={() => {
                  const req = pendingMcpCall;
                  setPendingMcpCall(null);
                  void executeMcpCall(req.server, req.tool, req.args);
                }}
              >
                Approve &amp; Execute
              </Button>
            </div>
          </div>
        )}
      </ModalFrame>

      {/* Scoped Approval Card (Tier 3 / AI Egress Gate) */}
      <ModalFrame open={Boolean(approvalReq)} onClose={() => resolveApproval(false)} ariaLabel="Tier 3 approval required" maxWidthClass="max-w-md">
        <div className="space-y-4 p-5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-[14px] font-semibold">
              <ShieldAlert
                className="h-4 w-4 shrink-0"
                strokeWidth={1.5}
                style={{
                  color:
                    approvalReq?.egressClass === 'external-https'
                      ? 'var(--semantic-err)'
                      : 'var(--semantic-warn)',
                }}
              />
              <span>Scoped Approval Card</span>
            </div>
            {approvalReq?.egressClass && (
              <span
                className="font-mono-tabular rounded-[4px] border px-1.5 py-0.5 text-[10px] uppercase tracking-[0.04em]"
                style={{
                  borderColor:
                    approvalReq.egressClass === 'external-https'
                      ? 'var(--semantic-err)'
                      : 'var(--border-hairline)',
                  color:
                    approvalReq.egressClass === 'external-https'
                      ? 'var(--semantic-err)'
                      : 'var(--text-muted)',
                }}
              >
                {approvalReq.egressClass === 'local-memory'
                  ? 'LOCAL ONLY'
                  : approvalReq.egressClass === 'loopback'
                    ? 'LOOPBACK'
                    : 'EXTERNAL HTTPS'}
              </span>
            )}
          </div>
          <p className="text-[12.5px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
            Harness requests permission to run <strong style={{ color: 'var(--text-primary)' }}>{approvalReq?.tool}</strong>.{' '}
            {approvalReq?.description}
          </p>
          {approvalReq && (
            <div
              className="space-y-1.5 rounded-[6px] border p-3 text-[11.5px]"
              style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-rail)' }}
            >
              <div className="flex items-center justify-between gap-2">
                <span style={{ color: 'var(--text-faint)' }}>Destination</span>
                <span className="font-mono-tabular truncate" style={{ color: 'var(--text-primary)' }}>
                  {approvalReq.destination}
                </span>
              </div>
              {typeof approvalReq.byteCount === 'number' && (
                <div className="flex items-center justify-between gap-2">
                  <span style={{ color: 'var(--text-faint)' }}>Payload size</span>
                  <span className="font-mono-tabular" style={{ color: 'var(--text-primary)' }}>
                    {approvalReq.byteCount} bytes
                  </span>
                </div>
              )}
            </div>
          )}
          {approvalReq?.snippetPreview && (
            <div className="space-y-1">
              <p className="text-[11px] font-medium" style={{ color: 'var(--text-faint)' }}>
                Plaintext snippet leaving memory
              </p>
              <pre
                className="font-mono-tabular max-h-36 overflow-auto whitespace-pre-wrap break-words rounded-[6px] border p-2.5 text-[11px]"
                style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-rail)' }}
              >
                {approvalReq.snippetPreview}
              </pre>
            </div>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => resolveApproval(false)}>Deny</Button>
            <Button variant="primary" size="sm" onClick={() => resolveApproval(true)}>Approve Once</Button>
          </div>
        </div>
      </ModalFrame>
    </div>
  );
};
