/**
 * @file knowledgeIndex.ts
 * @description Unified cross-module knowledge graph & backlinks indexer for Afno.
 * Connects unlocked Docs, Contacts, Calendar Events, Drive Files, and Inbox Threads
 * via [[Item Title]] wiki-links, @handle mentions, and message attachment references.
 * Passphrase-locked Doc contents are never indexed or exposed.
 */

import { formatCleanHandle } from './hybridIdentity';
import type {
  CalendarEventRecord,
  ContactRecord,
  DocRecord,
  DriveNode,
  InboxMessage,
} from './types';

export type KnowledgeNodeKind = 'doc' | 'contact' | 'event' | 'drive' | 'inbox';

export interface KnowledgeNode {
  id: string;
  rawId: string;
  kind: KnowledgeNodeKind;
  title: string;
  subtitle?: string;
  degree: number;
  locked?: boolean;
}

export interface KnowledgeEdge {
  from: string;
  to: string;
  relation: 'wikilink' | 'mention' | 'attachment';
}

export interface DocBacklinkItem {
  sourceId: string;
  sourceKind: KnowledgeNodeKind;
  sourceTitle: string;
  relation: 'wikilink' | 'mention' | 'attachment';
  snippet?: string;
}

export function extractWikiLinks(text: string): string[] {
  const regex = /\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g;
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = regex.exec(text)) !== null) {
    const t = m[1].trim().toLowerCase();
    if (t) out.push(t);
  }
  return out;
}

export function extractMentions(text: string): string[] {
  const regex = /(?:^|[\s(>])@([a-z0-9._-]+(?:@[a-z0-9.-]+)?)/gi;
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = regex.exec(text)) !== null) {
    const handle = m[1].trim().toLowerCase();
    if (handle.length >= 2) out.push(handle);
  }
  return out;
}

export interface UnifiedGraphInput {
  docs: DocRecord[];
  docHtmlMap: Record<string, string>;
  contacts: ContactRecord[];
  events: CalendarEventRecord[];
  driveNodes: DriveNode[];
  messages: InboxMessage[];
}

