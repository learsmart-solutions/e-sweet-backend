import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { Executor, Tx } from '../../shared/tx';
import { categories, menuItemOptionGroups, menuItems, menuOptions, optionGroups } from './tables';

export type MenuRow = {
  categoryId: string;
  categorySlug: string;
  categoryName: string;
  categorySortOrder: number;
  itemId: string;
  itemSlug: string;
  name: string;
  description: string;
  priceKobo: number;
  extraPortionPriceKobo: number | null;
  badge: string | null;
  imageUrl: string | null;
  needsPack: boolean;
  soldOutOn: string | null;
};

/**
 * Every item that is not archived, in a category that is not archived, in display order.
 * Checkout must apply the same rule when it decides whether an item can be ordered: the item and
 * its category both not archived (menu_items.archived_at, categories.archived_at), and the item
 * not sold out today in Lagos (sold_out_on).
 */
export const listActiveMenuRows = (db: Executor): Promise<MenuRow[]> =>
  db
    .select({
      categoryId: categories.id,
      categorySlug: categories.slug,
      categoryName: categories.name,
      categorySortOrder: categories.sortOrder,
      itemId: menuItems.id,
      itemSlug: menuItems.slug,
      name: menuItems.name,
      description: menuItems.description,
      priceKobo: menuItems.priceKobo,
      extraPortionPriceKobo: menuItems.extraPortionPriceKobo,
      badge: menuItems.badge,
      imageUrl: menuItems.imageUrl,
      needsPack: menuItems.needsPack,
      soldOutOn: menuItems.soldOutOn,
    })
    .from(menuItems)
    .innerJoin(categories, eq(categories.id, menuItems.categoryId))
    .where(and(isNull(menuItems.archivedAt), isNull(categories.archivedAt)))
    .orderBy(
      asc(categories.sortOrder),
      asc(categories.slug),
      asc(menuItems.sortOrder),
      asc(menuItems.slug),
    );

/** One option of one group attached to one dish; option fields are null for a group with none. */
export type OptionRow = {
  menuItemId: string;
  groupId: string;
  groupSlug: string;
  groupLabel: string;
  minPicks: number;
  maxPicks: number | null;
  optionId: string | null;
  optionName: string | null;
  priceKobo: number | null;
  soldOutOn: string | null;
};

/**
 * The groups attached to each dish and their options, skipping archived groups and archived
 * options, in display order: the dish's own order of groups, then each group's order of options.
 * A group left with no options still comes back once (option fields null). Sold-out options are
 * included; the caller decides what sold out means today. With itemIds, only those dishes'.
 */
export const listActiveOptionRows = async (
  db: Executor,
  itemIds?: readonly string[],
): Promise<OptionRow[]> => {
  if (itemIds?.length === 0) return [];
  return db
    .select({
      menuItemId: menuItemOptionGroups.menuItemId,
      groupId: optionGroups.id,
      groupSlug: optionGroups.slug,
      groupLabel: optionGroups.label,
      minPicks: optionGroups.minPicks,
      maxPicks: optionGroups.maxPicks,
      optionId: menuOptions.id,
      optionName: menuOptions.name,
      priceKobo: menuOptions.priceKobo,
      soldOutOn: menuOptions.soldOutOn,
    })
    .from(menuItemOptionGroups)
    .innerJoin(optionGroups, eq(optionGroups.id, menuItemOptionGroups.groupId))
    .leftJoin(
      menuOptions,
      and(eq(menuOptions.groupId, optionGroups.id), isNull(menuOptions.archivedAt)),
    )
    .where(
      and(
        isNull(optionGroups.archivedAt),
        itemIds ? inArray(menuItemOptionGroups.menuItemId, [...itemIds]) : undefined,
      ),
    )
    .orderBy(
      asc(menuItemOptionGroups.menuItemId),
      asc(menuItemOptionGroups.sortOrder),
      asc(optionGroups.slug),
      asc(menuOptions.sortOrder),
      asc(menuOptions.slug),
    );
};

export type CategorySeed = { slug: string; name: string; sortOrder: number };
export type ItemSeed = {
  slug: string;
  categorySlug: string;
  name: string;
  description: string;
  priceKobo: number;
  badge: string | null;
  imageUrl: string | null;
  sortOrder: number;
  needsPack: boolean;
};

