import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { Bot } from './bot/engine.js';
import { Messenger } from './bot/conversations.js';
import { config as defaultConfig, type Config } from './config.js';
import { getPool } from './db/pool.js';
import { registerStaffApi } from './api/staff.js';
import { registerDevRoutes } from './dev/routes.js';
import { registerWebhook } from './whatsapp/webhook.js';
import { CloudApiSender, LogSender, type WhatsAppSender } from './whatsapp/sender.js';

export interface AppOptions {
  config?: Config;
  sender?: WhatsAppSender;
  logger?: boolean | object;
}

export interface AppServices {
  config: Config;
  messenger: Messenger;
  bot: Bot;
}

declare module 'fastify' {
  interface FastifyInstance {
    services: AppServices;
  }
  interface FastifyRequest {
    rawBody?: Buffer;
  }
}

export function createSender(cfg: Config, log: (obj: unknown, msg: string) => void): WhatsAppSender {
  if (cfg.dryRun) return new LogSender(log);
  return new CloudApiSender({
    accessToken: cfg.WHATSAPP_ACCESS_TOKEN,
    phoneNumberId: cfg.WHATSAPP_PHONE_NUMBER_ID,
    apiVersion: cfg.WHATSAPP_API_VERSION,
  });
}

export async function buildApp(opts: AppOptions = {}): Promise<FastifyInstance> {
  const cfg = opts.config ?? defaultConfig;
  const app = Fastify({
    logger: opts.logger ?? { level: cfg.LOG_LEVEL },
    genReqId: () => randomUUID(),
    bodyLimit: 1024 * 1024,
  });

  // Keep the raw body: Meta's signature is computed over the exact bytes it sent.
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
    req.rawBody = body as Buffer;
    if (!(body as Buffer).length) return done(null, {});
    try {
      done(null, JSON.parse((body as Buffer).toString('utf8')));
    } catch {
      const err = new Error('Invalid JSON body') as Error & { statusCode: number };
      err.statusCode = 400;
      done(err, undefined);
    }
  });

  const sender = opts.sender ?? createSender(cfg, (obj, msg) => app.log.info(obj, msg));
  const messenger = new Messenger(sender);
  app.decorate('services', { config: cfg, messenger, bot: new Bot(messenger) });

  app.get('/health', async () => {
    await getPool().query('SELECT 1');
    return { ok: true, whatsapp: cfg.dryRun ? 'dry-run' : 'live' };
  });

  await registerWebhook(app);
  await registerStaffApi(app);
  if (cfg.enableDevRoutes) await registerDevRoutes(app);

  return app;
}
