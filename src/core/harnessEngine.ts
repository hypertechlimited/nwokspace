/**
 * @file harnessEngine.ts
 * @description Tiered local-first Agent Harness for Afno.
 *  - Tier 1 (Auto): Read-only summaries and SQL queries.
 *  - Tier 2 (Sandbox Draft): Creates draft Docs without touching external peers.
 *  - Tier 3 (Human Approval Gate): Blocks destructive/external actions until user clicks Approve.
 * Every execution, denial, or offline failure appends to db.harnessRuns.
 */

import { randomId } from './crypto';
import { db } from './db';
import { createDocWithSeed, escapeDocHtml } from './nativeApis';
import { purgeExpiredTrash } from './trash';
import type { HarnessRunRecord, HarnessTier } from './types';
import { filterByVault, getActiveVaultId } from './vaultScope';

export interface HarnessApprovalRequest {
  tool: string;
  tier: HarnessTier;
  description: string;
}

export interface HarnessToolDef {
  id: string;
  label: string;
  tier: HarnessTier;
  description: string;
}

export const BUILTIN_HARNESS_TOOLS: HarnessToolDef[] = [
  {
    id: 'workspace_summary',
    label: 'Workspace Summary',
    tier: 1,
    description: 'Reads counts across unlocked Docs, Inbox, Calendar, Drive, and Contacts.',
  },
  {
    id: 'contact_trust_check',
    label: 'Contact Trust Audit',
    tier: 1,
    description: 'Checks verified vs. unverified contacts and pending safety-number changes.',
  },
  {
    id: 'draft_digest_doc',
    label: 'Draft Workspace Digest',
    tier: 2,
    description: 'Creates a sandboxed summary Doc from unread Inbox messages and upcoming Calendar events.',
  },
  {
    id: 'purge_trash_gate',
    label: 'Purge All Trash',
    tier: 3,
    description: 'Permanently removes every item currently inside Trash. Cannot be undone.',
  },
];

export async function recordHarnessRun(
  skill: string,
  tier: HarnessTier,
  status: HarnessRunRecord['status'],
  summary: string,
  details?: string
): Promise<HarnessRunRecord> {
  const entry: HarnessRunRecord = {
    id: `run-${randomId(8)}`,
    skill,
    tier,
    status,
    summary,
    details,
    createdAt: Date.now(),
    vaultId: getActiveVaultId(),
  };
  await db.harnessRuns.put(entry);
  return entry;
}

