import { DateTime } from 'luxon';
import type { FastifyInstance } from 'fastify';
import { setNow } from '../src/clock.js';
import { migrate } from '../src/db/migrate.js';
import { getPool } from '../src/db/pool.js';
import { seed } from '../src/db/seed.js';
import { getClinic, listDoctors } from '../src/booking/service.js';
import { buildApp } from '../src/build-app.js';
import { sign } from '../src/whatsapp/signature.js';
import { MemorySender } from '../src/whatsapp/sender.js';
import type { OutboundMessage } from '../src/whatsapp/types.js';

export const TZ = 'Asia/Kolkata';
export const PHONE_NUMBER_ID = '1111111111';
export const PATIENT = '919876543210';

/** Clinic-local time -> Date. */
export const ist = (iso: string) => DateTime.fromISO(iso, { zone: TZ }).toJSDate();

let migrated = false;

/** Fresh schema contents plus the default seed. Freezes the clock at Monday 7 Dec 2026, 09:00 IST. */
export async function resetDb() {
  if (!migrated) {
    await migrate(() => undefined);
    migrated = true;
  }
  await getPool().query(
    `TRUNCATE clinics, staff, doctor_schedules, schedule_exceptions, conversations, patients,
       appointments, messages, scheduled_messages RESTART IDENTITY CASCADE`,
  );
  setNow(ist('2026-12-07T09:00'));
  await seed({ phoneNumberId: PHONE_NUMBER_ID });
  const clinic = (await getClinic(1))!;
  const doctors = await listDoctors(clinic.id);
  return { clinic, doctors };
}

export async function makeApp() {
  const sender = new MemorySender();
  const app = await buildApp({ sender, logger: false });
  return { app, sender };
}

let seq = 0;

export function webhookBody(msg: {
  text?: string;
  buttonId?: string;
  listId?: string;
  templatePayload?: string;
  from?: string;
  id?: string;
}) {
  const from = msg.from ?? PATIENT;
  const id = msg.id ?? `wamid.in.${++seq}`;
  let message: Record<string, unknown>;
  if (msg.buttonId)
    message = { type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: msg.buttonId, title: 'x' } } };
  else if (msg.listId)
    message = { type: 'interactive', interactive: { type: 'list_reply', list_reply: { id: msg.listId, title: 'x' } } };
  else if (msg.templatePayload) message = { type: 'button', button: { payload: msg.templatePayload, text: 'x' } };
  else message = { type: 'text', text: { body: msg.text ?? '' } };
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'WABA_ID',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: '15550000000', phone_number_id: PHONE_NUMBER_ID },
              contacts: [{ wa_id: from, profile: { name: 'Test Patient' } }],
              messages: [{ id, from, timestamp: String(Math.floor(Date.now() / 1000)), ...message }],
            },
          },
        ],
      },
    ],
  };
}

export async function postWebhook(app: FastifyInstance, body: unknown, secret = 'test-app-secret') {
  const raw = JSON.stringify(body);
  return app.inject({
    method: 'POST',
    url: '/webhook/whatsapp',
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(raw, secret) },
    payload: raw,
  });
}

/** Sends a patient message through the signed webhook and returns the bot's replies. */
export async function say(app: FastifyInstance, sender: MemorySender, msg: Parameters<typeof webhookBody>[0]) {
  sender.clear();
  const res = await postWebhook(app, webhookBody(msg));
  if (res.statusCode !== 200) throw new Error(`webhook returned ${res.statusCode}: ${res.body}`);
  return sender.sent.map((s) => s.message);
}

export function bodyOf(m: OutboundMessage | undefined): string {
  if (!m) return '';
  return m.kind === 'template' ? m.preview : m.body;
}

export function optionsOf(m: OutboundMessage | undefined): Array<{ id: string; title: string }> {
  if (!m) return [];
  if (m.kind === 'buttons') return m.buttons;
  if (m.kind === 'list') return m.rows;
  return [];
}

export function option(m: OutboundMessage | undefined, title: string | RegExp): string {
  const found = optionsOf(m).find((o) => (typeof title === 'string' ? o.title === title : title.test(o.title)));
  if (!found) throw new Error(`no option ${title} in ${JSON.stringify(optionsOf(m))}`);
  return found.id;
}

/** Walks the patient through consent and a full booking; returns the confirmation message. */
export async function bookViaChat(
  app: FastifyInstance,
  sender: MemorySender,
  opts: { doctor?: string; date?: RegExp; time?: string; name?: string; reason?: string | null } = {},
) {
  let r = await say(app, sender, { text: 'Hi' });
  if (bodyOf(r[0]).includes('Do you agree')) r = await say(app, sender, { buttonId: 'consent:yes' });
  r = await say(app, sender, { buttonId: 'menu:book' });
  r = await say(app, sender, { buttonId: option(r[0], opts.doctor ?? 'Dr. Priya Sharma') });
  r = await say(app, sender, { buttonId: option(r[0], opts.date ?? /Tue 8 Dec/) });
  r = await say(app, sender, { listId: option(r[0], opts.time ?? '10:15 AM') });
  r = await say(app, sender, { text: opts.name ?? 'Rahul Verma' });
  r =
    opts.reason === null
      ? await say(app, sender, { buttonId: 'reason:skip' })
      : await say(app, sender, { text: opts.reason ?? 'Fever and cough for 3 days' });
  return r[0];
}
