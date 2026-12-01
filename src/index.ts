import { config } from './config.js';
import { closePool } from './db/pool.js';
import { migrate } from './db/migrate.js';
import { startWorker } from './reminders/dispatcher.js';
import { buildApp } from './server.js';

async function main() {
  const app = await buildApp();
  await migrate((m) => app.log.info(m));

  if (config.dryRun) app.log.warn('WHATSAPP_ACCESS_TOKEN not set: running in dry-run mode, messages are logged, not sent');

  const stopWorker = config.RUN_WORKER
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
