import React, { useState } from 'react';
import { Plus, Tag, X } from 'lucide-react';
import { Input, SegmentedControl } from '../../components/ui/primitives';

export type MailFilterMode = 'all' | 'unread' | 'queued' | 'starred' | 'attachments' | 'verified';

interface MailFilterBarProps {
  bucket: 'primary' | 'requests';
  primaryCount: number;
  requestCount: number;
  onBucketChange: (bucket: 'primary' | 'requests') => void;
  filterMode: MailFilterMode;
  onFilterModeChange: (mode: MailFilterMode) => void;
  labels: string[];
  activeLabel: string | null;
  onSelectLabel: (label: string | null) => void;
  onCreateLabel: (label: string) => void;
  onDeleteLabel: (label: string) => void;
}

export const MailFilterBar: React.FC<MailFilterBarProps> = ({
  bucket,
  primaryCount,
  requestCount,
  onBucketChange,
  filterMode,
  onFilterModeChange,
  labels,
  activeLabel,
  onSelectLabel,
  onCreateLabel,
  onDeleteLabel,
}) => {
  const [adding, setAdding] = useState(false);
  const [newLabel, setNewLabel] = useState('');

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const clean = newLabel.trim().toLowerCase().replace(/[^a-z0-9-_]/g, '');
    if (!clean) return;
    onCreateLabel(clean);
    setNewLabel('');
    setAdding(false);
  };

  return (
    <div className="space-y-2">
      <SegmentedControl<'primary' | 'requests'>
        fullWidth
        ariaLabel="Inbox bucket"
        value={bucket}
        onChange={onBucketChange}
        options={[
          { value: 'primary', label: `Primary (${primaryCount})` },
          { value: 'requests', label: `Requests (${requestCount})` },
        ]}
      />

      <div className="flex flex-wrap items-center gap-1">
        {(
          [
            { id: 'all', label: 'All' },
            { id: 'unread', label: 'Unread' },
            { id: 'starred', label: 'Starred' },
            { id: 'queued', label: 'Queued' },
            { id: 'attachments', label: 'Files' },
            { id: 'verified', label: 'Verified' },
          ] as { id: MailFilterMode; label: string }[]
        ).map((item) => {
          const active = filterMode === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onFilterModeChange(item.id)}
              className="rounded-[4px] border px-2.5 py-1.5 text-[11px] font-medium whitespace-nowrap transition-colors sm:px-2 sm:py-1"
              style={{
                borderColor: active ? 'var(--accent)' : 'var(--border-hairline)',
                backgroundColor: active ? 'var(--accent-subtle)' : 'transparent',
                color: active ? 'var(--text-primary)' : 'var(--text-muted)',
              }}
            >
              {item.label}
            </button>
          );
        })}
      </div>

      {/* Custom Labels */}
      <div className="flex flex-wrap items-center gap-1">
        <Tag className="h-3 w-3 shrink-0" strokeWidth={1.5} style={{ color: 'var(--text-faint)' }} />
        {labels.map((label) => {
          const active = activeLabel === label;
          return (
            <span
              key={label}
              className="inline-flex items-center gap-1 rounded-[4px] border px-2 py-1 text-[10.5px] font-medium sm:px-1.5 sm:py-0.5"
              style={{
                borderColor: active ? 'var(--accent)' : 'var(--border-hairline)',
                backgroundColor: active ? 'var(--accent-subtle)' : 'var(--bg-surface)',
                color: active ? 'var(--text-primary)' : 'var(--text-muted)',
              }}
            >
              <button
                type="button"
                onClick={() => onSelectLabel(active ? null : label)}
                className="whitespace-nowrap"
              >
                {label}
              </button>
              <button
                type="button"
                aria-label={`Remove label ${label}`}
                onClick={() => onDeleteLabel(label)}
                className="p-0.5 opacity-60 hover:opacity-100"
              >
                <X className="h-2.5 w-2.5" strokeWidth={1.75} />
              </button>
            </span>
          );
        })}

        {adding ? (
          <form onSubmit={handleSubmit} className="inline-flex items-center gap-1">
            <Input
              value={newLabel}
              onChange={(e) => setNewLabel(e.target.value)}
              placeholder="label"
              className="h-[22px] w-20 px-1.5 text-[10.5px]"
              autoFocus
            />
            <button
              type="button"
              onClick={() => {
                setAdding(false);
                setNewLabel('');
              }}
              className="text-[10.5px]"
              style={{ color: 'var(--text-faint)' }}
            >
              Cancel
            </button>
          </form>
        ) : (
          <button
            type="button"
            onClick={() => setAdding(true)}
            className="inline-flex items-center gap-0.5 rounded-[4px] px-1.5 py-0.5 text-[10.5px] font-medium whitespace-nowrap transition-colors hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-faint)' }}
          >
            <Plus className="h-2.5 w-2.5" strokeWidth={1.75} />
            Label
          </button>
        )}
      </div>
    </div>
  );
};