/** Insert or update categories by slug. Used by the seed; safe to run twice. */
export const upsertCategories = async (db: Executor, rows: readonly CategorySeed[]) => {
  if (rows.length === 0) return;
  await db
    .insert(categories)
    .values([...rows])
    .onConflictDoUpdate({
      target: categories.slug,
      set: {
        name: sql`excluded.name`,
        sortOrder: sql`excluded.sort_order`,
        updatedAt: sql`now()`,
      },
    });
};

/**
 * Insert or update items by slug. Leaves soldOutOn and archivedAt alone, so re-seeding never
 * undoes what staff did in the app.
 */
export const upsertItems = async (db: Executor, rows: readonly ItemSeed[]) => {
  const bySlug = new Map(
    (await db.select({ id: categories.id, slug: categories.slug }).from(categories)).map((c) => [
      c.slug,
      c.id,
    ]),
  );
  const values = rows.map(({ categorySlug, ...item }) => {
    const categoryId = bySlug.get(categorySlug);
    if (!categoryId) throw new Error(`Unknown category slug: ${categorySlug}`);
    return { ...item, categoryId };
  });
  if (values.length === 0) return;
  await db
    .insert(menuItems)
    .values(values)
    .onConflictDoUpdate({
      target: menuItems.slug,
      set: {
        categoryId: sql`excluded.category_id`,
        name: sql`excluded.name`,
        description: sql`excluded.description`,
        priceKobo: sql`excluded.price_kobo`,
        badge: sql`excluded.badge`,
        imageUrl: sql`excluded.image_url`,
        sortOrder: sql`excluded.sort_order`,
        needsPack: sql`excluded.needs_pack`,
        updatedAt: sql`now()`,
      },
    });
};

export type PricingRow = {
  id: string;
  name: string;
  priceKobo: number;
  extraPortionPriceKobo: number | null;
  needsPack: boolean;
  soldOutOn: string | null;
  listed: boolean;
};

/**
 * The items with these ids, for pricing. listed is false when the item or its category is
 * archived (the same rule as the public menu). Ids not on the menu are simply absent.
 */
export const listPricingRows = async (
  db: Executor,
  ids: readonly string[],
): Promise<PricingRow[]> =>
  ids.length === 0
    ? []
    : db
        .select({
          id: menuItems.id,
          name: menuItems.name,
          priceKobo: menuItems.priceKobo,
          extraPortionPriceKobo: menuItems.extraPortionPriceKobo,
          needsPack: menuItems.needsPack,
          soldOutOn: menuItems.soldOutOn,
          listed: sql<boolean>`(${menuItems.archivedAt} is null and ${categories.archivedAt} is null)`,
        })
        .from(menuItems)
        .innerJoin(categories, eq(categories.id, menuItems.categoryId))
        .where(inArray(menuItems.id, [...ids]));

// Admin reads and writes. Writes take a Tx: they run only inside the service's transaction.

export type CategoryRow = typeof categories.$inferSelect;
export type MenuItemRow = typeof menuItems.$inferSelect;
export type NewCategoryRow = Pick<typeof categories.$inferInsert, 'slug' | 'name' | 'sortOrder'>;
export type CategoryChanges = Partial<Pick<CategoryRow, 'name' | 'sortOrder' | 'archivedAt'>>;
export type NewMenuItemRow = Omit<
  typeof menuItems.$inferInsert,
  'id' | 'soldOutOn' | 'archivedAt' | 'createdAt' | 'updatedAt'
>;
export type MenuItemChanges = Partial<Omit<NewMenuItemRow, 'slug'>> &
  Partial<Pick<MenuItemRow, 'soldOutOn' | 'archivedAt'>>;

/** Every category and item, archived ones included, in display order. */
export const listAllForAdmin = async (db: Executor) => ({
  categories: await db
    .select()
    .from(categories)
    .orderBy(asc(categories.sortOrder), asc(categories.slug)),
  items: await db.select().from(menuItems).orderBy(asc(menuItems.sortOrder), asc(menuItems.slug)),
});

/** The category, locked until the transaction ends, or undefined. */
export const lockCategory = async (tx: Tx, id: string): Promise<CategoryRow | undefined> =>
  (await tx.select().from(categories).where(eq(categories.id, id)).for('update'))[0];

