// npm run admin:create: creates a staff admin from the terminal (see scripts/admin-create.ts).
// Loads the TypeScript through Vite (installed with Vitest), like scripts/openapi.mjs.
import { exit } from 'node:process';
import { runnerImport } from 'vite';

const { module: script } = await runnerImport('./scripts/admin-create.ts');
exit(await script.main());
