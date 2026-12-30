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

/** What people see when they open the site in a browser, until the staff dashboard exists. */
function homePage(databaseUp: boolean): string {
  const status = databaseUp
    ? 'The booking service is running.'
    : 'The booking service is running, but its database is not connected.';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Clinic booking service</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:36rem;margin:20vh auto;padding:0 1.5rem;color:#1a1a1a}</style>
</head>
<body>
<h1>Clinic booking service</h1>
<p>${status}</p>
<p>Patients book by WhatsApp. There is no dashboard here yet.</p>
</body>
</html>`;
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

  const databaseUp = async (): Promise<boolean> => {
    try {
      await getPool().query('SELECT 1');
      return true;
    } catch (err) {
      app.log.error({ err }, 'database check failed');
      return false;
    }
  };

  app.get('/', async (_req, reply) => {
    return reply.type('text/html; charset=utf-8').send(homePage(await databaseUp()));
  });

  app.get('/health', async (_req, reply) => {
    const ok = await databaseUp();
    return reply.code(ok ? 200 : 503).send({ ok, database: ok ? 'up' : 'down', whatsapp: cfg.dryRun ? 'dry-run' : 'live' });
  });

  await registerWebhook(app);
  await registerStaffApi(app);
  if (cfg.enableDevRoutes) await registerDevRoutes(app);

  return app;
}
