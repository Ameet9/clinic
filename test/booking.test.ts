import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  SlotUnavailableError,
  bookAppointment,
  cancelAppointment,
  findOrCreatePatient,
  freeSlotsOn,
  recordOutcome,
  rescheduleAppointment,
} from '../src/booking/service.js';
import { closePool, getPool } from '../src/db/pool.js';
import type { Clinic, Doctor } from '../src/types.js';
import { PATIENT, ist, resetDb } from './helpers.js';

let clinic: Clinic;
let doctor: Doctor;
let patientId: number;

const jobs = async () =>
  (await getPool().query('SELECT kind, send_at, status FROM scheduled_messages ORDER BY id')).rows as Array<{
    kind: string;
    send_at: Date;
    status: string;
  }>;

beforeEach(async () => {
  ({
    clinic,
    doctors: [doctor],
  } = (await resetDb()) as { clinic: Clinic; doctors: [Doctor] });
  patientId = (await findOrCreatePatient(getPool(), clinic.id, PATIENT, 'Rahul Verma', new Date())).id;
});
afterAll(closePool);

describe('booking service', () => {
  it('books a free slot and queues a reminder 2 hours before', async () => {
    const appt = await bookAppointment({ clinic, doctorId: doctor.id, patientId, start: ist('2026-12-08T10:15') });
    expect(appt.status).toBe('booked');
    expect(appt.end_at).toEqual(ist('2026-12-08T10:30'));
    expect(await jobs()).toEqual([{ kind: 'reminder', send_at: ist('2026-12-08T08:15'), status: 'pending' }]);
    const free = await freeSlotsOn(clinic, doctor.id, '2026-12-08');
    expect(free.map((s) => s.start.getTime())).not.toContain(ist('2026-12-08T10:15').getTime());
  });

  it('never double-books, even when two bookings race for the same slot', async () => {
    const other = (await findOrCreatePatient(getPool(), clinic.id, '919800000002', 'Asha Rao', new Date())).id;
    const start = ist('2026-12-08T11:00');
    const results = await Promise.allSettled([
      bookAppointment({ clinic, doctorId: doctor.id, patientId, start }),
      bookAppointment({ clinic, doctorId: doctor.id, patientId: other, start }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const failed = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(failed.reason).toBeInstanceOf(SlotUnavailableError);
  });

  it('rejects times that are not real free slots', async () => {
    await expect(
      bookAppointment({ clinic, doctorId: doctor.id, patientId, start: ist('2026-12-08T10:07') }),
    ).rejects.toBeInstanceOf(SlotUnavailableError);
    await expect(
      bookAppointment({ clinic, doctorId: doctor.id, patientId, start: ist('2026-12-08T13:15') }),
    ).rejects.toBeInstanceOf(SlotUnavailableError); // lunch
    await expect(
      bookAppointment({ clinic, doctorId: doctor.id, patientId, start: ist('2026-12-13T10:00') }),
    ).rejects.toBeInstanceOf(SlotUnavailableError); // Sunday
    await expect(
      bookAppointment({ clinic, doctorId: doctor.id, patientId, start: ist('2027-02-01T10:00') }),
    ).rejects.toBeInstanceOf(SlotUnavailableError); // beyond window
  });

  it('reschedules: moves the slot, frees the old one and re-queues the reminder', async () => {
    const appt = await bookAppointment({ clinic, doctorId: doctor.id, patientId, start: ist('2026-12-08T10:15') });
    const moved = await rescheduleAppointment(clinic, appt.id, ist('2026-12-09T16:15'));
    expect(moved.start_at).toEqual(ist('2026-12-09T16:15'));
    expect(await jobs()).toEqual([
      { kind: 'reminder', send_at: ist('2026-12-08T08:15'), status: 'cancelled' },
      { kind: 'reminder', send_at: ist('2026-12-09T14:15'), status: 'pending' },
    ]);
    const free = await freeSlotsOn(clinic, doctor.id, '2026-12-08');
    expect(free.map((s) => s.start.getTime())).toContain(ist('2026-12-08T10:15').getTime());
  });

  it('cancels: frees the slot and drops the reminder', async () => {
    const appt = await bookAppointment({ clinic, doctorId: doctor.id, patientId, start: ist('2026-12-08T10:15') });
    await cancelAppointment(clinic, appt.id);
    expect((await jobs())[0]?.status).toBe('cancelled');
    // The slot can be booked again.
    await expect(
      bookAppointment({ clinic, doctorId: doctor.id, patientId, start: ist('2026-12-08T10:15') }),
    ).resolves.toBeTruthy();
  });

  it('a completed visit with a follow-up queues a recall at 10 AM on the due date', async () => {
    const appt = await bookAppointment({ clinic, doctorId: doctor.id, patientId, start: ist('2026-12-08T10:15') });
    const done = await recordOutcome(clinic, appt.id, { status: 'completed', followUpMonths: 6 });
    expect(done.follow_up_due_on).toBe('2027-06-08');
    const recall = (await jobs()).find((j) => j.kind === 'recall');
    expect(recall).toEqual({ kind: 'recall', send_at: ist('2027-06-08T10:00'), status: 'pending' });
  });
});
