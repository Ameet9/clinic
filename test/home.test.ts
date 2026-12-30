import { afterEach, describe, expect, it, vi } from 'vitest';
import { closePool, getPool } from '../src/db/pool.js';
import { makeApp } from './helpers.js';

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetModules();
  await closePool();
});

describe('home page and health check', () => {
  it('report a working database', async () => {
    const { app } = await makeApp();
    const home = await app.inject({ url: '/' });
    expect(home.statusCode).toBe(200);
    expect(home.body).toContain('The booking service is running.');
    expect((await app.inject({ url: '/health' })).json()).toMatchObject({ ok: true, database: 'up' });
    await app.close();
  });

  it('still answer when the database is unreachable', async () => {
    vi.spyOn(getPool(), 'query').mockRejectedValue(new Error('connect ECONNREFUSED') as never);
    const { app } = await makeApp();
    const home = await app.inject({ url: '/' });
    expect(home.statusCode).toBe(200);
    expect(home.body).toContain('database is not connected');
    expect(home.body).not.toContain('ECONNREFUSED');
    const health = await app.inject({ url: '/health' });
    expect(health.statusCode).toBe(503);
    expect(health.json()).toMatchObject({ ok: false, database: 'down' });
    await app.close();
  });
});

describe('config on Vercel', () => {
  it('counts as production: no dev routes, no in-process worker', async () => {
    vi.stubEnv('VERCEL', '1');
    vi.stubEnv('NODE_ENV', '');
    vi.stubEnv('RUN_WORKER', 'true');
    vi.stubEnv('ENABLE_DEV_ROUTES', undefined);
    vi.resetModules();
    const { config } = await import('../src/config.js');
    expect(config).toMatchObject({ isProduction: true, enableDevRoutes: false, runWorker: false });
  });
});
