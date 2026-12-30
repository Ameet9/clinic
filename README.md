# Clinic WhatsApp booking backend

A WhatsApp assistant for a medical clinic: patients book, confirm, reschedule and cancel appointments by tapping buttons in WhatsApp, get a reminder before the visit, and get a recall message when a follow-up is due. A small staff API is included for the staff dashboard, which comes in the next milestone.

It uses the official **WhatsApp Business Platform (Cloud API)** from Meta. It does not use unofficial WhatsApp Web libraries, because those get numbers banned.

## What is in this milestone

- **Database schema** (PostgreSQL) for clinics, staff and doctors, weekly schedules, leave and extra hours, patients, appointments, conversations, a message audit trail and a queue for scheduled messages. A unique index makes double booking impossible.
- **WhatsApp webhook**: Meta's verification handshake, signature check on every call (`X-Hub-Signature-256`), and idempotent processing, so Meta's retries never create duplicate bookings.
- **Booking flow** that follows the Figma bot screens:
  1. Consent (first contact only), then the menu: _Book appointment_, _My appointments_, _Talk to staff_.
  2. Doctor, then date, then time. Free 15-minute slots come from each doctor's schedule, minus lunch break, leave and existing bookings.
  3. Patient name (family members sharing a phone are offered by name next time), then an optional reason.
  4. Confirmation with a reference such as `CC-1001`, plus _Reschedule_ and _Cancel_ buttons.
- **Reschedule** (same doctor, new date and time) and **cancel** (two-step confirmation), from buttons or typed text such as "I need to cancel".
- **Reminders** 2 hours before each visit with _I'll be there_ / _Reschedule_ / _Cancel_.
- **Recall reminder foundation**: when staff mark a visit completed with a follow-up date (for example 6 months), a recall is queued. The patient can _Book check-up_ (same doctor), _Remind me in 1 month_ or _Stop reminders_. Sending `STOP` opts out of recalls.
- **Safety**: emergency phrases (such as "chest pain" or "can't breathe") get a reply pointing to **112**, and the chat goes to staff. The bot never gives medical advice. _Talk to staff_ pauses the bot for that chat.
- **Staff API** (shared-key auth) for the dashboard: today's appointments, free slots, mark completed / no-show with a follow-up date, and hand a chat back to the bot.
- **Dev tools**: a terminal chat (`npm run chat`) to try the bot without WhatsApp, and a dry-run mode that logs messages instead of sending them.

Booking is buttons and lists only, with no AI. That keeps it free and predictable for the pilot, as the plan's free-first section suggests. English only for now.

## Stack

| Layer     | Choice                                                                                                          |
| --------- | --------------------------------------------------------------------------------------------------------------- |
| Runtime   | Node.js 20+ with TypeScript                                                                                     |
| HTTP      | Fastify                                                                                                         |
| Database  | PostgreSQL 16 (plain SQL migrations in `migrations/`)                                                           |
| Job queue | A Postgres table polled by an in-process worker (`FOR UPDATE SKIP LOCKED`), so no Redis is needed for the pilot |
| Dates     | Luxon, with every clinic-local time computed in the clinic's timezone (default `Asia/Kolkata`)                  |
| Tests     | Vitest against a real Postgres                                                                                  |

## Run it locally

You need Node.js 20+ and Docker (or your own PostgreSQL 16).

```bash
docker compose up -d db          # PostgreSQL on localhost:5432 (user/password/db: clinic)
npm install
cp .env.example .env             # leave the WhatsApp values empty for now
npm run db:seed                  # creates tables and the sample clinic
npm run dev                      # http://localhost:3000, health check at /health
```

In a second terminal, chat with the bot:

```bash
npm run chat
```

Type `hi`, then type the number of an option to tap it. With no WhatsApp token set, the server runs in dry-run mode: replies show in the chat tool and in the server log, and nothing is sent to WhatsApp.

The sample clinic is **City Care Clinic** with **Dr. Priya Sharma** and **Dr. Arjun Mehta** (General), open Monday to Saturday 10:00 to 18:00 with lunch from 13:00 to 14:00, 15-minute slots, bookable up to 14 days ahead, and reminders 2 hours before. These are placeholders from the design. Change them in `src/db/seed.ts` before seeding, or edit the `clinics`, `staff` and `doctor_schedules` tables directly.

## Connect Meta's free WhatsApp test number

