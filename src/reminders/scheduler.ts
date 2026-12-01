import { DateTime } from 'luxon';
import { now } from '../clock.js';
import type { Db } from '../db/pool.js';
import type { Appointment, Clinic } from '../types.js';

/** Hour of day (clinic-local) at which recall reminders are sent. */
export const RECALL_SEND_HOUR = 10;

/** Queues one reminder per configured offset (default 2 hours before), skipping times already past. */
export async function scheduleReminders(db: Db, clinic: Clinic, appt: Appointment): Promise<void> {
  const current = now().getTime();
  for (const offset of clinic.reminder_offsets_minutes) {
    const sendAt = new Date(appt.start_at.getTime() - offset * 60_000);
    if (sendAt.getTime() <= current) continue;
    await db.query(
      `INSERT INTO scheduled_messages (clinic_id, patient_id, appointment_id, kind, send_at)
       VALUES ($1, $2, $3, 'reminder', $4)`,
      [clinic.id, appt.patient_id, appt.id, sendAt],
    );
  }
}

export async function cancelPending(db: Db, appointmentId: string | number, kind?: 'reminder' | 'recall'): Promise<void> {
  await db.query(
    `UPDATE scheduled_messages SET status = 'cancelled'
     WHERE appointment_id = $1 AND status = 'pending' AND ($2::text IS NULL OR kind = $2)`,
    [appointmentId, kind ?? null],
  );
}

/** When the recall for a follow-up date should go out: that date at 10:00 clinic time, or now if already past. */
export function recallSendAt(clinic: Clinic, dueOn: string): Date {
  const at = DateTime.fromISO(dueOn, { zone: clinic.timezone }).set({ hour: RECALL_SEND_HOUR, minute: 0 }).toJSDate();
  const current = now();
  return at < current ? current : at;
}

/** Queues a recall reminder for a completed visit. Any earlier pending recall for that visit is replaced. */
export async function scheduleRecall(db: Db, clinic: Clinic, appt: Appointment, sendAt: Date): Promise<void> {
  await cancelPending(db, appt.id, 'recall');
  await db.query(
    `INSERT INTO scheduled_messages (clinic_id, patient_id, appointment_id, kind, send_at)
     VALUES ($1, $2, $3, 'recall', $4)`,
    [clinic.id, appt.patient_id, appt.id, sendAt],
  );
}
