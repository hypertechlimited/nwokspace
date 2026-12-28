import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Columns3,
  FileText,
  HardDrive,
  Image as ImageIcon,
  Inbox,
  RotateCcw,
  Search,
  Table2,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import {
  Button,
  EmptyState,
  IconButton,
  Input,
  MetaLine,
  ModalFrame,
  SegmentedControl,
} from '../../components/ui/primitives';
import { db, formatBytes, formatRelativeTime } from '../../core/db';
import { filterByVault } from '../../core/vaultScope';
import { safeDbQuery, useMountedRef } from '../../core/safeAsync';
import {
  daysRemainingInTrash,
  emptyAllTrash,
  purgeTrashItem,
  restoreTrashItem,
} from '../../core/trash';
import type { TrashItemType, TrashRecord } from '../../core/types';

interface TrashModuleProps {
  onTrashCountChange: (count: number) => void;
  onBreadcrumbChange: (label: string) => void;
  onNotify: (msg: string, tone?: 'neutral' | 'ok' | 'warn' | 'err') => void;
}

type TrashFilter = 'all' | TrashItemType;

const TYPE_META: Record<
  TrashItemType,
  { label: string; icon: React.ComponentType<{ className?: string; strokeWidth?: number; style?: React.CSSProperties }> }
> = {
  doc: { label: 'Doc', icon: FileText },
  sheet: { label: 'Sheet', icon: Table2 },
  board: { label: 'Board', icon: Columns3 },
  drive: { label: 'Drive', icon: HardDrive },
  photo: { label: 'Photo', icon: ImageIcon },
  message: { label: 'Inbox', icon: Inbox },
  contact: { label: 'Contact', icon: Users },
};

