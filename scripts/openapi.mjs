// Writes the API's OpenAPI document to openapi.json (committed, so route changes show in review).
// Usage: npm run openapi. Loads the TypeScript app through Vite (installed with Vitest).
import { writeFile } from 'node:fs/promises';
import { stdout } from 'node:process';
import { format } from 'prettier';
import { runnerImport } from 'vite';

const { module: appModule } = await runnerImport('./src/index.ts');
const { module: openapi } = await runnerImport('./src/http/openapi.ts');

const document = openapi.openApiDocument(appModule.buildApp());
const json = await format(JSON.stringify(document), { parser: 'json' });
await writeFile('openapi.json', json);

stdout.write(`openapi.json: ${Object.keys(document.paths ?? {}).length} paths\n`);
