// Loads the sample menu and store settings. Usage: npm run db:seed. Safe to run twice.
// Targets the database in DATABASE_URL (same rules as drizzle.config.ts). Never production.
import { existsSync } from 'node:fs';
import process from 'node:process';
import { URL } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { runnerImport } from 'vite';

// Same value as drizzle.config.ts. Sample data must never reach production, so there is no override.
const PRODUCTION_ENDPOINT_ID = 'ep-cold-brook-bjvorahe';

const urlFromShell = process.env.DATABASE_URL !== undefined;
const branchFromShell = process.env.DATABASE_BRANCH !== undefined;
if (existsSync('.dev.vars')) process.loadEnvFile('.dev.vars');
const url = process.env.DATABASE_URL ?? '';
const branch = process.env.DATABASE_BRANCH ?? '';

if (!url || !branch) throw new Error('Set DATABASE_URL and DATABASE_BRANCH (see the README).');
if (urlFromShell !== branchFromShell) {
  throw new Error('DATABASE_URL and DATABASE_BRANCH must come from the same place.');
}
const { host, pathname } = new URL(url);
if (
  host.toLowerCase().startsWith(PRODUCTION_ENDPOINT_ID) ||
  branch.toLowerCase() === 'production'
) {
  throw new Error(`Refusing: ${host} is production. The seed only loads sample data.`);
}

const { module } = await runnerImport('./db/seed/index.ts');
const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  process.stdout.write(
    `seed target: Neon branch "${branch}", host ${host}, database ${pathname.slice(1)}\n`,
  );
  const counts = await module.runSeed(drizzle(client));
  process.stdout.write(
    `seeded ${counts.categories} categories, ${counts.items} items, store settings\n`,
  );
} finally {
  await client.end();
}
