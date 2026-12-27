import * as audit from '../audit';
import type { AuditActor } from '../audit';
import { AppError } from '../../shared/errors';
import { kobo } from '../../shared/money';
import { lagosWeekdayAndMinutes, type Clock } from '../../shared/time';
import { withTx, type Executor } from '../../shared/tx';
import {
  getStoreSettings,
  lockStoreSettings,
  putSampleSettingsIfUntouched,
  updateStoreSettingsRow,
  type SettingsChanges,
  type StoreSettingsRow,
} from './repo';
import {
  OpeningHoursSchema,
  StorePatchBody,
  timeToMinutes,
  type AdminStoreSettings,
  type OpeningHours,
  type Store,
  type StorePatch,
} from './schemas';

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
    customPlateImage: row.customPlateImageUrl,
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

// ---- Admin ----

const toAdminSettings = (row: StoreSettingsRow): AdminStoreSettings => ({
  orderingPaused: row.orderingPaused,
  packUnitFeeKobo: row.packUnitFeeKobo,
  deliveryFeeKobo: row.deliveryFeeKobo,
  openingHours: OpeningHoursSchema.parse(row.openingHours),
  timezone: 'Africa/Lagos',
  customPlateImage: row.customPlateImageUrl,
});

/**
 * The before snapshot for the audit row. Stored hours that no longer parse are kept as they are,
 * so an admin can still replace them instead of getting a 500.
 */
const auditSnapshot = (row: StoreSettingsRow): Record<string, unknown> => {
  const hours = OpeningHoursSchema.safeParse(row.openingHours);
  return {
    orderingPaused: row.orderingPaused,
    packUnitFeeKobo: row.packUnitFeeKobo,
    deliveryFeeKobo: row.deliveryFeeKobo,
    openingHours: hours.success ? hours.data : row.openingHours,
    timezone: 'Africa/Lagos',
    customPlateImage: row.customPlateImageUrl,
  };
};

export const getStoreSettingsForAdmin = async (db: Executor): Promise<AdminStoreSettings> => {
  const row = await getStoreSettings(db);
  if (!row) throw new AppError('INTERNAL_ERROR');
  return toAdminSettings(row);
};

/** Changes any of paused, fees, opening hours and the custom plate photo, with the audit row, in one transaction. */
export const updateStoreSettings = (
  db: Executor,
  actor: AuditActor,
  input: StorePatch,
  options: { requestId?: string } = {},
): Promise<AdminStoreSettings> => {
  const patch = StorePatchBody.parse(input);
  const changes: SettingsChanges = {
    ...(patch.orderingPaused === undefined ? {} : { orderingPaused: patch.orderingPaused }),
    ...(patch.packUnitFeeKobo === undefined
      ? {}
      : { packUnitFeeKobo: kobo(patch.packUnitFeeKobo) }),
    ...(patch.deliveryFeeKobo === undefined
      ? {}
      : { deliveryFeeKobo: kobo(patch.deliveryFeeKobo) }),
    ...(patch.openingHours === undefined ? {} : { openingHours: patch.openingHours }),
    ...(patch.customPlateImage === undefined
      ? {}
      : { customPlateImageUrl: patch.customPlateImage }),
  };
  return withTx(db, async (tx) => {
    const before = await lockStoreSettings(tx);
    if (!before) throw new AppError('INTERNAL_ERROR');
    const row = await updateStoreSettingsRow(tx, changes);
    await audit.record(tx, {
      actor,
      action: 'store_settings.updated',
      entity: { type: 'store_settings', id: '1' },
      before: auditSnapshot(before),
      after: toAdminSettings(row),
      requestId: options.requestId,
    });
    return toAdminSettings(row);
  });
};
