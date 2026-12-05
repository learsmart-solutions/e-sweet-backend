import { defineConfig } from 'drizzle-kit';
import { checkDatabaseTarget, describeTarget, readDatabaseTarget } from './scripts/db-target';

// The production guard lives in scripts/db-target.ts, shared with npm run admin:create.
const input = readDatabaseTarget();

// `generate` only reads the schema files; every other command talks to a database.
if (!process.argv.includes('generate')) {
  console.log(describeTarget('drizzle-kit', checkDatabaseTarget(input)));
}

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/modules/*/tables.ts',
  out: './db/migrations',
  dbCredentials: { url: input.url },
});