export function buildUnifiedKnowledgeGraph(input: UnifiedGraphInput): {
  nodes: KnowledgeNode[];
  edges: KnowledgeEdge[];
} {
  const { docs, docHtmlMap, contacts, events, driveNodes, messages } = input;
  const nodesMap = new Map<string, KnowledgeNode>();
  const titleLookup = new Map<string, string>();
  const handleLookup = new Map<string, string>();

  for (const d of docs) {
    const nodeId = `doc:${d.id}`;
    const title = d.lockMeta ? 'Locked Document' : d.title || 'Untitled Document';
    nodesMap.set(nodeId, {
      id: nodeId,
      rawId: d.id,
      kind: 'doc',
      title,
      subtitle: d.lockMeta ? 'Encrypted' : 'Doc',
      degree: 0,
      locked: Boolean(d.lockMeta),
    });
    if (!d.lockMeta) {
      titleLookup.set(title.trim().toLowerCase(), nodeId);
    }
  }

  for (const c of contacts) {
    const nodeId = `contact:${c.id}`;
    const clean = formatCleanHandle(c.handle);
    const label = c.displayName || clean;
    nodesMap.set(nodeId, {
      id: nodeId,
      rawId: c.id,
      kind: 'contact',
      title: label,
      subtitle: clean,
      degree: 0,
    });
    titleLookup.set(label.trim().toLowerCase(), nodeId);
    titleLookup.set(clean.toLowerCase(), nodeId);
    handleLookup.set(clean.toLowerCase(), nodeId);
    const localPart = clean.split('@')[0];
    if (localPart) handleLookup.set(localPart.toLowerCase(), nodeId);
  }

  for (const ev of events.slice(0, 40)) {
    const nodeId = `event:${ev.id}`;
    nodesMap.set(nodeId, {
      id: nodeId,
      rawId: ev.id,
      kind: 'event',
      title: ev.title,
      subtitle: ev.date,
      degree: 0,
    });
    titleLookup.set(ev.title.trim().toLowerCase(), nodeId);
  }

  for (const f of driveNodes.filter((n) => n.type === 'file').slice(0, 40)) {
    const nodeId = `drive:${f.id}`;
    nodesMap.set(nodeId, {
      id: nodeId,
      rawId: f.id,
      kind: 'drive',
      title: f.name,
      subtitle: 'Drive file',
      degree: 0,
    });
    titleLookup.set(f.name.trim().toLowerCase(), nodeId);
  }

  // Deduplicate inbox threads by peerHandle
  const latestByPeer = new Map<string, InboxMessage>();
  for (const m of messages) {
    const prev = latestByPeer.get(m.peerHandle);
    if (!prev || m.timestamp > prev.timestamp) latestByPeer.set(m.peerHandle, m);
  }
  for (const [peerHandle, msg] of latestByPeer.entries()) {
    const clean = formatCleanHandle(peerHandle);
    const nodeId = `inbox:${peerHandle}`;
    nodesMap.set(nodeId, {
      id: nodeId,
      rawId: peerHandle,
      kind: 'inbox',
      title: clean,
      subtitle: msg.subject || 'Thread',
      degree: 0,
    });
  }

  const edgeKeys = new Set<string>();
  const edges: KnowledgeEdge[] = [];
  const addEdge = (from: string, to: string, relation: KnowledgeEdge['relation']) => {
    if (!from || !to || from === to) return;
    if (!nodesMap.has(from) || !nodesMap.has(to)) return;
    const key = `${from}->${to}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edges.push({ from, to, relation });
    nodesMap.get(from)!.degree += 1;
    nodesMap.get(to)!.degree += 1;
  };

  // Scan unlocked Docs for [[links]] and @mentions
  for (const d of docs) {
    if (d.lockMeta) continue;
    const fromId = `doc:${d.id}`;
    const text = `${docHtmlMap[d.id] ?? ''} ${d.previewText ?? ''}`;
    for (const ref of extractWikiLinks(text)) {
      const target = titleLookup.get(ref);
      if (target) addEdge(fromId, target, 'wikilink');
    }
    for (const handle of extractMentions(text)) {
      const target = handleLookup.get(handle);
      if (target) addEdge(fromId, target, 'mention');
    }
  }

  // Scan Calendar event notes for [[links]] and @mentions
  for (const ev of events.slice(0, 40)) {
    const fromId = `event:${ev.id}`;
    const text = `${ev.notes ?? ''} ${ev.location ?? ''}`;
    for (const ref of extractWikiLinks(text)) {
      const target = titleLookup.get(ref);
      if (target) addEdge(fromId, target, 'wikilink');
    }
    for (const handle of extractMentions(text)) {
      const target = handleLookup.get(handle);
      if (target) addEdge(fromId, target, 'mention');
    }
  }

  // Connect Inbox threads to Contacts and attached Docs/Drive files
  for (const m of messages) {
    const threadId = `inbox:${m.peerHandle}`;
    const contactId = handleLookup.get(formatCleanHandle(m.peerHandle).toLowerCase());
    if (contactId) addEdge(threadId, contactId, 'mention');
    for (const att of m.attachments ?? []) {
      if (att.kind === 'doc') {
        addEdge(threadId, `doc:${att.docId ?? att.nodeId}`, 'attachment');
      } else {
        addEdge(threadId, `drive:${att.nodeId}`, 'attachment');
      }
    }
    for (const ref of extractWikiLinks(m.body)) {
      const target = titleLookup.get(ref);
      if (target) addEdge(threadId, target, 'wikilink');
    }
  }

  return {
    nodes: Array.from(nodesMap.values()),
    edges,
  };
}

/** Finds incoming references (backlinks) pointing to a given Doc from across the workspace. */
export function computeDocBacklinks(
  targetDoc: DocRecord,
  input: UnifiedGraphInput
): DocBacklinkItem[] {
  if (targetDoc.lockMeta) return [];
  const targetTitle = (targetDoc.title || '').trim().toLowerCase();
  if (!targetTitle) return [];

  const results: DocBacklinkItem[] = [];
  const seen = new Set<string>();

  for (const d of input.docs) {
    if (d.id === targetDoc.id || d.lockMeta) continue;
    const text = `${input.docHtmlMap[d.id] ?? ''} ${d.previewText ?? ''}`;
    if (extractWikiLinks(text).includes(targetTitle)) {
      const key = `doc:${d.id}`;
      if (!seen.has(key)) {
        seen.add(key);
        results.push({
          sourceId: d.id,
          sourceKind: 'doc',
          sourceTitle: d.title || 'Untitled Document',
          relation: 'wikilink',
          snippet: d.previewText?.slice(0, 80),
        });
      }
    }
  }

  for (const ev of input.events) {
    const text = `${ev.notes ?? ''} ${ev.location ?? ''}`;
    if (extractWikiLinks(text).includes(targetTitle)) {
      const key = `event:${ev.id}`;
      if (!seen.has(key)) {
        seen.add(key);
        results.push({
          sourceId: ev.id,
          sourceKind: 'event',
          sourceTitle: `${ev.title} (${ev.date})`,
          relation: 'wikilink',
        });
      }
    }
  }

  for (const m of input.messages) {
    const attached = (m.attachments ?? []).some(
      (a) => a.kind === 'doc' && (a.docId === targetDoc.id || a.nodeId === targetDoc.id)
    );
    const linked = extractWikiLinks(m.body).includes(targetTitle);
    if (attached || linked) {
      const key = `inbox:${m.peerHandle}`;
      if (!seen.has(key)) {
        seen.add(key);
        results.push({
          sourceId: m.peerHandle,
          sourceKind: 'inbox',
          sourceTitle: formatCleanHandle(m.peerHandle),
          relation: attached ? 'attachment' : 'wikilink',
          snippet: m.subject || m.body.slice(0, 80),
        });
      }
    }
  }

  return results;
}
