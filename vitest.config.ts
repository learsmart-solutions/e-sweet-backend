import { defineConfig } from 'vitest/config';

// `npm test` runs src (no database); `npm run test:int` runs tests/integration (a local Postgres).
// Integration tests share one database, so test files run one at a time. That applies to unit
// files too (about 4 s slower) so that a plain `npx vitest` can never run two integration files at
// once. Integration files apply the migrations themselves on first connect; there is no
// globalSetup, because it would run (and need a database) for unit runs as well.
export default defineConfig({
  test: {
    fileParallelism: false,
  },
});
