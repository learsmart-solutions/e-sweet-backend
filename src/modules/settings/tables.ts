import {
  bigint,
  boolean,
  check,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

/**
 * Exactly one row, id = 1. Staff edit it from the app; there is never a second row. A migration
 * creates it paused and closed every day, so a new environment starts closed rather than broken.
 * Hours are always Lagos time (Africa/Lagos has no daylight saving).
 */
export const storeSettings = pgTable(
  'store_settings',
  {
    id: integer('id').primaryKey().default(1),
    orderingPaused: boolean('ordering_paused').notNull().default(true),
    // Fee per pack (kobo). Orders copy it when placed.
    packUnitFeeKobo: bigint('pack_unit_fee_kobo', { mode: 'number' }).notNull().default(0),
    deliveryFeeKobo: bigint('delivery_fee_kobo', { mode: 'number' }).notNull().default(0),
    // { mon: { open: "10:00", close: "21:00" } | null, tue: ..., ... } in Lagos time; null = closed.
    // Validated with Zod (OpeningHoursSchema) wherever it is read or written.
    openingHours: jsonb('opening_hours').notNull(),
    // The photo for "Build your own plate", which isn't a menu item. Null: the site picks one.
    customPlateImageUrl: text('custom_plate_image_url'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check('store_settings_single_row', sql`${table.id} = 1`),
    check(
      'store_settings_fees_nonneg',
      sql`${table.packUnitFeeKobo} >= 0 and ${table.deliveryFeeKobo} >= 0`,
    ),
  ],
);
