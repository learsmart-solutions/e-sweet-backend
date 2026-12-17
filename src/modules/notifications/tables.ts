import { sql } from 'drizzle-orm';
import { check, index, integer, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

export const NOTIFICATION_KINDS = [
  'order_confirmed',
  'order_ready_for_pickup',
  'order_out_for_delivery',
  'payment_needs_attention',
  'owner_daily_report',
] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

export const NOTIFICATION_STATUSES = ['pending', 'sending', 'sent', 'skipped', 'failed'] as const;
export type NotificationStatus = (typeof NOTIFICATION_STATUSES)[number];

const at = (name: string) => timestamp(name, { withTimezone: true });

/**
 * Emails waiting to be sent, written in the same transaction as the change they report. The
 * recipient is resolved when sending (a customer's address is never copied here); the payload holds
 * no personal data. dedupe_key makes one email per event however often the event is recorded.
 */
export const notificationOutbox = pgTable(
  'notification_outbox',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    kind: text('kind', { enum: NOTIFICATION_KINDS }).notNull(),
    dedupeKey: text('dedupe_key').notNull().unique('notification_outbox_dedupe_key'),
    /** The customer to email; null for messages to the business (support). */
    userId: uuid('user_id'),
    payload: jsonb('payload').$type<Record<string, string | number | null>>().notNull(),
    status: text('status', { enum: NOTIFICATION_STATUSES }).notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: at('next_attempt_at').notNull().defaultNow(),
    /** While sending: another run may take the row over after this. */
    lockedUntil: at('locked_until'),
    lastErrorCode: text('last_error_code'),
    createdAt: at('created_at').notNull().defaultNow(),
    sentAt: at('sent_at'),
  },
  (t) => [
    check(
      'notification_outbox_kind_chk',
      sql`${t.kind} in ('order_confirmed','order_ready_for_pickup','order_out_for_delivery','payment_needs_attention','owner_daily_report')`,
    ),
    check(
      'notification_outbox_status_chk',
      sql`${t.status} in ('pending','sending','sent','skipped','failed')`,
    ),
    check('notification_outbox_attempts_chk', sql`${t.attempts} >= 0`),
    check(
      'notification_outbox_recipient_chk',
      sql`(${t.kind} in ('payment_needs_attention','owner_daily_report')) = (${t.userId} is null)`,
    ),
    index('notification_outbox_due_idx')
      .on(t.nextAttemptAt)
      .where(sql`${t.status} in ('pending','sending')`),
  ],
);
