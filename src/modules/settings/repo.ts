import { and, eq, sql } from 'drizzle-orm';
import type { Executor, Tx } from '../../shared/tx';
import { CLOSED_ALL_WEEK } from './schemas';
import { storeSettings } from './tables';

export type StoreSettingsRow = typeof storeSettings.$inferSelect;

export const getStoreSettings = async (db: Executor): Promise<StoreSettingsRow | undefined> =>
  (await db.select().from(storeSettings).where(eq(storeSettings.id, 1)).limit(1))[0];

type SettingsValues = Omit<typeof storeSettings.$inferInsert, 'id' | 'updatedAt'>;

/**
 * Writes the sample settings when the row is missing or still holds the defaults the migration
 * created (paused, closed every day, no fees). Any other row is left alone, so re-seeding never
 * undoes what staff changed in the app.
 */
export const putSampleSettingsIfUntouched = async (db: Executor, values: SettingsValues) => {
  await db
    .insert(storeSettings)
    .values({ id: 1, ...values })
    .onConflictDoUpdate({
      target: storeSettings.id,
      set: { ...values, updatedAt: sql`now()` },
      setWhere: and(
        eq(storeSettings.orderingPaused, true),
        eq(storeSettings.packUnitFeeKobo, 0),
        eq(storeSettings.deliveryFeeKobo, 0),
        sql`${storeSettings.openingHours} = ${JSON.stringify(CLOSED_ALL_WEEK)}::jsonb`,
      ),
    });
};

/** The settings row, locked until the transaction ends, or undefined if it was never seeded. */
export const lockStoreSettings = async (tx: Tx): Promise<StoreSettingsRow | undefined> =>
  (await tx.select().from(storeSettings).where(eq(storeSettings.id, 1)).for('update'))[0];

export type SettingsChanges = Partial<
  Pick<
    StoreSettingsRow,
    | 'orderingPaused'
    | 'packUnitFeeKobo'
    | 'deliveryFeeKobo'
    | 'openingHours'
    | 'customPlateImageUrl'
  >
>;

export const updateStoreSettingsRow = async (
  tx: Tx,
  changes: SettingsChanges,
): Promise<StoreSettingsRow> =>
  (
    await tx
      .update(storeSettings)
      .set({ ...changes, updatedAt: sql`now()` })
      .where(eq(storeSettings.id, 1))
      .returning()
  )[0]!;