export async function executeHarnessTool(
  toolId: string,
  requestApproval: (req: HarnessApprovalRequest) => Promise<boolean>
): Promise<{ ok: boolean; run: HarnessRunRecord; output?: string }> {
  const def = BUILTIN_HARNESS_TOOLS.find((t) => t.id === toolId);
  if (!def) {
    const run = await recordHarnessRun(toolId, 1, 'failed', 'Unknown Harness tool.');
    return { ok: false, run };
  }

  if (def.tier === 3) {
    const approved = await requestApproval({
      tool: def.label,
      tier: def.tier,
      description: def.description,
    });
    if (!approved) {
      const run = await recordHarnessRun(
        def.label,
        def.tier,
        'denied',
        'Blocked by human approval gate.'
      );
      return { ok: false, run };
    }
  }

  try {
    if (toolId === 'workspace_summary') {
      const [allDocs, allMsgs, allEvents, allNodes, allContacts] = await Promise.all([
        db.docs.toArray(),
        db.messages.toArray(),
        db.calendarEvents.toArray(),
        db.driveNodes.toArray(),
        db.contacts.toArray(),
      ]);
      const docs = filterByVault(allDocs);
      const msgs = filterByVault(allMsgs);
      const events = filterByVault(allEvents).length;
      const nodes = filterByVault(allNodes).length;
      const contactCount = filterByVault(allContacts).length;
      const unlockedDocs = docs.filter((d) => !d.lockMeta).length;
      const lockedDocs = docs.filter((d) => Boolean(d.lockMeta)).length;
      const unread = msgs.filter((m) => m.direction === 'in' && !m.readAt).length;
      const summary = `${unlockedDocs} unlocked docs (${lockedDocs} locked skipped), ${unread} unread messages, ${events} events, ${nodes} drive items, ${contactCount} contacts.`;
      const run = await recordHarnessRun(def.label, 1, 'completed', summary);
      return { ok: true, run, output: summary };
    }

    if (toolId === 'contact_trust_check') {
      const allContacts = filterByVault(await db.contacts.toArray());
      const verified = allContacts.filter((c) => c.verified).length;
      const changed = allContacts.filter((c) => Boolean(c.pendingKeyChange)).length;
      const unverified = allContacts.length - verified;
      const summary = `${verified} verified, ${unverified} unverified, ${changed} pending key-change alert(s) out of ${allContacts.length} contacts.`;
      const run = await recordHarnessRun(def.label, 1, 'completed', summary);
      return { ok: true, run, output: summary };
    }

    if (toolId === 'draft_digest_doc') {
      const [allDocs, allMsgs, allEvents] = await Promise.all([
        db.docs.toArray(),
        db.messages.toArray(),
        db.calendarEvents.orderBy('date').toArray(),
      ]);
      const docs = filterByVault(allDocs);
      const msgs = filterByVault(allMsgs);
      const events = filterByVault(allEvents);
      const unread = msgs.filter((m) => m.direction === 'in' && !m.readAt).length;
      const unlockedCount = docs.filter((d) => !d.lockMeta).length;
      const todayIso = new Date().toISOString().slice(0, 10);
      const upcoming = events.filter((e) => e.date >= todayIso).slice(0, 5);
      const dateStr = new Date().toLocaleDateString();

      const eventLines = upcoming.length
        ? upcoming.map((e) => `<li>${escapeDocHtml(e.date)} — ${escapeDocHtml(e.title)}</li>`).join('')
        : '<li>No upcoming calendar events.</li>';

      const html = [
        `<h1>Workspace Digest — ${escapeDocHtml(dateStr)}</h1>`,
        `<p>Generated locally by Afno Harness plugin (Tier 2 Sandbox Draft).</p>`,
        `<ul>`,
        `<li>Unlocked Docs: <strong>${unlockedCount}</strong></li>`,
        `<li>Unread Inbox messages: <strong>${unread}</strong></li>`,
        `</ul>`,
        `<h2>Upcoming Events</h2>`,
        `<ul>${eventLines}</ul>`,
      ].join('');

      const docId = await createDocWithSeed(
        `Digest ${todayIso}`,
        `Harness digest: ${unread} unread, ${upcoming.length} upcoming events.`,
        html
      );
      const summary = `Drafted "Digest ${todayIso}" in Docs (locked docs excluded).`;
      const run = await recordHarnessRun(def.label, 2, 'completed', summary, `doc:${docId}`);
      return { ok: true, run, output: summary };
    }

    if (toolId === 'purge_trash_gate') {
      const items = filterByVault(await db.trash.toArray());
      await purgeExpiredTrash();
      if (items.length) await db.trash.bulkDelete(items.map((x) => x.id));
      const summary = `Human approved permanent purge of ${items.length} Trash item(s).`;
      const run = await recordHarnessRun(def.label, 3, 'completed', summary);
      return { ok: true, run, output: summary };
    }

    const run = await recordHarnessRun(def.label, def.tier, 'failed', 'No executor wired.');
    return { ok: false, run };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Execution error.';
    const run = await recordHarnessRun(def.label, def.tier, 'failed', message);
    return { ok: false, run };
  }
}

export async function runLocalOllamaPrompt(
  baseUrl: string,
  model: string,
  prompt: string
): Promise<HarnessRunRecord> {
  const endpoint = `${baseUrl.replace(/\/+$/, '')}/api/generate`;
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 12_000);
  try {
    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: model || 'llama3.2', prompt, stream: false }),
      signal: controller.signal,
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status} from ${baseUrl}`);
    }
    const data = (await resp.json()) as { response?: string };
    const text = (data.response || '').trim();
    return recordHarnessRun(
      `Ollama (${model || 'llama3.2'})`,
      1,
      'completed',
      text.slice(0, 140) || 'Empty response from local model.',
      text
    );
  } catch {
    return recordHarnessRun(
      `Ollama (${model || 'llama3.2'})`,
      1,
      'offline',
      `Could not reach ${baseUrl}. Run Ollama locally with OLLAMA_ORIGINS="*".`
    );
  } finally {
    window.clearTimeout(timeout);
  }
}
