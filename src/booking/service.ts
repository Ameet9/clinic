import { DateTime } from 'luxon';
import { now } from '../clock.js';
import { getPool, isUniqueViolation, withTransaction, type Db } from '../db/pool.js';
import { cancelPending, recallSendAt, scheduleRecall, scheduleReminders } from '../reminders/scheduler.js';
import type { Appointment, AppointmentStatus, AppointmentView, Clinic, Doctor, Patient } from '../types.js';
import { generateSlots, type Interval, type ScheduleException, type ScheduleWindow } from './slots.js';

export class SlotUnavailableError extends Error {
  constructor() {
    super('That time is no longer available');
  }
}

export class AppointmentNotFoundError extends Error {
  constructor() {
    super('Appointment not found');
  }
}

const ACTIVE: AppointmentStatus[] = ['booked', 'confirmed'];

// ---------- clinics and doctors ----------

export async function findClinicForPhoneNumberId(phoneNumberId: string | undefined, db: Db = getPool()): Promise<Clinic | null> {
  if (phoneNumberId) {
    const { rows } = await db.query<Clinic>('SELECT * FROM clinics WHERE whatsapp_phone_number_id = $1', [phoneNumberId]);
    if (rows[0]) return rows[0];
  }
  // Single-clinic pilot: fall back to the only clinic when the number is not mapped.
  const { rows } = await db.query<Clinic>('SELECT * FROM clinics ORDER BY id LIMIT 2');
  return rows.length === 1 ? rows[0]! : null;
}

export async function getClinic(id: number, db: Db = getPool()): Promise<Clinic | null> {
  const { rows } = await db.query<Clinic>('SELECT * FROM clinics WHERE id = $1', [id]);
  return rows[0] ?? null;
}

export async function listDoctors(clinicId: number, db: Db = getPool()): Promise<Doctor[]> {
  const { rows } = await db.query<Doctor>(
    `SELECT id, clinic_id, name, specialty FROM staff
     WHERE clinic_id = $1 AND role = 'doctor' AND active ORDER BY id`,
    [clinicId],
  );
  return rows;
}

export async function getDoctor(clinicId: number, doctorId: number, db: Db = getPool()): Promise<Doctor | null> {
  const { rows } = await db.query<Doctor>(
    `SELECT id, clinic_id, name, specialty FROM staff
     WHERE clinic_id = $1 AND id = $2 AND role = 'doctor' AND active`,
    [clinicId, doctorId],
  );
  return rows[0] ?? null;
}

// ---------- availability ----------

function todayLocal(clinic: Clinic): DateTime {
  return DateTime.fromJSDate(now(), { zone: clinic.timezone }).startOf('day');
}

/** Free slots per clinic-local date for one doctor, over `days` days starting at `fromDate`. */
export async function slotsByDate(
  clinic: Clinic,
  doctorId: number,
  opts: { fromDate?: string; days?: number; excludeAppointmentId?: string | number } = {},
  db: Db = getPool(),
): Promise<Map<string, Interval[]>> {
  const from = opts.fromDate ? DateTime.fromISO(opts.fromDate, { zone: clinic.timezone }) : todayLocal(clinic);
  const days = opts.days ?? clinic.booking_window_days;
  const to = from.plus({ days });

  // Sequential on purpose: `db` may be a single transaction client.
  const schedules = await db.query<ScheduleWindow>(
    `SELECT weekday, start_time::text, end_time::text, slot_minutes, break_start::text, break_end::text
       FROM doctor_schedules WHERE doctor_id = $1`,
    [doctorId],
  );
  const exceptions = await db.query<ScheduleException>(
    `SELECT date, type, start_time::text, end_time::text FROM schedule_exceptions
       WHERE doctor_id = $1 AND date >= $2 AND date < $3`,
    [doctorId, from.toISODate(), to.toISODate()],
  );
  const busy = await db.query<Interval>(
    `SELECT start_at AS start, end_at AS "end" FROM appointments
       WHERE doctor_id = $1 AND status = ANY($2) AND start_at < $4 AND end_at > $3
         AND ($5::bigint IS NULL OR id <> $5)`,
    [doctorId, ACTIVE, from.toJSDate(), to.toJSDate(), opts.excludeAppointmentId ?? null],
  );

  const result = new Map<string, Interval[]>();
  for (let d = from; d < to; d = d.plus({ days: 1 })) {
    const date = d.toISODate()!;
    const slots = generateSlots({
      date,
      timezone: clinic.timezone,
      schedules: schedules.rows,
      exceptions: exceptions.rows,
      busy: busy.rows,
      now: now(),
      minLeadMinutes: clinic.min_lead_minutes,
    });
    if (slots.length) result.set(date, slots);
  }
  return result;
}

