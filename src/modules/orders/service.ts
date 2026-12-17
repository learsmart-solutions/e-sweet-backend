import { quote, type Quote } from '../checkout';
import { normaliseNigerianPhone, type Customer } from '../identity';
import { queueCustomerOrderEmail, queuePaymentAlert } from '../notifications';
import { AppError } from '../../shared/errors';
import type { Clock } from '../../shared/time';
import { withTx, type Executor, type Tx } from '../../shared/tx';
import {
  assignDailyNumber,
  bumpOrderFeed,
  claimCustomerKey,
  claimStaffKey,
  deleteKeysOlderThan,
  findCustomerKey,
  findCounterOrderByCode,
  findCustomerOrderByCode,
  findStaffKey,
  findOrder,
  findOrderByCode,
  insertOrder,
  lockOrder,
  insertOrderEvent,
  insertOrderItems,
  listBoardRows,
  listCustomerOrderRows,
  listItemsOfOrders,
  listOptionsOfOrders,
  listOrderEvents,
  listOrderItems,
  listUnpaidCounterOrderRows,
  listUnpaidOrderIds,
  moveOrderStatus,
  readFeedVersion,
  type OrderEventRow,
  type OrderItemOptionRow,
  type OrderRow,
  type StampedStatus,
} from './repo';
import type { CreateCounterOrderInput, CreateOrderInput, OrderList, OrderView } from './schemas';
import type { FulfilmentType, OrderSource, OrderStatus } from './tables';
import { canMove, needsReason } from './transitions';

/** Who moved an order: written to order_events. */
export type OrderActor =
  | { kind: 'customer'; userId: string }
  | { kind: 'staff'; staffId: string; role: string }
  | { kind: 'system' };

/** ES- and six random digits, e.g. ES-048213. */
export const newOrderCode = (): string => {
  // 2^32 is not a multiple of 10^6; drawing again above the last full block keeps it uniform.
  const limit = Math.floor(0x1_0000_0000 / 1_000_000) * 1_000_000;
  const buffer = new Uint32Array(1);
  let value: number;
  do {
    crypto.getRandomValues(buffer);
    value = buffer[0]!;
  } while (value >= limit);
  return `ES-${String(value % 1_000_000).padStart(6, '0')}`;
};

/** The value with every object's keys sorted, so equal bodies serialise identically. */
const canonical = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
    );
  }
  return value;
};

/**
 * SHA-256 (hex) of the request body in a canonical form: the same body with its keys in another
 * order gives the same hash.
 */
export const requestHash = async (body: unknown): Promise<string> => {
  const bytes = new TextEncoder().encode(JSON.stringify(canonical(body)));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
};

const CODE_ATTEMPTS = 5;
const RECENT_ORDERS = 50;

/** Thrown inside the order transaction when another request already holds the key. */
class KeyTaken extends Error {}

/** The earlier order for this key, or IDEMPOTENCY_KEY_REUSED when the body differs. */
const replay = async (
  db: Executor,
  found: { requestHash: string; orderId: string } | undefined,
  hash: string,
): Promise<{ order: OrderView; replayed: true }> => {
  if (!found) throw new Error('The key was taken but its row is gone.');
  if (found.requestHash !== hash) throw new AppError('IDEMPOTENCY_KEY_REUSED');
  return { order: await orderView(db, (await findOrder(db, found.orderId))!), replayed: true };
};

/** Checks the parts of the body the DTO can't: address vs fulfilment, and the phone. */
const contactFor = (customer: Customer, input: CreateOrderInput) => {
  if ((input.fulfilmentType === 'delivery') !== (input.address !== undefined)) {
    throw new AppError('VALIDATION_ERROR', {
      field: 'address',
      message:
        input.fulfilmentType === 'delivery'
          ? 'Add a delivery address.'
          : 'A pickup order has no delivery address.',
    });
  }
  const phone = input.phone === undefined ? customer.phone : normaliseNigerianPhone(input.phone);
  if (input.phone !== undefined && phone === null) {
    throw new AppError('INVALID_PHONE', { field: 'phone' });
  }
  // requireCompleteProfile ran first; this only guards against a profile changed since.
  if (!customer.firstName || !customer.lastName || !phone) {
    throw new AppError('PROFILE_INCOMPLETE');
  }
  return { name: `${customer.firstName} ${customer.lastName}`, phone };
};

