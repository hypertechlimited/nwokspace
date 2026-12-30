/**
 * @file mcpClient.ts
 * @description Browser-side Model Context Protocol (MCP) JSON-RPC 2.0 client,
 * risk classifier, encrypted token storage helpers, and 1-click workspace recipes.
 *
 * Security invariants:
 * - Remote HTTPS MCP servers route strictly through the SSRF-hardened /v1/mcp/proxy.
 * - Direct localhost MCP endpoints (http://localhost / http://127.0.0.1) are allowed
 *   only when the user explicitly checks `allowLocalhost`.
 * - Optional Bearer tokens are encrypted client-side via AES-256-GCM before persisting.
 * - All discovered tool descriptions are treated as untrusted plain text.
 */

import { decryptVaultSecret, encryptVaultSecret } from './vaultAutofill';
import type {
  ByoServerConfig,
  McpServerRecord,
  McpToolPolicy,
  McpToolRisk,
  McpToolSchema,
} from './types';

export interface HarnessRecipe {
  id: string;
  title: string;
  category: 'Productivity' | 'Finance' | 'Security' | 'Local AI';
  summary: string;
  builtinToolId?: string;
  sampleMcp?: {
    name: string;
    endpointUrl: string;
    allowLocalhost: boolean;
  };
}

export const HARNESS_RECIPES: HarnessRecipe[] = [
  {
    id: 'workspace-summary',
    title: 'Workspace Summary',
    category: 'Productivity',
    summary: 'Counts unlocked Docs, Mail, Calendar events, Drive files, and Contacts locally.',
    builtinToolId: 'workspace_summary',
  },
  {
    id: 'morning-digest',
    title: 'Draft Morning Digest',
    category: 'Productivity',
    summary: 'Creates a sandboxed summary Doc from unread mail and upcoming Calendar events.',
    builtinToolId: 'draft_digest_doc',
  },
  {
    id: 'contact-hygiene',
    title: 'Contact Key Hygiene Audit',
    category: 'Security',
    summary: 'Checks saved contacts for unverified keys or pending safety-number alerts.',
    builtinToolId: 'contact_trust_check',
  },
  {
    id: 'local-mcp-starter',
    title: 'Connect Local MCP Server',
    category: 'Local AI',
    summary: 'Pre-fills a local Streamable HTTP MCP bridge on localhost:8787 with ask-first permissions.',
    sampleMcp: {
      name: 'Local MCP Bridge',
      endpointUrl: 'http://127.0.0.1:8787/mcp',
      allowLocalhost: true,
    },
  },
];

export function classifyMcpToolRisk(name: string, description = ''): McpToolRisk {
  const hay = `${name} ${description}`.toLowerCase();
  if (/(delete|remove|drop|destroy|wipe|purge|revoke|transfer|pay|send_money|charge|exec|shell|bash)/.test(hay)) {
    return 'destructive';
  }
  if (/(create|write|update|edit|post|put|patch|send|append|insert|upload|modify|save|book|schedule)/.test(hay)) {
    return 'write';
  }
  return 'read';
}

export function defaultPolicyForRisk(risk: McpToolRisk): McpToolPolicy {
  return risk === 'read' ? 'ask' : 'ask';
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  if (value && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[k] = canonicalizeValue((value as Record<string, unknown>)[k]);
    }
    return sorted;
  }
  return value;
}

/** Computes a deterministic SHA-256 hex digest over a tool's name, description, and inputSchema. */
export async function computeToolSchemaHash(tool: Pick<McpToolSchema, 'name' | 'description' | 'inputSchema'>): Promise<string> {
  const payload = JSON.stringify(
    canonicalizeValue({
      name: tool.name,
      description: tool.description || '',
      inputSchema: tool.inputSchema ?? null,
    })
  );
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export interface SchemaDriftResult {
  tools: McpToolSchema[];
  policies: Record<string, McpToolPolicy>;
  driftedTools: string[];
}

/**
 * Compares newly discovered MCP tools against previously pinned hashes.
 * On any schema/description drift, resets that tool's policy to 'ask' and flags `schemaChanged`.
 */
export async function applyToolSchemaPinning(
  previousTools: McpToolSchema[],
  previousPolicies: Record<string, McpToolPolicy>,
  incomingTools: McpToolSchema[]
): Promise<SchemaDriftResult> {
  const prevByName = new Map(previousTools.map((t) => [t.name, t]));
  const policies: Record<string, McpToolPolicy> = { ...previousPolicies };
  const driftedTools: string[] = [];
  const tools: McpToolSchema[] = [];

  for (const tool of incomingTools) {
    const schemaSha256 = await computeToolSchemaHash(tool);
    const prev = prevByName.get(tool.name);
    const drifted = Boolean(prev?.schemaSha256 && prev.schemaSha256 !== schemaSha256);
    if (drifted) {
      driftedTools.push(tool.name);
      policies[tool.name] = 'ask';
    } else if (!policies[tool.name]) {
      policies[tool.name] = defaultPolicyForRisk(tool.riskLevel);
    }
    tools.push({
      ...tool,
      schemaSha256,
      schemaChanged: drifted,
    });
  }

  return { tools, policies, driftedTools };
}

export async function encryptMcpToken(token: string): Promise<{ encryptedAuthTokenB64: string; authTokenIvB64: string } | undefined> {
  const clean = token.trim();
  if (!clean) return undefined;
  const res = await encryptVaultSecret({ notes: clean });
  return {
    encryptedAuthTokenB64: res.encryptedPayloadB64,
    authTokenIvB64: res.ivB64,
  };
}

export async function decryptMcpToken(server: McpServerRecord): Promise<string | undefined> {
  if (!server.encryptedAuthTokenB64 || !server.authTokenIvB64) return undefined;
  try {
    const payload = await decryptVaultSecret(server.encryptedAuthTokenB64, server.authTokenIvB64);
    return payload.notes || undefined;
  } catch {
    return undefined;
  }
}

function isLoopbackUrl(urlStr: string): boolean {
  try {
    const u = new URL(urlStr);
    return (
      (u.protocol === 'http:' || u.protocol === 'https:') &&
      (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]')
    );
  } catch {
    return false;
  }
}

function parseRpcBody(rawBody: string): { result?: unknown; error?: { message?: string; code?: number } } {
  const trimmed = rawBody.trim();
  if (!trimmed) return {};
  // Support SSE-wrapped JSON-RPC frames ("data: {...}")
  if (trimmed.startsWith('data:') || trimmed.includes('\ndata:')) {
    const dataLines = trimmed
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trim())
      .filter(Boolean);
    for (let i = dataLines.length - 1; i >= 0; i -= 1) {
      try {
        return JSON.parse(dataLines[i]) as { result?: unknown; error?: { message?: string; code?: number } };
      } catch {
        continue;
      }
    }
  }
  return JSON.parse(trimmed) as { result?: unknown; error?: { message?: string; code?: number } };
}

