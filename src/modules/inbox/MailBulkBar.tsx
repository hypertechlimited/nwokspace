import React, { useState } from 'react';
import { CheckCheck, Mail, Star, Tag, Trash2, X } from 'lucide-react';
import { Button } from '../../components/ui/primitives';

interface MailBulkBarProps {
  selectedCount: number;
  totalCount: number;
  labels: string[];
  onSelectAll: () => void;
  onClearSelection: () => void;
  onBulkMarkRead: (read: boolean) => void;
  onBulkStar: () => void;
  onBulkApplyLabel: (label: string) => void;
  onBulkTrash: () => void;
}

export const MailBulkBar: React.FC<MailBulkBarProps> = ({
  selectedCount,
  totalCount,
  labels,
  onSelectAll,
  onClearSelection,
  onBulkMarkRead,
  onBulkStar,
  onBulkApplyLabel,
  onBulkTrash,
}) => {
  const [labelMenuOpen, setLabelMenuOpen] = useState(false);

  if (selectedCount === 0) return null;

  return (
    <div
      className="relative flex flex-wrap items-center justify-between gap-1.5 border-b px-2.5 py-1.5 text-[11px]"
      style={{
        borderColor: 'var(--border-hairline)',
        backgroundColor: 'var(--accent-subtle)',
      }}
    >
      <div className="flex items-center gap-2">
        <span className="font-mono-tabular font-semibold" style={{ color: 'var(--text-primary)' }}>
          {selectedCount} selected
        </span>
        {selectedCount < totalCount && (
          <button
            type="button"
            onClick={onSelectAll}
            className="font-medium hover:underline"
            style={{ color: 'var(--accent)' }}
          >
            All ({totalCount})
          </button>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-1">
        <Button variant="ghost" size="xs" onClick={() => onBulkMarkRead(true)} title="Mark read">
          <CheckCheck className="h-3.5 w-3.5" strokeWidth={1.5} />
        </Button>
        <Button variant="ghost" size="xs" onClick={() => onBulkMarkRead(false)} title="Mark unread">
          <Mail className="h-3.5 w-3.5" strokeWidth={1.5} />
        </Button>
        <Button variant="ghost" size="xs" onClick={onBulkStar} title="Star latest message">
          <Star className="h-3.5 w-3.5" strokeWidth={1.5} />
        </Button>
        {labels.length > 0 && (
          <div className="relative">
            <Button
              variant="ghost"
              size="xs"
              onClick={() => setLabelMenuOpen((o) => !o)}
              title="Apply label"
            >
              <Tag className="h-3.5 w-3.5" strokeWidth={1.5} />
            </Button>
            {labelMenuOpen && (
              <div
                className="nw-float absolute right-0 top-full z-30 mt-1 min-w-[120px] p-1"
              >
                {labels.map((label) => (
                  <button
                    key={label}
                    type="button"
                    onClick={() => {
                      setLabelMenuOpen(false);
                      onBulkApplyLabel(label);
                    }}
                    className="flex w-full items-center rounded-[4px] px-2 py-1 text-left text-[11px] hover:bg-[var(--bg-hover)]"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        <Button variant="ghost" size="xs" onClick={onBulkTrash} title="Move selected to Trash">
          <Trash2 className="h-3.5 w-3.5" strokeWidth={1.5} style={{ color: 'var(--semantic-err)' }} />
        </Button>
        <Button variant="ghost" size="xs" onClick={onClearSelection} title="Clear selection">
          <X className="h-3.5 w-3.5" strokeWidth={1.5} />
        </Button>
      </div>
    </div>
  );
};