export async function availableDates(
  clinic: Clinic,
  doctorId: number,
  opts: { excludeAppointmentId?: string | number } = {},
): Promise<string[]> {
  return [...(await slotsByDate(clinic, doctorId, opts)).keys()];
}

export async function freeSlotsOn(
  clinic: Clinic,
  doctorId: number,
  date: string,
  opts: { excludeAppointmentId?: string | number } = {},
  db: Db = getPool(),
): Promise<Interval[]> {
  return (await slotsByDate(clinic, doctorId, { ...opts, fromDate: date, days: 1 }, db)).get(date) ?? [];
}

export async function nextAvailableSlots(clinic: Clinic, doctorId: number, count: number): Promise<Interval[]> {
  const all = [...(await slotsByDate(clinic, doctorId)).values()].flat();
  return all.slice(0, count);
}

/** Finds the free slot that starts at `start`, or throws. Bookings must land on a real free slot. */
async function requireFreeSlot(
  db: Db,
  clinic: Clinic,
  doctorId: number,
  start: Date,
  excludeAppointmentId?: string | number,
): Promise<Interval> {
  if (!(start instanceof Date) || Number.isNaN(start.getTime())) throw new SlotUnavailableError();
  const date = DateTime.fromJSDate(start, { zone: clinic.timezone }).toISODate()!;
  const lastBookable = todayLocal(clinic).plus({ days: clinic.booking_window_days });
  if (DateTime.fromISO(date, { zone: clinic.timezone }) >= lastBookable) throw new SlotUnavailableError();
  const slots = await freeSlotsOn(clinic, doctorId, date, { excludeAppointmentId }, db);
  const slot = slots.find((s) => s.start.getTime() === start.getTime());
  if (!slot) throw new SlotUnavailableError();
  return slot;
}

// ---------- patients ----------

export async function findOrCreatePatient(
  db: Db,
  clinicId: number,
  waPhone: string,
  name: string,
  consentAt: Date | null,
): Promise<Patient> {
  const { rows } = await db.query<Patient>(
    `INSERT INTO patients (clinic_id, wa_phone, name, consent_at)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (clinic_id, wa_phone, lower(name))
       DO UPDATE SET consent_at = COALESCE(patients.consent_at, EXCLUDED.consent_at)
     RETURNING id, clinic_id, wa_phone, name, consent_at, marketing_opt_in`,
    [clinicId, waPhone, name.trim(), consentAt],
  );
  return rows[0]!;
}

export async function getPatient(id: number, db: Db = getPool()): Promise<Patient | null> {
  const { rows } = await db.query<Patient>(
    'SELECT id, clinic_id, wa_phone, name, consent_at, marketing_opt_in FROM patients WHERE id = $1',
    [id],
  );
  return rows[0] ?? null;
}

// ---------- appointments ----------

const VIEW_SQL = `
  SELECT a.*, p.name AS patient_name, p.wa_phone, d.name AS doctor_name
  FROM appointments a
  JOIN patients p ON p.id = a.patient_id
  JOIN staff d ON d.id = a.doctor_id`;

export async function getAppointmentView(id: string | number, db: Db = getPool()): Promise<AppointmentView | null> {
  const { rows } = await db.query<AppointmentView>(`${VIEW_SQL} WHERE a.id = $1`, [id]);
  return rows[0] ?? null;
}

/** Active future appointments booked from this WhatsApp number (any family member). */
export async function upcomingForPhone(clinicId: number, waPhone: string, db: Db = getPool()): Promise<AppointmentView[]> {
  const { rows } = await db.query<AppointmentView>(
    `${VIEW_SQL}
     WHERE a.clinic_id = $1 AND p.wa_phone = $2 AND a.status = ANY($3) AND a.end_at > $4
     ORDER BY a.start_at`,
    [clinicId, waPhone, ACTIVE, now()],
  );
  return rows;
}

export async function appointmentsOn(clinic: Clinic, date: string, db: Db = getPool()): Promise<AppointmentView[]> {
  const day = DateTime.fromISO(date, { zone: clinic.timezone }).startOf('day');
  const { rows } = await db.query<AppointmentView>(
    `${VIEW_SQL} WHERE a.clinic_id = $1 AND a.start_at >= $2 AND a.start_at < $3 ORDER BY a.start_at, d.name`,
    [clinic.id, day.toJSDate(), day.plus({ days: 1 }).toJSDate()],
  );
  return rows;
}

export interface BookInput {
  clinic: Clinic;
  doctorId: number;
  patientId: number;
  start: Date;
  reason?: string | null;
  source?: string;
}

