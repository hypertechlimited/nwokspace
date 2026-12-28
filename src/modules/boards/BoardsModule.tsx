import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Calendar,
  Columns3,
  FileText,
  Pin,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import {
  Button,
  EmptyState,
  FieldLabel,
  IconButton,
  Input,
  ModalFrame,
  SegmentedControl,
  Textarea,
} from '../../components/ui/primitives';
import { recordActivity } from '../../core/activityLog';
import { randomId } from '../../core/crypto';
import { db, formatRelativeTime } from '../../core/db';
import { safeDbQuery, useMountedRef } from '../../core/safeAsync';
import type {
  BoardCardPriority,
  BoardCardRecord,
  BoardColumnRecord,
  BoardRecord,
  DocRecord,
  VaultRecord,
} from '../../core/types';
import { filterByVault, getActiveVaultId } from '../../core/vaultScope';

interface BoardsModuleProps {
  vault: VaultRecord | null;
  initialBoardId?: string | null;
  onConsumeInitialBoard?: () => void;
  onOpenDoc: (docId: string) => void;
  onBreadcrumbChange: (label: string) => void;
  onNotify: (msg: string, tone?: 'neutral' | 'ok' | 'warn' | 'err') => void;
}

const DEFAULT_COLUMNS: BoardColumnRecord[] = [
  { id: 'col-backlog', title: 'Backlog', order: 0 },
  { id: 'col-progress', title: 'In Progress', order: 1 },
  { id: 'col-review', title: 'Review', order: 2 },
  { id: 'col-done', title: 'Done', order: 3 },
];