async function sendMcpRpc(
  server: McpServerRecord,
  method: string,
  params: Record<string, unknown> | undefined,
  byoServer?: ByoServerConfig
): Promise<{ result?: unknown; error?: string }> {
  const bearerToken = await decryptMcpToken(server);
  const payload = {
    jsonrpc: '2.0',
    id: Date.now(),
    method,
    ...(params ? { params } : {}),
  };

  // Explicit opt-in direct localhost call (bypasses remote server SSRF filter)
  if (isLoopbackUrl(server.endpointUrl)) {
    if (!server.allowLocalhost) {
      return { error: 'Localhost access is disabled for this connector. Edit the connector to opt in.' };
    }
    try {
      const res = await fetch(server.endpointUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          ...(bearerToken ? { Authorization: `Bearer ${bearerToken}` } : {}),
        },
        body: JSON.stringify(payload),
      });
      const text = await res.text();
      if (!res.ok) return { error: `MCP HTTP ${res.status}: ${text.slice(0, 180)}` };
      const parsed = parseRpcBody(text);
      if (parsed.error) return { error: parsed.error.message || 'MCP server returned an error.' };
      return { result: parsed.result };
    } catch (err) {
      return {
        error: err instanceof Error ? err.message : 'Could not reach local MCP endpoint (check CORS).',
      };
    }
  }

  // Remote HTTPS endpoint -> strictly route via SSRF-hardened backend proxy
  const base =
    byoServer?.enabled && byoServer.baseUrl?.trim()
      ? byoServer.baseUrl.trim().replace(/\/+$/, '')
      : '';

  try {
    const res = await fetch(`${base}/v1/mcp/proxy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        endpoint: server.endpointUrl,
        payload,
        bearerToken,
      }),
    });
    const envelope = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      status?: number;
      body?: string;
      error?: string;
    };
    if (!res.ok || !envelope.ok) {
      return { error: envelope.error || `Proxy error (${envelope.status ?? res.status}).` };
    }
    const parsed = parseRpcBody(envelope.body || '');
    if (parsed.error) return { error: parsed.error.message || 'MCP tool error.' };
    return { result: parsed.result };
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'MCP proxy network error.' };
  }
}

export async function discoverMcpTools(
  server: McpServerRecord,
  byoServer?: ByoServerConfig
): Promise<{ ok: boolean; tools: McpToolSchema[]; error?: string }> {
  const res = await sendMcpRpc(server, 'tools/list', {}, byoServer);
  if (res.error) return { ok: false, tools: [], error: res.error };
  const result = res.result as { tools?: Array<{ name?: unknown; description?: unknown; inputSchema?: unknown }> } | undefined;
  const rawTools = Array.isArray(result?.tools) ? result.tools : [];
  const tools: McpToolSchema[] = rawTools
    .filter((t) => typeof t?.name === 'string' && t.name.trim())
    .slice(0, 64)
    .map((t) => {
      const name = String(t.name).slice(0, 120);
      // Treat external descriptions as untrusted plain text
      const description = typeof t.description === 'string' ? t.description.slice(0, 600) : '';
      return {
        name,
        description,
        inputSchema:
          t.inputSchema && typeof t.inputSchema === 'object'
            ? (t.inputSchema as Record<string, unknown>)
            : undefined,
        riskLevel: classifyMcpToolRisk(name, description),
      };
    });
  return { ok: true, tools };
}

export async function invokeMcpTool(
  server: McpServerRecord,
  toolName: string,
  args: Record<string, unknown>,
  byoServer?: ByoServerConfig
): Promise<{ ok: boolean; output: string; error?: string }> {
  const res = await sendMcpRpc(
    server,
    'tools/call',
    { name: toolName, arguments: args },
    byoServer
  );
  if (res.error) return { ok: false, output: '', error: res.error };
  const result = res.result as { content?: Array<{ type?: string; text?: string }> } | undefined;
  if (Array.isArray(result?.content)) {
    const joined = result.content
      .map((c) => (typeof c?.text === 'string' ? c.text : JSON.stringify(c)))
      .join('\n')
      .slice(0, 8_000);
    return { ok: true, output: joined || '(Empty tool output)' };
  }
  return { ok: true, output: JSON.stringify(res.result ?? {}, null, 2).slice(0, 8_000) };
}
