import 'dotenv/config';
import { z } from 'zod';

const bool = (def: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === '' ? def : ['1', 'true', 'yes'].includes(v.toLowerCase())));

const schema = z.object({
  NODE_ENV: z.string().default('development'),
  // Set to "1" by Vercel.
  VERCEL: z.string().optional(),
  PORT: z.coerce.number().int().default(3000),
  HOST: z.string().default('0.0.0.0'),
  LOG_LEVEL: z.string().default('info'),
  DATABASE_URL: z.string().default('postgres://clinic:clinic@localhost:5432/clinic'),

  // WhatsApp Cloud API (Meta). Leave the token empty to run in dry-run mode (messages are logged, not sent).
  WHATSAPP_ACCESS_TOKEN: z.string().default(''),
  WHATSAPP_PHONE_NUMBER_ID: z.string().default(''),
  WHATSAPP_APP_SECRET: z.string().default(''),
  WHATSAPP_VERIFY_TOKEN: z.string().default(''),
  WHATSAPP_API_VERSION: z.string().default('v21.0'),
  WHATSAPP_TEMPLATE_LANGUAGE: z.string().default('en'),
  // Approved template names, used when the 24-hour customer-service window has closed.
  WHATSAPP_TEMPLATE_REMINDER: z.string().default('appointment_reminder'),
  WHATSAPP_TEMPLATE_RECALL: z.string().default('recall_reminder'),

  STAFF_API_KEY: z.string().default(''),
  RUN_WORKER: bool(true),
  WORKER_INTERVAL_SECONDS: z.coerce.number().int().positive().default(30),
  ENABLE_DEV_ROUTES: z.string().optional(),
});

const parsed = schema.parse(process.env);
const isVercel = !!parsed.VERCEL;
const isProduction = isVercel || parsed.NODE_ENV === 'production';

export const config = {
  ...parsed,
  isVercel,
  isProduction,
  // Vercel freezes the process between requests, so an in-process timer cannot send reminders on time there.
  runWorker: parsed.RUN_WORKER && !isVercel,
  dryRun: parsed.WHATSAPP_ACCESS_TOKEN === '',
  enableDevRoutes:
    parsed.ENABLE_DEV_ROUTES === undefined
      ? !isProduction
      : ['1', 'true', 'yes'].includes(parsed.ENABLE_DEV_ROUTES.toLowerCase()),
};

export type Config = typeof config;