export const BoardsModule: React.FC<BoardsModuleProps> = ({
  vault,
  initialBoardId,
  onConsumeInitialBoard,
  onOpenDoc,
  onBreadcrumbChange,
  onNotify,
}) => {
  const mountedRef = useMountedRef();
  const [boards, setBoards] = useState<BoardRecord[]>([]);
  const [docs, setDocs] = useState<DocRecord[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draggingCardId, setDraggingCardId] = useState<string | null>(null);
  const [addingColumn, setAddingColumn] = useState(false);
  const [newColTitle, setNewColTitle] = useState('');
  const [cardModal, setCardModal] = useState<{
    columnId: string;
    card?: BoardCardRecord;
  } | null>(null);
  const [cardTitle, setCardTitle] = useState('');
  const [cardDesc, setCardDesc] = useState('');
  const [cardPriority, setCardPriority] = useState<BoardCardPriority>('medium');
  const [cardDueDate, setCardDueDate] = useState('');
  const [cardDocId, setCardDocId] = useState('');

  const loadBoards = useCallback(async () => {
    const [rawBoards, rawDocs] = await Promise.all([
      safeDbQuery(() => db.boards.orderBy('updatedAt').reverse().toArray(), [], 'boards.load'),
      safeDbQuery(() => db.docs.orderBy('updatedAt').reverse().toArray(), [], 'boards.docs'),
    ]);
    const scopedBoards = filterByVault(rawBoards);
    const scopedDocs = filterByVault(rawDocs);
    if (!mountedRef.current) return;
    setBoards(scopedBoards);
    setDocs(scopedDocs);
    if (!selectedId && scopedBoards.length > 0 && !initialBoardId) {
      setSelectedId(scopedBoards[0].id);
    }
  }, [mountedRef, selectedId, initialBoardId]);

  useEffect(() => {
    void loadBoards();
  }, [loadBoards]);

  useEffect(() => {
    if (!initialBoardId) return;
    setSelectedId(initialBoardId);
    onConsumeInitialBoard?.();
  }, [initialBoardId, onConsumeInitialBoard]);

  const activeBoard = useMemo(
    () => boards.find((b) => b.id === selectedId) ?? null,
    [boards, selectedId]
  );

  useEffect(() => {
    onBreadcrumbChange(activeBoard?.title ?? 'Afno Boards');
  }, [activeBoard?.title, onBreadcrumbChange]);

  const handleCreateBoard = async () => {
    const now = Date.now();
    const id = `brd-${randomId(6)}`;
    const board: BoardRecord = {
      id,
      title: boards.length === 0 ? 'Product & Vault Roadmap' : `Board ${boards.length + 1}`,
      columns: DEFAULT_COLUMNS.map((c) => ({ ...c })),
      cards: [
        {
          id: `crd-${randomId(5)}`,
          columnId: 'col-backlog',
          title: 'Review multi-device encrypted sync setup',
          priority: 'medium',
          order: 0,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: `crd-${randomId(5)}`,
          columnId: 'col-progress',
          title: 'Verify recovery archive with Drive blobs',
          priority: 'high',
          order: 0,
          createdAt: now,
          updatedAt: now,
        },
      ],
      createdAt: now,
      updatedAt: now,
      vaultId: getActiveVaultId(),
    };
    await db.boards.put(board);
    await recordActivity({
      actorHandle: vault?.handle,
      action: 'board:create',
      targetKind: 'board',
      targetTitle: board.title,
    });
    setSelectedId(id);
    await loadBoards();
    onNotify(`Created board "${board.title}".`, 'ok');
  };

  const openAddCardModal = (columnId: string, existing?: BoardCardRecord) => {
    setCardTitle(existing?.title ?? '');
    setCardDesc(existing?.description ?? '');
    setCardPriority(existing?.priority ?? 'medium');
    setCardDueDate(existing?.dueDate ?? '');
    setCardDocId(existing?.linkedDocId ?? '');
    setCardModal({ columnId, card: existing });
  };

  const handleSaveCard = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeBoard || !cardModal || !cardTitle.trim()) return;
    const now = Date.now();
    let nextCards: BoardCardRecord[];
    if (cardModal.card) {
      nextCards = activeBoard.cards.map((c) =>
        c.id === cardModal.card!.id
          ? {
              ...c,
              title: cardTitle.trim(),
              description: cardDesc.trim() || undefined,
              priority: cardPriority,
              dueDate: cardDueDate || undefined,
              linkedDocId: cardDocId || undefined,
              updatedAt: now,
            }
          : c
      );
    } else {
      const colCards = activeBoard.cards.filter((c) => c.columnId === cardModal.columnId);
      nextCards = [
        ...activeBoard.cards,
        {
          id: `crd-${randomId(6)}`,
          columnId: cardModal.columnId,
          title: cardTitle.trim(),
          description: cardDesc.trim() || undefined,
          priority: cardPriority,
          dueDate: cardDueDate || undefined,
          linkedDocId: cardDocId || undefined,
          order: colCards.length,
          createdAt: now,
          updatedAt: now,
        },
      ];
      await recordActivity({
        actorHandle: vault?.handle,
        action: 'board:card_add',
        targetKind: 'board',
        targetTitle: activeBoard.title,
        detail: cardTitle.trim(),
      });
    }
    await db.boards.update(activeBoard.id, { cards: nextCards, updatedAt: now });
    setCardModal(null);
    await loadBoards();
  };

  const moveCardToColumn = async (cardId: string, targetColumnId: string) => {
    if (!activeBoard) return;
    const card = activeBoard.cards.find((c) => c.id === cardId);
    if (!card || card.columnId === targetColumnId) return;
    const now = Date.now();
    const targetOrder = activeBoard.cards.filter((c) => c.columnId === targetColumnId).length;
    const nextCards = activeBoard.cards.map((c) =>
      c.id === cardId ? { ...c, columnId: targetColumnId, order: targetOrder, updatedAt: now } : c
    );
    const destCol = activeBoard.columns.find((col) => col.id === targetColumnId);
    await db.boards.update(activeBoard.id, { cards: nextCards, updatedAt: now });
    await recordActivity({
      actorHandle: vault?.handle,
      action: 'board:card_move',
      targetKind: 'board',
      targetTitle: activeBoard.title,
      detail: `Moved "${card.title}" -> ${destCol?.title ?? targetColumnId}`,
    });
    await loadBoards();
  };

  const handleDeleteCard = async (cardId: string) => {
    if (!activeBoard) return;
    const nextCards = activeBoard.cards.filter((c) => c.id !== cardId);
    await db.boards.update(activeBoard.id, { cards: nextCards, updatedAt: Date.now() });
    setCardModal(null);
    await loadBoards();
  };

  const handleAddColumn = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeBoard || !newColTitle.trim()) return;
    const nextCols = [
      ...activeBoard.columns,
      {
        id: `col-${randomId(5)}`,
        title: newColTitle.trim(),
        order: activeBoard.columns.length,
      },
    ];
    await db.boards.update(activeBoard.id, { columns: nextCols, updatedAt: Date.now() });
    setNewColTitle('');
    setAddingColumn(false);
    await loadBoards();
  };

  const priorityColor = (p: BoardCardPriority) =>
    p === 'high' ? 'var(--semantic-err)' : p === 'medium' ? 'var(--semantic-warn)' : 'var(--text-faint)';

  return (
    <div className="flex h-full w-full flex-col overflow-hidden">
      {/* Top Board Selector Bar */}
      <div
        className="flex flex-wrap items-center justify-between gap-3 border-b px-5 py-3"
        style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-rail)' }}
      >
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Columns3 className="h-4 w-4 shrink-0" strokeWidth={1.5} style={{ color: 'var(--accent)' }} />
          {boards.length > 0 && (
            <select
              value={activeBoard?.id ?? ''}
              onChange={(e) => setSelectedId(e.target.value)}
              aria-label="Select Kanban board"
              className="nw-input h-[32px] max-w-[240px] px-2.5 text-xs font-medium"
            >
              {boards.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.title} ({b.cards.length})
                </option>
              ))}
            </select>
          )}
          {activeBoard && (
            <Input
              value={activeBoard.title}
              onChange={(e) => {
                const title = e.target.value;
                setBoards((prev) =>
                  prev.map((b) => (b.id === activeBoard.id ? { ...b, title } : b))
                );
                void db.boards.update(activeBoard.id, { title, updatedAt: Date.now() });
              }}
              className="h-[32px] min-w-0 flex-1 text-xs font-semibold sm:w-[200px] sm:flex-initial"
              aria-label="Board title"
            />
          )}
        </div>

        <div className="flex items-center gap-2">
          {activeBoard && (
            <>
              <IconButton
                size="xs"
                active={Boolean(activeBoard.pinned)}
                onClick={() =>
                  void db.boards
                    .update(activeBoard.id, { pinned: !activeBoard.pinned })
                    .then(() => loadBoards())
                }
                aria-label="Pin board"
              >
                <Pin className="h-3.5 w-3.5" strokeWidth={1.5} />
              </IconButton>
              <Button variant="secondary" size="xs" onClick={() => setAddingColumn((v) => !v)}>
                <Plus className="h-3 w-3" strokeWidth={1.5} />
                Column
              </Button>
              <IconButton
                size="xs"
                onClick={() => {
                  void db.boards.delete(activeBoard.id).then(() => {
                    setSelectedId(null);
                    void loadBoards();
                    onNotify(`Deleted board "${activeBoard.title}".`, 'neutral');
                  });
                }}
                aria-label="Delete board"
              >
                <Trash2 className="h-3.5 w-3.5" strokeWidth={1.5} />
              </IconButton>
            </>
          )}
          <Button variant="primary" size="xs" onClick={() => void handleCreateBoard()}>
            <Plus className="h-3 w-3" strokeWidth={1.5} />
            New Board
          </Button>
        </div>
      </div>

      {addingColumn && activeBoard && (
        <form
          onSubmit={(e) => void handleAddColumn(e)}
          className="flex items-center gap-2 border-b px-5 py-2.5"
          style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-canvas)' }}
        >
          <Input
            autoFocus
            value={newColTitle}
            onChange={(e) => setNewColTitle(e.target.value)}
            placeholder="New column title (e.g. QA / Staging)…"
            className="h-[30px] max-w-xs text-xs"
          />
          <Button type="submit" variant="primary" size="xs">
            Add Column
          </Button>
          <Button type="button" variant="ghost" size="xs" onClick={() => setAddingColumn(false)}>
            Cancel
          </Button>
        </form>
      )}

      {/* Columns Viewport */}
      {!activeBoard ? (
        <div className="flex flex-1 items-center justify-center p-8">
          <EmptyState
            icon={<Columns3 className="h-5 w-5" strokeWidth={1.5} />}
            title="Afno Boards"
            description="Organize projects locally with drag-and-drop Kanban columns, due dates, priority tags, and direct links to encrypted Afno Docs."
            action={
              <Button variant="primary" onClick={() => void handleCreateBoard()}>
                <Plus className="h-3.5 w-3.5" strokeWidth={1.5} />
                Create First Board
              </Button>
            }
          />
        </div>
      ) : (
        <div className="flex flex-1 snap-x snap-mandatory gap-3 overflow-x-auto p-3.5 sm:snap-none sm:gap-4 sm:p-5">
          {activeBoard.columns
            .slice()
            .sort((a, b) => a.order - b.order)
            .map((col, colIdx, allCols) => {
              const colCards = activeBoard.cards
                .filter((c) => c.columnId === col.id)
                .sort((a, b) => a.order - b.order);

              return (
                <div
                  key={col.id}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => {
                    e.preventDefault();
                    if (draggingCardId) {
                      void moveCardToColumn(draggingCardId, col.id);
                      setDraggingCardId(null);
                    }
                  }}
                  className="flex w-[84vw] max-w-[300px] shrink-0 snap-start flex-col rounded-[8px] border sm:w-[280px]"
                  style={{
                    borderColor: 'var(--border-hairline)',
                    backgroundColor: 'var(--bg-rail)',
                  }}
                >
                  <div
                    className="flex items-center justify-between border-b px-3.5 py-2.5"
                    style={{ borderColor: 'var(--border-hairline)' }}
                  >
                    <div className="flex items-center gap-2">
                      <span className="text-[12.5px] font-semibold">{col.title}</span>
                      <span className="font-mono-tabular text-[11px]" style={{ color: 'var(--text-faint)' }}>
                        {colCards.length}
                      </span>
                    </div>
                    <IconButton
                      size="xs"
                      onClick={() => openAddCardModal(col.id)}
                      aria-label={`Add card to ${col.title}`}
                      title={`Add card to ${col.title}`}
                    >
                      <Plus className="h-3.5 w-3.5" strokeWidth={1.5} />
                    </IconButton>
                  </div>

                  <div className="flex-1 space-y-2 overflow-y-auto p-2.5">
                    {colCards.length === 0 ? (
                      <button
                        type="button"
                        onClick={() => openAddCardModal(col.id)}
                        className="w-full rounded-[6px] border border-dashed py-5 text-center text-[11px] transition-colors hover:bg-[var(--bg-hover)]"
                        style={{ borderColor: 'var(--border-hairline)', color: 'var(--text-faint)' }}
                      >
                        Drop card or + Add task
                      </button>
                    ) : (
                      colCards.map((card) => {
                        const linkedDoc = card.linkedDocId
                          ? docs.find((d) => d.id === card.linkedDocId)
                          : undefined;
                        return (
                          <div
                            key={card.id}
                            draggable
                            onDragStart={() => setDraggingCardId(card.id)}
                            onDragEnd={() => setDraggingCardId(null)}
                            className="cursor-grab rounded-[6px] border p-3 transition-colors hover:border-[var(--border-strong)] active:cursor-grabbing"
                            style={{
                              borderColor: 'var(--border-hairline)',
                              backgroundColor: 'var(--bg-canvas)',
                            }}
                          >
                            <div className="flex items-start justify-between gap-2">
                              <button
                                type="button"
                                onClick={() => openAddCardModal(col.id, card)}
                                className="flex-1 text-left text-[12.5px] font-medium leading-snug hover:underline"
                                style={{ color: 'var(--text-primary)' }}
                              >
                                {card.title}
                              </button>
                              <span
                                className="font-mono-tabular shrink-0 text-[10px] font-semibold uppercase"
                                style={{ color: priorityColor(card.priority) }}
                              >
                                {card.priority}
                              </span>
                            </div>

                            {card.description && (
                              <p
                                className="mt-1.5 line-clamp-2 text-[11px] leading-relaxed"
                                style={{ color: 'var(--text-muted)' }}
                              >
                                {card.description}
                              </p>
                            )}

                            <div className="mt-2.5 flex flex-wrap items-center justify-between gap-1.5">
                              <div className="flex items-center gap-2 text-[10.5px]" style={{ color: 'var(--text-faint)' }}>
                                {card.dueDate && (
                                  <span className="font-mono-tabular inline-flex items-center gap-1">
                                    <Calendar className="h-3 w-3" strokeWidth={1.5} />
                                    {card.dueDate}
                                  </span>
                                )}
                                {linkedDoc && (
                                  <button
                                    type="button"
                                    onClick={() => onOpenDoc(linkedDoc.id)}
                                    className="inline-flex items-center gap-1 font-medium hover:underline"
                                    style={{ color: 'var(--accent)' }}
                                  >
                                    <FileText className="h-3 w-3" strokeWidth={1.5} />
                                    {linkedDoc.title}
                                  </button>
                                )}
                              </div>
                              <div className="ml-auto flex items-center gap-0.5">
                                {colIdx > 0 && (
                                  <IconButton
                                    size="xs"
                                    onClick={() => void moveCardToColumn(card.id, allCols[colIdx - 1].id)}
                                    title={`Move to ${allCols[colIdx - 1].title}`}
                                    aria-label={`Move to ${allCols[colIdx - 1].title}`}
                                  >
                                    <ArrowLeft className="h-3 w-3" strokeWidth={1.5} />
                                  </IconButton>
                                )}
                                {colIdx < allCols.length - 1 && (
                                  <IconButton
                                    size="xs"
                                    onClick={() => void moveCardToColumn(card.id, allCols[colIdx + 1].id)}
                                    title={`Move to ${allCols[colIdx + 1].title}`}
                                    aria-label={`Move to ${allCols[colIdx + 1].title}`}
                                  >
                                    <ArrowRight className="h-3 w-3" strokeWidth={1.5} />
                                  </IconButton>
                                )}
                              </div>
                            </div>
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              );
            })}
        </div>
      )}

      {/* Create / Edit Card Modal */}
      <ModalFrame
        open={Boolean(cardModal)}
        onClose={() => setCardModal(null)}
        ariaLabel="Card details"
        maxWidthClass="max-w-md"
      >
        {cardModal && (
          <form onSubmit={(e) => void handleSaveCard(e)} className="p-5 space-y-3.5">
            <div className="flex items-center justify-between">
              <h3 className="text-[14px] font-semibold">
                {cardModal.card ? 'Edit Card' : 'New Kanban Card'}
              </h3>
              <IconButton size="xs" onClick={() => setCardModal(null)} aria-label="Close">
                <X className="h-4 w-4" strokeWidth={1.5} />
              </IconButton>
            </div>
            <FieldLabel label="Title">
              <Input
                autoFocus
                required
                value={cardTitle}
                onChange={(e) => setCardTitle(e.target.value)}
                placeholder="Task summary…"
              />
            </FieldLabel>
            <FieldLabel label="Description">
              <Textarea
                rows={3}
                value={cardDesc}
                onChange={(e) => setCardDesc(e.target.value)}
                placeholder="Optional notes, checklist context, or acceptance criteria…"
              />
            </FieldLabel>
            <div className="grid grid-cols-2 gap-3">
              <FieldLabel label="Priority">
                <SegmentedControl<BoardCardPriority>
                  fullWidth
                  value={cardPriority}
                  onChange={setCardPriority}
                  options={[
                    { value: 'low', label: 'Low' },
                    { value: 'medium', label: 'Med' },
                    { value: 'high', label: 'High' },
                  ]}
                />
              </FieldLabel>
              <FieldLabel label="Due date">
                <Input
                  type="date"
                  value={cardDueDate}
                  onChange={(e) => setCardDueDate(e.target.value)}
                />
              </FieldLabel>
            </div>
            <FieldLabel label="Link Afno Doc">
              <select
                value={cardDocId}
                onChange={(e) => setCardDocId(e.target.value)}
                className="nw-input h-[36px] w-full px-2.5 text-xs"
              >
                <option value="">None</option>
                {docs.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.title || 'Untitled Document'} ({formatRelativeTime(d.updatedAt)})
                  </option>
                ))}
              </select>
            </FieldLabel>
            <div className="flex items-center justify-between pt-2">
              {cardModal.card ? (
                <Button
                  type="button"
                  variant="danger"
                  size="sm"
                  onClick={() => void handleDeleteCard(cardModal.card!.id)}
                >
                  Delete
                </Button>
              ) : (
                <span />
              )}
              <div className="flex items-center gap-2">
                <Button type="button" variant="ghost" size="sm" onClick={() => setCardModal(null)}>
                  Cancel
                </Button>
                <Button type="submit" variant="primary" size="sm">
                  {cardModal.card ? 'Save Changes' : 'Add Card'}
                </Button>
              </div>
            </div>
          </form>
        )}
      </ModalFrame>
    </div>
  );
};
