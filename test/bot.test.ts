import type { FastifyInstance } from 'fastify';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { bookAppointment, findOrCreatePatient, getClinic } from '../src/booking/service.js';
import { closePool, getPool } from '../src/db/pool.js';
import type { MemorySender } from '../src/whatsapp/sender.js';
import {
  PATIENT,
  bodyOf,
  bookViaChat,
  ist,
  makeApp,
  option,
  optionsOf,
  postWebhook,
  resetDb,
  say,
  webhookBody,
} from './helpers.js';

let app: FastifyInstance;
let sender: MemorySender;

beforeEach(async () => {
  await resetDb();
  ({ app, sender } = await makeApp());
});
afterAll(async () => {
  await app?.close();
  await closePool();
});

const appointments = async () =>
  (await getPool().query('SELECT id, status, start_at, reason, doctor_id FROM appointments ORDER BY id')).rows;

describe('webhook', () => {
  it('answers Meta verification only with the right token', async () => {
    const ok = await app.inject({
      url: '/webhook/whatsapp?hub.mode=subscribe&hub.verify_token=test-verify-token&hub.challenge=42',
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toBe('42');
    const bad = await app.inject({ url: '/webhook/whatsapp?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=42' });
    expect(bad.statusCode).toBe(403);
  });

  it('rejects payloads with a bad signature', async () => {
    const res = await postWebhook(app, webhookBody({ text: 'Hi' }), 'wrong-secret');
    expect(res.statusCode).toBe(401);
    expect(sender.sent).toHaveLength(0);
  });

  it('processes a message only once when Meta retries it', async () => {
    const body = webhookBody({ text: 'Hi', id: 'wamid.dup' });
    await postWebhook(app, body);
    await postWebhook(app, body);
    expect(sender.sent).toHaveLength(1);
  });
});

describe('booking conversation', () => {
  it('asks for consent first, then books end to end', async () => {
    const first = await say(app, sender, { text: 'Hi, I want to book an appointment' });
    expect(bodyOf(first[0])).toContain('Do you agree?');

    const menu = await say(app, sender, { buttonId: 'consent:yes' });
    expect(optionsOf(menu[0]).map((o) => o.title)).toEqual(['Book appointment', 'My appointments', 'Talk to staff']);

    const doctors = await say(app, sender, { buttonId: 'menu:book' });
    expect(bodyOf(doctors[0])).toBe('Which doctor would you like to see?');

    const dates = await say(app, sender, { buttonId: option(doctors[0], 'Dr. Priya Sharma') });
    expect(optionsOf(dates[0]).map((o) => o.title)).toEqual(['Today, Mon 7 Dec', 'Tomorrow, Tue 8 Dec', 'See more dates']);

    const times = await say(app, sender, { buttonId: option(dates[0], 'Tomorrow, Tue 8 Dec') });
    expect(times[0]?.kind).toBe('list');
    expect(bodyOf(times[0])).toBe('Dr. Priya Sharma · Tue 8 Dec\nAvailable times:');

    const name = await say(app, sender, { listId: option(times[0], '10:15 AM') });
    expect(bodyOf(name[0])).toBe("Please type the patient's full name.");

    const reason = await say(app, sender, { text: 'Rahul Verma' });
    expect(bodyOf(reason[0])).toBe('Thanks Rahul. What is the reason for the visit? (optional)');

    const done = await say(app, sender, { text: 'Fever and cough for 3 days' });
    expect(bodyOf(done[0])).toContain('*Appointment confirmed*');
    expect(bodyOf(done[0])).toContain('Date: Tue, 8 Dec 2026');
    expect(bodyOf(done[0])).toContain('Time: 10:15 AM');
    expect(bodyOf(done[0])).toContain('Ref: CC-1001');

    const rows = await appointments();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'booked', reason: 'Fever and cough for 3 days', start_at: ist('2026-12-08T10:15') });
  });

  it('offers known family members by name on the next booking', async () => {
    await bookViaChat(app, sender);
    await say(app, sender, { buttonId: 'menu:book' });
    let r = await say(app, sender, { buttonId: 'doc:2' });
    r = await say(app, sender, { buttonId: option(r[0], /Tue 8 Dec/) });
    r = await say(app, sender, { listId: option(r[0], '11:00 AM') });
    expect(optionsOf(r[0]).map((o) => o.title)).toEqual(['Rahul Verma']);
    r = await say(app, sender, { buttonId: option(r[0], 'Rahul Verma') });
    r = await say(app, sender, { buttonId: 'reason:skip' });
    expect(bodyOf(r[0])).toContain('Patient: Rahul Verma');
    expect((await getPool().query('SELECT count(*)::int AS n FROM patients')).rows[0].n).toBe(1);
  });

  it('tells the patient when the slot was taken meanwhile and shows fresh times', async () => {
    let r = await say(app, sender, { text: 'Hi' });
    r = await say(app, sender, { buttonId: 'consent:yes' });
    r = await say(app, sender, { buttonId: 'menu:book' });
    r = await say(app, sender, { buttonId: 'doc:2' });
    r = await say(app, sender, { buttonId: option(r[0], /Tue 8 Dec/) });
    r = await say(app, sender, { listId: option(r[0], '10:15 AM') });
    r = await say(app, sender, { text: 'Rahul Verma' });

    // Someone else takes 10:15 before Rahul finishes.
    const clinic = (await getClinic(1))!;
    const other = await findOrCreatePatient(getPool(), clinic.id, '919800000099', 'Asha Rao', new Date());
    await bookAppointment({ clinic, doctorId: 2, patientId: other.id, start: ist('2026-12-08T10:15') });

    r = await say(app, sender, { buttonId: 'reason:skip' });
    expect(bodyOf(r[0])).toContain('that time was just taken');
    expect(optionsOf(r[1]).map((o) => o.title)).not.toContain('10:15 AM');

    // Picking another time completes the booking without asking for the name again.
    r = await say(app, sender, { listId: option(r[1], '10:30 AM') });
    expect(bodyOf(r[0])).toContain('Patient: Rahul Verma');
    expect(bodyOf(r[0])).toContain('Time: 10:30 AM');
  });

  it('rejects an invalid name', async () => {
    let r = await say(app, sender, { text: 'Hi' });
    r = await say(app, sender, { buttonId: 'consent:yes' });
    r = await say(app, sender, { buttonId: 'menu:book' });
    r = await say(app, sender, { buttonId: 'doc:2' });
    r = await say(app, sender, { buttonId: option(r[0], /Tue 8 Dec/) });
    r = await say(app, sender, { listId: option(r[0], '10:15 AM') });
    r = await say(app, sender, { text: '12345' });
    expect(bodyOf(r[0])).toContain("Please type the patient's full name");
  });
});

