import { lagosDate, type Clock } from '../../shared/time';
import type { Executor } from '../../shared/tx';
import type { Menu } from './schemas';
import {
  listActiveMenuRows,
  upsertCategories,
  upsertItems,
  type CategorySeed,
  type ItemSeed,
  type MenuRow,
} from './repo';

/**
 * Groups rows (already in display order) into categories. An item is sold out today only when
 * its date is today in Lagos; yesterday's date means it is available again. Categories with no
 * active items are left out.
 */
export const buildMenu = (rows: readonly MenuRow[], today: string): Menu => {
  const categories: Menu['categories'] = [];
  for (const row of rows) {
    let category = categories.at(-1);
    if (category?.id !== row.categoryId) {
      category = { id: row.categoryId, slug: row.categorySlug, name: row.categoryName, items: [] };
      categories.push(category);
    }
    category.items.push({
      id: row.itemId,
      slug: row.itemSlug,
      name: row.name,
      description: row.description,
      priceKobo: row.priceKobo,
      badge: row.badge,
      category: row.categoryName,
      image: row.imageUrl,
      soldOutToday: row.soldOutOn === today,
    });
  }
  return { categories };
};

export const getMenu = async (db: Executor, clock: Clock): Promise<Menu> =>
  buildMenu(await listActiveMenuRows(db), lagosDate(clock.now()));

/** Loads sample or launch menu data. Safe to run twice (upserts on slug). Used by db/seed only. */
export const seedCatalog = async (
  db: Executor,
  data: { categories: readonly CategorySeed[]; items: readonly ItemSeed[] },
): Promise<void> => {
  await upsertCategories(db, data.categories);
  await upsertItems(db, data.items);
};
