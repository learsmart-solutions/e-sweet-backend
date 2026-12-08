import { describe, expect, it } from 'vitest';
import { fixedClock } from '../../shared/time';
import { isWithinHours } from './service';
import type { OpeningHours } from './schemas';

const day = { open: '10:00', close: '21:00' };
const hours: OpeningHours = {
  sun: null,
  mon: day,
  tue: day,
  wed: day,
  thu: day,
  fri: day,
  sat: day,
};

// Lagos is UTC+1, so 2026-12-07 (a Monday) 09:00 UTC is 10:00 in Lagos.
const at = (iso: string) => fixedClock(new Date(iso)).now();

describe('isWithinHours (Lagos time)', () => {
  it('is closed before opening and open from the opening minute', () => {
    expect(isWithinHours(hours, at('2026-12-07T08:59:00Z'))).toBe(false); // 09:59 Lagos
    expect(isWithinHours(hours, at('2026-12-07T09:00:00Z'))).toBe(true); // 10:00 Lagos
  });

  it('is open until the minute before closing, closed at closing', () => {
    expect(isWithinHours(hours, at('2026-12-07T19:59:00Z'))).toBe(true); // 20:59 Lagos
    expect(isWithinHours(hours, at('2026-12-07T20:00:00Z'))).toBe(false); // 21:00 Lagos
  });

  it('is closed all day when the day is null', () => {
    expect(isWithinHours(hours, at('2026-12-06T12:00:00Z'))).toBe(false); // Sunday
  });

  it('uses the Lagos weekday, not the UTC one, near midnight', () => {
    // 23:30 UTC on Sunday is 00:30 Monday in Lagos: Monday, but before opening.
    expect(isWithinHours(hours, at('2026-12-06T23:30:00Z'))).toBe(false);
    // 23:30 UTC on Monday is 00:30 Tuesday in Lagos: still closed (before 10:00).
    const lateOnly: OpeningHours = { ...hours, tue: { open: '00:00', close: '01:00' } };
    expect(isWithinHours(lateOnly, at('2026-12-07T23:30:00Z'))).toBe(true);
  });

  it('a 24:00 close stays open through 23:59 and is closed from midnight', () => {
    const lateClose: OpeningHours = { ...hours, mon: { open: '10:00', close: '24:00' } };
    expect(isWithinHours(lateClose, at('2026-12-07T22:59:00Z'))).toBe(true); // Mon 23:59 Lagos
    expect(isWithinHours(lateClose, at('2026-12-07T23:00:00Z'))).toBe(false); // Tue 00:00 Lagos
  });
});
