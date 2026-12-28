/**
 * @file ConvertMessageModal.tsx
 * @description One-click modal converting any Afno Mail InboxMessage directly into
 * a Boards task card or a Calendar event within the active Self/Work scope.
 */

import React, { useEffect, useState } from 'react';
import { Calendar, Columns3 } from 'lucide-react';
import { randomId } from '../../core/crypto';
import { db } from '../../core/db';
import type { BoardRecord, CalendarEventRecord, InboxMessage } from '../../core/types';
import { filterByVault, getActiveVaultId } from '../../core/vaultScope';
import { Button, FieldLabel, Input, ModalFrame, SegmentedControl, Textarea } from '../ui/primitives';

interface ConvertMessageModalProps {
  open: boolean;
  mode: 'task' | 'event';
  message: InboxMessage | null;
  onClose: () => void;
  onConverted: (kind: 'task' | 'event', title: string) => void;
}

export const ConvertMessageModal: React.FC<ConvertMessageModalProps> = ({
  open,
  mode: initialMode,
  message,
  onClose,
  onConverted,
}) => {
  const [kind, setKind] = useState<'task' | 'event'>(initialMode);
  const [title, setTitle] = useState('');
  const [notes, setNotes] = useState('');
  const [dateStr, setDateStr] = useState('');
  const [timeStr, setTimeStr] = useState('10:00');
  const [boards, setBoards] = useState<BoardRecord[]>([]);
  const [selectedBoardId, setSelectedBoardId] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setKind(initialMode);
  }, [initialMode, open]);

  useEffect(() => {
    if (!open || !message) return;
    setTitle(message.subject || `Follow up with ${message.senderHandle}`);
    setNotes(message.body?.slice(0, 600) || '');
    const tomorrow = new Date(Date.now() + 86_400_000);
    setDateStr(tomorrow.toISOString().slice(0, 10));
    setTimeStr('10:00');

    void db.boards.toArray().then((all) => {
      const scoped = filterByVault(all, getActiveVaultId());
      setBoards(scoped);
      setSelectedBoardId(scoped[0]?.id || '');
    });
  }, [open, message]);

  if (!open || !message) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return;
    setSaving(true);
    try {
      const vaultId = getActiveVaultId();
      const now = Date.now();
      if (kind === 'task') {
        const existingBoard = boards.find((b) => b.id === selectedBoardId);
        const board: BoardRecord = existingBoard ?? {
          id: `board-${randomId(8)}`,
          title: 'Workspace Tasks',
          columns: [
            { id: 'todo', title: 'To Do', order: 0 },
            { id: 'doing', title: 'In Progress', order: 1 },
            { id: 'done', title: 'Done', order: 2 },
          ],
          cards: [],
          createdAt: now,
          updatedAt: now,
          vaultId,
        };
        const firstColId = board.columns[0]?.id || 'todo';
        const updated: BoardRecord = {
          ...board,
          vaultId,
          cards: [
            {
              id: `card-${randomId(8)}`,
              columnId: firstColId,
              title: title.trim(),
              description: notes.trim() || `From ${message.senderHandle}`,
              priority: 'medium',
              dueDate: dateStr || undefined,
              assigneeHandle: message.senderHandle,
              order: 0,
              createdAt: now,
              updatedAt: now,
            },
            ...board.cards,
          ],
          updatedAt: now,
        };
        await db.boards.put(updated);
      } else {
        const event: CalendarEventRecord = {
          id: `ev-${randomId(8)}`,
          title: title.trim(),
          date: dateStr || new Date(now + 86_400_000).toISOString().slice(0, 10),
          startTime: timeStr || '10:00',
          allDay: false,
          notes: notes.trim() || `From ${message.senderHandle}`,
          reminderMinutes: 15,
          recurrence: 'none',
          createdAt: now,
          updatedAt: now,
          vaultId,
        };
        await db.calendarEvents.put(event);
      }
      onConverted(kind, title.trim());
      onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <ModalFrame open={open} onClose={onClose} ariaLabel="Convert message" maxWidthClass="max-w-md">
      <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4 p-5">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-[14px] font-semibold">Convert Message</h2>
          <SegmentedControl<'task' | 'event'>
            ariaLabel="Conversion target"
            value={kind}
            onChange={setKind}
            options={[
              { value: 'task', label: 'Task' },
              { value: 'event', label: 'Event' },
            ]}
          />
        </div>

        <FieldLabel label="Title">
          <Input value={title} onChange={(e) => setTitle(e.target.value)} required autoFocus />
        </FieldLabel>

        {kind === 'task' && boards.length > 0 && (
          <FieldLabel label="Board">
            <select
              value={selectedBoardId}
              onChange={(e) => setSelectedBoardId(e.target.value)}
              className="h-[34px] w-full rounded-[6px] border px-2.5 text-xs outline-none"
              style={{
                backgroundColor: 'var(--bg-rail)',
                borderColor: 'var(--border-hairline)',
                color: 'var(--text-primary)',
              }}
            >
              {boards.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.title}
                </option>
              ))}
            </select>
          </FieldLabel>
        )}

        {kind === 'event' && (
          <div className="grid grid-cols-2 gap-3">
            <FieldLabel label="Date">
              <Input type="date" value={dateStr} onChange={(e) => setDateStr(e.target.value)} required />
            </FieldLabel>
            <FieldLabel label="Start Time">
              <Input type="time" value={timeStr} onChange={(e) => setTimeStr(e.target.value)} required />
            </FieldLabel>
          </div>
        )}

        <FieldLabel label="Notes">
          <Textarea rows={4} value={notes} onChange={(e) => setNotes(e.target.value)} />
        </FieldLabel>

        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" size="sm" disabled={saving}>
            {kind === 'task' ? (
              <Columns3 className="h-3.5 w-3.5" strokeWidth={1.5} />
            ) : (
              <Calendar className="h-3.5 w-3.5" strokeWidth={1.5} />
            )}
            {saving ? 'Saving…' : kind === 'task' ? 'Create Task' : 'Schedule Event'}
          </Button>
        </div>
      </form>
    </ModalFrame>
  );
};
