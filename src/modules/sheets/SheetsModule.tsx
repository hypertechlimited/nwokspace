import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Download,
  FilePlus2,
  MessageSquare,
  Pin,
  Plus,
  Search,
  Table2,
  Trash2,
  Upload,
} from 'lucide-react';
import { CommentsPanel } from '../../components/CommentsPanel';
import { StatusMark } from '../../components/ui/marks';
import {
  AdaptiveInspector,
  Button,
  EmptyState,
  IconButton,
  Input,
  MetaLine,
} from '../../components/ui/primitives';
import { recordActivity } from '../../core/activityLog';
import { randomId } from '../../core/crypto';
import { db, formatRelativeTime } from '../../core/db';
import { safeDbQuery, useMountedRef } from '../../core/safeAsync';
import { downloadTextFile } from '../../core/selfHost';
import type { HarnessPrefs, SheetRecord, VaultRecord } from '../../core/types';
import { filterByVault, getActiveVaultId } from '../../core/vaultScope';
import { acquireDocSession, type YjsTrysteroSession } from '../../transport/yjsTrysteroProvider';
import {
  colIndexToLetters,
  evaluateSheetCell,
  formatCellRef,
  formatSheetValue,
  gridToCsv,
  parseCsvToGrid,
  type CellScalar,
} from './sheetFormula';

interface SheetsModuleProps {
  vault: VaultRecord | null;
  prefs: HarnessPrefs;
  initialSheetId?: string | null;
  onConsumeInitialSheet?: () => void;
  onBreadcrumbChange: (label: string) => void;
  onNotify: (msg: string, tone?: 'neutral' | 'ok' | 'warn' | 'err') => void;
}

const DEFAULT_ROWS = 28;
const DEFAULT_COLS = 10;

