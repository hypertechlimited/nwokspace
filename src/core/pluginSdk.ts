/**
 * @file pluginSdk.ts
 * @description Typed Plugin SDK contract for Afno.
 *
 * Security model:
 *  - Third-party plugins are strictly declarative JSON manifests (zero arbitrary JS eval).
 *  - Every plugin declares explicit capability scopes reviewed before enabling.
 *  - Destructive or external actions must route through human approval gates.
 *  - Built-in optional plugins (like Afno Harness) start DISABLED by default until opted in.
 */

import type { PluginManifest, WorkspaceModule } from './types';

export const HARNESS_PLUGIN_ID = 'afno.harness';

export type PluginCapability =
  | 'docs:read'
  | 'docs:write'
  | 'inbox:read'
  | 'calendar:read'
  | 'drive:read'
  | 'contacts:read'
  | 'trash:write'
  | 'network:local';

export const CAPABILITY_LABELS: Record<PluginCapability, string> = {
  'docs:read': 'Read unlocked Docs',
  'docs:write': 'Draft new Docs (sandbox)',
  'inbox:read': 'Read Inbox counts',
  'calendar:read': 'Read Calendar agenda',
  'drive:read': 'Read Drive metadata',
  'contacts:read': 'Read Contacts directory',
  'trash:write': 'Purge Trash (approval gate)',
  'network:local': 'Optional localhost Ollama API',
};

const VALID_CAPABILITIES = new Set<string>(Object.keys(CAPABILITY_LABELS));

export const BUILTIN_PLUGINS: PluginManifest[] = [
  {
    id: HARNESS_PLUGIN_ID,
    name: 'Afno Harness',
    version: '1.0.0',
    author: 'Afno Core',
    description:
      'Optional tiered local automation module with read-only summaries, sandboxed digest drafts, human-approved destructive gates, an append-only audit ledger, and optional localhost Ollama.',
    kind: 'module',
    moduleId: 'harness' as WorkspaceModule,
    capabilities: [
      'docs:read',
      'docs:write',
      'inbox:read',
      'calendar:read',
      'drive:read',
      'contacts:read',
      'trash:write',
      'network:local',
    ],
    commands: [
      { id: 'harness.open', label: 'Open Harness Module', shortcut: ['G', 'A'] },
      { id: 'harness.summary', label: 'Run Workspace Summary (Tier 1)' },
      { id: 'harness.digest', label: 'Draft Daily Digest Doc (Tier 2)' },
    ],
    builtIn: true,
  },
];

/** Read-only SDK catalog specs illustrating how future third-party plugins plug into Afno. */
export const PLUGIN_SDK_BLUEPRINTS: PluginManifest[] = [
  {
    id: 'sdk.template.daily-brief',
    name: 'Morning Brief (SDK Blueprint)',
    version: '0.1.0',
    author: 'SDK Example',
    description:
      'Reference manifest for a read-only plugin that combines upcoming Calendar events and unread Inbox counts into a pinned summary.',
    kind: 'blueprint',
    capabilities: ['calendar:read', 'inbox:read', 'docs:write'],
    commands: [{ id: 'brief.run', label: 'Generate Morning Brief' }],
    builtIn: false,
  },
  {
    id: 'sdk.template.contact-hygiene',
    name: 'Key Rotation Check (SDK Blueprint)',
    version: '0.1.0',
    author: 'SDK Example',
    description:
      'Reference manifest for a privacy auditing plugin that scans pinned contact fingerprints and flags stale unverified peers.',
    kind: 'blueprint',
    capabilities: ['contacts:read'],
    commands: [{ id: 'hygiene.scan', label: 'Check Contact Trust Status' }],
    builtIn: false,
  },
];

export function isPluginEnabled(
  pluginId: string,
  enabledPlugins: string[] | undefined
): boolean {
  if (!Array.isArray(enabledPlugins)) return false;
  return enabledPlugins.includes(pluginId);
}

export function isHarnessEnabled(enabledPlugins: string[] | undefined): boolean {
  return isPluginEnabled(HARNESS_PLUGIN_ID, enabledPlugins);
}

export function hasPluginCapability(
  manifest: PluginManifest,
  capability: PluginCapability
): boolean {
  return manifest.capabilities.includes(capability);
}

export interface ManifestValidationResult {
  ok: boolean;
  manifest?: PluginManifest;
  error?: string;
}

