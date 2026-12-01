// Runs before any test module is imported, so config.ts sees these values.
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = process.env.DATABASE_URL_TEST ?? 'postgres://clinic:clinic@localhost:5432/clinic_test';
process.env.WHATSAPP_ACCESS_TOKEN = '';
process.env.WHATSAPP_APP_SECRET = 'test-app-secret';
process.env.WHATSAPP_VERIFY_TOKEN = 'test-verify-token';
process.env.WHATSAPP_PHONE_NUMBER_ID = '1111111111';
process.env.STAFF_API_KEY = 'test-staff-key';
process.env.RUN_WORKER = 'false';
process.env.ENABLE_DEV_ROUTES = 'true';
