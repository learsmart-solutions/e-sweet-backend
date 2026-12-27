import { z } from '@hono/zod-openapi';
import { ImageUrl } from '../../shared/image-url';
import { MAX_KOBO } from '../../shared/money';

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
/** A closing time may also be 24:00 (midnight at the end of the day). */
const CLOSE_TIME = /^(([01]\d|2[0-3]):[0-5]\d|24:00)$/;
const TIME_MESSAGE = 'Use a 24-hour time, HH:MM.';
/** Minutes since midnight for an HH:MM time (24:00 is 1440). */
export const timeToMinutes = (time: string): number =>
  Number(time.slice(0, 2)) * 60 + Number(time.slice(3));

export const DayHoursSchema = z
  .object({
    open: z
      .string()
      .regex(TIME, TIME_MESSAGE)
      .openapi({ example: '10:00', description: 'Lagos time, HH:MM.' }),
    close: z
      .string()
      .regex(CLOSE_TIME, TIME_MESSAGE)
      .openapi({ example: '21:00', description: 'Lagos time, HH:MM. 24:00 means midnight.' }),
  })
  // Hours that run past midnight are not supported yet: close must be after open on the same day.
  .refine((hours) => timeToMinutes(hours.close) > timeToMinutes(hours.open), {
    message: 'Closing time must be after opening time.',
  })
  .openapi('DayHours');

/** Opening hours for the week; null means closed that day. */
export const OpeningHoursSchema = z.object({
  sun: DayHoursSchema.nullable(),
  mon: DayHoursSchema.nullable(),
  tue: DayHoursSchema.nullable(),
  wed: DayHoursSchema.nullable(),
  thu: DayHoursSchema.nullable(),
  fri: DayHoursSchema.nullable(),
  sat: DayHoursSchema.nullable(),
});
export type OpeningHours = z.infer<typeof OpeningHoursSchema>;

/** What the migration stores in a new environment. Keep in step with that migration's INSERT. */
export const CLOSED_ALL_WEEK: OpeningHours = {
  sun: null,
  mon: null,
  tue: null,
  wed: null,
  thu: null,
  fri: null,
  sat: null,
};

export const StoreSchema = z
  .object({
    open: z.boolean().openapi({
      description: 'Inside today’s opening hours (Lagos time) and not paused.',
    }),
    paused: z.boolean().openapi({ description: 'Ordering switched off by staff.' }),
    packUnitFeeKobo: z.number().int(),
    deliveryFeeKobo: z.number().int(),
    timezone: z.literal('Africa/Lagos'),
    todayHours: DayHoursSchema.nullable().openapi({
      description: 'Today’s hours in Lagos time, or null if closed all day.',
    }),
    customPlateImage: z
      .string()
      .nullable()
      .openapi({
        description:
          'The photo for a custom plate ("Build your own plate"). Null: none set, so use a photo of ' +
          'one of the dishes on it.',
      }),
  })
  .openapi('Store', {
    example: {
      open: true,
      paused: false,
      packUnitFeeKobo: 20000,
      deliveryFeeKobo: 100000,
      timezone: 'Africa/Lagos',
      todayHours: { open: '10:00', close: '21:00' },
      customPlateImage: null,
    },
  });
export type Store = z.infer<typeof StoreSchema>;

// ---- Admin ----

const FeeKobo = z
  .number()
  .int()
  .min(0)
  .max(MAX_KOBO)
  .openapi({ description: 'Integer kobo: ₦1,000 is 100000.' });

/** What an admin may change. Opening hours are replaced as a whole week. */
export const StorePatchBody = z
  .strictObject({
    orderingPaused: z.boolean().optional(),
    packUnitFeeKobo: FeeKobo.optional(),
    deliveryFeeKobo: FeeKobo.optional(),
    openingHours: OpeningHoursSchema.optional(),
    customPlateImage: ImageUrl.optional(),
  })
  .refine((body) => Object.keys(body).length > 0, {
    message: 'Send at least one field to change.',
  })
  .openapi('StorePatch');
export type StorePatch = z.infer<typeof StorePatchBody>;

export const AdminStoreSettingsSchema = z
  .object({
    orderingPaused: z.boolean(),
    packUnitFeeKobo: z.number().int(),
    deliveryFeeKobo: z.number().int(),
    openingHours: OpeningHoursSchema,
    timezone: z.literal('Africa/Lagos'),
    customPlateImage: z.string().nullable(),
  })
  .openapi('AdminStoreSettings');
export type AdminStoreSettings = z.infer<typeof AdminStoreSettingsSchema>;
