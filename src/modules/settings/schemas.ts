import { z } from '@hono/zod-openapi';

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
/** Minutes since midnight for an HH:MM time. */
export const timeToMinutes = (time: string): number =>
  Number(time.slice(0, 2)) * 60 + Number(time.slice(3));

export const DayHoursSchema = z
  .object({
    open: z.string().regex(TIME).openapi({ example: '10:00', description: 'Lagos time, HH:MM.' }),
    close: z.string().regex(TIME).openapi({ example: '21:00' }),
  })
  // Hours that run past midnight are not supported yet: close must be after open on the same day.
  .refine((hours) => timeToMinutes(hours.close) > timeToMinutes(hours.open))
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
  })
  .openapi('Store', {
    example: {
      open: true,
      paused: false,
      packUnitFeeKobo: 20000,
      deliveryFeeKobo: 100000,
      timezone: 'Africa/Lagos',
      todayHours: { open: '10:00', close: '21:00' },
    },
  });
export type Store = z.infer<typeof StoreSchema>;
