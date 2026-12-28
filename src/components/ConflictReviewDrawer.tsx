/**
 * @file ConflictReviewDrawer.tsx
 * @description Side-by-side sync conflict review drawer allowing users to compare
 * local vs remote versions and resolve with Keep Mine, Accept Remote, or Keep Both.
 */

import React from 'react';
import { GitMerge, X } from 'lucide-react';
import type { SyncConflictItem } from '../core/syncCoordinator';
import { Button, IconButton } from './ui/primitives';

interface ConflictReviewDrawerProps {
  open: boolean;
  conflicts: SyncConflictItem[];
  onClose: () => void;
  onResolve: (conflictId: string, choice: 'mine' | 'remote' | 'both') => void;
}

export const ConflictReviewDrawer: React.FC<ConflictReviewDrawerProps> = ({
  open,
  conflicts,
  onClose,
  onResolve,
}) => {
  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      <div className="nw-backdrop fixed inset-0" onClick={onClose} />
      <aside
        className="relative z-10 flex h-full w-full max-w-[540px] flex-col border-l"
        style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-strong)' }}
        role="dialog"
        aria-label="Sync conflict review"
      >
        <div
          className="flex h-[48px] shrink-0 items-center justify-between border-b px-4"
          style={{ borderColor: 'var(--border-hairline)' }}
        >
          <div className="flex items-center gap-2">
            <GitMerge className="h-4 w-4" strokeWidth={1.5} style={{ color: 'var(--semantic-warn)' }} />
            <h2 className="text-[13px] font-semibold">
              Sync Conflicts ({conflicts.length})
            </h2>
          </div>
          <IconButton size="xs" onClick={onClose} aria-label="Close conflict review">
            <X className="h-4 w-4" strokeWidth={1.5} />
          </IconButton>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
          {conflicts.length === 0 ? (
            <p className="py-12 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
              All devices are in sync with zero unresolved conflicts.
            </p>
          ) : (
            conflicts.map((c) => (
              <div
                key={c.id}
                className="rounded-[8px] border p-4"
                style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-hairline)' }}
              >
                <div className="mb-3 flex items-baseline justify-between gap-2">
                  <p className="truncate text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                    {c.title}
                  </p>
                  <span className="shrink-0 font-mono-tabular text-[11px]" style={{ color: 'var(--text-faint)' }}>
                    {c.kind}
                  </span>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div
                    className="rounded-[6px] border p-3"
                    style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-hairline)' }}
                  >
                    <div className="mb-1.5 flex items-center justify-between text-[11px]">
                      <span className="font-medium" style={{ color: 'var(--text-secondary)' }}>
                        This Device
                      </span>
                      <span className="font-mono-tabular" style={{ color: 'var(--text-faint)' }}>
                        {new Date(c.localUpdatedAt).toLocaleTimeString()}
                      </span>
                    </div>
                    <p className="line-clamp-5 text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                      {c.localPreview || 'Empty content'}
                    </p>
                  </div>

                  <div
                    className="rounded-[6px] border p-3"
                    style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-hairline)' }}
                  >
                    <div className="mb-1.5 flex items-center justify-between text-[11px]">
                      <span className="font-medium" style={{ color: 'var(--accent)' }}>
                        {c.remoteDeviceId || 'Remote Device'}
                      </span>
                      <span className="font-mono-tabular" style={{ color: 'var(--text-faint)' }}>
                        {new Date(c.remoteUpdatedAt).toLocaleTimeString()}
                      </span>
                    </div>
                    <p className="line-clamp-5 text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                      {c.remotePreview || 'Empty content'}
                    </p>
                  </div>
                </div>

                <div className="mt-3 flex flex-wrap justify-end gap-2">
                  <Button variant="secondary" size="xs" onClick={() => onResolve(c.id, 'mine')}>
                    Keep Mine
                  </Button>
                  <Button variant="secondary" size="xs" onClick={() => onResolve(c.id, 'both')}>
                    Keep Both
                  </Button>
                  <Button variant="primary" size="xs" onClick={() => onResolve(c.id, 'remote')}>
                    Accept Remote
                  </Button>
                </div>
              </div>
            ))
          )}
        </div>
      </aside>
    </div>
  );
};
