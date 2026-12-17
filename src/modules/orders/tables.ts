import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

// Foreign keys to other modules' tables (users, staff_users, menu_items) and the append-only
// trigger on order_events are added in a SQL migration, so this module never imports another
// module's tables. Every amount is integer kobo.

export const ORDER_STATUSES = [
  'awaiting_payment',
  'received',
  'preparing',
  'ready',
  'out_for_delivery',
  'completed',
  'cancelled',
  'rejected',
  'expired',
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const ORDER_SOURCES = ['web', 'walk_in_counter'] as const;
export type OrderSource = (typeof ORDER_SOURCES)[number];

export const FULFILMENT_TYPES = ['pickup', 'delivery'] as const;
export type FulfilmentType = (typeof FULFILMENT_TYPES)[number];

const STATUS_LIST = sql.raw(ORDER_STATUSES.map((s) => `'${s}'`).join(','));
const at = (name: string) => timestamp(name, { withTimezone: true });

export const orders = pgTable(
  'orders',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    code: text('code').notNull().unique('orders_code_key'),
    /** The customer (web orders); null for counter orders and once anonymised. */
    userId: uuid('user_id'),
    /** The staff member who entered a counter order. */
    createdByStaffId: uuid('created_by_staff_id'),
    source: text('source', { enum: ORDER_SOURCES }).notNull(),
    fulfilmentType: text('fulfilment_type', { enum: FULFILMENT_TYPES }).notNull(),
    /** Null = ASAP (the only choice at launch). */
    scheduledFor: at('scheduled_for'),
    status: text('status', { enum: ORDER_STATUSES }).notNull().default('awaiting_payment'),
    customerName: text('customer_name'),
    customerPhone: text('customer_phone'),
    deliveryStreet: text('delivery_street'),
    deliveryArea: text('delivery_area'),
    deliveryState: text('delivery_state'),
    deliveryDirections: text('delivery_directions'),
    kitchenNote: text('kitchen_note'),
    subtotalKobo: bigint('subtotal_kobo', { mode: 'number' }).notNull(),
    packCount: integer('pack_count').notNull(),
    packUnitFeeKobo: bigint('pack_unit_fee_kobo', { mode: 'number' }).notNull(),
    packFeeKobo: bigint('pack_fee_kobo', { mode: 'number' }).notNull(),
    deliveryFeeKobo: bigint('delivery_fee_kobo', { mode: 'number' }).notNull(),
    discountKobo: bigint('discount_kobo', { mode: 'number' }).notNull().default(0),
    totalKobo: bigint('total_kobo', { mode: 'number' }).notNull(),
    /** References coupons once promotions exist (after launch). */
    couponId: uuid('coupon_id'),
    /**
     * The driver who picked the delivery up (out_for_delivery), set in the same update as that
     * move. The column keeps its first name; references staff_users (migration 0008).
     */
    assignedDriverId: uuid('assigned_rider_id'),
    closeReason: text('close_reason'),
    /** The Lagos day the order reached the kitchen, and its number that day (1, 2, 3…): called out. */
    kitchenDay: date('kitchen_day', { mode: 'string' }),
    dailyNumber: integer('daily_number'),
    createdAt: at('created_at').notNull().defaultNow(),
    receivedAt: at('received_at'),
    acceptedAt: at('accepted_at'),
    readyAt: at('ready_at'),
    outForDeliveryAt: at('out_for_delivery_at'),
    completedAt: at('completed_at'),
    cancelledAt: at('cancelled_at'),
    rejectedAt: at('rejected_at'),
    expiredAt: at('expired_at'),
    anonymisedAt: at('anonymised_at'),
    updatedAt: at('updated_at').notNull().defaultNow(),
  },
  (t) => [
    check('orders_code_format_chk', sql`${t.code} ~ '^ES-[0-9]{6}$'`),
    check('orders_source_chk', sql`${t.source} in ('web','walk_in_counter')`),
    check('orders_fulfilment_chk', sql`${t.fulfilmentType} in ('pickup','delivery')`),
    check('orders_status_chk', sql`${t.status} in (${STATUS_LIST})`),
    check(
      'orders_web_has_user_chk',
      sql`${t.source} <> 'web' or ${t.userId} is not null or ${t.anonymisedAt} is not null`,
    ),
    check(
      'orders_counter_has_staff_chk',
      sql`(${t.source} = 'walk_in_counter') = (${t.createdByStaffId} is not null)`,
    ),
    check(
      'orders_counter_pickup_chk',
      sql`${t.source} <> 'walk_in_counter' or (${t.fulfilmentType} = 'pickup' and ${t.userId} is null)`,
    ),
    check(
      'orders_contact_chk',
      // Walk-in customers may leave their name and phone out.
      sql`${t.anonymisedAt} is not null or ${t.source} = 'walk_in_counter' or (${t.customerName} is not null and ${t.customerPhone} is not null)`,
    ),
    check('orders_phone_format_chk', sql`${t.customerPhone} ~ '^[+]234[789][01][0-9]{8}$'`),
    check(
      'orders_name_len_chk',
      sql`${t.customerName} is null or char_length(${t.customerName}) between 1 and 101`,
    ),
    check(
      'orders_delivery_address_chk',
      sql`${t.anonymisedAt} is not null or ((${t.fulfilmentType} = 'delivery') = (${t.deliveryStreet} is not null and ${t.deliveryArea} is not null and ${t.deliveryState} is not null))`,
    ),
    check(
      'orders_pickup_no_address_chk',
      sql`${t.fulfilmentType} = 'delivery' or (${t.deliveryStreet} is null and ${t.deliveryArea} is null and ${t.deliveryState} is null and ${t.deliveryDirections} is null)`,
    ),
    check(
      'orders_note_len_chk',
      sql`${t.kitchenNote} is null or char_length(${t.kitchenNote}) <= 300`,
    ),
    check(
      'orders_amounts_nonneg_chk',
      sql`${t.subtotalKobo} > 0 and ${t.packCount} >= 0 and ${t.packUnitFeeKobo} >= 0 and ${t.packFeeKobo} >= 0 and ${t.deliveryFeeKobo} >= 0 and ${t.discountKobo} >= 0 and ${t.totalKobo} >= 0`,
    ),
    check('orders_pack_fee_chk', sql`${t.packFeeKobo} = ${t.packCount} * ${t.packUnitFeeKobo}`),
    check(
      'orders_pickup_no_delivery_fee_chk',
      sql`${t.fulfilmentType} = 'delivery' or ${t.deliveryFeeKobo} = 0`,
    ),
    check(
      'orders_discount_cap_chk',
      sql`${t.discountKobo} <= ${t.subtotalKobo} + ${t.packFeeKobo}`,
    ),
    check(
      'orders_total_chk',
      sql`${t.totalKobo} = ${t.subtotalKobo} + ${t.packFeeKobo} + ${t.deliveryFeeKobo} - ${t.discountKobo}`,
    ),
    check(
      'orders_discount_needs_coupon_chk',
      sql`${t.anonymisedAt} is not null or (${t.discountKobo} = 0) = (${t.couponId} is null)`,
    ),
    check(
      'orders_close_reason_chk',
      sql`${t.status} not in ('cancelled','rejected') or ${t.closeReason} is not null`,
    ),
    // Paid statuses have received_at; unpaid ones don't. A cancelled order may be either (an
    // unpaid order is cancelled when its customer deletes their account).
    check(
      'orders_received_at_chk',
      sql`${t.status} = 'cancelled' or (${t.status} in ('awaiting_payment','expired')) = (${t.receivedAt} is null)`,
    ),
    check(
      'orders_accepted_at_chk',
      sql`${t.status} not in ('preparing','ready','out_for_delivery','completed') or ${t.acceptedAt} is not null`,
    ),
    check(
      'orders_ready_at_chk',
      sql`${t.status} not in ('ready','out_for_delivery','completed') or ${t.readyAt} is not null`,
    ),
    check(
      'orders_out_for_delivery_chk',
      sql`${t.outForDeliveryAt} is null or ${t.fulfilmentType} = 'delivery'`,
    ),
    check(
      'orders_delivery_completed_chk',
      sql`${t.status} <> 'completed' or ${t.fulfilmentType} = 'pickup' or ${t.outForDeliveryAt} is not null`,
    ),
    check(
      'orders_completed_at_chk',
      sql`(${t.status} = 'completed') = (${t.completedAt} is not null)`,
    ),
    check(
      'orders_cancelled_at_chk',
      sql`(${t.status} = 'cancelled') = (${t.cancelledAt} is not null)`,
    ),
    check(
      'orders_rejected_at_chk',
      sql`(${t.status} = 'rejected') = (${t.rejectedAt} is not null)`,
    ),
    check('orders_expired_at_chk', sql`(${t.status} = 'expired') = (${t.expiredAt} is not null)`),
    check(
      'orders_anonymised_chk',
      sql`${t.anonymisedAt} is null or (${t.userId} is null and ${t.customerName} is null and ${t.customerPhone} is null and ${t.deliveryStreet} is null and ${t.deliveryDirections} is null and ${t.kitchenNote} is null and ${t.couponId} is null)`,
    ),
    check(
      'orders_daily_number_chk',
      sql`(${t.kitchenDay} is null) = (${t.dailyNumber} is null) and (${t.dailyNumber} is null or ${t.dailyNumber} > 0)`,
    ),
    uniqueIndex('orders_daily_number_key')
      .on(t.kitchenDay, t.dailyNumber)
      .where(sql`${t.dailyNumber} is not null`),
    index('orders_board_idx')
      .on(t.receivedAt)
      .where(sql`${t.status} in ('received','preparing','ready','out_for_delivery')`),
    index('orders_user_history_idx')
      .on(t.userId, t.createdAt.desc())
      .where(sql`${t.userId} is not null`),
    index('orders_awaiting_payment_idx')
      .on(t.createdAt)
      .where(sql`${t.status} = 'awaiting_payment'`),
    index('orders_received_day_idx')
      .on(t.receivedAt)
      .where(sql`${t.receivedAt} is not null`),
  ],
);

