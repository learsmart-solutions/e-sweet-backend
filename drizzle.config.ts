import { defineConfig } from 'drizzle-kit';
import { checkDbTarget, describeTarget, readRawTarget } from './db/target';

const raw = readRawTarget();

// `generate` only reads the schema files; every other command talks to a database.
if (!process.argv.includes('generate')) {
  const target = checkDbTarget(raw);
  if (target.isProduction && process.env.CONFIRM_PRODUCTION_DB !== 'production') {
    throw new Error(
      `Refusing: ${target.host} is the production database (or DATABASE_BRANCH says production). ` +
        'Set CONFIRM_PRODUCTION_DB=production for this one command if you really mean it.',
    );
  }
  console.log(`drizzle-kit target: ${describeTarget(target)}`);
}

export default defineConfig({
  dialect: 'postgresql',
  schema: ['./src/modules/*/tables.ts', './src/modules/*/*/tables.ts'],
  out: './db/migrations',
  dbCredentials: { url: raw.url },
});
