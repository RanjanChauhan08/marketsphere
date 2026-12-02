import { defineConfig, devices } from '@playwright/test';

const WEB_PORT = 3200;
const API_PORT = 4200;
const SECRET = process.env.E2E_JWT_SECRET ?? 'e2e-access-secret-that-is-at-least-32-characters';
// Use an installed Chrome when Playwright's own browser download is not possible (PW_CHANNEL=chrome).
const channel = process.env.PW_CHANNEL ? { channel: process.env.PW_CHANNEL } : {};
const svc = (n: number) => `http://127.0.0.1:${n}`;

/**
 * End-to-end tests run the real stack: Next.js → Express API (+ worker) → pricing engine, recommender and
 * provider sandbox → PostgreSQL + Redis. Postgres and Redis must be running (docker compose up -d db redis).
 * The database in E2E_DATABASE_URL is wiped and re-seeded at the start of every run.
 */
export default defineConfig({
  testDir: './tests/e2e',
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 2 : 0,
  reporter: [['list'], ['html', { open: 'never' }], ['json', { outputFile: 'playwright-report/results.json' }]],
  use: { baseURL: `http://localhost:${WEB_PORT}`, trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'], ...channel } },
    { name: 'mobile', use: { ...devices['Pixel 7'], ...channel }, testMatch: /smoke\.spec\.ts/ },
  ],
  webServer: [
    {
      command: 'npm --prefix ../api run build && node ../api/scripts/e2e-stack.mjs',
      url: `http://localhost:${API_PORT}/ready`,
      reuseExistingServer: !process.env.CI,
      timeout: 240_000,
      env: {
        NODE_ENV: 'test',
        APP_ENV: 'test',
        PORT: String(API_PORT),
        DATABASE_URL: process.env.E2E_DATABASE_URL ?? 'postgres://marketsphere:marketsphere@localhost:5432/marketsphere_e2e',
        REDIS_URL: process.env.E2E_REDIS_URL ?? 'redis://localhost:6379/13',
        JOB_BACKEND: process.env.E2E_JOB_BACKEND ?? 'bullmq',
        RUN_JOBS_IN_API: process.env.E2E_JOB_BACKEND === 'inline' ? 'true' : 'false',
        JWT_ACCESS_SECRET: SECRET,
        SERVICE_TOKEN_SECRET: 'e2e-service-secret-that-is-at-least-32-characters',
        SANDBOX_API_KEY: 'e2e-sandbox-key-that-is-at-least-32-characters',
        SANDPAY_WEBHOOK_SECRET: 'e2e-sandpay-secret-that-is-at-least-32-chars',
        SANDSHIP_WEBHOOK_SECRET: 'e2e-sandship-secret-that-is-at-least-32-char',
        ENGINE_URL: svc(8400),
        RECOMMENDER_URL: svc(8401),
        SANDBOX_URL: svc(8402),
        PUBLIC_API_URL: `http://127.0.0.1:${API_PORT}`,
        MFA_DEV_ECHO: 'true',
        LOGIN_RATE_LIMIT: '1000',
        REGISTER_RATE_LIMIT: '1000',
        LOG_LEVEL: 'warn',
        PYTHON: process.env.PYTHON ?? 'python3',
      },
    },
    {
      command: `npm run build && npm run start -- -p ${WEB_PORT}`,
      url: `http://localhost:${WEB_PORT}/login`,
      reuseExistingServer: !process.env.CI,
      timeout: 240_000,
      env: { API_URL: `http://localhost:${API_PORT}`, JWT_ACCESS_SECRET: SECRET, SHOW_DEMO_ACCOUNTS: 'true' },
    },
  ],
});
