/**
 * @file calendarRecurrence.ts
 * @description Pure helpers for recurring Calendar event expansion, .ics RRULE/VALARM
 * parsing/formatting, and deduplicated reminder alert checks.
 */

import type { CalendarEventRecord, CalendarRecurrence } from './types';

export interface ExpandedCalendarEvent {
  /** Base event persisted in IndexedDB. */
  base: CalendarEventRecord;
  /** Expanded occurrence date (YYYY-MM-DD). */
  occurrenceDate: string;
  /** Unique key per occurrence for rendering & reminder deduplication. */
  occurrenceKey: string;
  isRecurringInstance: boolean;
}

export const RECURRENCE_LABELS: Record<CalendarRecurrence, string> = {
  none: 'Does not repeat',
  daily: 'Daily',
  weekly: 'Weekly',
  monthly: 'Monthly',
  yearly: 'Yearly',
};

export const REMINDER_OPTIONS: { value: number; label: string }[] = [
  { value: -1, label: 'No reminder' },
  { value: 0, label: 'At start time' },
  { value: 10, label: '10 minutes before' },
  { value: 30, label: '30 minutes before' },
  { value: 60, label: '1 hour before' },
  { value: 1440, label: '1 day before' },
];

export function toIsoDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function parseIsoLocalDate(iso: string): Date | null {
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0, 0);
  return Number.isNaN(d.getTime()) ? null : d;
}

function advanceDate(base: Date, freq: CalendarRecurrence, step: number): Date {
  const d = new Date(base.getTime());
  if (freq === 'daily') d.setDate(d.getDate() + step);
  else if (freq === 'weekly') d.setDate(d.getDate() + step * 7);
  else if (freq === 'monthly') d.setMonth(d.getMonth() + step);
  else if (freq === 'yearly') d.setFullYear(d.getFullYear() + step);
  return d;
}

/** Expands events (including recurring rules) into concrete occurrences inside [rangeStartIso, rangeEndIso]. */
export function expandEventsInRange(
  events: CalendarEventRecord[],
  rangeStartIso: string,
  rangeEndIso: string,
  maxPerEvent = 90
): ExpandedCalendarEvent[] {
  const out: ExpandedCalendarEvent[] = [];

  for (const ev of events) {
    const freq: CalendarRecurrence = ev.recurrence ?? 'none';
    if (freq === 'none') {
      if (ev.date >= rangeStartIso && ev.date <= rangeEndIso) {
        out.push({
          base: ev,
          occurrenceDate: ev.date,
          occurrenceKey: `${ev.id}@${ev.date}`,
          isRecurringInstance: false,
        });
      }
      continue;
    }

    const start = parseIsoLocalDate(ev.date);
    if (!start) continue;
    const untilIso = ev.recurrenceUntil && ev.recurrenceUntil < rangeEndIso ? ev.recurrenceUntil : rangeEndIso;

    for (let step = 0; step < maxPerEvent * 4; step++) {
      const occ = advanceDate(start, freq, step);
      const occIso = toIsoDate(occ);
      if (occIso > untilIso) break;
      if (occIso >= rangeStartIso) {
        out.push({
          base: ev,
          occurrenceDate: occIso,
          occurrenceKey: `${ev.id}@${occIso}`,
          isRecurringInstance: step > 0,
        });
        if (out.filter((x) => x.base.id === ev.id).length >= maxPerEvent) break;
      }
    }
  }

  return out.sort((a, b) => {
    if (a.occurrenceDate !== b.occurrenceDate) {
      return a.occurrenceDate.localeCompare(b.occurrenceDate);
    }
    return (a.base.startTime || '00:00').localeCompare(b.base.startTime || '00:00');
  });
}

export function formatIcsRrule(ev: CalendarEventRecord): string | null {
  const freq = ev.recurrence ?? 'none';
  if (freq === 'none') return null;
  let rule = `RRULE:FREQ=${freq.toUpperCase()}`;
  if (ev.recurrenceUntil && /^\d{4}-\d{2}-\d{2}$/.test(ev.recurrenceUntil)) {
    rule += `;UNTIL=${ev.recurrenceUntil.replace(/-/g, '')}T235959Z`;
  }
  return rule;
}

export function parseIcsRrule(block: string): {
  recurrence: CalendarRecurrence;
  recurrenceUntil?: string;
} {
  const m = block.match(/^RRULE:(.*)$/mi);
  if (!m) return { recurrence: 'none' };
  const body = m[1].toUpperCase();
  let recurrence: CalendarRecurrence = 'none';
  if (body.includes('FREQ=DAILY')) recurrence = 'daily';
  else if (body.includes('FREQ=WEEKLY')) recurrence = 'weekly';
  else if (body.includes('FREQ=MONTHLY')) recurrence = 'monthly';
  else if (body.includes('FREQ=YEARLY')) recurrence = 'yearly';

  const untilMatch = body.match(/UNTIL=(\d{4})(\d{2})(\d{2})/);
  const recurrenceUntil = untilMatch
    ? `${untilMatch[1]}-${untilMatch[2]}-${untilMatch[3]}`
    : undefined;
  return { recurrence, recurrenceUntil };
}

const NOTIFIED_STORAGE_KEY = 'afno_notified_reminders_v1';

function loadNotifiedKeys(): Set<string> {
  try {
    const raw = window.localStorage.getItem(NOTIFIED_STORAGE_KEY);
    if (!raw) return new Set();
    const arr = JSON.parse(raw) as unknown;
    return Array.isArray(arr) ? new Set(arr.filter((x): x is string => typeof x === 'string')) : new Set();
  } catch {
    return new Set();
  }
}

function saveNotifiedKeys(keys: Set<string>): void {
  try {
    const trimmed = Array.from(keys).slice(-200);
    window.localStorage.setItem(NOTIFIED_STORAGE_KEY, JSON.stringify(trimmed));
  } catch {
    // Ignore storage quota issues
  }
}

/** Returns newly-due reminder occurrences within the current check window, deduplicated. */
export function collectDueReminders(
  events: CalendarEventRecord[],
  nowMs = Date.now()
): ExpandedCalendarEvent[] {
  const today = new Date(nowMs);
  const startIso = toIsoDate(new Date(today.getTime() - 86_400_000));
  const endIso = toIsoDate(new Date(today.getTime() + 86_400_000 * 2));
  const expanded = expandEventsInRange(events, startIso, endIso, 10);
  const seen = loadNotifiedKeys();
  const due: ExpandedCalendarEvent[] = [];

  for (const occ of expanded) {
    const offsetMin = occ.base.reminderMinutes;
    if (typeof offsetMin !== 'number' || offsetMin < 0) continue;
    const d = parseIsoLocalDate(occ.occurrenceDate);
    if (!d) continue;
    if (!occ.base.allDay && occ.base.startTime) {
      const [hh, mm] = occ.base.startTime.split(':').map(Number);
      d.setHours(Number.isFinite(hh) ? hh : 9, Number.isFinite(mm) ? mm : 0, 0, 0);
    } else {
      d.setHours(9, 0, 0, 0);
    }
    const triggerAt = d.getTime() - offsetMin * 60_000;
    const reminderKey = `${occ.occurrenceKey}:${offsetMin}`;
    // Fire if trigger time passed within the last 10 minutes and has not fired yet
    if (nowMs >= triggerAt && nowMs - triggerAt <= 10 * 60_000 && !seen.has(reminderKey)) {
      seen.add(reminderKey);
      due.push(occ);
    }
  }

  if (due.length > 0) saveNotifiedKeys(seen);
  return due;
}
