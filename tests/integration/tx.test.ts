import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppError, errorFacts } from '../../src/shared/errors';
import { withTx, type Executor } from '../../src/shared/tx';
import {
  ORDERS_CODE_KEY,
  countRows,
  createHarnessTables,
  dropHarnessTables,
  orders,
  outbox,
} from './fixtures';
import { connect, rollbackAfter, type Connection } from './harness';

// Default isolation: every test runs inside rollbackAfter, so nothing here is committed.
// `observer` is a second connection: it only ever sees committed rows.
let main: Connection;
let observer: Connection;

beforeAll(async () => {
  main = await connect();
  observer = await connect();
  await createHarnessTables(main.client);
});

afterAll(async () => {
  // If beforeAll failed (e.g. no database), there is nothing to clean up.
  if (main) await dropHarnessTables(main.client);
  await main?.end();
  await observer?.end();
});

// A stand-in for an entry service: writes in two "modules" in one transaction.
const placeOrder = (exec: Executor, code: string, fail = false) =>
  withTx(exec, async (tx) => {
    const [order] = await tx.insert(orders).values({ code }).returning();
    await tx.insert(outbox).values({ orderCode: code });
    if (fail) throw new AppError('INVALID_STATE_TRANSITION');
    return order!;
  });

const inside = async (exec: Executor) => ({
  orders: (await exec.select().from(orders)).length,
  outbox: (await exec.select().from(outbox)).length,
});

describe('withTx inside the rollback harness (savepoints)', () => {
  it('returns the value, and the writes are visible inside the transaction', async () => {
    await rollbackAfter(main.db, async (tx) => {
      const order = await placeOrder(tx, 'ES-000001');

      expect(order.code).toBe('ES-000001');
      expect(await inside(tx)).toEqual({ orders: 1, outbox: 1 });
    });
  });

  it('a throw rolls back the writes in both tables', async () => {
    await rollbackAfter(main.db, async (tx) => {
      await expect(placeOrder(tx, 'ES-000002', true)).rejects.toMatchObject({
        code: 'INVALID_STATE_TRANSITION',
      });

      expect(await inside(tx)).toEqual({ orders: 0, outbox: 0 });
    });
  });

  it('a caught failure in a nested withTx keeps the outer writes', async () => {
    await rollbackAfter(main.db, async (tx) => {
      await withTx(tx, async (outer) => {
        await outer.insert(orders).values({ code: 'ES-000003' });
        await expect(placeOrder(outer, 'ES-000004', true)).rejects.toBeInstanceOf(AppError);
      });

      const codes = (await tx.select().from(orders)).map((row) => row.code);
      expect(codes).toEqual(['ES-000003']);
      expect(await inside(tx)).toEqual({ orders: 1, outbox: 0 });
    });
  });

  it('an uncaught failure in a nested withTx drops every write', async () => {
    await rollbackAfter(main.db, async (tx) => {
      await expect(
        withTx(tx, async (outer) => {
          await outer.insert(orders).values({ code: 'ES-000005' });
          await placeOrder(outer, 'ES-000006', true);
        }),
      ).rejects.toBeInstanceOf(AppError);

      expect(await inside(tx)).toEqual({ orders: 0, outbox: 0 });
    });
  });

  it('turns a known unique violation into its domain error', async () => {
    await rollbackAfter(main.db, async (tx) => {
      await placeOrder(tx, 'ES-000007');

      const duplicate = withTx(
        tx,
        async (inner) => {
          await inner.insert(orders).values({ code: 'ES-000007' });
        },
        { constraints: { [ORDERS_CODE_KEY]: { code: 'CONFLICT', field: 'code' } } },
      );

      await expect(duplicate).rejects.toMatchObject({
        code: 'CONFLICT',
        status: 409,
        field: 'code',
      });
      // The failed savepoint is gone; the outer transaction still works.
      expect(await inside(tx)).toEqual({ orders: 1, outbox: 1 });
    });
  });

  it('lets an unknown unique violation through (INTERNAL_ERROR at the edge)', async () => {
    await rollbackAfter(main.db, async (tx) => {
      await placeOrder(tx, 'ES-000008');

      const error = await withTx(tx, async (inner) => {
        await inner.insert(orders).values({ code: 'ES-000008' });
      }).catch((caught: unknown) => caught);

      expect(error).not.toBeInstanceOf(AppError);
      expect(errorFacts(error)).toMatchObject({ driverCode: '23505', constraint: ORDERS_CODE_KEY });
    });
  });

  it('leaves zero rows behind, as seen from a second connection', async () => {
    await rollbackAfter(main.db, async (tx) => {
      await placeOrder(tx, 'ES-000009');
      await placeOrder(tx, 'ES-000010');
      expect(await inside(tx)).toEqual({ orders: 2, outbox: 2 });
      // Not committed, so the other connection can't see them even now.
      expect(await countRows(observer.client)).toEqual({ orders: 0, outbox: 0 });
    });

    expect(await countRows(observer.client)).toEqual({ orders: 0, outbox: 0 });
    expect(await countRows(main.client)).toEqual({ orders: 0, outbox: 0 });
  });
});
