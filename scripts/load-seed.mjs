// npm run load:seed: prepares a throwaway load-test database (see scripts/load-seed.ts and
// load/README.md). Loads the TypeScript through Vite (installed with Vitest), like admin:create.
import { exit } from 'node:process';
import { runnerImport } from 'vite';

const { module: script } = await runnerImport('./scripts/load-seed.ts');
exit(await script.main());
