import {
  bigint,
  boolean,
  check,
  date,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

export const categories = pgTable('categories', {
  id: uuid('id').primaryKey().defaultRandom(),
  // Stable, human-readable key. The seed upserts on it, so it never changes once chosen.
  slug: text('slug').notNull().unique('categories_slug_key'),
  name: text('name').notNull(),
  sortOrder: integer('sort_order').notNull().default(0),
  // Archived categories, and every item in them, are hidden from the public menu.
  archivedAt: timestamp('archived_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const menuItems = pgTable(
  'menu_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    slug: text('slug').notNull().unique('menu_items_slug_key'),
    categoryId: uuid('category_id')
      .notNull()
      .references(() => categories.id),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    // Integer kobo (₦1,500 = 150000). Only shared/money.ts does arithmetic on it.
    priceKobo: bigint('price_kobo', { mode: 'number' }).notNull(),
    badge: text('badge'),
    imageUrl: text('image_url'),
    // Food goes in a take-away pack (one per unit ordered, at the store's pack fee); drinks don't.
    needsPack: boolean('needs_pack').notNull().default(true),
    sortOrder: integer('sort_order').notNull().default(0),
    // Sold out for this Lagos calendar day only; it expires by itself at Lagos midnight.
    soldOutOn: date('sold_out_on', { mode: 'string' }),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('menu_items_category_idx').on(table.categoryId),
    check('menu_items_price_kobo_nonneg', sql`${table.priceKobo} >= 0`),
    index('menu_items_active_idx')
      .on(table.categoryId, table.sortOrder)
      .where(sql`${table.archivedAt} is null`),
  ],
);