/** Copies the priced lines onto the order: names, plate prices, notes and every pick. */
const insertLines = (tx: Tx, orderId: string, priced: Quote) =>
  insertOrderItems(
    tx,
    priced.lines.map((line, position) => ({
      orderId,
      menuItemId: line.menuItemId,
      position,
      name: line.name,
      unitPriceKobo: line.unitPriceKobo,
      quantity: line.quantity,
      needsPack: line.needsPack,
      note: line.note,
    })),
    priced.lines.flatMap((line, position) =>
      line.options.map((option, pickPosition) => ({
        orderId,
        position,
        pickPosition,
        optionId: option.id,
        groupLabel: option.groupLabel,
        name: option.name,
        priceKobo: option.priceKobo,
      })),
    ),
  );

/**
 * Places a web order for a signed-in customer with a complete profile. Same key and body as an
 * earlier call: that order again (replayed: true). Same key, other body: IDEMPOTENCY_KEY_REUSED.
 * Otherwise prices the bag on the server, copies names, prices, fees and the address onto the
 * order, and writes it in awaiting_payment with its first order_events row, in one transaction.
 */
export const createWebOrder = async (
  db: Executor,
  clock: Clock,
  customer: Customer,
  idempotencyKey: string,
  input: CreateOrderInput,
): Promise<{ order: OrderView; replayed: boolean }> => {
  // The parsed body: fields the API ignores (such as a client's totals) don't change the hash.
  const hash = await requestHash(input);
  const earlier = await findCustomerKey(db, customer.id, idempotencyKey);
  if (earlier) return replay(db, earlier, hash);

  const contact = contactFor(customer, input);
  try {
    const order = await withTx(db, async (tx) => {
      const priced = await quote(tx, clock, input);
      const values = {
        userId: customer.id,
        source: 'web' as const,
        fulfilmentType: input.fulfilmentType,
        customerName: contact.name,
        customerPhone: contact.phone,
        deliveryStreet: input.address?.street ?? null,
        deliveryArea: input.address?.area ?? null,
        deliveryState: input.address?.state ?? null,
        deliveryDirections: input.address?.directions || null,
        kitchenNote: input.kitchenNote || null,
        subtotalKobo: priced.subtotalKobo,
        packCount: priced.packCount,
        packUnitFeeKobo: priced.packUnitFeeKobo,
        packFeeKobo: priced.packFeeKobo,
        deliveryFeeKobo: priced.deliveryFeeKobo,
        discountKobo: priced.discountKobo,
        totalKobo: priced.totalKobo,
      };
      let row: OrderRow | undefined;
      for (let attempt = 0; !row && attempt < CODE_ATTEMPTS; attempt++) {
        row = await insertOrder(tx, newOrderCode(), values);
      }
      if (!row) throw new Error('No free order code after several tries.');

      await insertLines(tx, row.id, priced);
      await insertOrderEvent(tx, {
        orderId: row.id,
        fromStatus: null,
        toStatus: 'awaiting_payment',
        actorKind: 'customer',
      });
      // Last, so a request racing with the same key waits here for this one to commit.
      const claimed = await claimCustomerKey(tx, {
        userId: customer.id,
        key: idempotencyKey,
        requestHash: hash,
        orderId: row.id,
      });
      if (!claimed) throw new KeyTaken();
      return row;
    });
    return { order: await orderView(db, order), replayed: false };
  } catch (error) {
    if (!(error instanceof KeyTaken)) throw error;
    // Another request with this key committed first; ours rolled back. Answer as a retry.
    return replay(db, await findCustomerKey(db, customer.id, idempotencyKey), hash);
  }
};

export type TransitionOptions = {
  reason?: string;
  /** The status, or statuses, the caller's move starts from. */
  from?: OrderStatus | readonly OrderStatus[];
  /** Sending a delivery out: the staff member who picked it up owns it. */
  assignDriver?: string;
};

