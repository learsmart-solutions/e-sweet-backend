import { AppError } from '../../shared/errors';
import { lagosWeekdayAndMinutes, type Clock } from '../../shared/time';
import type { Executor } from '../../shared/tx';
import { getStoreSettings, putSampleSettingsIfUntouched } from './repo';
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
  // The migration creates the row, so it is missing only if someone deleted it: a setup error.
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

/**
 * Puts sample settings on a new environment (row missing or still at the migration's closed
 * defaults); never overwrites settings staff have changed. Used by db/seed only.
 */
export const seedStoreSettings = async (
  db: Executor,
  data: {
    packUnitFeeKobo: number;
    deliveryFeeKobo: number;
    openingHours: OpeningHours;
  },
): Promise<void> => {
  await putSampleSettingsIfUntouched(db, {
    ...data,
    openingHours: OpeningHoursSchema.parse(data.openingHours),
    orderingPaused: false,
  });
};
