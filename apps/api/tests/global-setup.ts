import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { API_PORT, ENGINE_PORT, RECOMMENDER_PORT, SANDBOX_PORT, SECRETS, TEST_ENV } from './env.js';

/**
 * 1. Rebuilds the test database from the migrations and loads the synthetic seed.
 * 2. Starts the real Python services -- pricing engine, recommender and the provider sandbox -- so the
 *    tests are integration tests, not mocks inside the API. PYTHON points at an interpreter with the
 *    services' requirements installed.
 */
export default async function globalSetup() {
  Object.assign(process.env, TEST_ENV);
  const { pool } = await import('../src/db/pool.js');
  const { migrate } = await import('../src/db/migrate.js');
  const { seed } = await import('../src/db/seed.js');
  const client = await pool.connect();
  try {
    await client.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await migrate(client);
  } finally {
    client.release();
  }
  await seed();
  await pool.end();

  const children: ChildProcess[] = [];
  const healthy = (port: number) =>
    fetch(`http://127.0.0.1:${port}/health`).then(
      (r) => r.ok,
      () => false,
    );
  const start = async (dir: string, port: number, extra: Record<string, string> = {}) => {
    if (await healthy(port)) return;
    children.push(
      spawn(process.env.PYTHON ?? 'python3', ['-m', 'uvicorn', 'app.main:app', '--port', String(port), '--log-level', 'warning'], {
        cwd: path.resolve(import.meta.dirname, `../../../services/${dir}`),
        env: { ...process.env, ...SECRETS, LOG_LEVEL: 'WARNING', ...extra },
        stdio: 'inherit',
      }),
    );
    for (let i = 0; i < 75 && !(await healthy(port)); i++) await new Promise((r) => setTimeout(r, 200));
    if (!(await healthy(port))) throw new Error(`${dir} did not start; set PYTHON to an interpreter with its requirements installed`);
  };
  await Promise.all([
    start('engine', ENGINE_PORT),
    start('recommender', RECOMMENDER_PORT),
    start('sandbox', SANDBOX_PORT, {
      DATA_DIR: mkdtempSync(path.join(tmpdir(), 'ms-sandbox-')),
      ALLOWED_WEBHOOK_PREFIXES: `http://127.0.0.1:${API_PORT}`,
      WEBHOOK_DELAY_MS: '50',
      WEBHOOK_BASE_DELAY_MS: '200',
      WEBHOOK_MAX_ATTEMPTS: '4',
    }),
  ]);
  return () => children.forEach((c) => c.kill('SIGTERM'));
}
