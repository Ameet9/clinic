import type { FastifyInstance } from 'fastify';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { setNow } from '../src/clock.js';
import { closePool, getPool } from '../src/db/pool.js';
import { processDueMessages } from '../src/reminders/dispatcher.js';
import type { MemorySender } from '../src/whatsapp/sender.js';
import { bodyOf, bookViaChat, ist, makeApp, option, optionsOf, resetDb, say } from './helpers.js';

let app: FastifyInstance;
let sender: MemorySender;

const templates = { reminder: 'appointment_reminder', recall: 'recall_reminder', language: 'en' };
const run = () => processDueMessages(app.services.messenger, { templates });
const jobs = async () =>
  (await getPool().query('SELECT kind, status, last_error, send_at FROM scheduled_messages ORDER BY id')).rows;

beforeEach(async () => {
  await resetDb();
  ({ app, sender } = await makeApp());
});
afterAll(async () => {
  await app?.close();
  await closePool();
});

describe('appointment reminders', () => {
  it('sends nothing before it is due', async () => {
    await bookViaChat(app, sender);
    sender.clear();
    expect(await run()).toBe(0);
    expect(sender.sent).toHaveLength(0);
  });

  it('sends an interactive reminder 2 hours before when the chat window is open', async () => {
    await bookViaChat(app, sender); // booked Mon 7 Dec 09:00 for Tue 8 Dec 10:15
    sender.clear();
    setNow(ist('2026-12-08T08:15'));
    expect(await run()).toBe(1);
    const m = sender.last();
    expect(m?.kind).toBe('buttons');
    expect(bodyOf(m)).toBe('*Reminder*\nHi Rahul, your appointment with Dr. Priya Sharma is today at 10:15 AM (in 2 hours).');
    expect(optionsOf(m).map((o) => o.title)).toEqual(["I'll be there", 'Reschedule', 'Cancel']);
    expect((await jobs())[0].status).toBe('sent');

    // Tapping "I'll be there" confirms the appointment.
    const r = await say(app, sender, { buttonId: option(m, "I'll be there") });
    expect(bodyOf(r[0])).toBe('See you soon!');
    expect((await getPool().query('SELECT status FROM appointments')).rows[0].status).toBe('confirmed');
  });

  it('uses the approved template once the 24-hour window has closed', async () => {
    await bookViaChat(app, sender, { date: /Tue 8 Dec/ });
    await getPool().query(`UPDATE conversations SET last_inbound_at = $1`, [ist('2026-12-06T08:00')]);
    sender.clear();
    setNow(ist('2026-12-08T08:15'));
    await run();
    const m = sender.last();
    expect(m?.kind).toBe('template');
    if (m?.kind !== 'template') throw new Error();
    expect(m.name).toBe('appointment_reminder');
    expect(m.bodyParams).toEqual(['Rahul', 'Dr. Priya Sharma', 'Tue, 8 Dec 2026', '10:15 AM']);
    expect(m.quickReplyPayloads).toEqual(['confirm:1', 'resched:1', 'cancel:1']);

    // The template's quick-reply buttons work like the interactive ones.
    const r = await say(app, sender, { templatePayload: 'cancel:1' });
    expect(bodyOf(r[0])).toContain('Do you want to cancel');
  });

  it('skips the reminder if the appointment was cancelled', async () => {
    await bookViaChat(app, sender);
    await say(app, sender, { text: 'cancel' });
    await say(app, sender, { buttonId: 'cancelyes:1' });
    setNow(ist('2026-12-08T08:15'));
    expect(await run()).toBe(0); // the pending reminder was cancelled with the appointment
    expect((await jobs())[0].status).toBe('cancelled');
  });
});

describe('recall reminders', () => {
  async function completedVisitWithRecall() {
    await bookViaChat(app, sender);
    const res = await app.inject({
      method: 'PATCH',
      url: '/api/appointments/1',
      headers: { authorization: 'Bearer test-staff-key' },
      payload: { status: 'completed', followUpMonths: 6 },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'completed', followUpDueOn: '2027-06-08' });
  }

  it('sends the recall template on the due date, and "Book check-up" books with the same doctor', async () => {
    await completedVisitWithRecall();
    sender.clear();
    setNow(ist('2027-06-08T10:00'));
    expect(await run()).toBe(1);
    const m = sender.last();
    expect(m?.kind).toBe('template');
    if (m?.kind !== 'template') throw new Error();
    expect(m.name).toBe('recall_reminder');
    expect(m.preview).toContain('it has been 6 months since your last visit with Dr. Priya Sharma');

    let r = await say(app, sender, { templatePayload: m.quickReplyPayloads![0]! });
    expect(bodyOf(r[0])).toBe('Next available with Dr. Priya Sharma:');
    r = await say(app, sender, { listId: option(r[0], 'Tue 8 Jun, 10:30 AM') });
    expect(bodyOf(r[0])).toContain('*Appointment confirmed*');
    expect(bodyOf(r[0])).toContain('Date: Tue, 8 Jun 2027');
    const appts = (await getPool().query('SELECT reason, doctor_id, patient_id FROM appointments ORDER BY id')).rows;
    expect(appts[1]).toEqual({ reason: 'Follow-up check-up', doctor_id: appts[0].doctor_id, patient_id: appts[0].patient_id });
  });

  it('"Remind me in 1 month" re-queues the recall', async () => {
    await completedVisitWithRecall();
    setNow(ist('2027-06-08T10:00'));
    await run();
    await say(app, sender, { templatePayload: 'recall:later:1' });
    const pending = (await jobs()).filter((j) => j.kind === 'recall' && j.status === 'pending');
    expect(pending).toHaveLength(1);
    expect(pending[0].send_at).toEqual(ist('2027-07-08T10:00'));
  });

  it('STOP opts the patient out of recalls', async () => {
    await completedVisitWithRecall();
    const r = await say(app, sender, { text: 'STOP' });
    expect(bodyOf(r[0])).toContain("You won't get check-up reminders");
    setNow(ist('2027-06-08T10:00'));
    expect(await run()).toBe(0);
    expect((await jobs()).find((j) => j.kind === 'recall')?.status).toBe('cancelled');
  });

  it('skips the recall if the patient already booked again', async () => {
    await completedVisitWithRecall();
    setNow(ist('2027-06-07T09:00'));
    await bookViaChat(app, sender, { date: /Tue 8 Jun/ });
    setNow(ist('2027-06-08T10:00'));
    await run();
    expect((await jobs()).find((j) => j.kind === 'recall')).toMatchObject({
      status: 'skipped',
      last_error: 'patient already has a booking',
    });
  });
});
