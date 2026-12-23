import {
  bigint,
  boolean,
  check,
  date,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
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
    // What one portion costs when it is served on another dish's plate (counter orders). Null: the
    // same as the dish's own price.
    extraPortionPriceKobo: bigint('extra_portion_price_kobo', { mode: 'number' }),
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
    check('menu_items_extra_portion_price_nonneg', sql`${table.extraPortionPriceKobo} >= 0`),
    index('menu_items_active_idx')
      .on(table.categoryId, table.sortOrder)
      .where(sql`${table.archivedAt} is null`),
  ],
);

/**
 * A choice a dish offers, such as Protein (pick 1) or Sides (up to 3). Defined once and attached
 * to any number of dishes, so an option sold out or repriced changes everywhere at once.
 */
export const optionGroups = pgTable(
  'option_groups',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    // Stable key for the seed (e.g. 'protein'); never changes once chosen.
    slug: text('slug').notNull().unique('option_groups_slug_key'),
    label: text('label').notNull(),
    minPicks: integer('min_picks').notNull().default(0),
    // Null: no limit.
    maxPicks: integer('max_picks'),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check('option_groups_min_picks_chk', sql`${table.minPicks} >= 0`),
    check(
      'option_groups_max_picks_chk',
      sql`${table.maxPicks} is null or (${table.maxPicks} >= 1 and ${table.maxPicks} >= ${table.minPicks})`,
    ),
  ],
);

/** One choice in a group (Turkey, Dodo), and what it adds to the dish's price. */
export const menuOptions = pgTable(
  'menu_options',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    groupId: uuid('group_id')
      .notNull()
      .references(() => optionGroups.id),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    // Integer kobo added to the dish's price; 0 for the default choice.
    priceKobo: bigint('price_kobo', { mode: 'number' }).notNull(),
    sortOrder: integer('sort_order').notNull().default(0),
    // Same rule as menu items: sold out for this Lagos day only.
    soldOutOn: date('sold_out_on', { mode: 'string' }),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique('menu_options_group_slug_key').on(table.groupId, table.slug),
    check('menu_options_price_kobo_nonneg', sql`${table.priceKobo} >= 0`),
  ],
);

/** Which dishes offer which groups, and in what order the dish shows them. */
export const menuItemOptionGroups = pgTable(
  'menu_item_option_groups',
  {
    menuItemId: uuid('menu_item_id')
      .notNull()
      .references(() => menuItems.id, { onDelete: 'cascade' }),
    groupId: uuid('group_id')
      .notNull()
      .references(() => optionGroups.id, { onDelete: 'cascade' }),
    sortOrder: integer('sort_order').notNull().default(0),
  },
  (table) => [
    primaryKey({
      name: 'menu_item_option_groups_pkey',
      columns: [table.menuItemId, table.groupId],
    }),
    index('menu_item_option_groups_group_idx').on(table.groupId),
  ],
);
