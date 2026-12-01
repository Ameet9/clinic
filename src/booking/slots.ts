import { DateTime } from 'luxon';

export interface ScheduleWindow {
  weekday: number; // ISO 1 = Monday ... 7 = Sunday
  start_time: string; // 'HH:MM' or 'HH:MM:SS'
  end_time: string;
  slot_minutes: number;
  break_start: string | null;
  break_end: string | null;
}

export interface ScheduleException {
  date: string; // 'YYYY-MM-DD'
  type: 'leave' | 'extra_hours';
  start_time: string | null;
  end_time: string | null;
}

export interface Interval {
  start: Date;
  end: Date;
}

export interface SlotInput {
  date: string; // clinic-local date 'YYYY-MM-DD'
  timezone: string;
  schedules: ScheduleWindow[];
  exceptions: ScheduleException[];
  busy: Interval[]; // existing active appointments for this doctor
  now: Date;
  minLeadMinutes: number;
}

const DEFAULT_SLOT_MINUTES = 15;

function at(day: DateTime, time: string): DateTime {
  const [h, m] = time.split(':').map(Number);
  return day.set({ hour: h ?? 0, minute: m ?? 0, second: 0, millisecond: 0 });
}

function overlaps(a: Interval, b: Interval): boolean {
  return a.start < b.end && b.start < a.end;
}

/**
 * Pure slot engine: the free slots for one doctor on one clinic-local date,
 * built from the weekly schedule, minus breaks, leave, existing bookings and the lead time.
 */
export function generateSlots(input: SlotInput): Interval[] {
  const day = DateTime.fromISO(input.date, { zone: input.timezone }).startOf('day');
  if (!day.isValid) return [];

  const dayExceptions = input.exceptions.filter((e) => e.date === input.date);
  if (dayExceptions.some((e) => e.type === 'leave' && e.start_time === null)) return [];

  const windows = input.schedules.filter((s) => s.weekday === day.weekday);
  const slotMinutes = windows[0]?.slot_minutes ?? DEFAULT_SLOT_MINUTES;

  const blocked: Interval[] = [...input.busy];
  for (const w of windows) {
    if (w.break_start && w.break_end) {
      blocked.push({ start: at(day, w.break_start).toJSDate(), end: at(day, w.break_end).toJSDate() });
    }
  }
  for (const e of dayExceptions) {
    if (e.type === 'leave' && e.start_time && e.end_time) {
      blocked.push({ start: at(day, e.start_time).toJSDate(), end: at(day, e.end_time).toJSDate() });
    }
  }

  const ranges: Array<{ start: DateTime; end: DateTime; step: number }> = windows.map((w) => ({
    start: at(day, w.start_time),
    end: at(day, w.end_time),
    step: w.slot_minutes,
  }));
  for (const e of dayExceptions) {
    if (e.type === 'extra_hours' && e.start_time && e.end_time) {
      ranges.push({ start: at(day, e.start_time), end: at(day, e.end_time), step: slotMinutes });
    }
  }

  const earliest = input.now.getTime() + input.minLeadMinutes * 60_000;
  const seen = new Set<number>();
  const slots: Interval[] = [];

  for (const r of ranges) {
    for (let s = r.start; s.plus({ minutes: r.step }) <= r.end; s = s.plus({ minutes: r.step })) {
      const slot = { start: s.toJSDate(), end: s.plus({ minutes: r.step }).toJSDate() };
      const t = slot.start.getTime();
      if (t < earliest || seen.has(t)) continue;
      if (blocked.some((b) => overlaps(slot, b))) continue;
      seen.add(t);
      slots.push(slot);
    }
  }

  return slots.sort((a, b) => a.start.getTime() - b.start.getTime());
}