1. **Create the app.** Go to [developers.facebook.com](https://developers.facebook.com/apps), click _Create app_, choose the _Business_ type (or the use case _Connect with customers through WhatsApp_), and add the **WhatsApp** product. Meta creates a test business account with a free **test phone number**.
2. **Add your phone as a recipient.** In _WhatsApp > API Setup_, add your own WhatsApp number to the _To_ list and confirm the code Meta sends. The test number can only message up to 5 numbers added here.
3. **Copy the credentials into `.env`:**
   - `WHATSAPP_PHONE_NUMBER_ID`: the _Phone number ID_ shown under the test number (not the phone number itself).
   - `WHATSAPP_ACCESS_TOKEN`: the temporary token on the same page. It expires after about 24 hours. For anything longer, create a _System user_ in Business Settings with the `whatsapp_business_messaging` permission and generate a permanent token.
   - `WHATSAPP_APP_SECRET`: _App settings > Basic > App secret_.
   - `WHATSAPP_VERIFY_TOKEN`: any random string you make up.
4. **Re-seed or map the number.** If you seeded before setting `WHATSAPP_PHONE_NUMBER_ID`, it still works (with one clinic the webhook falls back to it). To be explicit: `UPDATE clinics SET whatsapp_phone_number_id = '<id>' WHERE id = 1;`
5. **Expose your local server over HTTPS**, for example with `npx cloudflared tunnel --url http://localhost:3000` or `ngrok http 3000`.
6. **Configure the webhook.** In _WhatsApp > Configuration_, set the callback URL to `https://<your-tunnel>/webhook/whatsapp` and the verify token to your `WHATSAPP_VERIFY_TOKEN`, then click _Verify and save_. Under _Webhook fields_, subscribe to **messages**.
7. Restart `npm run dev` and send "Hi" from your phone to the test number.

### Message templates (for reminders outside the 24-hour window)

WhatsApp only allows free-form messages within 24 hours of the patient's last message. The bot sends reminders and recalls as interactive messages when it can. Otherwise it needs an approved template. Create these in _WhatsApp Manager > Message templates_, using the names in `.env`:

**`appointment_reminder`** (category: Utility, language: English)

> Hi {{1}}, this is a reminder of your appointment with {{2}} on {{3}} at {{4}}.

Quick-reply buttons, in this order: `I'll be there`, `Reschedule`, `Cancel`.
Example values: Rahul, Dr. Priya Sharma, Wed, 2 Dec 2026, 10:15 AM.

**`recall_reminder`** (Meta may classify it as Marketing)

> Hi {{1}}, it is time for your routine check-up with {{2}} at {{3}}. Would you like to book a visit?

Quick-reply buttons, in this order: `Book check-up`, `Remind me in 1 month`, `Stop reminders`.

If a template is missing or not yet approved, that reminder is marked `skipped` in `scheduled_messages` with the reason, and nothing breaks. Template messages are charged by Meta per message; replies inside the 24-hour window are free.

## Staff API

Send `Authorization: Bearer <STAFF_API_KEY>` with every request. The API is disabled until `STAFF_API_KEY` is set.

| Method and path                             | What it does                                                                                                                                                               |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/clinic`                           | Clinic settings and doctors                                                                                                                                                |
| `GET /api/appointments?date=YYYY-MM-DD`     | Appointments for a day (default: today, clinic time)                                                                                                                       |
| `GET /api/slots?doctorId=2&date=YYYY-MM-DD` | Free slots for a doctor on a day                                                                                                                                           |
| `PATCH /api/appointments/:id`               | Body `{ "status": "completed" \| "no_show" \| "cancelled", "followUpMonths": 6 }` or `"followUpDueOn": "2027-06-08"`. A completed visit with a follow-up queues the recall |
| `POST /api/conversations/:phone/release`    | Ends a staff handoff so the bot answers that number again                                                                                                                  |

Example:

```bash
curl -X PATCH localhost:3000/api/appointments/1 \
  -H "Authorization: Bearer $STAFF_API_KEY" -H 'content-type: application/json' \
  -d '{"status":"completed","followUpMonths":6}'
```

Dev-only routes (on unless `NODE_ENV=production`): `POST /dev/simulate` (used by `npm run chat`) and `POST /dev/run-worker` (sends due reminders now).

## Tests

```bash
createdb clinic_test             # or: docker compose exec db createdb -U clinic clinic_test
npm test
```

Tests use `DATABASE_URL_TEST` (default `postgres://clinic:clinic@localhost:5432/clinic_test`) and freeze the clock, so they cover the slot engine, signature checks, the full booking, reschedule and cancel chats, races for the same slot, reminders inside and outside the 24-hour window, recalls, opt-out and the staff API. GitHub Actions runs them on every pull request.

## Deploying

`Dockerfile` builds a production image that runs migrations on start. Set the variables from `.env.example`, with `NODE_ENV=production`. In production the webhook refuses unsigned calls, so `WHATSAPP_APP_SECRET` is required. The worker runs in the same process (`RUN_WORKER=true`). Run one instance, or set `RUN_WORKER=false` on extra instances.

### On Vercel

Vercel runs `src/index.ts`. Set `DATABASE_URL` (a hosted Postgres, for example Neon from the project's _Storage_ tab) and the other variables from `.env.example` in the project settings, then redeploy. Migrations run on start. Until the database is connected, the home page says so and `/health` returns 503.

The reminder worker is off on Vercel, because the process is frozen between requests. **Reminders and recalls are not sent there** until a scheduled job replaces the worker; the always-on `Dockerfile` setup sends them.

Free hosts that sleep will miss webhooks and reminders. Before real patients use it, move to an always-on host and a database in an Indian region for data residency, and have a lawyer review the consent text and privacy notice.

## Project layout

```
migrations/          SQL schema
src/
  index.ts           server + worker entry point (also what Vercel runs)
  build-app.ts       Fastify app wiring
  config.ts          environment variables
  whatsapp/          webhook route, payload parsing, signature check, Cloud API sender
  bot/               conversation engine (state machine), message copy, conversation storage
  booking/           slot engine (pure), booking service, formatting
  reminders/         scheduling and sending reminders and recalls
  api/staff.ts       staff API
  dev/routes.ts      dev-only simulate and worker routes
scripts/chat.ts      terminal chat client
test/                Vitest suites
```

## Notes and next steps

- WhatsApp allows at most 3 reply buttons, with 20-character titles. Where the design shows more options (for example 3 times plus _See more times_), the bot sends a list message instead, which holds up to 10 rows.
- Next milestone: the staff dashboard (Today, Patients, Patient detail, Doctors and slots, Recall reminders, Clinic settings) on top of the staff API, with proper staff logins in place of the shared key.
- Later: the 8 AM owner report, Google Calendar sync if the clinic needs it, and free-text understanding with AI.
