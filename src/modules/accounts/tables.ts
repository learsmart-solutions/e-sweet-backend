import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

/**
 * A customer's saved delivery addresses. At most one default per customer (the partial unique
 * index). user_id references users(id) ON DELETE CASCADE, added in a SQL migration so this module
 * does not import identity's tables. The address routes come after launch; orders copy the address
 * they are sent, so an order never depends on this table.
 */
export const addresses = pgTable(
  'addresses',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    label: text('label').notNull(),
    street: text('street').notNull(),
    area: text('area').notNull(),
    state: text('state').notNull(),
    directions: text('directions'),
    isDefault: boolean('is_default').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check('addresses_label_len_chk', sql`char_length(${table.label}) between 1 and 30`),
    check('addresses_street_len_chk', sql`char_length(${table.street}) between 1 and 200`),
    check('addresses_area_len_chk', sql`char_length(${table.area}) between 1 and 100`),
    check('addresses_state_len_chk', sql`char_length(${table.state}) between 1 and 50`),
    check(
      'addresses_directions_len_chk',
      sql`${table.directions} is null or char_length(${table.directions}) <= 300`,
    ),
    uniqueIndex('addresses_one_default_key')
      .on(table.userId)
      .where(sql`${table.isDefault}`),
    index('addresses_user_idx').on(table.userId, table.createdAt),
  ],
);
