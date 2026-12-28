import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Calendar as CalendarIcon,
  ChevronLeft,
  ChevronRight,
  Download,
  Plus,
  Server,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { ExternalBridgeGuide } from '../../components/ExternalBridgeGuide';
import {
  RECURRENCE_LABELS,
  REMINDER_OPTIONS,
  expandEventsInRange,
  formatIcsRrule,
  parseIcsRrule,
  toIsoDate,
} from '../../core/calendarRecurrence';
import { randomId } from '../../core/crypto';
import { db } from '../../core/db';
import { filterByVault, getActiveVaultId, withVaultScope } from '../../core/vaultScope';
import { downloadTextFile } from '../../core/selfHost';
import type { CalendarEventRecord, CalendarRecurrence } from '../../core/types';
import {
  Button,
  EmptyState,
  FieldLabel,
  IconButton,
  Input,
  MetaLine,
  ModalFrame,
  SegmentedControl,
  SurfaceCard,
  Textarea,
} from '../../components/ui/primitives';

interface CalendarModuleProps {
  onBreadcrumbChange: (label: string) => void;
  onNotify: (msg: string, tone?: 'neutral' | 'ok' | 'warn' | 'err') => void;
}

function exportEventsToIcs(events: CalendarEventRecord[]): string {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Afno//Workspace Calendar//EN',
    'CALSCALE:GREGORIAN',
  ];
  for (const ev of events) {
    const dt = ev.date.replace(/-/g, '');
    const st = (ev.startTime || '09:00').replace(':', '') + '00';
    const et = (ev.endTime || '10:00').replace(':', '') + '00';
    lines.push('BEGIN:VEVENT');
    lines.push(`UID:${ev.id}@afno.me`);
    if (ev.allDay) {
      lines.push(`DTSTART;VALUE=DATE:${dt}`);
    } else {
      lines.push(`DTSTART:${dt}T${st}`);
      lines.push(`DTEND:${dt}T${et}`);
    }
    const rrule = formatIcsRrule(ev);
    if (rrule) lines.push(rrule);
    lines.push(`SUMMARY:${ev.title.replace(/\r?\n/g, ' ')}`);
    if (ev.location) lines.push(`LOCATION:${ev.location.replace(/\r?\n/g, ' ')}`);
    if (ev.notes) lines.push(`DESCRIPTION:${ev.notes.replace(/\r?\n/g, '\\n')}`);
    if (typeof ev.reminderMinutes === 'number' && ev.reminderMinutes >= 0) {
      lines.push('BEGIN:VALARM');
      lines.push(`TRIGGER:-PT${ev.reminderMinutes}M`);
      lines.push('ACTION:DISPLAY');
      lines.push(`DESCRIPTION:${ev.title.replace(/\r?\n/g, ' ')}`);
      lines.push('END:VALARM');
    }
    lines.push('END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return lines.join('\r\n');
}

function parseIcsEvents(text: string): CalendarEventRecord[] {
  const blocks = text.split(/BEGIN:VEVENT/i).slice(1);
  const now = Date.now();
  const out: CalendarEventRecord[] = [];
  for (const raw of blocks) {
    const body = raw.split(/END:VEVENT/i)[0] || '';
    const get = (key: string) => {
      const m = body.match(new RegExp(`^${key}(?:;[^:]*)?:(.*)$`, 'mi'));
      return m ? m[1].trim() : '';
    };
    const title = get('SUMMARY');
    const dtRaw = get('DTSTART');
    if (!title || dtRaw.length < 8) continue;
    const y = dtRaw.slice(0, 4);
    const m = dtRaw.slice(4, 6);
    const d = dtRaw.slice(6, 8);
    const timeMatch = dtRaw.match(/T(\d{2})(\d{2})/);
    const startTime = timeMatch ? `${timeMatch[1]}:${timeMatch[2]}` : '09:00';
    const { recurrence, recurrenceUntil } = parseIcsRrule(body);
    out.push({
      id: `cal-${randomId(8)}`,
      title,
      date: `${y}-${m}-${d}`,
      startTime,
      allDay: !timeMatch,
      location: get('LOCATION') || undefined,
      notes: get('DESCRIPTION').replace(/\\n/g, '\n') || undefined,
      recurrence,
      recurrenceUntil,
      createdAt: now,
      updatedAt: now,
    });
  }
  return out;
}

export const CalendarModule: React.FC<CalendarModuleProps> = ({
  onBreadcrumbChange,
  onNotify,
}) => {
  const todayIso = toIsoDate(new Date());
  const [events, setEvents] = useState<CalendarEventRecord[]>([]);
  const [view, setView] = useState<'agenda' | 'month'>('agenda');
  const [selectedDayIso, setSelectedDayIso] = useState<string>(todayIso);
  const [cursorMonth, setCursorMonth] = useState(() => {
    const d = new Date();
    return new Date(d.getFullYear(), d.getMonth(), 1);
  });
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<CalendarEventRecord | null>(null);

  // Form state
  const [title, setTitle] = useState('');
  const [date, setDate] = useState(todayIso);
  const [startTime, setStartTime] = useState('09:00');
  const [endTime, setEndTime] = useState('10:00');
  const [allDay, setAllDay] = useState(false);
  const [location, setLocation] = useState('');
  const [notes, setNotes] = useState('');
  const [recurrence, setRecurrence] = useState<CalendarRecurrence>('none');
  const [recurrenceUntil, setRecurrenceUntil] = useState('');
  const [reminderMinutes, setReminderMinutes] = useState<number>(-1);
  const [bridgeModalOpen, setBridgeModalOpen] = useState(false);
  const [error, setError] = useState('');

  const loadEvents = useCallback(async () => {
    const rows = filterByVault(await db.calendarEvents.orderBy('date').toArray());
    rows.sort((a, b) => a.date.localeCompare(b.date) || a.startTime.localeCompare(b.startTime));
    setEvents(rows);
  }, []);

  useEffect(() => {
    onBreadcrumbChange(view === 'month' ? 'Month' : 'Agenda');
    void loadEvents();
  }, [view, onBreadcrumbChange, loadEvents]);

  const openNewEvent = (presetDate = todayIso) => {
    setEditing(null);
    setTitle('');
    setDate(presetDate);
    setStartTime('09:00');
    setEndTime('10:00');
    setAllDay(false);
    setLocation('');
    setNotes('');
    setRecurrence('none');
    setRecurrenceUntil('');
    setReminderMinutes(10);
    setError('');
    setModalOpen(true);
  };

  const openEditEvent = (ev: CalendarEventRecord) => {
    setEditing(ev);
    setTitle(ev.title);
    setDate(ev.date);
    setStartTime(ev.startTime || '09:00');
    setEndTime(ev.endTime || '');
    setAllDay(Boolean(ev.allDay));
    setLocation(ev.location ?? '');
    setNotes(ev.notes ?? '');
    setRecurrence(ev.recurrence ?? 'none');
    setRecurrenceUntil(ev.recurrenceUntil ?? '');
    setReminderMinutes(typeof ev.reminderMinutes === 'number' ? ev.reminderMinutes : -1);
    setError('');
    setModalOpen(true);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    if (!title.trim()) {
      setError('Enter an event title.');
      return;
    }
    if (!date) {
      setError('Choose a date.');
      return;
    }
    if (!allDay && endTime && endTime < startTime) {
      setError('End time must be after start time.');
      return;
    }
    const now = Date.now();
    const record: CalendarEventRecord = {
      id: editing?.id ?? `cal-${randomId(8)}`,
      title: title.trim(),
      date,
      startTime: allDay ? '00:00' : startTime,
      endTime: allDay ? undefined : endTime || undefined,
      allDay,
      location: location.trim() || undefined,
      notes: notes.trim() || undefined,
      reminderMinutes: reminderMinutes >= 0 ? reminderMinutes : undefined,
      recurrence,
      recurrenceUntil: recurrence !== 'none' && recurrenceUntil ? recurrenceUntil : undefined,
      createdAt: editing?.createdAt ?? now,
      updatedAt: now,
      vaultId: editing?.vaultId ?? getActiveVaultId(),
    };
    await db.calendarEvents.put(record);
    setModalOpen(false);
    await loadEvents();
    onNotify(editing ? 'Event updated.' : 'Event added to Calendar.', 'ok');
  };

  const handleDelete = async (id: string) => {
    await db.calendarEvents.delete(id);
    if (editing?.id === id) setModalOpen(false);
    await loadEvents();
    onNotify('Event removed.', 'neutral');
  };

  const handleImportIcs = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = parseIcsEvents(text);
      if (parsed.length === 0) {
        onNotify('No VEVENT entries found in .ics file.', 'warn');
        return;
      }
      await db.calendarEvents.bulkPut(parsed.map((ev) => withVaultScope(ev)));
      await loadEvents();
      onNotify(`Imported ${parsed.length} event(s).`, 'ok');
    } catch {
      onNotify('Failed to import .ics file.', 'err');
    }
  };

  const monthDays = useMemo(() => {
    const year = cursorMonth.getFullYear();
    const month = cursorMonth.getMonth();
    const firstDay = new Date(year, month, 1).getDay();
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const cells: { iso: string | null; day: number | null }[] = [];
    for (let i = 0; i < firstDay; i++) cells.push({ iso: null, day: null });
    for (let d = 1; d <= daysInMonth; d++) {
      const iso = `${year}-${String(month + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      cells.push({ iso, day: d });
    }
    return cells;
  }, [cursorMonth]);

  const eventsByDate = useMemo(() => {
    const year = cursorMonth.getFullYear();
    const month = cursorMonth.getMonth();
    const startIso = toIsoDate(new Date(year, month, 1));
    const endIso = toIsoDate(new Date(year, month + 1, 0));
    const expanded = expandEventsInRange(events, startIso, endIso, 40);
    const map = new Map<string, CalendarEventRecord[]>();
    for (const occ of expanded) {
      const list = map.get(occ.occurrenceDate) ?? [];
      list.push(occ.base);
      map.set(occ.occurrenceDate, list);
    }
    return map;
  }, [events, cursorMonth]);

  const groupedAgenda = useMemo(() => {
    const horizon = toIsoDate(new Date(Date.now() + 86_400_000 * 90));
    const upcoming = expandEventsInRange(events, todayIso, horizon, 12).map((occ) => ({
      ...occ.base,
      displayDate: occ.occurrenceDate,
      occurrenceKey: occ.occurrenceKey,
    }));
    const past = events
      .filter((e) => e.date < todayIso && (!e.recurrence || e.recurrence === 'none'))
      .reverse();
    return { upcoming, past };
  }, [events, todayIso]);

  const monthLabel = cursorMonth.toLocaleDateString(undefined, {
    month: 'long',
    year: 'numeric',
  });

  return (
    <div className="h-full w-full overflow-y-auto px-3.5 py-5 sm:p-6 lg:p-8">
      <div className="mx-auto max-w-5xl space-y-5 nw-animate-in">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 className="text-[19px] font-semibold tracking-[-0.024em]">Calendar</h2>
            <p className="mt-0.5 text-xs" style={{ color: 'var(--text-muted)' }}>
              Local-first recurring schedule, live reminders, and .ics CalDAV interoperability.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <SegmentedControl<'agenda' | 'month'>
              value={view}
              onChange={setView}
              options={[
                { value: 'agenda', label: 'Agenda' },
                { value: 'month', label: 'Month' },
              ]}
            />
            <label className="inline-flex">
              <input type="file" accept=".ics,text/calendar" className="hidden" onChange={(e) => void handleImportIcs(e)} />
              <span
                className="inline-flex h-[30px] cursor-pointer items-center gap-1.5 rounded-[6px] border px-2.5 text-[12px] font-medium whitespace-nowrap"
                style={{
                  borderColor: 'var(--border-hairline)',
                  backgroundColor: 'var(--bg-surface)',
                  color: 'var(--text-primary)',
                }}
              >
                <Upload className="h-3.5 w-3.5" strokeWidth={1.5} />
                Import .ics
              </span>
            </label>
            <Button
              variant="secondary"
              size="sm"
              disabled={events.length === 0}
              onClick={() => {
                downloadTextFile('afno-calendar.ics', exportEventsToIcs(events), 'text/calendar');
                onNotify('Exported afno-calendar.ics', 'ok');
              }}
            >
              <Download className="h-3.5 w-3.5" strokeWidth={1.5} />
              Export .ics
            </Button>
            <Button variant="secondary" size="sm" onClick={() => setBridgeModalOpen(true)}>
              <Server className="h-3.5 w-3.5" strokeWidth={1.5} />
              Bridge Guide
            </Button>
            <Button variant="primary" size="sm" onClick={() => openNewEvent()}>
              <Plus className="h-3.5 w-3.5" strokeWidth={1.5} />
              New Event
            </Button>
          </div>
        </div>

        {view === 'month' ? (
          <SurfaceCard className="p-4">
            <div className="mb-4 flex items-center justify-between">
              <span className="text-[14px] font-semibold">{monthLabel}</span>
              <div className="flex items-center gap-1">
                <IconButton
                  size="xs"
                  aria-label="Previous month"
                  onClick={() => setCursorMonth((m) => new Date(m.getFullYear(), m.getMonth() - 1, 1))}
                >
                  <ChevronLeft className="h-4 w-4" strokeWidth={1.5} />
                </IconButton>
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    const d = new Date();
                    setCursorMonth(new Date(d.getFullYear(), d.getMonth(), 1));
                  }}
                >
                  Today
                </Button>
                <IconButton
                  size="xs"
                  aria-label="Next month"
                  onClick={() => setCursorMonth((m) => new Date(m.getFullYear(), m.getMonth() + 1, 1))}
                >
                  <ChevronRight className="h-4 w-4" strokeWidth={1.5} />
                </IconButton>
              </div>
            </div>

            <div className="grid grid-cols-7 gap-px border" style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--border-hairline)' }}>
              {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((d) => (
                <div
                  key={d}
                  className="px-1 py-1.5 text-center text-[10.5px] font-medium sm:px-2 sm:text-left sm:text-[11px]"
                  style={{ backgroundColor: 'var(--bg-rail)', color: 'var(--text-faint)' }}
                >
                  <span className="sm:hidden">{d.slice(0, 1)}</span>
                  <span className="hidden sm:inline">{d}</span>
                </div>
              ))}
              {monthDays.map((cell, idx) => {
                const dayEvents = cell.iso ? eventsByDate.get(cell.iso) ?? [] : [];
                const isToday = cell.iso === todayIso;
                const isSelected = cell.iso === selectedDayIso;
                return (
                  <div
                    key={idx}
                    onClick={() => {
                      if (!cell.iso) return;
                      setSelectedDayIso(cell.iso);
                      if (typeof window !== 'undefined' && window.innerWidth >= 640) {
                        openNewEvent(cell.iso);
                      }
                    }}
                    className={`min-h-[48px] p-1 sm:min-h-[84px] sm:p-1.5 ${cell.iso ? 'cursor-pointer' : ''}`}
                    style={{
                      backgroundColor: isSelected
                        ? 'var(--accent-subtle)'
                        : isToday
                          ? 'var(--bg-active)'
                          : 'var(--bg-canvas)',
                    }}
                  >
                    {cell.day !== null && (
                      <>
                        <div className="flex flex-col items-center sm:items-start">
                          <span
                            className="font-mono-tabular text-[11px] font-medium"
                            style={{ color: isToday || isSelected ? 'var(--accent)' : 'var(--text-muted)' }}
                          >
                            {cell.day}
                          </span>
                          {/* Mobile compact indicator */}
                          {dayEvents.length > 0 && (
                            <span
                              className="font-mono-tabular mt-1 rounded-full px-1.5 text-[9.5px] font-medium sm:hidden"
                              style={{
                                backgroundColor: 'var(--bg-surface)',
                                color: 'var(--text-secondary)',
                              }}
                            >
                              {dayEvents.length}
                            </span>
                          )}
                        </div>
                        {/* Desktop inline chips */}
                        <div className="mt-1 hidden space-y-0.5 sm:block">
                          {dayEvents.slice(0, 3).map((ev) => (
                            <button
                              key={ev.id}
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                openEditEvent(ev);
                              }}
                              className="block w-full truncate rounded-[4px] px-1 py-0.5 text-left text-[10.5px]"
                              style={{
                                backgroundColor: 'var(--bg-surface)',
                                color: 'var(--text-primary)',
                              }}
                            >
                              {ev.allDay ? '' : `${ev.startTime} `}{ev.title}
                            </button>
                          ))}
                          {dayEvents.length > 3 && (
                            <span className="font-mono-tabular block px-1 text-[10px]" style={{ color: 'var(--text-faint)' }}>
                              +{dayEvents.length - 3} more
                            </span>
                          )}
                        </div>
                      </>
                    )}
                  </div>
                );
              })}
            </div>

            {/* Mobile tapped-day agenda drawer */}
            <div className="mt-4 space-y-2 border-t pt-3 sm:hidden" style={{ borderColor: 'var(--border-hairline)' }}>
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono-tabular text-xs font-semibold">{selectedDayIso}</span>
                <Button size="xs" variant="secondary" onClick={() => openNewEvent(selectedDayIso)}>
                  <Plus className="h-3 w-3" strokeWidth={1.5} />
                  Add
                </Button>
              </div>
              {(eventsByDate.get(selectedDayIso) ?? []).length === 0 ? (
                <p className="text-xs" style={{ color: 'var(--text-faint)' }}>
                  No events on this day.
                </p>
              ) : (
                <div className="divide-y rounded-[6px] border" style={{ borderColor: 'var(--border-hairline)' }}>
                  {(eventsByDate.get(selectedDayIso) ?? []).map((ev) => (
                    <button
                      key={ev.id}
                      type="button"
                      onClick={() => openEditEvent(ev)}
                      className="flex w-full items-center justify-between gap-2 px-3 py-2.5 text-left text-xs"
                      style={{ borderColor: 'var(--border-hairline)' }}
                    >
                      <span className="truncate font-medium">{ev.title}</span>
                      <span className="font-mono-tabular shrink-0 text-[11px]" style={{ color: 'var(--text-faint)' }}>
                        {ev.allDay ? 'All day' : ev.startTime}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </SurfaceCard>
        ) : events.length === 0 ? (
          <EmptyState
            icon={<CalendarIcon className="h-5 w-5" strokeWidth={1.5} />}
            title="No events scheduled"
            description="Add local-first events or import an .ics calendar file to see your agenda here and on Home."
            action={
              <Button variant="primary" size="sm" onClick={() => openNewEvent()}>
                <Plus className="h-3.5 w-3.5" strokeWidth={1.5} />
                Add First Event
              </Button>
            }
          />
        ) : (
          <div className="space-y-5">
            {groupedAgenda.upcoming.length > 0 && (
              <SurfaceCard className="p-0 overflow-hidden">
                <div className="border-b px-4 py-2.5 text-[12px] font-medium" style={{ borderColor: 'var(--border-hairline)', color: 'var(--text-secondary)' }}>
                  Upcoming ({groupedAgenda.upcoming.length})
                </div>
                <div className="divide-y" style={{ borderColor: 'var(--border-hairline)' }}>
                  {groupedAgenda.upcoming.map((ev) => (
                    <div
                      key={ev.occurrenceKey}
                      onClick={() => openEditEvent(ev)}
                      className="flex cursor-pointer items-center justify-between gap-3 px-4 py-3 transition-colors"
                      style={{ borderColor: 'var(--border-hairline)' }}
                    >
                      <div className="min-w-0">
                        <p className="truncate text-[13px] font-medium">{ev.title}</p>
                        <MetaLine
                          mono
                          className="mt-0.5"
                          items={[
                            ev.displayDate === todayIso ? 'Today' : ev.displayDate,
                            ev.allDay ? 'All day' : ev.endTime ? `${ev.startTime}–${ev.endTime}` : ev.startTime,
                            ev.recurrence && ev.recurrence !== 'none' ? `Repeats ${ev.recurrence}` : '',
                            typeof ev.reminderMinutes === 'number' && ev.reminderMinutes >= 0
                              ? `${ev.reminderMinutes === 0 ? 'At start' : `${ev.reminderMinutes}m alert`}`
                              : '',
                            ev.location || '',
                          ].filter(Boolean)}
                        />
                      </div>
                      <IconButton
                        size="xs"
                        aria-label={`Delete ${ev.title}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleDelete(ev.id);
                        }}
                      >
                        <Trash2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                      </IconButton>
                    </div>
                  ))}
                </div>
              </SurfaceCard>
            )}

            {groupedAgenda.past.length > 0 && (
              <SurfaceCard className="p-0 overflow-hidden">
                <div className="border-b px-4 py-2.5 text-[12px] font-medium" style={{ borderColor: 'var(--border-hairline)', color: 'var(--text-faint)' }}>
                  Past ({groupedAgenda.past.length})
                </div>
                <div className="divide-y opacity-75" style={{ borderColor: 'var(--border-hairline)' }}>
                  {groupedAgenda.past.map((ev) => (
                    <div
                      key={ev.id}
                      onClick={() => openEditEvent(ev)}
                      className="flex cursor-pointer items-center justify-between gap-3 px-4 py-2.5"
                      style={{ borderColor: 'var(--border-hairline)' }}
                    >
                      <div className="min-w-0">
                        <p className="truncate text-[12.5px] font-medium">{ev.title}</p>
                        <MetaLine mono className="mt-0.5" items={[ev.date, ev.allDay ? 'All day' : ev.startTime]} />
                      </div>
                      <IconButton
                        size="xs"
                        aria-label={`Delete ${ev.title}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleDelete(ev.id);
                        }}
                      >
                        <Trash2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                      </IconButton>
                    </div>
                  ))}
                </div>
              </SurfaceCard>
            )}
          </div>
        )}
      </div>

      <ModalFrame
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        ariaLabel={editing ? 'Edit calendar event' : 'New calendar event'}
        maxWidthClass="max-w-md"
      >
        <form onSubmit={(e) => void handleSave(e)} className="space-y-3.5 p-5">
          <h3 className="text-[14px] font-semibold">
            {editing ? 'Edit event' : 'New event'}
          </h3>
          <FieldLabel label="Title">
            <Input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="e.g. Renew afno.me domain"
              autoFocus
            />
          </FieldLabel>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <FieldLabel label="Date">
              <Input type="date" mono value={date} onChange={(e) => setDate(e.target.value)} />
            </FieldLabel>
            <div className="flex items-end pb-2">
              <label className="flex items-center gap-2 text-[12px]" style={{ color: 'var(--text-muted)' }}>
                <input type="checkbox" checked={allDay} onChange={(e) => setAllDay(e.target.checked)} />
                All day
              </label>
            </div>
          </div>
          {!allDay && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <FieldLabel label="Start time">
                <Input type="time" mono value={startTime} onChange={(e) => setStartTime(e.target.value)} />
              </FieldLabel>
              <FieldLabel label="End time">
                <Input type="time" mono value={endTime} onChange={(e) => setEndTime(e.target.value)} />
              </FieldLabel>
            </div>
          )}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <FieldLabel label="Repeat">
              <select
                value={recurrence}
                onChange={(e) => setRecurrence(e.target.value as CalendarRecurrence)}
                className="h-[34px] w-full rounded-[6px] border px-2.5 text-xs outline-none"
                style={{
                  borderColor: 'var(--border-hairline)',
                  backgroundColor: 'var(--bg-canvas)',
                  color: 'var(--text-primary)',
                }}
              >
                {(Object.keys(RECURRENCE_LABELS) as CalendarRecurrence[]).map((k) => (
                  <option key={k} value={k}>
                    {RECURRENCE_LABELS[k]}
                  </option>
                ))}
              </select>
            </FieldLabel>
            <FieldLabel label="Reminder">
              <select
                value={reminderMinutes}
                onChange={(e) => setReminderMinutes(Number(e.target.value))}
                className="h-[34px] w-full rounded-[6px] border px-2.5 text-xs outline-none"
                style={{
                  borderColor: 'var(--border-hairline)',
                  backgroundColor: 'var(--bg-canvas)',
                  color: 'var(--text-primary)',
                }}
              >
                {REMINDER_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </FieldLabel>
          </div>
          {recurrence !== 'none' && (
            <FieldLabel label="Repeat until (optional)">
              <Input
                type="date"
                mono
                value={recurrenceUntil}
                onChange={(e) => setRecurrenceUntil(e.target.value)}
              />
            </FieldLabel>
          )}
          <FieldLabel label="Location (optional)">
            <Input value={location} onChange={(e) => setLocation(e.target.value)} placeholder="Online / office" />
          </FieldLabel>
          <FieldLabel label="Notes (optional — supports [[Doc Title]] and @handle)">
            <Textarea rows={3} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Details, [[links]], or @contact…" />
          </FieldLabel>
          {error && (
            <p className="text-[11.5px]" style={{ color: 'var(--semantic-warn)' }}>
              {error}
            </p>
          )}
          <div className="flex items-center justify-between pt-2">
            {editing ? (
              <Button type="button" variant="ghost" size="sm" onClick={() => void handleDelete(editing.id)}>
                Delete
              </Button>
            ) : (
              <span />
            )}
            <div className="flex gap-2">
              <Button type="button" variant="ghost" size="sm" onClick={() => setModalOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" size="sm">
                {editing ? 'Save Changes' : 'Add Event'}
              </Button>
            </div>
          </div>
        </form>
      </ModalFrame>

      <ModalFrame
        open={bridgeModalOpen}
        onClose={() => setBridgeModalOpen(false)}
        ariaLabel="External email and calendar bridge guide"
        maxWidthClass="max-w-2xl"
      >
        <div className="p-5">
          <div className="mb-4 flex items-center justify-between gap-2">
            <h3 className="text-[14px] font-semibold">External Bridge Setup (IMAP / SMTP / CalDAV)</h3>
            <IconButton size="xs" onClick={() => setBridgeModalOpen(false)} aria-label="Close">
              <X className="h-4 w-4" strokeWidth={1.5} />
            </IconButton>
          </div>
          <ExternalBridgeGuide onNotify={onNotify} />
        </div>
      </ModalFrame>
    </div>
  );
};
