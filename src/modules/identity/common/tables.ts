import { integer, pgTable, primaryKey, text, timestamp } from 'drizzle-orm/pg-core';

/**
 * Fixed-window counters, shared by staff and customers: failed staff sign-ins, and customer
 * code waits, hourly caps and code tries. key is an HMAC-SHA-256
 * keyed with the auth secret, never the raw email or IP. Old windows are overwritten on the next
 * failure.
 */
export const authRateLimits = pgTable(
  'auth_rate_limits',
  {
    bucket: text('bucket').notNull(),
    key: text('key').notNull(),
    windowStartedAt: timestamp('window_started_at', { withTimezone: true }).notNull(),
    count: integer('count').notNull(),
  },
  (table) => [primaryKey({ name: 'auth_rate_limits_pkey', columns: [table.bucket, table.key] })],
);
