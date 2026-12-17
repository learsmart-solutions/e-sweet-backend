import { defineConfig } from 'vitest/config';

// Two projects. Unit tests (src, no database) run in parallel. Integration tests (a local
// Postgres) share one database, so their files run one at a time. A plain `npx vitest` runs both
// and still keeps the integration files apart. Integration files apply the migrations themselves
// on first connect; there is no globalSetup, because it would run (and need a database) for unit
// runs as well.
export default defineConfig({
  test: {
    projects: [
      { test: { name: 'unit', include: ['src/**/*.test.ts', 'db/**/*.test.ts'] } },
      {
        test: {
          name: 'integration',
          include: ['tests/integration/**/*.test.ts'],
          fileParallelism: false,
          // Sign-in tests run real Argon2id (about a third of a second per hash), up to 20 times.
          testTimeout: 60_000,
          // Setup that creates staff (several hashes) outgrew the 10 s default on slower machines.
          hookTimeout: 60_000,
        },
      },
    ],
  },
});