/**
 * The only way an order's status changes. A conditional update (WHERE status = the current one)
 * plus the stage timestamp, an order_events row and the order feed version, all in the caller's
 * transaction. INVALID_STATE_TRANSITION for a move not in the table, when the order is not in
 * `options.from` (the status, or one of the statuses, the caller's move starts from), or when another request moved the order
 * first; VALIDATION_ERROR (field reason) when a cancel or reject has no reason.
 */
export const transition = async (
  tx: Tx,
  orderId: string,
  to: OrderStatus,
  actor: OrderActor,
  options: TransitionOptions = {},
): Promise<{ from: OrderStatus; to: OrderStatus }> => {
  // Only a cancel or reject keeps a reason: on any other move it would land in close_reason of an
  // order that is still open.
  const reason = needsReason(to) ? options.reason?.trim() || null : null;
  if (needsReason(to) && reason === null) {
    throw new AppError('VALIDATION_ERROR', { field: 'reason', message: 'Give a reason.' });
  }
  const order = await findOrder(tx, orderId);
  if (!order) throw new AppError('NOT_FOUND');
  const from = order.status;
  const expected =
    options.from === undefined ? undefined : ([] as OrderStatus[]).concat(options.from);
  if (expected && !expected.includes(from)) {
    throw new AppError('INVALID_STATE_TRANSITION');
  }
  // awaiting_payment is never a target, so every allowed move lands on a stamped status.
  if (!canMove(from, to, order.fulfilmentType) || to === 'awaiting_payment') {
    throw new AppError('INVALID_STATE_TRANSITION');
  }
  if (options.assignDriver !== undefined && to !== 'out_for_delivery') {
    throw new Error('transition: assignDriver is only for out_for_delivery');
  }
  const moved = await moveOrderStatus(
    tx,
    orderId,
    from,
    to as StampedStatus,
    reason,
    options.assignDriver ?? null,
  );
  if (!moved) throw new AppError('INVALID_STATE_TRANSITION');
  // Paid: the order reaches the kitchen and gets the number they will call out.
  const callNumber = to === 'received' ? await assignDailyNumber(tx, orderId) : order.dailyNumber;
  await queueMessagesFor(tx, order, from, to, callNumber, reason);

  await insertOrderEvent(tx, {
    orderId,
    fromStatus: from,
    toStatus: to,
    actorKind: actor.kind,
    actorId: actor.kind === 'staff' ? actor.staffId : null,
    actorRole: actor.kind === 'staff' ? actor.role : null,
    reason,
  });
  await bumpOrderFeed(tx);
  return { from, to };
};

/** Statuses an order has only after it was paid. */
const PAID_STATUSES: readonly OrderStatus[] = [
  'received',
  'preparing',
  'ready',
  'out_for_delivery',
];

/**
 * The emails a move causes, queued in the move's transaction: the customer hears when the order is
 * confirmed, ready for pickup or out for delivery (web orders only; walk-ins are at the counter),
 * and support hears when a paid order is rejected or cancelled, so the money is refunded.
 */
const queueMessagesFor = async (
  tx: Tx,
  order: OrderRow,
  from: OrderStatus,
  to: OrderStatus,
  callNumber: number | null,
  reason: string | null,
) => {
  const about = { id: order.id, code: order.code, callNumber };
  if (order.userId) {
    const kind =
      to === 'received'
        ? 'order_confirmed'
        : to === 'ready' && order.fulfilmentType === 'pickup'
          ? 'order_ready_for_pickup'
          : to === 'out_for_delivery'
            ? 'order_out_for_delivery'
            : null;
    if (kind) await queueCustomerOrderEmail(tx, kind, { ...about, userId: order.userId });
  }
  if ((to === 'rejected' || to === 'cancelled') && PAID_STATUSES.includes(from)) {
    await queuePaymentAlert(tx, {
      key: `order:${order.id}`,
      reason:
        to === 'rejected'
          ? 'REJECTED_AFTER_PAYMENT'
          : from === 'out_for_delivery'
            ? 'DELIVERY_FAILED_AFTER_PAYMENT'
            : 'CANCELLED_AFTER_PAYMENT',
      orderCode: order.code,
      orderId: order.id,
      amountKobo: order.totalKobo,
      reference: null,
      ...(reason && { note: reason }),
    });
  }
};

