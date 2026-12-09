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
  totalKobo: bigint('total_kobo', { mode: 'number' }).notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
  paymentProvider: text('payment_provider'),
  paymentChannel: text('payment_channel'),
}).existing();
