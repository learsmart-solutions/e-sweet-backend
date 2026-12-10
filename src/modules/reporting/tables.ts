import { bigint, pgView, text, timestamp, uuid } from 'drizzle-orm/pg-core';

/**
 * Paid orders with the payment that paid them: a read-only view (migration 0014) over the orders
 * and payments tables, so reporting never touches another module's tables.
 */
export const reportPaidOrders = pgView('report_paid_orders', {
  orderId: uuid('order_id').notNull(),
  source: text('source').notNull(),
  fulfilmentType: text('fulfilment_type').notNull(),
  status: text('status').notNull(),
  subtotalKobo: bigint('subtotal_kobo', { mode: 'number' }).notNull(),
  packFeeKobo: bigint('pack_fee_kobo', { mode: 'number' }).notNull(),
  deliveryFeeKobo: bigint('delivery_fee_kobo', { mode: 'number' }).notNull(),
  discountKobo: bigint('discount_kobo', { mode: 'number' }).notNull(),
  totalKobo: bigint('total_kobo', { mode: 'number' }).notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
  paymentProvider: text('payment_provider'),
  paymentChannel: text('payment_channel'),
  /** What that payment brought in: for a counter transfer, more than the total if overpaid. */
  paymentAmountKobo: bigint('payment_amount_kobo', { mode: 'number' }),
}).existing();
