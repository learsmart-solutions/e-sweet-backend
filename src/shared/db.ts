import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Client } from 'pg';

/** A database handle outside any transaction. Only entry services pass it to withTx. */
export type Db = NodePgDatabase;

const CONNECT_TIMEOUT_MS = 5_000;
const QUERY_TIMEOUT_MS = 10_000;

export type RequestDb = {
  /**
   * Connects on first use; later calls in the same request share the same client. Because it is
   * one connection, await database calls one at a time within a request: never Promise.all over
   * withTx or queries (see withTx).
   */
  get: () => Promise<Db>;
  /** Ends the client if one was opened; undefined when the request never used the database. */
  close: () => Promise<void> | undefined;
};

/**
 * One pg client per request, opened lazily. Workers can't reuse a socket across requests, and
 * Hyperdrive does the pooling, so nothing is kept at module scope.
 */
export const createRequestDb = (connectionString: () => string): RequestDb => {
  let client: Client | undefined;
  let db: Promise<Db> | undefined;

  return {
    get: () =>
      (db ??= (async () => {
        client = new Client({
          connectionString: connectionString(),
          connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
          query_timeout: QUERY_TIMEOUT_MS,
        });
        await client.connect();
        return drizzle(client);
      })()),
    // A failed close changes nothing for the response, so it is swallowed.
    close: () => client?.end().catch(() => undefined),
  };
};