/** Validates a declarative third-party JSON plugin manifest safely with zero eval. */
export function validatePluginManifest(rawJson: string): ManifestValidationResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { ok: false, error: 'Invalid JSON syntax.' };
  }

  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, error: 'Manifest must be a JSON object.' };
  }

  const obj = parsed as Record<string, unknown>;
  const id = typeof obj.id === 'string' ? obj.id.trim() : '';
  const name = typeof obj.name === 'string' ? obj.name.trim() : '';
  const version = typeof obj.version === 'string' ? obj.version.trim() : '';
  const author = typeof obj.author === 'string' ? obj.author.trim() : 'Community';
  const description = typeof obj.description === 'string' ? obj.description.trim() : '';

  if (!/^[a-z0-9][a-z0-9._-]{2,60}$/i.test(id)) {
    return {
      ok: false,
      error: 'Plugin id must be 3–61 characters using letters, numbers, dots, dashes, or underscores.',
    };
  }
  if (id === HARNESS_PLUGIN_ID) {
    return { ok: false, error: 'Reserved built-in plugin id.' };
  }
  if (!name || name.length > 60) {
    return { ok: false, error: 'Plugin name is required (max 60 characters).' };
  }
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    return { ok: false, error: 'Version must follow semver (e.g., 1.0.0).' };
  }

  const rawCaps = Array.isArray(obj.capabilities) ? obj.capabilities : [];
  const capabilities: PluginCapability[] = [];
  for (const c of rawCaps) {
    if (typeof c !== 'string' || !VALID_CAPABILITIES.has(c)) {
      return { ok: false, error: `Unknown capability scope: "${String(c)}".` };
    }
    if (!capabilities.includes(c as PluginCapability)) {
      capabilities.push(c as PluginCapability);
    }
  }

  const rawCmds = Array.isArray(obj.commands) ? obj.commands : [];
  const commands = rawCmds
    .filter((cmd): cmd is Record<string, unknown> => Boolean(cmd && typeof cmd === 'object'))
    .map((cmd) => ({
      id: typeof cmd.id === 'string' ? cmd.id.trim() : `cmd-${Math.random().toString(36).slice(2, 6)}`,
      label: typeof cmd.label === 'string' ? cmd.label.trim() : 'Run command',
    }))
    .slice(0, 12);

  let widgetSlot: PluginManifest['widgetSlot'];
  if (obj.widgetSlot !== undefined) {
    if (!obj.widgetSlot || typeof obj.widgetSlot !== 'object') {
      return { ok: false, error: 'widgetSlot must be an object with title and htmlContent.' };
    }
    const ws = obj.widgetSlot as Record<string, unknown>;
    const title = typeof ws.title === 'string' ? ws.title.trim() : '';
    const htmlContent = typeof ws.htmlContent === 'string' ? ws.htmlContent.trim() : '';
    if (!title || !htmlContent) {
      return { ok: false, error: 'widgetSlot requires non-empty title and htmlContent.' };
    }
    if (htmlContent.length > 8192) {
      return { ok: false, error: 'widgetSlot htmlContent exceeds 8 KB limit.' };
    }
    if (
      /<script|<iframe|<object|<embed|<applet|<meta|<base|<link|<form|<svg|<math|\bon[a-z]+\s*=|window\.parent|window\.top|\bparent\.|\btop\.|document\.cookie|localStorage|sessionStorage|indexedDB|javascript:|vbscript:/i.test(
        htmlContent
      )
    ) {
      return {
        ok: false,
        error: 'widgetSlot only allows declarative HTML/CSS with no scripts, handlers, embeds, or storage access.',
      };
    }
    const rawH = typeof ws.heightPx === 'number' ? ws.heightPx : 160;
    widgetSlot = {
      title: title.slice(0, 64),
      htmlContent,
      heightPx: Math.max(96, Math.min(420, Math.round(rawH))),
    };
  }

  return {
    ok: true,
    manifest: {
      id,
      name,
      version,
      author: author.slice(0, 50),
      description: description.slice(0, 280),
      kind: 'extension',
      capabilities,
      commands,
      widgetSlot,
      builtIn: false,
    },
  };
}

export const SAMPLE_PLUGIN_MANIFEST_JSON = JSON.stringify(
  {
    id: 'community.weekly-review',
    name: 'Weekly Review Helper',
    version: '1.0.0',
    author: 'Your Name',
    description: 'Adds a sandboxed declarative checklist widget on Home and summarizes weekly Calendar events.',
    capabilities: ['calendar:read', 'docs:write'],
    commands: [{ id: 'weekly.draft', label: 'Draft Weekly Review' }],
    widgetSlot: {
      title: 'Weekly Review Checklist',
      heightPx: 120,
      htmlContent:
        '<details open><summary>Friday review items</summary><ul><li>Clear open inbox threads</li><li>Archive completed board cards</li><li>Verify latest encrypted vault backup</li></ul></details>',
    },
  },
  null,
  2
);
