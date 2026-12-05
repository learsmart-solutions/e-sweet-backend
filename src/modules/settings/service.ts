import { AppError } from '../../shared/errors';
import { lagosWeekdayAndMinutes, type Clock } from '../../shared/time';
import type { Executor } from '../../shared/tx';
import { getStoreSettings, insertStoreSettingsIfMissing } from './repo';
import { OpeningHoursSchema, timeToMinutes, type OpeningHours, type Store } from './schemas';

/** Open from the opening minute (inclusive) to the closing minute (exclusive). */
export const isWithinHours = (hours: OpeningHours, instant: Date): boolean => {
  const { weekday, minutes } = lagosWeekdayAndMinutes(instant);
  const today = hours[weekday];
  return (
    today !== null && minutes >= timeToMinutes(today.open) && minutes < timeToMinutes(today.close)
  );
};

export const getStore = async (db: Executor, clock: Clock): Promise<Store> => {
  const row = await getStoreSettings(db);
  // Not seeded or deleted: a setup error, not something the client can fix.
  if (!row) throw new AppError('INTERNAL_ERROR');
  const hours = OpeningHoursSchema.parse(row.openingHours);
  const now = clock.now();
  return {
    open: !row.orderingPaused && isWithinHours(hours, now),
    paused: row.orderingPaused,
    packUnitFeeKobo: row.packUnitFeeKobo,
    deliveryFeeKobo: row.deliveryFeeKobo,
    timezone: 'Africa/Lagos',
    todayHours: hours[lagosWeekdayAndMinutes(now).weekday],
  };
};

/** Creates the single settings row if missing; never overwrites it. Used by db/seed only. */
export const seedStoreSettings = async (
  db: Executor,
  data: {
    packUnitFeeKobo: number;
    deliveryFeeKobo: number;
    openingHours: OpeningHours;
  },
): Promise<void> => {
  await insertStoreSettingsIfMissing(db, {
    ...data,
    openingHours: OpeningHoursSchema.parse(data.openingHours),
    orderingPaused: false,
    timezone: 'Africa/Lagos',
  });
};