/**
 * What the customer is told when a paid order ends without food. Fixed text: the staff's reason
 * stays with staff and support.
 */
const customerMessage = (row: OrderRow): string | null => {
  if (row.status === 'rejected') return "Your order couldn't be made. We'll refund you.";
  if (row.status === 'cancelled' && row.receivedAt !== null) {
    return "Your order was cancelled. We'll refund you.";
  }
  return null;
};

const lineKey = (orderId: string, position: number) => `${orderId}:${position}`;

/** Picks grouped by their line (rows already in order). Lines from before plate options have none. */
const picksByLine = (rows: readonly OrderItemOptionRow[]): Map<string, OrderItemOptionRow[]> => {
  const byLine = new Map<string, OrderItemOptionRow[]>();
  for (const row of rows) {
    const key = lineKey(row.orderId, row.position);
    byLine.set(key, [...(byLine.get(key) ?? []), row]);
  }
  return byLine;
};

const orderView = async (
  db: Executor,
  row: OrderRow,
  loadedEvents?: OrderEventRow[],
): Promise<OrderView> => {
  const items = await listOrderItems(db, row.id);
  const picks = picksByLine(await listOptionsOfOrders(db, [row.id]));
  const events = loadedEvents ?? (await listOrderEvents(db, row.id));
  return {
    code: row.code,
    callNumber: row.dailyNumber,
    status: row.status,
    fulfilmentType: row.fulfilmentType,
    scheduledFor: row.scheduledFor?.toISOString() ?? null,
    placedAt: row.createdAt.toISOString(),
    customerName: row.customerName ?? '',
    phone: row.customerPhone ?? '',
    address:
      row.fulfilmentType === 'delivery' && row.deliveryStreet
        ? {
            street: row.deliveryStreet,
            area: row.deliveryArea ?? '',
            state: row.deliveryState ?? '',
            directions: row.deliveryDirections,
          }
        : null,
    kitchenNote: row.kitchenNote,
    items: items.map((item) => ({
      menuItemId: item.menuItemId,
      name: item.name,
      unitPriceKobo: item.unitPriceKobo,
      quantity: item.quantity,
      lineTotalKobo: item.unitPriceKobo * item.quantity,
      note: item.note,
      options: (picks.get(lineKey(row.id, item.position)) ?? []).map((pick) => ({
        id: pick.optionId,
        groupLabel: pick.groupLabel,
        name: pick.name,
        priceKobo: pick.priceKobo,
      })),
    })),
    subtotalKobo: row.subtotalKobo,
    packCount: row.packCount,
    packUnitFeeKobo: row.packUnitFeeKobo,
    packFeeKobo: row.packFeeKobo,
    deliveryFeeKobo: row.deliveryFeeKobo,
    discountKobo: row.discountKobo,
    totalKobo: row.totalKobo,
    history: events.map((event) => ({ status: event.toStatus, at: event.at.toISOString() })),
    message: customerMessage(row),
  };
};

/** The customer's own order; NOT_FOUND for anyone else's, so codes can't be probed. */
export const getCustomerOrder = async (
  db: Executor,
  customerId: string,
  code: string,
): Promise<OrderView> => {
  const row = await findCustomerOrderByCode(db, customerId, code);
  if (!row) throw new AppError('NOT_FOUND');
  return orderView(db, row);
};

/** A paid order as a receipt needs it: the customer's view plus who handled it. */
export type ReceiptOrder = {
  id: string;
  order: OrderView;
  source: OrderSource;
  /** When it was paid and reached the kitchen. */
  receivedAt: Date;
  /** The staff member who entered it at the counter; null for web orders. */
  createdByStaffId: string | null;
  /** The staff member who accepted it into the kitchen (received → preparing), if staff did. */
  acceptedByStaffId: string | null;
};

