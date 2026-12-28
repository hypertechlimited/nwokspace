/**
 * @file PhotoEmbedPicker.tsx
 * @description Picker modal allowing Afno Docs to embed encrypted Photos/Drive
 * images strictly by driveNodeId reference (zero inline base64 in CRDT state).
 */

import React, { useEffect, useState } from 'react';
import { Image as ImageIcon } from 'lucide-react';
import { db } from '../../core/db';
import type { DriveNode } from '../../core/types';
import { filterByVault, getActiveVaultId } from '../../core/vaultScope';
import { Button, ModalFrame } from '../ui/primitives';

interface PhotoEmbedPickerProps {
  open: boolean;
  onClose: () => void;
  onSelect: (node: DriveNode) => void;
}

export const PhotoEmbedPicker: React.FC<PhotoEmbedPickerProps> = ({
  open,
  onClose,
  onSelect,
}) => {
  const [nodes, setNodes] = useState<DriveNode[]>([]);

  useEffect(() => {
    if (!open) return;
    void db.driveNodes.toArray().then((all) => {
      const scoped = filterByVault(all, getActiveVaultId()).filter(
        (n) => n.type === 'file' && n.mimeType?.startsWith('image/')
      );
      scoped.sort((a, b) => b.updatedAt - a.updatedAt);
      setNodes(scoped.slice(0, 60));
    });
  }, [open]);

  return (
    <ModalFrame open={open} onClose={onClose} ariaLabel="Embed encrypted photo" maxWidthClass="max-w-lg">
      <div className="p-5">
        <div className="flex items-center gap-2">
          <ImageIcon className="h-4 w-4" strokeWidth={1.5} style={{ color: 'var(--accent)' }} />
          <h2 className="text-[14px] font-semibold">Embed Encrypted Photo</h2>
        </div>
        <p className="mt-1 text-xs" style={{ color: 'var(--text-muted)' }}>
          Only the secure Drive reference ID is stored in the doc—image bytes stay encrypted locally.
        </p>

        <div className="mt-4 max-h-[50vh] divide-y overflow-y-auto rounded-[6px] border" style={{ borderColor: 'var(--border-hairline)' }}>
          {nodes.length === 0 ? (
            <p className="py-8 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
              No encrypted images found in Drive or Photos yet.
            </p>
          ) : (
            nodes.map((node) => (
              <button
                key={node.id}
                type="button"
                onClick={() => {
                  onSelect(node);
                  onClose();
                }}
                className="flex w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left text-xs transition-colors hover:bg-[var(--bg-rail)]"
              >
                <span className="truncate font-medium" style={{ color: 'var(--text-primary)' }}>
                  {node.name}
                </span>
                <span className="shrink-0 font-mono-tabular text-[10.5px]" style={{ color: 'var(--text-faint)' }}>
                  {node.mimeType}
                </span>
              </button>
            ))
          )}
        </div>

        <div className="mt-4 flex justify-end">
          <Button variant="ghost" size="sm" onClick={onClose}>
            Cancel
          </Button>
        </div>
      </div>
    </ModalFrame>
  );
};
