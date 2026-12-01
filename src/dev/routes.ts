import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { findClinicForPhoneNumberId } from '../booking/service.js';
import { getOrCreateConversation } from '../bot/conversations.js';
import { now } from '../clock.js';
import { getPool } from '../db/pool.js';
import { processDueMessages } from '../reminders/dispatcher.js';

/**
 * Development-only routes for trying the bot without Meta. Enabled outside production
 * (or with ENABLE_DEV_ROUTES=true). `npm run chat` uses them.
 */
export async function registerDevRoutes(app: FastifyInstance): Promise<void> {
  app.post('/dev/simulate', async (req, reply) => {
    const body = z
      .object({
        from: z.string().regex(/^\d{8,15}$/),
        text: z.string().optional(),
        replyId: z.string().optional(),
        profileName: z.string().optional(),
      })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'from (digits) and text or replyId are required' });

    const clinic = await findClinicForPhoneNumberId(undefined);
    if (!clinic) return reply.code(404).send({ error: 'no clinic; run npm run db:seed' });

    const conv = await getOrCreateConversation(clinic.id, body.data.from, body.data.profileName);
    const { rows: before } = await getPool().query<{ max: string | null }>(
      'SELECT max(id)::text AS max FROM messages WHERE conversation_id = $1',
      [conv.id],
    );

    await app.services.bot.handle(clinic, {
      waMessageId: `dev.${randomUUID()}`,
      from: body.data.from,
      profileName: body.data.profileName,
      timestamp: now(),
      type: body.data.replyId ? 'interactive' : 'text',
      text: body.data.text,
      replyId: body.data.replyId,
    });

    const { rows } = await getPool().query<{ payload: unknown }>(
      `SELECT payload FROM messages WHERE conversation_id = $1 AND direction = 'out' AND id > $2 ORDER BY id`,
      [conv.id, before[0]?.max ?? 0],
    );
    return { replies: rows.map((r) => r.payload) };
  });

  // Send any reminders and recalls that are due right now.
  app.post('/dev/run-worker', async () => {
    const handled = await processDueMessages(app.services.messenger, { log: (o, m) => app.log.error(o, m) });
    return { handled };
  });
}
