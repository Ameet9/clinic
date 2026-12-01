import { describe, expect, it } from 'vitest';
import { generateSlots, type ScheduleWindow } from '../src/booking/slots.js';
import { fmtTime } from '../src/booking/format.js';
import { TZ, ist } from './helpers.js';

const monSat: ScheduleWindow[] = [1, 2, 3, 4, 5, 6].map((weekday) => ({
  weekday,
  start_time: '10:00:00',
  end_time: '18:00:00',
  slot_minutes: 15,
  break_start: '13:00:00',
  break_end: '14:00:00',
}));

const base = {
  timezone: TZ,
  schedules: monSat,
  exceptions: [],
  busy: [],
  now: ist('2026-12-01T00:00'),
  minLeadMinutes: 30,
};

const times = (slots: { start: Date }[]) => slots.map((s) => fmtTime(s.start, TZ));

describe('generateSlots', () => {
  it('builds 15-minute slots across working hours, skipping the lunch break', () => {
    const slots = generateSlots({ ...base, date: '2026-12-08' });
    expect(slots).toHaveLength(28); // 7 working hours x 4
    expect(times(slots)[0]).toBe('10:00 AM');
    expect(times(slots)).not.toContain('1:00 PM');
    expect(times(slots)).toContain('12:45 PM');
    expect(times(slots)).toContain('2:00 PM');
    expect(times(slots).at(-1)).toBe('5:45 PM');
  });

  it('returns nothing on a day off (Sunday)', () => {
    expect(generateSlots({ ...base, date: '2026-12-06' })).toEqual([]);
  });

  it('removes booked times and respects the lead time', () => {
    const slots = generateSlots({
      ...base,
      date: '2026-12-08',
      now: ist('2026-12-08T10:20'),
      busy: [{ start: ist('2026-12-08T11:00'), end: ist('2026-12-08T11:15') }],
    });
    expect(times(slots)[0]).toBe('11:15 AM'); // 10:50 is the earliest allowed start, 11:00 is booked
  });

  it('handles whole-day leave, partial leave and extra hours', () => {
    expect(
      generateSlots({
        ...base,
        date: '2026-12-08',
        exceptions: [{ date: '2026-12-08', type: 'leave', start_time: null, end_time: null }],
      }),
    ).toEqual([]);

    const partial = generateSlots({
      ...base,
      date: '2026-12-08',
      exceptions: [{ date: '2026-12-08', type: 'leave', start_time: '10:00:00', end_time: '12:00:00' }],
    });
    expect(times(partial)[0]).toBe('12:00 PM');

    const sunday = generateSlots({
      ...base,
      date: '2026-12-06',
      exceptions: [{ date: '2026-12-06', type: 'extra_hours', start_time: '09:00:00', end_time: '10:00:00' }],
    });
    expect(times(sunday)).toEqual(['9:00 AM', '9:15 AM', '9:30 AM', '9:45 AM']);
  });
});
