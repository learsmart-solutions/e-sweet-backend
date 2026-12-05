// Times are stored in UTC; Lagos time is used only for display, days and slots.
//
// Lagos (West Africa Time) is UTC+1 all year: Nigeria does not use daylight saving.
// A fixed offset keeps results identical on every runtime, whatever time zone data
// it ships with. If Nigeria ever changes its time zone rules, this is the one place to change.

const LAGOS_OFFSET_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const SLOT_MS = 15 * 60 * 1000;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export interface Clock {
  now(): Date;
}

/** Milliseconds since the epoch; throws RangeError for an invalid Date. */
const validTime = (instant: Date): number => {
  const time = instant.getTime();
  if (Number.isNaN(time)) throw new RangeError('Invalid date.');
  return time;
};

/** The same instant, shifted so its UTC fields read as Lagos wall-clock time. */
const asLagosWallClock = (instant: Date): Date => new Date(validTime(instant) + LAGOS_OFFSET_MS);

export const systemClock: Clock = { now: () => new Date() };

/** A clock stuck at one instant, for tests. Each call returns a fresh copy. */
export const fixedClock = (at: Date): Clock => {
  const time = validTime(at);
  return { now: () => new Date(time) };
};

/** The Lagos calendar date of an instant, as YYYY-MM-DD. */
export const lagosDate = (instant: Date): string =>
  asLagosWallClock(instant).toISOString().slice(0, 10);

/** UTC start (inclusive) and end (exclusive) of a Lagos calendar day. */
export const lagosDayRangeUtc = (date: string): { start: Date; end: Date } => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) throw new RangeError('Not a valid date: expected YYYY-MM-DD.');
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];

  const utcMidnight = new Date(Date.UTC(year, month - 1, day));
  // Date.UTC rolls over invalid dates (2026-02-30 → 2026-03-02); refuse those.
  if (
    utcMidnight.getUTCFullYear() !== year ||
    utcMidnight.getUTCMonth() !== month - 1 ||
    utcMidnight.getUTCDate() !== day
  ) {
    throw new RangeError('Not a valid date: that day does not exist.');
  }

  const start = utcMidnight.getTime() - LAGOS_OFFSET_MS;
  return { start: new Date(start), end: new Date(start + DAY_MS) };
};

/**
 * Start of the 15-minute kitchen slot the instant falls in. Lagos is a whole hour from UTC,
 * so the slot boundaries are the same in both.
 */
export const slotStart = (instant: Date): Date => {
  const time = validTime(instant);
  const intoSlot = ((time % SLOT_MS) + SLOT_MS) % SLOT_MS;
  return new Date(time - intoSlot);
};

/** Lagos time for messages, e.g. "4 Dec 2026, 1:05 pm". */
export const formatLagos = (instant: Date): string => {
  const lagos = asLagosWallClock(instant);
  const hours = lagos.getUTCHours();
  const hour12 = hours % 12 === 0 ? 12 : hours % 12;
  const minutes = String(lagos.getUTCMinutes()).padStart(2, '0');
  const period = hours < 12 ? 'am' : 'pm';
  return `${lagos.getUTCDate()} ${MONTHS[lagos.getUTCMonth()]} ${lagos.getUTCFullYear()}, ${hour12}:${minutes} ${period}`;
};

export type LagosWeekday = 'sun' | 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat';
const WEEKDAY_NAMES: readonly LagosWeekday[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

/** The weekday and minutes since midnight (0 to 1439) of an instant on the Lagos clock. */
export const lagosWeekdayAndMinutes = (
  instant: Date,
): { weekday: LagosWeekday; minutes: number } => {
  const lagos = asLagosWallClock(instant);
  return {
    weekday: WEEKDAY_NAMES[lagos.getUTCDay()]!,
    minutes: lagos.getUTCHours() * 60 + lagos.getUTCMinutes(),
  };
};
