import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Executor, Tx } from '../../shared/tx';
import {
  idempotencyKeys,
  orderDayNumbers,
  orderEvents,
  orderFeed,
  orderItemOptions,
  orderItems,
  orders,
  type OrderStatus,
} from './tables';

export type OrderRow = typeof orders.$inferSelect;
export type NewOrderRow = Omit<typeof orders.$inferInsert, 'id' | 'code' | 'status'>;
export type OrderItemRow = typeof orderItems.$inferSelect;
export type OrderEventRow = typeof orderEvents.$inferSelect;
export type NewOrderEvent = Omit<typeof orderEvents.$inferInsert, 'id' | 'at'>;

/** The key a customer used before, or undefined. */
export const findCustomerKey = async (
  db: Executor,
  userId: string,
  key: string,
): Promise<{ requestHash: string; orderId: string } | undefined> =>
  (
    await db
      .select({ requestHash: idempotencyKeys.requestHash, orderId: idempotencyKeys.orderId })
      .from(idempotencyKeys)
      .where(and(eq(idempotencyKeys.userId, userId), eq(idempotencyKeys.key, key)))
      .limit(1)
  )[0];

/**
 * Records a customer's key for the order. False when the key is already taken: if another
 * request holding the same key is still open, this waits for it to commit, then returns false.
 */
export const claimCustomerKey = async (
  tx: Tx,
  row: { userId: string; key: string; requestHash: string; orderId: string },
): Promise<boolean> =>
  (
    await tx
      .insert(idempotencyKeys)
      .values({ ...row, endpoint: 'create_web_order' })
      .onConflictDoNothing({
        target: [idempotencyKeys.userId, idempotencyKeys.key],
        where: sql`${idempotencyKeys.userId} is not null`,
      })
      .returning({ id: idempotencyKeys.id })
  ).length === 1;

/** Inserts the order with this code; undefined if the code is already used. */
export const insertOrder = async (
  tx: Tx,
  code: string,
  values: NewOrderRow,
): Promise<OrderRow | undefined> =>
  (
    await tx
      .insert(orders)
      .values({ ...values, code })
      .onConflictDoNothing({ target: orders.code })
      .returning()
  )[0];

/** The order's lines, then the picks on them (each pick points at its line). */
export const insertOrderItems = async (
  tx: Tx,
  rows: (typeof orderItems.$inferInsert)[],
  picks: (typeof orderItemOptions.$inferInsert)[] = [],
) => {
  await tx.insert(orderItems).values(rows);
  if (picks.length > 0) await tx.insert(orderItemOptions).values(picks);
};

export const insertOrderEvent = async (tx: Tx, event: NewOrderEvent) => {
  await tx.insert(orderEvents).values(event);
};

/** Tells kitchen boards something changed. */
export const bumpOrderFeed = async (tx: Tx) => {
  await tx
    .update(orderFeed)
    .set({ version: sql`${orderFeed.version} + 1` })
    .where(eq(orderFeed.id, 1));
};

export const findOrder = async (db: Executor, id: string): Promise<OrderRow | undefined> =>
  (await db.select().from(orders).where(eq(orders.id, id)).limit(1))[0];

/** Reads the order and locks its row until the transaction ends (select … for update). */
export const lockOrder = async (tx: Tx, id: string): Promise<OrderRow | undefined> =>
  (await tx.select().from(orders).where(eq(orders.id, id)).for('update'))[0];

/** Each status's own timestamp column. */
const STAMP = {
  received: 'receivedAt',
  preparing: 'acceptedAt',
  ready: 'readyAt',
  out_for_delivery: 'outForDeliveryAt',
  completed: 'completedAt',
  cancelled: 'cancelledAt',
  rejected: 'rejectedAt',
  expired: 'expiredAt',
} as const satisfies Partial<Record<OrderStatus, keyof OrderRow>>;
export type StampedStatus = keyof typeof STAMP;

/**
 * Moves the order only if it is still in `from` (a conditional update), stamping the new
 * status's timestamp. False when the order is no longer in `from`.
 */
