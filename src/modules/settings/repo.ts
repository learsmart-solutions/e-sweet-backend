import { eq } from 'drizzle-orm';
import type { Executor } from '../../shared/tx';
import { storeSettings } from './tables';

export type StoreSettingsRow = typeof storeSettings.$inferSelect;

export const getStoreSettings = async (db: Executor): Promise<StoreSettingsRow | undefined> =>
  (await db.select().from(storeSettings).where(eq(storeSettings.id, 1)).limit(1))[0];

type SettingsValues = Omit<typeof storeSettings.$inferInsert, 'id' | 'updatedAt'>;

/**
 * Creates the single row if it is missing and leaves an existing one alone, so re-seeding never
 * undoes what staff changed in the app (paused, fees, hours).
 */
export const insertStoreSettingsIfMissing = async (db: Executor, values: SettingsValues) => {
  await db
    .insert(storeSettings)
    .values({ id: 1, ...values })
    .onConflictDoNothing({ target: storeSettings.id });
};
