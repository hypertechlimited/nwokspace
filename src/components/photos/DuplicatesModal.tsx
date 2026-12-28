/**
 * @file DuplicatesModal.tsx
 * @description Clean modal for reviewing exact SHA-256 duplicates and perceptual
 * burst clusters with 1-click "Keep Best & Trash Extras".
 */

import React from 'react';
import { Check, Copy, Trash2 } from 'lucide-react';
import { formatBytes } from '../../core/db';
import type { DuplicateGroup } from '../../core/photoDedup';
import { Button, ModalFrame } from '../ui/primitives';

interface DuplicatesModalProps {
  open: boolean;
  groups: DuplicateGroup[];
  scanning: boolean;
  onClose: () => void;
  onTrashExtras: (trashIds: string[]) => Promise<void>;
}

export const DuplicatesModal: React.FC<DuplicatesModalProps> = ({
  open,
  groups,
  scanning,
  onClose,
  onTrashExtras,
}) => {
  const totalExtras = groups.reduce((acc, g) => acc + Math.max(0, g.items.length - 1), 0);

  const handleTrashAllExtras = async () => {
    const ids: string[] = [];
    for (const g of groups) {
      for (const item of g.items) {
        if (item.id !== g.recommendedKeepId) ids.push(item.id);
      }
    }
    if (ids.length > 0) await onTrashExtras(ids);
  };

  return (
    <ModalFrame open={open} onClose={onClose} ariaLabel="Clean duplicate and burst photos" maxWidthClass="max-w-xl">
      <div className="p-5">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-[14px] font-semibold">Duplicates &amp; Burst Cleanup</h2>
            <p className="mt-1 text-xs" style={{ color: 'var(--text-muted)' }}>
              Compares exact SHA-256 hashes and local perceptual similarity without leaving your device.
            </p>
          </div>
          {totalExtras > 0 && (
            <Button variant="danger" size="xs" onClick={() => void handleTrashAllExtras()}>
              <Trash2 className="h-3.5 w-3.5" strokeWidth={1.5} />
              Trash All Extras ({totalExtras})
            </Button>
          )}
        </div>

        <div className="mt-4 max-h-[55vh] space-y-3 overflow-y-auto pr-1">
          {scanning ? (
            <p className="py-10 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
              Scanning encrypted library locally…
            </p>
          ) : groups.length === 0 ? (
            <div className="py-10 text-center">
              <Check className="mx-auto mb-2 h-6 w-6" strokeWidth={1.5} style={{ color: 'var(--semantic-ok)' }} />
              <p className="text-xs font-medium">No duplicates or burst groups found.</p>
            </div>
          ) : (
            groups.map((g) => (
              <div
                key={g.groupId}
                className="rounded-[8px] border p-3"
                style={{ backgroundColor: 'var(--bg-rail)', borderColor: 'var(--border-hairline)' }}
              >
                <div className="mb-2 flex items-center justify-between text-[11px]">
                  <span className="flex items-center gap-1.5 font-medium" style={{ color: 'var(--text-secondary)' }}>
                    <Copy className="h-3.5 w-3.5" strokeWidth={1.5} />
                    {g.reason === 'exact' ? 'Exact duplicate' : 'Similar burst'} ({g.items.length})
                  </span>
                  <Button
                    variant="secondary"
                    size="xs"
                    onClick={() =>
                      void onTrashExtras(
                        g.items.filter((i) => i.id !== g.recommendedKeepId).map((i) => i.id)
                      )
                    }
                  >
                    Keep Best &amp; Trash {g.items.length - 1}
                  </Button>
                </div>

                <div className="divide-y" style={{ borderColor: 'var(--border-hairline)' }}>
                  {g.items.map((item) => {
                    const keep = item.id === g.recommendedKeepId;
                    return (
                      <div key={item.id} className="flex items-center justify-between py-1.5 text-xs">
                        <span className="truncate pr-2" style={{ color: keep ? 'var(--text-primary)' : 'var(--text-muted)' }}>
                          {item.name}
                        </span>
                        <span className="shrink-0 font-mono-tabular text-[11px]" style={{ color: keep ? 'var(--semantic-ok)' : 'var(--text-faint)' }}>
                          {keep ? 'Keep · ' : ''}
                          {formatBytes(item.sizeBytes)}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))
          )}
        </div>

        <div className="mt-4 flex justify-end">
          <Button variant="ghost" size="sm" onClick={onClose}>
            Close
          </Button>
        </div>
      </div>
    </ModalFrame>
  );
};