/**
 * Any order by code (web or counter) that was paid, for a staff receipt; undefined for an unknown
 * code or an order never paid (awaiting payment, expired, or cancelled before payment). A paid
 * order later rejected or cancelled is still returned: its status says so.
 */
export const findPaidOrderForReceipt = async (
  db: Executor,
  code: string,
): Promise<ReceiptOrder | undefined> => {
  const row = await findOrderByCode(db, code);
  // received_at is set exactly when an order is paid (orders_received_at_chk) and never cleared.
  if (!row || row.receivedAt === null) return undefined;
  const events = await listOrderEvents(db, row.id);
  const accepted = events.find((event) => event.toStatus === 'preparing');
  return {
    id: row.id,
    order: await orderView(db, row, events),
    source: row.source,
    receivedAt: row.receivedAt,
    createdByStaffId: row.createdByStaffId,
    acceptedByStaffId: accepted?.actorKind === 'staff' ? accepted.actorId : null,
  };
};

/** The customer's 50 most recent orders, newest first. */
export const listCustomerOrders = async (db: Executor, customerId: string): Promise<OrderList> => ({
  orders: (await listCustomerOrderRows(db, customerId, RECENT_ORDERS)).map((row) => ({
    code: row.code,
    callNumber: row.dailyNumber,
    status: row.status,
    fulfilmentType: row.fulfilmentType,
    placedAt: row.createdAt.toISOString(),
    itemCount: row.itemCount,
    totalKobo: row.totalKobo,
  })),
});

/**
 * Moves the order with this code (see transition). NOT_FOUND for an unknown code. Used by staff
 * screens, which name orders by code.
 */
export const transitionByCode = async (
  tx: Tx,
  code: string,
  to: OrderStatus,
  actor: OrderActor,
  options: TransitionOptions = {},
): Promise<{ from: OrderStatus; to: OrderStatus }> => {
  const order = await findOrderByCode(tx, code);
  if (!order) throw new AppError('NOT_FOUND');
  return transition(tx, order.id, to, actor, options);
};

/** An order as the staff board needs it: everything staff may see, before any is hidden by role. */
export type BoardEntry = {
  code: string;
  callNumber: number | null;
  status: OrderStatus;
  source: OrderSource;
  fulfilmentType: FulfilmentType;
  receivedAt: Date | null;
  acceptedAt: Date | null;
  readyAt: Date | null;
  outForDeliveryAt: Date | null;
  customerName: string | null;
  customerPhone: string | null;
  address: { street: string; area: string; state: string; directions: string | null } | null;
  kitchenNote: string | null;
  packCount: number;
  /** The driver who picked it up, once it is out for delivery. */
  assignedDriverId: string | null;
  items: BoardLine[];
};

/** A line as the kitchen reads it: the dish, how many, the plate's picks and its note. */
export type BoardLine = {
  name: string;
  quantity: number;
  note: string | null;
  options: { groupLabel: string; name: string }[];
};

/** The most orders the board lists at once; a full day is well under it. */
export const BOARD_LIMIT = 100;

/** Each order's lines with their picks, for the board. */
const boardLines = async (db: Executor, orderIds: string[]): Promise<Map<string, BoardLine[]>> => {
  const picks = picksByLine(await listOptionsOfOrders(db, orderIds));
  const byOrder = new Map<string, BoardLine[]>();
  for (const line of await listItemsOfOrders(db, orderIds)) {
    byOrder.set(line.orderId, [
      ...(byOrder.get(line.orderId) ?? []),
      {
        name: line.name,
        quantity: line.quantity,
        note: line.note,
        options: (picks.get(lineKey(line.orderId, line.position)) ?? []).map((pick) => ({
          groupLabel: pick.groupLabel,
          name: pick.name,
        })),
      },
    ]);
  }
  return byOrder;
};

