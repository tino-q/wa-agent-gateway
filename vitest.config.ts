import { defineConfig } from 'vitest/config';
import { TEST_DATABASE } from './test/helpers.ts';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    globalSetup: ['test/global-setup.ts'],
    // Before every test file: nothing may fall back to libpq's defaults.
    setupFiles: ['test/no-default-server.ts'],
    // The core's tests share the tables in `public`: one file at a time.
    fileParallelism: false,
    // Read by the core's tests through `inject('coreTestDb')` (src/test-db.ts).
    provide: {
      coreTestDb: TEST_DATABASE
    },
    testTimeout: 30_000,
    hookTimeout: 30_000
  }
});
