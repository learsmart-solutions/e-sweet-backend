import { and, asc, count, desc, eq, ne, sql } from 'drizzle-orm';
import type { Executor, Tx } from '../../shared/tx';
import { addresses } from './tables';

export type AddressRow = typeof addresses.$inferSelect;

export type AddressFields = {
  label: string;
  street: string;
  area: string;
  state: string;
  directions: string | null;
};

/**
 * Serialises every address write of one customer for the rest of the transaction, so the
 * per-customer cap and the single default hold when requests arrive at once.
 */
export const lockCustomerAddresses = async (tx: Tx, userId: string): Promise<void> => {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`addresses:${userId}`}, 0))`,
  );
};

/** The customer's addresses: the default first, then the newest. */
export const listAddresses = async (exec: Executor, userId: string): Promise<AddressRow[]> =>
  exec
    .select()
    .from(addresses)
    .where(eq(addresses.userId, userId))
    .orderBy(desc(addresses.isDefault), desc(addresses.createdAt), asc(addresses.id));

/** One of the customer's addresses, or undefined (also when it belongs to someone else). */
export const findAddress = async (
  exec: Executor,
  userId: string,
  id: string,
): Promise<AddressRow | undefined> => {
  const rows = await exec
    .select()
    .from(addresses)
    .where(and(eq(addresses.id, id), eq(addresses.userId, userId)));
  return rows[0];
};

/** Whether the customer has another address with this label, compared without case. */
export const labelInUse = async (
  exec: Executor,
  userId: string,
  label: string,
  exceptId?: string,
): Promise<boolean> => {
  const rows = await exec
    .select({ id: addresses.id })
    .from(addresses)
    .where(
      and(
        eq(addresses.userId, userId),
        sql`lower(${addresses.label}) = lower(${label})`,
        exceptId === undefined ? undefined : ne(addresses.id, exceptId),
      ),
    )
    .limit(1);
  return rows.length > 0;
};

/** Whether the customer has a default address. */
export const hasDefault = async (exec: Executor, userId: string): Promise<boolean> => {
  const rows = await exec
    .select({ id: addresses.id })
    .from(addresses)
    .where(and(eq(addresses.userId, userId), eq(addresses.isDefault, true)))
    .limit(1);
  return rows.length > 0;
};

export const countAddresses = async (exec: Executor, userId: string): Promise<number> => {
  const rows = await exec
    .select({ n: count() })
    .from(addresses)
    .where(eq(addresses.userId, userId));
  return rows[0]?.n ?? 0;
};

/** Clears the default flag on every other address of the customer. */
export const clearDefault = async (tx: Tx, userId: string, exceptId?: string): Promise<void> => {
  await tx
    .update(addresses)
    .set({ isDefault: false, updatedAt: sql`now()` })
    .where(
      and(
        eq(addresses.userId, userId),
        eq(addresses.isDefault, true),
        exceptId === undefined ? undefined : ne(addresses.id, exceptId),
      ),
    );
};

export const insertAddress = async (
  tx: Tx,
  userId: string,
  fields: AddressFields & { isDefault: boolean },
): Promise<AddressRow> => {
  const [row] = await tx
    .insert(addresses)
    .values({ userId, ...fields })
    .returning();
  return row!;
};

export const updateAddress = async (
  tx: Tx,
  userId: string,
  id: string,
  change: Partial<AddressFields> & { isDefault?: boolean },
): Promise<AddressRow | undefined> => {
  const [row] = await tx
    .update(addresses)
    .set({ ...change, updatedAt: sql`now()` })
    .where(and(eq(addresses.id, id), eq(addresses.userId, userId)))
    .returning();
  return row;
};

/** Deletes one of the customer's addresses; returns it, or undefined if there was none. */
export const deleteAddress = async (
  tx: Tx,
  userId: string,
  id: string,
): Promise<AddressRow | undefined> => {
  const [row] = await tx
    .delete(addresses)
    .where(and(eq(addresses.id, id), eq(addresses.userId, userId)))
    .returning();
  return row;
};

/** Makes the customer's newest address the default, if they have any. */
export const promoteNewestToDefault = async (tx: Tx, userId: string): Promise<void> => {
  await tx.execute(sql`
    update addresses set is_default = true, updated_at = now()
     where id = (select id from addresses where user_id = ${userId}
                  order by created_at desc, id limit 1)`);
};
