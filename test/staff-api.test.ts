import type { FastifyInstance } from 'fastify';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closePool } from '../src/db/pool.js';
import type { MemorySender } from '../src/whatsapp/sender.js';
import { bookViaChat, makeApp, resetDb } from './helpers.js';

let app: FastifyInstance;
let sender: MemorySender;
const auth = { authorization: 'Bearer test-staff-key' };

beforeEach(async () => {
  await resetDb();
  ({ app, sender } = await makeApp());
});
afterAll(async () => {
  await app?.close();
  await closePool();
});

describe('staff API', () => {
  it('requires the staff key', async () => {
    expect((await app.inject({ url: '/api/appointments' })).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/appointments', headers: { authorization: 'Bearer nope' } })).statusCode).toBe(401);
  });

  it('lists the day, shows free slots and records outcomes', async () => {
    await bookViaChat(app, sender);
    const day = await app.inject({ url: '/api/appointments?date=2026-12-08', headers: auth });
    expect(day.statusCode).toBe(200);
    expect(day.json().appointments).toEqual([
      expect.objectContaining({
        ref: 'CC-1001',
        status: 'booked',
        localTime: '2026-12-08 10:15',
        patient: expect.objectContaining({ name: 'Rahul Verma' }),
      }),
    ]);

    const slots = await app.inject({ url: '/api/slots?doctorId=2&date=2026-12-08', headers: auth });
    expect(slots.json().slots).toHaveLength(27);

    const bad = await app.inject({ method: 'PATCH', url: '/api/appointments/1', headers: auth, payload: { status: 'nope' } });
    expect(bad.statusCode).toBe(400);
    const noShow = await app.inject({
      method: 'PATCH',
      url: '/api/appointments/1',
      headers: auth,
      payload: { status: 'no_show' },
    });
    expect(noShow.json()).toMatchObject({ status: 'no_show', followUpDueOn: null });
    const missing = await app.inject({
      method: 'PATCH',
      url: '/api/appointments/99',
      headers: auth,
      payload: { status: 'completed' },
    });
    expect(missing.statusCode).toBe(404);
  });

  it('returns the clinic with its doctors', async () => {
    const res = await app.inject({ url: '/api/clinic', headers: auth });
    expect(res.json()).toMatchObject({
      name: 'City Care Clinic',
      doctors: [{ name: 'Dr. Priya Sharma' }, { name: 'Dr. Arjun Mehta' }],
    });
  });
});
