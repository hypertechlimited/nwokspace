import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Activity, Download, Search, Trash2 } from 'lucide-react';
import { Button, EmptyState, Input, SegmentedControl } from '../../components/ui/primitives';
import { db, formatRelativeTime } from '../../core/db';
import { safeDbQuery, useMountedRef } from '../../core/safeAsync';
import { downloadTextFile } from '../../core/selfHost';
import type { ActivityAuditRecord } from '../../core/types';
import { filterByVault } from '../../core/vaultScope';

interface ActivityModuleProps {
  onBreadcrumbChange: (label: string) => void;
  onNotify: (msg: string, tone?: 'neutral' | 'ok' | 'warn' | 'err') => void;
}

type KindFilter = 'all' | 'doc' | 'sheet' | 'board' | 'drive' | 'vault' | 'talk';

export const ActivityModule: React.FC<ActivityModuleProps> = ({
  onBreadcrumbChange,
  onNotify,
}) => {
  const mountedRef = useMountedRef();
  const [logs, setLogs] = useState<ActivityAuditRecord[]>([]);
  const [kindFilter, setKindFilter] = useState<KindFilter>('all');
  const [search, setSearch] = useState('');

  const loadLogs = useCallback(async () => {
    const raw = await safeDbQuery(
      () => db.activityLogs.orderBy('timestamp').reverse().toArray(),
      [],
      'activity.load'
    );
    if (!mountedRef.current) return;
    setLogs(filterByVault(raw));
  }, [mountedRef]);

  useEffect(() => {
    onBreadcrumbChange('Audit Feed');
    void loadLogs();
  }, [onBreadcrumbChange, loadLogs]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return logs.filter((item) => {
      if (kindFilter !== 'all' && item.targetKind !== kindFilter) return false;
      if (!q) return true;
      return `${item.action} ${item.targetTitle} ${item.actorHandle} ${item.detail ?? ''}`
        .toLowerCase()
        .includes(q);
    });
  }, [logs, kindFilter, search]);

  const handleExportAuditJson = () => {
    downloadTextFile(
      `afno-audit-${new Date().toISOString().slice(0, 10)}.json`,
      JSON.stringify(filtered, null, 2),
      'application/json'
    );
    onNotify(`Exported ${filtered.length} audit events.`, 'ok');
  };

  const handleClearVaultLogs = async () => {
    const ids = logs.map((l) => l.id);
    if (ids.length === 0) return;
    await db.activityLogs.bulkDelete(ids);
    await loadLogs();
    onNotify('Cleared activity log for this vault.', 'neutral');
  };

  return (
    <div className="h-full w-full overflow-y-auto px-3.5 py-5 sm:p-6 lg:p-8">
      <div className="mx-auto max-w-4xl space-y-5">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 className="text-[19px] font-semibold tracking-[-0.024em]">Activity &amp; Audit Feed</h2>
            <p className="mt-1 text-xs" style={{ color: 'var(--text-muted)' }}>
              Chronological vault-scoped record of edits, share links, revocations, key rotations, and sync events.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="secondary" size="sm" disabled={filtered.length === 0} onClick={handleExportAuditJson}>
              <Download className="h-3.5 w-3.5" strokeWidth={1.5} />
              Export JSON
            </Button>
            <Button variant="danger" size="sm" disabled={logs.length === 0} onClick={() => void handleClearVaultLogs()}>
              <Trash2 className="h-3.5 w-3.5" strokeWidth={1.5} />
              Clear Log
            </Button>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <SegmentedControl<KindFilter>
            ariaLabel="Filter audit activity"
            value={kindFilter}
            onChange={setKindFilter}
            options={[
              { value: 'all', label: `All (${logs.length})` },
              { value: 'doc', label: 'Docs' },
              { value: 'sheet', label: 'Sheets' },
              { value: 'board', label: 'Boards' },
              { value: 'drive', label: 'Drive' },
              { value: 'vault', label: 'Sync / Vault' },
              { value: 'talk', label: 'Talk' },
            ]}
          />
          <div className="relative w-full sm:w-[220px]">
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2"
              strokeWidth={1.5}
              style={{ color: 'var(--text-faint)' }}
            />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter actor or action…"
              className="h-[32px] pl-8 text-xs"
            />
          </div>
        </div>

        {filtered.length === 0 ? (
          <div className="rounded-[8px] border py-12" style={{ borderColor: 'var(--border-hairline)' }}>
            <EmptyState
              icon={<Activity className="h-5 w-5" strokeWidth={1.5} />}
              title="No audit events recorded yet"
              description="Actions such as creating share links, revoking access, adding comments, moving Kanban cards, and syncing deltas appear here automatically."
            />
          </div>
        ) : (
          <div
            className="divide-y rounded-[8px] border"
            style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-canvas)' }}
          >
            {filtered.map((entry) => (
              <div
                key={entry.id}
                className="flex flex-col gap-1 px-4 py-3 text-xs sm:flex-row sm:items-center sm:justify-between"
                style={{ borderColor: 'var(--border-hairline)' }}
              >
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono-tabular text-[11px] font-semibold" style={{ color: 'var(--accent)' }}>
                      {entry.action}
                    </span>
                    <span className="truncate font-medium" style={{ color: 'var(--text-primary)' }}>
                      {entry.targetTitle}
                    </span>
                  </div>
                  <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    <span className="font-mono-tabular">{entry.actorHandle}</span>
                    {entry.detail ? ` · ${entry.detail}` : ''}
                  </p>
                </div>
                <span className="font-mono-tabular shrink-0 text-[11px]" style={{ color: 'var(--text-faint)' }}>
                  {formatRelativeTime(entry.timestamp)}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
