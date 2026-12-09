import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

// The link to orders is added in a SQL migration, so this module never imports orders' tables.
// Every amount is integer kobo. Follows docs/schema/schema_full.sql (payments, webhook_events);
// the counter-only columns (who confirmed, payer name) come with counter payments.

export const PAYMENT_PROVIDERS = ['paystack', 'manual'] as const;
export type PaymentProvider = (typeof PAYMENT_PROVIDERS)[number];

/** How counter money arrives; cash change goes back to the customer, so only the total is kept. */
export const MANUAL_CHANNELS = ['bank_transfer', 'card', 'cash'] as const;
export type ManualChannel = (typeof MANUAL_CHANNELS)[number];

export const PAYMENT_STATUSES = ['pending', 'succeeded', 'failed', 'abandoned'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

const at = (name: string) => timestamp(name, { withTimezone: true });
const kobo = (name: string) => bigint(name, { mode: 'number' });

export const payments = pgTable(
  'payments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id').notNull(),
    provider: text('provider', { enum: PAYMENT_PROVIDERS }).notNull(),
    /** Ours for Paystack (made before Initialize is called); unique per provider. */
    reference: text('reference').notNull(),
    status: text('status', { enum: PAYMENT_STATUSES }).notNull().default('pending'),
    /** What we asked for: the order total when the attempt started. */
    amountKobo: kobo('amount_kobo').notNull(),
    currency: text('currency').notNull().default('NGN'),
    /** From Verify once paid: card, bank, bank_transfer, ussd, … */
    channel: text('channel'),
    feesKobo: kobo('fees_kobo'),
    /** Paystack's authorization_url, saved after Initialize answers. */
    checkoutUrl: text('checkout_url'),
    gatewayResponse: text('gateway_response'),
    /** Counter payments: the staff member who saw the money arrive, and the payer's name if given. */
    confirmedByStaffId: uuid('confirmed_by_staff_id'),
    payerName: text('payer_name'),
    createdAt: at('created_at').notNull().defaultNow(),
    paidAt: at('paid_at'),
    updatedAt: at('updated_at').notNull().defaultNow(),
  },
  (t) => [
    check('payments_provider_chk', sql`${t.provider} in ('paystack','manual')`),
    unique('payments_provider_reference_key').on(t.provider, t.reference),
    check(
      'payments_reference_chars_chk',
      sql`${t.provider} <> 'paystack' or ${t.reference} ~ '^[A-Za-z0-9.=-]{1,100}$'`,
    ),
    check('payments_status_chk', sql`${t.status} in ('pending','succeeded','failed','abandoned')`),
    check(
      'payments_amount_chk',
      sql`${t.amountKobo} > 0 and (${t.feesKobo} is null or ${t.feesKobo} >= 0)`,
    ),
    check('payments_currency_chk', sql`${t.currency} = 'NGN'`),
    check('payments_paid_at_chk', sql`(${t.status} = 'succeeded') = (${t.paidAt} is not null)`),
    check(
      'payments_succeeded_channel_chk',
      sql`${t.status} <> 'succeeded' or ${t.channel} is not null`,
    ),
    // One live attempt per order: a double tap finds it instead of starting a second.
    check(
      'payments_manual_chk',
      sql`${t.provider} <> 'manual' or (${t.status} = 'succeeded' and ${t.confirmedByStaffId} is not null and ${t.channel} in ('bank_transfer','card','cash'))`,
    ),
    check(
      'payments_payer_name_len_chk',
      sql`${t.payerName} is null or char_length(${t.payerName}) between 1 and 100`,
    ),
    index('payments_manual_paid_idx')
      .on(t.paidAt)
      .where(sql`${t.provider} = 'manual'`),
    uniqueIndex('payments_one_pending_per_order_key')
      .on(t.orderId)
      .where(sql`${t.status} = 'pending'`),
    index('payments_order_idx').on(t.orderId),
    index('payments_pending_idx')
      .on(t.createdAt)
      .where(sql`${t.status} = 'pending'`),
  ],
);

/**
 * Paystack webhooks we accepted (signature checked), one row per event and reference however
 * often Paystack sends it. Only what we need is kept: the body holds the customer's email and
 * card details.
 */
export const webhookEvents = pgTable(
  'webhook_events',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    provider: text('provider').notNull(),
    eventType: text('event_type').notNull(),
    /** The transaction reference the event is about. */
    resourceRef: text('resource_ref').notNull(),
    /** As the webhook stated them; Verify decides, these are for investigating. */
    amountKobo: kobo('amount_kobo'),
    currency: text('currency'),
    receivedAt: at('received_at').notNull().defaultNow(),
    processedAt: at('processed_at'),
    attempts: integer('attempts').notNull().default(0),
    /** Why processing did not pay the order: UNKNOWN_REFERENCE, AMOUNT_MISMATCH, … */
    lastErrorCode: text('last_error_code'),
  },
  (t) => [
    check('webhook_events_provider_chk', sql`${t.provider} = 'paystack'`),
    unique('webhook_events_key').on(t.provider, t.eventType, t.resourceRef),
    check('webhook_events_attempts_chk', sql`${t.attempts} >= 0`),
    index('webhook_events_unprocessed_idx')
      .on(t.receivedAt)
      .where(sql`${t.processedAt} is null`),
  ],
);