export const moveOrderStatus = async (
  tx: Tx,
  id: string,
  from: OrderStatus,
  to: StampedStatus,
  closeReason: string | null,
  assignDriverId: string | null = null,
): Promise<boolean> =>
  (
    await tx
      .update(orders)
      .set({
        status: to,
        [STAMP[to]]: sql`now()`,
        ...(closeReason === null ? {} : { closeReason }),
        ...(assignDriverId === null ? {} : { assignedDriverId: assignDriverId }),
        updatedAt: sql`now()`,
      })
      .where(and(eq(orders.id, id), eq(orders.status, from)))
      .returning({ id: orders.id })
  ).length === 1;

/**
 * Gives the order the next call-out number for today in Lagos (1 for the day's first). The day's
 * counter row is locked until the transaction ends, so numbers are never shared.
 */
export const assignDailyNumber = async (tx: Tx, orderId: string): Promise<number> => {
  const result = await tx.execute<{ daily_number: number }>(sql`
    with next as (
      insert into ${orderDayNumbers} (day, last_number)
      values ((now() at time zone 'Africa/Lagos')::date, 1)
      on conflict (day) do update set last_number = ${orderDayNumbers}.last_number + 1
      returning day, last_number
    )
    update ${orders} set kitchen_day = next.day, daily_number = next.last_number
      from next where ${orders}.id = ${orderId}
    returning ${orders}.daily_number`);
  const number = result.rows[0]?.daily_number;
  if (number === undefined) throw new Error('assignDailyNumber: order not found');
  return number;
};

export const findCustomerOrderByCode = async (
  db: Executor,
  userId: string,
  code: string,
): Promise<OrderRow | undefined> =>
  (
    await db
      .select()
      .from(orders)
      .where(and(eq(orders.code, code), eq(orders.userId, userId)))
      .limit(1)
  )[0];

export const listOrderItems = (db: Executor, orderId: string): Promise<OrderItemRow[]> =>
  db
    .select()
    .from(orderItems)
    .where(eq(orderItems.orderId, orderId))
    .orderBy(asc(orderItems.position));

export const listOrderEvents = (db: Executor, orderId: string): Promise<OrderEventRow[]> =>
  db
    .select()
    .from(orderEvents)
    .where(eq(orderEvents.orderId, orderId))
    .orderBy(asc(orderEvents.id));

export type OrderSummaryRow = Pick<
  OrderRow,
  'code' | 'status' | 'fulfilmentType' | 'createdAt' | 'totalKobo' | 'dailyNumber'
> & { itemCount: number };

/** The customer's most recent orders, newest first, with how many portions each holds. */
export const listCustomerOrderRows = (
  db: Executor,
  userId: string,
  limit: number,
): Promise<OrderSummaryRow[]> =>
  db
    .select({
      code: orders.code,
      status: orders.status,
      fulfilmentType: orders.fulfilmentType,
      createdAt: orders.createdAt,
      totalKobo: orders.totalKobo,
      dailyNumber: orders.dailyNumber,
      itemCount: sql<number>`(select coalesce(sum(${orderItems.quantity}), 0)::int
        from ${orderItems} where ${orderItems.orderId} = ${orders.id})`,
    })
    .from(orders)
    .where(eq(orders.userId, userId))
    .orderBy(desc(orders.createdAt), desc(orders.code))
    .limit(limit);

/** The order feed's version: every status change adds one (see bumpOrderFeed). */
export const readFeedVersion = async (db: Executor): Promise<number> => {
  const row = (
    await db.select({ version: orderFeed.version }).from(orderFeed).where(eq(orderFeed.id, 1))
  )[0];
  // The migration inserts the row; without it no change could ever be seen.
  if (!row) throw new Error('order_feed has no row');
  return row.version;
};

/** Statuses on the kitchen board: paid and not finished (orders_board_idx). */
export const BOARD_STATUSES = ['received', 'preparing', 'ready', 'out_for_delivery'] as const;

/** Orders on the board, the longest-paid first. */
export const listBoardRows = (db: Executor, limit: number): Promise<OrderRow[]> =>
  db
    .select()
    .from(orders)
    .where(inArray(orders.status, [...BOARD_STATUSES]))
    .orderBy(asc(orders.receivedAt), asc(orders.code))
    .limit(limit);

export const findOrderByCode = async (db: Executor, code: string): Promise<OrderRow | undefined> =>
  (await db.select().from(orders).where(eq(orders.code, code)).limit(1))[0];

