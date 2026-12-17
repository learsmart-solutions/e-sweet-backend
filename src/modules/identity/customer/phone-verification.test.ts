import { describe, expect, it } from 'vitest';
import { newSixDigitCode } from './phone-verification';

describe('newSixDigitCode', () => {
  it('is always six digits, leading zeros kept', () => {
    for (let i = 0; i < 2000; i++) expect(newSixDigitCode()).toMatch(/^\d{6}$/);
  });

  it('varies', () => {
    expect(new Set(Array.from({ length: 50 }, newSixDigitCode)).size).toBeGreaterThan(45);
  });
});
