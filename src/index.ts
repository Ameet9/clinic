import type { FastifyInstance } from 'fastify';
import { buildApp } from './build-app.js';
import { config } from './config.js';
import { closePool } from './db/pool.js';
import { migrate } from './db/migrate.js';
import { startWorker } from './reminders/dispatcher.js';

// Entry point for Docker, local development and Vercel. Vercel picks the file named app, index or server that
// mentions the 'fastify' package and expects it to call listen(), so keep that import here and nowhere else at
// this level under those names.

async function prepareDatabase(app: FastifyInstance): Promise<void> {
  try {
    await migrate((m) => app.log.info(m));
  } catch (err) {
    // On a server, exit so the host restarts us. On Vercel, exiting turns every page into a bare 500, so keep
    // serving: the home page and /health then say that the database is the problem.
    if (!config.isVercel) throw err;
    app.log.error({ err }, 'database is not ready: check DATABASE_URL in the Vercel project settings');
  }
}

async function main() {
  const app = await buildApp();
  await prepareDatabase(app);

  if (config.dryRun) app.log.warn('WHATSAPP_ACCESS_TOKEN not set: running in dry-run mode, messages are logged, not sent');

  const stopWorker = config.runWorker
    ? startWorker(app.services.messenger, { intervalSeconds: config.WORKER_INTERVAL_SECONDS, log: app.log })
    : () => undefined;

  await app.listen({ port: config.PORT, host: config.HOST });

  const shutdown = async () => {
    stopWorker();
    await app.close();
    await closePool();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