/**
 * A copy of each line as it was when the order was placed. The key is (order_id, position): the
 * same dish can sit on several lines, one per plate with its own picks (order_item_options).
 * unit_price_kobo is one plate: the dish plus its picks, so line total = unit price × quantity.
 */
export const orderItems = pgTable(
  'order_items',
  {
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'restrict' }),
    menuItemId: uuid('menu_item_id').notNull(),
    /** 0, 1, 2… in the order the customer listed the items. */
    position: integer('position').notNull(),
    name: text('name').notNull(),
    unitPriceKobo: bigint('unit_price_kobo', { mode: 'number' }).notNull(),
    quantity: integer('quantity').notNull(),
    needsPack: boolean('needs_pack').notNull(),
    /** For the kitchen, about this plate only. */
    note: text('note'),
  },
  (t) => [
    primaryKey({ name: 'order_items_pkey', columns: [t.orderId, t.position] }),
    check('order_items_quantity_chk', sql`${t.quantity} between 1 and 50`),
    check('order_items_position_chk', sql`${t.position} >= 0`),
    check('order_items_price_chk', sql`${t.unitPriceKobo} > 0`),
  ],
);

/**
 * A copy of each pick on a line (Turkey, Dodo) as it was when the order was placed. option_id has
 * no foreign key: the copy stands on its own, whatever later happens to the option. (Unlike
 * order_items.menu_item_id, which has one, from migration 0008; menu items are only archived.)
 */
