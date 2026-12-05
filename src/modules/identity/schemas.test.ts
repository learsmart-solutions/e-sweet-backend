import { describe, expect, it } from 'vitest';
import { passwordSchema } from './schemas';

const problem = (password: string) => {
  const result = passwordSchema.safeParse(password);
  return result.success ? null : result.error.issues[0]?.message;
};

describe('password rules (the same as the UI)', () => {
  it('accepts a password that meets every rule', () => {
    expect(problem('Kitchen#2026')).toBeNull();
    expect(problem('Abcdefg!')).toBeNull();
    expect(problem('A!' + 'x'.repeat(126))).toBeNull();
  });

  it.each([
    ['too short', 'Abc!567', 'Password must be at least 8 characters.'],
    ['no uppercase letter', 'kitchen#2026', 'Password must contain an uppercase letter.'],
    ['no special character', 'Kitchen2026', 'Password must contain a special character.'],
    ['a space', 'Kitchen #2026', 'Password must not contain spaces.'],
    ['a tab', 'Kitchen\t#2026', 'Password must not contain spaces.'],
    ['over 128 characters', 'A!' + 'x'.repeat(127), 'Password must be at most 128 characters.'],
  ])('refuses a password with %s', (_case, password, message) => {
    expect(problem(password)).toBe(message);
  });

  it('refuses anything that is not a string', () => {
    expect(passwordSchema.safeParse(12345678).success).toBe(false);
    expect(passwordSchema.safeParse(undefined).success).toBe(false);
  });
});
