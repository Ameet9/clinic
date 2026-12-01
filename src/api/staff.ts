import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { DateTime } from 'luxon';
import { z } from 'zod';
import { appointmentRef } from '../booking/format.js';
import {
  AppointmentNotFoundError,
  appointmentsOn,
  findClinicForPhoneNumberId,
  freeSlotsOn,
  getDoctor,
  listDoctors,
  recordOutcome,
} from '../booking/service.js';
import { findConversation, updateConversation, saveState } from '../bot/conversations.js';
import { now } from '../clock.js';
import type { AppointmentView, Clinic } from '../types.js';

/**
 * Minimal staff API. The staff dashboard (next milestone) will sit on top of it.
 * Auth for now is a single shared key in the Authorization header: "Bearer <STAFF_API_KEY>".
 */
export async function registerStaffApi(app: FastifyInstance): Promise<void> {
  const { config } = app.services;

  const auth = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!config.STAFF_API_KEY) return reply.code(503).send({ error: 'staff API disabled: set STAFF_API_KEY' });
    const given = Buffer.from((req.headers.authorization ?? '').replace(/^Bearer\s+/i, ''));
    const expected = Buffer.from(config.STAFF_API_KEY);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
  };

  const clinicOr404 = async (reply: FastifyReply): Promise<Clinic | null> => {
    const clinic = await findClinicForPhoneNumberId(config.WHATSAPP_PHONE_NUMBER_ID || undefined);
    if (!clinic) {
      await reply.code(404).send({ error: 'no clinic configured; run npm run db:seed' });
      return null;
    }
    return clinic;
  };

  const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

  const present = (clinic: Clinic, a: AppointmentView) => ({
    id: a.id,
    ref: appointmentRef(clinic, a.id),
    status: a.status,
    startAt: a.start_at,
    endAt: a.end_at,
    localTime: DateTime.fromJSDate(a.start_at, { zone: clinic.timezone }).toFormat('yyyy-LL-dd HH:mm'),
    doctor: { id: a.doctor_id, name: a.doctor_name },
    patient: { id: a.patient_id, name: a.patient_name, phone: a.wa_phone },
    reason: a.reason,
    followUpDueOn: a.follow_up_due_on,
    source: a.source,
  });

  app.register(async (api) => {
    api.addHook('onRequest', auth);

    api.get('/api/clinic', async (_req, reply) => {
      const clinic = await clinicOr404(reply);
      return clinic && { ...clinic, doctors: await listDoctors(clinic.id) };
    });

    api.get('/api/appointments', async (req, reply) => {
      const clinic = await clinicOr404(reply);
      if (!clinic) return;
      const q = z.object({ date: isoDate.optional() }).safeParse(req.query);
      if (!q.success) return reply.code(400).send({ error: 'date must be YYYY-MM-DD' });
      const date = q.data.date ?? DateTime.fromJSDate(now(), { zone: clinic.timezone }).toISODate()!;
      const appts = await appointmentsOn(clinic, date);
      return { date, appointments: appts.map((a) => present(clinic, a)) };
    });

    api.get('/api/slots', async (req, reply) => {
      const clinic = await clinicOr404(reply);
      if (!clinic) return;
      const q = z.object({ doctorId: z.coerce.number().int(), date: isoDate }).safeParse(req.query);
      if (!q.success) return reply.code(400).send({ error: 'doctorId and date (YYYY-MM-DD) are required' });
      if (!(await getDoctor(clinic.id, q.data.doctorId))) return reply.code(404).send({ error: 'doctor not found' });
      const slots = await freeSlotsOn(clinic, q.data.doctorId, q.data.date);
      return { slots: slots.map((s) => ({ startAt: s.start, endAt: s.end })) };
    });

    // Mark a visit completed / no-show / cancelled. A follow-up date on a completed visit schedules the recall.
    api.patch('/api/appointments/:id', async (req, reply) => {
      const clinic = await clinicOr404(reply);
      if (!clinic) return;
      const params = z.object({ id: z.string().regex(/^\d+$/) }).safeParse(req.params);
      const body = z
        .object({
          status: z.enum(['completed', 'no_show', 'cancelled']),
          followUpDueOn: isoDate.nullish(),
          followUpMonths: z.number().int().min(1).max(60).nullish(),
        })
        .safeParse(req.body);
      if (!params.success || !body.success)
        return reply.code(400).send({ error: 'invalid request', details: body.error?.issues });
      try {
        const appt = await recordOutcome(clinic, params.data.id, body.data);
        return { id: appt.id, status: appt.status, followUpDueOn: appt.follow_up_due_on };
      } catch (err) {
        if (err instanceof AppointmentNotFoundError) return reply.code(404).send({ error: 'appointment not found' });
        throw err;
      }
    });

    // Hand a chat back to the bot after staff have finished replying.
    api.post('/api/conversations/:phone/release', async (req, reply) => {
      const clinic = await clinicOr404(reply);
      if (!clinic) return;
      const { phone } = req.params as { phone: string };
      const conv = await findConversation(clinic.id, phone.replace(/\D/g, ''));
      if (!conv) return reply.code(404).send({ error: 'conversation not found' });
      await updateConversation(conv, { handoff_until: null });
      await saveState(conv, 'idle', {});
      return { ok: true };
    });
  });
}