export const insertCategory = async (tx: Tx, row: NewCategoryRow): Promise<CategoryRow> =>
  (await tx.insert(categories).values(row).returning())[0]!;

export const updateCategory = async (
  tx: Tx,
  id: string,
  changes: CategoryChanges,
): Promise<CategoryRow> =>
  (
    await tx
      .update(categories)
      .set({ ...changes, updatedAt: sql`now()` })
      .where(eq(categories.id, id))
      .returning()
  )[0]!;

/** The item, locked until the transaction ends, or undefined. */
export const lockMenuItem = async (tx: Tx, id: string): Promise<MenuItemRow | undefined> =>
  (await tx.select().from(menuItems).where(eq(menuItems.id, id)).for('update'))[0];

export const insertMenuItem = async (tx: Tx, row: NewMenuItemRow): Promise<MenuItemRow> =>
  (await tx.insert(menuItems).values(row).returning())[0]!;

export const updateMenuItemRow = async (
  tx: Tx,
  id: string,
  changes: MenuItemChanges,
): Promise<MenuItemRow> =>
  (
    await tx
      .update(menuItems)
      .set({ ...changes, updatedAt: sql`now()` })
      .where(eq(menuItems.id, id))
      .returning()
  )[0]!;

// Admin: plate options.

export type OptionGroupRow = typeof optionGroups.$inferSelect;
export type MenuOptionRow = typeof menuOptions.$inferSelect;
export type OptionGroupLinkRow = typeof menuItemOptionGroups.$inferSelect;
export type NewOptionGroupRow = Pick<
  typeof optionGroups.$inferInsert,
  'slug' | 'label' | 'minPicks' | 'maxPicks'
>;
export type OptionGroupChanges = Partial<
  Pick<OptionGroupRow, 'label' | 'minPicks' | 'maxPicks' | 'archivedAt'>
>;
export type NewMenuOptionRow = Pick<
  typeof menuOptions.$inferInsert,
  'groupId' | 'slug' | 'name' | 'priceKobo' | 'sortOrder'
>;
export type MenuOptionChanges = Partial<
  Pick<MenuOptionRow, 'name' | 'priceKobo' | 'sortOrder' | 'soldOutOn' | 'archivedAt'>
>;

/** Groups (all, or the given ones) with every option and dish link, archived ones included. */
export const listOptionGroupsForAdmin = async (db: Executor, groupIds?: readonly string[]) => {
  if (groupIds?.length === 0) return { groups: [], options: [], links: [] };
  const only = <T extends typeof optionGroups.id | typeof menuOptions.groupId>(column: T) =>
    groupIds ? inArray(column, [...groupIds]) : undefined;
  return {
    groups: await db
      .select()
      .from(optionGroups)
      .where(only(optionGroups.id))
      .orderBy(asc(optionGroups.slug)),
    options: await db
      .select()
      .from(menuOptions)
      .where(only(menuOptions.groupId))
      .orderBy(asc(menuOptions.groupId), asc(menuOptions.sortOrder), asc(menuOptions.slug)),
    links: await db
      .select()
      .from(menuItemOptionGroups)
      .where(groupIds ? inArray(menuItemOptionGroups.groupId, [...groupIds]) : undefined)
      .orderBy(asc(menuItemOptionGroups.groupId), asc(menuItemOptionGroups.menuItemId)),
  };
};

/** The group, locked until the transaction ends, or undefined. */
export const lockOptionGroup = async (tx: Tx, id: string): Promise<OptionGroupRow | undefined> =>
  (await tx.select().from(optionGroups).where(eq(optionGroups.id, id)).for('update'))[0];

/** These groups, share-locked so none is archived until the transaction ends. */
export const shareLockOptionGroups = (tx: Tx, ids: readonly string[]): Promise<OptionGroupRow[]> =>
  ids.length === 0
    ? Promise.resolve([])
    : tx
        .select()
        .from(optionGroups)
        .where(inArray(optionGroups.id, [...ids]))
        .for('share');

export const insertOptionGroup = async (tx: Tx, row: NewOptionGroupRow): Promise<OptionGroupRow> =>
  (await tx.insert(optionGroups).values(row).returning())[0]!;

