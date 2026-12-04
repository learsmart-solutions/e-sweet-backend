import { existsSync } from 'node:fs';
import { defineConfig } from 'drizzle-kit';

// Values already set in the shell win over .dev.vars; the line printed below says which was used.
const urlFromShell = process.env.DATABASE_URL !== undefined;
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
  if (branch === 'production' && process.env.CONFIRM_PRODUCTION_DB !== 'production') {
    throw new Error(
      'Refusing to touch the production branch without CONFIRM_PRODUCTION_DB=production.',
    );
  }
  const { host, pathname } = new URL(url);
  console.log(
    `drizzle-kit target: Neon branch "${branch}", host ${host}, database ${pathname.slice(1)} ` +
      `(DATABASE_URL from ${urlFromShell ? 'shell environment' : '.dev.vars'})`,
  );
}

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/modules/*/tables.ts',
  out: './db/migrations',
  dbCredentials: { url },
});
