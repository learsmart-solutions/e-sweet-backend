// Loads the sample menu and store settings. Usage: npm run db:seed. Safe to run twice.
// Targets the database in DATABASE_URL, checked by db/target.ts like drizzle.config.ts.
// Sample data must never reach production, so unlike migrations there is no override.
import process from 'node:process';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { runnerImport } from 'vite';

const { module: dbTarget } = await runnerImport('./db/target.ts');
const target = dbTarget.checkDbTarget(dbTarget.readRawTarget());
if (target.isProduction) {
  throw new Error(`Refusing: ${target.host} is production. The seed only loads sample data.`);
}

const { module } = await runnerImport('./db/seed/index.ts');
const client = new pg.Client({ connectionString: target.url });
await client.connect();
try {
  process.stdout.write(`seed target: ${dbTarget.describeTarget(target)}\n`);
  const counts = await module.runSeed(drizzle(client));
  process.stdout.write(
    `seeded ${counts.categories} categories, ${counts.items} items, store settings\n`,
  );
} finally {
  await client.end();
}
