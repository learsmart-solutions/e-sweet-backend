import { and, eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { AppError } from '../../src/shared/errors';
import { withTx, type Executor } from '../../src/shared/tx';
import {
  countRows,
  createHarnessTables,
  dropHarnessTables,
  jobs,
  orders,
  outbox,
  truncateHarnessTables,
} from './fixtures';
import { connect, type Connection } from './harness';

// These tests commit for real (they need real commits or two connections), so every test
// truncates the tables it touched afterwards.
let first: Connection;
let second: Connection;
let observer: Connection;

beforeAll(async () => {
  first = await connect();
  second = await connect();
  observer = await connect();
  await createHarnessTables(first.client);
});

afterEach(async () => {
  if (first) await truncateHarnessTables(first.client);
});

afterAll(async () => {
  // If beforeAll failed (e.g. no database), close only what was opened.
  if (first) await dropHarnessTables(first.client);
  await Promise.all([first?.end(), second?.end(), observer?.end()]);
});

describe('withTx with real commits', () => {
  it('commits and returns the value; another connection sees both rows', async () => {
    const code = await withTx(first.db, async (tx) => {
      await tx.insert(orders).values({ code: 'ES-100001' });
      await tx.insert(outbox).values({ orderCode: 'ES-100001' });
      return 'ES-100001';
    });

    expect(code).toBe('ES-100001');
    expect(await countRows(observer.client)).toEqual({ orders: 1, outbox: 1 });
  });

  it('a thrown error rolls back every write, in every table', async () => {
    let seenInside: { orders: number; outbox: number } | undefined;
    let writeXid: string | null = null;

    const attempt = withTx(first.db, async (tx) => {
      await tx.insert(orders).values({ code: 'ES-100002' });
      await tx.insert(outbox).values({ orderCode: 'ES-100002' });
      await tx.insert(orders).values({ code: 'ES-100003' });

      // Proof the writes reached Postgres: the rows exist inside the transaction, and Postgres
      // gave it a write transaction id (only assigned once a row is actually written).
      seenInside = {
        orders: (await tx.select().from(orders)).length,
        outbox: (await tx.select().from(outbox)).length,
      };
      const xid = await tx.execute<{ xid: string | null }>(
        sql`select pg_current_xact_id_if_assigned()::text as xid`,
      );
      writeXid = xid.rows[0]?.xid ?? null;
      // Not committed yet, so another connection sees nothing.
      expect(await countRows(observer.client)).toEqual({ orders: 0, outbox: 0 });

      throw new AppError('INVALID_STATE_TRANSITION');
    });

    await expect(attempt).rejects.toMatchObject({ code: 'INVALID_STATE_TRANSITION' });
    expect(seenInside).toEqual({ orders: 2, outbox: 1 });
    expect(writeXid).toMatch(/^\d+$/);

    // After the rollback: gone for every connection, and that transaction is recorded as aborted.
    expect(await countRows(observer.client)).toEqual({ orders: 0, outbox: 0 });
    // The connection is usable again: the failed transaction was ended, not left open.
    expect(await countRows(first.client)).toEqual({ orders: 0, outbox: 0 });
    const status = await observer.client.query<{ status: string }>(
      'select pg_xact_status($1::xid8) as status',
      [writeXid],
    );
    expect(status.rows[0]?.status).toBe('aborted');
  });

  it('a non-AppError throw (e.g. a bug) also rolls back everything', async () => {
    const attempt = withTx(first.db, async (tx) => {
      await tx.insert(orders).values({ code: 'ES-100004' });
      await tx.insert(outbox).values({ orderCode: 'ES-100004' });
      throw new TypeError('bug');
    });

    await expect(attempt).rejects.toBeInstanceOf(TypeError);
    expect(await countRows(observer.client)).toEqual({ orders: 0, outbox: 0 });
  });

  it('two concurrent conditional updates on one row: exactly one wins', async () => {
    await first.db.insert(jobs).values({ id: 1, status: 'pending' });

    // Like two staff accepting the same order: UPDATE ... WHERE status = 'pending'.
    const take = (exec: Executor, holdSeconds: number) =>
      withTx(exec, async (tx) => {
        const taken = await tx
          .update(jobs)
          .set({ status: 'taken' })
          .where(and(eq(jobs.id, 1), eq(jobs.status, 'pending')))
          .returning({ id: jobs.id });
        // Hold the row lock so the other transaction has to wait on it.
        if (holdSeconds > 0) await tx.execute(sql`select pg_sleep(${holdSeconds})`);
        return taken.length;
      });

    const timed = async (exec: Executor, holdSeconds: number) => {
      const started = performance.now();
      const taken = await take(exec, holdSeconds);
      return { taken, ms: performance.now() - started };
    };
    const [winner, loser] = await Promise.all([
      timed(first.db, 0.3),
      new Promise((resolve) => setTimeout(resolve, 50)).then(() => timed(second.db, 0)),
    ]);

    expect([winner.taken, loser.taken].sort()).toEqual([0, 1]);
    expect(winner.taken).toBe(1);
    // The second update started 50 ms in and could only finish after the first released its
    // row lock (~300 ms). If it did not wait, this would be near zero.
    expect(loser.ms).toBeGreaterThanOrEqual(200);
    const rows = await observer.db.select().from(jobs);
    expect(rows).toEqual([{ id: 1, status: 'taken' }]);
  });
});
