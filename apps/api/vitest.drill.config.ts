import { defineConfig } from 'vitest/config';

/** Incident drills: same environment as the tests, separate command and evidence output. */
export default defineConfig({
  test: {
    environment: 'node',
    setupFiles: ['./tests/setup.ts'],
    globalSetup: ['./tests/global-setup.ts'],
    include: ['tests/drills/**/*.drill.ts'],
    fileParallelism: false,
    testTimeout: 60_000,
  },
});