describe('changes by the patient', () => {
  it('reschedules from the confirmation button, keeping the doctor', async () => {
    const confirmation = await bookViaChat(app, sender);
    let r = await say(app, sender, { buttonId: option(confirmation, 'Reschedule') });
    expect(bodyOf(r[0])).toBe('Sure. Your current booking is Tue 8 Dec, 10:15 AM with Dr. Priya Sharma. Pick a new date:');
    r = await say(app, sender, { buttonId: 'dates:more' });
    expect(r[0]?.kind).toBe('list');
    r = await say(app, sender, { listId: option(r[0], 'Fri 11 Dec') });
    expect(bodyOf(r[0])).toBe('Available times on Fri 11 Dec:');
    r = await say(app, sender, { listId: 'slots:2026-12-11:9' });
    r = await say(app, sender, { listId: option(r[0], '2:15 PM') });
    expect(bodyOf(r[0])).toBe('*Rescheduled*\nNow on Fri, 11 Dec at 2:15 PM with Dr. Priya Sharma. Ref CC-1001.');
    expect((await appointments())[0]).toMatchObject({ status: 'booked', start_at: ist('2026-12-11T14:15') });
  });

  it('cancels from typed text with a two-step confirmation', async () => {
    await bookViaChat(app, sender);
    let r = await say(app, sender, { text: 'I need to cancel' });
    expect(bodyOf(r[0])).toBe('Do you want to cancel your appointment on Tue, 8 Dec at 10:15 AM with Dr. Priya Sharma?');
    expect(optionsOf(r[0]).map((o) => o.title)).toEqual(['Yes, cancel', 'No, keep it', 'Reschedule instead']);
    expect((await appointments())[0].status).toBe('booked');
    r = await say(app, sender, { buttonId: option(r[0], 'Yes, cancel') });
    expect(bodyOf(r[0])).toBe('*Cancelled*\nYour appointment CC-1001 is cancelled. Send "Hi" anytime to book again.');
    expect((await appointments())[0].status).toBe('cancelled');
  });

  it('ignores appointment buttons for a booking that belongs to another phone', async () => {
    await bookViaChat(app, sender);
    const r = await say(app, sender, { from: '919800000077', buttonId: 'cancelyes:1' });
    // A new number is asked for consent before anything else.
    expect(bodyOf(r[0])).toContain('Do you agree?');
    await say(app, sender, { from: '919800000077', buttonId: 'consent:yes' });
    const r2 = await say(app, sender, { from: '919800000077', buttonId: 'cancelyes:1' });
    expect(bodyOf(r2[0])).toContain('could not find that appointment');
    expect((await appointments())[0].status).toBe('booked');
  });

  it('lists upcoming appointments', async () => {
    await bookViaChat(app, sender);
    const r = await say(app, sender, { buttonId: 'menu:mine' });
    expect(bodyOf(r[0])).toContain('Tue, 8 Dec 2026 at 10:15 AM');
  });
});

describe('safety and handoff', () => {
  it('points emergencies to 112 and then stays quiet for staff', async () => {
    await say(app, sender, { text: 'Hi' });
    await say(app, sender, { buttonId: 'consent:yes' });
    const r = await say(app, sender, { text: 'my father has chest pain' });
    expect(bodyOf(r[0])).toContain('call *112*');
    const quiet = await say(app, sender, { text: 'hello?' });
    expect(quiet).toHaveLength(0);
  });

  it('hands over to staff and returns to the bot when released', async () => {
    await say(app, sender, { text: 'Hi' });
    await say(app, sender, { buttonId: 'consent:yes' });
    const r = await say(app, sender, { buttonId: 'menu:staff' });
    expect(bodyOf(r[0])).toContain('staff member will message you');
    expect(await say(app, sender, { text: 'are you there' })).toHaveLength(0);

    const released = await app.inject({
      method: 'POST',
      url: `/api/conversations/${PATIENT}/release`,
      headers: { authorization: 'Bearer test-staff-key' },
    });
    expect(released.statusCode).toBe(200);
    const back = await say(app, sender, { text: 'Hi' });
    expect(bodyOf(back[0])).toContain('Welcome to City Care Clinic');
  });

  it('declining consent stores nothing and books nothing', async () => {
    await say(app, sender, { text: 'Hi' });
    const r = await say(app, sender, { buttonId: 'consent:no' });
    expect(bodyOf(r[0])).toContain('we will not store your details');
    const again = await say(app, sender, { buttonId: 'menu:book' });
    expect(bodyOf(again[0])).toContain('Do you agree?');
  });
});
