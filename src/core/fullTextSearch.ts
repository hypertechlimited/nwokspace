/**
 * @file fullTextSearch.ts
 * @description Pure in-memory full-text search index across unlocked Afno Docs,
 * Mail, Sheets, Boards, Drive, Contacts, and Calendar events.
 * Never writes plaintext indexes to localStorage; wiped immediately on vault lock.
 */

import type {
  BoardRecord,
  CalendarEventRecord,
  ContactRecord,
  DocRecord,
  DriveNode,
  InboxMessage,
  SheetRecord,
} from './types';

export interface FullTextHit {
  id: string;
  kind: 'doc' | 'message' | 'sheet' | 'board' | 'calendar' | 'drive' | 'contact';
  title: string;
  snippet: string;
  docId?: string;
  peerHandle?: string;
  resourceId?: string;
  parentId?: string | null;
}

const docTextCache = new Map<string, string>();

function stripHtml(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function indexUnlockedDocHtml(docId: string, html: string): void {
  if (!docId) return;
  docTextCache.set(docId, stripHtml(html));
}

export function removeIndexedDocHtml(docId: string): void {
  docTextCache.delete(docId);
}

export function clearInMemorySearchIndex(): void {
  docTextCache.clear();
}

function makeSnippet(text: string, query: string): string {
  const lower = text.toLowerCase();
  const idx = lower.indexOf(query.toLowerCase());
  if (idx === -1) return text.slice(0, 96);
  const start = Math.max(0, idx - 28);
  const end = Math.min(text.length, idx + query.length + 52);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  return `${prefix}${text.slice(start, end)}${suffix}`;
}

export function searchFullTextContent(
  query: string,
  docs: DocRecord[],
  messages: InboxMessage[],
  limit = 12,
  extras?: {
    sheets?: SheetRecord[];
    boards?: BoardRecord[];
    calendarEvents?: CalendarEventRecord[];
    driveNodes?: DriveNode[];
    contacts?: ContactRecord[];
  }
): FullTextHit[] {
  const q = query.trim().toLowerCase();
  if (q.length < 2) return [];

  const hits: FullTextHit[] = [];

  for (const doc of docs) {
    if (doc.lockMeta) continue;
    const plain = docTextCache.get(doc.id) ?? '';
    const haystack = `${doc.title} ${doc.previewText} ${plain}`.toLowerCase();
    if (!haystack.includes(q)) continue;
    hits.push({
      id: `ft-doc-${doc.id}`,
      kind: 'doc',
      docId: doc.id,
      resourceId: doc.id,
      title: doc.title || 'Untitled Document',
      snippet: makeSnippet(plain || doc.previewText || doc.title, q),
    });
    if (hits.length >= Math.floor(limit / 2)) break;
  }

  for (const msg of messages) {
    const haystack = `${msg.subject ?? ''} ${msg.body}`.toLowerCase();
    if (!haystack.includes(q)) continue;
    hits.push({
      id: `ft-msg-${msg.id}`,
      kind: 'message',
      peerHandle: msg.peerHandle,
      title: msg.subject || msg.peerHandle,
      snippet: makeSnippet(msg.body, q),
    });
    if (hits.length >= limit) break;
  }

  for (const sheet of extras?.sheets ?? []) {
    const values = Object.values(sheet.cells).join(' ');
    const haystack = `${sheet.title} ${values}`.toLowerCase();
    if (!haystack.includes(q)) continue;
    hits.push({
      id: `ft-sheet-${sheet.id}`,
      kind: 'sheet',
      resourceId: sheet.id,
      title: sheet.title || 'Untitled Sheet',
      snippet: makeSnippet(values || sheet.title, q),
    });
    if (hits.length >= limit) break;
  }

  for (const board of extras?.boards ?? []) {
    const cardText = board.cards.map((c) => `${c.title} ${c.description ?? ''}`).join(' · ');
    const haystack = `${board.title} ${cardText}`.toLowerCase();
    if (!haystack.includes(q)) continue;
    hits.push({
      id: `ft-board-${board.id}`,
      kind: 'board',
      resourceId: board.id,
      title: board.title || 'Kanban Board',
      snippet: makeSnippet(cardText || board.title, q),
    });
    if (hits.length >= limit) break;
  }

  for (const ev of extras?.calendarEvents ?? []) {
    const haystack = `${ev.title} ${ev.location ?? ''} ${ev.notes ?? ''}`.toLowerCase();
    if (!haystack.includes(q)) continue;
    hits.push({
      id: `ft-cal-${ev.id}`,
      kind: 'calendar',
      resourceId: ev.id,
      title: ev.title,
      snippet: `${ev.date} ${ev.allDay ? 'All day' : ev.startTime}${ev.location ? ` · ${ev.location}` : ''}`,
    });
    if (hits.length >= limit) break;
  }

  return hits.slice(0, limit);
}
