import { Hono } from 'hono';
import { Client } from 'pg';

/** Opens a connection through Hyperdrive, runs SELECT 1, and arranges for the connection to close. */
export type DbPing = (
  connectionString: string,
  waitUntil: (promise: Promise<unknown>) => void,
) => Promise<void>;

const TIMEOUT_MS = 5_000;

// The database check runs only where a stray call can't affect real customers.
// Any other or missing APP_ENV disables it (fail closed).
const DB_CHECK_ENVIRONMENTS: ReadonlySet<string> = new Set(['local', 'staging']);

export const pingDatabase: DbPing = async (connectionString, waitUntil) => {
  // One client per request: Workers can't reuse a socket across requests, and Hyperdrive pools.
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: TIMEOUT_MS,
    query_timeout: TIMEOUT_MS,
  });
  try {
    await client.connect();
    await client.query('SELECT 1');
  } finally {
    // Close after the response instead of delaying it; a failed close changes nothing here.
    waitUntil(client.end().catch(() => undefined));
  }
};

/**
 * What is safe to log about a failure: its code (like ECONNREFUSED or a SQLSTATE) if it has one,
 * otherwise the error's class name. Never the message or stack: they can contain hosts or users.
 */
const errorSummary = (error: unknown): { code: string } | { name: string } =>
  typeof error === 'object' && error !== null && 'code' in error && error.code != null
    ? { code: String(error.code) }
    : { name: error instanceof Error ? error.name : typeof error };

export const healthRoutes = (ping: DbPing = pingDatabase) => {
  const routes = new Hono<{ Bindings: Env }>();

  routes.get('/health', (c) => c.json({ status: 'ok' }));

  routes.get('/health/db', async (c) => {
    if (!DB_CHECK_ENVIRONMENTS.has(c.env?.APP_ENV ?? '')) return c.notFound();

    try {
      await ping(c.env.HYPERDRIVE.connectionString, (promise) => c.executionCtx.waitUntil(promise));
      return c.json({ status: 'ok' });
    } catch (error) {
      console.error(JSON.stringify({ message: 'health_db_failed', ...errorSummary(error) }));
      return c.json({ status: 'not ok' }, 503);
    }
  });

  return routes;
};
