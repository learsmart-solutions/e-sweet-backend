import { seedCatalog } from '../../src/modules/catalog';
import { seedStoreSettings } from '../../src/modules/settings';
import type { Db } from '../../src/shared/db';
import { withTx } from '../../src/shared/tx';
import { categories, menuItems, storeSettings } from './data';

/** Loads the sample menu and store settings in one transaction. Safe to run twice. */
export const runSeed = async (db: Db) => {
  await withTx(db, async (tx) => {
    await seedCatalog(tx, { categories, items: menuItems });
    await seedStoreSettings(tx, storeSettings);
  });
  return { categories: categories.length, items: menuItems.length };
};
