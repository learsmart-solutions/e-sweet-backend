import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Client } from 'pg';
import type { Db } from '../../src/shared/db';
import type { Tx } from '../../src/shared/tx';
import { testDatabaseUrl } from './database-url';

export type Connection = { db: Db; client: Client; end: () => Promise<void> };

// Once per test file (Vitest gives each file its own module state); files run one at a time.
let migrated: Promise<void> | undefined;

const applyMigrations = async (): Promise<void> => {
  const client = new Client({ connectionString: testDatabaseUrl() });
  await client.connect();
  try {
    await migrate(drizzle(client), { migrationsFolder: 'db/migrations' });
  } finally {
    await client.end();
  }
};

/**
 * A real connection to the test database, like the one each Worker request opens. The first
 * call checks the target (local, *_test) and applies the migrations.
 */
export const connect = async (): Promise<Connection> => {
  await (migrated ??= applyMigrations());
  const client = new Client({ connectionString: testDatabaseUrl() });
  await client.connect();
  return { db: drizzle(client), client, end: () => client.end() };
};

class RollbackSentinel extends Error {}

/**
 * The default isolation: runs fn inside an outer transaction and always rolls it back. Pass the
 * tx to the service under test as its executor; its withTx then becomes a savepoint, so nothing
 * is ever committed. Returns what fn returned.
 */
export const rollbackAfter = async <T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> => {
  let result: { value: T } | undefined;
  try {
    await db.transaction(async (tx) => {
      result = { value: await fn(tx) };
      throw new RollbackSentinel();
    });
  } catch (error) {
    if (!(error instanceof RollbackSentinel)) throw error;
  }
  if (!result) throw new Error('rollbackAfter: fn did not finish');
  return result.value;
};
