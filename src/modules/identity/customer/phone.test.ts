import { describe, expect, it } from 'vitest';
import { normaliseNigerianPhone } from './phone';

describe('normaliseNigerianPhone', () => {
  it.each([
    ['08031234567', '+2348031234567'],
    ['0803 123 4567', '+2348031234567'],
    ['0803-123-4567', '+2348031234567'],
    ['+234 803 123 4567', '+2348031234567'],
    ['2348031234567', '+2348031234567'],
    ['+234 0803 123 4567', '+2348031234567'],
    ['(0803) 123 4567', '+2348031234567'],
    ['07011112222', '+2347011112222'],
    ['09012345678', '+2349012345678'],
    ['08101234567', '+2348101234567'],
    ['09151234567', '+2349151234567'],
  ])('accepts %s as %s', (input, expected) => {
    expect(normaliseNigerianPhone(input)).toBe(expected);
  });

  it.each([
    ['too short', '0803123456'],
    ['too long', '080312345678'],
    ['a landline (01)', '01234567890'],
    ['not a mobile prefix (060)', '06012345678'],
    ['another country', '+14155550100'],
    ['letters', '0803ABC4567'],
    ['empty', ''],
    ['only spaces', '   '],
    ['a plus in the middle', '0803+1234567'],
  ])('refuses %s', (_label, input) => {
    expect(normaliseNigerianPhone(input)).toBeNull();
  });
});
