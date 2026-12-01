import type { FastifyInstance } from 'fastify';
import { findClinicForPhoneNumberId } from '../booking/service.js';
import { updateMessageStatus } from '../bot/conversations.js';
import { parseWebhook } from './parse.js';
import { verifySignature } from './signature.js';

export async function registerWebhook(app: FastifyInstance): Promise<void> {
  const { config } = app.services;

  // Meta calls this once when you save the webhook URL in the app dashboard.
  app.get('/webhook/whatsapp', async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    if (q['hub.mode'] === 'subscribe' && config.WHATSAPP_VERIFY_TOKEN && q['hub.verify_token'] === config.WHATSAPP_VERIFY_TOKEN) {
      return reply.type('text/plain').send(q['hub.challenge'] ?? '');
    }
    return reply.code(403).send({ error: 'verification failed' });
  });

  app.post('/webhook/whatsapp', async (req, reply) => {
    if (config.WHATSAPP_APP_SECRET) {
      const header = req.headers['x-hub-signature-256'];
      if (
        !verifySignature(
          req.rawBody ?? Buffer.alloc(0),
          typeof header === 'string' ? header : undefined,
          config.WHATSAPP_APP_SECRET,
        )
      ) {
        req.log.warn('rejected webhook with a bad signature');
        return reply.code(401).send({ error: 'bad signature' });
      }
    } else if (config.isProduction) {
      req.log.error('WHATSAPP_APP_SECRET is not set; refusing unsigned webhooks in production');
      return reply.code(500).send({ error: 'webhook not configured' });
    }

    const { messages, statuses } = parseWebhook(req.body);

    for (const s of statuses) {
      await updateMessageStatus(s.waMessageId, s.status).catch((err) => req.log.error({ err }, 'status update failed'));
    }

    for (const msg of messages) {
      try {
        const clinic = await findClinicForPhoneNumberId(msg.phoneNumberId);
        if (!clinic) {
          req.log.warn({ phoneNumberId: msg.phoneNumberId }, 'no clinic for this WhatsApp number');
          continue;
        }
        await app.services.bot.handle(clinic, msg);
      } catch (err) {
        // The message is already stored, so Meta's retry is ignored. Log and move on rather than fail the batch.
        req.log.error({ err, waMessageId: msg.waMessageId }, 'failed to handle inbound message');
      }
    }

    // Always 200 for accepted payloads, otherwise Meta keeps retrying.
    return reply.code(200).send({ ok: true });
  });
}