export const orderItemOptions = pgTable(
  'order_item_options',
  {
    orderId: uuid('order_id').notNull(),
    position: integer('position').notNull(),
    /** 0, 1, 2… in the menu's order of the line's picks. */
    pickPosition: integer('pick_position').notNull(),
    optionId: uuid('option_id').notNull(),
    groupLabel: text('group_label').notNull(),
    name: text('name').notNull(),
    priceKobo: bigint('price_kobo', { mode: 'number' }).notNull(),
  },
  (t) => [
    primaryKey({
      name: 'order_item_options_pkey',
      columns: [t.orderId, t.position, t.pickPosition],
    }),
    foreignKey({
      name: 'order_item_options_line_fk',
      columns: [t.orderId, t.position],
      foreignColumns: [orderItems.orderId, orderItems.position],
    }).onDelete('restrict'),
    check('order_item_options_price_chk', sql`${t.priceKobo} >= 0`),
    check('order_item_options_pick_position_chk', sql`${t.pickPosition} >= 0`),
  ],
);

export const ACTOR_KINDS = ['customer', 'staff', 'system'] as const;

/** Every status change, append-only (a trigger in the migration refuses UPDATE and DELETE). */
export const orderEvents = pgTable(
  'order_events',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'restrict' }),
    fromStatus: text('from_status', { enum: ORDER_STATUSES }),
    toStatus: text('to_status', { enum: ORDER_STATUSES }).notNull(),
    actorKind: text('actor_kind', { enum: ACTOR_KINDS }).notNull(),
    /** The staff member; set only when actor_kind is staff. */
    actorId: uuid('actor_id'),
    actorRole: text('actor_role'),
    reason: text('reason'),
    at: at('at').notNull().defaultNow(),
  },
  (t) => [
    check(
      'order_events_status_chk',
      sql`(${t.fromStatus} is null or ${t.fromStatus} in (${STATUS_LIST})) and ${t.toStatus} in (${STATUS_LIST})`,
    ),
    check('order_events_actor_kind_chk', sql`${t.actorKind} in ('customer','staff','system')`),
    check(
      'order_events_staff_actor_chk',
      sql`(${t.actorKind} = 'staff') = (${t.actorId} is not null)`,
    ),
    check(
      'order_events_reason_chk',
      sql`${t.toStatus} not in ('cancelled','rejected') or ${t.reason} is not null`,
    ),
    index('order_events_order_idx').on(t.orderId, t.id),
  ],
);

