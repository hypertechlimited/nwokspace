import React, { useMemo, useState } from 'react';
import { CheckSquare, ExternalLink, Lock, Square } from 'lucide-react';
import { Button, EmptyState, SegmentedControl } from '../../components/ui/primitives';
import type { DocRecord } from '../../core/types';

export interface AggregatedTaskItem {
  id: string;
  docId: string;
  docTitle: string;
  text: string;
  checked: boolean;
  indexInDoc: number;
}

interface TasksPanelProps {
  docs: DocRecord[];
  docHtmlMap: Record<string, string>;
  onOpenDoc: (docId: string) => void;
  onToggleTask: (docId: string, indexInDoc: number, nextChecked: boolean) => void;
}

export function extractTasksFromHtml(doc: DocRecord, html: string): AggregatedTaskItem[] {
  if (!html || doc.lockMeta) return [];
  const items: AggregatedTaskItem[] = [];
  const parser = new DOMParser();
  const parsed = parser.parseFromString(html, 'text/html');
  const nodes = parsed.querySelectorAll('li[data-type="taskItem"]');
  nodes.forEach((node, idx) => {
    const checked = node.getAttribute('data-checked') === 'true';
    const text = (node.textContent || '').replace(/\s+/g, ' ').trim();
    if (!text) return;
    items.push({
      id: `${doc.id}-task-${idx}`,
      docId: doc.id,
      docTitle: doc.title || 'Untitled Document',
      text,
      checked,
      indexInDoc: idx,
    });
  });
  return items;
}

export const TasksPanel: React.FC<TasksPanelProps> = ({
  docs,
  docHtmlMap,
  onOpenDoc,
  onToggleTask,
}) => {
  const [filter, setFilter] = useState<'open' | 'done' | 'all'>('open');

  const allTasks = useMemo(() => {
    const out: AggregatedTaskItem[] = [];
    for (const doc of docs) {
      if (doc.lockMeta) continue;
      const html = docHtmlMap[doc.id] ?? '';
      out.push(...extractTasksFromHtml(doc, html));
    }
    return out;
  }, [docs, docHtmlMap]);

  const lockedCount = useMemo(() => docs.filter((d) => Boolean(d.lockMeta)).length, [docs]);
  const openCount = allTasks.filter((t) => !t.checked).length;
  const doneCount = allTasks.length - openCount;

  const visible = useMemo(() => {
    if (filter === 'open') return allTasks.filter((t) => !t.checked);
    if (filter === 'done') return allTasks.filter((t) => t.checked);
    return allTasks;
  }, [allTasks, filter]);

  const groupedByDoc = useMemo(() => {
    const map = new Map<string, { docTitle: string; items: AggregatedTaskItem[] }>();
    for (const item of visible) {
      const existing = map.get(item.docId);
      if (existing) existing.items.push(item);
      else map.set(item.docId, { docTitle: item.docTitle, items: [item] });
    }
    return Array.from(map.entries());
  }, [visible]);

  return (
    <div className="mx-auto max-w-3xl p-5 sm:p-8 nw-animate-in">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-[18px] font-semibold tracking-[-0.02em]">Workspace Tasks</h2>
          <p className="mt-0.5 text-xs" style={{ color: 'var(--text-muted)' }}>
            Aggregated checklist items across unlocked documents.
            {lockedCount > 0 ? ` (${lockedCount} locked doc${lockedCount === 1 ? '' : 's'} hidden)` : ''}
          </p>
        </div>
        <SegmentedControl
          ariaLabel="Filter tasks"
          value={filter}
          onChange={setFilter}
          options={[
            { value: 'open', label: `Open (${openCount})` },
            { value: 'done', label: `Done (${doneCount})` },
            { value: 'all', label: `All (${allTasks.length})` },
          ]}
        />
      </div>

      {lockedCount > 0 && (
        <div
          className="mt-4 flex items-center gap-2 rounded-[6px] border px-3 py-2 text-[11.5px]"
          style={{
            borderColor: 'var(--border-hairline)',
            backgroundColor: 'var(--bg-rail)',
            color: 'var(--text-muted)',
          }}
        >
          <Lock className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} />
          <span>Passphrase-locked documents are excluded until unlocked.</span>
        </div>
      )}

      {groupedByDoc.length === 0 ? (
        <EmptyState
          icon={<CheckSquare className="h-4 w-4" strokeWidth={1.5} />}
          title={allTasks.length === 0 ? 'No tasks yet' : 'No matching tasks'}
          description={
            allTasks.length === 0
              ? 'Insert a task list inside any document (type /task) and it will automatically appear here.'
              : 'Try switching the filter above to see completed or open items.'
          }
          className="mt-8"
        />
      ) : (
        <div className="mt-6 space-y-4">
          {groupedByDoc.map(([docId, group]) => (
            <section
              key={docId}
              className="rounded-[8px] border"
              style={{
                borderColor: 'var(--border-hairline)',
                backgroundColor: 'var(--bg-rail)',
              }}
            >
              <div
                className="flex items-center justify-between gap-2 border-b px-3.5 py-2.5"
                style={{ borderColor: 'var(--border-hairline)' }}
              >
                <span className="truncate text-[12.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
                  {group.docTitle}
                </span>
                <Button variant="ghost" size="xs" onClick={() => onOpenDoc(docId)}>
                  Open Doc
                  <ExternalLink className="h-3 w-3" strokeWidth={1.5} />
                </Button>
              </div>
              <ul className="divide-y" style={{ borderColor: 'var(--border-hairline)' }}>
                {group.items.map((item) => (
                  <li key={item.id} className="flex items-center gap-2.5 px-3.5 py-2 text-xs">
                    <button
                      type="button"
                      onClick={() => onToggleTask(item.docId, item.indexInDoc, !item.checked)}
                      aria-label={item.checked ? 'Mark incomplete' : 'Mark complete'}
                      className="shrink-0 transition-opacity hover:opacity-100"
                      style={{ color: item.checked ? 'var(--semantic-ok)' : 'var(--text-faint)' }}
                    >
                      {item.checked ? (
                        <CheckSquare className="h-3.5 w-3.5" strokeWidth={1.5} />
                      ) : (
                        <Square className="h-3.5 w-3.5" strokeWidth={1.5} />
                      )}
                    </button>
                    <span
                      className={`min-w-0 flex-1 ${item.checked ? 'line-through opacity-60' : ''}`}
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      {item.text}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}
    </div>
  );
};
