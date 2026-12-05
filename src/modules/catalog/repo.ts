import { asc, eq, isNull, sql } from 'drizzle-orm';
import type { Executor } from '../../shared/tx';
import { categories, menuItems } from './tables';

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
  badge: string | null;
  imageUrl: string | null;
  soldOutOn: string | null;
};

/** Every item that is not archived, with its category, in display order. */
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
      badge: menuItems.badge,
      imageUrl: menuItems.imageUrl,
      soldOutOn: menuItems.soldOutOn,
    })
    .from(menuItems)
    .innerJoin(categories, eq(categories.id, menuItems.categoryId))
    .where(isNull(menuItems.archivedAt))
    .orderBy(
      asc(categories.sortOrder),
      asc(categories.slug),
      asc(menuItems.sortOrder),
      asc(menuItems.slug),
    );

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
        updatedAt: sql`now()`,
      },
    });
};
