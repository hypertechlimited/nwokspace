import React, { useMemo, useState } from 'react';
import { History, RotateCcw } from 'lucide-react';
import { formatRelativeTime } from '../../core/db';
import { htmlToMarkdown } from '../../core/exportHelpers';
import type { DocVersionSnapshot } from '../../core/types';
import { Button, ModalFrame } from '../../components/ui/primitives';
import { computeLineDiff } from './docMarkdown';

interface DocDiffModalProps {
  open: boolean;
  onClose: () => void;
  docTitle: string;
  currentHtml: string;
  snapshots: DocVersionSnapshot[];
  onRestoreSnapshot: (snap: DocVersionSnapshot) => void;
}

export const DocDiffModal: React.FC<DocDiffModalProps> = ({
  open,
  onClose,
  docTitle,
  currentHtml,
  snapshots,
  onRestoreSnapshot,
}) => {
  const [selectedId, setSelectedId] = useState<string | null>(snapshots[0]?.id ?? null);

  const selected = useMemo(
    () => snapshots.find((s) => s.id === selectedId) ?? snapshots[0] ?? null,
    [snapshots, selectedId]
  );

  const diffLines = useMemo(() => {
    if (!selected) return [];
    const oldMd = htmlToMarkdown(selected.html);
    const curMd = htmlToMarkdown(currentHtml);
    return computeLineDiff(oldMd, curMd);
  }, [selected, currentHtml]);

  const stats = useMemo(() => {
    let added = 0;
    let removed = 0;
    for (const line of diffLines) {
      if (line.kind === 'add') added += 1;
      else if (line.kind === 'remove') removed += 1;
    }
    return { added, removed };
  }, [diffLines]);

  return (
    <ModalFrame
      open={open}
      onClose={onClose}
      ariaLabel="Compare document versions"
      maxWidthClass="max-w-3xl"
    >
      <div className="flex max-h-[82vh] flex-col">
        <div
          className="flex items-center justify-between border-b px-5 py-3.5"
          style={{ borderColor: 'var(--border-hairline)' }}
        >
          <div className="flex items-center gap-2">
            <History className="h-4 w-4" strokeWidth={1.5} style={{ color: 'var(--accent)' }} />
            <div>
              <h3 className="text-[13.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                Version Diff — {docTitle || 'Untitled Document'}
              </h3>
              <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                Comparing selected snapshot against current draft
              </p>
            </div>
          </div>
          {selected && (
            <div className="flex items-center gap-3 text-[11px] font-mono-tabular">
              <span style={{ color: 'var(--semantic-ok)' }}>+{stats.added}</span>
              <span style={{ color: 'var(--semantic-err)' }}>−{stats.removed}</span>
            </div>
          )}
        </div>

        {snapshots.length === 0 ? (
          <div className="p-8 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
            No snapshots saved yet. Use "Save Snapshot" to track changes and compare versions.
          </div>
        ) : (
          <div className="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-[210px_minmax(0,1fr)]">
            <div
              className="overflow-y-auto border-b md:border-r md:border-b-0"
              style={{
                borderColor: 'var(--border-hairline)',
                backgroundColor: 'var(--bg-rail)',
              }}
            >
              {snapshots.map((snap) => {
                const active = selected?.id === snap.id;
                return (
                  <button
                    key={snap.id}
                    type="button"
                    onClick={() => setSelectedId(snap.id)}
                    className="flex w-full flex-col border-b px-3.5 py-2.5 text-left transition-colors"
                    style={{
                      borderColor: 'var(--border-hairline)',
                      backgroundColor: active ? 'var(--bg-active)' : 'transparent',
                    }}
                  >
                    <span
                      className="truncate text-xs font-medium"
                      style={{ color: active ? 'var(--text-primary)' : 'var(--text-secondary)' }}
                    >
                      {snap.label}
                    </span>
                    <span
                      className="font-mono-tabular mt-0.5 text-[10.5px]"
                      style={{ color: 'var(--text-faint)' }}
                    >
                      {formatRelativeTime(snap.createdAt)} · {snap.wordCount}w
                    </span>
                  </button>
                );
              })}
            </div>

            <div className="overflow-y-auto p-4">
              <div
                className="overflow-x-auto rounded-[6px] border font-mono-tabular text-[11.5px]"
                style={{
                  borderColor: 'var(--border-hairline)',
                  backgroundColor: 'var(--bg-input)',
                }}
              >
                {diffLines.length === 0 ? (
                  <p className="p-4 text-xs" style={{ color: 'var(--text-muted)' }}>
                    Snapshot matches the current document.
                  </p>
                ) : (
                  diffLines.map((line, idx) => (
                    <div
                      key={idx}
                      className="flex items-start gap-2 px-2.5 py-0.5 leading-relaxed"
                      style={{
                        backgroundColor:
                          line.kind === 'add'
                            ? 'var(--semantic-ok-subtle)'
                            : line.kind === 'remove'
                              ? 'var(--semantic-err-subtle)'
                              : 'transparent',
                        color:
                          line.kind === 'add'
                            ? 'var(--semantic-ok)'
                            : line.kind === 'remove'
                              ? 'var(--semantic-err)'
                              : 'var(--text-secondary)',
                      }}
                    >
                      <span
                        className="w-7 shrink-0 select-none text-right opacity-60"
                      >
                        {line.oldLine ?? ''}
                      </span>
                      <span
                        className="w-7 shrink-0 select-none text-right opacity-60"
                      >
                        {line.newLine ?? ''}
                      </span>
                      <span className="w-3 shrink-0 select-none font-semibold">
                        {line.kind === 'add' ? '+' : line.kind === 'remove' ? '−' : ' '}
                      </span>
                      <span className="whitespace-pre-wrap break-words">{line.text || ' '}</span>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        )}

        <div
          className="flex items-center justify-between border-t px-5 py-3"
          style={{ borderColor: 'var(--border-hairline)' }}
        >
          <Button variant="ghost" size="sm" onClick={onClose}>
            Close
          </Button>
          {selected && (
            <Button
              variant="primary"
              size="sm"
              onClick={() => {
                onRestoreSnapshot(selected);
                onClose();
              }}
            >
              <RotateCcw className="h-3.5 w-3.5" strokeWidth={1.5} />
              Restore "{selected.label}"
            </Button>
          )}
        </div>
      </div>
    </ModalFrame>
  );
};
