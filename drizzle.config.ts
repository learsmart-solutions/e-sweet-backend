import { existsSync } from 'node:fs';
import { defineConfig } from 'drizzle-kit';

// The production Neon endpoint ID, e.g. "ep-cool-river-123456" (Neon console → production branch →
// Connect; the host starts with it). Not a secret. Any database whose host starts with it is
// treated as production, whatever DATABASE_BRANCH says.
const PRODUCTION_ENDPOINT_ID = 'ep-cold-brook-bjvorahe';

// Note where each value comes from before .dev.vars is loaded (the shell wins over the file).
const urlFromShell = process.env.DATABASE_URL !== undefined;
const branchFromShell = process.env.DATABASE_BRANCH !== undefined;
if (existsSync('.dev.vars')) process.loadEnvFile('.dev.vars');

const url = process.env.DATABASE_URL ?? '';
const branch = process.env.DATABASE_BRANCH ?? '';

// `generate` only reads the schema files; every other command talks to a database.
if (!process.argv.includes('generate')) {
  if (!url || !branch) {
    throw new Error(
      'Set DATABASE_URL and DATABASE_BRANCH (see README "Run locally in under 15 minutes").',
    );
  }
  if (urlFromShell !== branchFromShell) {
    throw new Error(
      'DATABASE_URL and DATABASE_BRANCH must come from the same place: set both in the shell, ' +
        'or neither (then both come from .dev.vars).',
    );
  }
  if (PRODUCTION_ENDPOINT_ID.startsWith('<')) {
    throw new Error('Fill in PRODUCTION_ENDPOINT_ID in drizzle.config.ts (see the comment there).');
  }
  const { host, pathname } = new URL(url);
  // Host names and branch labels are case-insensitive in practice, so compare in lower case.
  const isProduction =
    host.toLowerCase().startsWith(PRODUCTION_ENDPOINT_ID) || branch.toLowerCase() === 'production';
  if (isProduction && process.env.CONFIRM_PRODUCTION_DB !== 'production') {
    throw new Error(
      `Refusing: ${host} is the production database (or DATABASE_BRANCH says production). ` +
        'Set CONFIRM_PRODUCTION_DB=production for this one command if you really mean it.',
    );
  }
  console.log(
    `drizzle-kit target: Neon branch "${branch}", host ${host}, database ${pathname.slice(1)} ` +
      `(from ${urlFromShell ? 'shell environment' : '.dev.vars'})`,
  );
}

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/modules/*/tables.ts',
  out: './db/migrations',
  dbCredentials: { url },
});