export const TrashModule: React.FC<TrashModuleProps> = ({
  onTrashCountChange,
  onBreadcrumbChange,
  onNotify,
}) => {
  const mountedRef = useMountedRef();
  const onTrashCountChangeRef = useRef(onTrashCountChange);
  onTrashCountChangeRef.current = onTrashCountChange;
  const [items, setItems] = useState<TrashRecord[]>([]);
  const [filter, setFilter] = useState<TrashFilter>('all');
  const [search, setSearch] = useState('');
  const [confirmTarget, setConfirmTarget] = useState<TrashRecord | 'all' | null>(null);
  const [busy, setBusy] = useState(false);

  const loadTrash = useCallback(async () => {
    const raw = await safeDbQuery(
      () => db.trash.orderBy('deletedAt').reverse().toArray(),
      [],
      'trash.load'
    );
    const all = filterByVault(raw);
    if (!mountedRef.current) return;
    setItems(all);
    onTrashCountChangeRef.current(all.length);
  }, [mountedRef]);

  useEffect(() => {
    onBreadcrumbChange('30-Day Recovery');
    void loadTrash();
  }, [onBreadcrumbChange, loadTrash]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter((item) => {
      if (filter !== 'all' && item.itemType !== filter) return false;
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        (item.subtitle ?? '').toLowerCase().includes(q)
      );
    });
  }, [items, filter, search]);

  const totalBytes = useMemo(
    () => items.reduce((sum, item) => sum + (item.sizeBytes || 0), 0),
    [items]
  );

  const handleRestore = async (entry: TrashRecord) => {
    setBusy(true);
    try {
      await restoreTrashItem(entry);
      await loadTrash();
      onNotify(`Restored "${entry.title}".`, 'ok');
    } catch {
      onNotify(`Could not restore "${entry.title}".`, 'err');
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!confirmTarget) return;
    setBusy(true);
    try {
      if (confirmTarget === 'all') {
        const count = await emptyAllTrash();
        onNotify(`Permanently removed ${count} item${count === 1 ? '' : 's'} from Trash.`, 'neutral');
      } else {
        await purgeTrashItem(confirmTarget);
        onNotify(`Permanently deleted "${confirmTarget.title}".`, 'neutral');
      }
      setConfirmTarget(null);
      await loadTrash();
    } catch {
      onNotify('Failed to permanently delete item(s).', 'err');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="flex h-full w-full flex-col overflow-hidden"
      style={{ backgroundColor: 'var(--bg-canvas)' }}
    >
      {/* Toolbar */}
      <div
        className="flex flex-wrap items-center justify-between gap-3 border-b px-5 py-3.5"
        style={{ borderColor: 'var(--border-hairline)' }}
      >
        <div className="min-w-0">
          <h2 className="text-[14px] font-semibold tracking-[-0.015em]" style={{ color: 'var(--text-primary)' }}>
            Trash
          </h2>
          <p className="mt-0.5 text-xs" style={{ color: 'var(--text-muted)' }}>
            Deleted items stay recoverable for 30 days, then purge automatically with encrypted blobs and CRDT history.
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-3">
          <MetaLine
            mono
            items={[
              `${items.length} item${items.length === 1 ? '' : 's'}`,
              formatBytes(totalBytes),
            ]}
          />
          <Button
            variant="danger"
            size="sm"
            disabled={items.length === 0 || busy}
            onClick={() => setConfirmTarget('all')}
          >
            <Trash2 className="h-3.5 w-3.5" strokeWidth={1.5} />
            Empty Trash
          </Button>
        </div>
      </div>

      {/* Filter & Search Bar */}
      <div
        className="flex flex-wrap items-center justify-between gap-3 border-b px-5 py-2"
        style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-rail)' }}
      >
        <SegmentedControl
          ariaLabel="Filter deleted items"
          value={filter}
          onChange={setFilter}
          options={(['all', 'doc', 'drive', 'message', 'contact'] as TrashFilter[]).map((tab) => ({
            value: tab,
            label: tab === 'all' ? 'All' : TYPE_META[tab].label,
          }))}
        />

        <div className="relative">
          <Search
            className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2"
            strokeWidth={1.5}
            style={{ color: 'var(--text-faint)' }}
          />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search deleted items…"
            className="h-[30px] w-44 pl-8 text-xs sm:w-56"
          />
        </div>
      </div>

      {/* List */}
      <div className="flex-1 overflow-y-auto">
        {filtered.length === 0 ? (
          <EmptyState
            icon={<Trash2 className="h-4 w-4" strokeWidth={1.5} />}
            title={items.length === 0 ? 'Trash is empty' : 'No matching deleted items'}
            description={
              items.length === 0
                ? 'Deleted docs, files, messages, and contacts rest here for 30 days before permanent cleanup.'
                : 'Try switching tabs or clearing your search filter.'
            }
            className="h-full"
          />
        ) : (
          <div>
            {filtered.map((entry) => {
              const meta = TYPE_META[entry.itemType];
              const Icon = meta.icon;
              const daysLeft = daysRemainingInTrash(entry.expiresAt);
              return (
                <div
                  key={entry.id}
                  className="flex flex-wrap items-center justify-between gap-3 border-b px-5 py-2.5 text-xs transition-colors hover:bg-[var(--bg-hover)]"
                  style={{
                    minHeight: 'var(--row-height)',
                    borderColor: 'var(--border-hairline)',
                  }}
                >
                  <div className="flex min-w-0 flex-1 items-center gap-3">
                    <Icon
                      className="h-4 w-4 shrink-0"
                      strokeWidth={1.5}
                      style={{ color: 'var(--text-muted)' }}
                    />
                    <div className="min-w-0">
                      <p className="truncate font-medium" style={{ color: 'var(--text-primary)' }}>
                        {entry.title}
                      </p>
                      <MetaLine
                        className="mt-0.5"
                        items={[
                          meta.label,
                          `Deleted ${formatRelativeTime(entry.deletedAt)}`,
                          entry.subtitle,
                        ]}
                      />
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-2.5">
                    <span
                      className="font-mono-tabular text-[11.5px]"
                      style={{ color: daysLeft <= 3 ? 'var(--semantic-warn)' : 'var(--text-faint)' }}
                    >
                      {daysLeft}d left
                    </span>
                    <Button
                      variant="secondary"
                      size="xs"
                      disabled={busy}
                      onClick={() => void handleRestore(entry)}
                    >
                      <RotateCcw className="h-3 w-3" strokeWidth={1.5} />
                      Restore
                    </Button>
                    <IconButton
                      variant="danger"
                      size="xs"
                      disabled={busy}
                      onClick={() => setConfirmTarget(entry)}
                      aria-label={`Delete ${entry.title} permanently`}
                    >
                      <Trash2 className="h-3 w-3" strokeWidth={1.5} />
                    </IconButton>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Confirmation Dialog for Permanent Delete */}
      <ModalFrame
        open={Boolean(confirmTarget)}
        onClose={() => setConfirmTarget(null)}
        ariaLabel="Confirm permanent deletion"
        maxWidthClass="max-w-sm"
      >
        {confirmTarget && (
          <div className="p-5">
            <div className="flex items-center justify-between">
              <h3 className="text-[14px] font-semibold tracking-[-0.014em]">
                {confirmTarget === 'all' ? 'Empty Trash?' : 'Delete Forever?'}
              </h3>
              <IconButton
                size="xs"
                onClick={() => setConfirmTarget(null)}
                aria-label="Close dialog"
              >
                <X className="h-3.5 w-3.5" strokeWidth={1.5} />
              </IconButton>
            </div>
            <p className="mt-2 text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
              {confirmTarget === 'all'
                ? `This permanently deletes all ${items.length} item${items.length === 1 ? '' : 's'}, along with linked encrypted Drive blobs and CRDT histories. This cannot be undone.`
                : `"${confirmTarget.title}" will be permanently wiped along with any stored encrypted blob or CRDT history. This cannot be undone.`}
            </p>
            <div className="mt-5 flex justify-end gap-2">
              <Button variant="ghost" size="sm" onClick={() => setConfirmTarget(null)}>
                Cancel
              </Button>
              <Button
                variant="danger"
                size="sm"
                disabled={busy}
                onClick={() => void handleConfirmDelete()}
                style={{
                  backgroundColor: 'var(--semantic-err)',
                  borderColor: 'transparent',
                  color: '#FFFFFF',
                }}
              >
                {busy ? 'Deleting…' : confirmTarget === 'all' ? 'Empty Trash' : 'Delete Forever'}
              </Button>
            </div>
          </div>
        )}
      </ModalFrame>
    </div>
  );
};