const toBoardEntry = (row: OrderRow, items: BoardLine[]): BoardEntry => ({
  code: row.code,
  callNumber: row.dailyNumber,
  status: row.status,
  source: row.source,
  fulfilmentType: row.fulfilmentType,
  receivedAt: row.receivedAt,
  acceptedAt: row.acceptedAt,
  readyAt: row.readyAt,
  outForDeliveryAt: row.outForDeliveryAt,
  customerName: row.customerName,
  customerPhone: row.customerPhone,
  address:
    row.fulfilmentType === 'delivery' && row.deliveryStreet
      ? {
          street: row.deliveryStreet,
          area: row.deliveryArea ?? '',
          state: row.deliveryState ?? '',
          directions: row.deliveryDirections,
        }
      : null,
  kitchenNote: row.kitchenNote,
  packCount: row.packCount,
  assignedDriverId: row.assignedDriverId,
  items,
});

/** The board's version; it changes whenever any order's status does. */
export const boardVersion = (db: Executor): Promise<number> => readFeedVersion(db);

/** Paid orders not yet finished, the longest-paid first, with their lines. */
export const listBoard = async (db: Executor): Promise<BoardEntry[]> => {
  const rows = await listBoardRows(db, BOARD_LIMIT);
  const lines = await boardLines(
    db,
    rows.map((row) => row.id),
  );
  return rows.map((row) => toBoardEntry(row, lines.get(row.id) ?? []));
};

/** One order in board form, whatever its status; undefined for an unknown code. */
export const boardEntryByCode = async (
  db: Executor,
  code: string,
): Promise<BoardEntry | undefined> => {
  const row = await findOrderByCode(db, code);
  if (!row) return undefined;
  const lines = await boardLines(db, [row.id]);
  return toBoardEntry(row, lines.get(row.id) ?? []);
};

/** How long a retry with the same Idempotency-Key returns the same order. */
export const IDEMPOTENCY_KEY_HOURS = 24;

/** Daily job: forgets keys older than 24 hours (so a key lives 24 to 48 hours). Safe to run twice. */
export const cleanUpIdempotencyKeys = (db: Executor): Promise<number> =>
  deleteKeysOlderThan(db, IDEMPOTENCY_KEY_HOURS);

/** What payments needs to know about an order: never its customer's details. */
export type PayableOrder = {
  id: string;
  code: string;
  status: OrderStatus;
  totalKobo: number;
};

const payable = (row: OrderRow): PayableOrder => ({
  id: row.id,
  code: row.code,
  status: row.status,
  totalKobo: row.totalKobo,
});

/** The customer's own order by code, for paying it; undefined for anyone else's. */
export const findCustomerOrderForPayment = async (
  db: Executor,
  customerId: string,
  code: string,
): Promise<PayableOrder | undefined> => {
  const row = await findCustomerOrderByCode(db, customerId, code);
  return row && payable(row);
};

/** An order by id, for processing a payment that names it. */
export const findOrderForPayment = async (
  db: Executor,
  orderId: string,
): Promise<PayableOrder | undefined> => {
  const row = await findOrder(db, orderId);
  return row && payable(row);
};

/**
 * The order, with its row locked until the caller's transaction ends. Every payment transaction
 * that touches an order takes this first, before any payment row, so checkout, settling and expiry
 * queue on the order instead of deadlocking on each other.
 */
export const lockOrderForPayment = async (
  tx: Tx,
  orderId: string,
): Promise<PayableOrder | undefined> => {
  const row = await lockOrder(tx, orderId);
  return row && payable(row);
};

/** Orders still awaiting payment past their source's limit (web or counter), oldest first. */
export const listUnpaidOrders = (
  db: Executor,
  minutes: { web: number; counter: number },
  limit = 100,
): Promise<string[]> => listUnpaidOrderIds(db, minutes, limit);

/** The staff member placing or handling a counter order. */
export type CounterStaff = { id: string; role: string };

/**
 * Enters a walk-in order at the counter: pickup, priced on the server like a web order, in
 * awaiting_payment until staff confirm the money arrived. Same key and body as before: that
 * order again; same key, other body: IDEMPOTENCY_KEY_REUSED.
 */
