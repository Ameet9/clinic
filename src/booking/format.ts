import { DateTime } from 'luxon';
import type { Clinic } from '../types.js';

export function appointmentRef(clinic: Pick<Clinic, 'ref_prefix'>, appointmentId: string | number): string {
  return `${clinic.ref_prefix}-${1000 + Number(appointmentId)}`;
}

/** Parses 'CC-1042' (or '1042') back to an appointment id. */
export function parseRef(text: string): number | null {
  const m = text.match(/(\d{4,})/);
  if (!m) return null;
  const id = Number(m[1]) - 1000;
  return id > 0 ? id : null;
}

export const local = (d: Date, tz: string) => DateTime.fromJSDate(d, { zone: tz });

/** 10:15 AM */
export const fmtTime = (d: Date, tz: string) => local(d, tz).toFormat('h:mm a');
/** Wed, 2 Dec 2026 */
export const fmtLongDate = (d: Date, tz: string) => local(d, tz).toFormat('ccc, d LLL yyyy');
/** Wed 2 Dec */
export const fmtShortDate = (d: Date, tz: string) => local(d, tz).toFormat('ccc d LLL');

/** Button label for a date: "Today, Tue 1 Dec", "Tomorrow, Wed 2 Dec" or "Thu 3 Dec". */
export function dateLabel(isoDate: string, tz: string, now: Date): string {
  const day = DateTime.fromISO(isoDate, { zone: tz });
  const today = DateTime.fromJSDate(now, { zone: tz }).startOf('day');
  const short = day.toFormat('ccc d LLL');
  const diff = Math.round(day.startOf('day').diff(today, 'days').days);
  if (diff === 0) return `Today, ${short}`;
  if (diff === 1) return `Tomorrow, ${short}`;
  return short;
}

/** 'YYYY-MM-DD' (a clinic-local date) -> 'Wed 2 Dec' */
export const isoShortDate = (isoDate: string, tz: string) => DateTime.fromISO(isoDate, { zone: tz }).toFormat('ccc d LLL');
