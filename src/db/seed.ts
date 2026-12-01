import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../config.js';
import { migrate } from './migrate.js';
import { closePool, withTransaction } from './pool.js';

/**
 * Default pilot setup: one general clinic, two doctors, Mon-Sat 10:00-18:00 with a 13:00-14:00 lunch break,
 * 15-minute slots, reminders 2 hours before. Names match the Figma placeholders; change them freely.
 * Running it again does nothing if a clinic already exists.
 */
export const DEFAULT_SEED = {
  clinic: {
    name: process.env.SEED_CLINIC_NAME ?? 'City Care Clinic',
    specialty: process.env.SEED_CLINIC_SPECIALTY ?? 'general',
    address: process.env.SEED_CLINIC_ADDRESS ?? '12 MG Road',
    phone: process.env.SEED_CLINIC_PHONE ?? null,
    timezone: 'Asia/Kolkata',
    refPrefix: 'CC',
  },
  doctors: [
    { name: 'Dr. Priya Sharma', specialty: 'General' },
    { name: 'Dr. Arjun Mehta', specialty: 'General' },
  ],
  hours: { weekdays: [1, 2, 3, 4, 5, 6], start: '10:00', end: '18:00', breakStart: '13:00', breakEnd: '14:00', slotMinutes: 15 },
};

export async function seed(opts: { phoneNumberId?: string | null } = {}): Promise<number> {
  return withTransaction(async (db) => {
    const existing = await db.query<{ id: number }>('SELECT id FROM clinics ORDER BY id LIMIT 1');
    if (existing.rows[0]) return existing.rows[0].id;

    const c = DEFAULT_SEED.clinic;
    const { rows } = await db.query<{ id: number }>(
      `INSERT INTO clinics (name, specialty, address, phone, timezone, whatsapp_phone_number_id, ref_prefix)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [c.name, c.specialty, c.address, c.phone, c.timezone, opts.phoneNumberId || null, c.refPrefix],
    );
    const clinicId = rows[0]!.id;

    await db.query(`INSERT INTO staff (clinic_id, name, role) VALUES ($1, 'Clinic owner', 'owner')`, [clinicId]);
    const h = DEFAULT_SEED.hours;
    for (const d of DEFAULT_SEED.doctors) {
      const doc = await db.query<{ id: number }>(
        `INSERT INTO staff (clinic_id, name, role, specialty) VALUES ($1, $2, 'doctor', $3) RETURNING id`,
        [clinicId, d.name, d.specialty],
      );
      for (const weekday of h.weekdays) {
        await db.query(
          `INSERT INTO doctor_schedules (doctor_id, weekday, start_time, end_time, slot_minutes, break_start, break_end)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [doc.rows[0]!.id, weekday, h.start, h.end, h.slotMinutes, h.breakStart, h.breakEnd],
        );
      }
    }
    return clinicId;
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  migrate()
    .then(() => seed({ phoneNumberId: config.WHATSAPP_PHONE_NUMBER_ID }))
    .then((id) => console.log(`clinic ${id} ready`))
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    })
    .finally(() => closePool());
}