/**
 * One row. Every status change increments it inside its transaction, so a kitchen board polling
 * with version N never misses a change. The migration inserts the row.
 * Because it is one row, status changes queue behind each other until the one before commits.
 * That is fine for one kitchen; with several branches, give each branch its own row.
 */
export const orderFeed = pgTable(
  'order_feed',
  {
    id: smallint('id').primaryKey().default(1),
    version: bigint('version', { mode: 'number' }).notNull().default(0),
  },
  (t) => [check('order_feed_singleton_chk', sql`${t.id} = 1`)],
);

export const IDEMPOTENCY_ENDPOINTS = ['create_web_order', 'create_counter_order'] as const;

/**
 * One row per Idempotency-Key, unique per actor: a customer (web orders) or a staff member
 * (counter orders). Kept at least 24 hours: the daily job deletes keys older than that, so one
 * can live up to 48.
 */
export const idempotencyKeys = pgTable(
  'idempotency_keys',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    userId: uuid('user_id'),
    staffId: uuid('staff_id'),
    key: uuid('key').notNull(),
    endpoint: text('endpoint', { enum: IDEMPOTENCY_ENDPOINTS }).notNull(),
    requestHash: text('request_hash').notNull(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    createdAt: at('created_at').notNull().defaultNow(),
  },
  (t) => [
    check(
      'idempotency_keys_endpoint_chk',
      sql`${t.endpoint} in ('create_web_order','create_counter_order')`,
    ),
    check('idempotency_keys_one_actor_chk', sql`(${t.userId} is null) <> (${t.staffId} is null)`),
    check(
      'idempotency_keys_endpoint_actor_chk',
      sql`(${t.endpoint} = 'create_web_order') = (${t.userId} is not null)`,
    ),
    check('idempotency_keys_hash_chk', sql`${t.requestHash} ~ '^[0-9a-f]{64}$'`),
    uniqueIndex('idempotency_keys_user_key')
      .on(t.userId, t.key)
      .where(sql`${t.userId} is not null`),
    uniqueIndex('idempotency_keys_staff_key')
      .on(t.staffId, t.key)
      .where(sql`${t.staffId} is not null`),
    index('idempotency_keys_created_idx').on(t.createdAt),
  ],
);

/**
 * The last call-out number given on each Lagos day. Taking a number increments the day's row, so
 * two orders paid at the same moment get different numbers.
 */
export const orderDayNumbers = pgTable(
  'order_day_numbers',
  {
    day: date('day', { mode: 'string' }).primaryKey(),
    lastNumber: integer('last_number').notNull(),
  },
  (t) => [check('order_day_numbers_positive_chk', sql`${t.lastNumber} > 0`)],
);