export const updateOptionGroupRow = async (
  tx: Tx,
  id: string,
  changes: OptionGroupChanges,
): Promise<OptionGroupRow> =>
  (
    await tx
      .update(optionGroups)
      .set({ ...changes, updatedAt: sql`now()` })
      .where(eq(optionGroups.id, id))
      .returning()
  )[0]!;

/** The option, locked until the transaction ends, or undefined. */
export const lockMenuOption = async (tx: Tx, id: string): Promise<MenuOptionRow | undefined> =>
  (await tx.select().from(menuOptions).where(eq(menuOptions.id, id)).for('update'))[0];

export const insertMenuOption = async (tx: Tx, row: NewMenuOptionRow): Promise<MenuOptionRow> =>
  (await tx.insert(menuOptions).values(row).returning())[0]!;

export const updateMenuOptionRow = async (
  tx: Tx,
  id: string,
  changes: MenuOptionChanges,
): Promise<MenuOptionRow> =>
  (
    await tx
      .update(menuOptions)
      .set({ ...changes, updatedAt: sql`now()` })
      .where(eq(menuOptions.id, id))
      .returning()
  )[0]!;

/** The groups a dish offers, in its order. */
export const listItemGroupIds = async (db: Executor, menuItemId: string): Promise<string[]> =>
  (
    await db
      .select({ groupId: menuItemOptionGroups.groupId })
      .from(menuItemOptionGroups)
      .where(eq(menuItemOptionGroups.menuItemId, menuItemId))
      .orderBy(asc(menuItemOptionGroups.sortOrder), asc(menuItemOptionGroups.groupId))
  ).map((row) => row.groupId);

/** Replaces the dish's groups with these, in this order. */
export const replaceItemGroups = async (
  tx: Tx,
  menuItemId: string,
  groupIds: readonly string[],
): Promise<void> => {
  await tx.delete(menuItemOptionGroups).where(eq(menuItemOptionGroups.menuItemId, menuItemId));
  if (groupIds.length === 0) return;
  await tx
    .insert(menuItemOptionGroups)
    .values(groupIds.map((groupId, sortOrder) => ({ menuItemId, groupId, sortOrder })));
};

/** Whether any dish offers this group (an archived dish too: it can be restored). */
export const groupIsOnADish = async (db: Executor, groupId: string): Promise<boolean> =>
  (
    await db
      .select({ groupId: menuItemOptionGroups.groupId })
      .from(menuItemOptionGroups)
      .where(eq(menuItemOptionGroups.groupId, groupId))
      .limit(1)
  ).length > 0;

/** How many live (not archived) options each of these groups has; groups with none are missing. */
export const countLiveOptions = async (
  db: Executor,
  groupIds: readonly string[],
): Promise<Map<string, number>> => {
  if (groupIds.length === 0) return new Map();
  const rows = await db
    .select({ groupId: menuOptions.groupId, n: sql<number>`count(*)::int` })
    .from(menuOptions)
    .where(and(inArray(menuOptions.groupId, [...groupIds]), isNull(menuOptions.archivedAt)))
    .groupBy(menuOptions.groupId);
  return new Map(rows.map((row) => [row.groupId, row.n]));
};

export const findOptionGroupBySlug = async (
  db: Executor,
  slug: string,
): Promise<OptionGroupRow | undefined> =>
  (await db.select().from(optionGroups).where(eq(optionGroups.slug, slug)).limit(1))[0];

export const findMenuOptionBySlug = async (
  db: Executor,
  groupId: string,
  slug: string,
): Promise<MenuOptionRow | undefined> =>
  (
    await db
      .select()
      .from(menuOptions)
      .where(and(eq(menuOptions.groupId, groupId), eq(menuOptions.slug, slug)))
      .limit(1)
  )[0];

/** Whether another live option in the group has this name (trimmed, any case). */
export const liveOptionNamed = async (
  db: Executor,
  groupId: string,
  name: string,
  exceptId?: string,
): Promise<boolean> =>
  (
    await db
      .select({ id: menuOptions.id })
      .from(menuOptions)
      .where(
        and(
          eq(menuOptions.groupId, groupId),
          isNull(menuOptions.archivedAt),
          sql`lower(btrim(${menuOptions.name})) = lower(btrim(${name}))`,
          exceptId === undefined ? undefined : sql`${menuOptions.id} <> ${exceptId}`,
        ),
      )
      .limit(1)
  ).length === 1;