export async function bookAppointment(input: BookInput): Promise<Appointment> {
  try {
    return await withTransaction(async (db) => {
      const slot = await requireFreeSlot(db, input.clinic, input.doctorId, input.start);
      const { rows } = await db.query<Appointment>(
        `INSERT INTO appointments (clinic_id, patient_id, doctor_id, start_at, end_at, reason, source)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
        [
          input.clinic.id,
          input.patientId,
          input.doctorId,
          slot.start,
          slot.end,
          input.reason ?? null,
          input.source ?? 'whatsapp',
        ],
      );
      const appt = rows[0]!;
      await scheduleReminders(db, input.clinic, appt);
      return appt;
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw new SlotUnavailableError();
    throw err;
  }
}

async function lockActive(db: Db, clinicId: number, id: string | number): Promise<Appointment> {
  const { rows } = await db.query<Appointment>(
    `SELECT * FROM appointments WHERE id = $1 AND clinic_id = $2 AND status = ANY($3) FOR UPDATE`,
    [id, clinicId, ACTIVE],
  );
  if (!rows[0]) throw new AppointmentNotFoundError();
  return rows[0];
}

/** Moves an appointment to a new free slot with the same doctor and re-queues its reminders. */
export async function rescheduleAppointment(clinic: Clinic, id: string | number, start: Date): Promise<Appointment> {
  try {
    return await withTransaction(async (db) => {
      const current = await lockActive(db, clinic.id, id);
      const slot = await requireFreeSlot(db, clinic, current.doctor_id, start, id);
      const { rows } = await db.query<Appointment>(
        `UPDATE appointments SET start_at = $2, end_at = $3, status = 'booked', updated_at = now()
         WHERE id = $1 RETURNING *`,
        [id, slot.start, slot.end],
      );
      const appt = rows[0]!;
      await cancelPending(db, id, 'reminder');
      await scheduleReminders(db, clinic, appt);
      return appt;
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw new SlotUnavailableError();
    throw err;
  }
}

export async function cancelAppointment(clinic: Clinic, id: string | number): Promise<Appointment> {
  return withTransaction(async (db) => {
    await lockActive(db, clinic.id, id);
    const { rows } = await db.query<Appointment>(
      `UPDATE appointments SET status = 'cancelled', cancelled_at = now(), updated_at = now()
       WHERE id = $1 RETURNING *`,
      [id],
    );
    await cancelPending(db, id, 'reminder');
    return rows[0]!;
  });
}

export async function confirmAppointment(clinic: Clinic, id: string | number): Promise<Appointment> {
  return withTransaction(async (db) => {
    await lockActive(db, clinic.id, id);
    const { rows } = await db.query<Appointment>(
      `UPDATE appointments SET status = 'confirmed', updated_at = now() WHERE id = $1 RETURNING *`,
      [id],
    );
    return rows[0]!;
  });
}

export interface OutcomeInput {
  status: 'completed' | 'no_show' | 'cancelled';
  /** Follow-up date for the recall. Only for completed visits. */
  followUpDueOn?: string | null;
  /** Or: months from the visit date (defaults to the clinic's recall interval when `recall` is true). */
  followUpMonths?: number | null;
}

/** Staff marks the visit outcome. A completed visit with a follow-up date queues a recall reminder. */
export async function recordOutcome(clinic: Clinic, id: string | number, input: OutcomeInput): Promise<Appointment> {
  return withTransaction(async (db) => {
    const { rows: existing } = await db.query<Appointment>(
      'SELECT * FROM appointments WHERE id = $1 AND clinic_id = $2 FOR UPDATE',
      [id, clinic.id],
    );
    const current = existing[0];
    if (!current) throw new AppointmentNotFoundError();

    let dueOn: string | null = null;
    if (input.status === 'completed') {
      if (input.followUpDueOn) dueOn = input.followUpDueOn;
      else if (input.followUpMonths) {
        dueOn = DateTime.fromJSDate(current.start_at, { zone: clinic.timezone })
          .plus({ months: input.followUpMonths })
          .toISODate();
      }
    }

    const { rows } = await db.query<Appointment>(
      `UPDATE appointments SET status = $2::appointment_status, follow_up_due_on = $3, updated_at = now(),
         cancelled_at = CASE WHEN $2::appointment_status = 'cancelled' THEN now() ELSE cancelled_at END
       WHERE id = $1 RETURNING *`,
      [id, input.status, dueOn],
    );
    const appt = rows[0]!;
    await cancelPending(db, id, 'reminder');
    if (dueOn) await scheduleRecall(db, clinic, appt, recallSendAt(clinic, dueOn));
    else await cancelPending(db, id, 'recall');
    return appt;
  });
}
