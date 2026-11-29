/**
 * Starts a fresh stack for end-to-end tests (Windows, macOS, Linux): resets the database to the demo
 * seed, then runs the pricing engine, recommender, provider sandbox (SandPay/SandShip/SandStore),
 * the background worker and the API. PYTHON may point at a virtualenv with the services' requirements.
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const node = (file) => spawn(process.execPath, [path.join(root, 'dist', file)], { cwd: root, stdio: 'inherit', env: process.env });

const reset = spawnSync(process.execPath, [path.join(root, 'dist', 'db', 'reset-cli.js')], {
  cwd: root,
  stdio: 'inherit',
  env: process.env,
});
if (reset.status !== 0) process.exit(reset.status ?? 1);

const python = (dir, url, extra = {}) =>
  spawn(process.env.PYTHON ?? 'python3', ['-m', 'uvicorn', 'app.main:app', '--port', new URL(url).port, '--log-level', 'warning'], {
    cwd: path.join(root, '..', '..', 'services', dir),
    stdio: 'inherit',
    env: { ...process.env, LOG_LEVEL: 'WARNING', ...extra },
  });

const children = [
  python('engine', process.env.ENGINE_URL),
  python('recommender', process.env.RECOMMENDER_URL),
  python('sandbox', process.env.SANDBOX_URL, { DATA_DIR: mkdtempSync(path.join(tmpdir(), 'ms-e2e-sandbox-')), WEBHOOK_DELAY_MS: '100' }),
  ...(process.env.JOB_BACKEND === 'inline' ? [] : [node('worker.js')]),
  node('server.js'),
];
const stop = () => children.forEach((c) => c.kill('SIGTERM'));
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
for (const c of children)
  c.on('exit', (code) => {
    if (code) {
      stop();
      process.exit(code);
    }
  });
