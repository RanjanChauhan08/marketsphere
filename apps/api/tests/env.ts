// Test configuration. Separate database and Redis DB, so tests never touch development data.
export const ENGINE_PORT = Number(process.env.TEST_ENGINE_PORT ?? 18_100);
export const RECOMMENDER_PORT = Number(process.env.TEST_RECOMMENDER_PORT ?? 18_200);
export const SANDBOX_PORT = Number(process.env.TEST_SANDBOX_PORT ?? 18_300);
/** The API also listens on a real port during tests, so the sandbox can deliver webhooks to it. */
export const API_PORT = Number(process.env.TEST_API_PORT ?? 18_400);
export const SECRETS = {
  JWT_ACCESS_SECRET: 'test-access-secret-that-is-at-least-32-characters',
  SERVICE_TOKEN_SECRET: 'test-service-secret-that-is-at-least-32-characters',
  SANDBOX_API_KEY: 'test-sandbox-key-that-is-at-least-32-characters',
  SANDPAY_WEBHOOK_SECRET: 'test-sandpay-secret-that-is-at-least-32-chars',
  SANDSHIP_WEBHOOK_SECRET: 'test-sandship-secret-that-is-at-least-32-char',
};
export const TEST_ENV = {
  NODE_ENV: 'test',
  APP_ENV: 'test',
  DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost:5432/marketsphere_test',
  REDIS_URL: process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/14',
  ...SECRETS,
  ENGINE_URL: `http://127.0.0.1:${ENGINE_PORT}`,
  RECOMMENDER_URL: `http://127.0.0.1:${RECOMMENDER_PORT}`,
  SANDBOX_URL: `http://127.0.0.1:${SANDBOX_PORT}`,
  PUBLIC_API_URL: `http://127.0.0.1:${API_PORT}`,
  PROVIDER_TIMEOUT_MS: '3000',
  LOG_LEVEL: 'silent',
  MFA_DEV_ECHO: 'true',
  LOGIN_RATE_LIMIT: '1000',
  REGISTER_RATE_LIMIT: '10000',
  SEARCH_CACHE_SECONDS: '30',
};