export const createCounterOrder = async (
  db: Executor,
  clock: Clock,
  staff: CounterStaff,
  idempotencyKey: string,
  input: CreateCounterOrderInput,
): Promise<{ order: OrderView; replayed: boolean }> => {
  const hash = await requestHash(input);
  const earlier = await findStaffKey(db, staff.id, idempotencyKey);
  if (earlier) return replay(db, earlier, hash);

  const phone = input.phone === undefined ? null : normaliseNigerianPhone(input.phone);
  if (input.phone !== undefined && phone === null) {
    throw new AppError('INVALID_PHONE', { field: 'phone' });
  }
  try {
    const order = await withTx(db, async (tx) => {
      const priced = await quote(tx, clock, { fulfilmentType: 'pickup', items: input.items });
      const values = {
        userId: null,
        createdByStaffId: staff.id,
        source: 'walk_in_counter' as const,
        fulfilmentType: 'pickup' as const,
        customerName: input.customerName ?? null,
        customerPhone: phone,
        kitchenNote: input.kitchenNote || null,
        subtotalKobo: priced.subtotalKobo,
        packCount: priced.packCount,
        packUnitFeeKobo: priced.packUnitFeeKobo,
        packFeeKobo: priced.packFeeKobo,
        deliveryFeeKobo: priced.deliveryFeeKobo,
        discountKobo: priced.discountKobo,
        totalKobo: priced.totalKobo,
      };
      let row: OrderRow | undefined;
      for (let attempt = 0; !row && attempt < CODE_ATTEMPTS; attempt++) {
        row = await insertOrder(tx, newOrderCode(), values);
      }
      if (!row) throw new Error('No free order code after several tries.');
      await insertLines(tx, row.id, priced);
      await insertOrderEvent(tx, {
        orderId: row.id,
        fromStatus: null,
        toStatus: 'awaiting_payment',
        actorKind: 'staff',
        actorId: staff.id,
        actorRole: staff.role,
      });
      const claimed = await claimStaffKey(tx, {
        staffId: staff.id,
        key: idempotencyKey,
        requestHash: hash,
        orderId: row.id,
      });
      if (!claimed) throw new KeyTaken();
      return row;
    });
    return { order: await orderView(db, order), replayed: false };
  } catch (error) {
    if (!(error instanceof KeyTaken)) throw error;
    return replay(db, await findStaffKey(db, staff.id, idempotencyKey), hash);
  }
};

const COUNTER_LIST_LIMIT = 100;

/** Counter orders waiting for their payment, oldest first, for the counter screen. */
export const listUnpaidCounterOrders = async (db: Executor): Promise<OrderView[]> =>
  Promise.all(
    (await listUnpaidCounterOrderRows(db, COUNTER_LIST_LIMIT)).map((row) => orderView(db, row)),
  );

/** A counter order by code; NOT_FOUND for a web order or an unknown code. */
export const getCounterOrder = async (db: Executor, code: string): Promise<OrderView> => {
  const row = await findCounterOrderByCode(db, code);
  if (!row) throw new AppError('NOT_FOUND');
  return orderView(db, row);
};

/** Cancels a counter order whose money never came. Only while it awaits payment. */
export const cancelCounterOrder = async (
  db: Executor,
  staff: CounterStaff,
  code: string,
  reason: string,
): Promise<OrderView> => {
  const row = await findCounterOrderByCode(db, code);
  if (!row) throw new AppError('NOT_FOUND');
  if (row.status !== 'awaiting_payment') throw new AppError('ORDER_NOT_PAYABLE');
  await withTx(db, (tx) =>
    transition(
      tx,
      row.id,
      'cancelled',
      { kind: 'staff', staffId: staff.id, role: staff.role },
      {
        reason,
      },
    ),
  );
  return getCounterOrder(db, code);
};

/** A counter order by code, for confirming its payment; undefined for a web order. */
export const findCounterOrderForPayment = async (
  db: Executor,
  code: string,
): Promise<PayableOrder | undefined> => {
  const row = await findCounterOrderByCode(db, code);
  return row && payable(row);
};
