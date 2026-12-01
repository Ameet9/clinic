import { fmtLongDate, fmtTime } from '../booking/format.js';
import { getAppointmentView, getClinic, getPatient, upcomingForPhone } from '../booking/service.js';
import { copy, buttonIds } from '../bot/copy.js';
import { Messenger, getOrCreateConversation, insideServiceWindow, previewText } from '../bot/conversations.js';
import { now } from '../clock.js';
import { config } from '../config.js';
import { getPool } from '../db/pool.js';
import type { OutboundMessage } from '../whatsapp/types.js';

export interface ScheduledMessage {
  id: string;
  clinic_id: number;
  patient_id: number;
  appointment_id: string | null;
  kind: 'reminder' | 'recall';
  send_at: Date;
  status: string;
  attempts: number;
}

export interface TemplateNames {
  reminder: string;
  recall: string;
  language: string;
}

const MAX_ATTEMPTS = 3;

type Outcome = { status: 'sent' } | { status: 'skipped'; reason: string };

const firstName = (name: string) => name.trim().split(/\s+/)[0] ?? name;

/**
 * Sends one queued reminder or recall. Inside the 24-hour window it sends an interactive message (free);
 * outside it, WhatsApp only allows a pre-approved template.
 */
export async function dispatchOne(job: ScheduledMessage, messenger: Messenger, templates: TemplateNames): Promise<Outcome> {
  const clinic = await getClinic(job.clinic_id);
  const appt = job.appointment_id ? await getAppointmentView(job.appointment_id) : null;
  const patient = await getPatient(job.patient_id);
  if (!clinic || !appt || !patient) return { status: 'skipped', reason: 'appointment or patient no longer exists' };

  const conv = await getOrCreateConversation(clinic.id, patient.wa_phone);
  const inWindow = insideServiceWindow(conv);
  let message: OutboundMessage | null = null;

  if (job.kind === 'reminder') {
    if (!['booked', 'confirmed'].includes(appt.status)) return { status: 'skipped', reason: `appointment is ${appt.status}` };
    if (appt.start_at <= now()) return { status: 'skipped', reason: 'appointment already started' };
    if (inWindow) message = copy.reminder(appt, clinic, now());
    else if (templates.reminder) {
      message = {
        kind: 'template',
        name: templates.reminder,
        language: templates.language,
        bodyParams: [
          firstName(appt.patient_name),
          appt.doctor_name,
          fmtLongDate(appt.start_at, clinic.timezone),
          fmtTime(appt.start_at, clinic.timezone),
        ],
        quickReplyPayloads: [buttonIds.confirm(appt.id), buttonIds.reschedule(appt.id), buttonIds.cancel(appt.id)],
        preview: previewText(copy.reminder(appt, clinic, now())),
      };
    }
  } else {
    if (!patient.marketing_opt_in || conv.opted_out_at) return { status: 'skipped', reason: 'patient opted out of recalls' };
    const upcoming = await upcomingForPhone(clinic.id, patient.wa_phone);
    if (upcoming.some((a) => a.patient_id === patient.id)) return { status: 'skipped', reason: 'patient already has a booking' };
    if (inWindow) message = copy.recall(appt, clinic, now());
    else if (templates.recall) {
      message = {
        kind: 'template',
        name: templates.recall,
        language: templates.language,
        bodyParams: [firstName(appt.patient_name), appt.doctor_name, clinic.name],
        quickReplyPayloads: [buttonIds.recallBook(appt.id), buttonIds.recallLater(appt.id), buttonIds.recallStop],
        preview: previewText(copy.recall(appt, clinic, now())),
      };
    }
  }

  if (!message) return { status: 'skipped', reason: 'outside the 24-hour window and no template configured' };
  await messenger.send(conv, message);
  return { status: 'sent' };
}

/** Claims due jobs (safe with several workers thanks to SKIP LOCKED) and sends them. Returns how many were handled. */
export async function processDueMessages(
  messenger: Messenger,
  opts: { limit?: number; templates?: TemplateNames; log?: (obj: unknown, msg: string) => void } = {},
): Promise<number> {
  const templates = opts.templates ?? {
    reminder: config.WHATSAPP_TEMPLATE_REMINDER,
    recall: config.WHATSAPP_TEMPLATE_RECALL,
    language: config.WHATSAPP_TEMPLATE_LANGUAGE,
  };
  const pool = getPool();
  const { rows: jobs } = await pool.query<ScheduledMessage>(
    `UPDATE scheduled_messages SET status = 'processing', attempts = attempts + 1
     WHERE id IN (
       SELECT id FROM scheduled_messages
       WHERE status = 'pending' AND send_at <= $1
       ORDER BY send_at LIMIT $2
       FOR UPDATE SKIP LOCKED)
     RETURNING *`,
    [now(), opts.limit ?? 25],
  );

  for (const job of jobs) {
    try {
      const outcome = await dispatchOne(job, messenger, templates);
      if (outcome.status === 'sent') {
        await pool.query(`UPDATE scheduled_messages SET status = 'sent', sent_at = $2, last_error = NULL WHERE id = $1`, [
          job.id,
          now(),
        ]);
      } else {
        await pool.query(`UPDATE scheduled_messages SET status = 'skipped', last_error = $2 WHERE id = $1`, [
          job.id,
          outcome.reason,
        ]);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      opts.log?.({ err, jobId: job.id }, 'scheduled message failed');
      if (job.attempts >= MAX_ATTEMPTS) {
        await pool.query(`UPDATE scheduled_messages SET status = 'failed', last_error = $2 WHERE id = $1`, [job.id, message]);
      } else {
        const retryAt = new Date(now().getTime() + job.attempts * 5 * 60_000);
        await pool.query(`UPDATE scheduled_messages SET status = 'pending', send_at = $3, last_error = $2 WHERE id = $1`, [
          job.id,
          message,
          retryAt,
        ]);
      }
    }
  }
  return jobs.length;
}

/** Polls the queue on an interval. Returns a stop function. */
export function startWorker(
  messenger: Messenger,
  opts: { intervalSeconds: number; log: { info: (o: unknown, m: string) => void; error: (o: unknown, m: string) => void } },
): () => void {
  let running = false;
  // Jobs left in 'processing' by a crash go back to the queue.
  void getPool()
    .query(`UPDATE scheduled_messages SET status = 'pending' WHERE status = 'processing'`)
    .catch((err) => opts.log.error({ err }, 'worker reset failed'));

  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const n = await processDueMessages(messenger, { log: opts.log.error });
      if (n) opts.log.info({ count: n }, 'processed scheduled messages');
    } catch (err) {
      opts.log.error({ err }, 'worker tick failed');
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, opts.intervalSeconds * 1000);
  void tick();
  return () => clearInterval(timer);
}
