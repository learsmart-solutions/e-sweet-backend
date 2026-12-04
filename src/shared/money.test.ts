import { describe, expect, it } from 'vitest';
import {
  MAX_KOBO,
  add,
  formatNaira,
  fromNaira,
  kobo,
  min,
  percentOf,
  subtract,
  sum,
  times,
} from './money';

describe('kobo', () => {
  it('accepts zero and positive whole numbers', () => {
    expect(kobo(0)).toBe(0);
    expect(kobo(150000)).toBe(150000);
    expect(kobo(MAX_KOBO)).toBe(MAX_KOBO);
  });

  it.each([
    ['a fraction', 1.5],
    ['a negative number', -1],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['a value above the maximum', MAX_KOBO + 1],
  ])('refuses %s', (_label, value) => {
    expect(() => kobo(value)).toThrow(RangeError);
  });

  it('refuses a string, even one that looks like a number', () => {
    expect(() => kobo('150000' as unknown as number)).toThrow(RangeError);
  });
});

describe('fromNaira', () => {
  it('turns whole naira into kobo', () => {
    expect(fromNaira(1500)).toBe(150000);
    expect(fromNaira(0)).toBe(0);
  });

  it('refuses fractional naira (use kobo() for amounts with kobo)', () => {
    expect(() => fromNaira(1500.5)).toThrow(RangeError);
  });
});

describe('add and sum', () => {
  it('adds exactly, with no floating-point drift', () => {
    expect(add(kobo(10), kobo(20))).toBe(30);
    // The float version of this sum is 0.30000000000000004.
    expect(sum([kobo(10), kobo(20)])).toBe(30);
  });

  it('sums an empty list to zero', () => {
    expect(sum([])).toBe(0);
  });

  it('refuses a total above the maximum', () => {
    expect(() => add(kobo(MAX_KOBO), kobo(1))).toThrow(RangeError);
    expect(() => sum([kobo(MAX_KOBO), kobo(1)])).toThrow(RangeError);
  });
});

describe('subtract', () => {
  it('subtracts', () => {
    expect(subtract(kobo(150000), kobo(50000))).toBe(100000);
    expect(subtract(kobo(5), kobo(5))).toBe(0);
  });

  it('refuses to go below zero', () => {
    expect(() => subtract(kobo(100), kobo(101))).toThrow(RangeError);
  });
});

describe('times', () => {
  it('multiplies a unit price by a quantity', () => {
    expect(times(kobo(150000), 3)).toBe(450000);
  });

  it('gives zero for quantity zero', () => {
    expect(times(kobo(150000), 0)).toBe(0);
  });

  it.each([
    ['a negative quantity', -1],
    ['a fractional quantity', 1.5],
    ['NaN', Number.NaN],
  ])('refuses %s', (_label, quantity) => {
    expect(() => times(kobo(100), quantity)).toThrow(RangeError);
  });

  it('refuses a result above the maximum', () => {
    expect(() => times(kobo(MAX_KOBO), 2)).toThrow(RangeError);
  });
});

describe('percentOf (basis points: 10000 = 100%)', () => {
  it('rounds down to the whole kobo, so the business never gives away a fraction', () => {
    // 10% of ₦1,555.55 is ₦155.555, which rounds down to ₦155.55.
    expect(percentOf(kobo(155555), 1000)).toBe(15555);
    // 33.33% of 1 kobo is 0.3333 kobo, which rounds down to 0.
    expect(percentOf(kobo(1), 3333)).toBe(0);
  });

  it('gives exact results when there is no fraction', () => {
    expect(percentOf(kobo(150000), 1000)).toBe(15000);
    expect(percentOf(kobo(150000), 0)).toBe(0);
  });

  it('gives the full amount at 100%, never more', () => {
    expect(percentOf(kobo(155555), 10000)).toBe(155555);
  });

  it('is exact for the largest allowed amount', () => {
    expect(percentOf(kobo(MAX_KOBO), 9999)).toBe(Math.floor((MAX_KOBO * 9999) / 10000));
  });

  it.each([
    ['above 100%', 10001],
    ['negative', -1],
    ['fractional', 12.5],
  ])('refuses basis points that are %s', (_label, bp) => {
    expect(() => percentOf(kobo(100), bp)).toThrow(RangeError);
  });
});

describe('min', () => {
  it('returns the smaller amount (for discount caps)', () => {
    expect(min(kobo(15000), kobo(10000))).toBe(10000);
    expect(min(kobo(5), kobo(5))).toBe(5);
  });
});

describe('formatNaira', () => {
  it.each([
    [0, '₦0'],
    [5, '₦0.05'],
    [50, '₦0.50'],
    [150000, '₦1,500'],
    [150050, '₦1,500.50'],
    [100000000, '₦1,000,000'],
    [123456789, '₦1,234,567.89'],
  ])('formats %i kobo as %s', (amount, expected) => {
    expect(formatNaira(kobo(amount))).toBe(expected);
  });
});