export type OrderItemOptionRow = typeof orderItemOptions.$inferSelect;

/** The picks on several orders' lines, each line's in the menu's order. */
export const listOptionsOfOrders = async (
  db: Executor,
  orderIds: string[],
): Promise<OrderItemOptionRow[]> =>
  orderIds.length === 0
    ? []
    : db
        .select()
        .from(orderItemOptions)
        .where(inArray(orderItemOptions.orderId, orderIds))
        .orderBy(
          asc(orderItemOptions.orderId),
          asc(orderItemOptions.position),
          asc(orderItemOptions.pickPosition),
        );

/** The lines of several orders, each order's in the customer's order. */
export const listItemsOfOrders = async (
  db: Executor,
  orderIds: string[],
): Promise<Pick<OrderItemRow, 'orderId' | 'position' | 'name' | 'quantity' | 'note'>[]> =>
  orderIds.length === 0
    ? []
    : db
        .select({
          orderId: orderItems.orderId,
          position: orderItems.position,
          name: orderItems.name,
          quantity: orderItems.quantity,
          note: orderItems.note,
        })
        .from(orderItems)
        .where(inArray(orderItems.orderId, orderIds))
        .orderBy(asc(orderItems.orderId), asc(orderItems.position));

/** Deletes keys older than the retention; returns how many. */
export const deleteKeysOlderThan = async (db: Executor, hours: number): Promise<number> =>
  (
    await db
      .delete(idempotencyKeys)
      .where(sql`${idempotencyKeys.createdAt} < now() - make_interval(hours => ${hours})`)
      .returning({ id: idempotencyKeys.id })
  ).length;

/**
 * Orders still awaiting payment placed more than `web` minutes ago (web orders) or `counter` minutes
 * ago (counter orders), oldest first.
 */
export const listUnpaidOrderIds = async (
  db: Executor,
  minutes: { web: number; counter: number },
  limit: number,
): Promise<string[]> =>
  (
    await db
      .select({ id: orders.id })
      .from(orders)
      .where(
        and(
          eq(orders.status, 'awaiting_payment'),
          sql`${orders.createdAt} < now() - make_interval(mins => case when ${orders.source} = 'walk_in_counter' then ${minutes.counter}::int else ${minutes.web}::int end)`,
        ),
      )
      .orderBy(asc(orders.createdAt))
      .limit(limit)
  ).map((row) => row.id);

/** The key a staff member used before, or undefined. */
export const findStaffKey = async (
  db: Executor,
  staffId: string,
  key: string,
): Promise<{ requestHash: string; orderId: string } | undefined> =>
  (
    await db
      .select({ requestHash: idempotencyKeys.requestHash, orderId: idempotencyKeys.orderId })
      .from(idempotencyKeys)
      .where(and(eq(idempotencyKeys.staffId, staffId), eq(idempotencyKeys.key, key)))
      .limit(1)
  )[0];

/** Records a staff member's key for a counter order. False when the key is already taken. */
export const claimStaffKey = async (
  tx: Tx,
  row: { staffId: string; key: string; requestHash: string; orderId: string },
): Promise<boolean> =>
  (
    await tx
      .insert(idempotencyKeys)
      .values({ ...row, endpoint: 'create_counter_order' })
      .onConflictDoNothing({
        target: [idempotencyKeys.staffId, idempotencyKeys.key],
        where: sql`${idempotencyKeys.staffId} is not null`,
      })
      .returning({ id: idempotencyKeys.id })
  ).length === 1;

/** A counter order by code; undefined for a web order or an unknown code. */
export const findCounterOrderByCode = async (
  db: Executor,
  code: string,
): Promise<OrderRow | undefined> =>
  (
    await db
      .select()
      .from(orders)
      .where(and(eq(orders.code, code), eq(orders.source, 'walk_in_counter')))
      .limit(1)
  )[0];

/** Counter orders still waiting for their payment, oldest first. */
export const listUnpaidCounterOrderRows = (db: Executor, limit: number): Promise<OrderRow[]> =>
  db
    .select()
    .from(orders)
    .where(and(eq(orders.status, 'awaiting_payment'), eq(orders.source, 'walk_in_counter')))
    .orderBy(asc(orders.createdAt))
    .limit(limit);