export const SheetsModule: React.FC<SheetsModuleProps> = ({
  vault,
  prefs,
  initialSheetId,
  onConsumeInitialSheet,
  onBreadcrumbChange,
  onNotify,
}) => {
  const mountedRef = useMountedRef();
  const [sheets, setSheets] = useState<SheetRecord[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [mobileShowList, setMobileShowList] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth < 768 : false
  );
  const [search, setSearch] = useState('');
  const [selectedCell, setSelectedCell] = useState<{ col: number; row: number }>({ col: 0, row: 0 });
  const [editingCell, setEditingCell] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [commentsOpen, setCommentsOpen] = useState(false);
  const [peerCount, setPeerCount] = useState(0);
  const [localSynced, setLocalSynced] = useState(false);
  const sessionRef = useRef<YjsTrysteroSession | null>(null);
  const csvInputRef = useRef<HTMLInputElement>(null);

  const loadSheets = useCallback(async () => {
    const rows = filterByVault(
      await safeDbQuery(() => db.sheets.orderBy('updatedAt').reverse().toArray(), [], 'sheets.load')
    );
    rows.sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return b.updatedAt - a.updatedAt;
    });
    if (!mountedRef.current) return;
    setSheets(rows);
    if (!selectedId && rows.length > 0 && !initialSheetId) {
      setSelectedId(rows[0].id);
    }
  }, [mountedRef, selectedId, initialSheetId]);

  useEffect(() => {
    void loadSheets();
  }, [loadSheets]);

  useEffect(() => {
    if (!initialSheetId) return;
    setSelectedId(initialSheetId);
    setMobileShowList(false);
    onConsumeInitialSheet?.();
  }, [initialSheetId, onConsumeInitialSheet]);

  const activeSheet = useMemo(
    () => sheets.find((s) => s.id === selectedId) ?? null,
    [sheets, selectedId]
  );

  useEffect(() => {
    onBreadcrumbChange(activeSheet?.title ?? 'Afno Sheets');
  }, [activeSheet?.title, onBreadcrumbChange]);

  // Bind CRDT Y.Map('sheet-cells') for active sheet
  useEffect(() => {
    if (!activeSheet) {
      sessionRef.current = null;
      return;
    }
    const s = acquireDocSession(
      activeSheet.id,
      activeSheet.roomId,
      {
        strategy: prefs.relayStrategy,
        customRelays: prefs.customRelays,
        turnUrls: prefs.turnUrls,
      },
      { handle: vault?.handle ?? 'Local Workspace', color: '#5E6AD2' }
    );
    sessionRef.current = s;
    const yCells = s.doc.getMap<string>('sheet-cells');

    const unsubSync = s.onLocalSynced((synced) => {
      setLocalSynced(synced);
      if (synced && yCells.size === 0 && Object.keys(activeSheet.cells).length > 0) {
        s.doc.transact(() => {
          for (const [k, v] of Object.entries(activeSheet.cells)) {
            if (v !== '') yCells.set(k, v);
          }
        }, 'sheet-local-seed');
      }
    });
    const unsubPeers = s.onPeerCount(setPeerCount);

    const onMapChange = (_ev: unknown, tr: { origin?: unknown }) => {
      if (tr.origin === 'sheet-local' || tr.origin === 'sheet-local-seed') return;
      const merged: Record<string, string> = {};
      yCells.forEach((v, k) => {
        if (v !== '') merged[k] = v;
      });
      const updatedAt = Date.now();
      setSheets((prev) =>
        prev.map((sh) => (sh.id === activeSheet.id ? { ...sh, cells: merged, updatedAt } : sh))
      );
      void db.sheets.update(activeSheet.id, { cells: merged, updatedAt });
    };
    yCells.observe(onMapChange);

    return () => {
      unsubSync();
      unsubPeers();
      yCells.unobserve(onMapChange);
    };
  }, [activeSheet?.id, activeSheet?.roomId, vault?.handle, prefs.relayStrategy, prefs.customRelays, prefs.turnUrls]);

  const activeRef = formatCellRef(selectedCell.col, selectedCell.row);
  const activeRawValue = activeSheet?.cells[activeRef] ?? '';

  const evaluatedCache = useMemo(() => {
    const memo = new Map<string, CellScalar>();
    if (!activeSheet) return memo;
    for (const ref of Object.keys(activeSheet.cells)) {
      evaluateSheetCell(ref, activeSheet.cells, new Set(), memo);
    }
    return memo;
  }, [activeSheet]);

  const commitCellValue = useCallback(
    async (ref: string, rawVal: string) => {
      if (!activeSheet) return;
      const normalizedRef = ref.toUpperCase();
      const nextCells = { ...activeSheet.cells };
      if (rawVal === '') {
        delete nextCells[normalizedRef];
      } else {
        nextCells[normalizedRef] = rawVal;
      }
      const updatedAt = Date.now();
      setSheets((prev) =>
        prev.map((s) => (s.id === activeSheet.id ? { ...s, cells: nextCells, updatedAt } : s))
      );
      await db.sheets.update(activeSheet.id, { cells: nextCells, updatedAt });

      const session = sessionRef.current;
      if (session && session.docId === activeSheet.id) {
        const yCells = session.doc.getMap<string>('sheet-cells');
        session.doc.transact(() => {
          if (rawVal === '') yCells.delete(normalizedRef);
          else yCells.set(normalizedRef, rawVal);
        }, 'sheet-local');
      }
    },
    [activeSheet]
  );

  const handleCreateSheet = async (preset?: { title: string; cells: Record<string, string> }) => {
    const now = Date.now();
    const id = `sht-${randomId(6)}`;
    const record: SheetRecord = {
      id,
      title: preset?.title ?? 'Untitled Sheet',
      roomId: `afno-sheet-${randomId(8)}`,
      rowCount: DEFAULT_ROWS,
      colCount: DEFAULT_COLS,
      cells: preset?.cells ?? {
        A1: 'Item',
        B1: 'Monthly',
        C1: 'Months',
        D1: 'Total',
        A2: 'Server Hosting',
        B2: '18',
        C2: '12',
        D2: '=B2*C2',
        A3: 'Domain & DNS',
        B3: '1.5',
        C3: '12',
        D3: '=B3*C3',
        A4: 'Total Budget',
        D4: '=SUM(D2:D3)',
      },
      createdAt: now,
      updatedAt: now,
      vaultId: getActiveVaultId(),
    };
    await db.sheets.put(record);
    await recordActivity({
      actorHandle: vault?.handle,
      action: 'sheet:create',
      targetKind: 'sheet',
      targetTitle: record.title,
    });
    setSelectedId(id);
    setMobileShowList(false);
    await loadSheets();
    onNotify(`Created "${record.title}".`, 'ok');
  };

  const handleDeleteSheet = async (sheet: SheetRecord) => {
    await db.sheets.delete(sheet.id);
    if (selectedId === sheet.id) setSelectedId(null);
    await recordActivity({
      actorHandle: vault?.handle,
      action: 'sheet:delete',
      targetKind: 'sheet',
      targetTitle: sheet.title,
    });
    await loadSheets();
    onNotify(`Deleted "${sheet.title}".`, 'neutral');
  };

  const handleImportCsv = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const text = await file.text();
    const parsed = parseCsvToGrid(text);
    const now = Date.now();
    const id = `sht-${randomId(6)}`;
    const title = file.name.replace(/\.csv$/i, '') || 'Imported CSV';
    const record: SheetRecord = {
      id,
      title,
      roomId: `afno-sheet-${randomId(8)}`,
      rowCount: parsed.rowCount,
      colCount: parsed.colCount,
      cells: parsed.cells,
      createdAt: now,
      updatedAt: now,
      vaultId: getActiveVaultId(),
    };
    await db.sheets.put(record);
    await recordActivity({
      actorHandle: vault?.handle,
      action: 'sheet:import',
      targetKind: 'sheet',
      targetTitle: title,
      detail: `${Object.keys(parsed.cells).length} populated cells`,
    });
    setSelectedId(id);
    await loadSheets();
    onNotify(`Imported "${title}" from CSV.`, 'ok');
  };

  const handleExportCsv = () => {
    if (!activeSheet) return;
    const csv = gridToCsv(activeSheet.cells, activeSheet.rowCount, activeSheet.colCount, true);
    const slug = activeSheet.title.toLowerCase().replace(/[^a-z0-9]+/g, '-') || 'sheet';
    downloadTextFile(`${slug}.csv`, csv, 'text/csv');
    void recordActivity({
      actorHandle: vault?.handle,
      action: 'sheet:export',
      targetKind: 'sheet',
      targetTitle: activeSheet.title,
    });
    onNotify(`Exported ${slug}.csv with evaluated values.`, 'ok');
  };

  const filteredSheets = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return sheets;
    return sheets.filter((s) => s.title.toLowerCase().includes(q));
  }, [sheets, search]);

  const startCellEdit = (ref: string, seedValue?: string) => {
    setEditingCell(ref);
    setEditDraft(seedValue ?? activeSheet?.cells[ref] ?? '');
  };

  const moveSelection = (dCol: number, dRow: number) => {
    if (!activeSheet) return;
    setSelectedCell((prev) => ({
      col: Math.max(0, Math.min(activeSheet.colCount - 1, prev.col + dCol)),
      row: Math.max(0, Math.min(activeSheet.rowCount - 1, prev.row + dRow)),
    }));
  };

  return (
    <div className="flex h-full w-full overflow-hidden">
      {/* Left Sheet List */}
      <section
        className={`${
          mobileShowList || !activeSheet
            ? 'nw-mobile-slide-back flex w-full md:w-[252px]'
            : 'hidden md:flex md:w-[252px]'
        } h-full shrink-0 flex-col border-r`}
        style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-rail)' }}
      >
        <div
          className="flex items-center justify-between gap-2 border-b px-3 py-2.5"
          style={{ borderColor: 'var(--border-hairline)' }}
        >
          <span className="text-[12.5px] font-semibold">Sheets ({sheets.length})</span>
          <div className="flex items-center gap-1">
            <IconButton
              size="xs"
              title="Import CSV"
              aria-label="Import CSV"
              onClick={() => csvInputRef.current?.click()}
            >
              <Upload className="h-3.5 w-3.5" strokeWidth={1.5} />
            </IconButton>
            <Button variant="primary" size="xs" onClick={() => void handleCreateSheet()}>
              <Plus className="h-3 w-3" strokeWidth={1.5} />
              New
            </Button>
          </div>
          <input
            ref={csvInputRef}
            type="file"
            accept=".csv,text/csv"
            className="hidden"
            onChange={(e) => void handleImportCsv(e)}
          />
        </div>

        <div className="border-b px-3 py-2" style={{ borderColor: 'var(--border-hairline)' }}>
          <div className="relative">
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2"
              strokeWidth={1.5}
              style={{ color: 'var(--text-faint)' }}
            />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter spreadsheets…"
              className="h-[30px] pl-8 text-xs"
            />
          </div>
        </div>

        <div className="flex-1 divide-y overflow-y-auto" style={{ borderColor: 'var(--border-hairline)' }}>
          {filteredSheets.length === 0 ? (
            <p className="px-4 py-8 text-center text-xs" style={{ color: 'var(--text-faint)' }}>
              No spreadsheets yet.
            </p>
          ) : (
            filteredSheets.map((sh) => {
              const active = sh.id === activeSheet?.id;
              return (
                <div
                  key={sh.id}
                  role="button"
                  tabIndex={0}
                  onClick={() => {
                    setSelectedId(sh.id);
                    setEditingCell(null);
                    setMobileShowList(false);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      setSelectedId(sh.id);
                      setMobileShowList(false);
                    }
                  }}
                  className="group cursor-pointer px-3.5 py-2.5 transition-colors hover:bg-[var(--bg-hover)]"
                  style={{
                    backgroundColor: active ? 'var(--bg-active)' : 'transparent',
                    borderColor: 'var(--border-hairline)',
                  }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex min-w-0 items-center gap-1.5 text-[12.5px] font-medium">
                      {sh.pinned && (
                        <Pin className="h-3 w-3 shrink-0" strokeWidth={1.5} style={{ color: 'var(--accent)' }} />
                      )}
                      <span className="truncate">{sh.title}</span>
                    </span>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleDeleteSheet(sh);
                      }}
                      aria-label={`Delete ${sh.title}`}
                      className="rounded p-0.5 opacity-0 transition-opacity group-hover:opacity-70 hover:!opacity-100"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      <Trash2 className="h-3 w-3" strokeWidth={1.5} />
                    </button>
                  </div>
                  <p className="font-mono-tabular mt-0.5 text-[10.5px]" style={{ color: 'var(--text-faint)' }}>
                    {Object.keys(sh.cells).length} cells · {formatRelativeTime(sh.updatedAt)}
                  </p>
                </div>
              );
            })
          )}
        </div>
      </section>

      {/* Main Grid Workspace */}
      <section
        className={`${
          mobileShowList && activeSheet ? 'hidden md:flex' : 'nw-mobile-slide-in flex'
        } min-w-0 flex-1 flex-col`}
      >
        {!activeSheet ? (
          <div className="flex h-full items-center justify-center p-6 sm:p-8">
            <EmptyState
              icon={<Table2 className="h-5 w-5" strokeWidth={1.5} />}
              title="Afno Sheets"
              description="Local-first encrypted spreadsheets with safe deterministic formulas (=SUM, =AVERAGE, =IF), CSV import/export, and real-time Yjs collaboration."
              action={
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <Button variant="primary" onClick={() => void handleCreateSheet()}>
                    <FilePlus2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                    New Spreadsheet
                  </Button>
                  <Button variant="secondary" onClick={() => csvInputRef.current?.click()}>
                    <Upload className="h-3.5 w-3.5" strokeWidth={1.5} />
                    Import CSV
                  </Button>
                </div>
              }
            />
          </div>
        ) : (
          <>
            {/* Top Sheet Header */}
            <div
              className="flex flex-wrap items-center justify-between gap-2 border-b px-3 py-2.5 sm:px-4"
              style={{ borderColor: 'var(--border-hairline)' }}
            >
              <div className="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-2">
                <IconButton
                  size="sm"
                  onClick={() => setMobileShowList(true)}
                  aria-label="Back to sheets list"
                  className="min-w-[44px] md:hidden"
                >
                  <ArrowLeft className="h-4 w-4" strokeWidth={1.5} />
                </IconButton>
                <input
                  value={activeSheet.title}
                  onChange={(e) => {
                    const title = e.target.value;
                    setSheets((prev) =>
                      prev.map((s) => (s.id === activeSheet.id ? { ...s, title } : s))
                    );
                    void db.sheets.update(activeSheet.id, { title, updatedAt: Date.now() });
                  }}
                  className="min-w-0 flex-1 bg-transparent text-[16px] font-semibold tracking-[-0.02em] outline-none"
                  placeholder="Untitled Sheet"
                />
              </div>

              <div className="flex items-center gap-1.5">
                <div className="hidden items-center gap-2 sm:flex">
                  <StatusMark variant={localSynced ? 'verified' : 'syncing'} size={13} />
                  <MetaLine mono items={[localSynced ? 'Saved' : 'Syncing', `${peerCount} peers`]} />
                </div>
                <IconButton
                  size="xs"
                  active={Boolean(activeSheet.pinned)}
                  onClick={() => {
                    const next = !activeSheet.pinned;
                    void db.sheets.update(activeSheet.id, { pinned: next }).then(() => loadSheets());
                  }}
                  aria-label="Pin sheet"
                  title="Pin sheet"
                >
                  <Pin className="h-3.5 w-3.5" strokeWidth={1.5} />
                </IconButton>
                <IconButton
                  size="xs"
                  active={commentsOpen}
                  onClick={() => setCommentsOpen((v) => !v)}
                  aria-label="Toggle comments"
                  title="Inline comments"
                >
                  <MessageSquare className="h-3.5 w-3.5" strokeWidth={1.5} />
                </IconButton>
                <Button variant="secondary" size="xs" onClick={handleExportCsv}>
                  <Download className="h-3 w-3" strokeWidth={1.5} />
                  Export CSV
                </Button>
                <Button
                  variant="secondary"
                  size="xs"
                  onClick={() => {
                    const nextRows = activeSheet.rowCount + 10;
                    setSheets((prev) =>
                      prev.map((s) => (s.id === activeSheet.id ? { ...s, rowCount: nextRows } : s))
                    );
                    void db.sheets.update(activeSheet.id, { rowCount: nextRows });
                  }}
                >
                  +10 Rows
                </Button>
              </div>
            </div>

            {/* Formula Bar */}
            <div
              className="flex items-center gap-2 border-b px-4 py-1.5"
              style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-rail)' }}
            >
              <span
                className="font-mono-tabular inline-flex h-[26px] min-w-[46px] items-center justify-center rounded-[4px] border px-2 text-[11.5px] font-semibold"
                style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-canvas)' }}
              >
                {activeRef}
              </span>
              <span className="font-mono-tabular text-xs font-semibold" style={{ color: 'var(--text-faint)' }}>
                fx
              </span>
              <input
                value={editingCell === activeRef ? editDraft : activeRawValue}
                onFocus={() => {
                  if (editingCell !== activeRef) startCellEdit(activeRef);
                }}
                onChange={(e) => setEditDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void commitCellValue(activeRef, editDraft);
                    setEditingCell(null);
                    moveSelection(0, 1);
                  } else if (e.key === 'Escape') {
                    setEditingCell(null);
                  }
                }}
                onBlur={() => {
                  if (editingCell === activeRef) {
                    void commitCellValue(activeRef, editDraft);
                    setEditingCell(null);
                  }
                }}
                placeholder="Value or formula (e.g. =SUM(A1:A5), =IF(B2>10, B2*2, 0))"
                className="font-mono-tabular h-[26px] flex-1 bg-transparent text-xs outline-none"
                style={{ color: 'var(--text-primary)' }}
              />
              {activeRawValue.startsWith('=') && (
                <span className="font-mono-tabular shrink-0 text-[11px]" style={{ color: 'var(--accent)' }}>
                  = {formatSheetValue(evaluatedCache.get(activeRef) ?? '')}
                </span>
              )}
            </div>

            {/* Grid + Comments Split */}
            <div className="flex min-h-0 flex-1 overflow-hidden">
              <div className="min-w-0 flex-1 overflow-auto">
                <table className="w-max min-w-full border-collapse text-xs">
                  <thead>
                    <tr style={{ backgroundColor: 'var(--bg-rail)' }}>
                      <th
                        className="sticky top-0 left-0 z-20 h-[28px] w-[42px] border-r border-b text-center font-mono-tabular text-[10.5px] font-medium"
                        style={{
                          borderColor: 'var(--border-hairline)',
                          backgroundColor: 'var(--bg-rail)',
                          color: 'var(--text-faint)',
                        }}
                      >
                        #
                      </th>
                      {Array.from({ length: activeSheet.colCount }, (_, c) => {
                        const activeCol = selectedCell.col === c;
                        return (
                          <th
                            key={c}
                            className="sticky top-0 z-10 h-[28px] min-w-[104px] border-r border-b px-2 font-mono-tabular text-[11px] font-medium"
                            style={{
                              borderColor: 'var(--border-hairline)',
                              backgroundColor: activeCol ? 'var(--bg-active)' : 'var(--bg-rail)',
                              color: activeCol ? 'var(--accent)' : 'var(--text-muted)',
                            }}
                          >
                            {colIndexToLetters(c)}
                          </th>
                        );
                      })}
                    </tr>
                  </thead>
                  <tbody>
                    {Array.from({ length: activeSheet.rowCount }, (_, r) => (
                      <tr key={r}>
                        <td
                          className="sticky left-0 z-10 h-[30px] border-r border-b text-center font-mono-tabular text-[10.5px]"
                          style={{
                            borderColor: 'var(--border-hairline)',
                            backgroundColor:
                              selectedCell.row === r ? 'var(--bg-active)' : 'var(--bg-rail)',
                            color: selectedCell.row === r ? 'var(--accent)' : 'var(--text-faint)',
                          }}
                        >
                          {r + 1}
                        </td>
                        {Array.from({ length: activeSheet.colCount }, (_, c) => {
                          const ref = formatCellRef(c, r);
                          const isSelected = selectedCell.col === c && selectedCell.row === r;
                          const isEditing = editingCell === ref;
                          const raw = activeSheet.cells[ref] ?? '';
                          const display = raw.startsWith('=')
                            ? formatSheetValue(evaluatedCache.get(ref) ?? '')
                            : raw;
                          const isNumeric = display !== '' && !Number.isNaN(Number(display));
                          const isErr = display.startsWith('#') && (display.endsWith('!') || display.endsWith('?'));

                          return (
                            <td
                              key={ref}
                              tabIndex={isSelected ? 0 : -1}
                              onClick={() => {
                                if (editingCell && editingCell !== ref) {
                                  void commitCellValue(editingCell, editDraft);
                                  setEditingCell(null);
                                }
                                setSelectedCell({ col: c, row: r });
                              }}
                              onDoubleClick={() => startCellEdit(ref)}
                              onKeyDown={(e) => {
                                if (isEditing) return;
                                if (e.key === 'Enter' || e.key === 'F2') {
                                  e.preventDefault();
                                  startCellEdit(ref);
                                } else if (e.key === 'Backspace' || e.key === 'Delete') {
                                  e.preventDefault();
                                  void commitCellValue(ref, '');
                                } else if (e.key === 'ArrowRight' || e.key === 'Tab') {
                                  e.preventDefault();
                                  moveSelection(1, 0);
                                } else if (e.key === 'ArrowLeft') {
                                  e.preventDefault();
                                  moveSelection(-1, 0);
                                } else if (e.key === 'ArrowDown') {
                                  e.preventDefault();
                                  moveSelection(0, 1);
                                } else if (e.key === 'ArrowUp') {
                                  e.preventDefault();
                                  moveSelection(0, -1);
                                } else if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
                                  e.preventDefault();
                                  startCellEdit(ref, e.key);
                                }
                              }}
                              className="h-[30px] max-w-[180px] cursor-cell border-r border-b px-2 outline-none"
                              style={{
                                borderColor: 'var(--border-hairline)',
                                boxShadow: isSelected ? 'inset 0 0 0 1.5px var(--accent)' : undefined,
                                backgroundColor: isSelected ? 'var(--bg-subtle)' : 'var(--bg-canvas)',
                              }}
                            >
                              {isEditing ? (
                                <input
                                  autoFocus
                                  value={editDraft}
                                  onChange={(e) => setEditDraft(e.target.value)}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter') {
                                      e.preventDefault();
                                      void commitCellValue(ref, editDraft);
                                      setEditingCell(null);
                                      moveSelection(0, 1);
                                    } else if (e.key === 'Tab') {
                                      e.preventDefault();
                                      void commitCellValue(ref, editDraft);
                                      setEditingCell(null);
                                      moveSelection(1, 0);
                                    } else if (e.key === 'Escape') {
                                      e.preventDefault();
                                      setEditingCell(null);
                                    }
                                  }}
                                  onBlur={() => {
                                    void commitCellValue(ref, editDraft);
                                    setEditingCell(null);
                                  }}
                                  className="font-mono-tabular h-full w-full bg-transparent text-xs outline-none"
                                  style={{ color: 'var(--text-primary)' }}
                                />
                              ) : (
                                <div
                                  className={`truncate font-mono-tabular ${isNumeric ? 'text-right' : 'text-left'}`}
                                  style={{
                                    color: isErr ? 'var(--semantic-err)' : 'var(--text-primary)',
                                  }}
                                  title={raw}
                                >
                                  {display}
                                </div>
                              )}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <AdaptiveInspector
                open={commentsOpen}
                onClose={() => setCommentsOpen(false)}
                title="Sheet Comments"
                widthClass="w-[290px]"
              >
                <div className="p-4">
                  <CommentsPanel
                    resourceKind="sheet"
                    resourceId={activeSheet.id}
                    resourceTitle={activeSheet.title}
                    actorHandle={vault?.handle ?? 'Local Workspace'}
                    actorFingerprint={vault?.fingerprint ?? 'LOCAL'}
                    onNotify={onNotify}
                  />
                </div>
              </AdaptiveInspector>
            </div>
          </>
        )}
      </section>
    </div>
  );
};
