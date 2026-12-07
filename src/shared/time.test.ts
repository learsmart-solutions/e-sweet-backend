import { describe, expect, it } from 'vitest';
import {
  fixedClock,
  formatLagos,
  lagosDate,
  lagosWeekdayAndMinutes,
  lagosDayRangeUtc,
  slotStart,
  systemClock,
} from './time';

const utc = (iso: string) => new Date(iso);

describe('clocks', () => {
  it('a fixed clock returns exactly the time it was given, as a fresh copy', () => {
    const at = utc('2026-12-04T12:00:00.000Z');
    const clock = fixedClock(at);

    const first = clock.now();
    first.setUTCFullYear(1999); // mutating the result must not change the clock

    expect(clock.now().toISOString()).toBe('2026-12-04T12:00:00.000Z');
  });

  it('the system clock returns the current time', () => {
    const before = Date.now();
    const now = systemClock.now().getTime();
    const after = Date.now();

    expect(now).toBeGreaterThanOrEqual(before);
    expect(now).toBeLessThanOrEqual(after);
  });
});

describe('lagosDate', () => {
  it('gives the Lagos calendar date during the day', () => {
    expect(lagosDate(utc('2026-12-04T12:00:00Z'))).toBe('2026-12-04');
  });

  it('is already the next day in Lagos at 23:30 UTC', () => {
    expect(lagosDate(utc('2026-12-03T23:30:00Z'))).toBe('2026-12-04');
  });

  it('changes date exactly at Lagos midnight (23:00 UTC)', () => {
    expect(lagosDate(utc('2026-12-03T22:59:59.999Z'))).toBe('2026-12-03');
    expect(lagosDate(utc('2026-12-03T23:00:00.000Z'))).toBe('2026-12-04');
  });

  it('handles the year change', () => {
    expect(lagosDate(utc('2026-12-31T23:00:00Z'))).toBe('2027-01-01');
  });

  it('refuses an invalid date', () => {
    expect(() => lagosDate(new Date('not a date'))).toThrow(RangeError);
  });
});

describe('lagosDayRangeUtc', () => {
  it('runs from Lagos midnight to the next Lagos midnight, in UTC (end exclusive)', () => {
    const { start, end } = lagosDayRangeUtc('2026-12-04');

    expect(start.toISOString()).toBe('2026-12-03T23:00:00.000Z');
    expect(end.toISOString()).toBe('2026-12-04T23:00:00.000Z');
  });

  it('round-trips with lagosDate at both edges', () => {
    const { start, end } = lagosDayRangeUtc('2026-12-04');

    expect(lagosDate(start)).toBe('2026-12-04');
    expect(lagosDate(new Date(end.getTime() - 1))).toBe('2026-12-04');
    expect(lagosDate(end)).toBe('2026-12-05');
  });

  it('handles a leap day', () => {
    expect(lagosDayRangeUtc('2028-02-29').start.toISOString()).toBe('2028-02-28T23:00:00.000Z');
  });

  it.each([
    ['2026-02-30'],
    ['2026-13-01'],
    ['2026-12-4'],
    ['04-12-2026'],
    [''],
    ['2026-12-04T00:00'],
  ])('refuses %j', (value) => {
    expect(() => lagosDayRangeUtc(value)).toThrow(RangeError);
  });
});

describe('slotStart (15-minute kitchen slots)', () => {
  it('rounds down to the start of the slot', () => {
    expect(slotStart(utc('2026-12-04T11:14:59.999Z')).toISOString()).toBe(
      '2026-12-04T11:00:00.000Z',
    );
  });

  it('starts a new slot exactly on the boundary', () => {
    expect(slotStart(utc('2026-12-04T11:15:00.000Z')).toISOString()).toBe(
      '2026-12-04T11:15:00.000Z',
    );
  });

  it('puts the instants either side of Lagos midnight in different slots on different days', () => {
    const before = slotStart(utc('2026-12-03T22:59:59.999Z'));
    const after = slotStart(utc('2026-12-03T23:00:00.000Z'));

    expect(before.toISOString()).toBe('2026-12-03T22:45:00.000Z');
    expect(after.toISOString()).toBe('2026-12-03T23:00:00.000Z');
    expect(lagosDate(before)).toBe('2026-12-03');
    expect(lagosDate(after)).toBe('2026-12-04');
  });

  it('refuses an invalid date', () => {
    expect(() => slotStart(new Date('not a date'))).toThrow(RangeError);
  });
});

describe('formatLagos', () => {
  it('shows Lagos time for messages', () => {
    // 12:05 UTC is 1:05 pm in Lagos.
    expect(formatLagos(utc('2026-12-04T12:05:00Z'))).toBe('4 Dec 2026, 1:05 pm');
  });

  it('shows the Lagos date when UTC is still the day before', () => {
    expect(formatLagos(utc('2026-12-03T23:30:00Z'))).toBe('4 Dec 2026, 12:30 am');
  });
});

describe('lagosWeekdayAndMinutes', () => {
  it('reads the weekday and minutes on the Lagos clock', () => {
    // 2026-12-07 is a Monday; 09:00 UTC is 10:00 in Lagos.
    expect(lagosWeekdayAndMinutes(utc('2026-12-07T09:00:00Z'))).toEqual({
      weekday: 'mon',
      minutes: 600,
    });
  });

  it('moves to the next Lagos day an hour before UTC midnight', () => {
    expect(lagosWeekdayAndMinutes(utc('2026-12-06T22:59:00Z'))).toEqual({
      weekday: 'sun',
      minutes: 1439,
    });
    expect(lagosWeekdayAndMinutes(utc('2026-12-06T23:00:00Z'))).toEqual({
      weekday: 'mon',
      minutes: 0,
    });
  });
});
