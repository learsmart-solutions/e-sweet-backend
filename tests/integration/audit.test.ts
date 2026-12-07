import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { record } from '../../src/modules/audit';
import { AppError, errorFacts } from '../../src/shared/errors';
import { withTx, type Executor } from '../../src/shared/tx';
import { connect, rollbackAfter, type Connection } from './harness';

// Default isolation: every test runs inside rollbackAfter, so nothing here is committed.
let main: Connection;

beforeAll(async () => {
  main = await connect();
});
afterAll(async () => {
  await main?.end();
});

const rowsFor = async (exec: Executor, entityId: string) =>
  (
    await exec.execute<Record<string, unknown>>(
      sql`select actor_id, actor_role, action, entity_type, entity_id, before, after, request_id,
                 at is not null as has_time
            from audit_log where entity_id = ${entityId} order by id`,
    )
  ).rows;

const staffActor = {
  type: 'staff' as const,
  id: '6f1c1b5e-1c0a-4d55-9a57-1f6a0c9d2e11',
  role: 'admin',
};

describe('audit.record', () => {
  it('writes one row in the caller transaction, with actor, action, entity, before and after', async () => {
    await rollbackAfter(main.db, async (tx) => {
      const entityId = randomUUID();

      await record(tx, {
        actor: staffActor,
        action: 'menu_item.price_changed',
        entity: { type: 'menu_item', id: entityId },
        before: { priceKobo: 150000 },
        after: { priceKobo: 180000 },
        requestId: 'req-123',
      });

      expect(await rowsFor(tx, entityId)).toEqual([
        {
          actor_id: staffActor.id,
          actor_role: 'admin',
          action: 'menu_item.price_changed',
          entity_type: 'menu_item',
          entity_id: entityId,
          before: { priceKobo: 150000 },
          after: { priceKobo: 180000 },
          request_id: 'req-123',
          has_time: true,
        },
      ]);
    });
  });

  it('a system actor is stored with no actor id and the role "system"', async () => {
    await rollbackAfter(main.db, async (tx) => {
      const entityId = randomUUID();

      await record(tx, {
        actor: { type: 'system', name: 'admin-script' },
        action: 'staff_user.created',
        entity: { type: 'staff_user', id: entityId },
        after: { role: 'admin' },
      });

      expect(await rowsFor(tx, entityId)).toMatchObject([
        { actor_id: null, actor_role: 'system', before: null, request_id: null },
      ]);
    });
  });

  it('rolls back with the change: a throw after record leaves no row', async () => {
    await rollbackAfter(main.db, async (tx) => {
      const entityId = randomUUID();

      await expect(
        withTx(tx, async (inner) => {
          await record(inner, {
            actor: staffActor,
            action: 'store.paused',
            entity: { type: 'store', id: entityId },
            after: { paused: true },
          });
          throw new AppError('CONFLICT');
        }),
      ).rejects.toBeInstanceOf(AppError);

      expect(await rowsFor(tx, entityId)).toEqual([]);
    });
  });

  it('stores personal values as "[changed]" at any depth, never the value', async () => {
    await rollbackAfter(main.db, async (tx) => {
      const entityId = randomUUID();

      await record(tx, {
        actor: staffActor,
        action: 'staff_user.updated',
        entity: { type: 'staff_user', id: entityId },
        before: { email: 'old@esweet.test', role: 'kitchen', phone: null },
        after: {
          email: 'new@esweet.test',
          role: 'counter',
          phone: '+2348031234567',
          contact: { name: 'Ada Obi', address: { street: '1 Marina', area: 'Lekki' } },
          people: [{ firstName: 'Ada', lastName: 'Obi', role: 'kitchen' }],
        },
      });

      const [row] = await rowsFor(tx, entityId);
      expect(row!.before).toEqual({ email: '[changed]', role: 'kitchen', phone: null });
      expect(row!.after).toEqual({
        email: '[changed]',
        role: 'counter',
        phone: '[changed]',
        contact: { name: '[changed]', address: '[changed]' },
        people: [{ firstName: '[changed]', lastName: '[changed]', role: 'kitchen' }],
      });
      const stored = JSON.stringify(row);
      for (const value of ['esweet.test', '+234', 'Ada', 'Obi', 'Marina', 'Lekki']) {
        expect(stored).not.toContain(value);
      }
    });
  });

  it('is append-only: UPDATE, DELETE and TRUNCATE are refused, even for the table owner', async () => {
    await rollbackAfter(main.db, async (tx) => {
      const entityId = randomUUID();
      await record(tx, {
        actor: staffActor,
        action: 'store.paused',
        entity: { type: 'store', id: entityId },
        after: { paused: true },
      });

      for (const statement of [
        sql`update audit_log set action = 'store.resumed' where entity_id = ${entityId}`,
        sql`delete from audit_log where entity_id = ${entityId}`,
        sql`truncate audit_log`,
      ]) {
        // Each attempt in its own savepoint, so the outer transaction stays usable.
        const error = await withTx(tx, (inner) => inner.execute(statement)).catch(
          (caught: unknown) => caught,
        );
        expect(errorFacts(error)).toMatchObject({ driverCode: '42501' });
      }

      expect(await rowsFor(tx, entityId)).toMatchObject([{ action: 'store.paused' }]);
    });
  });
});
